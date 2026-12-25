'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const PluginManagerSingleton = require('../Plugin');
const { createNodeToolScope } = require('../modules/nodeToolScope');
const { replaceOtherVariables } = require('../modules/messageProcessor');
const toolQuery = require('../Plugin/ToolQuery');
const snowBridge = require('../Plugin/SnowBridge');
const biliManifest = require('../Plugin/BilibiliFetch/plugin-manifest.json');
const calcManifest = require('../Plugin/SciCalculator/plugin-manifest.json');

test.after(async () => {
    await PluginManagerSingleton.toolApprovalManager?.shutdown?.();
    if (typeof process._getActiveHandles === 'function') {
        for (const handle of process._getActiveHandles()) {
            if (handle && typeof handle.unref === 'function') {
                handle.unref();
            }
        }
    }
});

test('Plugin.buildVCPDescription eliminates N/A, isolates individualInfDescriptions from VCPAllTools, and resists prototype pollution in nodeToolScope', async () => {
    const manager = Object.create(PluginManagerSingleton);
    Object.assign(manager, {
        plugins: new Map([
            [biliManifest.name, { ...biliManifest }],
            [calcManifest.name, { ...calcManifest }]
        ]),
        individualPluginDescriptions: new Map(),
        debugMode: false
    });

    manager.buildVCPDescription();

    // 1. Zero '命令: N/A' in legacy VCP descriptions
    for (const desc of manager.getIndividualPluginDescriptions().values()) {
        assert.doesNotMatch(desc, /命令:\s*N\/A/);
    }
    assert.match(manager.getIndividualPluginDescriptions().get('VCPBilibiliFetch'), /命令:\s*fetch_video/);
    assert.match(manager.getIndividualPluginDescriptions().get('VCPSciCalculator'), /直调（免 command）/);

    // 2. Inf descriptions exist in separate map and do not pollute {{VCPAllTools}}
    const infMap = manager.getIndividualInfDescriptions();
    assert.equal(infMap.size, 2);
    assert.ok(infMap.has('InfBilibiliFetch'));
    assert.ok(infMap.has('InfSciCalculator'));

    const context = {
        pluginManager: manager,
        cachedEmojiLists: new Map(),
        expandedVcpTools: new Set(),
        expandedGlobalPlaceholders: new Set()
    };

    const rendered = await replaceOtherVariables(
        'A={{InfSciCalculator}}\nDUP={{InfSciCalculator}}\nCAT={{InfCatalog}}\nALL={{VCPAllTools}}',
        'test-model',
        'system',
        context
    );
    assert.match(rendered, /### SciCalculator/);
    assert.equal((rendered.match(/### SciCalculator/g) || []).length, 1, 'Inf placeholder deduplicated');
    assert.match(rendered, /# VCP 可用工具速查目录/);
    assert.doesNotMatch(rendered.split('ALL=')[1], /### SciCalculator \(科学计算器\)\n- SciCalculator\(/, 'VCPAllTools stays unpolluted');

    // 3. Multi-tenant createNodeToolScope does NOT overwrite global manager.individualInfDescriptions
    const fakeWss = {
        getDistributedToolManifests: (id) => id === 'dist-A'
            ? new Map([['CloudOnly', {
                name: 'CloudOnly',
                displayName: '[云端] 云端专属',
                isDistributed: true,
                serverId: 'dist-A',
                pluginType: 'synchronous',
                entryPoint: { command: 'node x.js' },
                capabilities: { invocationCommands: [{ command: 'Ping', description: 'ping cloud' }] }
            }]])
            : new Map(),
        getDistributedServerSnapshot: () => []
    };

    const scoped = createNodeToolScope(manager, fakeWss, `dist-A.${randomUUID()}`);
    assert.ok(scoped.getIndividualInfDescriptions().has('InfCloudOnly'));
    assert.equal(manager.getIndividualInfDescriptions().has('InfCloudOnly'), false, 'global Inf map stays isolated');
});

test('ToolQuery supports batch targetTools, mode=inf, and mode=list while preserving full mode', () => {
    const plugins = new Map([
        [biliManifest.name, biliManifest],
        [calcManifest.name, calcManifest],
        ['HiddenBridge', {
            name: 'HiddenBridge',
            agentCallable: false,
            capabilities: { invocationCommands: [{ command: 'Secret', description: 'internal' }] }
        }]
    ]);
    toolQuery.initialize({}, { pluginManager: { plugins } });

    // Batch Inf query
    const batchInf = toolQuery.processToolCall({
        targetTools: ['BilibiliFetch', 'SciCalculator'],
        mode: 'inf'
    });
    assert.match(batchInf, /### BilibiliFetch/);
    assert.match(batchInf, /-\s+fetch_video\(url:string/);
    assert.match(batchInf, /-\s+get_up_videos\(mid:string/);
    assert.match(batchInf, /### SciCalculator/);
    assert.match(batchInf, /-\s+SciCalculator\(expression:string\)/);
    assert.doesNotMatch(batchInf, /<<<\[TOOL_REQUEST\]>>>/);

    // Comma-separated string in mode=inf
    const commaInf = toolQuery.processToolCall({
        targetTool: 'BilibiliFetch, SciCalculator',
        mode: 'inf'
    });
    assert.equal(commaInf, batchInf);

    // List mode with keyword filter and internal exclusion
    const listAll = toolQuery.processToolCall({ mode: 'list' });
    assert.match(listAll, /BilibiliFetch/);
    assert.match(listAll, /SciCalculator/);
    assert.doesNotMatch(listAll, /HiddenBridge/);

    const listFiltered = toolQuery.processToolCall({ mode: 'list', keyword: '计算' });
    assert.match(listFiltered, /SciCalculator/);
    assert.doesNotMatch(listFiltered, /BilibiliFetch/);
});

test('SnowBridge exports JSON Schema and cmd.args string/object dialects without dropping parameters', () => {
    const instance = Object.create(snowBridge.prototype || snowBridge);
    instance.getBridgeCapabilities = () => ({});

    const exportedBili = instance.buildExportablePlugin(biliManifest, 'BilibiliFetch');
    assert.ok(exportedBili);
    const fetchCmd = exportedBili.bridgeCommands.find(c => c.commandName === 'BilibiliFetch');
    assert.ok(fetchCmd.parameters.length >= 8);
    assert.ok(fetchCmd.parameters.some(p => p.name === 'url' && p.required === true));

    const synchroLike = {
        name: 'SynchroVision',
        pluginType: 'hybridservice',
        capabilities: {
            invocationCommands: [{
                command: 'get_browser_history',
                description: '获取历史',
                args: ['limit', 'days_back', 'browser']
            }]
        }
    };
    const exportedSynchro = instance.buildExportablePlugin(synchroLike, 'SynchroVision');
    assert.deepEqual(exportedSynchro.bridgeCommands[0].parameters.map(p => p.name), [
        'limit', 'days_back', 'browser'
    ]);
});
