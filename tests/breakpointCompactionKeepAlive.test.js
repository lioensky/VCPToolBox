'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const ChatCompletionHandler = require('../modules/chatCompletionHandler');
const { CHECKPOINT_PROMPT } = require('../modules/vcpLoop/breakpointCompactionPrompt');

const { createCompactionKeepAlive } = ChatCompletionHandler;
const CHECKPOINT = '<context_checkpoint>\n### 1. 目标\n- 继续处理请求\n</context_checkpoint>';

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

function setup(stream = true) {
    const res = new EventEmitter();
    const controller = new AbortController();
    const headers = new Map();
    const writes = [];
    const timers = new Set();
    let pulses = 0;
    let externallyAborted = false;
    res.status = code => { res.statusCode = code; return res; };
    res.setHeader = (key, value) => {
        assert.ok(!res.headersSent);
        headers.set(key.toLowerCase(), value);
    };
    res.flushHeaders = () => { res.headersSent = true; };
    res.write = value => { writes.push(value); return true; };
    const keepAlive = createCompactionKeepAlive({
        res,
        signal: controller.signal,
        stream,
        isAborted: () => Boolean(controller.signal.aborted || externallyAborted),
        onPulse: () => { pulses++; },
        setIntervalFn(fn, ms) {
            assert.equal(ms, 10000);
            const timer = { fn, unref() {} };
            timers.add(timer);
            return timer;
        },
        clearIntervalFn(timer) { timers.delete(timer); },
    });
    return {
        res, headers, controller, writes, timers,
        get pulses() { return pulses; },
        markExternallyAborted() { externallyAborted = true; },
        begin: keepAlive.start,
        stop: keepAlive.stop,
        tick: () => { for (const timer of timers) timer.fn(); },
    };
}

function createMockSseResponse() {
    const res = new EventEmitter();
    const headers = new Map();
    const chunks = [];
    res.headersSent = false;
    res.writableEnded = false;
    res.destroyed = false;
    res.statusCode = 200;
    res.status = code => { res.statusCode = code; return res; };
    res.setHeader = (key, value) => {
        assert.ok(!res.headersSent, `setHeader(${key}) called after headersSent`);
        headers.set(String(key).toLowerCase(), value);
    };
    res.getHeader = key => headers.get(String(key).toLowerCase());
    res.getHeaders = () => Object.fromEntries(headers);
    res.flushHeaders = () => { res.headersSent = true; };
    res.write = (chunk, encoding, callback) => {
        res.headersSent = true;
        chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        const cb = typeof encoding === 'function' ? encoding : callback;
        cb?.();
        return true;
    };
    res.end = (chunk, encoding, callback) => {
        if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        }
        res.headersSent = true;
        res.writableEnded = true;
        const cb = typeof encoding === 'function' ? encoding : callback;
        cb?.();
        res.emit('finish');
    };
    res.send = payload => {
        res.end(payload);
        return res;
    };
    res.json = payload => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
        return res;
    };
    return { res, headers, chunks };
}

async function setupHandlerHarness(t, onMainRequest) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-keepalive-handler-'));
    const prevDir = process.env.LoopCompactionDir;
    const prevGuard = process.env.ContextBudgetGuard;
    process.env.LoopCompactionDir = dir;
    process.env.ContextBudgetGuard = 'enforce';

    const checkpointGate = deferred();
    const checkpointArrived = deferred();
    let checkpointRequests = 0;
    let mainRequests = 0;

    const server = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        const lastContent = body.messages?.at(-1)?.content;
        if (lastContent === CHECKPOINT_PROMPT) {
            checkpointRequests++;
            checkpointArrived.resolve();
            await checkpointGate.promise;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: CHECKPOINT }, finish_reason: null }] })}\n\n`);
            res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
            return;
        }
        mainRequests++;
        await onMainRequest(body, req, res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    t.after(() => {
        if (prevDir === undefined) delete process.env.LoopCompactionDir;
        else process.env.LoopCompactionDir = prevDir;
        if (prevGuard === undefined) delete process.env.ContextBudgetGuard;
        else process.env.ContextBudgetGuard = prevGuard;
        server.close();
        server.closeAllConnections?.();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const activeRequests = new Map();
    const chatLogs = [];
    const handler = new ChatCompletionHandler({
        apiUrl: `http://127.0.0.1:${server.address().port}`,
        apiKey: 'test-key',
        modelRedirectHandler: { redirectModelForBackend: model => model },
        pluginManager: {
            messagePreprocessors: new Map(),
            plugins: new Map(),
            preprocessorOrder: [],
            getAllPlaceholderValues: () => new Map(),
            getIndividualPluginDescriptions: () => new Map(),
            getResolvedPluginConfigValue: () => undefined,
            getPlugin: () => null,
        },
        activeRequests,
        writeDebugLog: async () => {},
        writeChatLog: (reqBody, logs) => chatLogs.push({ reqBody, logs }),
        apiRetries: 0,
        apiRetryDelay: 10,
        apiConnectionTimeoutMs: 2000,
    });

    const buildLargeMessages = () => [
        { role: 'system', content: '你是助手。' },
        { role: 'user', content: '先前的问题' },
        { role: 'assistant', content: '长历史回复，'.repeat(8000) },
        { role: 'user', content: '继续处理' },
    ];

    return {
        handler,
        activeRequests,
        chatLogs,
        checkpointGate,
        checkpointArrived,
        buildLargeMessages,
        get counts() { return { checkpointRequests, mainRequests }; },
    };
}

test('blocking compaction sends immediate SSE headers, renews activity and keeps comment-only heartbeats beyond 500 seconds', () => {
    const t = setup();
    t.begin();
    t.begin();
    assert.equal(t.res.statusCode, 200);
    assert.equal(t.res.headersSent, true);
    assert.equal(t.headers.get('content-type'), 'text/event-stream');
    assert.equal(t.timers.size, 1);
    assert.equal(t.writes.length, 1);
    assert.equal(t.pulses, 1);
    for (let i = 0; i < 90; i++) t.tick();
    assert.equal(t.writes.length, 91);
    assert.equal(t.pulses, 91);
    assert.ok(t.writes.every(value => value === ': vcp-compaction-keepalive\n\n'));
    t.stop();
    t.stop();
    t.tick();
    assert.equal(t.writes.length, 91);
    assert.equal(t.timers.size, 0);
    assert.equal(t.res.listenerCount('close'), 0);
    assert.equal(t.res.listenerCount('finish'), 0);
    assert.equal(getEventListeners(t.controller.signal, 'abort').length, 0);
});

test('non-stream and unavailable responses do not start a heartbeat', () => {
    for (const state of ['nonstream', 'destroyed', 'writableEnded', 'headersSent', 'aborted', 'externalAbort']) {
        const t = setup(state !== 'nonstream');
        if (state === 'aborted') t.controller.abort();
        else if (state === 'externalAbort') t.markExternallyAborted();
        else if (state !== 'nonstream') t.res[state] = true;
        t.begin();
        assert.equal(t.timers.size, 0);
        assert.equal(t.writes.length, 0);
    }
});

test('abort, close, finish and write failures immediately release the heartbeat', () => {
    for (const state of ['abort', 'close', 'finish', 'writeError']) {
        const t = setup();
        t.begin();
        if (state === 'abort') t.controller.abort();
        else if (state === 'writeError') {
            t.res.write = () => { throw new Error('closed'); };
            t.tick();
        } else t.res.emit(state);
        assert.equal(t.timers.size, 0);
        assert.equal(getEventListeners(t.controller.signal, 'abort').length, 0);
        assert.equal(t.res.listenerCount('close'), 0);
        assert.equal(t.res.listenerCount('finish'), 0);
        t.tick();
        assert.equal(t.writes.length, 1);
    }
});

test('heartbeat respects downstream backpressure while still renewing request activity', () => {
    const t = setup();
    t.begin();
    t.res.writableNeedDrain = true;
    t.tick();
    assert.equal(t.writes.length, 1);
    assert.equal(t.pulses, 2);
    t.res.writableNeedDrain = false;
    t.tick();
    assert.equal(t.writes.length, 2);
    assert.equal(t.pulses, 3);
    t.stop();
});

test('aborting during blocking request-start compaction halts cleanly without emitting false ContextBudgetExceededError', { timeout: 5000 }, async t => {
    const h = await setupHandlerHarness(t, async (_body, _req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
    });
    const { res, headers, chunks } = createMockSseResponse();
    const req = new EventEmitter();
    req.ip = '127.0.0.1';
    req.headers = {};
    req.body = {
        requestId: 'req-abort-budget-1',
        model: 'test-model',
        stream: true,
        contextTokenLimit: 5000,
        messages: h.buildLargeMessages(),
        vcpchatExtensions: { loopCompaction: { mode: 'on', hardLine: 10000, waitLine: 15000 } },
    };

    const runPromise = h.handler.handle(req, res);
    await h.checkpointArrived.promise;

    assert.equal(res.headersSent, true);
    assert.equal(headers.get('x-vcp-tool-loop-handoff'), '1');
    assert.deepEqual(chunks, [': vcp-compaction-keepalive\n\n']);

    const active = h.activeRequests.get('req-abort-budget-1');
    assert.ok(active);
    active.aborted = true;
    active.abortReason = 'explicit_interrupt';
    active.abortController.abort();

    await runPromise;
    h.checkpointGate.resolve();

    assert.equal(h.counts.mainRequests, 0);
    assert.equal(chunks.some(chunk => chunk.includes('vcp_context_budget')), false);
    assert.equal(res.writableEnded, false);
});

test('early SSE preserves non-200 upstream error, ContextBudgetExceededError and upstream connection error output', { timeout: 5000 }, async t => {
    // 1. Upstream non-200 status after early SSE
    {
        const h = await setupHandlerHarness(t, async (_body, _req, res) => {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end('Bad Gateway');
        });
        const { res, chunks } = createMockSseResponse();
        const req = new EventEmitter();
        req.ip = '127.0.0.1';
        req.headers = {};
        req.body = {
            requestId: 'req-early-502',
            model: 'test-model',
            stream: true,
            messages: h.buildLargeMessages(),
            vcpchatExtensions: { loopCompaction: { mode: 'on', hardLine: 10000, waitLine: 15000 } },
        };
        const pending = h.handler.handle(req, res);
        await h.checkpointArrived.promise;
        assert.equal(res.headersSent, true);
        h.checkpointGate.resolve();
        await pending;

        const text = chunks.join('');
        assert.match(text, /\[UPSTREAM_ERROR\].*502/);
        assert.match(text, /data: \[DONE\]/);
        assert.equal(res.writableEnded, true);
        assert.equal(h.chatLogs.length, 1);
    }

    // 2. Outbound ContextBudgetExceededError after compaction finishes over early SSE
    {
        const h = await setupHandlerHarness(t, async () => {
            assert.fail('outbound budget rejection must not call upstream');
        });
        const { res, chunks } = createMockSseResponse();
        const req = new EventEmitter();
        req.ip = '127.0.0.1';
        req.headers = {};
        req.body = {
            requestId: 'req-early-budget',
            model: 'test-model',
            stream: true,
            contextTokenLimit: 10,
            messages: h.buildLargeMessages(),
            vcpchatExtensions: { loopCompaction: { mode: 'on', hardLine: 10000, waitLine: 15000 } },
        };
        const pending = h.handler.handle(req, res);
        await h.checkpointArrived.promise;
        h.checkpointGate.resolve();
        await pending;

        const text = chunks.join('');
        assert.match(text, /"vcp_context_budget"/);
        assert.match(text, /data: \[DONE\]/);
        assert.equal(res.writableEnded, true);
    }

    // 3. Upstream socket reset / connection failure after early SSE
    {
        const h = await setupHandlerHarness(t, async (_body, _req, res) => {
            res.socket.destroy();
        });
        const { res, chunks } = createMockSseResponse();
        const req = new EventEmitter();
        req.ip = '127.0.0.1';
        req.headers = {};
        req.body = {
            requestId: 'req-early-conn-fail',
            model: 'test-model',
            stream: true,
            messages: h.buildLargeMessages(),
            vcpchatExtensions: { loopCompaction: { mode: 'on', hardLine: 10000, waitLine: 15000 } },
        };
        const pending = h.handler.handle(req, res);
        await h.checkpointArrived.promise;
        h.checkpointGate.resolve();
        await pending;

        const text = chunks.join('');
        assert.match(text, /\[ERROR\] 代理服务器在连接上游API时失败/);
        assert.doesNotMatch(text, /流式响应中断/);
        assert.match(text, /data: \[DONE\]/);
        assert.equal(res.writableEnded, true);
        assert.equal(h.chatLogs.length, 1);
    }
});

test('early SSE followed by upstream JSON fallback emits vcp_checkpoint notice and normalizes parallel tool_calls indexes', { timeout: 5000 }, async t => {
    const h = await setupHandlerHarness(t, async (_body, _req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            id: 'chatcmpl-json-fallback',
            object: 'chat.completion',
            created: 1700000000,
            model: 'test-model',
            choices: [{
                index: 0,
                message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                        { id: 'call_a', type: 'function', function: { name: 'toolA', arguments: '{"a":1}' } },
                        { id: 'call_b', type: 'function', function: { name: 'toolB', arguments: '{"b":2}' } },
                    ],
                },
                finish_reason: 'tool_calls',
            }],
        }));
    });
    const { res, chunks } = createMockSseResponse();
    const req = new EventEmitter();
    req.ip = '127.0.0.1';
    req.headers = {};
    req.body = {
        requestId: 'req-json-fallback',
        model: 'test-model',
        stream: true,
        tools: [
            { type: 'function', function: { name: 'toolA', parameters: { type: 'object' } } },
            { type: 'function', function: { name: 'toolB', parameters: { type: 'object' } } },
        ],
        messages: h.buildLargeMessages(),
        vcpchatExtensions: { loopCompaction: { mode: 'on', hardLine: 10000, waitLine: 15000 } },
    };

    const pending = h.handler.handle(req, res);
    await h.checkpointArrived.promise;
    assert.equal(res.headersSent, true);
    h.checkpointGate.resolve();
    await pending;

    const fullText = chunks.join('');
    assert.match(fullText, /: vcp-compaction-keepalive/);
    assert.match(fullText, /data: \[DONE\]/);

    const dataFrames = fullText
        .split('\n')
        .filter(line => line.startsWith('data: {'))
        .map(line => JSON.parse(line.slice(6)));
    assert.equal(dataFrames.some(frame => frame.vcp_checkpoint), true);
    const terminalFrame = dataFrames.find(frame => frame.id === 'chatcmpl-json-fallback');
    assert.ok(terminalFrame);
    assert.equal(terminalFrame.object, 'chat.completion.chunk');
    assert.deepEqual(
        terminalFrame.choices[0].delta.tool_calls.map(tc => [tc.index, tc.id, tc.function.name]),
        [[0, 'call_a', 'toolA'], [1, 'call_b', 'toolB']]
    );
});
