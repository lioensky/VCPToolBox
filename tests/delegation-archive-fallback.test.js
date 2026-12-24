'use strict';

// 回调落盘失败的兜底契约：结果 JSON 缺失时，派遣占位符从已持久化的归档 MD 取终态。
// 只覆盖 AgentAssistant，普通异步插件与「仍在运行」的派遣仍保持「结果待更新」原语义。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const store = require('../modules/asyncResultStore');

const BOX = path.resolve(__dirname, '..');
const TASK = 'aa-delegation-1795612110179-f530e98e';

function archive(status, body) {
    return `# 委托任务归档报告: ${TASK}\n\n- **执行者:** Nova\n` +
        `- **生成时间:** 2026-11-25 21:00\n- **任务状态:** ${status}\n\n` +
        `## 原始委托要求\n\n> mock\n\n---\n\n## 最终执行结果\n\n${body}\n`;
}

async function withTempDir(fn) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'deleg-archive-'));
    try { return await fn(dir); }
    finally { await fsp.rm(dir, { recursive: true, force: true }); }
}

test('归档兜底只对 AgentAssistant 且 id 合法时生效', () => withTempDir(async dir => {
    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive('Succeed', '完成报告'));
    assert.equal(await store.readDelegationArchiveFallback('Other', TASK, dir), null);
    assert.equal(await store.readDelegationArchiveFallback('AgentAssistant', '../evil', dir), null);
    const receipt = await store.readDelegationArchiveFallback('AgentAssistant', TASK, dir);
    assert.match(receipt, /✅ 已完成/);
    assert.match(receipt, /完成报告/);
    assert.match(receipt, /归档兜底/);
}));

test('无归档 / 坏归档返回 null，保持「结果待更新」语义', () => withTempDir(async dir => {
    assert.equal(await store.readDelegationArchiveFallback('AgentAssistant', TASK, dir), null);
    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), '# 残缺归档\n\n没有状态与正文');
    assert.equal(await store.readDelegationArchiveFallback('AgentAssistant', TASK, dir), null);
}));

test('四种终态徽标可解析，长正文被截断', () => withTempDir(async dir => {
    for (const [status, badge] of Object.entries({
        Succeed: '✅ 已完成', Failed: '❌ 执行异常',
        Stopped: '⏸️ 已停止', Cancelled: '⏹️ 已取消'
    })) {
        await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive(status, '短正文'));
        assert.match(await store.readDelegationArchiveFallback('AgentAssistant', TASK, dir), new RegExp(badge));
    }
    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive('Failed', 'x'.repeat(12000)));
    const clipped = await store.readDelegationArchiveFallback('AgentAssistant', TASK, dir);
    assert.ok(clipped.length < 5000, '归档正文必须截断，防止重新撑爆上下文');
    assert.match(clipped, /已截断/);
}));

test('messageProcessor 在 ENOENT 分支调用归档兜底', () => {
    const src = fs.readFileSync(path.join(BOX, 'modules/messageProcessor.js'), 'utf8');
    assert.match(src, /readDelegationArchiveFallback\(pluginName, requestId\)/);
    assert.match(src, /error\.code === 'ENOENT'[\s\S]{0,400}archiveFallback/);
});
