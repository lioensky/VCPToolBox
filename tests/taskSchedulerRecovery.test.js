'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const taskScheduler = require('../routes/taskScheduler');
const ToolExecutor = require('../modules/vcpLoop/toolExecutor');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 3000) {
    for (const end = Date.now() + ms; Date.now() < end; await wait(10)) if (check()) return;
    assert.fail('等待超时');
}

function setup(t, { tasks, options = {}, execute = async () => ({ ok: true }) }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-timed-'));
    const contactsDir = path.join(root, 'contacts');
    const resultsDir = path.join(root, 'results');
    fs.mkdirSync(contactsDir);
    const file = id => path.join(contactsDir, `${id}.json`);
    for (const task of tasks) {
        fs.writeFileSync(file(task.taskId), JSON.stringify({ scheduledLocalTime: '2020-01-01T00:00:00+08:00', ...task }));
    }
    const nodes = new Map(); // serverId -> { serverName, tools }
    const local = new Set();
    const calls = [];
    const notices = [];
    const manager = Object.assign(new EventEmitter(), {
        getPlugin: name => local.has(name) || [...nodes.values()].some(node => node.tools.has(name)) ? { name } : undefined,
        async processToolCall(name, args, _ip, source, executionOptions) {
            calls.push({ name, args, source, pinned: executionOptions?.pinnedServerId });
            const pinned = executionOptions?.pinnedServerId;
            const found = pinned && pinned !== 'local' ? nodes.get(pinned)?.tools.has(name) : this.getPlugin(name);
            if (!found) throw new Error(`Plugin "${name}" not found for tool call.`);
            return execute(name);
        },
    });
    const socket = {
        broadcast: message => notices.push(message.data),
        getDistributedToolManifests: id => nodes.get(id)?.tools,
        getDistributedServerSnapshot: () => [...nodes].map(([serverId, node]) => ({ serverId, serverName: node.serverName, connected: true })),
    };
    t.after(async () => {
        taskScheduler.shutdown();
        await wait(30);
        fs.rmSync(root, { recursive: true, force: true });
    });
    return {
        calls, notices, local, file, manager,
        get nodes() { return [...nodes.values()]; },
        exists: id => fs.existsSync(file(id)),
        result: id => JSON.parse(fs.readFileSync(path.join(resultsDir, `${id}.json`), 'utf8')),
        start: () => taskScheduler.initialize(manager, socket, false, { contactsDir, resultsDir, ...options }),
        // 与真实注册顺序一致：事件先触发，节点清单随后写入。
        connect(serverId, serverName, tools) {
            manager.emit('tools_changed', { reason: 'distributed_register', serverId });
            nodes.set(serverId, { serverName, tools: new Map(tools.map(name => [name, {}])) });
        },
        disconnect: serverId => nodes.delete(serverId),
    };
}

const call = (name, args = {}) => ({ tool_call: { tool_name: name, arguments: args } });

test('an expired task for an available tool runs once at startup', async t => {
    const ctx = setup(t, { tasks: [{ taskId: 'a', ...call('Demo') }] });
    ctx.local.add('Demo');
    ctx.start();
    await until(() => !ctx.exists('a'));
    assert.equal(ctx.calls.length, 1);
    assert.equal(ctx.result('a').status, 'success');
    assert.equal(ctx.notices.at(-1).status, 'success');
});

test('a task whose distributed tool is not registered yet is kept and runs once after registration', async t => {
    const ctx = setup(t, { tasks: [{ taskId: 'b', ...call('RemoteDemo') }] });
    ctx.start();
    await until(() => ctx.notices.some(n => n.status === 'waiting'));
    assert.equal(ctx.exists('b'), true);
    assert.equal(ctx.calls.length, 0);
    ctx.connect('dist-1', 'PC', ['Other']);
    await wait(50);
    assert.equal(ctx.exists('b'), true);
    ctx.connect('dist-2', 'PC2', ['RemoteDemo']);
    ctx.connect('dist-2', 'PC2', ['RemoteDemo']);
    await until(() => !ctx.exists('b'));
    ctx.connect('dist-3', 'PC3', ['RemoteDemo']);
    await wait(50);
    assert.equal(ctx.calls.length, 1);
    assert.equal(ctx.result('b').status, 'success');
});

test('a task naming a target device waits for that device, not for any device with the tool', async t => {
    const ctx = setup(t, { tasks: [{ taskId: 'i', ...call('RemoteDemo', { _target_device: 'PC' }) }] });
    ctx.manager.distributedRouter = {};
    ctx.manager.getPlugin = name => {
        const [tool, device] = name.split('#');
        return ctx.nodes.some(node => node.tools.has(tool) && (!device || node.serverName === device)) ? { name: tool } : undefined;
    };
    ctx.connect('dist-1', 'OtherPC', ['RemoteDemo']);
    ctx.start();
    await until(() => ctx.notices.some(n => n.status === 'waiting'));
    assert.equal(ctx.calls.length, 0);
    ctx.connect('dist-2', 'PC', ['RemoteDemo']);
    await until(() => !ctx.exists('i'));
    assert.equal(ctx.calls.length, 1);
    assert.equal(ctx.calls[0].args._target_device, 'PC');
});

test('a pinned task follows the same device after it reconnects with a new server id', async t => {
    const ctx = setup(t, { tasks: [{ taskId: 'c', pinnedServerId: 'dist-old', pinnedServerName: 'PC', ...call('RemoteDemo') }] });
    ctx.connect('dist-x', 'OtherPC', ['RemoteDemo']);
    ctx.start();
    await until(() => ctx.notices.some(n => n.status === 'waiting'));
    assert.equal(ctx.calls.length, 0);
    ctx.connect('dist-new', 'PC', ['RemoteDemo']);
    await until(() => !ctx.exists('c'));
    assert.deepEqual(ctx.calls.map(c => c.pinned), ['dist-new']);
});

test('a pinned task does not guess between two devices with the same name', async t => {
    const ctx = setup(t, { tasks: [{ taskId: 'd', pinnedServerId: 'dist-old', pinnedServerName: 'PC', ...call('RemoteDemo') }] });
    ctx.connect('dist-1', 'PC', ['RemoteDemo']);
    ctx.connect('dist-2', 'PC', ['RemoteDemo']);
    ctx.start();
    await until(() => ctx.notices.some(n => n.status === 'waiting'));
    assert.equal(ctx.calls.length, 0);
    assert.equal(ctx.exists('d'), true);
});

test('an execution error is reported once and never retried', async t => {
    const ctx = setup(t, { tasks: [{ taskId: 'e', ...call('Demo') }], execute: async () => { throw new Error('sent but timed out'); } });
    ctx.local.add('Demo');
    ctx.start();
    await until(() => !ctx.exists('e'));
    ctx.connect('dist-1', 'PC', ['Demo']);
    await wait(50);
    assert.equal(ctx.calls.length, 1);
    assert.equal(ctx.result('e').status, 'error');
});

test('directory events during a running task do not run it again', async t => {
    let finish;
    const ctx = setup(t, { tasks: [{ taskId: 'f', ...call('Demo') }], execute: () => new Promise(resolve => { finish = resolve; }) });
    ctx.local.add('Demo');
    ctx.start();
    await until(() => ctx.calls.length === 1);
    fs.appendFileSync(ctx.file('f'), '\n');
    await wait(150);
    assert.equal(ctx.calls.length, 1);
    finish({});
    await until(() => !ctx.exists('f'));
});

test('a waiting task is cancelled by deleting its file and expires after the wait limit', async t => {
    const ctx = setup(t, { tasks: [{ taskId: 'g', ...call('RemoteDemo') }, { taskId: 'h', ...call('Missing') }], options: { toolWaitMs: 400 } });
    ctx.start();
    await until(() => ctx.notices.length === 2);
    fs.unlinkSync(ctx.file('g'));
    await wait(30);
    ctx.connect('dist-1', 'PC', ['RemoteDemo']);
    await until(() => !ctx.exists('h'));
    assert.deepEqual(ctx.calls.map(c => c.name), ['Missing']);
    assert.equal(ctx.result('h').status, 'error');
});

test('the scheduler starts after the WebSocket service', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(source.indexOf('taskScheduler.initialize(') > source.indexOf('webSocketServer.initialize('));
});

test('scheduling a call on a distributed device records the device name', async t => {
    const executor = Object.create(ToolExecutor.prototype);
    executor.webSocketServer = {
        broadcast() {},
        getDistributedServerSnapshot: () => [{ serverId: 'dist-1', serverName: 'PC' }],
    };
    executor.pluginManager = { getPlugin: () => ({}), resolveToolDestination: name => ({ name, serverId: 'dist-1' }) };
    let saved;
    t.mock.method(require('fs').promises, 'mkdir', async () => {});
    t.mock.method(require('fs').promises, 'writeFile', async (_file, text) => { saved = JSON.parse(text); });
    const result = await executor._scheduleTimedToolCall({ name: 'RemoteDemo', args: { timely_contact: new Date(Date.now() + 3600000).toISOString() } });
    assert.equal(result.success, true);
    assert.equal(saved.pinnedServerId, 'dist-1');
    assert.equal(saved.pinnedServerName, 'PC');
});
