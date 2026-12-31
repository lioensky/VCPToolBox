'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { ShadowDistributedRouter } = require('../Plugin/ShadowDistributedRouter/ShadowDistributedRouter');
const { createNodeToolScope } = require('../modules/nodeToolScope');
const { DynamicToolRegistry } = require('../modules/dynamicToolRegistry');
const { replaceOtherVariables } = require('../modules/messageProcessor');
const ws = require('../WebSocketServer');
const { distributedServers } = ws.__testing;
const manager = Object.create(require('../Plugin'));
test.after(() => require('../Plugin').toolApprovalManager.shutdown());
const manifest = (name, description) => ({
    name, displayName: name, description, pluginType: 'hybridservice',
    entryPoint: { script: `${name}.js` }, communication: { protocol: 'direct', timeout: 1000 },
    capabilities: { invocationCommands: [{ command: 'Read', description }] }
});

test('same-name nodes keep request-local prompts, callbacks and destinations after a reconnect', async t => {
    const sent = [];
    const register = async (id, tools) => {
        const server = distributedServers.get(id) || { ws: { readyState: 1, send(raw) {
            const { data } = JSON.parse(raw);
            sent.push({ id, data });
            void ws.handleDistributedServerMessage(id, {
                type: 'tool_result', data: { requestId: data.requestId, status: 'success', result: { content: id } }
            });
        } } };
        distributedServers.set(id, server);
        await ws.handleDistributedServerMessage(id, { type: 'register_tools', data: {
            serverName: 'AIO-Node', capabilities: id === 'dist-A' ? { nodeCallback: true } : { aioAgentCallback: true }, tools
        } });
    };
    Object.assign(manager, {
        plugins: new Map(), individualPluginDescriptions: new Map(), webSocketServer: ws,
        _scheduleJevRegistryRebuild() {}, emit() {},
        toolApprovalManager: { getApprovalDecision: () => ({ requiresApproval: false }) },
        toolLifecycleVcpInfo: { createContext() {}, emit() {} }
    });
    ws.setPluginManager(manager);
    t.after(() => { distributedServers.clear(); ws.setPluginManager(null); });
    await register('dist-A', [manifest('Shared', 'alpha-method')]);
    await register('dist-B', [manifest('Shared', 'beta-method'), manifest('OnlyB', 'beta-private')]);
    const a = randomUUID(), b = randomUUID();
    const scope = header => createNodeToolScope(manager, ws, header);
    const alice = scope(`dist-A.${a}`), bob = scope(`dist-B.${b}`);
    const registry = new DynamicToolRegistry();
    registry.config.enabled = true;
    const prompt = async pm => [
        await replaceOtherVariables('{{VCPShared}} {{VCPAllTools}}', 'test', 'system', {
            pluginManager: pm, cachedEmojiLists: new Map()
        }),
        await registry.buildInjection({ pluginManager: pm, messages: [{ role: 'user', content: '[[VCPDynamicTools:tool=Shared]]' }] })
    ];
    for (const text of await prompt(alice)) {
        assert.match(text, /alpha-method/);
        assert.doesNotMatch(text, /beta-method|OnlyB|beta-private/);
    }
    for (const text of await prompt(bob)) assert.match(text, /beta-method/);
    assert.equal(scope(undefined), null);
    assert.equal(scope('local-only').getPlugin('Shared'), undefined);
    assert.equal(alice.getPlugin('OnlyB'), undefined);
    assert.equal(registry.pluginManager, null);
    const invoke = (pm, name = 'Shared') => pm.processToolCall(name, { command: 'Read' }, '127.0.0.1', 'post', { toolCallRecordHandle: {} });
    await Promise.all([invoke(alice), invoke(bob)]);
    assert.deepEqual(sent.map(entry => entry.id).sort(), ['dist-A', 'dist-B']);
    for (const { id, data } of sent) {
        assert.equal(data.callbackToken, id === 'dist-A' ? a : undefined);
        assert.equal(data.aioCallbackToken, id === 'dist-B' ? b : undefined);
        assert.deepEqual(data.toolArgs, { command: 'Read' });
    }
    const router = new ShadowDistributedRouter({ aliasesPath: require('node:path').join(require('node:os').tmpdir(), randomUUID()) });
    router.devices = [{ serverName: 'Beta', friendlyNames: ['B'], lastKnownIPs: ['127.0.0.1'] }];
    manager.distributedRouter = router;
    assert.equal(alice.getPlugin('Shared#AIO-Node'), undefined);
    assert.equal(alice.getPlugin('Shared#dist-B'), bob.getPlugin('Shared'));
    assert.equal(scope('local-only').getPlugin('Shared#dist-B'), undefined);
    distributedServers.get('dist-B').serverName = 'Beta';
    distributedServers.get('dist-A').ips = { localIPs: ['127.0.0.1'] };
    const args = { command: 'Read', _target_device: 'B' };
    assert.equal(alice.getPlugin('Shared', args), bob.getPlugin('Shared'));
    await alice.processToolCall('Shared', args, '127.0.0.1', 'post', { toolCallRecordHandle: {} });
    assert.deepEqual(sent.at(-1).data.toolArgs, { command: 'Read' });
    assert.equal(sent.at(-1).id, 'dist-B');
    assert.equal(sent.at(-1).data.aioCallbackToken, undefined);
    distributedServers.get('dist-B').ws.readyState = 3;
    assert.equal(alice.getPlugin('Shared#B'), undefined);
    manager.distributedRouter = null;
    await register('dist-A', []);
    await assert.rejects(invoke(alice), /未开放/);
    distributedServers.delete('dist-A');
    await register('dist-new', [manifest('Shared', 'new-method')]);
    await assert.rejects(invoke(alice), /断开/);
    assert.equal(sent.length, 3);
});
