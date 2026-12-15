'use strict';
// 断点压缩 on 模式：存档回来后在下一个工具断点拼接。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLoopCompaction, buildSplice, pairsIntact, fingerprint } = require('../modules/vcpLoop/breakpointCompaction');
const { continuationMessage } = require('../modules/vcpLoop/breakpointCompactionPrompt');

const CHECKPOINT = '<context_checkpoint>\n### 1. 目标\n- 继续读文件\n</context_checkpoint>';
const ARCHIVE_PREFIX = '[系统提示:][VCHAT上下文智能压缩块]\n以下是之前对话的状态快照';

function archiveStream(content = CHECKPOINT) {
    const text = [
        { choices: [{ index: 0, delta: { content }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
    ].map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
    return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

// ---------- 模块层 ----------

function tool(id, text = '回执') {
    return [
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'vcptools', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: id, content: text },
    ];
}

function conversation() {
    return [
        { role: 'system', content: '你是助手。' },
        { role: 'user', content: '先前的问题' },
        { role: 'assistant', content: '先前的回答，'.repeat(3000) },
        { role: 'user', content: '请逐个读这些文件并汇总' },
        ...tool('c1'),
        { role: 'user', content: '[[VCP调用结果信息汇总:\n文本工具结果\nVCP调用结果结束]]' },
        ...tool('c2'),
        ...tool('c3'),
    ];
}

test('拼接 = 开头 system + 存档 + 用户最后原话（原样）+ B 之后逐条不变，工具调用和结果不拆开', () => {
    const messages = conversation();
    const B = 7; // c1 的结果和文本回执之后，c2 的调用之前
    const before = structuredClone(messages);
    const result = buildSplice(messages, { B, headFingerprints: [fingerprint(messages[0])], content: CHECKPOINT });
    assert.equal(result.reason, undefined);
    assert.deepEqual(result.prefix[0], before[0]);
    assert.deepEqual(result.prefix[1], continuationMessage(CHECKPOINT));
    assert.ok(result.prefix[1].content.startsWith(ARCHIVE_PREFIX));
    assert.ok(result.prefix[1].content.includes(CHECKPOINT));
    assert.equal(result.prefix[1].content.includes('{{'), false);
    assert.deepEqual(result.prefix[2], { role: 'user', content: '请逐个读这些文件并汇总' }); // 工具回执不算用户原话
    assert.equal(result.prefix.length, 3);
    const spliced = [...result.prefix, ...messages.slice(B)];
    assert.deepEqual(spliced.slice(3), before.slice(B));
    assert.equal(pairsIntact(spliced), true);
    assert.deepEqual(messages, before); // buildSplice 不改原数组
});

test('拼接前核对：开头 system 被改写、消息不够、会拆开工具调用时都放弃', () => {
    const messages = conversation();
    const head = [fingerprint(messages[0])];
    const changed = structuredClone(messages);
    changed[0].content = '你是助手。[RAG 刷新后的新内容]';
    assert.equal(buildSplice(changed, { B: 7, headFingerprints: head, content: CHECKPOINT }).reason, 'system_changed');
    assert.equal(buildSplice(messages, { B: 99, headFingerprints: head, content: CHECKPOINT }).reason, 'short');
    // B 落在调用和结果之间：结果留在后面，找不到调用
    assert.equal(buildSplice(messages, { B: 5, headFingerprints: head, content: CHECKPOINT }).reason, 'unpaired');
    assert.equal(pairsIntact([...tool('x').slice(0, 1)]), false);
    assert.equal(pairsIntact([...tool('x').slice(1)]), false);
});

function moduleSetup({ env = {}, fetch }) {
    const rows = [];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-splice-'));
    const loop = createLoopCompaction({
        env: { LoopCompaction: 'on', LoopCompactionHardLine: '15000', LoopCompactionWaitLine: '20000', LoopCompactionDir: path.join(root, 'loop-compaction'), ...env },
        model: 'm', requestId: 'req-splice', write: row => rows.push(row), fetch,
    });
    loop.bindUpstream({ apiUrl: 'http://gw', apiKey: 'k', signal: new AbortController().signal });
    return { loop, rows };
}

function round(loop, messages, k, prompt) {
    const body = { model: 'm', messages: structuredClone(messages) };
    loop.noteSent({ round: k, sentCount: messages.length, loopCount: messages.length, body })('m', JSON.stringify(body));
    loop.noteUsage({ prompt_tokens: prompt, completion_tokens: 10 });
}

async function settle(rows, type) {
    for (let i = 0; i < 200 && !rows.some(row => row.type === type); i++) await new Promise(r => setTimeout(r, 5));
}

test('没越过硬线时不等；存档回来后的下一个断点拼接，之后一轮标 afterSplice', async () => {
    const gate = deferred();
    const { loop, rows } = moduleSetup({ fetch: () => gate.promise.then(() => archiveStream()) });
    const messages = conversation().slice(0, 5); // system, 两轮旧对话, 用户原话, c1 调用
    messages.push(tool('c1')[1]);
    loop.noteRequestIn(messages);
    round(loop, messages, 1, 16000); // 压缩线 15000
    assert.equal(loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages }).decision, 'would_start');
    assert.equal(await loop.spliceAt(messages), null); // 存档没回来，不等
    messages.push(...tool('c2'));
    round(loop, messages, 2, 17000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    gate.resolve();
    await settle(rows, 'checkpoint');
    const tail = structuredClone(messages.slice(6));
    const summary = await loop.spliceAt(messages);
    assert.deepEqual(summary && { round: summary.round, replaced: summary.replaced, kept: summary.kept }, { round: 2, replaced: 6, kept: 2 });
    assert.deepEqual(messages.slice(-2), tail);
    assert.equal(messages.length, 5); // system + 存档 + 原话 + c2 调用和结果
    round(loop, messages, 3, 4000);
    loop.finishRound();
    const splice = rows.find(row => row.type === 'splice');
    assert.equal(splice.B, 6);
    assert.equal(splice.countBefore, 8);
    assert.equal(splice.countAfter, 5);
    assert.equal(splice.quoteKept, true);
    assert.ok(splice.tokensAfter < splice.tokensBefore);
    assert.equal(rows.filter(row => row.type === 'round').at(-1).afterSplice, true);
    assert.equal(rows.some(row => row.type === 'wait'), false);
});

test('越过硬线时在断点等存档，回来后拼接再发', async () => {
    const gate = deferred();
    const { loop, rows } = moduleSetup({ fetch: () => gate.promise.then(() => archiveStream()) });
    const messages = conversation().slice(0, 6);
    loop.noteRequestIn(messages);
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    messages.push(...tool('c2'));
    round(loop, messages, 2, 21000); // H = 20000
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    let done = false;
    const waiting = loop.spliceAt(messages).then(value => { done = true; return value; });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(done, false); // 在等
    gate.resolve();
    const summary = await waiting;
    assert.equal(summary.replaced, 6);
    const wait = rows.find(row => row.type === 'wait');
    assert.equal(wait.ready, true);
    assert.equal(wait.used, 21010);
});

test('开头 system 在存档期间被改写时放弃这份存档并记原因，主循环照常', async () => {
    const { loop, rows } = moduleSetup({ fetch: async () => archiveStream() });
    const messages = conversation().slice(0, 6);
    loop.noteRequestIn(messages);
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    await settle(rows, 'checkpoint');
    messages[0] = { role: 'system', content: '你是助手。[RAG 刷新]' };
    messages.push(...tool('c2'));
    round(loop, messages, 2, 17000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    const before = structuredClone(messages);
    assert.equal(await loop.spliceAt(messages), null);
    assert.deepEqual(messages, before);
    assert.equal(rows.find(row => row.type === 'splice_skipped').reason, 'system_changed');
});

test('一条回复最多压 LoopCompactionMaxPerReply 次', async () => {
    let archives = 0;
    const { loop, rows } = moduleSetup({ env: { LoopCompactionMaxPerReply: '1' }, fetch: async () => { archives++; return archiveStream(); } });
    const messages = conversation().slice(0, 6);
    loop.noteRequestIn(messages);
    let k = 1;
    for (; k <= 8; k++) {
        round(loop, messages, k, 16000 + k);
        loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
        await settle(rows, 'checkpoint');
        await loop.spliceAt(messages);
        messages.push(...tool('c' + (k + 10)));
    }
    assert.equal(archives, 1);
    assert.equal(rows.filter(row => row.type === 'splice').length, 1);
    assert.equal(rows.filter(row => row.type === 'breakpoint').at(-1).decision, 'skipped_max');
});

// 同一断点上先发起新存档、再拼接旧存档时，新存档会把拼接前的整段又压一遍，拼完几乎没收益。
// 现在有存档等着拼接时不发新的；拼接后的下一个断点再按拼接后的上下文发起。
test('有存档等着拼接时不发新存档；拼接后再按拼接后的上下文发起', async () => {
    const gate = deferred();
    let calls = 0;
    const { loop, rows } = moduleSetup({ fetch: () => (calls++ === 0 ? Promise.resolve() : gate.promise).then(() => archiveStream()) });
    const messages = conversation().slice(0, 4);
    loop.noteRequestIn(messages);
    const step = k => {
        messages.push(...tool('u' + k, '回执'.repeat(2000)));
        round(loop, messages, k, 16000 + k);
        return loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    };
    assert.equal(step(1).decision, 'would_start');
    await settle(rows, 'checkpoint');
    step(2);
    assert.equal(step(3).decision, 'skipped_ready'); // 本该发起第 2 个，但第 1 个正等着拼接
    assert.equal(calls, 1);
    await loop.spliceAt(messages);
    assert.equal(rows.filter(row => row.type === 'splice').length, 1);
    const afterFirst = messages.length;
    assert.equal(step(4).decision, 'would_start');
    assert.equal(calls, 2);
    gate.resolve();
    for (let i = 0; i < 200 && rows.filter(row => row.type === 'checkpoint').length < 2; i++) await new Promise(r => setTimeout(r, 5));
    step(5);
    await loop.spliceAt(messages);
    const splices = rows.filter(row => row.type === 'splice');
    assert.equal(splices.length, 2, JSON.stringify(rows.filter(row => row.type === 'splice_skipped')));
    assert.equal(splices[1].B, afterFirst + 2); // 第 4 轮发出时的条数：拼接后的数组加 u4 的调用和结果
});

test('存档比换掉的部分还长时放弃拼接（no_gain）', async () => {
    const { loop, rows } = moduleSetup({ fetch: async () => archiveStream('<context_checkpoint>' + '很长的存档'.repeat(5000) + '</context_checkpoint>') });
    const messages = conversation().slice(0, 1);
    messages.push({ role: 'user', content: '短' }, ...tool('n1'));
    loop.noteRequestIn(messages);
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    await settle(rows, 'checkpoint');
    messages.push(...tool('n2'));
    round(loop, messages, 2, 16100);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    const before = structuredClone(messages);
    assert.equal(await loop.spliceAt(messages), null);
    assert.deepEqual(messages, before);
    assert.equal(rows.find(row => row.type === 'splice_skipped').reason, 'no_gain');
    loop.sendNoticeOnce(() => assert.fail('未拼接不应发通知'));
});

test('on 以外的模式没有 spliceAt 效果', async () => {
    const { loop } = moduleSetup({ env: { LoopCompaction: 'request' }, fetch: async () => archiveStream() });
    const messages = conversation();
    assert.equal(await loop.spliceAt(messages), null);
});

// ---------- 处理器层：真实首轮入口 + 流式/非流式处理器，假上游 ----------
