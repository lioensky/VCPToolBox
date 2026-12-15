'use strict';
// 断点压缩接进流式工具循环：过压缩线就在工具断点旁边发存档（同一份请求体加一句指令）；
// 过等待线时等存档回来，把切点之前的消息换成存档再发下一轮；存档按工具批次时间戳记下，下一句接续。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const { createLoopCompaction } = require('../modules/vcpLoop/breakpointCompaction');
const { CHECKPOINT_PROMPT } = require('../modules/vcpLoop/breakpointCompactionPrompt');

const CHECKPOINT = '<context_checkpoint>\n### 1. 目标\n- 继续读文件\n</context_checkpoint>';
const ARCHIVE_PREFIX = '[系统提示:][VCHAT上下文智能压缩块]';

const reply = (text, prompt) => ({ ok: true, body: Readable.from([
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: prompt, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
]) });

function archiveStream() {
    const text = [
        { choices: [{ index: 0, delta: { content: CHECKPOINT }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
    ].map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
    return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('流式工具循环：过压缩线发存档，过等待线等存档拼好再发，存档按工具批次记下接续记录', { timeout: 5000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-loop-stream-'));
    const rows = [];
    const archiveCalls = [];
    const controller = new AbortController();
    const loop = createLoopCompaction({
        env: { LoopCompaction: 'on', LoopCompactionHardLine: '15000', LoopCompactionWaitLine: '20000', LoopCompactionDir: dir },
        model: 'test', requestId: 'r', write: row => rows.push(row),
        fetch: async (_url, options) => { archiveCalls.push(JSON.parse(options.body)); return archiveStream(); },
    });

    const raw = [
        { role: 'system', content: '你是助手。' },
        { role: 'user', content: '先前的问题' },
        { role: 'assistant', content: '先前的回答，'.repeat(300) }, // 够长，换成存档才划算（不划算时放弃拼接）
        { role: 'user', content: '请逐个读这些文件并汇总' },
    ];
    // chatCompletionHandler 里的顺序：记下原始历史 → 处理器展开后接续 → 首轮发出 → 交给工具循环
    loop.noteRequestIn(raw);
    const messages = structuredClone(raw);
    assert.equal(loop.carryInto(messages), false);
    loop.bindUpstream({ apiUrl: 'http://gw', apiKey: 'k', signal: controller.signal });
    const first = { model: 'test', messages: structuredClone(messages), stream: true };
    loop.noteSent({ round: 1, sentCount: messages.length, loopCount: messages.length, body: first })('test');

    const outbound = [];
    const ctx = {
        originalBody: { model: 'test', messages, requestId: 'r' },
        pluginManager: { messagePreprocessors: new Map() },
        abortController: controller,
        handoffGate: { isReady: () => false, wait: async () => {} },
        loopCompaction: loop,
        ToolCallParser: {
            parse: text => text === 'CALL' ? [{ name: 'Demo' }] : [],
            separate: calls => ({ normal: calls, archery: [] }),
        },
        toolExecutor: {
            execute: async () => ({ success: true, raw: 'result', content: [{ type: 'text', text: 'result' }] }),
            executeAll: async calls => calls.map(() => ({ success: true, raw: 'result', content: [{ type: 'text', text: '回执' }] })),
        },
        isToolResultError: () => false,
        fetchWithRetry: async (_url, options, retryOptions) => {
            retryOptions?.noteLoopDispatch?.('test');
            outbound.push(JSON.parse(options.body));
            // 第 2 轮用量 21000 越过等待线：下一个断点等存档回来、拼接后再发第 3 轮
            return outbound.length === 1 ? reply('CALL', 21000) : reply('done', 6000);
        },
    };
    const writes = [];
    const res = {
        writableEnded: false, destroyed: false,
        write(value, callback) { writes.push(value); callback?.(); },
        end() { this.writableEnded = true; },
    };
    // 第 1 轮用量 16000：过压缩线 15000、没到等待线 20000，工具断点上发存档、不等
    const outcome = await new StreamHandler(ctx).handle({}, res, reply('CALL', 16000));
    assert.equal(outcome.completed, true);
    assert.equal(outbound.length, 2);
    const frames = writes.join('').split('\n').filter(line => /^data: \{/.test(line)).map(line => JSON.parse(line.slice(6)));
    const audits = frames.filter(frame => frame.vcp_input_audit);
    assert.deepEqual(audits.map(frame => frame.usage.prompt_tokens), [16000, 21000, 6000]);
    const tools = audits.map(frame => frame.vcp_input_audit.items.filter(item => item.kind === 'tool'));
    assert.deepEqual(tools.map(items => items.map(item => item.round)), [[], [1], [1, 2]]);
    assert.ok(tools.flat().every(item => item.name === 'Demo'));
    assert.ok(audits[2].vcp_input_audit.items.some(item => item.kind === 'archive'));
    const checkpoints = frames.filter(frame => frame.vcp_checkpoint);
    assert.equal(checkpoints.length, 1);
    const { tokensBefore, tokensAfter, triggerTokens, waitTokens, tokenParts } = checkpoints[0].vcp_checkpoint;
    assert.ok(tokensBefore > tokensAfter);
    assert.deepEqual([triggerTokens, waitTokens], [15000, 20000]);
    assert.deepEqual(Object.keys(tokenParts).sort(), ['archive', 'retained', 'system', 'tail']);
    assert.equal(Object.values(tokenParts).reduce((a, b) => a + b), tokensAfter);
    assert.deepEqual(checkpoints[0].choices[0].delta, {});
    assert.doesNotMatch(writes.join(''), /context_checkpoint|先前的问题/);

    // 存档请求 = 第 1 轮实际发出的请求体 + 末尾一句存档指令（同一份前缀，命中缓存）
    assert.equal(archiveCalls.length, 1);
    assert.deepEqual(archiveCalls[0].messages.slice(0, -1), first.messages);
    assert.equal(archiveCalls[0].messages.at(-1).content, CHECKPOINT_PROMPT);

    // 第 2 轮没等：照完整上下文发；第 3 轮以 system + 存档 + 用户最后原话开头，切点之后原样
    const [round2, round3] = outbound;
    assert.equal(round2.messages[1].content, '先前的问题');
    assert.equal(round3.messages[0].content, '你是助手。');
    assert.ok(round3.messages[1].content.startsWith(ARCHIVE_PREFIX));
    assert.ok(round3.messages[1].content.includes(CHECKPOINT));
    assert.equal(round3.messages[2].content, '请逐个读这些文件并汇总');
    assert.ok(!round3.messages.some(message => message.content === '先前的问题'));
    assert.ok(round3.messages.length < round2.messages.length + 2); // 不拼接时第 3 轮 = 第 2 轮 + 助手消息 + 工具结果
    assert.ok(rows.some(row => row.type === 'wait'));
    assert.ok(rows.some(row => row.type === 'splice'));

    // 存档以第 1 轮发给 Chat 的工具批次为契约点记下：键是批次时间戳，下一句按它接续
    const anchor = writes.join('').match(/VCP_TOOL_BATCH_END:([^\]]+)\]/)?.[1];
    assert.ok(anchor);
    const files = fs.readdirSync(path.join(dir, 'carry'));
    assert.equal(files.length, 1);
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'carry', files[0]), 'utf8'));
    assert.equal(record.anchor, anchor);
    assert.equal(record.content, CHECKPOINT);
    assert.match(writes.join(''), /"content":"done"/);
});
