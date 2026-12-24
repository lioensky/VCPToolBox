'use strict';

// 回调落盘失败的兜底契约：结果 JSON 缺失时，经 asyncResultStore 通用兜底钩子
// 从 AgentAssistant 已持久化的归档 MD 取终态并原子自愈落盘。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const store = require('../modules/asyncResultStore');
const agentAssistant = require('../Plugin/AgentAssistant/AgentAssistant');
const { clipAtUtf16Boundary, activeDelegations } = agentAssistant._internal;

const BOX = path.resolve(__dirname, '..');
const TASK = 'aa-delegation-1795612110179-f530e98e';

function archive(status, body, taskPrompt = 'mock prompt') {
    return `# 委托任务归档报告: ${TASK}\n\n- **执行者:** Nova\n` +
        `- **生成时间:** 2026-11-25 21:00\n- **任务状态:** ${status}\n\n` +
        `## 原始委托要求\n\n> ${String(taskPrompt).split('\n').join('\n> ')}\n\n` +
        `---\n\n## 最终执行结果\n\n${body}\n`;
}

async function withTempDir(fn) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'deleg-archive-'));
    try { return await fn(dir); }
    finally { await fsp.rm(dir, { recursive: true, force: true }); }
}

test('归档兜底经通用钩子隔离插件边界、校验合法 ID 并跳过仍在执行中的任务', () => withTempDir(async dir => {
    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive('Succeed', '完成报告'));
    assert.equal(await store.readFallbackResult('Other', TASK, { archiveDir: dir }), null);
    assert.equal(await store.readFallbackResult('AgentAssistant', '../evil', { archiveDir: dir }), null);

    // 活跃任务（含回调尚在飞行中）不提前固化兜底
    activeDelegations.set(TASK, { id: TASK, status: 'running' });
    try {
        assert.equal(await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir }), null);
    } finally {
        activeDelegations.delete(TASK);
    }

    const receipt = await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir });
    assert.match(receipt, /✅ 已完成/);
    assert.match(receipt, /完成报告/);
    assert.match(receipt, /归档兜底/);
}));

test('报告自身以 ## 最终执行结果 开头、或原始委托要求含该标题时均精准提取正文', () => withTempDir(async dir => {
    // 场景 1：被委托 Agent 的报告自身以 "## 最终执行结果" 开头
    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive('Succeed', '## 最终执行结果\n真实完成正文'));
    const r1 = await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir });
    assert.match(r1, /真实完成正文/);

    // 场景 2：原始委托要求（带 > 引用前缀）包含 "## 最终执行结果" 与 "---"
    const trickyPrompt = '请严格按以下格式输出：\n---\n\n## 最终执行结果\n示例模板不要当真';
    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive('Succeed', '真正的执行结论', trickyPrompt));
    const r2 = await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir });
    assert.match(r2, /真正的执行结论/);
    assert.doesNotMatch(r2, /示例模板不要当真/);
}));

test('无归档 / 坏归档返回 null，保持「结果待更新」语义', () => withTempDir(async dir => {
    assert.equal(await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir }), null);
    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), '# 残缺归档\n\n没有状态与正文');
    assert.equal(await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir }), null);
}));

test('四种终态徽标可解析，长正文安全截断不劈断 UTF-16 代理对，且可原子自愈落盘', () => withTempDir(async dir => {
    const resultsRoot = path.join(dir, 'VCPAsyncResults');
    for (const [status, badge] of Object.entries({
        Succeed: '✅ 已完成', Failed: '❌ 执行异常',
        Stopped: '⏸️ 已停止', Cancelled: '⏹️ 已取消'
    })) {
        await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive(status, '短正文'));
        assert.match(await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir }), new RegExp(badge));
    }

    // 第 3999~4000 位置恰好放一个 UTF-16 代理对 Emoji（🚀 = \uD83D\uDE80）
    const emojiBody = 'a'.repeat(3999) + '🚀' + 'b'.repeat(200);
    assert.equal(clipAtUtf16Boundary(emojiBody, 4000), 'a'.repeat(3999));

    await fsp.writeFile(path.join(dir, `Nova_${TASK}.md`), archive('Failed', emojiBody));
    const clipped = await store.readFallbackResult('AgentAssistant', TASK, { archiveDir: dir, root: resultsRoot });
    assert.ok(clipped.length < 5000);
    assert.match(clipped, /已截断/);
    // 验证没有孤立高代理项
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(clipped), false);

    // 验证已原子自愈写入 VCPAsyncResults JSON，且不覆盖已有文件
    const persistedPath = store.resultPath(resultsRoot, 'AgentAssistant', TASK);
    const persisted = JSON.parse(await fsp.readFile(persistedPath, 'utf8'));
    assert.equal(persisted.status, 'Failed');
    assert.equal(persisted.message, clipped);
}));

test('messageProcessor 在 ENOENT 分支调用通用兜底钩子，且 AgentAssistant 源码具备异常写入与 proxy:false 保护', () => {
    const mpSrc = fs.readFileSync(path.join(BOX, 'modules/messageProcessor.js'), 'utf8');
    assert.match(mpSrc, /readFallbackResult\(pluginName, requestId, \{ root: VCP_ASYNC_RESULTS_DIR \}\)/);
    assert.match(mpSrc, /error\.code === 'ENOENT'[\s\S]{0,400}archiveFallback/);

    const aaSrc = fs.readFileSync(path.join(BOX, 'Plugin/AgentAssistant/AgentAssistant.js'), 'utf8');
    assert.match(aaSrc, /finalReport = budgetReport \|\| `任务执行过程中发生异常:/);
    assert.match(aaSrc, /sendDelegationCallback[\s\S]{0,800}proxy:\s*false/);
    assert.match(aaSrc, /asyncResultStore\.writeJson\(asyncResultsRoot, destination, payload, \{ createOnly: true \}\)/);
});
