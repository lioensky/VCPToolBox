'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const store = require('../modules/asyncResultStore');
const { createDefaultExecutionBridgeRegistry } = require('../modules/pluginBridgeRegistry');
const runner = require('../Plugin/AsyncToolRunner/AsyncToolRunner.js');

const origin = { agentId: '_Agent_1798_1', topicId: 'topic_1798427032563' };
const settle = () => new Promise(resolve => setImmediate(resolve));
const tempRoot = () => fs.mkdtemp(path.join(os.tmpdir(), 'async-delivery-'));
const readResult = async (root, plugin, taskId) => JSON.parse(await fs.readFile(store.resultPath(root, plugin, taskId), 'utf8'));

test('readConversation keeps only two short simple ids', () => {
    assert.deepEqual(store.readConversation({ ...origin, requestId: 'x', agentName: '诺娃' }), origin);
    for (const bad of [null, { agentId: 'a' }, { agentId: 'a', topicId: 'x'.repeat(129) }, { agentId: '../a', topicId: 't' }, { agentId: 1, topicId: 't' }]) {
        assert.equal(store.readConversation(bad), null);
    }
});

test('publishAsyncResult writes the conversation, publishedAt and delivered into the result file; plugins cannot set them', async () => {
    const root = await tempRoot();
    try {
        const pushed = [];
        const pluginManager = { getPlugin: () => ({ webSocketPush: { enabled: true, targetClientType: 'VCPLog' } }) };
        const broadcast = message => pushed.push(message.data);
        await store.publishAsyncResult({ root, pluginName: 'Demo', taskId: 't1', payload: { requestId: 't1', status: 'Succeed', message: 'done' }, conversation: origin, pluginManager, broadcast });
        const written = await readResult(root, 'Demo', 't1');
        assert.deepEqual({ ...written, publishedAt: 0 }, { requestId: 't1', status: 'Succeed', message: 'done', conversation: origin, publishedAt: 0, delivered: false });
        assert.ok(Number.isFinite(written.publishedAt));
        assert.deepEqual(pushed[0], written, 'the push carries the same payload');

        // The generic callback carries no conversation: plugin-supplied origin fields are dropped.
        await store.publishAsyncResult({ root, pluginName: 'Demo', taskId: 't2', payload: { status: 'Succeed', conversation: origin, publishedAt: 1, delivered: false }, pluginManager, broadcast });
        assert.deepEqual(await readResult(root, 'Demo', 't2'), { status: 'Succeed' });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('a chat tool call through the hybrid bridge starts AsyncToolRunner with the conversation, and its result file carries it', async () => {
    let finish;
    const written = [];
    const pluginManager = { getPlugin: name => ({ name }), processToolCall: () => new Promise(resolve => { finish = resolve; }) };
    runner._setDepsForTest({ pluginManager: () => pluginManager, writeResult: async (_id, payload) => { written.push(payload); }, broadcast() {} });
    runner.initialize({});
    const bridge = createDefaultExecutionBridgeRegistry();
    const call = conversation => bridge.execute(
        { name: 'AsyncToolRunner', pluginType: 'hybridservice', communication: { protocol: 'direct' } },
        { tool: 'ComfyUIGen', prompt: 'cat' },
        {
            toolName: 'AsyncToolRunner', executionOptions: { conversation }, getServiceModule: () => runner,
            executeDirectWithTimeout: (_plugin, _name, module, args, directContext) => module.processToolCall(args, directContext),
            debugLog() {},
        });

    await call(origin);
    finish('drawn');
    await settle(); await settle();
    assert.deepEqual(written[0].conversation, origin);
    assert.equal(written[0].delivered, false);

    await call(undefined);
    finish('drawn');
    await settle(); await settle();
    assert.equal(Object.hasOwn(written[1], 'conversation'), false, 'no conversation, payload as before');
});

test('an AgentAssistant delegation publishes its result with the conversation it was started from', async t => {
    const fsSync = require('node:fs');
    const axios = require('axios');
    const assistant = require('../Plugin/AgentAssistant/AgentAssistant.js');
    const published = [];
    const original = { exists: fsSync.existsSync, read: fsSync.readFileSync };
    const isConfig = file => /AgentAssistant[\\/]config\.json$/.test(String(file));
    t.mock.method(fsSync, 'existsSync', file => isConfig(file) || original.exists(file));
    t.mock.method(fsSync, 'readFileSync', (file, ...rest) => isConfig(file)
        ? JSON.stringify({ agents: [{ baseName: 'DEMO', chineseName: '小测', modelId: 'demo' }] })
        : original.read(file, ...rest));
    t.mock.method(fsSync, 'mkdirSync', () => {});
    t.mock.method(fsSync, 'writeFileSync', () => {});
    t.mock.method(console, 'error', () => {});
    t.mock.method(store, 'publishAsyncResult', async options => { published.push(options); });
    t.mock.method(axios, 'post', async () => ({ data: { choices: [{ message: { content: '完成。\n[[Flowlock::Complete]]' } }] } }));
    assistant.initialize({ PORT: 1, Key: 'test' }, { pluginManager: {}, vcpLogFunctions: { pushVcpInfo() {} } });
    t.after(() => assistant.shutdown());

    await assistant.processToolCall({ agent_name: '小测', prompt: '整理', task_delegation: 'true' }, { conversation: origin });
    for (const end = Date.now() + 10000; !published.length && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
    assert.equal(published[0].pluginName, 'AgentAssistant');
    assert.deepEqual(published[0].conversation, origin);
});

test('undelivered results are listed until acknowledged; only those with a conversation, from the last 24 hours', async () => {
    const root = await tempRoot();
    try {
        const publish = (taskId, conversation, payload = {}) => store.publishAsyncResult({ root, pluginName: 'AgentAssistant', taskId, payload: { requestId: taskId, pluginName: 'AgentAssistant', status: 'Succeed', ...payload }, conversation });
        await publish('d-1', origin);
        await publish('d-2', origin, { status: 'Failed' });
        await publish('d-plain', null);
        // Older than a day: excluded even if the file was touched recently.
        await store.writeJson(root, store.resultPath(root, 'AgentAssistant', 'd-old'), { requestId: 'd-old', pluginName: 'AgentAssistant', conversation: origin, publishedAt: Date.now() - 25 * 3600e3, delivered: false });
        // A file whose name does not match its ids is not listed.
        await store.writeJson(root, store.resultPath(root, 'Other', 'x'), { requestId: 'd-1', pluginName: 'AgentAssistant', conversation: origin, publishedAt: Date.now(), delivered: false });
        await fs.writeFile(path.join(root, 'broken.json'), '{');

        const listed = await store.listUndelivered(root);
        assert.deepEqual(listed.map(r => [r.taskId, r.status, r.conversation]), [['d-1', 'Succeed', origin], ['d-2', 'Failed', origin]]);

        assert.equal(await store.acknowledgeAsyncResult(root, 'AgentAssistant', 'd-1'), true);
        assert.equal(await store.acknowledgeAsyncResult(root, 'AgentAssistant', 'd-1'), true, 'acknowledging twice is fine');
        assert.equal(await store.acknowledgeAsyncResult(root, 'AgentAssistant', 'd-plain'), false);
        assert.equal(await store.acknowledgeAsyncResult(root, 'AgentAssistant', 'missing'), false);
        await assert.rejects(store.acknowledgeAsyncResult(root, '../x', 'y'), { code: 'UNSAFE_PATH' });
        assert.deepEqual((await store.listUndelivered(root)).map(r => r.taskId), ['d-2']);
        const acked = await readResult(root, 'AgentAssistant', 'd-1');
        assert.equal(acked.delivered, true);
        assert.deepEqual(await store.listUndelivered(path.join(root, 'none')), []);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('delivery routes over HTTP, registered behind the general Bearer authentication', async () => {
    const root = await tempRoot();
    const express = require('express');
    const app = express();
    app.use(express.json());
    store.registerDeliveryRoutes(app, root);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/v1/async-results`;
    const ack = body => fetch(`${base}/ack`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
        await store.publishAsyncResult({ root, pluginName: 'AsyncToolRunner', taskId: 'atr-1', payload: { requestId: 'atr-1', pluginName: 'AsyncToolRunner', status: 'Succeed' }, conversation: origin });
        const listed = await (await fetch(`${base}/undelivered`)).json();
        assert.deepEqual(listed.results.map(r => r.taskId), ['atr-1']);
        assert.ok(listed.now >= listed.results[0].publishedAt);
        assert.deepEqual(await (await ack({ pluginName: 'AsyncToolRunner', taskId: 'atr-1' })).json(), { acknowledged: true });
        assert.deepEqual((await (await fetch(`${base}/undelivered`)).json()).results, []);
        assert.equal((await ack({})).status, 400);
    } finally {
        server.close();
        await fs.rm(root, { recursive: true, force: true });
    }
    const source = await fs.readFile(path.join(__dirname, '..', 'server.js'), 'utf8');
    const auth = source.indexOf('// General API authentication');
    assert.ok(auth > 0 && source.indexOf('registerDeliveryRoutes(app,') > auth);
});

for (const stream of [false, true]) {
    test(`the tool loop hands the request's conversation to tool execution: stream=${stream}`, async t => {
        const { Readable } = require('node:stream');
        const recordStore = require('../modules/toolCallRecordStore');
        t.mock.method(recordStore, 'beginRecord', () => ({ id: 'record' }));
        t.mock.method(recordStore, 'finishRecord', () => {});
        const reply = text => {
            const payload = JSON.stringify({ choices: [{ [stream ? 'delta' : 'message']: { content: text }, finish_reason: 'stop' }] });
            return stream
                ? { ok: true, body: Readable.from([`data: ${payload}\n\ndata: [DONE]\n\n`]) }
                : { ok: true, arrayBuffer: async () => Buffer.from(payload) };
        };
        const seen = [];
        const pluginManager = {
            messagePreprocessors: new Map(),
            getPlugin: () => ({}),
            async processToolCall(_name, _args, _ip, _source, options) {
                seen.push(options.conversation);
                return { content: [{ type: 'text', text: 'ok' }] };
            }
        };
        const res = {
            writableEnded: false, destroyed: false,
            write(_value, callback) { callback?.(); return true; },
            end() { this.writableEnded = true; },
            send() { this.writableEnded = true; }
        };
        const Handler = require(stream ? '../modules/handlers/streamHandler' : '../modules/handlers/nonStreamHandler');
        await new Handler({
            originalBody: { model: 'test', messages: [] },
            pluginManager,
            conversation: origin,
            abortController: new AbortController(),
            apiRetries: 1,
            ToolCallParser: require('../modules/vcpLoop/toolCallParser'),
            toolExecutor: new (require('../modules/vcpLoop/toolExecutor'))({ pluginManager, webSocketServer: { broadcast() {} } }),
            isToolResultError: () => false,
            fetchWithRetry: async () => reply('done'),
        }).handle({}, res, reply('<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」\n<<<[END_TOOL_REQUEST]>>>'));
        assert.deepEqual(seen, [origin]);
    });
}

