'use strict';
// 完整工具块之后模型不停笔，持续输出空白或短串重复时：截回工具块末尾并照常执行工具。
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');

const block = (name, extra = '') => ['<<<[TOOL_REQUEST]>>>', 'maid:「始」Fixture「末」,',
    `tool_name:「始」${name}「末」,`, `command:「始」Noop「末」${extra}`, '<<<[END_TOOL_REQUEST]>>>'].join('\n');
const TOOL = block('SyntheticOnly');
const frame = (content, finish = null) =>
    Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`);
const DONE = Buffer.from('data: [DONE]\n\n');
const varied = length => Array.from({ length }, (_, i) => String.fromCharCode(0x4e00 + (i * 37) % 20000)).join('');

function upstream(content, size) {
    const frames = [];
    for (let i = 0; i < content.length; i += size) frames.push(frame(content.slice(i, i + size)));
    frames.push(frame('', 'stop'), DONE);
    const body = Readable.from((async function* () {
        for (const item of frames) {
            yield item;
            await new Promise(resolve => setImmediate(resolve));
        }
    })());
    const destroy = body.destroy;
    body.destroy = function (...args) {
        if (!this.readableEnded) this.cutBeforeEnd = true;
        return destroy.apply(this, args);
    };
    return body;
}

async function run(content, size = 48) {
    const batches = [];
    const requests = [];
    const writes = [];
    const body = upstream(content, size);
    const context = {
        apiUrl: 'http://upstream.invalid', apiKey: 'test',
        originalBody: { model: 'fixture', requestId: 'tool-tail-junk', messages: [{ role: 'user', content: 'demo' }] },
        abortController: new AbortController(),
        pluginManager: { messagePreprocessors: new Map() },
        handoffGate: { isReady: () => false, wait: async () => {} },
        ToolCallParser, maxVCPLoopStream: 3, apiRetries: 1, apiRetryDelay: 0, clientIp: '127.0.0.1',
        isToolResultError: () => false, writeChatLog() {},
        toolExecutor: {
            execute: async () => { throw new Error('unexpected single call'); },
            executeAll: async calls => {
                batches.push(calls.map(call => call.name));
                return calls.map(() => ({ success: true, raw: 'ok', content: [{ type: 'text', text: 'ok' }] }));
            },
        },
        fetchWithRetry: async (_, options) => {
            requests.push(JSON.parse(options.body).messages);
            return { ok: true, status: 200, body: Readable.from([frame('ok', 'stop'), DONE]) };
        },
    };
    const res = {
        headersSent: true, writableEnded: false, destroyed: false,
        write(data, done) { writes.push(String(data)); done?.(); return true; },
        end() { this.writableEnded = true; },
    };
    const warn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        await new StreamHandler(context).handle({}, res, { ok: true, status: 200, body });
    } finally {
        console.warn = warn;
    }
    const visible = writes.join('').split('\n').filter(line => line.startsWith('data: {'))
        .flatMap(line => { try { return [JSON.parse(line.slice(6))]; } catch { return []; } })
        .map(packet => packet.choices?.[0]?.delta?.content || '').join('');
    // 下一轮请求里，上一轮助手自己的那条消息
    const carried = requests[0]?.filter(message => message.role === 'assistant').at(-1)?.content;
    return { batches, requests, carried, visible, body, takeover: warnings.filter(line => line.includes('[VCP Stream ToolTail]')) };
}

for (const [name, junk] of [
    ['a repeated short string', ' done? stop. ' + 'end? '.repeat(3000)],
    ['spaces', ' '.repeat(50000)],
    ['a short fragment followed by blank lines', ' done? stop.\n' + ' \n'.repeat(10000)],
    ['invisible separators mixed with spaces', '\u2063 '.repeat(20000)],
    ['zero-width spaces', '\u200b'.repeat(30000)],
]) {
    test(`${name} after a complete tool block is cut and the tool still runs`, async () => {
        const out = await run(TOOL + junk);
        assert.deepEqual(out.batches, [['SyntheticOnly']]);
        assert.equal(out.requests.length, 1);
        assert.equal(out.carried, TOOL);
        assert.equal(out.body.cutBeforeEnd, true);
        assert.equal(out.takeover.length, 1);
        assert.match(out.takeover[0], /reason=tool_tail_(blank|repeated)_output chars=\d+/);
        assert.ok(out.visible.length < TOOL.length + 1600 + 'ok'.length, `forwarded ${out.visible.length} chars`);
    });
}

test('the tool block and the whole tail arriving in one frame are handled the same way', async () => {
    const out = await run(TOOL + ' done? stop.\n' + ' \n'.repeat(10000), 1 << 20);
    assert.deepEqual(out.batches, [['SyntheticOnly']]);
    assert.equal(out.carried, TOOL);
});

test('two tool blocks followed by repeated output both run', async () => {
    const both = TOOL + '\n' + block('SecondOnly');
    const out = await run(both + '\n' + 'stop? '.repeat(2000));
    assert.deepEqual(out.batches, [['SyntheticOnly', 'SecondOnly']]);
    assert.equal(out.carried, both);
});

test('a second tool block whose argument holds many repeated lines is left intact', async () => {
    const second = block('WriteOnly', ',\ncontent:「始」' + '0,0,0,0\n'.repeat(3000) + '「末」');
    const out = await run(TOOL + '\n' + second);
    assert.deepEqual(out.batches, [['SyntheticOnly', 'WriteOnly']]);
    assert.equal(out.carried, TOOL + '\n' + second);
    assert.notEqual(out.body.cutBeforeEnd, true);
    assert.equal(out.takeover.length, 0);
});

test('long ordinary text after a tool block is left intact', async () => {
    const prose = '\n' + varied(5000);
    const out = await run(TOOL + prose);
    assert.deepEqual(out.batches, [['SyntheticOnly']]);
    assert.equal(out.carried, TOOL + prose);
    assert.equal(out.takeover.length, 0);
});

test('a short tail after a tool block is left intact', async () => {
    for (const tail of ['\n' + 'ok '.repeat(150), '\n'.repeat(400), ' '.repeat(500)]) {
        const out = await run(TOOL + tail);
        assert.deepEqual(out.batches, [['SyntheticOnly']]);
        assert.equal(out.carried, TOOL + tail);
        assert.equal(out.takeover.length, 0);
    }
});

test('repeated output in a reply without any tool block is not touched', async () => {
    const text = '结论如下。' + 'end? '.repeat(2000);
    const out = await run(text);
    assert.deepEqual(out.batches, []);
    assert.equal(out.requests.length, 0);
    assert.equal(out.visible, text);
});
