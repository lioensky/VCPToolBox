'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pluginManager = require('../Plugin');
const toolCallRecordStore = require('../modules/toolCallRecordStore');
const {
    ShadowDistributedRouter,
    SHADOW_PLACEHOLDER
} = require('../Plugin/ShadowDistributedRouter/ShadowDistributedRouter');

function makeDistributedManifest(name, displayName = name) {
    return {
        name,
        displayName,
        pluginType: 'hybridservice',
        entryPoint: { type: 'nodejs', script: `${name}.js` },
        communication: { protocol: 'direct', timeout: 5000 }
    };
}

test('ShadowDistributedRouter plugin works via official extension point with ServerName-bound device-aliases.json and zero monkey patches', async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-shadow-plugin-'));
    const aliasesPath = path.join(tmpDir, 'device-aliases.json');
    fs.writeFileSync(
        aliasesPath,
        JSON.stringify(
            {
                devices: [
                    {
                        serverName: 'Office-Workstation',
                        serverId: 'dist-old-home',
                        friendlyNames: ['Office-Workstation', '主力工作站'],
                        note: '办公主力电脑',
                        enabled: true,
                        lastKnownIPs: ['100.100.50.20']
                    }
                ]
            },
            null,
            2
        ),
        'utf8'
    );

    const router = new ShadowDistributedRouter({ aliasesPath });
    const toolName = '__test_plugin_dist_op__';
    const originalBuildDesc = pluginManager.buildVCPDescription;
    const originalScheduleJev = pluginManager._scheduleJevRegistryRebuild;
    const originalWss = pluginManager.webSocketServer;
    const previousRouter = pluginManager.distributedRouter;
    pluginManager.buildVCPDescription = () => {};
    pluginManager._scheduleJevRegistryRebuild = () => {};

    const routedCalls = [];
    const mockWss = {
        getDistributedServerSnapshot: () => [
            {
                serverId: 'dist-home-new',
                serverName: 'Office-Workstation',
                localIPs: ['100.100.50.20'],
                tools: [],
                connected: true
            },
            {
                serverId: 'dist-server-new',
                serverName: 'Home-Server',
                localIPs: ['100.100.50.10'],
                tools: [],
                connected: true
            }
        ],
        findServerByIp: ip => {
            if (ip === '100.100.50.20') return 'dist-home-new';
            if (ip === '100.100.50.10') return 'dist-server-new';
            return null;
        },
        executeDistributedTool: async (targetServerId, calledToolName, toolArgs) => {
            routedCalls.push({ targetServerId, calledToolName, toolArgs });
            return {
                status: 'success',
                result: { executedOn: targetServerId, calledToolName }
            };
        }
    };

    pluginManager.setWebSocketServer(mockWss);
    pluginManager.registerDistributedRouter(router);

    t.after(async () => {
        pluginManager.unregisterAllDistributedTools('dist-home-new');
        pluginManager.unregisterAllDistributedTools('dist-server-new');
        await router.shutdown();
        if (previousRouter) {
            pluginManager.registerDistributedRouter(previousRouter);
        }
        pluginManager.webSocketServer = originalWss;
        pluginManager.buildVCPDescription = originalBuildDesc;
        pluginManager._scheduleJevRegistryRebuild = originalScheduleJev;
        await pluginManager.toolApprovalManager?.shutdown?.();
        toolCallRecordStore.shutdown?.();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. 两个分布式节点注册同名工具：
    // - Office-Workstation 重连后 serverId 变化，应根据 serverName 自动绑定并更新 serverId
    // - Home-Server 原本不在 JSON 中，应根据 VChat 上报的 serverName="Home-Server" 自动生成条目（且无冗余 hostName 字段）
    pluginManager.registerDistributedTools(
        'dist-home-new',
        [makeDistributedManifest(toolName, 'FileOperator')],
        'Office-Workstation'
    );
    pluginManager.registerDistributedTools(
        'dist-server-new',
        [makeDistributedManifest(toolName, 'FileOperator')],
        'Home-Server'
    );

    const savedJson = JSON.parse(fs.readFileSync(aliasesPath, 'utf8'));
    const homeDevice = savedJson.devices.find(d => d.serverName === 'Office-Workstation');
    const serverDevice = savedJson.devices.find(d => d.serverName === 'Home-Server');
    assert.ok(homeDevice);
    assert.equal(homeDevice.serverId, 'dist-home-new');
    assert.equal(Object.prototype.hasOwnProperty.call(homeDevice, 'hostName'), false);
    assert.ok(serverDevice);
    assert.equal(serverDevice.serverId, 'dist-server-new');
    assert.deepEqual(serverDevice.friendlyNames, ['Home-Server']);
    assert.equal(Object.prototype.hasOwnProperty.call(serverDevice, 'hostName'), false);

    // 2. 校验动态系统提示词占位符
    const placeholderEntry = pluginManager.staticPlaceholderValues.get(SHADOW_PLACEHOLDER);
    assert.ok(placeholderEntry?.value.includes('Office-Workstation'));
    assert.ok(placeholderEntry?.value.includes('Home-Server'));

    // 3. 显式 #设备别名 路由
    await pluginManager.processToolCall(`${toolName}#主力工作站`, { cmd: 'ping' }, '127.0.0.1', 'test');
    assert.equal(routedCalls.at(-1).targetServerId, 'dist-home-new');

    // 4. ServerName 会话亲和路由
    await pluginManager.processToolCall(toolName, { cmd: 'status' }, '127.0.0.1', 'test', {
        sourceServerName: 'Home-Server'
    });
    assert.equal(routedCalls.at(-1).targetServerId, 'dist-server-new');

    // 5. 本地同名插件存在时，显式 #设备别名 依然穿透路由至远端节点
    const conflictTool = '__test_conflict_local_remote__';
    pluginManager.plugins.set(conflictTool, {
        name: conflictTool,
        displayName: 'LocalConflict',
        pluginType: 'synchronous',
        isDistributed: false,
        entryPoint: { command: 'node -e "process.exit(0)"' },
        communication: { protocol: 'stdio' }
    });
    pluginManager.registerDistributedTools(
        'dist-home-new',
        [makeDistributedManifest(conflictTool, 'LocalConflict')],
        'Office-Workstation'
    );
    await pluginManager.processToolCall(`${conflictTool}#Office-Workstation`, { cmd: 'remote' }, '127.0.0.1', 'test');
    assert.equal(routedCalls.at(-1).targetServerId, 'dist-home-new');
    assert.equal(routedCalls.at(-1).calledToolName, conflictTool);
    pluginManager.plugins.delete(conflictTool);

    // 6. 节点离线自动 Failover
    pluginManager.unregisterAllDistributedTools('dist-server-new');
    const activeAfterFailover = pluginManager.getPlugin(toolName);
    assert.ok(activeAfterFailover, '存活节点的同名工具不应被连坐删除');
    assert.equal(activeAfterFailover.serverId, 'dist-home-new');
});