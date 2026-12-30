'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openSoulDb } = require('../store/db');
const { renderSoulContext } = require('../core/context');
const { assessExperienceAdmission, extractSourceTokens } = require('../core/experience-policy');
const { runMetabolism } = require('../services/metabolism');
const { createReflector } = require('../services/reflector');
const { createSoulToolHandler } = require('../services/soul-tool');
const { createTimeGrainPlugin } = require('../index');
const { HOUR_MS } = require('../core/affect');

test('ISS840-01: retired experience cannot be resurrected by addExperience, soul-tool, or reflector even with rephrased trigger', async () => {
  const now = Date.UTC(2026, 11, 30, 10, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-iss840-01-'));
  const dnDir = path.join(tmpDir, 'dn', '星澜');
  fs.mkdirSync(dnDir, { recursive: true });
  fs.writeFileSync(path.join(dnDir, '2026-12-30-10_00_00.txt'), '今天聊完后记录一条复盘', 'utf8');

  try {
    const orig = store.addExperience({
      agentId: '星澜',
      scene: 'casual',
      triggerCue: '对方分享好消息',
      guidance: '每次都给对方列出一长串改进清单和风险提醒',
      now: now - 48 * HOUR_MS
    });
    store.retireExperience('星澜', orig.id, '对方明确表示分享喜悦时不想被浇冷水', now - 24 * HOUR_MS);

    // 1. Direct addExperience with rephrased trigger_cue must reject
    const dup = store.addExperience({
      agentId: '星澜',
      scene: 'casual',
      triggerCue: '听见开心进展',
      guidance: '每次都给对方列出一长串改进清单和风险提醒',
      now
    });
    assert.equal(dup.rejected, true);
    assert.equal(dup.reason, 'retired_conflict');
    assert.equal(dup.retiredId, orig.id);
    assert.equal(store.listExperiences('星澜', { statuses: ['active', 'trial'] }).length, 0);

    // 2. soul-tool add rejects and points caller to restore
    const tool = createSoulToolHandler({ store, clock: () => now });
    const toolRes = await tool.processToolCall({
      agentName: '星澜',
      command: 'experience',
      action: 'add',
      scene: 'casual',
      trigger: '聊到喜事',
      guidance: '每次都给对方列出一长串改进清单和风险提醒'
    });
    assert.equal(toolRes.status, 'error');
    assert.match(toolRes.error, /已撤回/);

    // 3. Reflector silently skips retired conflict without inserting a new trial row
    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir: path.join(tmpDir, 'onering'),
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30, targetAgents: ['星澜'] },
      llmCaller: async () => JSON.stringify({
        summary: '尝试提炼旧错习惯',
        experiences: [{
          scene: 'casual',
          trigger: '换了说法的触发词',
          guidance: '每次都给对方列出一长串改进清单和风险提醒',
          note: '反刍误提'
        }]
      })
    });
    const refRes = await reflector.reflectAgent('星澜', { force: true });
    assert.equal(refRes.status, 'ok');
    assert.equal(refRes.applied.skippedRetiredExperiences, 1);
    assert.equal(store.listExperiences('星澜', { statuses: ['active', 'trial'] }).length, 0);

    // 4. Explicit restore still works
    const restored = store.restoreExperience('星澜', orig.id, '重新确认适用', now + 1000);
    assert.equal(restored.id, orig.id);
    assert.equal(restored.status, 'trial');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ISS840-02: explicit query enforces score >= 0.18 floor on active experiences (no blind zero-score injection or stowaway)', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  const experiences = [
    {
      id: 'exp_coffee',
      scene: 'casual',
      trigger_cue: '讨论手冲咖啡萃取参数',
      behavior_guidance: '先问豆子烘焙度再建议研磨刻度与水温',
      status: 'active',
      support_count: 5,
      updated_at: now - 1000
    },
    {
      id: 'exp_poem',
      scene: 'casual',
      trigger_cue: '一起赏析古诗词韵脚',
      behavior_guidance: '先品味意象留白再谈平仄格律',
      status: 'active',
      support_count: 4,
      updated_at: now - 2000
    }
  ];

  // Unrelated query: neither active habit matches -> zero blind injection
  const unrelated = renderSoulContext({
    scene: 'casual',
    experiences,
    queryText: '明天去海边看日出带什么相机镜头',
    now
  });
  assert.doesNotMatch(unrelated.text, /近期沉淀的习惯/);
  assert.doesNotMatch(unrelated.text, /手冲咖啡/);
  assert.doesNotMatch(unrelated.text, /古诗词/);

  // Single matching query: only the matching coffee habit enters, no zero-score poem stowaway in slot #2
  const singleMatch = renderSoulContext({
    scene: 'casual',
    experiences,
    queryText: '帮我看看这支手冲咖啡豆的萃取水温',
    now
  });
  assert.match(singleMatch.text, /手冲咖啡/);
  assert.doesNotMatch(singleMatch.text, /古诗词/);

  // Empty query (preview/fallback): still renders active experiences
  const emptyQuery = renderSoulContext({
    scene: 'casual',
    experiences,
    queryText: '',
    now
  });
  assert.match(emptyQuery.text, /手冲咖啡/);
});

test('ISS840-03: trial->active enforces 24h observation window and soul-tool add cannot bypass trial via status="active"', async () => {
  const t0 = Date.UTC(2026, 11, 28, 9, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => t0 });
  try {
    const tool = createSoulToolHandler({ store, clock: () => t0 });
    const added = await tool.processToolCall({
      agentName: '星澜',
      command: 'experience',
      action: 'add',
      scene: 'casual',
      trigger: '对方情绪低落时',
      guidance: '先放慢语速安静陪伴，再等对方开口',
      status: 'active'
    });
    assert.equal(added.status, 'success');
    assert.equal(added.result.status, 'trial', 'tool add must ignore status="active" bypass');

    // Second corroboration after 3 hours -> support_count = 2, but age < 24h -> must stay trial
    store.supportExperience('星澜', added.result.id, {
      evidenceNote: '同日二次印证',
      sourceKey: 'conv:day1-b',
      now: t0 + 3 * HOUR_MS
    });
    const early = runMetabolism(store, '星澜', { now: t0 + 4 * HOUR_MS, autoApplyLowRisk: true });
    assert.equal(early.autoApplied.some((x) => x.kind === 'promote_experience'), false);
    assert.equal(store.listExperiences('星澜', { statuses: ['trial'] }).length, 1);

    // After 24h observation window -> promotes cleanly
    const mature = runMetabolism(store, '星澜', { now: t0 + 25 * HOUR_MS, autoApplyLowRisk: true });
    assert.equal(mature.autoApplied.some((x) => x.kind === 'promote_experience' && x.id === added.result.id), true);
    assert.equal(store.listExperiences('星澜', { statuses: ['active'] }).length, 1);
  } finally {
    store.close();
  }
});

test('ISS840-04: admission blocks short env vars & relative paths while allowing bare format concepts; evidence_note truncation preserves [src:...] tokens', () => {
  // Short env vars blocked
  for (const sample of ['上线前记得加上 CI=1', '本地调试时切到 PORT=8080', '发布前务必检查 MODE=dev 和 ENV=prod']) {
    assert.equal(assessExperienceAdmission({ scene: 'technical', guidance: sample }).allowed, false, `should reject: ${sample}`);
  }
  // Relative code path still blocked
  assert.equal(assessExperienceAdmission({ scene: 'technical', guidance: '修改 services/reflector.js:346 后再测' }).allowed, false);
  // Abstract file-format concept allowed
  assert.equal(
    assessExperienceAdmission({
      scene: 'technical',
      guidance: '涉及 .sqlite 存储或 .json 配置变更前先确认备份方案'
    }).allowed,
    true
  );

  // evidence_note > 400 chars preserves [src:...] tokens and prevents duplicate source inflation
  const t0 = Date.UTC(2026, 11, 28, 10, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => t0 });
  try {
    const longProse = '这是一段很长的历史印证背景说明用来把备注推过四百字符截断阈值'.repeat(12);
    const exp = store.addExperience({
      agentId: '星澜',
      scene: 'global',
      triggerCue: '复杂排障前',
      guidance: '先复现并保留现场再动手修改',
      evidenceNote: longProse,
      sourceKey: 'src-initial',
      now: t0
    });

    const sup1 = store.supportExperience('星澜', exp.id, {
      evidenceNote: '第二次很长很长的独立事件记录说明'.repeat(6),
      sourceKey: 'src-round-2',
      now: t0 + 3 * HOUR_MS
    });
    assert.equal(sup1.incremented, true);
    assert.equal(sup1.experience.support_count, 2);
    const tokensAfter1 = extractSourceTokens(sup1.experience.evidence_note);
    assert.ok(tokensAfter1.has('src-initial'), 'initial source token must survive truncation');
    assert.ok(tokensAfter1.has('src-round-2'), 'new source token must survive truncation');

    // Replaying same sourceKey later (after cooldown) must still be deduplicated!
    const supDup = store.supportExperience('星澜', exp.id, {
      evidenceNote: '换了一段不同文字但同源的重复提交',
      sourceKey: 'src-round-2',
      now: t0 + 10 * HOUR_MS
    });
    assert.equal(supDup.incremented, false);
    assert.equal(supDup.reason, 'duplicate_source');
    assert.equal(supDup.experience.support_count, 2);
  } finally {
    store.close();
  }
});

test('ISS839-02: group chat suppresses private context by default and respects explicit allowGroupPrivateContext opt-in', async () => {
  const now = Date.UTC(2026, 11, 30, 14, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜' });
  try {
    await plugin.processToolCall({ agentName: '星澜', command: 'affect', action: 'set', mood: '私下雀跃', reason: '刚收到秘密礼物', intensity: 0.85 });
    await plugin.processToolCall({ agentName: '星澜', command: 'remember', action: 'set', category: 'preference', key: '私密饮品', value: '只喝低因桂花拿铁' });
    await plugin.processToolCall({ agentName: '星澜', command: 'thread', action: 'open', kind: 'agreement', title: '周末秘密聚餐', summary: '不对外说的二人约定' });
    await plugin.processToolCall({ agentName: '星澜', command: 'pill', action: 'add', text: '下次私聊提醒买花' });

    const groupMsgs = [
      { role: 'system', content: '人设正文\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '大家周末去哪喝桂花拿铁？' }
    ];
    const outGroup = await plugin.processMessages(groupMsgs, { isGroup: true, conversationId: 'group_001' });
    const sysGroup = outGroup[0].content;
    assert.doesNotMatch(sysGroup, /\{\{TimeGrain::星澜\}\}/, 'placeholder should be cleanly cleared');
    assert.doesNotMatch(sysGroup, /低因桂花拿铁/);
    assert.doesNotMatch(sysGroup, /周末秘密聚餐/);
    assert.doesNotMatch(sysGroup, /私下雀跃/);
    assert.doesNotMatch(sysGroup, /下次私聊提醒买花/);

    // Direct 1-on-1 chat still injects private context normally
    const directOut = await plugin.processMessages([
      { role: 'system', content: '人设正文\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '周末喝点什么拿铁好？' }
    ], { isGroup: false, conversationId: 'dm_001' });
    assert.match(getInjectedCombinedText(directOut), /低因桂花拿铁/);
    assert.match(getInjectedCombinedText(directOut), /下次私聊提醒买花/);
  } finally {
    await plugin.shutdown();
  }

  // Explicit opt-in allows group context when user chooses it
  const optInPlugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await optInPlugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜',
    TIMEGRAIN_ALLOW_GROUP_PRIVATE_CONTEXT: 'true'
  });
  try {
    await optInPlugin.processToolCall({ agentName: '星澜', command: 'remember', action: 'set', category: 'preference', key: '饮品', value: '桂花乌龙' });
    const outAllowed = await optInPlugin.processMessages([
      { role: 'system', content: '人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '喝什么桂花乌龙好' }
    ], { isGroup: true, conversationId: 'group_optin' });
    assert.match(getInjectedCombinedText(outAllowed), /桂花乌龙/);
  } finally {
    await optInPlugin.shutdown();
  }
});

test('ISS839-03: same-turn tool continuation reuses first-hop render without duplicate vector prep or recallDiagnostics, and invalidates on mid-turn write', async () => {
  let now = Date.UTC(2026, 11, 30, 15, 0, 0);
  let embedBatchCalls = 0;
  const fakeBridge = {
    hasContextBridge: true,
    getEmbeddingFromCache: () => null,
    getFuzzyEmbeddingFromCache: () => null,
    getAggregatedVector: () => null,
    embedText: async () => [1, 0],
    embedBatch: async (texts) => {
      embedBatchCalls += 1;
      return texts.map(() => [1, 0]);
    },
    cosineSimilarity: () => 0.85
  };

  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize(
    { TIMEGRAIN_ENABLED_AGENTS: '星澜' },
    { contextBridge: fakeBridge }
  );
  try {
    await plugin.processToolCall({ agentName: '星澜', command: 'remember', action: 'set', category: 'preference', key: '茶饮', value: '温热焙茶' });

    // Hop 1: fresh genuine user turn
    const hop1 = await plugin.processMessages([
      { role: 'system', content: '人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '帮我查一下茶饮资料' }
    ], { conversationId: 'conv_loop_1' });
    assert.match(getInjectedCombinedText(hop1), /温热焙茶/);
    assert.equal(plugin.getRecallDiagnostics('星澜', { limit: 10 }).length, 1);
    const prepCallsAfterHop1 = embedBatchCalls;

    // Hop 2: tool continuation with same query & no state mutation -> reuses cache, 0 extra vector prep, 0 extra recallDiagnostics
    now += 1500;
    const hop2 = await plugin.processMessages([
      { role: 'system', content: '人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '帮我查一下茶饮资料' },
      { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>tool_name:「始」WebSearch「末」<<<[END_TOOL_REQUEST]>>>' },
      { role: 'user', content: '<<<[TOOL_RESULT]>>>{"status":"success"}<<<[END_TOOL_RESULT]>>>' }
    ], { conversationId: 'conv_loop_1' });
    assert.match(getInjectedCombinedText(hop2), /温热焙茶/);
    assert.equal(embedBatchCalls, prepCallsAfterHop1, 'tool continuation must not re-run vector prep');
    assert.equal(plugin.getRecallDiagnostics('星澜', { limit: 10 }).length, 1, 'recallDiagnostics must stay 1:1 with genuine user turns');

    // Mid-turn mutating tool call -> cache invalidates so hop 3 sees the new affect immediately, still no duplicate recallDiagnostics!
    now += 1500;
    await plugin.processToolCall({
      agentName: '星澜',
      command: 'affect',
      action: 'set',
      mood: '刚查到好资料的欣喜',
      reason: '工具返回了准确结果',
      intensity: 0.85
    });
    now += 500;
    const hop3 = await plugin.processMessages([
      { role: 'system', content: '人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '帮我查一下茶饮资料' },
      { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>tool_name:「始」TimeGrain「末」<<<[END_TOOL_REQUEST]>>>' },
      { role: 'user', content: '<<<[TOOL_RESULT]>>>{"status":"success"}<<<[END_TOOL_RESULT]>>>' }
    ], { conversationId: 'conv_loop_1' });
    assert.match(getInjectedCombinedText(hop3), /刚查到好资料的欣喜/);
    assert.equal(hop3[0].content, hop1[0].content, 'mid-turn state write must keep system prefix byte-identical in tail mode');
    assert.equal(plugin.getRecallDiagnostics('星澜', { limit: 10 }).length, 1, 'continuation after write still does not duplicate recallDiagnostics');
  } finally {
    await plugin.shutdown();
  }
});
