'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bridge = require('../Plugin/VCPToolBridge/index.js');
const { EventEmitter } = require('node:events');

test('distributed bridge accepts a single HumanTool JSON call and preserves legacy dispatch', async () => {
    const replies = [], calls = [];
    const plugin = {
        name: 'LightMemo', capabilities: { invocationCommands: [{
            commandIdentifier: 'MemoryAB', invocation: { command: 'memory_ab' },
            parameters: [{ name: 'query', type: 'string', required: true }]
        }] }
    };
    const manager = {
        plugins: new Map([[plugin.name, plugin]]),
        processToolCall(name, args) {
            calls.push({ name, args });
            return { taskId: calls.length === 1 ? 'demo-job' : 'legacy-job' };
        }
    };
    const instance = Object.create(bridge);
    instance.taskToClientMap = new Map();
    instance.wss = { sendMessageToClient: (id, packet) => replies.push({ id, ...packet }) };
    const client = 'dist-fixture';
    await instance.handleGetManifests(client, { data: { requestId: 'list' } }, manager);
    assert.ok(replies[0].data.features.includes('functionCall'));
    const method = replies[0].data.plugins[0].capabilities.invocationCommands
        .find(c => c.commandIdentifier === 'MemoryAB');
    assert.equal(method.invocation.command, 'memory_ab');
    assert.ok(method.parameters.some(p => p.name === 'query' && p.required));

    const args = { query: 'demo', command: 'memory_ab', k: 2, query_parts: ['a', 'b'], compare_jev: false };
    const call = { function: { name: 'LightMemo', arguments: JSON.stringify(args) } };
    const send = data => instance.handleExecuteTool(client, { data }, manager);
    await send({ requestId: 'new', call });
    assert.deepEqual(replies[1], { id: 'fixture', type: 'vcp_tool_result',
        data: { requestId: 'new', status: 'success', result: { taskId: 'demo-job' } } });
    await send({ requestId: 'old', toolName: 'LightMemo', toolArgs: args });
    await send({ requestId: 'mixed', call, toolName: 'Other', toolArgs: {} });
    await send({ requestId: 'batch', call: { tool_calls: [call, call] } });
    assert.deepEqual(replies.slice(2).map(r => r.data.status), ['success', 'error', 'error']);
    assert.deepEqual(calls, [{ name: 'LightMemo', args }, { name: 'LightMemo', args }]);
});

const manifest = (name, description) => ({
    name, displayName: name, description, pluginType: 'hybridservice',
    entryPoint: { script: `${name}.js` }, communication: { protocol: 'direct', timeout: 1000 },
    capabilities: { invocationCommands: [{ command: 'Read', description }] }
});

test('manifest exports plugin type and only the declared positive timeout from communication', async () => {
    const sync = { ...manifest('Snapshot', 'snapshot'), pluginType: 'synchronous',
        communication: { protocol: 'stdio', timeout: 90000 } };
    const asyncPlugin = { ...manifest('Render', 'render'), pluginType: 'asynchronous',
        communication: { protocol: 'stdio', timeout: 0 } };
    const plugins = new Map([[sync.name, sync], [asyncPlugin.name, asyncPlugin]]);
    let reply;
    const instance = Object.create(bridge);
    instance.wss = { sendMessageToClient: (_, packet) => { reply = packet.data; } };
    await instance.handleGetManifests('dist-fixture', { data: { requestId: 'list' } }, { plugins });
    assert.deepEqual(reply.plugins.map(({ pluginType, communication }) => [pluginType, communication]), [
        ['synchronous', { timeout: 90000 }], ['asynchronous', undefined]
    ]);
});

test('bridge only executes exported local plugins; ambiguous task ids settle both callers without sharing results', async () => {
    const replies = [], executed = [];
    const pm = new EventEmitter();
    pm.plugins = new Map([
        ['Local', manifest('Local', 'available')],
        ['Remote', { ...manifest('Remote', 'other'), isDistributed: true }],
        ['Hidden', manifest('Hidden', 'excluded')]
    ]);
    pm.processToolCall = async name => { executed.push(name); return { taskId: 'shared' }; };
    const instance = Object.assign(Object.create(bridge), {
        pluginManager: pm, taskToClientMap: new Map(), config: { Excluded_Tools: 'Hidden' },
        wss: { sendMessageToClient: (id, packet) => replies.push([id, packet.data]) }
    });
    instance.setupEventListeners();
    const send = (id, name, args = {}) => instance.handleExecuteTool(`dist-${id}`, {
        data: { requestId: `req-${id}`, toolName: name, toolArgs: args }
    }, pm);
    await send('A', 'Remote');
    await send('A', 'Hidden');
    await send('A', 'Local', { _target_device: 'B' });
    assert.deepEqual(executed, []);
    assert.ok(replies.every(([, data]) => data.status === 'error'));
    replies.length = 0;
    await send('A', 'Local');
    await send('B', 'Local');
    pm.emit('vcp_log', { taskId: 'shared', content: 'ambiguous' });
    for (let i = 0; i < 2; i++) pm.emit('plugin_async_callback', { taskId: 'shared', data: 'ambiguous' });
    assert.deepEqual(replies.map(([id, data]) => [id, data.requestId, data.status]), [
        ['A', 'req-A', 'success'], ['A', 'req-A', 'error'], ['B', 'req-B', 'error']
    ]);
    await send('C', 'Local');
    pm.emit('plugin_async_callback', { taskId: 'shared', data: 'done' });
    assert.deepEqual(replies.at(-1), ['C', { requestId: 'shared', status: 'success', result: 'done' }]);
});
