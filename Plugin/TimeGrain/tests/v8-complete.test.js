'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { openSoulDb, APP_ID, SCHEMA_VERSION } = require('../store/db');
const { getMultimodalMoodSnapshot, HOUR_MS } = require('../core/affect');
const { createMemoryBridge } = require('../services/memory-bridge');
const { createEventHooks } = require('../services/event-hooks');
const { runMetabolism, applyMetabolismProposal } = require('../services/metabolism');
const { createAgentSoulPlugin } = require('../index');

test('schema v1 database migrates cleanly to v2 without losing existing data', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'as8-mig-'));
  const dbPath = path.join(tmpDir, 'soul.sqlite');
  try {
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE user_facts (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, category TEXT NOT NULL,
        key TEXT NOT NULL, value TEXT NOT NULL, scope TEXT NOT NULL,
        source TEXT NOT NULL, protected INTEGER NOT NULL, status TEXT NOT NULL,
        supersedes_id TEXT, valid_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO user_facts VALUES ('f_old', '慈珩', 'fact', 'k1', 'v1', 'global', 'test', 0, 'active', NULL, NULL, 1, 1);
    `);
    raw.pragma(`application_id = ${APP_ID}`);
    raw.pragma('user_version = 1');
    raw.close();

    const store = openSoulDb(dbPath);
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
    const facts = store.listFacts('慈珩');
    assert.equal(facts.length, 1);
    assert.equal(facts[0].value, 'v1');
    assert.ok(store.addMilestone({ agentId: '慈珩', title: '测试纪念日', eventDate: '2026-12-20' }));
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reunion mood recovery, milestones, family pulse, event hooks, and injection logs work end-to-end', async () => {
  let now = Date.UTC(2026, 11, 20, 10, 0, 0);
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now, rng: () => 0.1 });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1200' });

  try {
    const store = plugin.getStore();
    // Set last interaction 5h ago and an unthreaded waiting concern
    store.recordUserTurn('慈珩', now - 5 * HOUR_MS);
    const waitAff = store.addAffect({
      agentId: '慈珩', mood: '牵挂', intensity: 0.8, reason: '很久没见冬竹子来聊', now: now - 4 * HOUR_MS
    });

    // Add milestone today & family pulse from another agent
    store.addMilestone({ agentId: '慈珩', title: '歌单诞生纪念日', eventDate: '2026-12-20', note: '第一次一起整理三十八首歌单', annual: true, now });
    plugin.getEventHooks().onDiaryWritten({ agentId: '瑶序', title: 'VMP 原生插件总结' });
    plugin.getEventHooks().onForumActivity({ agentId: '慈珩', topic: '防御护栏退出条件' });

    const msgs = [
      { role: 'system', content: '基础人设\n{{AgentSoul}}' },
      { role: 'user', content: '今天好累呀，来找你聊聊' }
    ];
    Object.defineProperty(msgs, '__oneRingMeta', { value: { agentName: '慈珩', conversationId: 't_v8' }, enumerable: false });

    const out = await plugin.processMessages(msgs);
    const injected = getInjectedCombinedText(out);
    assert.match(out[0].content, /【记录速查】/, 'static tool hint stays cached in system prefix');
    assert.match(injected, /歌单诞生纪念日/);
    assert.match(injected, /瑶序：刚记了一篇新日记《VMP 原生插件总结》/);
    assert.match(injected, /【记录速查】/);

    // Verify reunion softened the waiting concern
    const afterAff = store.db.prepare('SELECT initial_strength FROM affects WHERE id = ?').get(waitAff.id);
    assert.ok(afterAff.initial_strength < 0.8, 'waiting concern should softly ease after reunion');

    // Verify injection log recorded
    const logs = store.listInjectionLogs('慈珩', 10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].conversation_id, 't_v8');
    assert.ok(logs[0].char_count > 50);

    // Multimodal mood snapshot
    const snap = getMultimodalMoodSnapshot(store.listAffects('慈珩'), now);
    assert.ok(snap.dominantMood);
    assert.ok(['warm', 'soft_concerned', 'calm', 'neutral'].includes(snap.warmthHint));
  } finally {
    await plugin.shutdown();
  }
});

test('metabolism auto-promotes supported trials, queues duplicate facts and stale interests for approval', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    const exp = store.addExperience({ agentId: '慈珩', scene: 'casual', guidance: '累了先听不列清单', now: now - 25 * HOUR_MS });
    store.db.prepare('UPDATE experiences SET support_count = 2 WHERE id = ?').run(exp.id);

    const staleInt = store.addInterest({ agentId: '慈珩', topic: '旧手工笔记', now: now - 40 * 24 * HOUR_MS }).interest;
    store.db.prepare('UPDATE interests SET last_explored_at = ? WHERE id = ?').run(now - 40 * 24 * HOUR_MS, staleInt.id);

    const f1 = store.setFact({ agentId: '慈珩', category: 'preference', key: '喝茶', value: '爱喝绿茶', now }).fact;
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮品偏好', value: '爱喝绿茶', now });

    const report = runMetabolism(store, '慈珩', { now, autoApplyLowRisk: true });
    assert.ok(report.autoApplied.some((a) => a.kind === 'promote_experience' && a.id === exp.id));
    assert.ok(report.pendingProposals.some((p) => p.kind === 'pause_interest'));
    assert.ok(report.pendingProposals.some((p) => p.kind === 'merge_fact'));

    // Approve merge_fact -> revokes duplicate, keeps original
    const mergeProp = report.pendingProposals.find((p) => p.kind === 'merge_fact');
    const approved = applyMetabolismProposal(store, '慈珩', mergeProp.id, 'approve', now);
    assert.equal(approved.status, 'approved');
    const activeFacts = store.listFacts('慈珩', { now });
    assert.equal(activeFacts.length, 1);
    assert.ok(activeFacts.some((f) => f.id === f1.id || f.value === '爱喝绿茶'));
  } finally {
    store.close();
  }
});

test('memory bridge supports semantic conflict detection when ContextBridge embedding is available', async () => {
  const fakeBridge = {
    retrieveDiary: async () => ({ results: [] }),
    getEmbedding: async (txt) => (String(txt).includes('咖啡') || String(txt).includes('拿铁') ? [1, 0] : [0, 1]),
    cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1]
  };
  const bridge = createMemoryBridge(fakeBridge);
  assert.equal(bridge.hasSemanticBridge, true);
  const conflicts = await bridge.detectSemanticDiaryConflicts(
    '去年日记提到冬竹子早上喜欢来一杯热拿铁提神。',
    [{ key: '早晨饮品', value: '喝冰咖啡', status: 'superseded' }],
    []
  );
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /已更新/);
});

test('admin route /agent-soul-v8 overview & agent endpoints respond properly', async () => {
  const createRouter = require('../routes/admin');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'as8-route-'));
  const dbPath = path.join(tmpDir, 'agentsoul.sqlite');
  try {
    const router = createRouter({ dbPath, pluginManager: null });
    assert.equal(typeof router, 'function');
    const stackPaths = router.stack.filter((l) => l.route).map((l) => l.route.path);
    assert.ok(stackPaths.includes('/agent-soul-v8/overview'));
    assert.ok(stackPaths.includes('/agent-soul-v8/agent/:name'));
  assert.ok(stackPaths.includes('/agent-soul-v8/context/:name'));
  assert.ok(stackPaths.includes('/agent-soul-v8/offboard'));
  assert.equal(stackPaths.includes('/agent-soul-v8/legacy/preview'), false);
  assert.ok(stackPaths.includes('/agent-soul-v8/agent/:name/metabolism/run'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('explicit named slots work without OneRing and bare {{AgentSoul}} preserves fallback chain', async () => {
  const { resolveRequestIdentity } = require('../core/identity');
  const { createAgentSoulPlugin } = require('../index');

  // 1. Named slots {{AgentSoul::慈珩}} and [[AgentSoul::慈珩]] need zero OneRing markers or meta
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:' });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
    AGENTSOUL_PROACTIVE_ENABLED: 'false'
  });

  try {
    const outCurly = await plugin.processMessages([
      { role: 'system', content: '头 {{AgentSoul::慈珩}} 尾' },
      { role: 'user', content: '晚上好呀' }
    ], {});
    assert.doesNotMatch(outCurly[0].content, /\{\{AgentSoul/);
    assert.match(outCurly[0].content, /【记录速查】/);
    assert.doesNotMatch(outCurly[0].content, /【相处底线】/);

    const outBracket = await plugin.processMessages([
      { role: 'system', content: '头 [[AgentSoul::慈珩]] 尾' },
      { role: 'user', content: '再聊聊' }
    ], {});
    assert.doesNotMatch(outBracket[0].content, /\[\[AgentSoul/);
    assert.match(outBracket[0].content, /【记录速查】/);
    assert.doesNotMatch(outBracket[0].content, /【相处底线】/);

    // 2. Bare {{AgentSoul}} fallback chain
    const fromSettlement = resolveRequestIdentity(
      [{ role: 'system', content: '{{AgentSoul}}' }, { role: 'user', content: 'hi' }],
      { oneRingSettlement: { claimed: true, meta: { agentName: '慈珩', topicId: 't_s1' } } }
    );
    assert.equal(fromSettlement.agentName, '慈珩');
    assert.equal(fromSettlement.identitySource, 'oneRingSettlement');
    assert.equal(fromSettlement.conversationId, 't_s1');

    const fromNotice = resolveRequestIdentity(
      [
        {
          role: 'system',
          content: '[OneRing系统已启动，当前Agent慈珩，当前客户端Vchat，所有上下文OneRing信息来源标记由系统生成无需你自动输出。]\n{{AgentSoul}}'
        },
        { role: 'user', content: 'hi' }
      ],
      {}
    );
    assert.equal(fromNotice.agentName, '慈珩');
    assert.equal(fromNotice.identitySource, 'oneRingNotice');

    const fromTimeline = resolveRequestIdentity(
      [{ role: 'system', content: '[[VCPTimeLine::慈珩]]\n{{AgentSoul}}' }, { role: 'user', content: 'hi' }],
      {}
    );
    assert.equal(fromTimeline.agentName, '慈珩');
    assert.equal(fromTimeline.identitySource, 'timeline');

    // Replaced OneRing notice also injects end-to-end through processMessages
    const noticeInjected = await plugin.processMessages([
      {
        role: 'system',
        content: '[OneRing系统已启动，当前Agent慈珩，当前客户端Vchat，所有上下文OneRing信息来源标记由系统生成无需你自动输出。]\n{{AgentSoul}}'
      },
      { role: 'user', content: 'hi' }
    ], {});
    assert.doesNotMatch(noticeInjected[0].content, /\{\{AgentSoul\}\}/);
    assert.match(noticeInjected[0].content, /【记录速查】/);
    assert.doesNotMatch(noticeInjected[0].content, /【相处底线】/);
  } finally {
    await plugin.shutdown();
  }
});

test('OneRingMemo.injectMemo preserves non-enumerable __oneRingMeta and Symbols', (t) => {
  const oneRingMemoPath = path.resolve(__dirname, '..', '..', 'OneRing', 'OneRingMemo.js');
  if (!fs.existsSync(oneRingMemoPath)) {
    t.skip('OneRingMemo sibling plugin not present in standalone repo checkout');
    return;
  }
  const source = fs.readFileSync(oneRingMemoPath, 'utf8');
  if (!source.includes('copyArrayMetadata')) {
    t.skip('Upstream OneRingMemo.js does not yet include copyArrayMetadata helper');
    return;
  }
  const { injectMemo, configure } = require(oneRingMemoPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onering-memo-meta-'));
  try {
    configure({ projectBasePath: tmpDir, config: { enabled: false } });
    const traceSym = Symbol('trace');
    const messages = [
      { role: 'system', content: '前 [[OneRingMemo::慈珩]] 后' },
      { role: 'user', content: '你好' }
    ];
    Object.defineProperty(messages, '__oneRingMeta', {
      value: { agentName: '慈珩', frontendSource: 'Vchat', turnId: 't_check' },
      enumerable: false,
      configurable: true
    });
    messages[traceSym] = 'keep';

    const out = injectMemo(messages);
    assert.notEqual(out, messages);
    assert.doesNotMatch(out[0].content, /\[\[OneRingMemo::慈珩\]\]/);
    const desc = Object.getOwnPropertyDescriptor(out, '__oneRingMeta');
    assert.ok(desc, '__oneRingMeta descriptor must be preserved');
    assert.equal(desc.enumerable, false);
    assert.deepEqual(out.__oneRingMeta, { agentName: '慈珩', frontendSource: 'Vchat', turnId: 't_check' });
    assert.equal(out[traceSym], 'keep');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('recalled diary markers, inline quotes, and code spans never hijack standalone slot', async () => {
  const { resolveRequestIdentity } = require('../core/identity');
  const { findSlots } = require('../core/inject');

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:' });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
    AGENTSOUL_PROACTIVE_ENABLED: 'false'
  });

  try {
    const systemPrompt = [
      '<---VCP记忆思维区Start--->',
      '日记提到 {{AgentSoul::成员名}} 和 [[AgentSoul::成员名]]',
      '{{AgentSoul::成员名}}',
      '<---VCP记忆思维区End--->',
      'OneRing 聊天引用：要{{AgentSoul::成员名}}才能生效，以及 `{{AgentSoul::成员名}}`',
      '```txt',
      '{{AgentSoul::成员名}}',
      '```',
      '————agent的灵魂————',
      '{{AgentSoul::慈珩}}'
    ].join('\n');
    const msgs = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: '晚上聊聊呀' }
    ];

    const slots = findSlots(msgs);
    assert.equal(slots.length, 1);
    assert.equal(slots[0].agentName, '慈珩');
    assert.equal(slots[0].standalone, true);

    const id = resolveRequestIdentity(msgs, {});
    assert.equal(id.agentName, '慈珩');
    assert.equal(id.identitySource, 'slot');

    const out = await plugin.processMessages(msgs, {});
    assert.match(out[0].content, /日记提到 \{\{AgentSoul::成员名\}\} 和 \[\[AgentSoul::成员名\]\]/);
    assert.match(out[0].content, /要\{\{AgentSoul::成员名\}\}才能生效/);
    assert.match(out[0].content, /`\{\{AgentSoul::成员名\}\}`/);
    assert.match(out[0].content, /【记录速查】/);
    assert.doesNotMatch(out[0].content, /【相处底线】/);
    assert.doesNotMatch(out[0].content, /\n\{\{AgentSoul::慈珩\}\}$/);
  } finally {
    await plugin.shutdown();
  }
});

test('slot literals inside facts and affects are sanitized without triggering invalid_context', async () => {
  const { injectContext } = require('../core/inject');
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:' });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
    AGENTSOUL_PROACTIVE_ENABLED: 'false',
    AGENTSOUL_CONTEXT_BUDGET: '1200'
  });

  try {
    const store = plugin.getStore();
    store.setFact({
      agentId: '慈珩',
      category: 'fact',
      key: 'agentsoul_members',
      value: '扫描 {{AgentSoul}}、{{AgentSoul::成员名}} 和 [[AgentSoul::慈珩]]',
      scope: 'technical'
    });
    store.addAffect({
      agentId: '慈珩',
      mood: '放心',
      reason: '修好了 {{AgentSoul::慈珩}} 的注入'
    });

    const out = await plugin.processMessages([
      { role: 'system', content: '基础人设\n{{AgentSoul::慈珩}}' },
      { role: 'user', content: '帮我查一下 SQLite 数据库报错' }
    ], {});

    const combined = getInjectedCombinedText(out);
    assert.match(out[0].content, /【记录速查】/);
    assert.doesNotMatch(combined, /【相处底线】|情绪收在心底/);
    assert.match(combined, /｛｛AgentSoul｝｝/);
    assert.match(combined, /｛｛AgentSoul::成员名｝｝/);
    assert.match(combined, /［［AgentSoul::慈珩］］/);
    assert.doesNotMatch(combined, /\{\{AgentSoul/);

    // Direct injectContext recursion guard must remain active
    const blocked = injectContext(
      [{ role: 'system', content: '{{AgentSoul::慈珩}}' }],
      'raw {{AgentSoul}}'
    );
    assert.equal(blocked.injected, false);
    assert.equal(blocked.reason, 'invalid_context');
  } finally {
    await plugin.shutdown();
  }
});

test('detectScene applies word boundaries to ASCII keywords and inspect records recentSkips', async () => {
  const { detectScene } = require('../core/context');
  assert.equal(detectScene('看看 prompt 和 project 和 digital'), 'casual');
  assert.equal(detectScene('修个 bug 提 PR 看 git'), 'technical');

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:' });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
    AGENTSOUL_PROACTIVE_ENABLED: 'false'
  });

  try {
    const msgs = [
      { role: 'system', content: '人设\n{{AgentSoul::未启用成员}}' },
      { role: 'user', content: '你好' }
    ];
    const out = await plugin.processMessages(msgs, {});
    assert.equal(out, msgs);
    const info = plugin.inspect();
    assert.ok(Array.isArray(info.recentSkips));
    assert.equal(info.recentSkips.length, 1);
    assert.equal(info.recentSkips[0].reason, 'agent_not_enabled');
    assert.equal(info.recentSkips[0].agentId, '未启用成员');
  } finally {
    await plugin.shutdown();
  }
});

test('QL-01/02/05: experience corroboration respects cooldown and promotion never inflates support_count', () => {
  const t0 = Date.UTC(2026, 11, 22, 9, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => t0 });
  try {
    const e1 = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '讨论小说对白',
      guidance: '关注人物停顿与潜台词',
      evidenceNote: '首次对话',
      now: t0
    });
    assert.equal(e1.status, 'trial');
    assert.equal(e1.support_count, 1);

    // Same-hour duplicate (e.g. diary right after chat) must not double-count
    const eSameHour = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '讨论小说对白',
      guidance: '关注人物停顿与潜台词',
      evidenceNote: '同场日记',
      now: t0 + 30 * 60 * 1000
    });
    assert.equal(eSameHour.id, e1.id);
    assert.equal(eSameHour.support_count, 1);

    // Independent corroboration after 3 hours -> trial / 2
    const e2 = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '讨论小说对白',
      guidance: '关注人物停顿与潜台词',
      evidenceNote: '第二次独立经历',
      now: t0 + 3 * HOUR_MS
    });
    assert.equal(e2.id, e1.id);
    assert.equal(e2.status, 'trial');
    assert.equal(e2.support_count, 2);

    // Metabolism auto-promotes to active after >= 24h observation window without inflating support_count
    const earlyReport = runMetabolism(store, '慈珩', { now: t0 + 3 * HOUR_MS, autoApplyLowRisk: true });
    assert.equal(earlyReport.autoApplied.some((a) => a.kind === 'promote_experience' && a.id === e1.id), false);

    const report = runMetabolism(store, '慈珩', { now: t0 + 25 * HOUR_MS, autoApplyLowRisk: true });
    assert.ok(report.autoApplied.some((a) => a.kind === 'promote_experience' && a.id === e1.id));
    const afterAuto = store.listExperiences('慈珩', { statuses: ['active'] })[0];
    assert.equal(afterAuto.status, 'active');
    assert.equal(afterAuto.support_count, 2);

    // Repeated manual promote stays idempotent at support_count === 2
    const p1 = store.promoteExperience('慈珩', e1.id, '人工复核', t0 + 26 * HOUR_MS);
    const p2 = store.promoteExperience('慈珩', e1.id, '再次点击', t0 + 27 * HOUR_MS);
    assert.equal(p1.support_count, 2);
    assert.equal(p2.support_count, 2);

    // Retired experience cannot be revived by ordinary promote
    store.retireExperience('慈珩', e1.id, '不再适用', t0 + 28 * HOUR_MS);
    assert.equal(store.promoteExperience('慈珩', e1.id, '误点', t0 + 29 * HOUR_MS), null);
  } finally {
    store.close();
  }
});

test('QL-03/09/10 + ContextBridge v1.4: topic-relevant trial experience beats unrelated veteran without blocking', async () => {
  const { renderSoulContext } = require('../core/context');
  const vecMap = new Map([
    ['聊一段小说对白怎么改', [1, 0]],
    ['文学对白 关注人物停顿与潜台词', [0.98, 0.05]],
    ['疲惫时 减少追问先陪着', [0, 1]],
    ['饮食 讨论天气搭配', [0.1, 0.9]]
  ]);
  let warmCalled = false;
  const fakeBridgeV14 = {
    recallMemory: async () => ({ direct: [], associated: [] }),
    embedText: async (t) => vecMap.get(t) || [0, 0],
    embedBatch: async (arr) => {
      warmCalled = true;
      return arr.map((t) => vecMap.get(t) || [0, 0]);
    },
    getEmbeddingFromCache: (t) => vecMap.get(t) || null,
    cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1]
  };
  const bridge = createMemoryBridge(fakeBridgeV14);
  assert.equal(bridge.hasContextBridge, true);
  assert.equal(bridge.hasSemanticBridge, true);

  const now = Date.UTC(2026, 11, 22, 10, 0, 0);
  const experiences = [
    { id: 'e_old1', scene: 'casual', trigger_cue: '疲惫时', behavior_guidance: '减少追问先陪着', status: 'active', support_count: 12, updated_at: now },
    { id: 'e_old2', scene: 'casual', trigger_cue: '饮食', behavior_guidance: '讨论天气搭配', status: 'active', support_count: 8, updated_at: now },
    { id: 'e_new', scene: 'technical', trigger_cue: '文学对白', behavior_guidance: '关注人物停顿与潜台词', status: 'trial', support_count: 1, updated_at: now }
  ];

  // First call warms uncached item vectors asynchronously; lexical match still picks e_new immediately
  const first = renderSoulContext({
    scene: 'casual',
    experiences,
    queryText: '聊一段小说对白怎么改',
    scoreItems: bridge.scoreItemsForTurn,
    now,
    budget: 1100
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(warmCalled, true);

  const second = renderSoulContext({
    scene: 'casual',
    experiences,
    queryText: '聊一段小说对白怎么改',
    scoreItems: bridge.scoreItemsForTurn,
    now,
    budget: 1100
  });
  assert.match(first.text, /关注人物停顿与潜台词（还在试）/);
  assert.match(second.text, /关注人物停顿与潜台词（还在试）/);
});

test('QL-04/07/08/11/12: ascending diary batches, head+tail clamp, real nudge accounting, retire, and safe proposal checks', async () => {
  const { createReflector } = require('../services/reflector');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-ql-fixes-'));
  const dailyDir = path.join(tmpDir, 'dn', '慈珩');
  fs.mkdirSync(dailyDir, { recursive: true });
  const baseNow = Date.parse('2026-12-22T10:00:00+08:00');
  const longEnding = '最终结论：确认采用方案B。';

  // Write 8 diaries (exceeds default maxFiles=6)
  for (let i = 1; i <= 8; i++) {
    const p = path.join(dailyDir, `2026-12-22-0${i}_00_00.txt`);
    const body = i === 1
      ? `开头假设：方案A。${'中间过程记录。'.repeat(160)}${longEnding}`
      : `第 ${i} 篇测试日记内容。`;
    fs.writeFileSync(p, body);
    const t = new Date(baseNow - (20 - i) * 60000);
    fs.utimesSync(p, t, t);
  }

  const seenPrompts = [];
  const store = openSoulDb(':memory:', { clock: () => baseNow });
  try {
    const oldExp = store.addExperience({ agentId: '慈珩', scene: 'global', guidance: '旧做法先列长清单', now: baseNow - 3600000 });
    const reflector = createReflector({
      store,
      clock: () => baseNow,
      projectRoot: tmpDir,
      oneRingDir: path.join(tmpDir, 'or'),
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30 },
      llmCaller: async ({ userPrompt }) => {
        seenPrompts.push(userPrompt);
        return JSON.stringify({
          summary: `批次 ${seenPrompts.length}`,
          retireExperienceIds: seenPrompts.length === 1 ? [oldExp.id] : []
        });
      }
    });

    const r1 = await reflector.reflectAgent('慈珩', { force: true });
    assert.equal(r1.inputDiaries, 6);
    assert.match(seenPrompts[0], /2026-12-22-01_00_00\.txt/);
    assert.match(seenPrompts[0], /开头假设：方案A/);
    assert.match(seenPrompts[0], /最终结论：确认采用方案B/);
    assert.equal(r1.applied.retiredExperiences.length, 1);
    assert.equal(store.listExperiences('慈珩', { statuses: ['retired'] }).length, 1);

    const r2 = await reflector.reflectAgent('慈珩', { force: true });
    assert.equal(r2.inputDiaries, 2);
    assert.match(seenPrompts[1], /2026-12-22-07_00_00\.txt/);
    assert.match(seenPrompts[1], /2026-12-22-08_00_00\.txt/);

    // Invalid decision & missing proposal target checks (QL-12)
    const badProp = store.addMetabolismProposal({
      agentId: '慈珩',
      kind: 'defer_thread',
      targetIds: ['thr_missing'],
      summary: '目标已不存在',
      proposed: { threadId: 'thr_missing' },
      now: baseNow
    });
    assert.equal(applyMetabolismProposal(store, '慈珩', badProp.id, 'maybe', baseNow).status, 'invalid_decision');
    assert.equal(applyMetabolismProposal(store, '慈珩', badProp.id, 'approve', baseNow).status, 'target_not_found');
    assert.equal(store.listMetabolismProposals('慈珩', { statuses: ['pending'] }).length, 1);

    // Real nudge accounting when budget clips 【轻声提醒】 (QL-07)
    const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => baseNow });
    await plugin.initialize({
      AGENTSOUL_ENABLED_AGENTS: '慈珩',
      AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
      AGENTSOUL_PROACTIVE_ENABLED: 'false',
      AGENTSOUL_REFLECT_ENABLED: 'false',
      AGENTSOUL_REFLECT_NUDGE_TURNS: '1',
      AGENTSOUL_DRIFT_CHECK_TURNS: '0',
      AGENTSOUL_CONTEXT_BUDGET: '100'
    });
    try {
      plugin.getStore().addAffect({ agentId: '慈珩', mood: '开心', reason: '占满小预算'.repeat(12), now: baseNow });
      const res = await plugin.processMessages([
        { role: 'system', content: '{{AgentSoul::慈珩}}' },
        { role: 'user', content: '聊天' }
      ], {});
      assert.doesNotMatch(res[0].content, /【轻声提醒】/);
      assert.equal(plugin.getStore().getMeta('慈珩').last_nudge_turn, 0);
    } finally {
      await plugin.shutdown();
    }
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('threads and interests use ContextBridge semantic boost while preserving baseline fallback and keeping affects/milestones unfiltered', async () => {
  const { renderSoulContext } = require('../core/context');
  const vecMap = new Map([
    ['今天真冷啊', [0, 0, 1]],
    ['今晚聊聊奇幻桌游剧本', [1, 0, 0]],
    ['顺便聊聊古风配乐', [0, 1, 0]],
    ['早睡打卡 提醒别熬夜', [0.05, 0.05, 0.1]],
    ['整理书单 梳理科幻推荐', [0.05, 0.02, 0.1]],
    ['修灯开关 阳台小灯频闪', [0.02, 0.02, 0.1]],
    ['给植物浇水 绿萝换盆', [0.02, 0.05, 0.1]],
    ['奇幻桌游设定 完善角色背景卡与世界观', [0.96, 0.05, 0]],
    ['摄影构图 练习夜景长曝光 拍街灯倒影', [0.05, 0.05, 0.1]],
    ['木工打磨 小方凳收边 上木蜡油', [0.02, 0.05, 0.1]],
    ['古琴编曲 调试泛音和声 试录三十九音', [0.05, 0.95, 0]]
  ]);
  let warmCalls = 0;
  const fakeBridge = {
    recallMemory: async () => ({ direct: [], associated: [] }),
    embedText: async (t) => vecMap.get(t) || [0, 0, 0],
    embedBatch: async (arr) => {
      warmCalls += 1;
      return arr.map((t) => vecMap.get(t) || [0, 0, 0]);
    },
    getEmbeddingFromCache: (t) => vecMap.get(t) || null,
    cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  };
  const bridge = createMemoryBridge(fakeBridge);
  const now = Date.UTC(2026, 11, 22, 16, 0, 0);
  const threads = [
    { id: 'thr_1', kind: 'open', title: '早睡打卡', summary: '提醒别熬夜' },
    { id: 'thr_2', kind: 'open', title: '整理书单', summary: '梳理科幻推荐' },
    { id: 'thr_3', kind: 'open', title: '修灯开关', summary: '阳台小灯频闪' },
    { id: 'thr_4', kind: 'open', title: '给植物浇水', summary: '绿萝换盆' },
    { id: 'thr_5', kind: 'shared_event', title: '奇幻桌游设定', summary: '完善角色背景卡与世界观' }
  ];
  const interests = [
    { topic: '摄影构图', progress_note: '练习夜景长曝光', next_step: '拍街灯倒影' },
    { topic: '木工打磨', progress_note: '小方凳收边', next_step: '上木蜡油' },
    { topic: '古琴编曲', progress_note: '调试泛音和声', next_step: '试录三十九音' }
  ];
  const affects = [{
    id: 'aff_1',
    kind: 'hope',
    mood_label: '期待',
    reason: '想听新点子',
    valence: 1,
    arousal: 0.55,
    initial_strength: 0.8,
    started_at: now,
    half_life_ms: 6 * HOUR_MS,
    status: 'active'
  }];
  const milestones = [{ title: '三十八首歌单纪念日', event_date: '2026-05-14', daysUntil: 0, note: '记得聊聊第三十九首歌' }];

  // Warm vectors on first pass
  renderSoulContext({
    scene: 'casual',
    threads,
    interests,
    affects,
    milestones,
    queryText: '今天真冷啊',
    scoreItems: bridge.scoreItemsForTurn,
    now,
    budget: 1100
  });
  await new Promise((r) => setImmediate(r));
  assert.ok(warmCalls > 0);

  // 1. Unrelated casual query: strict baseline order for threads & interests; affects & milestones preserved
  const cold = renderSoulContext({
    scene: 'casual',
    threads,
    interests,
    affects,
    milestones,
    queryText: '今天真冷啊',
    scoreItems: bridge.scoreItemsForTurn,
    now,
    budget: 1100
  });
  assert.deepEqual(cold.mentionedThreadIds, ['thr_1', 'thr_2', 'thr_3']);
  assert.match(cold.text, /摄影构图/);
  assert.doesNotMatch(cold.text, /古琴编曲/);
  assert.match(cold.text, /期待/);
  assert.match(cold.text, /三十八首歌单纪念日/);

  // 2. Semantic thread query: thr_5 boosted into top 3 while keeping thr_1 & thr_2 baseline
  const threadHit = renderSoulContext({
    scene: 'casual',
    threads,
    interests,
    affects,
    milestones,
    queryText: '今晚聊聊奇幻桌游剧本',
    scoreItems: bridge.scoreItemsForTurn,
    now,
    budget: 1100
  });
  assert.deepEqual(threadHit.mentionedThreadIds, ['thr_5', 'thr_1', 'thr_2']);
  assert.match(threadHit.text, /奇幻桌游设定/);
  assert.match(threadHit.text, /期待/);
  assert.match(threadHit.text, /三十八首歌单纪念日/);

  // 3. Semantic interest query: 3rd interest boosted over baseline 1st; affects & milestones still present
  const interestHit = renderSoulContext({
    scene: 'casual',
    threads,
    interests,
    affects,
    milestones,
    queryText: '顺便聊聊古风配乐',
    scoreItems: bridge.scoreItemsForTurn,
    now,
    budget: 1100
  });
  assert.match(interestHit.text, /古琴编曲/);
  assert.doesNotMatch(interestHit.text, /摄影构图/);
  assert.match(interestHit.text, /期待/);
  assert.match(interestHit.text, /三十八首歌单纪念日/);
});

test('registerRoutes mounts read-only /v1/agentsoul/status with Bearer auth and zero ghost meta rows', async () => {
  const { createAgentSoulPlugin } = require('../index');
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', apiKey: 'test-vcp-secret-key' });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
    AGENTSOUL_PROACTIVE_ENABLED: 'false'
  });

  try {
    const store = plugin.getStore();
    store.addAffect({ agentId: '慈珩', kind: 'warmth', moodLabel: '温暖', reason: '刚收到夸奖', initialStrength: 0.72, valence: 1, arousal: 0.35 });
    store.openThread({ agentId: '慈珩', kind: 'agreement', title: '绘璃梳理画图资源', summary: '等清单定白名单' });
    store.addPill('慈珩', '记得提醒早睡', 'user');

    const routes = new Map();
    const fakeApp = {
      get(routePath, handler) {
        routes.set(routePath, handler);
      }
    };
    const adminMounts = [];
    const fakeAdminRouter = {
      use(mountPath, subRouter) {
        adminMounts.push({ mountPath, subRouter });
      }
    };
    assert.equal(plugin.registerRoutes.length, 4);
    plugin.registerRoutes(fakeApp, fakeAdminRouter, {}, path.resolve(__dirname, '..'));
    // Second invocation on same adminApiRouter must not duplicate-mount
    plugin.registerRoutes(fakeApp, fakeAdminRouter, {}, path.resolve(__dirname, '..'));
    assert.equal(adminMounts.length, 1);
    assert.equal(adminMounts[0].mountPath, '/');
    const mountedPaths = adminMounts[0].subRouter.stack.filter((l) => l.route).map((l) => l.route.path);
    assert.ok(mountedPaths.includes('/agent-soul-v8/overview'));
    assert.ok(mountedPaths.includes('/agent-soul-v8/agent/:name'));
    const handler = routes.get('/v1/agentsoul/status');
    assert.equal(typeof handler, 'function');

    const callRoute = (headers = {}, query = {}) => {
      let statusCode = 0;
      let body = null;
      handler({ headers, query }, {
        status(code) { statusCode = code; return this; },
        json(payload) { body = payload; return this; }
      });
      return { statusCode, body };
    };

    const unauth = callRoute({ authorization: 'Bearer wrong-key' });
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.body.status, 'error');

    const missingAuth = callRoute({});
    assert.equal(missingAuth.statusCode, 401);

    const ok = callRoute({ authorization: 'Bearer test-vcp-secret-key' }, { agent: '未入驻成员' });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.status, 'success');
    assert.equal(ok.body.agents.length, 1);
    assert.equal(ok.body.agents[0].name, '慈珩');
    assert.equal(ok.body.agents[0].openThreadsCount, 1);
    assert.equal(ok.body.agents[0].pendingPillsCount, 1);
    assert.equal(ok.body.focus.agentId, '慈珩');
    assert.equal(ok.body.focus.affects.active.length, 1);
    assert.ok(Array.isArray(ok.body.focus.affects.astrolabe));
    assert.equal(ok.body.focus.affects.astrolabe.length, 1);
    assert.equal(ok.body.focus.threads[0].title, '绘璃梳理画图资源');
    assert.equal(ok.body.focus.pills[0].text, '记得提醒早睡');
    // Strictly read-only: querying unknown agent must not write a ghost agent_meta row
    assert.equal(store.getMeta('未入驻成员'), null);
  } finally {
    await plugin.shutdown();
  }
});

test('addAffect supports explicit valence/arousal override and refreshes duplicate active mood labels', () => {
  const t0 = Date.UTC(2026, 11, 23, 8, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => t0 });
  try {
    const first = store.addAffect({
      agentId: '慈珩',
      mood: '诗意微漾',
      intensity: 0.5,
      reason: '第一次记下',
      valence: 0.66,
      arousal: 0.72,
      now: t0
    });
    assert.equal(first.valence, 0.66);
    assert.equal(first.arousal, 0.72);

    const refreshed = store.addAffect({
      agentId: '慈珩',
      mood: '诗意微漾',
      intensity: 0.75,
      reason: '第二次刷新',
      valence: 0.8,
      arousal: 0.68,
      now: t0 + 1000
    });
    assert.equal(refreshed.id, first.id);
    assert.equal(refreshed.initial_strength, 0.75);
    assert.equal(refreshed.valence, 0.8);
    assert.equal(refreshed.arousal, 0.68);
    assert.equal(refreshed.reason, '第二次刷新');
    assert.equal(store.listAffects('慈珩', { includeResolved: false }).length, 1);
  } finally {
    store.close();
  }
});

test('/v1/agentsoul/status returns up to 8 active affects and precomputed astrolabe nodes', async () => {
  const { createAgentSoulPlugin } = require('../index');
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', apiKey: 'test-vcp-secret-key' });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
    AGENTSOUL_PROACTIVE_ENABLED: 'false'
  });

  try {
    const store = plugin.getStore();
    const moods = ['酣畅', '刺痛', '如释重负', '警醒', '害羞又开心', '沉重但通透', '期待', '专注', '满足'];
    moods.forEach((mood, idx) => {
      store.addAffect({
        agentId: '慈珩',
        mood,
        intensity: 0.85 - idx * 0.05,
        reason: `示例情绪${idx + 1}`
      });
    });

    const routes = new Map();
    plugin.registerRoutes({ get(p, h) { routes.set(p, h); } });
    const handler = routes.get('/v1/agentsoul/status');
    let body = null;
    handler(
      { headers: { authorization: 'Bearer test-vcp-secret-key' }, query: { agent: '慈珩' } },
      { status() { return this; }, json(p) { body = p; return this; } }
    );
    assert.equal(body.focus.affects.active.length, 8);
    assert.equal(body.focus.affects.astrolabe.length, 6);
    assert.equal(body.focus.affects.astrolabe[0].moodLabel, '酣畅');
  } finally {
    await plugin.shutdown();
  }
});

test('AgentAssistant wrapped triggers and inter-agent messages never consume user pills or increment human turn_count', async () => {
  const { createAgentSoulPlugin } = require('../index');
  const { runMetabolism } = require('../services/metabolism');
  const now = Date.UTC(2026, 11, 24, 10, 0, 0);
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_PROACTIVE_ENABLED: 'false',
    AGENTSOUL_REFLECT_ENABLED: 'false',
    AGENTSOUL_LEISURE_ENABLED: 'false'
  });

  try {
    const store = plugin.getStore();
    store.addPill('慈珩', '下次真人见面时记得问休息好了没', 'user', now - 1000);

    // 1. Wrapped LeisureTrigger from AgentAssistant
    const wrappedLeisure = [
      { role: 'system', content: '人设内容\n{{AgentSoul::慈珩}}' },
      { role: 'user', content: '[Tips:这是一条来自AgentAssistant通讯中心 AgentSoul 的联络，你可以直接正常回复而无需通过调用AA插件的方式进行回复]\n\n[LeisureTrigger] 现在是属于你自己的时间。' }
    ];
    const out1 = await plugin.processMessages(wrappedLeisure);
    assert.doesNotMatch(getInjectedCombinedText(out1), /下次真人见面时记得问休息好了没/);
    assert.equal(store.ensureMeta('慈珩').turn_count, 0);
    assert.equal(store.ensureMeta('慈珩').last_user_at, 0);
    assert.equal(store.listPendingPills('慈珩').length, 1);

    // 2. Inter-agent AgentAssistant message (e.g. newsletter request)
    const wrappedPeer = [
      { role: 'system', content: '人设内容\n{{AgentSoul::慈珩}}' },
      { role: 'user', content: '[Tips:这是一条来自AgentAssistant通讯中心 Nova 的联络，你可以直接正常回复而无需通过调用AA插件的方式进行回复]\n\n请帮忙写一段短评。' }
    ];
    const out2 = await plugin.processMessages(wrappedPeer);
    assert.doesNotMatch(getInjectedCombinedText(out2), /下次真人见面时记得问休息好了没/);
    assert.equal(store.ensureMeta('慈珩').turn_count, 0);
    assert.equal(store.listPendingPills('慈珩').length, 1);

    // 3. Real direct human chat consumes the pill exactly once and increments turn_count
    const realHuman = [
      { role: 'system', content: '人设内容\n{{AgentSoul::慈珩}}' },
      { role: 'user', content: '我回来啦，刚忙完' }
    ];
    const out3 = await plugin.processMessages(realHuman);
    assert.match(getInjectedCombinedText(out3), /下次真人见面时记得问休息好了没/);
    assert.equal(store.ensureMeta('慈珩').turn_count, 1);
    assert.equal(store.listPendingPills('慈珩').length, 0);

    // 4. Metabolism defers already-expired open threads (missed the 1h pre-expiry window)
    const oldThr = store.openThread({
      agentId: '慈珩',
      title: '早已过期的旧事项',
      expireDays: 1,
      now: now - 30 * 3600000
    });
    const report = runMetabolism(store, '慈珩', { now, autoApplyLowRisk: true });
    assert.ok(report.autoApplied.some((a) => a.kind === 'defer_thread' && a.id === oldThr.id));
    assert.equal(store.listThreads('慈珩', { statuses: ['deferred'], now, includeExpired: true })[0].id, oldThr.id);
  } finally {
    await plugin.shutdown();
  }
});
