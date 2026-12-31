'use strict';

const test = require('node:test');
test.after(() => require.cache[require.resolve('../Plugin')]?.exports.toolApprovalManager.shutdown());
const assert = require('node:assert/strict');
const bridge = require('../Plugin/VCPToolBridge/index.js');

test('internal plugins keep backend discovery and stay out of model calls', async t => {
    const ToolExecutor = require('../modules/vcpLoop/toolExecutor');
    const manager = Object.create(require('../Plugin'));
    const internal = {
        name: 'InternalFixture', displayName: 'Internal fixture', pluginType: 'hybridservice',
        agentCallable: false, capabilities: { invocationCommands: [
            { commandIdentifier: 'ResolveContext', description: 'Internal command' }
        ] }
    };
    const normal = require('../Plugin/LightMemo/plugin-manifest.json');
    manager.plugins = new Map([[internal.name, internal], [normal.name, normal]]);
    manager.individualPluginDescriptions = new Map();
    manager.buildVCPDescription();
    assert.deepEqual([...manager.getIndividualPluginDescriptions().keys()], ['VCPLightMemo']);
    const detail = await manager.getPluginRegistryDetail(internal.name);
    assert.equal(detail.plugin.enabled, true);
    assert.equal(detail.plugin.placeholder, null);

    const instance = Object.create(bridge);
    let reply;
    instance.wss = { sendMessageToClient: (_, message) => { reply = message; } };
    await instance.handleGetManifests('dist-fixture', { data: { requestId: 'list' } }, manager);
    const exported = reply.data.plugins.find(p => p.name === internal.name);
    assert.equal(exported.agentCallable, false);
    assert.equal(exported.capabilities.invocationCommands[0].commandIdentifier, 'ResolveContext');

    const executor = new ToolExecutor({ pluginManager: manager, webSocketServer: { broadcast() {} } });
    const args = { command: 'ResolveContext', messages: [] };
    const result = await executor.execute({ name: internal.name, args }, null);
    assert.equal(result.success, false);
    assert.match(result.error, /未开放模型调用/);
    const timed = await executor.execute({ name: internal.name, args: { ...args, timely_contact: 'invalid' } }, null);
    assert.equal(timed.error, result.error);
    // A route can resolve to a different manifest than the original name.
    manager.distributedRouter = { prepareToolCall: () => ({ plugin: internal }) };
    const begin = t.mock.method(require('../modules/toolCallRecordStore'), 'beginRecord', () => null);
    await assert.rejects(manager.processToolCall(normal.name, args, null, 'post', {
        toolCallRecordManaged: true, toolCallRecordHandle: null
    }), /未开放模型调用/);
    assert.equal(begin.mock.callCount(), 0);
});
