'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');

const toolResult = () => ({ success: true, raw: 'ok', content: [{ type: 'text', text: '工具结果' }] });

function baseContext(controller, fetchWithRetry, extra = {}) {
    return {
        apiUrl: 'http://upstream.invalid', apiKey: 'test',
        originalBody: { model: 'test', requestId: 'r', messages: [{ role: 'user', content: '你好' }] },
        abortController: controller,
        pluginManager: { messagePreprocessors: new Map() },
        ToolCallParser, apiRetries: 1, apiRetryDelay: 0, clientIp: '127.0.0.1',
        handoffGate: { isReady: () => false, wait: async () => {} },
        toolExecutor: { execute: async () => toolResult(), executeAll: async calls => calls.map(toolResult) },
        isToolResultError: () => false, fetchWithRetry, writeChatLog() {},
        ...extra,
    };
}

const chunk = (content, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function runStream(body, controller = new AbortController(), onWrite = () => {}) {
    const writes = [];
    const res = {
        headersSent: true, writableEnded: false, destroyed: false,
        write(data, done) { writes.push(data); onWrite(data); done?.(); return true; },
        end() { this.writableEnded = true; },
    };
    const context = baseContext(controller, async () => { throw new Error('unexpected request'); }, { maxVCPLoopStream: 2 });
    const outcome = await new StreamHandler(context).handle({}, res, { ok: true, status: 200, body });
    const text = writes.join('');
    const frames = text.split('\n').filter(line => line.startsWith('data: {')).flatMap(line => {
        try { return [JSON.parse(line.slice(6))]; } catch { return []; }
    });
    return { outcome, text, frames, res, incomplete: frames.filter(frame => frame.vcp_incomplete) };
}

for (const [name, chunks] of [
    ['without any terminal marker', [chunk('写到一半')]],
    ['in the middle of a frame', [chunk('写到一半'), 'data: {"choices":[{"index":0,"delta":{"cont']],
]) {
    test(`a stream that ends ${name} is reported as incomplete`, async () => {
        const { outcome, text, frames, incomplete, res } = await runStream(Readable.from(chunks.map(Buffer.from)));
        assert.equal(outcome.completed, false);
        assert.equal(incomplete.length, 1);
        assert.match(incomplete[0].choices[0].delta.content, /提前结束/);
        assert.equal(frames.filter(frame => frame.choices?.[0]?.finish_reason === 'stop').length, 1);
        assert.match(text, /\n\ndata: [^\n]*提前结束/);
        assert.equal(text.split('data: [DONE]').length - 1, 1);
        assert.equal(res.writableEnded, true);
    });
}

test('a connection closed before the stream ends is reported as incomplete', async () => {
    const body = new Readable({ read() {} });
    body.push(chunk('写到一半'));
    setTimeout(() => body.destroy(), 20);
    const { incomplete, text } = await runStream(body);
    assert.equal(incomplete.length, 1);
    assert.equal(text.split('data: [DONE]').length - 1, 1);
});

for (const [name, chunks] of [
    ['finish_reason and [DONE]', [chunk('完整回答', 'stop'), 'data: [DONE]\n\n']],
    ['only finish_reason', [chunk('完整回答', 'stop')]],
    ['only [DONE]', [chunk('完整回答'), 'data: [DONE]\n\n']],
    ['only [DONE] without a trailing newline', [chunk('完整回答'), 'data: [DONE]']],
]) {
    test(`a normal ending with ${name} is not reported`, async () => {
        const { incomplete, text } = await runStream(Readable.from(chunks.map(Buffer.from)));
        assert.equal(incomplete.length, 0);
        assert.doesNotMatch(text, /提前结束/);
    });
}

test('a stop requested by the user is not reported', async () => {
    const controller = new AbortController();
    const body = new Readable({ read() {} });
    body.push(chunk('写到一半'));
    setTimeout(() => { controller.abort(); body.destroy(); }, 20);
    const { incomplete, text } = await runStream(body, controller);
    assert.equal(incomplete.length, 0);
    assert.doesNotMatch(text, /提前结束/);
});

test('an error payload sent by the upstream is not reported a second time', async () => {
    const { text } = await runStream(Readable.from([Buffer.from(chunk('写到一半') + 'data: {"error":{"message":"quota"}}\n\n')]));
    assert.match(text, /quota/);
    assert.doesNotMatch(text, /提前结束/);
});
