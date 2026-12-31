'use strict';

// Test the serialized continuation, not just the result of retrieval.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const { createDiaryDelta } = require('../modules/ragRefreshPolicy');

const first = '首轮已有的完整记录';
const extra = '工具执行后才有用的补充记录';
const rendered = `<!-- VCP_RAG_BLOCK_START {} -->* ${first}<!-- VCP_RAG_BLOCK_END -->`;
const source = { dbName: 'Book', modifiers: '', dynamicK: 2, userContent: '排查存档',
    aiContent: '已定位到写入步骤', queryVector: [1, 0], rendered };
const config = { ragRefreshTools: new Set(['Read', 'Failed', 'Scheduled']) };

function response(stream, content) {
    const choices = [{ index: 0, [stream ? 'delta' : 'message']: { content }, finish_reason: 'stop' }];
    const data = JSON.stringify({ choices });
    return stream ? { ok: true, body: Readable.from([`data: ${data}\n\ndata: [DONE]\n\n`]) }
        : { ok: true, arrayBuffer: async () => Buffer.from(data) };
}

async function run(stream, { compress = false, limit = 32000, record = true, stop = false } = {}) {
    const diaryDelta = createDiaryDelta(config, 'append');
    if (record) diaryDelta.record(source);
    const originalBody = { model: 'test', messages: [
        { role: 'system', content: rendered }, { role: 'user', content: source.userContent }
    ] };
    const searches = [], bodies = [], histories = [], client = [];
    const abortController = new AbortController();
    const calls = ['Read', 'Other', 'Failed', 'Scheduled'].map(name => ({
        name, args: { intent: `检查${name}状态`, ignored: 'not a query' }
    }));
    const result = call => ({
        success: call.name !== 'Failed', raw: { scheduled: call.name === 'Scheduled' },
        content: [{ type: 'text', text: 'raw only' }],
        contentForAI: [{ type: 'text', text: `visible ${call.name}` }]
    });
    const plugin = { async retrieveDiaryDelta(input) {
        searches.push(input);
        if (stop) abortController.abort();
        return [first, extra, extra].map(text => ({ text, fullPath: 'Book/demo.txt' }));
    } };
    const ctx = {
        ...config, diaryDelta, abortController, originalBody, initialRequestBody: originalBody,
        budgetGuard: { active: false, limit, estimate: body => JSON.stringify(body).length },
        pluginManager: { messagePreprocessors: new Map([['RAGDiaryPlugin', plugin]]) },
        isToolResultError: () => false, apiRetries: 1,
        ToolCallParser: { parse: text => text.trim() === 'CALL' ? calls : [],
            separate: normal => ({ normal, archery: [] }) },
        toolExecutor: {
            executeAll: async (batch, _ip, history) => {
                histories.push(JSON.stringify(history));
                return batch.map(result);
            }
        },
        fetchWithRetry: async (_url, options, { noteLoopDispatch }) => {
            // fetchUpstreamWithUsage omits unchanged bodies and passes rewritten ones.
            noteLoopDispatch?.('test', stream ? options.body : undefined);
            bodies.push(JSON.parse(options.body));
            return response(stream, bodies.length === 1 ? 'CALL' : 'done');
        }
    };
    if (compress) ctx.loopCompaction = {
        atBreakpoint() {}, noteBatch() {}, noteSent() {}, noteUsage() {}, noteRequestIn() {},
        async spliceAt(messages) {
            if (bodies.length !== 1) return null;
            const index = messages.findIndex(m => m.content?.includes?.(extra));
            if (index < 0) return null;
            messages.splice(1, index, { role: 'user', content: '<context_checkpoint>存档</context_checkpoint>' });
            return { replaced: index + 1, kept: messages.length - 2 };
        }
    };
    const res = { writableEnded: false, destroyed: false,
        write(text, cb) { client.push(String(text)); cb?.(); },
        end() { this.writableEnded = true; }, send(text) { client.push(String(text)); this.end(); } };
    await new (stream ? StreamHandler : NonStreamHandler)(ctx).handle({}, res, response(stream, 'CALL'));
    assert.ok(!client.join('').includes(extra));
    assert.ok(!histories.join('').includes(extra));
    assert.ok(!JSON.stringify(originalBody).includes(extra));
    return { bodies, searches };
}

for (const stream of [false, true]) {
    test(`append only a new reference, leave history intact (stream=${stream})`, async () => {
        const { bodies, searches } = await run(stream);
        assert.equal(bodies.length, 2);
        for (const body of bodies) {
            assert.equal(body.messages[0].content, rendered);
            assert.equal(JSON.stringify(body).split(extra).length, 2);
            assert.equal(JSON.stringify(body).split(first).length, 2);
        }
        assert.equal(searches.length, 1);
        assert.deepEqual(searches[0].sources.map(s => s.dbName), ['Book']);
        assert.match(searches[0].evidence, /检查Read状态/);
        assert.match(searches[0].evidence, /visible Read/);
        assert.doesNotMatch(searches[0].evidence, /Other|Failed|Scheduled|raw only|not a query/);
    });
    test(`a simulated splice allows missing text to be retrieved again (stream=${stream})`, async () => {
        const { bodies, searches } = await run(stream, { compress: true });
        assert.equal(searches.length, 2);
        assert.equal(bodies[1].messages[0].content, rendered);
        assert.match(bodies[1].messages[1].content, /存档/);
        assert.ok(bodies[1].messages.at(-1).content.includes(extra));
    });
    test(`skip missing scope or window and respect cancellation (stream=${stream})`, async () => {
        assert.equal((await run(stream, { record: false })).searches.length, 0);
        assert.equal((await run(stream, { limit: 50 })).searches.length, 0);
        assert.equal((await run(stream, { stop: true })).bodies.length, 0);
    });
}

test('no implicit enablement, wildcard, empty list or legacy overlap', () => {
    for (const mode of ['off', '', 'true']) assert.ok(!createDiaryDelta(config, mode));
    for (const ragRefreshTools of [null, undefined, new Set()]) {
        assert.ok(!createDiaryDelta({ ragRefreshTools }, 'append'));
    }
    assert.ok(!createDiaryDelta({ ...config, RAGMemoRefresh: true }, 'append'));
});
test('native receipts require the matching call and the dispatched body must contain the note', async () => {
    const diary = createDiaryDelta(config, 'append');
    diary.record(source);
    const batch = [];
    diary.collect(batch, { name: 'Read' }, 'id1', { success: true, content: [{ type: 'text', text: 'clue' }] });
    const messages = [{ role: 'system', content: rendered }, { role: 'assistant', content: '' },
        { role: 'tool', tool_call_id: 'id2', content: 'clue' }];
    let count = 0;
    const plugin = { async retrieveDiaryDelta() { count++; return [{ text: extra, fullPath: 'Book/demo.txt' }]; } };
    const context = { initialRequestBody: { messages }, originalBody: { model: 'test' },
        abortController: new AbortController(), budgetGuard: { limit: 32000, estimate: () => 500 },
        pluginManager: { messagePreprocessors: new Map([['RAGDiaryPlugin', plugin]]) } };
    const prepare = async () => {
        const history = messages.slice();
        await diary.supplement(context, history, batch, () => false);
        return history;
    };
    await prepare();
    assert.equal(count, 0);
    messages[2].tool_call_id = 'id1';
    const prepared = await prepare();
    assert.ok(prepared.at(-1).content.includes(extra));
    diary.dispatch(null, { messages: prepared })('test', JSON.stringify({ messages }));
    const sent = await prepare();
    assert.equal(count, 2);
    diary.dispatch(null)('test', JSON.stringify({ messages: sent }));
    await prepare();
    assert.equal(count, 2);
});

test('real diary pipeline bypasses rendered cache, restricts scope and reads the whole file', async t => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const root = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'diary-delta-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'Book'));
    await fs.mkdir(path.join(root, 'Other'));
    await fs.writeFile(path.join(root, 'Other', 'two.txt'), '不是已登记日记本');
    await fs.writeFile(path.join(root, 'Book', 'one.txt'), '开头\n末段更正');
    const oldRoot = process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH = root;
    let rag;
    try {
        const singleton = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin.js');
        rag = new singleton.constructor();
    } finally {
        if (oldRoot === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = oldRoot;
    }
    const registered = [];
    const record = value => registered.push(value);
    const hits = [{ fullPath: 'Book/one.txt', score: 0.93, text: '开头' },
        { fullPath: 'Book/missing.txt', score: 0.9, text: '不应回退为分块' },
        { fullPath: 'Other/two.txt', score: 0.85, text: '其他本' }];
    let lookups = 0;
    rag.getSingleEmbeddingCached = async () => [0, 1];
    rag.vectorDBManager = {
        config: { nativeRiverQueryEnabled: true },
        executeNativeRiverQuery: async () => { lookups++; return { results: structuredClone(hits) }; },
        deduplicateResults: async rows => rows
    };
    const content = await rag._processSingleSystemMessage('[[Book日记本]]', [1, 0], '排查存档',
        '写入进度', 'fixture', 3, [], new Set(), false, 0.15, 0.5, {}, [], new Set(), [], [], [],
        false, rag._createRequestCache(), { record });
    assert.equal(registered.length, 1);
    assert.ok(content.includes(registered[0].rendered));
    assert.equal(lookups, 1);
    rag._getCachedResult = () => ({ content: 'cached output' });
    const rows = await rag.retrieveDiaryDelta({ sources: registered, evidence: '补充核对',
        signal: new AbortController().signal });
    assert.equal(lookups, 2);
    assert.deepEqual(rows.map(r => r.text), ['开头\n末段更正']);
});
test('HTTP loopback: unchanged dispatch confirms a single lookup across two calls', async t => {
    const { EventEmitter } = require('node:events');
    const ChatCompletionHandler = require('../modules/chatCompletionHandler');
    const sent = [];
    const call = '<<<[TOOL_REQUEST]\x3e>>\ntool_name:「\u59cb」Read「\u672b」\n<<<[END_TOOL_REQUEST]\x3e>>';
    const server = require('node:http').createServer(async (req, res) => {
        let raw = '';
        req.setEncoding('utf8');
        for await (const part of req) raw += part;
        sent.push(JSON.parse(raw));
        const content = sent.length <= 2 ? call : 'done';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const previous = process.env.RAGMemoDeltaMode;
    t.after(() => {
        server.close();
        server.closeAllConnections?.();
        if (previous === undefined) delete process.env.RAGMemoDeltaMode;
        else process.env.RAGMemoDeltaMode = previous;
    });
    process.env.RAGMemoDeltaMode = 'append';
    let lookups = 0;
    const plugin = { async retrieveDiaryDelta() { lookups++; return [{ text: extra, fullPath: 'Book/a.txt' }]; } };
    const handler = new ChatCompletionHandler({
        ...config, apiUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'fixture', activeRequests: new Map(),
        modelRedirectHandler: { redirectModelForBackend: model => model },
        pluginManager: {
            messagePreprocessors: new Map([['RAGDiaryPlugin', plugin]]), plugins: new Map(),
            preprocessorOrder: ['RAGDiaryPlugin'],
            async executeMessagePreprocessor(name, messages, options) {
                options.diaryDelta.record(source);
                return [{ role: 'system', content: rendered }, ...messages];
            },
            getAllPlaceholderValues: () => new Map(), getIndividualPluginDescriptions: () => new Map(),
            getResolvedPluginConfigValue: () => undefined, getPlugin: () => null
        },
        writeDebugLog: async () => {}, writeChatLog: () => {}, apiRetries: 0, apiConnectionTimeoutMs: 2000
    });
    handler.toolExecutor.executeAll = async calls => calls.map(() => ({
        success: true, content: [{ type: 'text', text: 'same clue' }]
    }));
    const body = { model: 'test', stream: false, contextTokenLimit: 32000, messages: [{ role: 'user', content: 'check' }] };
    const res = Object.assign(new EventEmitter(), {
        statusCode: 200, status(code) { this.statusCode = code; return this; },
        setHeader() {}, getHeader() {}, getHeaders: () => ({}),
        end() { this.writableEnded = true; this.emit('finish'); }, send() { this.end(); }, json() { this.end(); }
    });
    await handler.handle(Object.assign(new EventEmitter(), { ip: '127.0.0.1', headers: {}, body }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(sent.map(b => JSON.stringify(b.messages).split(extra).length - 1), [0, 1, 1]);
    assert.equal(lookups, 1);
});