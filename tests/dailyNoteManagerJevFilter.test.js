'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// 这些测试不启动向量库，也不访问 Jev 网络。
const discoveryPath = require.resolve('../modules/associativeDiscovery');
require.cache[discoveryPath] = { exports: {}, loaded: true };
const manager = require('../Plugin/DailyNoteManager/daily-note-manager');
delete require.cache[discoveryPath];

const args = { command: 'list', folder: 'Journal', startDate: '2026-11-29', endDate: '2026-11-29' };
const prompt = '是否并列记录了两个独立事件？';
const notice = 'JEV 的判断仅作参考，更多交由你自己判断。';
const filename = i => `2026-11-29-00_00_${String(i).padStart(2, '0')}.txt`;
const diary = i => `${i}\n正文\nTag: 私有锚, 机制, 泛类\n`;
const answer = noul => ({ answers: { keep: { noul } } });

async function setup(t, count, client) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daily-note-jev-'));
    const previous = process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH = root;
    t.after(async () => {
        if (previous === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = previous;
        await manager.shutdown();
        await fs.rm(root, { recursive: true, force: true });
    });
    const folder = path.join(root, 'Journal');
    await fs.mkdir(folder);
    await Promise.all(Array.from({ length: count }, (_, i) => fs.writeFile(path.join(folder, filename(i)), diary(i))));
    await fs.writeFile(path.join(folder, '2026-11-28-00_00_00.md'), '日期范围外');
    require.cache[discoveryPath] = { exports: {}, loaded: true };
    try {
        manager.initialize({}, { jevClient: client });
    } finally {
        delete require.cache[discoveryPath];
    }
    return folder;
}

test('省略和留空保持原输出；非法字段报错；空日期范围不调用 Jev', async t => {
    let calls = 0;
    await setup(t, 1, { decide() { calls++; return answer(1); } });
    const original = await manager.processToolCall(args);
    assert.deepEqual(original, {
        status: 'success',
        result: `在「Journal」中找到 1 条日记（2026-11-29 ~ 2026-11-29）：\n\n--- [Journal/${filename(0)}] ---\n${diary(0).trimEnd()}`
    });
    assert.deepEqual(await manager.processToolCall({ ...args, jevprompt: '  \n ' }), original);
    assert.equal((await manager.processToolCall({ ...args, jevprompt: true })).status, 'error');
    const empty = await manager.processToolCall({ ...args, startDate: '2026-11-27', endDate: '2026-11-27', jevprompt: prompt });
    assert.equal(empty.result.split('\n')[0], notice);
    assert.match(empty.result, /未找到/);
    assert.equal(calls, 0);
});

test('完整正文及原序 Tag 逐篇送审，十路并发完成后按原顺序输出', async t => {
    const calls = [];
    let inFlight = 0;
    let peak = 0;
    let releaseFirst;
    const holdFirst = new Promise(resolve => { releaseFirst = resolve; });
    await setup(t, 23, { async decide(state, questions, options) {
        const i = Number(state.diary.split('\n', 1)[0]);
        calls.push({ state, questions, options });
        peak = Math.max(peak, ++inFlight);
        if (i === 0) await holdFirst;
        else {
            await delay(1);
            if (i === 10) releaseFirst();
        }
        inFlight--;
        return answer(i % 2 === 0 ? 0.5 : 0.49);
    } });
    const result = await manager.processToolCall({ ...args, jevprompt: prompt });
    assert.equal(result.status, 'success');
    assert.equal(result.result.split('\n')[0], notice);
    assert.equal(peak, 10);
    assert.equal(calls.length, 23);
    assert.deepEqual(calls[0].state, { diary: diary(0) });
    assert.equal(calls[0].questions.keep.type, 'noul');
    assert.ok(calls[0].questions.keep.instructions.endsWith(prompt));
    assert.equal(calls[0].options.maxRetries, 0);
    assert.match(result.result, /候选 23，符合 12，不符合 11，未判定 0/);
    assert.deepEqual([...result.result.matchAll(/--- \[Journal\/(.+?)\] ---/g)].map(m => m[1]),
        Array.from({ length: 12 }, (_, i) => filename(2 * i)));
});

test('缺答、坏值或上游错误不会计为不符合；未配置明确报错', async t => {
    await setup(t, 5, { async decide({ diary: text }) {
        if (text.startsWith('0')) return answer(0.9);
        if (text.startsWith('1')) return answer(0.1);
        if (text.startsWith('2')) return { answers: {} };
        if (text.startsWith('3')) return answer('0.9');
        throw new Error('fixture network error');
    } });
    const result = await manager.processToolCall({ ...args, jevprompt: prompt });
    assert.equal(result.status, 'partial');
    assert.equal(result.result.split('\n')[0], notice);
    assert.match(result.result, /候选 5，符合 1，不符合 1，未判定 3/);
    for (const i of [2, 3, 4]) assert.ok(result.result.includes(`- Journal/${filename(i)}`));
    manager.setDependencies({ jevClient: { isConfigured: () => false, decide: () => assert.fail('未配置不应调用') } });
    assert.match((await manager.processToolCall({ ...args, jevprompt: prompt })).error, /未配置/);
});

test('取消传给在途请求，剩余候选不提交', async t => {
    const controller = new AbortController();
    let calls = 0;
    await setup(t, 12, { async decide(_state, _questions, options) {
        if (++calls === 10) queueMicrotask(() => controller.abort());
        await delay(1000, undefined, { signal: options.signal });
        return answer(1);
    } });
    const result = await manager.processToolCall({ ...args, jevprompt: prompt }, { signal: controller.signal });
    assert.equal(calls, 10);
    assert.equal(result.status, 'partial');
    assert.match(result.result, /候选 12，符合 0，不符合 0，未判定 12/);
});

test('链接不作为候选正文外发', async t => {
    const folder = await setup(t, 0, { decide: () => assert.fail('不应发送链接内容') });
    try {
        await fs.symlink(path.join(folder, '2026-11-28-00_00_00.md'), path.join(folder, filename(0)), 'file');
    } catch (error) {
        if (error.code === 'EPERM') return t.skip('当前 Windows 用户无符号链接权限');
        throw error;
    }
    const result = await manager.processToolCall({ ...args, jevprompt: prompt });
    assert.equal(result.status, 'partial');
    assert.match(result.result, /候选 1，符合 0，不符合 0，未判定 1/);
});
