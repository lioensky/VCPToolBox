'use strict';
// 完整工具块之后模型持续输出空白或重复内容时，VMPChatGPT 停止上游并正常结束本轮，工具循环照常继续。
// 假上游只替换 fetch：请求经过 streamPlanText、createVcpPlanResponse 和两种响应处理器的真实代码。
const test = require('node:test');
const assert = require('node:assert/strict');

const { streamPlanText } = require('../Plugin/VMPChatGPT/lib/planInference');
const { createVcpPlanResponse } = require('../Plugin/VMPChatGPT/lib/planResponse');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');

const block = (name, extra = '') => ['<<<[TOOL_REQUEST]>>>', 'maid:「始」Fixture「末」,',
    `tool_name:「始」${name}「末」,`, `command:「始」Noop「末」${extra}`, '<<<[END_TOOL_REQUEST]>>>'].join('\n');
const TOOL = block('SyntheticOnly');
const USAGE = { input_tokens: 10, output_tokens: 20, total_tokens: 30 };
const varied = length => Array.from({ length }, (_, i) => String.fromCharCode(0x4e00 + (i * 37) % 20000)).join('');
const frame = event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

// 逐段吐出 text 的假上游；记录实际被读走多少字、连接是否被提前关闭。
function fakeUpstream(text, size) {
    const state = { sent: 0, cancelled: false };
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        pull(controller) {
            if (state.sent < text.length) {
                const delta = text.slice(state.sent, state.sent + size);
                state.sent += delta.length;
                controller.enqueue(encoder.encode(frame({ type: 'response.output_text.delta', delta })));
                return;
            }
            controller.enqueue(encoder.encode(frame({
                type: 'response.completed',
                response: {
                    id: 'resp_tail', status: 'completed', usage: USAGE,
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
                }
            })));
            controller.close();
        },
        cancel() { state.cancelled = true; }
    }, { highWaterMark: 0 });
    return { state, body };
}

async function respond(text, { stream, size }) {
    const upstream = fakeUpstream(text, size);
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response(upstream.body, {
        status: 200, headers: { 'content-type': 'text/event-stream' }
    });
    const request = { model: 'gpt-test', input: [{ role: 'user', content: 'hi' }], store: false, stream: true };
    try {
        const response = await createVcpPlanResponse({
            model: 'gpt-test', stream, signal: new AbortController().signal,
            openText: signal => streamPlanText('tok', request, signal)
        });
        return { response, state: upstream.state };
    } finally {
        globalThis.fetch = original;
    }
}

// 首轮输出 text，之后每轮输出 ok；返回工具执行、后续请求和客户端收到的内容。
async function run(text, { stream = true, size = 48 } = {}) {
    const batches = [];
    const requests = [];
    const writes = [];
    const toolResult = () => ({ success: true, raw: 'ok', content: [{ type: 'text', text: 'ok' }] });
    const warn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        const first = await respond(text, { stream, size });
        const context = {
            apiUrl: 'http://upstream.invalid', apiKey: 'test',
            originalBody: { model: 'gpt-test', requestId: 'tail', messages: [{ role: 'user', content: 'demo' }] },
            abortController: new AbortController(),
            pluginManager: { messagePreprocessors: new Map() },
            handoffGate: { isReady: () => false, wait: async () => {} },
            ToolCallParser, maxVCPLoopStream: 3, maxVCPLoopNonStream: 3,
            apiRetries: 1, apiRetryDelay: 0, clientIp: '127.0.0.1',
            isToolResultError: () => false, writeChatLog() {},
            toolExecutor: {
                execute: async () => { throw new Error('unexpected single call'); },
                executeAll: async calls => {
                    batches.push(calls.map(call => call.name));
                    return calls.map(toolResult);
                }
            },
            fetchWithRetry: async (_, options) => {
                requests.push(JSON.parse(options.body).messages);
                return (await respond('ok', { stream, size })).response;
            }
        };
        const res = {
            headersSent: stream, writableEnded: false, destroyed: false,
            write(data, done) { writes.push(String(data)); done?.(); return true; },
            send(data) { writes.push(String(data)); this.writableEnded = true; },
            end() { this.writableEnded = true; }
        };
        await new (stream ? StreamHandler : NonStreamHandler)(context).handle({}, res, first.response);
        const output = writes.join('');
        const visible = stream
            ? output.split('\n').filter(line => line.startsWith('data: {'))
                .map(line => JSON.parse(line.slice(6)).choices?.[0]?.delta?.content || '').join('')
            : JSON.parse(output).choices[0].message.content;
        return {
            batches, requests, visible, output, upstream: first.state,
            // 下一轮请求里，上一轮助手自己的那条消息
            carried: requests[0]?.filter(message => message.role === 'assistant').at(-1)?.content,
            stops: warnings.filter(line => line.includes('[tool-tail]'))
        };
    } finally {
        console.warn = warn;
    }
}

const TAILS = [
    ['spaces', ' '.repeat(50000)],
    ['line breaks', '\n'.repeat(50000)],
    ['zero-width spaces', '\u200b'.repeat(50000)],
    ['irregular invisible separators and blanks', Array.from({ length: 20000 }, (_, i) =>
        ['\u2063', ' ', '\n', '\u2063\n ', '  '][(i * i + (i >> 3)) % 5]).join('')],
    ['end? ', 'end? '.repeat(10000)],
    ['0;', '0;'.repeat(20000)],
    ['</final> ', '</final> '.repeat(6000)],
    ['a few words before the repetition', ' done? stop. new? ' + 'end? '.repeat(10000)]
];

for (const stream of [true, false]) {
    const mode = stream ? 'stream' : 'non-stream';
    for (const [name, tail] of TAILS) {
        test(`${mode}: ${name} after a complete tool block stops the upstream and the tool runs once`, async () => {
            const out = await run(TOOL + tail, { stream });
            assert.deepEqual(out.batches, [['SyntheticOnly']]);
            assert.equal(out.requests.length, 1);
            assert.equal(out.carried, TOOL);
            assert.equal(out.upstream.cancelled, true);
            assert.ok(out.upstream.sent < TOOL.length + 1000, `read ${out.upstream.sent} chars from the upstream`);
            assert.ok(out.visible.length < TOOL.length + 1200, `forwarded ${out.visible.length} chars`);
            assert.equal(out.stops.length, 1);
            if (stream) assert.equal(out.output.split('data: [DONE]').length - 1, 1);
        });
    }

    test(`${mode}: a repeated sentence is stopped as well`, async () => {
        const out = await run(TOOL + ' ' + 'Do not call any more tools for now, please. '.repeat(1000), { stream });
        assert.deepEqual(out.batches, [['SyntheticOnly']]);
        assert.equal(out.upstream.cancelled, true);
        assert.ok(out.upstream.sent < TOOL.length + 1000);
    });

    test(`${mode}: the tool block and the whole tail arriving in one event are handled the same way`, async () => {
        const out = await run(TOOL + 'end? '.repeat(10000), { stream, size: 1 << 20 });
        assert.deepEqual(out.batches, [['SyntheticOnly']]);
        assert.equal(out.carried, TOOL);
        assert.ok(!out.visible.includes('end?'));
    });

    test(`${mode}: two tool blocks followed by repeated output both run`, async () => {
        const both = TOOL + '\n' + block('SecondOnly');
        const out = await run(both + '\n' + 'stop? '.repeat(5000), { stream });
        assert.deepEqual(out.batches, [['SyntheticOnly', 'SecondOnly']]);
        assert.equal(out.carried, both);
    });

    const rows = '0,0,0,0\n'.repeat(3000);
    const table = '\n\n| a | b | c | d | e | f | g | h |\n|---:|---:|---:|---:|---:|---:|---:|---:|\n' +
        Array.from({ length: 40 }, (_, i) => `| ${i} | ${varied(6 + i % 5)} | ${i * 7} |\n            line ${i}\n`).join('') +
        '-'.repeat(60) + '\n';
    for (const [name, text, tools] of [
        ['a second tool block whose argument repeats one line',
            TOOL + '\n' + block('WriteOnly', `,\ncontent:「始」${rows}「末」`), ['SyntheticOnly', 'WriteOnly']],
        ['an ESCAPE argument that quotes a tool block before repeated lines',
            block('WriteOnly', `,\ncontent:「始ESCAPE」${TOOL}\n${rows}「末ESCAPE」`), ['WriteOnly']],
        ['long ordinary text', TOOL + '\n' + varied(5000), ['SyntheticOnly']],
        ['a report with a wide table, deep indentation and a rule', TOOL + table, ['SyntheticOnly']],
        ['a tail shorter than the window', TOOL + '\n' + 'ok '.repeat(150), ['SyntheticOnly']]
    ]) {
        test(`${mode}: ${name} is passed through unchanged`, async () => {
            const out = await run(text, { stream });
            assert.deepEqual(out.batches, [tools]);
            assert.equal(out.upstream.sent, text.length);
            assert.equal(out.stops.length, 0);
            assert.ok(out.visible.includes(text));
        });
    }

    test(`${mode}: repeated output without any tool block is not touched`, async () => {
        const text = 'Summary. ' + 'end? '.repeat(4000);
        const out = await run(text, { stream });
        assert.deepEqual(out.batches, []);
        assert.equal(out.upstream.sent, text.length);
        assert.equal(out.visible, text);
    });
}

test('the stopped response ends normally and carries no usage', async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
        const streamed = await (await respond(TOOL + ' '.repeat(20000), { stream: true, size: 48 })).response.text();
        const packets = streamed.split('\n\n').filter(part => part.startsWith('data: {')).map(part => JSON.parse(part.slice(6)));
        assert.equal(packets.at(-1).choices[0].finish_reason, 'stop');
        assert.equal(packets.filter(packet => packet.choices[0].finish_reason !== null).length, 1);
        assert.ok(packets.every(packet => !('usage' in packet)));
        assert.ok(streamed.endsWith('data: [DONE]\n\n'));

        const json = await (await respond(TOOL + ' '.repeat(20000), { stream: false, size: 48 })).response.json();
        assert.equal(json.choices[0].message.content, TOOL);
        assert.equal(json.choices[0].finish_reason, 'stop');
        assert.equal('usage' in json, false);

        const normal = await (await respond(TOOL, { stream: false, size: 48 })).response.json();
        assert.equal(normal.usage.total_tokens, 30);
    } finally {
        console.warn = warn;
    }
});
