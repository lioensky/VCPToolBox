'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLoopCompaction, consumeLoopCompactionPrompt, parseConfig, decideBreakpoint, fingerprint, localDate } =
    require('../modules/vcpLoop/breakpointCompaction');

function observe({ env = {}, requestId = 'r1', write, now } = {}) {
    const rows = [];
    const loop = createLoopCompaction({
        env: { LoopCompaction: 'observe', LoopCompactionWaitLine: '200000', ...env }, // 压缩线默认 15 万、等待线 20 万，沿用原先的判定
        model: 'test-model', requestId, write: write ?? (row => rows.push(row)), now,
    });
    return { loop, rows };
}

test('解析默认值和绝对 token 数，每个非法配置项只告警一次', t => {
    const warnings = t.mock.method(console, 'warn', () => {});
    assert.deepEqual(parseConfig({}), { mode: 'off', H: 150000, W: 400000, maxPerReply: 3, maxOutputTokens: 16000, timeoutMs: 900000, idleMs: 120000, maxFailures: 2 });
    assert.deepEqual(parseConfig({
        LoopCompaction: 'observe', LoopCompactionHardLine: '300001', LoopCompactionMaxPerReply: '7',
    }), { mode: 'observe', H: 300001, W: 450001, maxPerReply: 7, maxOutputTokens: 16000, timeoutMs: 900000, idleMs: 120000, maxFailures: 2 });
    // 压缩线本身就是开始存档的线，没有单独的预备线
    assert.equal(parseConfig({ LoopCompactionHardLine: '12000', LoopCompactionPreLine: '5000' }).H, 12000);
    assert.equal(parseConfig({ LoopCompaction: 'request' }).mode, 'request');
    assert.equal(parseConfig({ LoopCompaction: 'on' }).mode, 'on');

    const bad = {
        LoopCompaction: 'enforce', LoopCompactionHardLine: '1e5', LoopCompactionMaxPerReply: '21',
    };
    for (let index = 0; index < 2; index++) {
        assert.deepEqual(parseConfig(bad), { mode: 'off', H: 150000, W: 400000, maxPerReply: 3, maxOutputTokens: 16000, timeoutMs: 900000, idleMs: 120000, maxFailures: 2 });
    }
    assert.equal(warnings.mock.callCount(), 3);
});

test('Chat 设置随请求带来的开关和压缩线优先于 config.env，不认的值照 config.env', () => {
    const env = { LoopCompaction: 'observe', LoopCompactionHardLine: '300000' };
    assert.deepEqual(parseConfig(env, { mode: 'on', hardLine: 120000 }),
        { mode: 'on', H: 120000, W: 400000, maxPerReply: 3, maxOutputTokens: 16000, timeoutMs: 900000, idleMs: 120000, maxFailures: 2, fromChat: { mode: 'on', H: 120000 } });
    // 等待线：默认 40 万和压缩线 1.5 倍取大；Chat 填了用 Chat 的，但不低于压缩线
    assert.equal(parseConfig({}, { mode: 'on', hardLine: 300000 }).W, 450000);
    assert.equal(parseConfig({}, { mode: 'on', hardLine: 150000, waitLine: 200000 }).W, 200000);
    assert.equal(parseConfig({}, { mode: 'on', hardLine: 150000, waitLine: 100000 }).W, 150000);
    assert.equal(parseConfig({}, { mode: 'on', hardLine: 150000, waitLine: '2e5' }).W, 400000);
    assert.equal(parseConfig({ LoopCompaction: 'on' }, { mode: 'off' }).mode, 'off');
    assert.equal(parseConfig({}, { mode: 'on' }).H, 150000);
    for (const bad of [null, 'on', { mode: 'enforce' }, { hardLine: 9999 }, { hardLine: '1e5' }]) {
        assert.deepEqual(parseConfig(env, bad), parseConfig(env));
    }
    assert.equal(createLoopCompaction({ env: { LoopCompaction: 'on' }, chat: { mode: 'off' } }), null);
    const rows = [];
    const compaction = createLoopCompaction({ env: {}, chat: { mode: 'on', hardLine: 50000 }, write: row => rows.push(row) });
    compaction.noteRequestIn([{ role: 'user', content: '你好' }]);
    assert.equal(rows[0].mode, 'on');
    assert.equal(rows[0].H, 50000);
    assert.deepEqual(rows[0].fromChat, { mode: 'on', H: 50000 });
});

test('顶层系统指令在展开前被清理，并可覆盖 Chat 关闭；observe 不请求上游', () => {
    const messages = [
        { role: 'system', content: '开头\r\n \t{{VCP_LOOP_COMPACTION:observe:HL150000:WL500000}}\t\r\n末尾' },
        { role: 'system', content: '{{VCP_LOOP_COMPACTION:on}}' },
        { role: 'user', content: '{{VCP_LOOP_COMPACTION:request}}' },
    ];
    const untouched = messages.slice(1);
    const prompt = consumeLoopCompactionPrompt(messages);
    assert.deepEqual(prompt, { mode: 'observe', hardLine: 150000, waitLine: 500000 });
    assert.equal(messages[0].content, '开头\r\n末尾');
    assert.deepEqual(messages.slice(1), untouched);

    const rows = [];
    const loop = createLoopCompaction({
        env: { LoopCompaction: 'off', LoopCompactionHardLine: '180000' },
        chat: { mode: 'off', hardLine: 200000, waitLine: 300000 },
        prompt, write: row => rows.push(row), fetch: () => assert.fail('observe 不应请求存档'),
    });
    loop.noteRequestIn(messages);
    loop.bindUpstream({ apiUrl: 'https://example.invalid' });
    loop.noteSent({ round: 1, sentCount: messages.length, loopCount: messages.length, body: { messages } });
    loop.noteUsage({ prompt_tokens: 150000 });
    assert.equal(loop.atBreakpoint({ kind: 'tool', messages }).decision, 'would_start');
    assert.equal(rows[0].mode, 'observe');
    assert.deepEqual(rows[0].fromPrompt, { mode: 'observe', H: 150000, W: 500000 });
    assert.equal(rows.at(-1).W, 500000);
});

test('系统指令支持多段文本、任意阈值顺序，并按字段回退', () => {
    const image = { type: 'image_url', image_url: { url: 'unchanged' } };
    const messages = [{ role: 'system', content: [
        { type: 'text', text: '说明 {{VCP_LOOP_COMPACTION:observe}}' },
        image,
        { type: 'text', text: '{{VCP_LOOP_COMPACTION:request:WL10000:HL600000}}\n正文' },
    ] }];
    let prompt = consumeLoopCompactionPrompt(messages);
    assert.deepEqual(prompt, { mode: 'request', waitLine: 10000, hardLine: 600000 });
    assert.equal(messages[0].content[0].text, '说明 {{VCP_LOOP_COMPACTION:observe}}');
    assert.strictEqual(messages[0].content[1], image);
    assert.equal(messages[0].content[2].text, '正文');
    assert.equal(parseConfig({}, null, prompt).W, 600000);

    messages[0].content = '{{VCP_LOOP_COMPACTION:on:HL320000}}';
    prompt = consumeLoopCompactionPrompt(messages);
    assert.equal(messages[0].content, '');
    assert.deepEqual(prompt, { mode: 'on', hardLine: 320000 });
    assert.equal(parseConfig({}, null, prompt).W, 480000);
    assert.equal(parseConfig({}, { waitLine: 510000 }, prompt).W, 510000);
    assert.equal(parseConfig({ LoopCompactionWaitLine: '530000' }, null, prompt).W, 530000);
    messages[0].content = '{{VCP_LOOP_COMPACTION:on:WL600000}}';
    prompt = consumeLoopCompactionPrompt(messages);
    assert.equal(parseConfig({ LoopCompactionHardLine: '20000' }, { hardLine: 30000 }, prompt).H, 30000);
    assert.equal(parseConfig({ LoopCompactionHardLine: '20000' }, null, prompt).H, 20000);
    messages[0].content = '{{VCP_LOOP_COMPACTION:on}}';
    assert.deepEqual(consumeLoopCompactionPrompt(messages), { mode: 'on' });
});

test('无效或多个独立控制行整组回退，其他角色与行内文本不参与解析', () => {
    const invalid = ['off', '', 'on:HL9999', 'on:WL9007199254740992', 'on:HL1e5',
        'on:HL150000:HL150000', 'on:WL500000:other', 'ON'];
    for (const fields of invalid) {
        const messages = [{ role: 'system', content: `{{VCP_LOOP_COMPACTION:${fields}}}\n正文` }];
        assert.equal(consumeLoopCompactionPrompt(messages), null, fields);
        assert.equal(messages[0].content, '正文', fields);
    }
    const repeated = [{ role: 'system', content: [
        { type: 'text', text: '{{VCP_LOOP_COMPACTION:on}}' },
        { type: 'text', text: '{{VCP_LOOP_COMPACTION:request}}' },
    ] }];
    assert.equal(consumeLoopCompactionPrompt(repeated), null);
    assert.deepEqual(repeated[0].content.map(part => part.text), ['', '']);
    const nested = [{ role: 'user', content: '{{VCP_LOOP_COMPACTION:on}}' },
        { role: 'system', content: '{{VCP_LOOP_COMPACTION:on}}' }];
    assert.equal(consumeLoopCompactionPrompt(nested), null);
    assert.ok(nested.every(message => message.content === '{{VCP_LOOP_COMPACTION:on}}'));
});

test('决定表按闸门、上限、等待、压缩线的顺序判断，过两轮才算回来', () => {
    const step = (k, used, state, gateBusy = null) => decideBreakpoint({
        H: 150000, W: 200000, maxPerReply: 1, k, used, gateBusy, sentCount: 9, state,
    });
    const empty = { completed: 0, pendingSince: null };
    assert.equal(step(1, 149999, empty).decision, 'below');
    const start = step(1, 150000, empty);
    assert.deepEqual(start, { decision: 'would_start', B: 9, state: { completed: 0, pendingSince: 1 } });
    assert.equal(step(1, 200000, empty).overHard, true);
    assert.equal(step(1, 200000, start.state).decision, 'would_wait');
    assert.equal(step(2, 150001, start.state).decision, 'pending');
    assert.equal(step(2, 149999, start.state).decision, 'pending');
    assert.equal(step(2, 200000, start.state).decision, 'would_wait');
    const max = step(3, 1, start.state);
    assert.deepEqual(max, { decision: 'skipped_max', state: { completed: 1, pendingSince: null } });
    assert.equal(step(3, 1, start.state, true).decision, 'skipped_gate');
});

test('指纹规范化正文、图片占位、工具调用和调用 ID', () => {
    const expected = createHash('sha256').update('user\n中 文[image_url]附上').digest('hex').slice(0, 12);
    assert.equal(fingerprint({ role: 'user', content: '  中 \n文[image_url]附上  ' }), expected);
    assert.equal(fingerprint({ role: 'user', content: [
        { type: 'text', text: ' 中\t文' }, { type: 'image_url', image_url: { url: 'ignore' } },
        { type: 'text', text: '附上 ' },
    ] }), expected);

    const call = (name, args) => ({ function: { name, arguments: args } });
    const first = call('Demo', '{"key":"a   b"}');
    const second = call('Other', '{}');
    const assistant = tool_calls => fingerprint({ role: 'assistant', content: null, tool_calls });
    assert.equal(assistant([first]), assistant([call('Demo', '{"key":"a b"}')]));
    assert.notEqual(assistant([first, second]), assistant([second, first]));
    assert.notEqual(assistant([first]), assistant([call('Demo', '{"key":"other"}')]));
    const tool = { role: 'tool', content: 'same' };
    assert.notEqual(fingerprint({ ...tool, tool_call_id: 'a' }), fingerprint({ ...tool, tool_call_id: 'b' }));
});

test('关闭时无实例，观测时只写计数、用量、指纹和断点', () => {
    assert.equal(createLoopCompaction({ env: {}, write: () => assert.fail('默认关闭仍写日志') }), null);
    const { loop, rows } = observe({ now: () => Date.UTC(2026, 11, 5) });
    const body = { messages: [
        { role: 'user', content: '正文只存在于请求里' },
        { role: 'system', content: [{ type: 'text', text: ' [系统提示:][VCHAT上下文智能压缩块]存档正文' }] },
    ] };
    loop.noteRequestIn(body.messages);
    loop.noteSent({ round: 1, sentCount: 2, loopCount: 3, body });
    loop.noteUsage({ input_tokens: 120000, output_tokens: 100, cache_read_input_tokens: 20000, cache_creation_input_tokens: 10000 });
    loop.finishRound();
    loop.noteRoundAppended([{ role: 'assistant', content: '调用' }]);
    loop.noteRoundAppended([{ role: 'tool', content: '返回', tool_call_id: 'a' }]);
    loop.noteRagRefresh();
    loop.atBreakpoint({ kind: 'tool', gateBusy: false });
    loop.noteSent({ round: 2, sentCount: 4, loopCount: 5, body });
    loop.finishRound();
    loop.noteSent({ round: 2, sentCount: 5, loopCount: 5, retry: true, body });
    loop.noteUsage({ prompt_tokens: 201000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } });
    loop.atBreakpoint({ kind: 'reply_end' });
    loop.noteReplyEnd();
    loop.atBreakpoint({ kind: 'reply_end' });
    loop.noteReplyEnd();

    assert.deepEqual(rows.map(row => row.type), [
        'request_in', 'round', 'breakpoint', 'round', 'round', 'breakpoint', 'reply_out',
    ]);
    assert.deepEqual(rows[0].chatCheckpointAt, [1]);
    assert.equal(rows[0].time, '2026-12-05T00:00:00.000Z');
    assert.deepEqual(rows[1], {
        type: 'round', time: rows[0].time, requestId: 'r1', model: 'test-model', k: 1,
        retry: false, sentCount: 2, loopCount: 3, prompt: 150000, completion: 100, cached: 20000,
        cacheWrite: 10000, source: 'usage',
    });
    assert.equal(rows[2].decision, 'would_start');
    assert.equal(rows[2].B, 2);
    assert.equal(rows[3].ragRefresh, true);
    assert.equal(rows[3].source, 'estimate');
    assert.ok(rows[3].prompt > 0);
    assert.equal(rows[3].cached, null);
    assert.equal(rows[4].retry, true);
    assert.equal(rows[4].cached, 0);
    assert.equal(rows[5].decision, 'would_wait');
    assert.equal(rows[5].gateBusy, null);
    assert.equal(rows[6].rounds, 2);
    assert.deepEqual(rows[6].perRound.map(({ k, count, roles }) => ({ k, count, roles })), [
        { k: 1, count: 2, roles: ['assistant', 'tool'] },
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /正文只存在于请求里|存档正文|返回/);
});

test('写日志失败时保留观测流程，传输重发沿用同一轮', t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const { loop } = observe({ write: () => { throw new Error('磁盘不可写'); } });
    const dispatch = loop.noteSent({ round: 1, sentCount: 0, loopCount: 0, body: {} });
    dispatch();
    dispatch();
    loop.finishRound();
    assert.equal(warn.mock.callCount(), 2);

    const saved = observe();
    const sent = saved.loop.noteSent({ round: 1, sentCount: 0, loopCount: 0, body: {} });
    sent('one');
    sent('two');
    saved.loop.finishRound();
    assert.deepEqual(saved.rows.map(row => [row.k, row.retry, row.model]), [[1, false, 'one'], [1, true, 'two']]);
});
