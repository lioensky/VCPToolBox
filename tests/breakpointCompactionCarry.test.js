'use strict';
// 断点压缩：跨回复接着用、新的一句也算断点。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLoopCompaction } = require('../modules/vcpLoop/breakpointCompaction');
const { CHECKPOINT_PROMPT } = require('../modules/vcpLoop/breakpointCompactionPrompt');

const CHECKPOINT = '<context_checkpoint>\n### 1. 目标\n- 继续读文件\n</context_checkpoint>';
const ARCHIVE_PREFIX = '[系统提示:][VCHAT上下文智能压缩块]';

function archiveStream() {
    const text = [
        { choices: [{ index: 0, delta: { content: CHECKPOINT }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
    ].map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
    return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

function tool(id) {
    return [
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'vcptools', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: id, content: '回执' },
    ];
}

// 每个测试用自己的数据目录：接续记录按内容存在 loop-compaction/carry/ 下。
function setup({ env = {}, fetch = async () => archiveStream(), compaction = createLoopCompaction } = {}) {
    const rows = [];
    const calls = [];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-carry-'));
    let n = 0;
    const make = () => {
        const loop = (t.compaction ?? compaction)({
            env: { LoopCompaction: 'on', LoopCompactionHardLine: '15000', LoopCompactionWaitLine: '20000', LoopCompactionDir: path.join(root, 'loop-compaction'), ...env },
            model: 'm', requestId: 'req-' + (++n), write: row => rows.push(row),
            fetch: (url, options) => { calls.push(JSON.parse(options.body)); return fetch(url, options); },
        });
        loop.bindUpstream({ apiUrl: 'http://gw', apiKey: 'k', signal: new AbortController().signal });
        return loop;
    };
    const t = { make, rows, calls, root, compaction: null };
    return t;
}

function round(loop, messages, k, prompt) {
    const body = { model: 'm', messages: structuredClone(messages) };
    loop.noteSent({ round: k, sentCount: messages.length, loopCount: messages.length, body })('m', JSON.stringify(body));
    loop.noteUsage({ prompt_tokens: prompt, completion_tokens: 10 });
}

async function settle(rows, type, count = 1) {
    for (let i = 0; i < 200 && rows.filter(row => row.type === type).length < count; i++) await new Promise(r => setTimeout(r, 5));
}

const SYSTEM = { role: 'system', content: '你是助手。' };
const history = () => [
    SYSTEM,
    { role: 'user', content: '先前的问题' },
    { role: 'assistant', content: '先前的回答，'.repeat(300) },
    { role: 'user', content: '请逐个读这些文件并汇总' },
];

// 第一条回复：第 1 轮过压缩线发存档，第 2 轮的断点拼上，第 3 轮没有工具调用、正常结束。
async function compactedReply(t) {
    const loop = t.make();
    const raw = history();
    loop.noteRequestIn(raw);
    const messages = structuredClone(raw);
    assert.equal(loop.carryInto(messages), false); // 还没有记录
    assert.equal(await loop.atRequestStart({ body: { model: 'm', messages }, messages }), false); // 估算低于压缩线
    messages.push(...tool('c1'));
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    await settle(t.rows, 'checkpoint');
    messages.push(...tool('c2'));
    round(loop, messages, 2, 17000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    assert.ok(await loop.spliceAt(messages));
    round(loop, messages, 3, 5000);
    loop.noteFinal(messages, '\n汇总完毕。');
    loop.atBreakpoint({ kind: 'reply_end', gateBusy: false });
    loop.noteReplyEnd();
    return { raw, sent: structuredClone(messages) };
}

// Chat 把整条多轮回复存成一条：前面是各轮文字和工具结果，最后一轮的文字在末尾。
const nextTurn = (raw, ending = '汇总完毕。') => [...raw,
    { role: 'assistant', content: 'Chat 合成的整条回复（含工具结果文字）\n\n' + ending }, { role: 'user', content: '下一句' }];

test('压缩过的回复正常结束后，下一句把 Chat 的完整历史换成上次实际发出的那份，再接上新的一句', async () => {
    const t = setup();
    const { raw, sent } = await compactedReply(t);
    assert.ok(t.rows.some(row => row.type === 'carry_saved'));
    const loop = t.make();
    const raw2 = nextTurn(raw);
    loop.noteRequestIn(raw2);
    const messages = structuredClone(raw2);
    assert.equal(loop.carryInto(messages), true);
    assert.deepEqual(messages.slice(0, sent.length), sent); // system + 存档 + 原话 + c2，原样
    assert.ok(messages[1].content.startsWith(ARCHIVE_PREFIX));
    assert.deepEqual(messages.at(-2), { role: 'assistant', content: '汇总完毕。' });
    assert.deepEqual(messages.at(-1), { role: 'user', content: '下一句' });
    const carry = t.rows.find(row => row.type === 'carry');
    assert.equal(carry.countBefore, raw2.length);
    assert.ok(carry.used > 5010 && carry.used < 5100); // 上一轮实际用量 5010 + 新一句的估算
    // 记录用过以后还留着：同一句再发一次（重新生成这一句）照样接上
    const again = t.make();
    again.noteRequestIn(raw2);
    assert.equal(again.carryInto(structuredClone(raw2)), true);
});

test('换了的 system 用新的；接上之后这一句也压缩过，正常结束后链接着往下记', async () => {
    const t = setup();
    const { raw } = await compactedReply(t);
    const loop = t.make();
    const raw2 = nextTurn(raw);
    loop.noteRequestIn(raw2);
    const messages = structuredClone(raw2);
    messages[0] = { role: 'system', content: '你是助手。现在是 12:30。' }; // 变量展开后 system 变了
    assert.equal(loop.carryInto(messages), true);
    assert.equal(messages[0].content, '你是助手。现在是 12:30。');
    assert.ok(messages[1].content.startsWith(ARCHIVE_PREFIX));
    round(loop, messages, 1, 6000);
    loop.noteFinal(messages, '好的。');
    loop.noteReplyEnd();
    const third = t.make();
    const raw3 = [...raw2, { role: 'assistant', content: '好的。' }, { role: 'user', content: '第三句' }];
    assert.equal(fs.readdirSync(path.join(t.root, 'loop-compaction', 'carry')).length, 2); // 每条链留最新两份
    third.noteRequestIn(raw3);
    const messages3 = structuredClone(raw3);
    assert.equal(third.carryInto(messages3), true);
    assert.equal(messages3.filter(m => typeof m.content === 'string' && m.content.startsWith(ARCHIVE_PREFIX)).length, 1);
    assert.deepEqual(messages3.slice(-3).map(m => m.content), ['下一句', '好的。', '第三句']);
});

// 按内容找：编辑过前面的消息（含 Chat 自己压缩过、发来“存档 + 后面几句”）时哈希变了，找不到记录；
// 不是“上一条回复 + 新的一句”结尾的也不找。两种都静默照 Chat 的完整历史发。
test('对不上就照 Chat 的完整历史发：编辑过前面的消息、不是紧接的一句、上一条回复改过', async () => {
    for (const [name, change, reason] of [
        ['编辑过前面的消息', raw => { raw[1] = { role: 'user', content: '改过的问题' }; return raw; }, null],
        ['连发两句', raw => raw.slice(0, -1).concat({ role: 'user', content: '连发两句' }, { role: 'user', content: '第二句' }), null],
        ['上一条回复改过', raw => { raw.at(-2).content = '用户改写过的回复'; return raw; }, 'reply_changed'],
    ]) {
        const t = setup();
        const { raw } = await compactedReply(t);
        const loop = t.make();
        const raw2 = change(nextTurn(raw));
        loop.noteRequestIn(raw2);
        const messages = structuredClone(raw2);
        assert.equal(loop.carryInto(messages), false, name);
        assert.deepEqual(messages, raw2, name);
        assert.equal(t.rows.findLast(row => row.type === 'carry_skipped')?.reason ?? null, reason, name);
        assert.equal(t.rows.some(row => row.type === 'carry'), false, name);
    }
});

test('开头相同的两段对话不会串：哈希覆盖整段历史', async () => {
    const t = setup();
    const { raw } = await compactedReply(t);
    const other = nextTurn(raw);
    other[2] = { role: 'assistant', content: '另一段对话里不同的回答' }; // 第一句一样，后面不同
    const loop = t.make();
    loop.noteRequestIn(other);
    assert.equal(loop.carryInto(structuredClone(other)), false);
});

test('后台重启后照样接上：记录在磁盘上，换一份新加载的模块也找得到', async () => {
    const t = setup();
    const { raw, sent } = await compactedReply(t);
    const file = require.resolve('../modules/vcpLoop/breakpointCompaction');
    delete require.cache[file];
    t.compaction = require('../modules/vcpLoop/breakpointCompaction').createLoopCompaction;
    const loop = t.make();
    const raw2 = nextTurn(raw);
    loop.noteRequestIn(raw2);
    const messages = structuredClone(raw2);
    assert.equal(loop.carryInto(messages), true);
    assert.deepEqual(messages.slice(0, sent.length), sent);
});

test('重新生成：换了的回复和记录里的结尾对不上，下一句不会接到旧回复上', async () => {
    const t = setup();
    const { raw } = await compactedReply(t);
    const regen = t.make();
    regen.noteRequestIn(raw); // 和上一次一模一样：重新生成
    const messages = structuredClone(raw);
    assert.equal(regen.carryInto(messages), false);
    round(regen, messages, 1, 3000);
    regen.noteFinal(messages, '重新生成的回答');
    regen.noteReplyEnd();
    const next = t.make();
    const raw2 = nextTurn(raw, '重新生成的回答');
    next.noteRequestIn(raw2);
    assert.equal(next.carryInto(structuredClone(raw2)), false);
    assert.equal(t.rows.findLast(row => row.type === 'carry_skipped').reason, 'reply_changed');
});

test('接上以后中止（没有正常结束）：链断了，再下一句照完整历史发', async () => {
    const t = setup();
    const { raw } = await compactedReply(t);
    const loop = t.make();
    const raw2 = nextTurn(raw);
    loop.noteRequestIn(raw2);
    assert.equal(loop.carryInto(structuredClone(raw2)), true);
    loop.noteReplyEnd(); // 中止、出错、轮数上限都只走这里
    const next = t.make();
    const raw3 = [...raw2, { role: 'assistant', content: '半截' }, { role: 'user', content: '第三句' }];
    next.noteRequestIn(raw3);
    assert.equal(next.carryInto(structuredClone(raw3)), false);
});

test('不需要会话 ID：按内容记、按内容接（外部客户端也能用）', async () => {
    const t = setup();
    const { raw } = await compactedReply(t);
    assert.equal(t.rows.some(row => row.type === 'carry_saved'), true);
    const loop = t.make();
    const raw2 = nextTurn(raw);
    loop.noteRequestIn(raw2);
    assert.equal(loop.carryInto(structuredClone(raw2)), true);
});

test('新的一句是断点：过压缩线和首轮一起发存档、不等；过等待线先等存档拼好再发', async () => {
    // 估算约 11k：压缩线 5000、等待线 20000 时只发不等
    const long = () => [SYSTEM, { role: 'user', content: '先前' }, { role: 'assistant', content: '先前的回答，'.repeat(3000) }, { role: 'user', content: '新的一句' }];
    const gate = deferred();
    const a = setup({ env: { LoopCompactionHardLine: '5000' }, fetch: () => gate.promise.then(archiveStream) });
    const loop = a.make();
    const messages = long();
    loop.noteRequestIn(messages);
    const body = { model: 'm', stream: true, messages: structuredClone(messages) };
    assert.equal(await loop.atRequestStart({ body, messages }), false);
    assert.equal(a.calls.length, 1);
    assert.deepEqual(a.calls[0].messages, [...body.messages, { role: 'user', content: CHECKPOINT_PROMPT }]); // 首轮请求原样 + 一句指令
    assert.equal(a.rows.find(row => row.type === 'breakpoint').kind, 'request_in');
    assert.equal(a.rows.some(row => row.type === 'wait'), false);
    gate.resolve();

    // 等待线 10000：先等存档，拼成 system + 存档 + 新的一句
    const b = setup({ env: { LoopCompactionHardLine: '5000', LoopCompactionWaitLine: '10000' } });
    const loopB = b.make();
    const messagesB = long();
    loopB.noteRequestIn(messagesB);
    assert.equal(await loopB.atRequestStart({ body: { model: 'm', messages: structuredClone(messagesB) }, messages: messagesB }), true);
    assert.equal(messagesB.length, 3);
    assert.ok(messagesB[1].content.includes(CHECKPOINT));
    assert.deepEqual(messagesB[2], { role: 'user', content: '新的一句' });
    assert.equal(b.rows.find(row => row.type === 'wait').ready, true);
});

test('回复结束不发存档；回复结束后才回来的存档，下一句进来直接拼上，不等', async () => {
    const gate = deferred();
    let calls = 0;
    const t = setup({ fetch: () => (++calls === 1 ? archiveStream() : gate.promise.then(archiveStream)) });
    const loop = t.make();
    const raw = history();
    loop.noteRequestIn(raw);
    const messages = structuredClone(raw);
    await loop.atRequestStart({ body: { model: 'm', messages }, messages });
    messages.push(...tool('c1'));
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    await settle(t.rows, 'checkpoint');
    messages.push(...tool('c2'));
    round(loop, messages, 2, 17000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages }); // skipped_ready
    await loop.spliceAt(messages);
    messages.push(...tool('c3'));
    round(loop, messages, 3, 16500);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages }); // 拼接后再过压缩线：第二份存档，挂着
    assert.equal(calls, 2);
    round(loop, messages, 4, 16600);
    loop.noteFinal(messages, '完成');
    assert.equal(loop.atBreakpoint({ kind: 'reply_end', gateBusy: false }).decision !== undefined, true);
    loop.noteReplyEnd();
    assert.equal(calls, 2); // 回复结束没有再发
    assert.equal(t.rows.find(row => row.type === 'carry_saved').pending, true);
    gate.resolve(); // 用户还没说话，第二份存档回来了
    await settle(t.rows, 'checkpoint', 2);

    const next = t.make();
    const raw2 = nextTurn(raw, '完成');
    next.noteRequestIn(raw2);
    const messages2 = structuredClone(raw2);
    assert.equal(next.carryInto(messages2), true);
    assert.equal(await next.atRequestStart({ body: { model: 'm', messages: messages2 }, messages: messages2 }), true);
    assert.equal(t.rows.filter(row => row.type === 'wait').length, 0);
    const splice = t.rows.findLast(row => row.type === 'splice');
    assert.equal(splice.k, 0);
    // 第二份存档覆盖到 c3 的结果：拼完是 system + 新存档 + 用户原话 + 上条回复的结尾 + 下一句
    assert.equal(messages2.length, 5);
    assert.deepEqual(messages2[0], SYSTEM);
    assert.ok(messages2[1].content.startsWith(ARCHIVE_PREFIX));
    assert.deepEqual(messages2.slice(2), [
        { role: 'user', content: '请逐个读这些文件并汇总' },
        { role: 'assistant', content: '完成' },
        { role: 'user', content: '下一句' },
    ]);
});

test('回复比存档先结束、这条回复里没拼接过：也记下，存档回来后补写，下一句开头直接拼上', async () => {
    const gate = deferred();
    const t = setup({ fetch: () => gate.promise.then(archiveStream) });
    const loop = t.make();
    const raw = history();
    loop.noteRequestIn(raw);
    const messages = structuredClone(raw);
    await loop.atRequestStart({ body: { model: 'm', messages }, messages });
    messages.push(...tool('c1'));
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages }); // 过压缩线，存档挂着
    round(loop, messages, 2, 16500);
    loop.noteFinal(messages, '读完了。');
    loop.noteReplyEnd();
    assert.equal(t.rows.find(row => row.type === 'carry_saved').pending, true);
    gate.resolve();
    await settle(t.rows, 'checkpoint');

    // 换一份新加载的模块（等于后台重启）：补写进磁盘的存档照样接得上
    delete require.cache[require.resolve('../modules/vcpLoop/breakpointCompaction')];
    t.compaction = require('../modules/vcpLoop/breakpointCompaction').createLoopCompaction;
    const next = t.make();
    const raw2 = nextTurn(raw, '读完了。');
    next.noteRequestIn(raw2);
    const messages2 = structuredClone(raw2);
    assert.equal(next.carryInto(messages2), true);
    assert.equal(await next.atRequestStart({ body: { model: 'm', messages: messages2 }, messages: messages2 }), true);
    assert.ok(messages2[1].content.startsWith(ARCHIVE_PREFIX));
    assert.deepEqual(messages2.slice(2).map(m => m.content), ['请逐个读这些文件并汇总', '读完了。', '下一句']);
});

test('过了压缩线、没到等待线：存档没回来就照常发，不等（没准备好就不插入）', async () => {
    // 估算约 11k：压缩线 10000、等待线 15000
    const long = () => [SYSTEM, { role: 'user', content: '先前' }, { role: 'assistant', content: '先前的回答，'.repeat(3000) }, { role: 'user', content: '新的一句' }];
    const gate = deferred();
    const t = setup({ env: { LoopCompactionHardLine: '10000', LoopCompactionWaitLine: '15000' },
        fetch: () => gate.promise.then(archiveStream) });
    const loop = t.make();
    const messages = long();
    loop.noteRequestIn(messages);
    assert.equal(await loop.atRequestStart({ body: { model: 'm', messages: structuredClone(messages) }, messages }), false);
    assert.equal(t.rows.find(row => row.type === 'breakpoint').W, 15000);
    // 工具断点上同样不等：用量 12000，过压缩线、没到等待线
    messages.push(...tool('c1'));
    round(loop, messages, 1, 12000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    assert.equal(await loop.spliceAt(messages), null);
    assert.equal(t.rows.some(row => row.type === 'wait'), false);
    gate.resolve();
});

test('处理器已把最后一轮的助手消息追加进来时，记录里不重复', async () => {
    const t = setup();
    const loop = t.make();
    const raw = history();
    loop.noteRequestIn(raw);
    const messages = structuredClone(raw);
    await loop.atRequestStart({ body: { model: 'm', messages }, messages });
    messages.push(...tool('c1'));
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    await settle(t.rows, 'checkpoint');
    messages.push(...tool('c2'));
    round(loop, messages, 2, 17000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    assert.ok(await loop.spliceAt(messages));
    messages.push({ role: 'assistant', content: '\n汇总完毕。' }); // 流式处理器先追加，再发现没有工具调用
    round(loop, messages, 3, 5000);
    loop.noteFinal(messages, '\n汇总完毕。');
    loop.noteReplyEnd();
    const next = t.make();
    const raw2 = nextTurn(raw);
    next.noteRequestIn(raw2);
    const sent = structuredClone(raw2);
    assert.equal(next.carryInto(sent), true);
    assert.equal(sent.filter(m => m.role === 'assistant' && m.content === '汇总完毕。').length, 1);
    assert.equal(sent.filter(m => m.role === 'assistant' && m.content === '\n汇总完毕。').length, 0);
    assert.deepEqual(sent.at(-2), { role: 'assistant', content: '汇总完毕。' });
});

// 记忆思维托盘每句把记忆区（含当前时间、检索到的记忆）搬成一条 [系统提示:] user 消息，插在末条之前（深度 1）。
// 它不在 Chat 的历史里，每句都是新生成的：拼接时不压进存档，接续时换成这一句的，不带上一句的旧块。
test('托盘块：拼接时留在存档之后，接续时换成这一句的', async () => {
    const t = setup();
    const tray = time => ({ role: 'user', content: '[系统提示:]\n现在是 ' + time + '。\n[本轮记忆] 相关日记若干' });
    const withTray = (raw, time) => [...raw.slice(0, -1), tray(time), raw.at(-1)];
    const loop = t.make();
    const raw = history();
    loop.noteRequestIn(raw);
    const messages = withTray(raw, '10:00');
    assert.equal(loop.carryInto(messages), false);
    await loop.atRequestStart({ body: { model: 'm', messages }, messages });
    messages.push(...tool('c1'));
    round(loop, messages, 1, 16000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    await settle(t.rows, 'checkpoint');
    messages.push(...tool('c2'));
    round(loop, messages, 2, 17000);
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    assert.ok(await loop.spliceAt(messages));
    // system + 存档 + 托盘 + 原话 + c2
    assert.ok(messages[1].content.startsWith(ARCHIVE_PREFIX));
    assert.deepEqual(messages[2], tray('10:00'));
    assert.deepEqual(messages[3], raw.at(-1));
    round(loop, messages, 3, 5000);
    loop.noteFinal(messages, '\n汇总完毕。');
    loop.noteReplyEnd();

    const next = t.make();
    const raw2 = nextTurn(raw);
    next.noteRequestIn(raw2);
    const messages2 = withTray(raw2, '10:05');
    assert.equal(next.carryInto(messages2), true);
    const trays = messages2.filter(message => message.content?.startsWith?.('[系统提示:]\n现在是'));
    assert.deepEqual(trays, [tray('10:05')]); // 旧块去掉，只留这一句的
    assert.deepEqual(messages2.slice(-2), [tray('10:05'), { role: 'user', content: '下一句' }]);
    assert.ok(messages2[1].content.startsWith(ARCHIVE_PREFIX));
});
