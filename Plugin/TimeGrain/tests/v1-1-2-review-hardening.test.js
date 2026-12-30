'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { openSoulDb } = require('../store/db');
const { createScheduler } = require('../services/scheduler');
const { createSoulToolHandler } = require('../services/soul-tool');
const { executeManagedCreateTopic } = require('../services/proactive-delivery');
const { createReflector, collectRecentDiaries } = require('../services/reflector');
const { createTimeGrainPlugin } = require('../index');
const { HOUR_MS } = require('../core/affect');

test('REV-01: concurrent standalone share with two different titles only delivers once and consumes 1 quota slot', async () => {
  const now = new Date(2026, 11, 30, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  store.ensureMeta('星澜', now - 10 * HOUR_MS);
  try {
    const scheduler = createScheduler({
      store,
      clock: () => now,
      config: { enabled: true, maxDailyGlobal: 3, agentCooldownHours: 6, busyChatMinutes: 0, quietStart: '23:00', quietEnd: '07:00' }
    });
    let deliverCalls = 0;
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const tool = createSoulToolHandler({
      store,
      scheduler,
      clock: () => now,
      proactiveDeliverer: async ({ topicName }) => {
        deliverCalls += 1;
        await firstGate;
        return { status: 'sent', delivered: true, topicId: `top_${deliverCalls}`, topicName, recordId: `tcr_${deliverCalls}`, sentAt: now };
      }
    });

    const p1 = tool.processToolCall({ agentName: '星澜', command: 'share', title: '话题甲', message: '第一段正文' });
    const p2 = tool.processToolCall({ agentName: '星澜', command: 'share', title: '话题乙', message: '第二段正文' });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(deliverCalls, 1, 'concurrent standalone shares must invoke deliverer only once');
    assert.equal(r1.status, 'success');
    assert.equal(r2.status, 'error');
    assert.equal(store.countGlobalProactiveToday(now), 1, 'total quota consumed must be 1');
  } finally {
    store.close();
  }
});

test('REV-02: timeout reconciliation keeps unknown when candidate record has no initial_message and no matching runId', async () => {
  const now = Date.UTC(2026, 11, 30, 14, 0, 0);
  const mockRecordStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({
      records: [
        {
          id: 'tcr_bodyless_01',
          toolName: 'TopicSponsor',
          callerSignature: '星澜',
          startedAt: new Date(now).toISOString(),
          success: true,
          callContent: { arguments: { command: 'CreateTopic', maid: '星澜', topic_name: '今日问候' } },
          returnContent: { topic_id: 'topic_ambiguous_01', agent_name: '星澜' }
        }
      ]
    })
  };
  const mockPluginManager = {
    async processToolCall() {
      throw new Error('Request timed out waiting for VCPChat');
    }
  };

  const outcome = await executeManagedCreateTopic({
    pluginManager: mockPluginManager,
    toolCallRecordStore: mockRecordStore,
    agentId: '星澜',
    topicName: '今日问候',
    initialMessage: '今天天气不错，想聊聊近况',
    runId: 'pro_run_current',
    clock: () => now + 100
  });
  assert.equal(outcome.status, 'unknown', 'missing body without matching runId must stay unknown');
  assert.equal(outcome.delivered, false);
});

test('REV-03: structured CREATE_TOPIC rejects same-source record with conflicting runId and delivers current topic', async () => {
  const now = new Date(2026, 11, 30, 15, 0, 0).getTime();
  let deliverCalls = 0;
  let deliveredTitle = '';

  const mockRecordStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({
      records: [
        {
          id: 'tcr_other_run',
          toolName: 'TopicSponsor',
          callerSignature: '星澜',
          sourceNode: 'TimeGrain',
          startedAt: new Date(now).toISOString(),
          started_at_ms: now,
          success: true,
          callContent: {
            arguments: {
              command: 'CreateTopic',
              maid: '星澜',
              runId: 'pro_definitely_different_run',
              topic_name: '别轮的话题',
              initial_message: '别轮的正文'
            }
          },
          returnContent: { topic_id: 'other-topic', agent_name: '星澜' }
        }
      ]
    })
  };

  const fakePM = {
    getServiceModule(name) {
      if (name === 'AgentAssistant') {
        return {
          async processToolCall() {
            return '<<<[CREATE_TOPIC]>>>{"topic_name":"本轮新话题","initial_message":"本轮真实正文"}<<<[END_CREATE_TOPIC]>>>';
          }
        };
      }
      return null;
    }
  };

  const plugin = createTimeGrainPlugin({
    dbPath: ':memory:',
    clock: () => now,
    toolCallRecordStore: mockRecordStore,
    proactiveDeliverer: async ({ topicName }) => {
      deliverCalls += 1;
      deliveredTitle = topicName;
      return { status: 'sent', delivered: true, topicId: 'current-topic', topicName, recordId: 'tcr_cur_1', sentAt: now };
    }
  });
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜',
    TIMEGRAIN_PROACTIVE_ENABLED: 'true',
    TIMEGRAIN_QUIET_START: '23:00',
    TIMEGRAIN_QUIET_END: '07:00',
    TIMEGRAIN_DAILY_GLOBAL_LIMIT: '3',
    TIMEGRAIN_AGENT_COOLDOWN_HOURS: '1'
  }, { pluginManager: fakePM });

  try {
    // Seed an overdue follow-up thread to trigger echo wakeup
    const thr = (await plugin.processToolCall({
      agentName: '星澜',
      command: 'thread',
      action: 'open',
      kind: 'agreement',
      title: '本轮约定回响',
      summary: '核实回执归属'
    })).result;
    // Mark follow-up due in the past & user idle long enough
    plugin.getStore().db.prepare('UPDATE threads SET follow_up_after = ? WHERE id = ?').run(now - 60000, thr.id);
    plugin.getStore().db.prepare('UPDATE agent_meta SET last_user_at = ?, last_proactive_at = 0 WHERE agent_id = ?')
      .run(now - 2 * HOUR_MS, '星澜');

    const tick = await plugin.getScheduler().evaluateTick(now, { dryRun: false });
    assert.equal(tick.actions.length, 1);
    assert.equal(deliverCalls, 1, 'must reject conflicting runId record and invoke current deliverer');
    assert.equal(deliveredTitle, '本轮新话题');
    assert.equal(tick.actions[0].topicId, 'current-topic');
  } finally {
    await plugin.shutdown();
  }
});

test('REV-04: auto-probe makes finite progress past 72/73/96 consecutive tool-only messages and reflects on real message', async () => {
  for (const toolCount of [72, 73, 96]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `tg-rev04-${toolCount}-`));
    const orDir = path.join(tmpDir, 'onering');
    fs.mkdirSync(orDir, { recursive: true });
    let now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const orDb = new Database(path.join(orDir, '星澜.db'));
    orDb.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT, senderName TEXT, frontendSource TEXT, content TEXT, timestamp TEXT
      );
    `);
    const ins = orDb.prepare('INSERT INTO messages(role, senderName, frontendSource, content, timestamp) VALUES (?, ?, ?, ?, ?)');
    ins.run('user', '冬竹子', 'Vchat', '已处理过的旧消息', new Date(now - 2 * HOUR_MS).toISOString());
    for (let i = 0; i < toolCount; i++) {
      ins.run('assistant', '星澜', 'Vchat', '<<<[TOOL_REQUEST]>>>tool_name:「始」WebSearch「末」<<<[END_TOOL_REQUEST]>>>', new Date(now - 40 * 60000).toISOString());
    }
    ins.run('user', '冬竹子', 'Vchat', `穿过了${toolCount}条纯工具消息后的真实对话`, new Date(now - 30 * 60000).toISOString());
    orDb.close();

    const store = openSoulDb(':memory:', { clock: () => now });
    store.ensureMeta('星澜', now - 2 * HOUR_MS);
    store.db.prepare('UPDATE agent_meta SET last_reflect_msg_id = 1, last_user_at = ? WHERE agent_id = ?').run(now - 30 * 60000, '星澜');

    let llmCalls = 0;
    let sawRealMsg = false;
    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir: orDir,
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30, checkMinutes: 5, targetAgents: ['星澜'] },
      llmCaller: async ({ userPrompt }) => {
        llmCalls += 1;
        if (userPrompt.includes(`穿过了${toolCount}条纯工具消息后的真实对话`)) sawRealMsg = true;
        return JSON.stringify({ summary: '穿过工具消息完成复盘' });
      }
    });

    try {
      for (let tick = 0; tick < 8 && llmCalls === 0; tick++) {
        await reflector.tick();
        now += 5 * 60000;
      }
      assert.equal(llmCalls, 1, `toolCount=${toolCount} must reach LLM within finite ticks`);
      assert.equal(sawRealMsg, true, `toolCount=${toolCount} must not skip the real message`);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('REV-05: earliest empty diary file does not block subsequent valid diary in checkAndReflect', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rev05-'));
  const dnDir = path.join(tmpDir, 'dn', '星澜');
  fs.mkdirSync(dnDir, { recursive: true });
  const now = Date.UTC(2026, 11, 30, 13, 0, 0);
  const f1 = path.join(dnDir, '2026-12-30-01_empty.txt');
  const f2 = path.join(dnDir, '2026-12-30-02_valid.txt');
  fs.writeFileSync(f1, '   \n\t  ', 'utf8');
  fs.writeFileSync(f2, '第二篇有效日记：今天新学会了一首曲子', 'utf8');
  const t1 = Math.floor((now - 20 * 60000) / 1000);
  const t2 = Math.floor((now - 10 * 60000) / 1000);
  fs.utimesSync(f1, t1, t1);
  fs.utimesSync(f2, t2, t2);

  const store = openSoulDb(':memory:', { clock: () => now });
  store.ensureMeta('星澜', now - 2 * HOUR_MS);
  let llmCalls = 0;
  const reflector = createReflector({
    store,
    clock: () => now,
    projectRoot: tmpDir,
    oneRingDir: path.join(tmpDir, 'or'),
    dailyNoteRoot: path.join(tmpDir, 'dn'),
    agentDir: path.join(tmpDir, 'ag'),
    config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30, targetAgents: ['星澜'] },
    llmCaller: async ({ userPrompt }) => {
      llmCalls += 1;
      assert.match(userPrompt, /第二篇有效日记/);
      return JSON.stringify({ summary: '成功跳过首篇空日记' });
    }
  });

  try {
    await reflector.tick();
    assert.equal(llmCalls, 1, 'empty earliest diary must not block second valid diary');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REV-06: seven same-millisecond diaries a..f + Z paginate cleanly with zero missed or duplicate files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rev06-'));
  const dnDir = path.join(tmpDir, '星澜');
  fs.mkdirSync(dnDir, { recursive: true });
  const sameSec = Math.floor(Date.UTC(2026, 11, 30, 8, 0, 0) / 1000);
  const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt', 'Z.txt'];
  for (const name of names) {
    const p = path.join(dnDir, name);
    fs.writeFileSync(p, `内容 ${name}`, 'utf8');
    fs.utimesSync(p, sameSec, sameSec);
  }
  try {
    const page1 = collectRecentDiaries(tmpDir, '星澜', { sinceMs: 0, sinceFile: '', maxFiles: 6 });
    assert.equal(page1.diaries.length, 6);
    assert.equal(page1.hasMoreDiaries, true);

    const page2 = collectRecentDiaries(tmpDir, '星澜', {
      sinceMs: page1.lastConsumedMtimeMs,
      sinceFile: page1.lastConsumedFile,
      maxFiles: 6
    });
    assert.equal(page2.diaries.length, 1);
    assert.equal(page2.hasMoreDiaries, false);

    const union = [...page1.diaries.map((d) => d.fileName), ...page2.diaries.map((d) => d.fileName)];
    assert.equal(union.length, 7);
    assert.deepEqual(new Set(union), new Set(names));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REV-07: disabling proactive during first wakeup prevents waking second agent in same tick', async () => {
  const now = new Date(2026, 11, 30, 15, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    for (const name of ['星澜', '墨川']) {
      store.ensureMeta(name, now - 5 * HOUR_MS);
      store.db.prepare('UPDATE agent_meta SET last_user_at = ?, last_proactive_at = 0 WHERE agent_id = ?')
        .run(now - 2 * HOUR_MS, name);
      const thr = store.openThread({ agentId: name, kind: 'agreement', title: `${name}回响`, now: now - 3 * HOUR_MS });
      store.db.prepare('UPDATE threads SET follow_up_after = ? WHERE id = ?').run(now - 60000, thr.id);
    }

    const woken = [];
    let scheduler;
    scheduler = createScheduler({
      store,
      clock: () => now,
      config: { enabled: true, maxDailyGlobal: 3, maxPerTick: 2, agentCooldownHours: 1, busyChatMinutes: 0, quietStart: '23:00', quietEnd: '07:00' },
      dispatcher: async ({ agentId }) => {
        woken.push(agentId);
        // Disable proactive mid-tick while first agent is running
        scheduler.updateConfig({ enabled: false });
        return { status: 'skipped', delivered: false, reason: 'quiet_skip' };
      }
    });

    await scheduler.evaluateTick(now, { dryRun: false });
    assert.equal(woken.length, 1, 'second agent must NOT be woken once proactive is disabled mid-tick');
  } finally {
    store.close();
  }
});

test('REV-08: pausing agent while reflector LLM call is in flight freezes state without writing affects', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rev08-'));
  const dnDir = path.join(tmpDir, 'dn', '星澜');
  fs.mkdirSync(dnDir, { recursive: true });
  const now = Date.UTC(2026, 11, 30, 16, 0, 0);
  const f = path.join(dnDir, '2026-12-30-15_00_00.txt');
  fs.writeFileSync(f, '今天完成了一次大重构，很开心', 'utf8');
  const tSec = Math.floor((now - 10 * 60000) / 1000);
  fs.utimesSync(f, tSec, tSec);

  const store = openSoulDb(':memory:', { clock: () => now });
  store.ensureMeta('星澜', now - 2 * HOUR_MS);
  try {
    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir: path.join(tmpDir, 'or'),
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30, targetAgents: ['星澜'] },
      llmCaller: async () => {
        // Simulate user pausing agent mid-flight while model is thinking
        store.setPaused('星澜', true, now);
        return JSON.stringify({
          summary: '重构完成',
          affects: [{ mood: '愉悦', reason: '重构完成', intensity: 0.7 }]
        });
      }
    });

    const res = await reflector.reflectAgent('星澜', { reason: 'diary', force: false, dryRun: false });
    assert.equal(res.status, 'skipped');
    assert.equal(res.reason, 'paused_mid_flight');
    assert.equal(store.listAffects('星澜').length, 0, 'paused mid-flight must write 0 affects');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
