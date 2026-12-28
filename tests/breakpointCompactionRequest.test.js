'use strict';
// 断点压缩 request 模式：真发存档请求、只记录不拼接。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLoopCompaction } = require('../modules/vcpLoop/breakpointCompaction');
const { CHECKPOINT_PROMPT } = require('../modules/vcpLoop/breakpointCompactionPrompt');

const CHECKPOINT = '<context_checkpoint>\n### 1. 目标\n- 继续\n</context_checkpoint>';

function sse(chunks) {
    const text = chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
    return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function okStream(content = CHECKPOINT, usage = { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 980 }) {
    return sse([
        { choices: [{ index: 0, delta: { content }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
    ]);
}

function setup({ fetch, env = {} } = {}) {
    const rows = [];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-loopcompact-'));
    const controller = new AbortController();
    const loop = createLoopCompaction({
        env: { LoopCompaction: 'request', LoopCompactionHardLine: '15000', LoopCompactionDir: path.join(root, 'loop-compaction'), ...env },
        model: 'm', requestId: 'req1', write: row => rows.push(row), fetch,
    });
    loop.bindUpstream({ apiUrl: 'http://gw', apiKey: 'k-6', signal: controller.signal });
    return { loop, rows, root, controller };
}

// 一轮 prompt 达到压缩线 15000 后，在工具断点触发存档。
function sentBody() {
    return {
        model: 'gpt-x', stream: true, stream_options: { include_usage: true }, temperature: 0.3,
        tools: [{ type: 'function', function: { name: 'vcp_tool', parameters: { type: 'object' } } }],
        messages: [{ role: 'system', content: 's' }, { role: 'user', content: '请读这些文件' }],
    };
}

function runRound(loop, { serialized = false } = {}) {
    const body = sentBody();
    loop.noteRequestIn(body.messages);
    const dispatched = loop.noteSent({ round: 1, sentCount: 2, loopCount: 2, body });
    dispatched('gpt-x', serialized ? JSON.stringify(body) : undefined);
    loop.noteUsage({ prompt_tokens: 16000, completion_tokens: 100 });
    return { body, decision: loop.atBreakpoint({ kind: 'tool', gateBusy: false }) };
}

async function settle(rows, type = 'checkpoint') {
    for (let i = 0; i < 200 && !rows.some(row => row.type === type); i++) await new Promise(r => setTimeout(r, 5));
}

test('存档请求体只比实际发出的请求体多三处：末尾指令、stream:true、max_tokens', async () => {
    for (const serialized of [false, true]) {
        const calls = [];
        const { loop, rows } = setup({ fetch: async (url, init) => { calls.push({ url, init }); return okStream(); } });
        const { body, decision } = runRound(loop, { serialized });
        assert.equal(decision.decision, 'would_start');
        assert.equal(decision.B, 2);
        await settle(rows);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, 'http://gw/v1/chat/completions');
        assert.equal(calls[0].init.headers.Authorization, 'Bearer k-6');
        const sent = JSON.parse(calls[0].init.body);
        const { messages, max_tokens, stream, ...rest } = sent;
        const { messages: origMessages, stream: _s, ...origRest } = body;
        assert.deepEqual(rest, origRest); // model、tools、temperature、stream_options 原样
        assert.equal(stream, true);
        assert.equal(max_tokens, 16000);
        assert.deepEqual(messages.slice(0, -1), origMessages);
        assert.deepEqual(messages.at(-1), { role: 'user', content: CHECKPOINT_PROMPT });
    }
});

test('压缩专用 Dispatcher 独立复用，保留单次900秒设置及脱敏诊断', async () => {
    const { Agent, getGlobalDispatcher } = require('undici');
    const ordinary = getGlobalDispatcher();
    const dispatchers = [];
    const { loop, rows } = setup({
        env: { LoopCompactionTimeoutMs: '900000' },
        fetch: async (_url, init) => {
            dispatchers.push(init.dispatcher);
            const cause = Object.assign(new Error('private-test-content'), {
                name: 'HeadersTimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT',
            });
            throw new TypeError('private-test-content', { cause });
        },
    });
    runRound(loop);
    await settle(rows);
    const row = rows.find(r => r.type === 'checkpoint');
    assert.deepEqual(row.attemptResults, ['network', 'network']);
    assert.equal(dispatchers.length, 2);
    assert.ok(dispatchers[0] instanceof Agent);
    assert.equal(dispatchers[0], dispatchers[1]);
    assert.notEqual(dispatchers[0], ordinary);
    assert.equal(getGlobalDispatcher(), ordinary);
    assert.equal(row.attemptDetails.length, 2);
    for (const [i, detail] of row.attemptDetails.entries()) {
        assert.equal(detail.attempt, i + 1);
        assert.equal(detail.timeoutMs, 900000);
        assert.equal(detail.phase, 'await_headers');
        assert.equal(detail.errorName, 'TypeError');
        assert.equal(detail.errorCode, 'UND_ERR_HEADERS_TIMEOUT');
        assert.equal(detail.causeName, 'HeadersTimeoutError');
        assert.ok(detail.elapsedMs >= 0);
    }
    assert.doesNotMatch(JSON.stringify(row), /private-test-content|Bearer k-6/);
});

async function localCheckpointServer(t, handler) {
    const http = require('node:http');
    const server = http.createServer((req, res) => {
        req.resume();
        handler(res);
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    t.after(async () => {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
    });
    return 'http://127.0.0.1:' + server.address().port;
}

test('原生 fetch 配合专用 Dispatcher 能读取延迟响应头及分段 SSE', { timeout: 5000 }, async t => {
    const payload = await okStream().text();
    const apiUrl = await localCheckpointServer(t, res => {
        setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(payload.slice(0, 12));
            setTimeout(() => { if (!res.destroyed) res.end(payload.slice(12)); }, 60);
        }, 60);
    });
    const { loop, rows, controller } = setup({ env: { LoopCompactionTimeoutMs: '900000' } });
    t.after(() => controller.abort());
    loop.bindUpstream({ apiUrl, apiKey: 'test-only', signal: controller.signal });
    runRound(loop);
    await settle(rows);
    const row = rows.find(r => r.type === 'checkpoint');
    assert.ok(row);
    assert.deepEqual(row.attemptResults, ['success']);
    assert.equal(row.saved, true);
    assert.equal(row.attemptDetails[0].timeoutMs, 900000);
    assert.equal(row.attemptDetails[0].phase, 'validate');
});

test('真实 SSE 流停滞时单次总超时仍生效，两次尝试均正常终止', { timeout: 5000 }, async t => {
    const apiUrl = await localCheckpointServer(t, res => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': keepalive\n\n');
    });
    const { loop, rows, controller } = setup({ env: { LoopCompactionTimeoutMs: '250' } });
    t.after(() => controller.abort());
    loop.bindUpstream({ apiUrl, apiKey: 'test-only', signal: controller.signal });
    runRound(loop);
    await settle(rows);
    const row = rows.find(r => r.type === 'checkpoint');
    assert.ok(row);
    assert.deepEqual(row.attemptResults, ['timeout', 'timeout']);
    assert.deepEqual(row.attemptDetails.map(d => d.phase), ['read_stream', 'read_stream']);
    assert.ok(row.attemptDetails.every(d => d.timeoutMs === 250));
    assert.equal(row.saved, false);
});

test('主循环不等存档：断点同步返回时存档请求还没回来', async () => {
    let release;
    const { loop, rows } = setup({ fetch: () => new Promise(r => { release = () => r(okStream()); }) });
    const { decision } = runRound(loop);
    assert.equal(decision.decision, 'would_start');
    assert.equal(rows.some(row => row.type === 'checkpoint'), false);
    // 存档在跑时，后续断点记 pending，不再发起
    loop.noteSent({ round: 2, sentCount: 4, loopCount: 4, body: sentBody() });
    loop.noteUsage({ prompt_tokens: 17000, completion_tokens: 10 });
    assert.equal(loop.atBreakpoint({ kind: 'tool', gateBusy: false }).decision, 'pending');
    loop.noteSent({ round: 3, sentCount: 6, loopCount: 6, body: sentBody() });
    loop.noteUsage({ prompt_tokens: 18000, completion_tokens: 10 });
    assert.equal(loop.atBreakpoint({ kind: 'tool', gateBusy: false }).decision, 'pending'); // 真请求没回来，不按两轮假设算回来
    release();
    await settle(rows);
    const row = rows.find(r => r.type === 'checkpoint');
    assert.equal(row.result, 'success');
    assert.equal(row.cached, 980);
    assert.equal(row.cacheHitRate, 0.98);
    assert.equal(row.B, 2);
});

test('成功时存档写文件，记录用户原话是否原样保留', async () => {
    const quote = '请读这些文件';
    const { loop, rows, root } = setup({ fetch: async () => okStream(CHECKPOINT.replace('继续', quote)) });
    runRound(loop);
    await settle(rows);
    const row = rows.find(r => r.type === 'checkpoint');
    assert.equal(row.result, 'success');
    assert.equal(row.userQuoteKept, true);
    assert.equal(row.saved, true);
    const file = path.join(root, 'loop-compaction', 'checkpoints', 'req1-1.md');
    assert.match(fs.readFileSync(file, 'utf8'), /context_checkpoint/);
});

test('返回工具调用记为失败、马上重试一次；下一个过线的断点再发一次，失败满两次后本条回复不再发起，也绝不执行', async () => {
    let count = 0;
    const fetch = async () => {
        count++;
        return sse([
            { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'vcp_tool', arguments: '{}' } }] }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ]);
    };
    const { loop, rows } = setup({ fetch });
    runRound(loop);
    await settle(rows);
    const row = rows.find(r => r.type === 'checkpoint');
    assert.equal(row.result, 'tool_calls');
    assert.deepEqual(row.attemptResults, ['tool_calls', 'tool_calls']);
    assert.equal(count, 2);
    // 模块里没有任何工具执行入口：只读输出、分类
    assert.equal(/toolExecutor|processToolCall|executeAll/.test(fs.readFileSync(require.resolve('../modules/vcpLoop/breakpointCompaction'), 'utf8')), false);
    // 第一次失败后，下一个过线的断点拿新的消息重发
    loop.noteSent({ round: 2, sentCount: 4, loopCount: 4, body: sentBody() });
    loop.noteUsage({ prompt_tokens: 19000, completion_tokens: 10 });
    assert.equal(loop.atBreakpoint({ kind: 'tool', gateBusy: false }).decision, 'would_start');
    for (let i = 0; i < 200 && rows.filter(r => r.type === 'checkpoint').length < 2; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(count, 4);
    // 失败满两次：不再发
    loop.noteSent({ round: 3, sentCount: 6, loopCount: 6, body: sentBody() });
    loop.noteUsage({ prompt_tokens: 20000, completion_tokens: 10 });
    assert.equal(loop.atBreakpoint({ kind: 'tool', gateBusy: false }).decision, 'skipped_checkpoint_failure');
    assert.equal(count, 4);
});

test('流在中途卡住（一段时间没数据）记 stalled 并重试，记下收到了多少字；写得慢但一直有数据的不截断', async () => {
    const encoder = new TextEncoder();
    const chunk = text => encoder.encode('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + '\n\n');
    let count = 0;
    // 先给一段，然后不再有数据
    const stalls = async (_url, init) => {
        count++;
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(chunk('<context_checkpoint>写了一半'));
                init.signal.addEventListener('abort', () => controller.error(init.signal.reason));
            },
        });
        return new Response(body, { status: 200 });
    };
    const stalled = setup({ fetch: stalls, env: { LoopCompactionIdleMs: '40', LoopCompactionTimeoutMs: '5000' } });
    runRound(stalled.loop);
    await settle(stalled.rows);
    const row = stalled.rows.find(r => r.type === 'checkpoint');
    assert.deepEqual(row.attemptResults, ['stalled', 'stalled']);
    assert.deepEqual(row.attemptChars, [24, 24]);
    assert.equal(typeof row.firstByteMs, 'number');
    assert.equal(count, 2);

    // 每 20 毫秒来一点，总共 200 毫秒，超过空闲时限 60 毫秒的几倍：照样写完
    const slowButSteady = async () => {
        const parts = ['<context_checkpoint>\n', '### 1. 目标\n', '- 继续\n', ...Array(6).fill('…'), '\n</context_checkpoint>'];
        const body = new ReadableStream({
            async start(controller) {
                for (const part of parts) {
                    await new Promise(r => setTimeout(r, 20));
                    controller.enqueue(chunk(part));
                }
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                controller.close();
            },
        });
        return new Response(body, { status: 200 });
    };
    const steady = setup({ fetch: slowButSteady, env: { LoopCompactionIdleMs: '60', LoopCompactionTimeoutMs: '5000' } });
    runRound(steady.loop);
    await settle(steady.rows);
    assert.equal(steady.rows.find(r => r.type === 'checkpoint').result, 'success');
});

test('失败分类：没有存档块、HTTP 错误', async () => {
    for (const [response, expected] of [
        [() => okStream('只是一段普通回复'), 'no_checkpoint'],
        [() => okStream(''), 'empty'],
        [() => new Response('bad', { status: 502 }), 'http_502'],
    ]) {
        const { loop, rows } = setup({ fetch: async () => response() });
        runRound(loop);
        await settle(rows);
        assert.equal(rows.find(r => r.type === 'checkpoint').result, expected);
    }
});

test('按“停止”不取消在跑的存档，写完照常记下；等存档的主回复按停止马上不等；超时记 timeout', async () => {
    let count = 0;
    const hang = async (_url, init) => {
        count++;
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    };
    let release;
    const stopped = setup({ fetch: (_url, init) => {
        count++;
        return new Promise((resolve, reject) => {
            release = () => resolve(okStream());
            init.signal.addEventListener('abort', () => reject(init.signal.reason));
        });
    }, env: { LoopCompaction: 'on', LoopCompactionWaitLine: '20000' } });
    runRound(stopped.loop);
    await new Promise(r => setTimeout(r, 20));
    // 过等待线、主回复在等存档时按停止：马上不等
    stopped.loop.noteSent({ round: 2, sentCount: 4, loopCount: 4, body: sentBody() });
    stopped.loop.noteUsage({ prompt_tokens: 25000, completion_tokens: 10 });
    const waiting = stopped.loop.spliceAt([]);
    stopped.controller.abort();
    await waiting;
    assert.equal(stopped.rows.some(r => r.type === 'checkpoint'), false); // 存档还在写
    release();
    await settle(stopped.rows);
    assert.equal(stopped.rows.find(r => r.type === 'checkpoint').result, 'success');
    assert.equal(count, 1);
    count = 0;

    const slow = setup({ fetch: hang, env: { LoopCompactionTimeoutMs: '30' } });
    runRound(slow.loop);
    await settle(slow.rows);
    const row = slow.rows.find(r => r.type === 'checkpoint');
    assert.equal(row.result, 'timeout');
    assert.deepEqual(row.attemptResults, ['timeout', 'timeout']);
});

test('回复结束不取消在跑的存档', async () => {
    let release;
    const { loop, rows } = setup({ fetch: () => new Promise(r => { release = () => r(okStream()); }) });
    runRound(loop);
    loop.atBreakpoint({ kind: 'reply_end', gateBusy: false });
    loop.noteReplyEnd();
    release();
    await settle(rows);
    assert.equal(rows.find(r => r.type === 'checkpoint').result, 'success');
});

test('observe 模式不发请求', async () => {
    let count = 0;
    const { loop, rows } = setup({ fetch: async () => { count++; return okStream(); }, env: { LoopCompaction: 'observe' } });
    assert.equal(runRound(loop).decision.decision, 'would_start');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(count, 0);
    assert.equal(rows.some(r => r.type === 'checkpoint'), false);
});

test('checkpoint model override: strings and text parts only; preserve main request and media', async t => {
    for (const [content, expected] of [
        ['plain', 'flash'],
        [[{ type: 'text', text: 'text part' }], 'flash'],
        [[{ type: 'text', text: 'caption' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }], 'gpt-x'],
        [[{ type: 'input_audio', input_audio: {} }], 'gpt-x'],
    ]) {
        const calls = [];
        const { loop, rows, root } = setup({
            env: { LoopCompactionModel: ' flash ' },
            fetch: async (_, init) => { calls.push(JSON.parse(init.body)); return okStream(); },
        });
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const body = sentBody();
        body.messages[1].content = content;
        const original = structuredClone(body);
        loop.noteRequestIn(body.messages);
        loop.noteSent({ round: 1, sentCount: 2, loopCount: 2, body })('gpt-x', JSON.stringify(body));
        loop.noteUsage({ prompt_tokens: 16000, completion_tokens: 100 });
        loop.atBreakpoint({ kind: 'tool', gateBusy: false });
        await settle(rows);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].model, expected);
        assert.deepEqual(calls[0].messages.slice(0, -1), original.messages);
        assert.deepEqual(body, original);
        const log = rows.find(row => row.type === 'checkpoint');
        assert.equal(log.upstreamModel, expected);
        assert.equal(log.model, 'gpt-x');
        assert.equal(log.result, 'success');
    }
});

const route = {
    LoopCompactionModel: 'primary-test', LoopCompactionFallbackModel: 'backup-test',
    LoopCompactionSwitchMs: '45', LoopCompactionFallbackTimeoutMs: '65',
};
for (const kind of ['ok', 'timeout', 'bad', 'bothTimeout', 'length', 'media', 'disabled', 'same', '403']) {
    test('fallback: ' + kind, async t => {
        const calls = [];
        let aborted = 0;
        const env = {...route};
        if (kind === 'disabled') delete env.LoopCompactionFallbackModel;
        if (kind === 'same') env.LoopCompactionFallbackModel = 'primary-test';
        const { loop, rows, root } = setup({ env, fetch: async (_, init) => {
            calls.push(JSON.parse(init.body));
            if (kind === '403') return new Response('', {status: 403});
            if (kind === 'bothTimeout' || (kind === 'timeout' && calls.length === 1)) {
                return new Response(new ReadableStream({start(c) {
                    const timer = setInterval(() => c.enqueue(Buffer.from(': PING\n\n')), 6);
                    init.signal.addEventListener('abort', () => {
                        clearInterval(timer);
                        aborted++;
                        c.error(init.signal.reason);
                    }, {once: true});
                }}));
            }
            if (kind === 'ok') return okStream();
            if (calls.length === 1) return okStream('invalid');
            if (kind === 'length') return sse([{choices: [{delta: {content: CHECKPOINT}, finish_reason: 'length'}]}]);
            return okStream();
        }});
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const body = sentBody();
        if (kind === 'media') body.messages[1].content = [{type: 'image_url', image_url: {url: 'data:image/png;base64,AA=='}}];
        loop.noteRequestIn(body.messages);
        loop.noteSent({round: 1, sentCount: 2, loopCount: 2, body})('gpt-x');
        loop.noteUsage({prompt_tokens: 16000, completion_tokens: 100});
        loop.atBreakpoint({kind: 'tool', gateBusy: false});
        body.messages.push({role: 'user', content: 'late'});
        await settle(rows);
        const row = rows.find(r => r.type === 'checkpoint');
        assert.equal(calls.length, ['ok', '403'].includes(kind) ? 1 : 2);
        assert.equal(calls[0].model, kind === 'media' ? 'gpt-x' : 'primary-test');
        assert.equal(calls[0].messages.at(-1).content, CHECKPOINT_PROMPT);
        assert.equal(row.saved, !['bothTimeout', 'length', '403'].includes(kind));
        if (kind === 'media') {
            assert.deepEqual(row.attemptDetails.map(d => d.timeoutMs), [45, 65]);
            assert.ok(row.attemptDetails.every(d => d.textOnly === false && !d.fallback));
        }
        if (['media', 'disabled', 'same'].includes(kind)) assert.deepEqual(calls[0], calls[1]);
        else if (calls.length === 2) {
            assert.equal(calls[1].model, 'backup-test');
            assert.equal(calls[1].max_tokens, 4096);
            assert.deepEqual(calls[0].messages.slice(0, -1), calls[1].messages.slice(0, -1));
            const prompt = calls[1].messages.at(-1).content;
            assert.deepEqual(prompt.match(/^### .+$/gm), CHECKPOINT_PROMPT.match(/^### .+$/gm));
            assert.notEqual(prompt, CHECKPOINT_PROMPT);
            assert.deepEqual(row.attemptDetails.map(x => x.timeoutMs), [45, 65]);
            assert.equal(row.upstreamModel, 'backup-test');
        }
        assert.equal(aborted, kind === 'bothTimeout' ? 2 : kind === 'timeout' ? 1 : 0);
    });
}

test('历史图片：持续心跳不能延长两次主模型压缩的总时限', { timeout: 5000 }, async t => {
    let requests = 0;
    let beats = 0;
    const apiUrl = await localCheckpointServer(t, res => {
        requests++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': start\n\n');
        const timer = setInterval(() => { beats++; res.write(': ping\n\n'); }, 10);
        res.on('close', () => clearInterval(timer));
    });
    const { loop, rows, root, controller } = setup({ env: {
        ...route, LoopCompactionSwitchMs: '300', LoopCompactionFallbackTimeoutMs: '200',
    } });
    t.after(() => { controller.abort(); fs.rmSync(root, { recursive: true, force: true }); });
    loop.bindUpstream({ apiUrl, apiKey: 'local-only', signal: controller.signal });
    const body = sentBody();
    body.messages.splice(1, 0, { role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
    ] });
    loop.noteRequestIn(body.messages);
    loop.noteSent({ round: 1, sentCount: 3, loopCount: 3, body })('gpt-x', JSON.stringify(body));
    loop.noteUsage({ prompt_tokens: 16000, completion_tokens: 100 });
    loop.atBreakpoint({ kind: 'tool', gateBusy: false });
    await settle(rows);
    const row = rows.find(r => r.type === 'checkpoint');
    assert.ok(row && beats > 2);
    assert.equal(requests, 2);
    assert.deepEqual(row.attemptResults, ['timeout', 'timeout']);
    assert.ok(row.attemptDetails.every(d => d.model === 'gpt-x' && !d.fallback &&
        d.textOnly === false && d.phase === 'read_stream'));
    assert.equal(row.attemptDetails[0].timeoutMs, 300);
    assert.ok(row.attemptDetails[1].timeoutMs <= 200 && row.attemptDetails[1].timeoutMs > 0);
    assert.ok(row.elapsedMs >= 450 && row.elapsedMs < 850);
    assert.equal(row.saved, false);
    t.diagnostic(`heartbeat count=${beats}, elapsed=${row.elapsedMs}ms, limits=${row.attemptDetails.map(d => d.timeoutMs)}`);
});
