'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createTimeGrainPlugin } = require('../index');
const { openSoulDb, isSingletonPreferenceKey } = require('../store/db');
const { renderSoulContext } = require('../core/context');
const { HOUR_MS } = require('../core/affect');
const { createReflector, buildReflectPrompt, applyReflectionOutput } = require('../services/reflector');
const { createScheduler } = require('../services/scheduler');
const { executeManagedCreateTopic } = require('../services/proactive-delivery');
const { createMemoryBridge } = require('../services/memory-bridge');

test('V11-01: legacy DB sync migrates only on first init and NEVER overwrites an already-initialized timegrain.sqlite', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v11-legacy-'));
  const legacyDir = path.join(tmpDir, 'AgentSoulV8');
  const legacyDataDir = path.join(legacyDir, 'data');
  const newDataDir = path.join(tmpDir, 'TimeGrain', 'data');
  fs.mkdirSync(legacyDataDir, { recursive: true });
  fs.mkdirSync(newDataDir, { recursive: true });

  const legacyDbPath = path.join(legacyDataDir, 'agentsoul.sqlite');
  const newDbPath = path.join(newDataDir, 'timegrain.sqlite');

  try {
    // 1. Existing new DB has MemberNew; legacy DB only has MemberOld and a NEWER mtime.
    const oldStore = openSoulDb(legacyDbPath);
    oldStore.ensureMeta('MemberOld', 1000);
    oldStore.close();

    const newStore = openSoulDb(newDbPath);
    newStore.ensureMeta('MemberNew', 2000);
    newStore.close();

    const future = new Date(Date.now() + 60000);
    fs.utimesSync(legacyDbPath, future, future);

    const plugin = createTimeGrainPlugin({ dbPath: newDbPath, legacyPluginDir: legacyDir });
    await plugin.initialize({ TIMEGRAIN_DB_PATH: newDbPath, TIMEGRAIN_ENABLED_AGENTS: 'MemberNew,MemberOld' });
    const agentsAfter = plugin.getStore().listAgents().map((a) => a.agent_id);
    assert.ok(agentsAfter.includes('MemberNew'), 'existing new DB member MUST NOT be wiped by newer legacy mtime');
    assert.ok(!agentsAfter.includes('MemberOld'), 'legacy DB must not overwrite an existing target DB');
    plugin.shutdown();

    // 2. When target DB does NOT exist yet, initial one-time migration still succeeds.
    const freshDbPath = path.join(tmpDir, 'FreshTarget', 'timegrain.sqlite');
    const pluginFresh = createTimeGrainPlugin({ dbPath: freshDbPath, legacyPluginDir: legacyDir });
    await pluginFresh.initialize({ TIMEGRAIN_DB_PATH: freshDbPath, TIMEGRAIN_ENABLED_AGENTS: 'MemberOld' });
    const freshAgents = pluginFresh.getStore().listAgents().map((a) => a.agent_id);
    assert.ok(freshAgents.includes('MemberOld'), 'initial migration should still copy legacy DB when target is missing');
    pluginFresh.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V11-02: structured CREATE_TOPIC block enforces final delivery gate if paused, quiet hours, or disabled mid-flight', async () => {
  const scenarios = ['paused', 'quiet_hours', 'proactive_disabled'];
  for (const scenario of scenarios) {
    let now = new Date(2026, 11, 30, 14, 0, 0).getTime();
    let deliveredCount = 0;
    const plugin = createTimeGrainPlugin({
      dbPath: ':memory:',
      clock: () => now,
      proactiveDeliverer: async () => {
        deliveredCount += 1;
        return { status: 'sent', delivered: true, topicId: 'top_should_not_send', sentAt: now };
      }
    });

    const mockPluginManager = {
      getServiceModule: (name) => {
        if (name !== 'AgentAssistant') return null;
        return {
          processToolCall: async () => {
            // Mid-flight state changes while the agent is thinking!
            if (scenario === 'paused') plugin.getStore().setPaused('TestMaid', true, now);
            if (scenario === 'quiet_hours') now = new Date(2026, 11, 30, 23, 30, 0).getTime();
            if (scenario === 'proactive_disabled') plugin.updateRuntimeConfig({ TIMEGRAIN_PROACTIVE_ENABLED: 'false' });
            return {
              status: 'success',
              result: '<<<[CREATE_TOPIC]>>>{"topic_name":"问候","initial_message":"你好呀"}<<<[END_CREATE_TOPIC]>>>'
            };
          }
        };
      }
    };

    await plugin.initialize(
      {
        TIMEGRAIN_ENABLED_AGENTS: 'TestMaid',
        TIMEGRAIN_PROACTIVE_ENABLED: 'true',
        TIMEGRAIN_QUIET_START: '23:00',
        TIMEGRAIN_QUIET_END: '08:30',
        TIMEGRAIN_DAILY_GLOBAL_LIMIT: '3'
      },
      { pluginManager: mockPluginManager }
    );
    const store = plugin.getStore();
    store.ensureMeta('TestMaid', now - 24 * HOUR_MS);
    store.db.prepare('UPDATE agent_meta SET last_user_at = ?, last_proactive_at = 0 WHERE agent_id = ?')
      .run(now - 24 * HOUR_MS, 'TestMaid');

    const res = await plugin.getScheduler().evaluateTick(now);
    assert.equal(deliveredCount, 0, `proactiveDeliverer MUST NOT fire when ${scenario} happens mid-flight`);
    assert.equal(res.actions[0]?.status, 'skipped');
    assert.match(String(res.actions[0]?.reason || ''), /^delivery_gate_/);
    plugin.shutdown();
  }
});

test('V11-03: 1100-char dynamic budget reserves a slot for strongly relevant habits without starving core affects or squeezing casual turns', () => {
  const bridge = createMemoryBridge(null);
  const now = Date.now();
  const affects = [
    { id: 'a1', kind: 'warmth', mood_label: '暖融融的踏实', reason: '刚把一整段复杂接口一起理顺并完成双端复核验收，心里非常安定', initial_strength: 0.85, half_life_ms: 8 * HOUR_MS, valence: 0.9, arousal: 0.4, started_at: now, status: 'active' },
    { id: 'a2', kind: 'delight', mood_label: '轻快雀跃', reason: '新画出的星图律动在实机上流畅运转而且视觉效果干净利落', initial_strength: 0.72, half_life_ms: 6 * HOUR_MS, valence: 0.8, arousal: 0.7, started_at: now, status: 'active' },
    { id: 'a3', kind: 'concern', mood_label: '微微牵挂', reason: '对方连轴转了一整个上午还没好好歇息喝水怕累着', initial_strength: 0.58, half_life_ms: 6 * HOUR_MS, valence: -0.6, arousal: 0.4, started_at: now, status: 'active' },
    { id: 'a4', kind: 'relief', mood_label: '松了口气', reason: '昨夜遗留的边界隐患已经逐条核验完毕', initial_strength: 0.22, half_life_ms: 6 * HOUR_MS, valence: 0.7, arousal: 0.2, started_at: now, status: 'active' }
  ];
  const threads = [
    { id: 't1', kind: 'follow_up', title: '核对长期文档索引与目录归档进度', summary: '需要检查旧目录是否还有未迁移的说明文档并补齐交叉引用链接和校验清单', status: 'open', updated_at: now },
    { id: 't2', kind: 'agreement', title: '周末整理书单与音乐收藏夹', summary: '把最近听过的几张老唱片和想看的新书整理成一份轻便的周末清单备用', status: 'open', updated_at: now - 1000 },
    { id: 't3', kind: 'shared_event', title: '复盘多模块协作排障记录', summary: '汇总最近几次跨模块协同调试的经验教训以便后续快速定位类似根因', status: 'open', updated_at: now - 2000 }
  ];
  const facts = Array.from({ length: 8 }, (_, idx) => ({
    id: `f${idx}`,
    category: 'preference',
    key: `生活习惯${idx}`,
    value: `详细偏好描述条目内容编号${idx}，喜欢简洁清晰的表达与节奏舒缓的日常沟通方式`,
    scope: 'global',
    status: 'active',
    protected: 0,
    valid_until: null,
    created_at: now,
    updated_at: now
  }));
  const experiences = [
    {
      id: 'exp_target',
      scene: 'technical',
      trigger_cue: '排查前端构建缓存或页面白屏问题',
      behavior_guidance: '先核对构建产物哈希与网络请求响应头，不要凭空猜测框架缺陷。',
      status: 'active',
      support_count: 3,
      updated_at: now
    },
    {
      id: 'exp_other',
      scene: 'casual',
      trigger_cue: '对方深夜喊饿想点夜宵',
      behavior_guidance: '提醒少油清淡并顺手陪聊几句。',
      status: 'active',
      support_count: 4,
      updated_at: now
    }
  ];

  // Strong match query -> experience MUST appear inside 1100-char budget!
  const hitRes = renderSoulContext({
    scene: 'technical',
    affects,
    threads,
    facts,
    experiences,
    now,
    budget: 1100,
    queryText: '帮我排查前端构建缓存或页面白屏问题',
    scoreItems: bridge.scoreItemsForTurn,
    scoreItemsDetailed: bridge.scoreItemsDetailedForTurn,
    isSingletonPreferenceKey
  });
  assert.ok(hitRes.usedChars <= 1100, `dynamic chars (${hitRes.usedChars}) must respect 1100 budget`);
  assert.ok(hitRes.includedKeys.includes('experiences'), 'strongly relevant experience must not be starved');
  assert.ok(hitRes.text.includes('先核对构建产物哈希'), 'matched habit guidance must be rendered');
  assert.ok(hitRes.includedKeys.includes('affect'), 'core affect must remain present');

  // Unrelated casual query -> affects & threads MUST NOT be compacted unnecessarily
  const casualRes = renderSoulContext({
    scene: 'casual',
    affects,
    threads,
    facts,
    experiences: [experiences[0]],
    now,
    budget: 1100,
    queryText: '早安今天天气真不错',
    scoreItems: bridge.scoreItemsForTurn,
    scoreItemsDetailed: bridge.scoreItemsDetailedForTurn,
    isSingletonPreferenceKey
  });
  assert.ok(casualRes.usedChars <= 1100);
  assert.ok(!casualRes.includedKeys.includes('experiences'), 'unrelated technical experience must not hijack casual greeting');
  assert.ok(casualRes.text.includes('微微牵挂'), 'casual turn preserves full affect depth when no strong habit fires');
});

test('V11-04: reflector filters faded affects from state prompt and allows same-label fresh affects once prior one decayed', () => {
  const now = Date.now();
  const store = openSoulDb(':memory:', { clock: () => now });
  // 48h old affect (halfLife 4h -> decayed to ~0.0002, well below 0.10!)
  store.addAffect({
    agentId: 'TestMaid',
    mood: '开心',
    reason: '买到喜欢的画册',
    intensity: 0.7,
    halfLifeHours: 4,
    now: now - 48 * HOUR_MS
  });
  // Fresh active affect
  store.addAffect({
    agentId: 'TestMaid',
    mood: '专注',
    reason: '正在整理笔记',
    intensity: 0.75,
    halfLifeHours: 6,
    now: now - 10 * 60000
  });

  const { userPrompt } = buildReflectPrompt({
    agentId: 'TestMaid',
    currentState: {
      affects: store.listAffects('TestMaid', { includeResolved: false }),
      threads: [],
      facts: [],
      experiences: [],
      interests: []
    },
    messages: [],
    diaries: [],
    now
  });
  assert.ok(!userPrompt.includes('买到喜欢的画册'), 'faded 48h affect must be omitted from reflector state prompt');
  assert.ok(userPrompt.includes('正在整理笔记'), 'active affect must remain in reflector state prompt');

  // Fresh event with same mood label '开心' MUST NOT be blocked by the faded 48h-old '开心'
  const res1 = applyReflectionOutput(store, 'TestMaid', {
    affects: [{ mood: '开心', reason: '大学同学首次聚会聊得很尽兴', intensity: 0.72, valence: 0.9, arousal: 0.7 }]
  }, { now, dryRun: false });
  assert.equal(res1.applied.affects.length, 1, 'fresh event with same mood label must be recorded after old affect faded');

  // Immediate duplicate of the SAME fresh event MUST still be deduped
  const res2 = applyReflectionOutput(store, 'TestMaid', {
    affects: [{ mood: '开心', reason: '大学同学首次聚会聊得很尽兴', intensity: 0.72 }]
  }, { now: now + 5 * 60000, dryRun: false });
  assert.equal(res2.applied.affects.length, 0, 'immediate duplicate of same fresh affect must still be deduped');
  store.close();
});

test('V11-05: reflector circuit breaker self-heals on 6-diary backlog and advances cursor past 20 tool-only OneRing messages', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v11-reflect-'));
  const dnDir = path.join(tmpDir, 'dailynote', 'TestMaid');
  const orDir = path.join(tmpDir, 'OneRing');
  fs.mkdirSync(dnDir, { recursive: true });
  fs.mkdirSync(orDir, { recursive: true });

  const store = openSoulDb(':memory:');
  let now = new Date(2026, 11, 30, 8, 0, 0).getTime();
  store.ensureMeta('TestMaid', now - 24 * HOUR_MS);

  // Create 6 pending diaries (full batch window)
  for (let i = 1; i <= 6; i++) {
    const f = path.join(dnDir, `2026-12-2${i}-diary${i}.txt`);
    fs.writeFileSync(f, `日记内容编号 ${i}：记录一段真实经历。`, 'utf8');
    const t = new Date(now - (10 - i) * 60000);
    fs.utimesSync(f, t, t);
  }

  let shouldFail = true;
  let calls = 0;
  const reflector = createReflector({
    store,
    clock: () => now,
    oneRingDir: orDir,
    dailyNoteRoot: path.join(tmpDir, 'dailynote'),
    config: { enabled: true, model: 'mock', apiUrl: 'https://example.invalid', apiKey: 'k', cooldownMinutes: 1, errorBackoffMinutes: 20, targetAgents: 'TestMaid' },
    llmCaller: async () => {
      calls += 1;
      if (shouldFail) throw new Error('upstream 503');
      return JSON.stringify({ summary: '半开探测恢复成功' });
    }
  });

  try {
    // 3 failures -> opens circuit
    assert.equal((await reflector.reflectAgent('TestMaid', { reason: 'diary' })).status, 'error');
    now += 25 * 60000;
    assert.equal((await reflector.reflectAgent('TestMaid', { reason: 'diary' })).status, 'error');
    now += 45 * 60000;
    assert.equal((await reflector.reflectAgent('TestMaid', { reason: 'diary' })).status, 'error');
    assert.equal(calls, 3);

    // First check after backoff -> circuit_open_same_batch (0 calls)
    now += 85 * 60000;
    const sc = await reflector.reflectAgent('TestMaid', { reason: 'diary' });
    assert.equal(sc.reason, 'circuit_open_same_batch');
    assert.equal(calls, 3);

    // Upstream recovers + 7th diary arrives beyond 6-file slice -> half-open probe MUST self-heal!
    shouldFail = false;
    const f7 = path.join(dnDir, '2026-12-30-diary7.txt');
    fs.writeFileSync(f7, '第七篇新日记到达，应触发半开探测恢复。', 'utf8');
    fs.utimesSync(f7, new Date(now + 1000), new Date(now + 1000));
    now += 65 * 60000;
    const healed = await reflector.reflectAgent('TestMaid', { reason: 'diary' });
    assert.equal(healed.status, 'ok', 'half-open probe must recover backlog instead of permanent lockout');
    assert.equal(healed.summary, '半开探测恢复成功');

    // Part B: 20 consecutive tool-only OneRing messages followed by message #21 real content
    const orDb = new Database(path.join(orDir, 'TestMaid.db'));
    orDb.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, role TEXT, senderName TEXT, frontendSource TEXT, content TEXT, timestamp TEXT)');
    const ins = orDb.prepare('INSERT INTO messages(id, role, senderName, frontendSource, content, timestamp) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 1; i <= 20; i++) {
      ins.run(i, 'assistant', 'TestMaid', 'Vchat', '<<<[TOOL_REQUEST]>>>tool_name:「始」Demo「末」<<<[END_TOOL_REQUEST]>>>', new Date(now + i * 1000).toISOString());
    }
    ins.run(21, 'user', '用户', 'Vchat', '这周我想多看两本科幻小说', new Date(now + 25000).toISOString());
    orDb.close();

    store.db.prepare('UPDATE agent_meta SET last_reflect_msg_id = 1, last_reflect_at = ? WHERE agent_id = ?').run(now - 3600000, 'TestMaid');
    now += 5 * 60000;
    const msgRes = await reflector.reflectAgent('TestMaid', { reason: 'idle', force: true });
    assert.equal(msgRes.status, 'ok');
    assert.equal(msgRes.inputMessages, 1, 'must scan past 20 tool-only rows and capture real message #21');
    assert.equal(store.getMeta('TestMaid').last_reflect_msg_id, 21);
  } finally {
    reflector.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V11-06: temporary preference update with targetId NEVER overwrites permanent preference', () => {
  const now = Date.now();
  const store = openSoulDb(':memory:', { clock: () => now });
  const perm = store.setFact({
    agentId: 'TestMaid',
    category: 'preference',
    key: '口味偏好',
    value: '喜欢辣味',
    scope: 'global',
    now
  }).fact;
  assert.ok(perm && perm.valid_until === null);

  // Caller passes permanent fact ID alongside a 48h validUntil temporary override
  const tempRes = store.setFact({
    id: perm.id,
    agentId: 'TestMaid',
    category: 'preference',
    key: '口味偏好',
    value: '这两天吃清淡',
    scope: 'global',
    validUntil: now + 48 * HOUR_MS,
    now: now + 1000
  });
  assert.notEqual(tempRes.fact.id, perm.id, 'temporary override must create a separate row rather than mutating permanent row');

  // After 49h, temporary override expires while permanent preference remains active!
  const activeAfter49h = store.listFacts('TestMaid', { category: 'preference', now: now + 49 * HOUR_MS });
  assert.equal(activeAfter49h.length, 1);
  assert.equal(activeAfter49h[0].value, '喜欢辣味');
  store.close();
});

test('V11-07: scheduler maxPerTick caps actual wakeups even when all agents return QuietSkip', async () => {
  const now = new Date(2026, 11, 30, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  for (const name of ['AgentA', 'AgentB', 'AgentC', 'AgentD']) {
    store.ensureMeta(name, now - 30 * HOUR_MS);
    store.db.prepare('UPDATE agent_meta SET last_user_at = ?, last_proactive_at = 0 WHERE agent_id = ?')
      .run(now - 30 * HOUR_MS, name);
  }
  const woken = [];
  const scheduler = createScheduler({
    store,
    clock: () => now,
    dispatcher: async ({ agentId }) => {
      woken.push(agentId);
      return { status: 'skipped', delivered: false, reason: 'explicit_skip' };
    },
    config: { enabled: true, maxDailyGlobal: 3, maxPerTick: 1, agentCooldownHours: 6, quietStart: '23:00', quietEnd: '08:30' }
  });
  const res = await scheduler.evaluateTick(now);
  assert.equal(woken.length, 1, 'maxPerTick=1 must wake at most 1 agent per tick even on QuietSkip');
  assert.equal(res.actions.length, 1);
  assert.equal(res.usedToday, 0, 'QuietSkip still must not consume daily delivery quota');
  store.close();
});

test('V11-08: executeManagedCreateTopic reconciliation rejects same-title topic with different initial_message', async () => {
  const now = Date.now();
  const mockRecordStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({
      records: [{
        id: 'tcr_other_body',
        toolName: 'TopicSponsor',
        status: 'success',
        callerSignature: 'TestMaid',
        startedAt: new Date(now).toISOString(),
        callContent: JSON.stringify({
          tool_name: 'TopicSponsor',
          arguments: {
            command: 'CreateTopic',
            maid: 'TestMaid',
            topic_name: '晚安问候',
            initial_message: '这是另一条完全不同的旧正文'
          }
        }),
        returnContent: JSON.stringify({
          status: 'success',
          result: { topic_id: 'topic_wrong_match', topic_name: '晚安问候', agent_name: 'TestMaid' }
        })
      }]
    })
  };
  const mockPluginManager = {
    processToolCall: async () => {
      throw new Error('upstream timeout');
    }
  };
  const outcome = await executeManagedCreateTopic({
    pluginManager: mockPluginManager,
    toolCallRecordStore: mockRecordStore,
    agentId: 'TestMaid',
    topicName: '晚安问候',
    initialMessage: '今天新写的一段问候正文',
    clock: () => now + 100
  });
  assert.equal(outcome.status, 'unknown', 'must NOT falsely reconcile a same-title record with a different body');
  assert.equal(outcome.delivered, false);
});
