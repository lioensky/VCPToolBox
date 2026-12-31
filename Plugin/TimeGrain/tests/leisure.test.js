'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const { openSoulDb, APP_ID, SCHEMA_VERSION } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { createScheduler } = require('../services/scheduler');
const { createLeisureEngine } = require('../services/leisure');
const { createReflector, collectOneRingMessages, collectRecentDiaries, buildReflectPrompt } = require('../services/reflector');
const { runMetabolism } = require('../services/metabolism');
const { createAgentSoulPlugin } = require('../index');
const { createSoulToolHandler } = require('../services/soul-tool');
const { writeWorkDrawerFile } = require('../store/work-drawer');
const createAgentSoulV8Router = require('../routes/admin');

test('schema v3 migrates cleanly to v4 preserving existing agent_meta and works with verified=1', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-v4-mig-'));
  const dbPath = path.join(tmpDir, 'soul.sqlite');
  try {
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE agent_meta (
        agent_id TEXT PRIMARY KEY,
        last_user_at INTEGER NOT NULL DEFAULT 0,
        last_proactive_at INTEGER NOT NULL DEFAULT 0,
        turn_count INTEGER NOT NULL DEFAULT 0,
        last_drift_check_turn INTEGER NOT NULL DEFAULT 0,
        last_soul_write_turn INTEGER NOT NULL DEFAULT 0,
        last_nudge_turn INTEGER NOT NULL DEFAULT 0,
        last_reflect_at INTEGER NOT NULL DEFAULT 0,
        last_reflect_msg_id INTEGER NOT NULL DEFAULT 0,
        last_reflect_summary TEXT NOT NULL DEFAULT '',
        paused INTEGER NOT NULL DEFAULT 0,
        heartbeat_hours INTEGER NOT NULL DEFAULT 18,
        updated_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO agent_meta VALUES ('慈珩', 1000, 0, 7, 0, 2, 0, 0, 0, '', 0, 18, 1000);

      CREATE TABLE works (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        interest_id TEXT,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        artifact_path TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        shared_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO works VALUES ('wrk_old', '慈珩', NULL, '旧笔记', 'note', '', '摘要', 1, 'active', NULL, 1000, 1000);
    `);
    raw.pragma(`application_id = ${APP_ID}`);
    raw.pragma('user_version = 3');
    raw.close();

    const store = openSoulDb(dbPath);
    try {
      assert.equal(SCHEMA_VERSION, 4);
      assert.equal(store.db.pragma('user_version', { simple: true }), 4);
      const meta = store.ensureMeta('慈珩');
      assert.equal(meta.turn_count, 7);
      assert.equal(meta.leisure_enabled, -1);
      assert.equal(meta.last_leisure_activity_at, 0);
      const works = store.listWorks('慈珩');
      assert.equal(works.length, 1);
      assert.equal(works[0].stage, 'completed');
      assert.equal(works[0].origin_kind, 'original');
      assert.equal(works[0].verified, 1);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('leisure engine initializes baseline, resets floor on autonomous activity, enforces rest cooldown and busy_chat', async () => {
  let now = new Date(2026, 11, 22, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  const dispatched = [];
  let nextReply = '[[LeisureRest]]';

  const engine = createLeisureEngine({
    store,
    clock: () => now,
    availableToolsOverride: [],
    dispatcher: async ({ agentId, prompt, triggerKind }) => {
      dispatched.push({ agentId, prompt, triggerKind });
      return { status: 'success', result: nextReply };
    },
    config: {
      enabled: true,
      floorEnabled: true,
      floorHours: 48,
      wakeCooldownHours: 24,
      maxDailyGlobal: 2,
      busyChatMinutes: 15,
      quietStart: '23:00',
      quietEnd: '08:30',
      shareEnabled: false
    }
  });

  try {
    store.ensureMeta('慈珩', now);

    // First floor tick initializes baseline instead of mass-waking immediately
    const first = await engine.evaluateTick(now);
    assert.equal(first.status, 'idle');
    assert.equal(dispatched.length, 0);
    assert.equal(store.ensureMeta('慈珩').last_leisure_wake_at, now);

    // Autonomous activity inside 48h resets activity timer -> no floor wakeup at +22h (Day 2 14:00)
    now += 2 * HOUR_MS;
    store.markLeisureActivity('慈珩', now);
    now += 22 * HOUR_MS;
    const withinFloor = await engine.evaluateTick(now);
    assert.equal(withinFloor.status, 'idle');
    assert.equal(dispatched.length, 0);

    // Move past 48h since last activity (Day 3 18:00, daytime) -> busy_chat blocks if user chatted 5 min ago
    now += 28 * HOUR_MS;
    store.recordUserTurn('慈珩', now - 5 * 60000);
    const busyTick = await engine.evaluateTick(now);
    assert.equal(busyTick.status, 'idle');
    assert.equal(dispatched.length, 0);

    // Advance 20 min past chat -> floor wakeup runs; agent chooses [[LeisureRest]]
    now += 20 * 60000;
    const beforeAct = store.ensureMeta('慈珩').last_leisure_activity_at;
    const restTick = await engine.evaluateTick(now);
    assert.equal(restTick.status, 'ok');
    assert.equal(restTick.actions[0].status, 'rest');
    assert.equal(dispatched.length, 1);
    // Graceful tool degradation: prompt omits missing search tools
    assert.match(dispatched[0].prompt, /没有可用的外部搜索工具/);
    // Rest must NOT reset last_leisure_activity_at
    assert.equal(store.ensureMeta('慈珩').last_leisure_activity_at, beforeAct);

    // 1 hour later, wake_cooldown prevents immediate retry loop
    now += HOUR_MS;
    const cdTick = await engine.evaluateTick(now);
    assert.equal(cdTick.status, 'idle');
    assert.equal(dispatched.length, 1);
  } finally {
    store.close();
  }
});

test('leisure continuation respects max depth 2 and dryRun is strictly non-mutating', async () => {
  let now = new Date(2026, 11, 22, 15, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  const dispatched = [];
  const engine = createLeisureEngine({
    store,
    clock: () => now,
    availableToolsOverride: ['AnySearch', 'UrlFetch'],
    dispatcher: async (item) => {
      dispatched.push(item);
      return { status: 'success', result: 'ok' };
    },
    config: { enabled: true, floorEnabled: true, floorHours: 48, maxDailyGlobal: 2 }
  });

  try {
    const c1 = store.scheduleLeisureContinuation({ agentId: '慈珩', topic: '研究宋瓷釉色', afterHours: 1, chainDepth: 1, now });
    assert.equal(c1.status, 'scheduled');
    const c3 = store.scheduleLeisureContinuation({ agentId: '慈珩', topic: '继续第三步', afterHours: 1, chainDepth: 3, now });
    assert.equal(c3.status, 'max_depth_reached');

    // Dry-run preview must not mutate DB or dispatch
    const dry = await engine.runAgentLeisure('慈珩', { triggerKind: 'manual', dryRun: true, force: true, now });
    assert.equal(dry.status, 'dry_run');
    assert.match(dry.promptPreview, /AnySearch/);
    assert.equal(dispatched.length, 0);
    assert.equal(store.listLeisureLogs('慈珩').length, 0);
    assert.equal(store.ensureMeta('慈珩').last_leisure_wake_at, 0);

    // Advance past due_at -> continuation runs before floor wakeup
    now += 2 * HOUR_MS;
    const tick = await engine.evaluateTick(now);
    assert.equal(tick.status, 'ok');
    assert.equal(tick.triggerKind, 'continuation');
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0].prompt, /研究宋瓷釉色/);
    assert.equal(store.listPendingContinuations('慈珩').length, 0);
  } finally {
    store.close();
  }
});

test('work stages/origin isolate Share, curiosity isolates Echo, and scheduler dryRun is read-only', async () => {
  const day = new Date(2026, 11, 22, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => day });
  try {
    store.ensureMeta('慈珩', day - 5 * HOUR_MS);
    store.openThread({ agentId: '慈珩', title: '星星为什么眨眼', kind: 'curiosity', followUpAfterHours: 1, now: day - 3 * HOUR_MS });
    store.addWork({ agentId: '慈珩', title: '半篇草稿', stage: 'draft', originKind: 'original', contentText: '还在写' });
    store.addWork({ agentId: '慈珩', title: '构想清单', stage: 'idea', originKind: 'original' });
    store.addWork({ agentId: '慈珩', title: '收藏链接', stage: 'completed', originKind: 'collection', artifactPath: 'https://example.com' });

    const scheduler = createScheduler({
      store,
      clock: () => day,
      rng: () => 0.99,
      config: { enabled: true, maxDailyGlobal: 3, quietStart: '23:00', quietEnd: '08:30' }
    });

    // Neither curiosity nor draft/idea/collection should trigger Echo/Share
    const res = await scheduler.evaluateTick(day, { dryRun: true });
    assert.equal(res.actions.length, 0);
    assert.equal(store.countGlobalProactiveToday(day), 0);

    // Real completed original work with contentText triggers Share & sets verified=1
    const doneWork = store.addWork({ agentId: '慈珩', title: '已完成小诗', stage: 'completed', originKind: 'original', contentText: '夜风很轻' });
    assert.equal(doneWork.verified, 1);
    const dryRes = await scheduler.evaluateTick(day, { dryRun: true });
    assert.equal(dryRes.actions.length, 1);
    assert.equal(dryRes.actions[0].kind, 'share');
    assert.equal(dryRes.actions[0].status, 'dry_run');
    // Still read-only
    assert.equal(store.countGlobalProactiveToday(day), 0);
  } finally {
    store.close();
  }
});

test('QuietSkip marker causes proactive dispatcher to record skipped instead of sent', async () => {
  const day = new Date(2026, 11, 22, 14, 0, 0).getTime();
  const fakePluginManager = {
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return {
        async processToolCall() {
          return { status: 'success', result: '此刻不想打扰 [[QuietSkip]]' };
        }
      };
    }
  };
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => day, rng: () => 0.99 });
  await plugin.initialize(
    { AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_PROACTIVE_ENABLED: 'true', AGENTSOUL_QUIET_START: '23:00', AGENTSOUL_QUIET_END: '08:30' },
    { pluginManager: fakePluginManager }
  );
  try {
    const store = plugin.getStore();
    store.openThread({ agentId: '慈珩', title: '聊首歌', followUpAfterHours: 1, now: day - 2 * HOUR_MS });
    store.ensureMeta('慈珩', day - 2 * HOUR_MS);
    const res = await plugin.getScheduler().evaluateTick(day);
    assert.equal(res.status, 'ok');
    assert.equal(res.actions[0].status, 'skipped');
    assert.equal(store.ensureMeta('慈珩').last_proactive_at, 0);
  } finally {
    await plugin.shutdown();
  }
});

test('reflector falls back to root config.env Default_Model when OneRingConfig is absent', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-ref-fb-'));
  const store = openSoulDb(':memory:');
  try {
    fs.writeFileSync(path.join(tmpDir, 'config.env'), 'Default_Model=gemini-test-model\n', 'utf8');
    const reflector = createReflector({ store, projectRoot: tmpDir, config: { enabled: false } });
    assert.equal(reflector.getStatus('慈珩').model, 'gemini-test-model');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('admin routes support candidates, onboard, config persistence, and leisure dryRun on temp dir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-admin-'));
  const agentDir = path.join(tmpDir, 'Agent');
  const envPath = path.join(tmpDir, 'config.env');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '测试员.txt'), '# 测试人设\n你好。\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, 'Dream慈珩.txt'), '# 内部梦境工具\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, 'MemoMaster.txt'), '# 内部记忆工具\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, 'Aemeath.txt'), '# 官方示例\n', 'utf8');
  fs.writeFileSync(envPath, '# 注释行保留\nAGENTSOUL_ENABLED_AGENTS=慈珩\nAGENTSOUL_CONTEXT_BUDGET=1100\n', 'utf8');

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:' });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_LEISURE_ENABLED: 'false' });

  const app = express();
  app.use(express.json());
  app.use('/admin_api', createAgentSoulV8Router({
    pluginManager: { getServiceModule: (name) => (name === 'AgentSoul' ? plugin : null) },
    agentDir,
    configEnvPath: envPath
  }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  async function reqJson(method, urlPath, body) {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }

  try {
    const cand = await reqJson('GET', '/admin_api/agent-soul-v8/candidates');
    assert.equal(cand.status, 'success');
    const candNames = cand.candidates.map((c) => c.name);
    assert.equal(candNames.includes('Dream慈珩'), false);
    assert.equal(candNames.includes('MemoMaster'), false);
    const tester = cand.candidates.find((c) => c.name === '测试员');
    const sample = cand.candidates.find((c) => c.name === 'Aemeath');
    assert.ok(tester);
    assert.equal(tester.hasSlot, false);
    assert.equal(tester.isPresetSample, false);
    assert.ok(sample);
    assert.equal(sample.isPresetSample, true);

    const ob = await reqJson('POST', '/admin_api/agent-soul-v8/onboard', { agentName: '测试员', insertSlot: true });
    assert.equal(ob.status, 'success');
    assert.equal(ob.slotInserted, true);
    assert.equal(ob.enabledUpdated, true);
    assert.match(fs.readFileSync(path.join(agentDir, '测试员.txt'), 'utf8'), /\{\{TimeGrain::测试员\}\}/);
    assert.match(fs.readFileSync(envPath, 'utf8'), /TIMEGRAIN_ENABLED_AGENTS=慈珩,测试员/);

    const save = await reqJson('POST', '/admin_api/agent-soul-v8/config', {
      config: { AGENTSOUL_CONTEXT_BUDGET: '1300', AGENTSOUL_LEISURE_FLOOR_HOURS: '72' }
    });
    assert.equal(save.status, 'success');
    assert.equal(save.liveApplied, true);
    const envContent = fs.readFileSync(envPath, 'utf8');
    assert.match(envContent, /# 注释行保留/);
    assert.match(envContent, /TIMEGRAIN_CONTEXT_BUDGET=1300/);
    assert.match(envContent, /TIMEGRAIN_LEISURE_FLOOR_HOURS=72/);
    assert.equal(plugin.inspect().config.budget, 1300);

    const dry = await reqJson('POST', '/admin_api/agent-soul-v8/agent/%E6%B5%8B%E8%AF%95%E5%91%98/leisure/run', { dryRun: true });
    assert.equal(dry.status, 'success');
    assert.ok(dry.promptPreview.includes('[LeisureTrigger]'));
  } finally {
    server.close();
    await plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('safe VAbility named lookup, serendipity mode, short continuation, work drawer, and reflector mutex work cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-drawer-'));
  const worksDir = path.join(tmpDir, 'works');
  let now = new Date(2026, 11, 22, 16, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  let reflectorBusy = false;

  const engine = createLeisureEngine({
    store,
    clock: () => now,
    availableToolsOverride: ['AnySearch', 'VAbility'],
    isExternalBusy: () => reflectorBusy,
    dispatcher: async () => ({ status: 'success', result: 'ok' }),
    config: { enabled: true, floorEnabled: true, floorHours: 48, shareEnabled: false }
  });

  const tool = createSoulToolHandler({
    store,
    leisure: engine,
    worksRoot: worksDir,
    clock: () => now
  });

  const reflector = createReflector({
    store,
    clock: () => now,
    isExternalBusy: () => true,
    config: { enabled: true }
  });

  try {
    store.ensureMeta('慈珩', now - 60 * HOUR_MS);
    store.addInterest({ agentId: '慈珩', topic: '老话题A', now });

    // 1. Safe VAbility named lookup + serendipity hides old interest list
    const drySerendipity = await engine.runAgentLeisure('慈珩', {
      triggerKind: 'manual',
      dryRun: true,
      force: true,
      serendipity: true,
      now
    });
    assert.equal(drySerendipity.status, 'dry_run');
    assert.match(drySerendipity.promptPreview, /VAbility\(get=/);
    assert.match(drySerendipity.promptPreview, /文坊权限/);
    assert.match(drySerendipity.promptPreview, /不要调用 command=list/);
    assert.match(drySerendipity.promptPreview, /偶遇小提示/);
    assert.doesNotMatch(drySerendipity.promptPreview, /老话题A/);
    assert.match(drySerendipity.promptPreview, /严禁调用 TopicSponsor/);

    // 2. Short-delay continuation default (0.5h = 30m)
    const contRes = await tool.processToolCall(
      { command: 'leisure', action: 'continue', topic: '查一下古琴曲谱', note: '刚聊完感兴趣' },
      { agentName: '慈珩' }
    );
    assert.equal(contRes.status, 'success');
    const dueDeltaMin = Math.round((contRes.result.continuation.due_at - now) / 60000);
    assert.equal(dueDeltaMin, 30);

    // 3. Personal work drawer write + read + security boundary
    const addRes = await tool.processToolCall(
      { command: 'interest', action: 'add_work', title: '小诗草稿', fileName: 'sketch.md', contentText: '风过竹庭', stage: 'draft' },
      { agentName: '慈珩' }
    );
    assert.equal(addRes.status, 'success');
    assert.equal(addRes.result.work.verified, 1);
    const readRes = await tool.processToolCall(
      { command: 'interest', action: 'read_work', workId: addRes.result.work.id },
      { agentName: '慈珩' }
    );
    assert.equal(readRes.result.drawerFile.content, '风过竹庭');
    assert.throws(() => writeWorkDrawerFile({ worksRoot: worksDir, agentId: '慈珩', fileName: '../evil.md', content: 'x' }));
    assert.throws(() => writeWorkDrawerFile({ worksRoot: worksDir, agentId: '慈珩', fileName: 'evil.js', content: 'x' }));

    // 4. Reflector <-> Leisure mutual exclusion
    reflectorBusy = true;
    const blockedLeisure = engine.checkEligibility('慈珩', now, { triggerKind: 'continuation' });
    assert.equal(blockedLeisure.eligible, false);
    assert.equal(blockedLeisure.reason, 'reflector_busy');

    const blockedReflect = await reflector.reflectAgent('慈珩', { reason: 'idle', force: false });
    assert.equal(blockedReflect.status, 'skipped');
    assert.equal(blockedReflect.reason, 'leisure_running');

    // 5. Unauthorized share attempt while shareEnabled=false does not count as valid activity
    reflectorBusy = false;
    const fakeRecStore = {
      getStatus: () => ({ enabled: true }),
      query: () => ({ records: [{ maid: '慈珩', toolName: 'TopicSponsor', timestamp: now }] })
    };
    const strictEngine = createLeisureEngine({
      store,
      clock: () => now,
      toolCallRecordStore: fakeRecStore,
      dispatcher: async () => ({ status: 'success', result: 'ok' }),
      config: { enabled: true, shareEnabled: false }
    });
    const beforeAct = store.ensureMeta('慈珩').last_leisure_activity_at;
    const runRes = await strictEngine.runAgentLeisure('慈珩', { triggerKind: 'manual', force: true, now });
    assert.equal(runRes.status, 'rest');
    assert.equal(runRes.evidence.unauthorizedShareAttempt, true);
    assert.equal(store.ensureMeta('慈珩').last_leisure_activity_at, beforeAct);
  } finally {
    engine.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('disk I/O guards, metabolism pruning, read-only status, soonTimer, and fallbackStore cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-audit-'));
  const dnDir = path.join(tmpDir, 'dn', '慈珩');
  const orDir = path.join(tmpDir, 'or');
  const adminDbPath = path.join(tmpDir, 'admin.sqlite');
  fs.mkdirSync(dnDir, { recursive: true });
  fs.mkdirSync(orDir, { recursive: true });

  const now = new Date(2026, 11, 22, 16, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });

  try {
    // 1. collectRecentDiaries skips fs.statSync for old dated files when recentWindowDays > 0
    const oldFile = path.join(dnDir, '2025-01-01-old.txt');
    const newFile = path.join(dnDir, '2026-12-22-new.txt');
    fs.writeFileSync(oldFile, 'old diary');
    fs.writeFileSync(newFile, 'new diary');
    const newMtime = new Date(now - 5 * 60000);
    fs.utimesSync(newFile, newMtime, newMtime);

    const statted = [];
    const origStatSync = fs.statSync;
    fs.statSync = function patchedStatSync(p, ...rest) {
      statted.push(String(p));
      return origStatSync.call(fs, p, ...rest);
    };
    let diaryRes;
    try {
      diaryRes = collectRecentDiaries(path.join(tmpDir, 'dn'), '慈珩', {
        sinceMs: now - 3600 * 1000,
        recentWindowDays: 14
      });
    } finally {
      fs.statSync = origStatSync;
    }
    assert.equal(diaryRes.diaries.length, 1);
    assert.equal(diaryRes.diaries[0].fileName, '2026-12-22-new.txt');
    assert.ok(!statted.some((p) => p.includes('2025-01-01-old.txt')), 'old dated file should not be statted');

    // 2. collectOneRingMessages caches unchanged SQLite file signature and invalidates on new write
    const orDbPath = path.join(orDir, '慈珩.db');
    const orDb = new Database(orDbPath);
    orDb.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT, senderName TEXT, frontendSource TEXT, content TEXT, timestamp TEXT
      );
      INSERT INTO messages(role, senderName, frontendSource, content, timestamp)
      VALUES ('user', '冬竹子', 'Vchat', '旧消息', '2026-12-22 15:00:00');
    `);
    orDb.close();

    const probeCache = new Map();
    const p1 = collectOneRingMessages(orDir, '慈珩', { sinceId: 1, probeCache });
    assert.equal(p1.messages.length, 0);
    assert.equal(Boolean(p1.cached), false);
    const p2 = collectOneRingMessages(orDir, '慈珩', { sinceId: 1, probeCache });
    assert.equal(p2.cached, true);

    const orDb2 = new Database(orDbPath);
    orDb2.prepare(`
      INSERT INTO messages(role, senderName, frontendSource, content, timestamp)
      VALUES ('user', '冬竹子', 'Vchat', '新消息', '2026-12-22 15:55:00')
    `).run();
    orDb2.close();
    const p3 = collectOneRingMessages(orDir, '慈珩', { sinceId: 1, probeCache });
    assert.equal(p3.messages.length, 1);
    assert.equal(p3.messages[0].content, '新消息');

    // 3. runMetabolism invokes pruneStaleRecords cleanly
    const dayMs = 24 * HOUR_MS;
    const oldAff = store.addAffect({ agentId: '慈珩', mood: '担心', reason: '早就过去了', now: now - 40 * dayMs });
    store.resolveAffect('慈珩', oldAff.id, { mode: 'resolved', now: now - 35 * dayMs });
    const oldReap = store.addAffect({ agentId: '慈珩', mood: '烦躁', reason: '已重评', now: now - 10 * dayMs });
    store.resolveAffect('慈珩', oldReap.id, { mode: 'reappraised', now: now - 9 * dayMs });
    const oldPill = store.addPill('慈珩', '旧药盒', 'user', now - 40 * dayMs);
    store.consumePills('慈珩', [oldPill.id], now - 35 * dayMs);
    const oldCont = store.scheduleLeisureContinuation({ agentId: '慈珩', topic: '旧续约', afterHours: 1, now: now - 40 * dayMs }).continuation;
    store.completeContinuation('慈珩', oldCont.id, now - 35 * dayMs);

    const mtb = runMetabolism(store, '慈珩', { now, autoApplyLowRisk: true });
    assert.equal(mtb.pruned.affectsArchived, 2);
    assert.equal(mtb.pruned.pillsDeleted, 1);
    assert.equal(mtb.pruned.continuationsDeleted, 1);

    // 5. Read-only getStatus & renderPreview do not insert phantom agent_meta rows
    const ref = createReflector({ store, clock: () => now, config: { enabled: false } });
    const lei = createLeisureEngine({ store, clock: () => now, config: { enabled: true } });
    ref.getStatus('幽灵角色');
    lei.getStatus('幽灵角色', now);
    assert.equal(store.getMeta('幽灵角色'), null);

    // 6. soonTimer re-arms across updateConfig
    store.scheduleLeisureContinuation({ agentId: '慈珩', topic: '半小时后去逛逛', afterHours: 0.5, now });
    lei.updateConfig({ shareEnabled: true });
    lei.stop();

    // 7. index.js updateRuntimeConfig reloads AGENTSOUL_REFLECT_MODEL live
    const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
    await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_REFLECT_ENABLED: 'false', AGENTSOUL_AUTO_IMPORT_LEGACY: 'false' });
    try {
      plugin.updateRuntimeConfig({ AGENTSOUL_REFLECT_MODEL: 'gemini-flash-test' });
      assert.equal(plugin.getReflector().getStatus('慈珩').model, 'gemini-flash-test');
      assert.equal(plugin.getStore().getMeta('幽灵预览角色'), null);
      plugin.renderPreview('幽灵预览角色', 'casual');
      assert.equal(plugin.getStore().getMeta('幽灵预览角色'), null);
    } finally {
      await plugin.shutdown();
    }

    // 8. Admin router uses read-only getMeta and closes fallbackStore once liveStore arrives
    let livePlugin = null;
    const app = express();
    app.use(express.json());
    app.use('/admin_api', createAgentSoulV8Router({
      dbPath: adminDbPath,
      agentDir: path.join(tmpDir, 'agents'),
      configEnvPath: path.join(tmpDir, 'config.env'),
      pluginManager: { getServiceModule: (name) => (name === 'AgentSoul' ? livePlugin : null) }
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const rOffline = await fetch(`http://127.0.0.1:${port}/admin_api/agent-soul-v8/agent/%E5%B9%BD%E7%81%B5%E8%AE%BF%E5%AE%A2`);
      const jOffline = await rOffline.json();
      assert.equal(jOffline.status, 'success');
      assert.equal(jOffline.live, false);

      const liveStore = openSoulDb(':memory:', { clock: () => now });
      livePlugin = { getStore: () => liveStore, getScheduler: () => null, getReflector: () => null, getLeisure: () => null };
      const rOnline = await fetch(`http://127.0.0.1:${port}/admin_api/agent-soul-v8/agent/%E5%B9%BD%E7%81%B5%E8%AE%BF%E5%AE%A2`);
      const jOnline = await rOnline.json();
      assert.equal(jOnline.status, 'success');
      assert.equal(jOnline.live, true);
      assert.equal(liveStore.getMeta('幽灵访客'), null);
      liveStore.close();
    } finally {
      server.close();
    }
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tool whitelist, protected manage.delete guard, concurrent pill lock, transient prompt rule, and manifest copy', async () => {
  const now = new Date(2026, 11, 22, 16, 30, 0).getTime();
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize(
    {
      AGENTSOUL_ENABLED_AGENTS: '慈珩',
      AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
      AGENTSOUL_REFLECT_ENABLED: 'false',
      AGENTSOUL_LEISURE_ENABLED: 'false',
      AGENTSOUL_PROACTIVE_ENABLED: 'false'
    },
    {
      contextBridge: {
        embedBatch: async (texts) => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return texts.map(() => [1, 0]);
        },
        cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1]
      }
    }
  );

  try {
    const store = plugin.getStore();

    // 1. processToolCall rejects unenabled member without creating agent_meta
    const denied = await plugin.processToolCall({ agentName: '未启用角色', command: 'remember', action: 'set', key: 'k', value: 'v' });
    assert.equal(denied.status, 'error');
    assert.equal(store.getMeta('未启用角色'), null);

    // 2. manage.delete cannot bypass protected fact / core_identity / boundary guardrails
    const protFact = store.setFact({
      agentId: '慈珩',
      category: 'fact',
      key: '核心约定',
      value: '不随便删除',
      isProtected: true,
      userConfirmed: true,
      now
    }).fact;
    const delBlocked = await plugin.processToolCall({
      agentName: '慈珩',
      command: 'manage',
      action: 'delete',
      table: 'user_facts',
      id: protFact.id
    });
    assert.equal(delBlocked.status, 'error');
    assert.equal(store.listFacts('慈珩', { now }).some((f) => f.id === protFact.id), true);

    // 3. Concurrent processMessages calls across async ContextBridge do not double-consume the same pill
    store.setFact({ agentId: '慈珩', category: 'fact', key: '旧口味', value: '爱喝苦黑咖啡', now });
    store.revokeFact('慈珩', { key: '旧口味', userConfirmed: true, now });
    store.addPill('慈珩', '今晚早点歇着呀', 'user', now);

    const makeMsgs = () => [
      { role: 'system', content: '这里是一段模拟召回的旧日记内容，提到昨天下午天气很好。\n{{AgentSoul::慈珩}}' },
      { role: 'user', content: '忙完啦，来聊聊天' }
    ];
    const [out1, out2] = await Promise.all([
      plugin.processMessages(makeMsgs(), {}),
      plugin.processMessages(makeMsgs(), {})
    ]);
    const hits = [getInjectedCombinedText(out1), getInjectedCombinedText(out2)].filter((txt) => txt.includes('今晚早点歇着呀')).length;
    assert.equal(hits, 1, 'single-turn pill must be consumed by only one concurrent turn');

    // 4. Reflector prompt includes temporaryHours rule & manifest accurately describes optional model calls
    const prompt = buildReflectPrompt({ agentId: '慈珩', currentState: {}, messages: [], diaries: [] });
    assert.match(prompt.systemPrompt, /temporaryHours/);
    assert.match(prompt.systemPrompt, /严禁将偶然情绪或短期状态固化为永久偏好/);

    const manifestPath = ['plugin-manifest.json', 'plugin-manifest.json.block']
      .map((name) => path.resolve(__dirname, '..', name))
      .find((candidate) => fs.existsSync(candidate));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.match(manifest.description, /默认零额外分析模型调用/);
  } finally {
    await plugin.shutdown();
  }
});

test('single-agent forced leisure override starts background lifecycle even when global leisure is disabled', async () => {
  const dayNow = new Date(2026, 11, 22, 16, 0, 0).getTime();
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => dayNow });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩,绮罗',
    AGENTSOUL_LEISURE_ENABLED: 'false',
    AGENTSOUL_LEISURE_FLOOR_ENABLED: 'true',
    AGENTSOUL_LEISURE_FLOOR_HOURS: '48',
    AGENTSOUL_PROACTIVE_ENABLED: 'false',
    AGENTSOUL_REFLECT_ENABLED: 'false'
  });

  const app = express();
  app.use(express.json());
  app.use('/admin_api', createAgentSoulV8Router({
    pluginManager: { getServiceModule: (name) => (name === 'AgentSoul' ? plugin : null) }
  }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  async function patchSettings(agentName, body) {
    const res = await fetch(`http://127.0.0.1:${port}/admin_api/agent-soul-v8/agent/${encodeURIComponent(agentName)}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return res.json();
  }

  try {
    const store = plugin.getStore();
    const leisure = plugin.getLeisure();
    store.ensureMeta('慈珩', dayNow - 72 * HOUR_MS);
    store.ensureMeta('绮罗', dayNow - 72 * HOUR_MS);
    store.markLeisureActivity('慈珩', dayNow - 72 * HOUR_MS);
    store.markLeisureActivity('绮罗', dayNow - 72 * HOUR_MS);

    // 1. Global disabled & no member override -> inactive
    assert.equal(leisure.getStatus().enabled, false);
    assert.equal(leisure.getStatus().anyEnabled, false);
    assert.equal(leisure.start(), false);
    assert.equal((await leisure.evaluateTick(dayNow)).status, 'disabled');

    // 2. Force-enable 慈珩 only via admin PATCH -> lifecycle starts and only 慈珩 is picked
    const onRes = await patchSettings('慈珩', { leisureEnabled: 1 });
    assert.equal(onRes.status, 'success');
    assert.equal(leisure.getStatus().enabled, false);
    assert.equal(leisure.getStatus().anyEnabled, true);
    const tickRes = await leisure.evaluateTick(dayNow);
    assert.equal(tickRes.status, 'ok');
    assert.equal(tickRes.picked, '慈珩');

    // 3. Revert 慈珩 back to inherit global -> returns to disabled
    const offRes = await patchSettings('慈珩', { leisureEnabled: -1 });
    assert.equal(offRes.status, 'success');
    assert.equal(leisure.getStatus().anyEnabled, false);
    assert.equal((await leisure.evaluateTick(dayNow)).status, 'disabled');
  } finally {
    server.close();
    await plugin.shutdown();
  }
});

test('new user zero-agent overview starts empty, shows card after onboard, and hides card after offboard without losing DB history', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-zero-'));
  const agentDir = path.join(tmpDir, 'Agent');
  const envPath = path.join(tmpDir, 'config.env');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '新成员.txt'), '# 新成员\n你好。\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, 'Aemeath.txt'), '# 官方示例\n', 'utf8');
  fs.writeFileSync(envPath, 'AGENTSOUL_ENABLED_AGENTS=\nAGENTSOUL_CONTEXT_BUDGET=1100\n', 'utf8');

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:' });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '', AGENTSOUL_LEISURE_ENABLED: 'false' });

  const app = express();
  app.use(express.json());
  app.use('/admin_api', createAgentSoulV8Router({
    pluginManager: { getServiceModule: (name) => (name === 'AgentSoul' ? plugin : null) },
    agentDir,
    configEnvPath: envPath
  }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  async function reqJson(method, urlPath, body) {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }

  try {
    // 1. Blank whitelist + unslotted files -> overview starts completely empty
    const ov0 = await reqJson('GET', '/admin_api/agent-soul-v8/overview');
    assert.equal(ov0.status, 'success');
    assert.deepEqual(ov0.agents, []);

    // 2. Onboard 新成员 -> appears on overview
    const ob = await reqJson('POST', '/admin_api/agent-soul-v8/onboard', { agentName: '新成员', insertSlot: true });
    assert.equal(ob.status, 'success');
    assert.equal(ob.slotInserted, true);
    const ov1 = await reqJson('GET', '/admin_api/agent-soul-v8/overview');
    assert.deepEqual(ov1.agents.map((a) => a.name), ['新成员']);

    // 3. Store a fact, then offboard -> card disappears & slot removed, DB history preserved
    const store = plugin.getStore();
    store.setFact({ agentId: '新成员', category: 'preference', key: '饮品', value: '温开水', source: 'test', userConfirmed: true });
    const off = await reqJson('POST', '/admin_api/agent-soul-v8/offboard', { agentName: '新成员', removeSlot: true });
    assert.equal(off.status, 'success');
    assert.equal(off.slotRemoved, true);
    assert.doesNotMatch(fs.readFileSync(path.join(agentDir, '新成员.txt'), 'utf8'), /\{\{AgentSoul/);

    const ov2 = await reqJson('GET', '/admin_api/agent-soul-v8/overview');
    assert.deepEqual(ov2.agents, []);
    assert.equal(store.listFacts('新成员').length, 1);
  } finally {
    server.close();
    await plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('countGlobalLeisureToday counts only automatic floor/continuation wakeups and excludes manual, autonomous, and error logs', async () => {
  let now = new Date(2026, 11, 22, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  let dispatcherMode = 'manual_self_record';

  const engine = createLeisureEngine({
    store,
    clock: () => now,
    availableToolsOverride: [],
    dispatcher: async ({ agentId }) => {
      if (dispatcherMode === 'manual_self_record') {
        await createSoulToolHandler({ store, clock: () => now }).processToolCall({
          agentName: agentId,
          command: 'leisure',
          action: 'record',
          mode: 'explore',
          summary: '手动试跑内自记一条'
        });
      } else if (dispatcherMode === 'floor_self_record') {
        store.recordLeisureRun({
          agentId,
          triggerKind: 'autonomous',
          mode: 'explore',
          summary: '自动唤醒内自记一条',
          status: 'explored',
          now
        });
      }
      return { status: 'success', result: 'ok' };
    },
    config: {
      enabled: true,
      floorEnabled: true,
      floorHours: 48,
      wakeCooldownHours: 24,
      maxDailyGlobal: 2,
      busyChatMinutes: 15,
      quietStart: '23:00',
      quietEnd: '08:30',
      shareEnabled: false
    }
  });

  try {
    store.ensureMeta('慈珩', now);
    store.ensureMeta('瑶序', now);

    // 1. Manual run that also records an autonomous log inside the same session -> 2 rows, 0 auto quota used
    const manual = await engine.runAgentLeisure('慈珩', { triggerKind: 'manual', force: true, now });
    assert.equal(manual.status, 'explored');
    assert.equal(store.listLeisureLogs('慈珩').length, 2);
    assert.equal(store.countGlobalLeisureToday(now), 0);
    const tickAfterManual = await engine.evaluateTick(now);
    assert.notEqual(tickAfterManual.status, 'global_daily_cap');

    // 2. Floor error log must not consume daily auto quota
    store.recordLeisureRun({
      agentId: '瑶序',
      triggerKind: 'floor',
      mode: 'rest',
      summary: '模拟唤醒失败',
      status: 'error',
      error: 'network_timeout',
      now
    });
    assert.equal(store.countGlobalLeisureToday(now), 0);

    // 3. Real floor wakeup that also writes an autonomous record -> counts as 1 (not 2)
    dispatcherMode = 'floor_self_record';
    const floorRun = await engine.runAgentLeisure('慈珩', { triggerKind: 'floor', force: true, now });
    assert.equal(floorRun.status, 'explored');
    assert.equal(store.countGlobalLeisureToday(now), 1);

    // 4. Continuation wakeup consumes the 2nd slot -> next tick hits global_daily_cap
    dispatcherMode = 'plain';
    const contRun = await engine.runAgentLeisure('瑶序', { triggerKind: 'continuation', force: true, now });
    assert.equal(contRun.status, 'rest');
    assert.equal(store.countGlobalLeisureToday(now), 2);
    const cappedTick = await engine.evaluateTick(now);
    assert.equal(cappedTick.status, 'global_daily_cap');
  } finally {
    store.close();
  }
});

test('admin manual leisure route hands off to background before proxy timeout and still persists completion', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-handoff-'));
  const agentDir = path.join(tmpDir, 'Agent');
  const envPath = path.join(tmpDir, 'config.env');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(envPath, 'AGENTSOUL_ENABLED_AGENTS=慈珩\nAGENTSOUL_LEISURE_ENABLED=true\n', 'utf8');

  let resolveDispatch;
  const dispatchStarted = new Promise((resolve) => {
    resolveDispatch = resolve;
  });

  const plugin = createAgentSoulPlugin({
    dbPath: ':memory:',
    leisureDispatcher: async () => {
      resolveDispatch();
      await new Promise((r) => setTimeout(r, 420));
      return { status: 'success', result: '后台慢慢做完了' };
    }
  });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_LEISURE_ENABLED: 'true' });

  const app = express();
  app.use(express.json());
  app.use('/admin_api', createAgentSoulV8Router({
    pluginInstance: plugin,
    agentDir,
    configEnvPath: envPath,
    manualInlineTimeoutMs: 220
  }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/admin_api/agent-soul-v8/agent/${encodeURIComponent('慈珩')}/leisure/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false, force: true })
    });
    const body = await res.json();
    assert.equal(body.status, 'success');
    assert.equal(body.resultStatus, 'running');
    assert.equal(body.background, true);

    await dispatchStarted;
    await new Promise((r) => setTimeout(r, 520));
    const logs = plugin.getStore().listLeisureLogs('慈珩', 5);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].trigger_kind, 'manual');
  } finally {
    server.close();
    await plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
