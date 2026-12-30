'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentSoulPlugin } = require('../index');
const { openSoulDb } = require('../store/db');
const { createScheduler, isInQuietHours } = require('../services/scheduler');
const { HOUR_MS } = require('../core/affect');

test('interests enforce max 3 active limit and works support versioning and withdrawal', () => {
  const store = openSoulDb(':memory:');
  try {
    assert.equal(store.addInterest({ agentId: '慈珩', topic: '兴趣1' }).status, 'created');
    assert.equal(store.addInterest({ agentId: '慈珩', topic: '兴趣2' }).status, 'created');
    const i3 = store.addInterest({ agentId: '慈珩', topic: '兴趣3' });
    assert.equal(i3.status, 'created');
    assert.equal(store.addInterest({ agentId: '慈珩', topic: '兴趣4' }).status, 'limit_reached');

    store.updateInterest('慈珩', i3.interest.id, { status: 'paused' });
    assert.equal(store.addInterest({ agentId: '慈珩', topic: '兴趣4' }).status, 'created');

    const w1 = store.addWork({
      agentId: '慈珩', title: '冬夜弦音小曲', kind: 'midi',
      artifactPath: 'works/tavern.mid', summary: '轻快八小节草稿'
    });
    assert.equal(store.listWorks('慈珩', { unsharedOnly: true }).length, 1);
    store.withdrawWork('慈珩', w1.id);
    assert.equal(store.listWorks('慈珩').length, 0);
  } finally {
    store.close();
  }
});

test('scheduler handles overnight quiet hours, echo/share/spark/heartbeat priority, global daily cap, dedup, and no_follow_up', async () => {
  const store = openSoulDb(':memory:');
  try {
    // Overnight quiet hours: 23:00 -> 08:30
    const night = new Date(2026, 11, 20, 23, 30, 0).getTime();
    const early = new Date(2026, 11, 21, 7, 45, 0).getTime();
    const day = new Date(2026, 11, 21, 14, 0, 0).getTime();
    assert.equal(isInQuietHours(night, '23:00', '08:30'), true);
    assert.equal(isInQuietHours(early, '23:00', '08:30'), true);
    assert.equal(isInQuietHours(day, '23:00', '08:30'), false);

    const dispatched = [];
    const scheduler = createScheduler({
      store,
      clock: () => day,
      rng: () => 0.99, // disable random spark unless queued
      dispatcher: async (item) => {
        dispatched.push(item);
        return true;
      },
      config: { enabled: true, maxDailyGlobal: 2, agentCooldownHours: 6, quietStart: '23:00', quietEnd: '08:30' }
    });

    // Agent 1 has due echo
    const echoThr = store.openThread({ agentId: '慈珩', title: '周末看电影', followUpAfterHours: 1, now: day - 2 * HOUR_MS });
    // Agent 2 has no_follow_up thread (must NOT trigger echo)
    const nfThr = store.openThread({ agentId: '瑶序', title: '旧讨论', followUpAfterHours: 1, now: day - 2 * HOUR_MS });
    store.setThreadStatus('瑶序', nfThr.id, 'no_follow_up', day - HOUR_MS);
    // Agent 2 has unshared work -> triggers share
    store.addWork({ agentId: '瑶序', title: 'VMP 插件小结', summary: '实测数据整理' });
    // Agent 3 has long silence -> triggers heartbeat
    store.recordUserTurn('绘璃', day - 30 * HOUR_MS);
    store.ensureMeta('慈珩', day - 2 * HOUR_MS);
    store.ensureMeta('瑶序', day - 2 * HOUR_MS);

    // During quiet hours -> blocked
    const qRes = await scheduler.evaluateTick(night);
    assert.equal(qRes.status, 'quiet_hours');
    assert.equal(dispatched.length, 0);

    // During daytime -> global cap 2 stops 3rd agent
    const dRes = await scheduler.evaluateTick(day);
    assert.equal(dRes.status, 'ok');
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0].kind, 'echo');
    assert.equal(dispatched[0].agentId, '慈珩');
    assert.equal(dispatched[0].refId, echoThr.id);
    assert.equal(dispatched[1].kind, 'share');
    assert.equal(dispatched[1].agentId, '瑶序');

    // Second tick same day -> global budget exhausted (no duplicate sends)
    const dRes2 = await scheduler.evaluateTick(day + 7 * HOUR_MS);
    assert.equal(dRes2.status, 'global_budget_exhausted');
    assert.equal(dispatched.length, 2);
  } finally {
    store.close();
  }
});

test('plugin dispatches proactive wakeups via VCP AgentAssistant with full agent_name and temporary_contact', async () => {
  const day = new Date(2026, 11, 21, 14, 0, 0).getTime();
  const wakeCalls = [];
  const fakePluginManager = {
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return {
        async processToolCall(args) {
          wakeCalls.push(args);
          return { status: 'success' };
        }
      };
    }
  };

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => day, rng: () => 0.99 });
  await plugin.initialize(
    {
      AGENTSOUL_ENABLED_AGENTS: '慈珩',
      AGENTSOUL_PROACTIVE_ENABLED: 'true',
      AGENTSOUL_QUIET_START: '23:00',
      AGENTSOUL_QUIET_END: '08:30',
      AGENTSOUL_TICK_MINUTES: '60'
    },
    { pluginManager: fakePluginManager }
  );

  try {
    const store = plugin.getStore();
    store.openThread({ agentId: '慈珩', title: '聊聊新歌', followUpAfterHours: 1, now: day - 2 * HOUR_MS });
    store.ensureMeta('慈珩', day - 2 * HOUR_MS);

    const res = await plugin.getScheduler().evaluateTick(day);
    assert.equal(res.status, 'ok');
    assert.equal(wakeCalls.length, 1);
    assert.equal(wakeCalls[0].agent_name, '慈珩');
    assert.equal(wakeCalls[0].maid, 'TimeGrain');
    assert.equal(wakeCalls[0].temporary_contact, 'true');
    assert.match(wakeCalls[0].prompt, /聊聊新歌/);
    assert.match(wakeCalls[0].prompt, /TopicSponsor/);
  } finally {
    await plugin.shutdown();
  }
});

test('scheduler maxPerTick limits wakes per tick and expireStaleProactive releases stale reserved slots', async () => {
  const day = new Date(2026, 11, 24, 9, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => day });
  const dispatched = [];
  try {
    // Seed a stale reserved entry from 2 hours ago -> must expire and stop blocking daily budget
    const stale = store.reserveProactive({
      agentId: '洛书',
      kind: 'echo',
      dedupKey: 'echo:洛书:stale',
      summary: '重启前残留预占',
      now: day - 2 * HOUR_MS
    });
    assert.equal(stale.reserved, true);
    assert.equal(store.expireStaleProactive(day), 1);
    assert.equal(store.countGlobalProactiveToday(day), 0);

    // Prepare 3 eligible agents with due echo threads
    for (const name of ['慈珩', '瑶序', '绘璃']) {
      store.ensureMeta(name, day - 2 * HOUR_MS);
      store.openThread({ agentId: name, title: `${name}的晨间回响`, followUpAfterHours: 1, now: day - 2 * HOUR_MS });
    }

    const scheduler = createScheduler({
      store,
      clock: () => day,
      rng: () => 0.99,
      dispatcher: async (item) => {
        dispatched.push(item);
        return true;
      },
      config: { enabled: true, maxDailyGlobal: 3, maxPerTick: 1, agentCooldownHours: 6, quietStart: '23:00', quietEnd: '08:30' }
    });

    // Tick 1 wakes only 1 agent even though daily cap is 3
    const t1 = await scheduler.evaluateTick(day);
    assert.equal(t1.status, 'ok');
    assert.equal(dispatched.length, 1);
    assert.equal(store.countGlobalProactiveToday(day), 1);

    // Tick 2 wakes the 2nd agent
    const t2 = await scheduler.evaluateTick(day + 30 * 60000);
    assert.equal(t2.status, 'ok');
    assert.equal(dispatched.length, 2);
    assert.equal(store.countGlobalProactiveToday(day), 2);
  } finally {
    store.close();
  }
});

test('openThread null followUp stays unscheduled, shared_event skips echo, and used dedup keys never block later candidates', async () => {
  const day = new Date(2026, 11, 24, 10, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => day });
  const dispatched = [];
  try {
    store.ensureMeta('慈珩', day - 10 * HOUR_MS);
    const tNull = store.openThread({ agentId: '慈珩', title: '未排期事项', followUpAfterHours: null, now: day - HOUR_MS });
    const tEmpty = store.openThread({ agentId: '慈珩', title: '空字符串事项', followUpAfterHours: '', now: day - HOUR_MS });
    const tShared = store.openThread({ agentId: '慈珩', kind: 'shared_event', title: '共同经历', followUpAfterHours: 0, now: day - HOUR_MS });
    assert.equal(tNull.follow_up_after, null);
    assert.equal(tEmpty.follow_up_after, null);
    assert.equal(tShared.follow_up_after, day - HOUR_MS);

    // Explicitly scheduled thread triggers echo once
    const tScheduled = store.openThread({ agentId: '慈珩', title: '明确预约', followUpAfterHours: 0, now: day - HOUR_MS });
    // Clear follow_up via updateThread with empty string
    const updated = store.updateThread('慈珩', tEmpty.id, { followUpAfterHours: '' }, day);
    assert.equal(updated.follow_up_after, null);

    // Also create a shareable completed work
    store.addWork({ agentId: '慈珩', title: '已完成诗作', stage: 'completed', originKind: 'original', contentText: '风起青萍' });

    const scheduler = createScheduler({
      store,
      clock: () => day,
      rng: () => 0.99,
      dispatcher: async (item) => {
        dispatched.push(item);
        return true;
      },
      config: { enabled: true, maxDailyGlobal: 3, maxPerTick: 1, agentCooldownHours: 6, quietStart: '23:00', quietEnd: '08:30' }
    });

    const first = await scheduler.evaluateTick(day);
    assert.equal(first.status, 'ok');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].kind, 'echo');
    assert.equal(dispatched[0].refId, tScheduled.id);

    // After cooldown, already-echoed open thread must NOT block the unshared work candidate
    const preview = await scheduler.evaluateTick(day + 7 * HOUR_MS, { dryRun: true });
    assert.equal(preview.actions.length, 1);
    assert.equal(preview.actions[0].kind, 'share');

    const second = await scheduler.evaluateTick(day + 7 * HOUR_MS);
    assert.equal(second.status, 'ok');
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1].kind, 'share');
  } finally {
    store.close();
  }
});

test('proactive dispatcher verifies real delivery tool calls when toolCallRecordStore is available', async () => {
  const day = new Date(2026, 11, 24, 14, 0, 0).getTime();
  let recordedTools = [];
  const fakeRecordStore = {
    query() {
      return {
        records: recordedTools.map((toolName) => ({
          id: `tcr_mock_${toolName}`,
          maid: '慈珩',
          callerSignature: '慈珩',
          toolName,
          sourceNode: 'TimeGrain',
          success: true,
          status: 'success',
          started_at_ms: day,
          callContent: { tool_name: toolName, arguments: { command: 'CreateTopic', maid: '慈珩', topic_name: '测试新话题' } },
          returnContent: { topic_id: `topic_${day}`, topic_name: '测试新话题', agent_name: '慈珩' }
        }))
      };
    }
  };
  const fakePluginManager = {
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return {
        async processToolCall() {
          return { status: 'success', result: '只是自言自语一句，没真发消息' };
        }
      };
    }
  };

  const plugin = createAgentSoulPlugin({
    dbPath: ':memory:',
    clock: () => day,
    rng: () => 0.99,
    toolCallRecordStore: fakeRecordStore
  });
  await plugin.initialize(
    { AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_PROACTIVE_ENABLED: 'true', AGENTSOUL_QUIET_START: '23:00', AGENTSOUL_QUIET_END: '08:30' },
    { pluginManager: fakePluginManager }
  );

  try {
    const store = plugin.getStore();
    store.ensureMeta('慈珩', day - 2 * HOUR_MS);
    const work = store.addWork({ agentId: '慈珩', title: '待分享笔记', stage: 'completed', originKind: 'original', contentText: '内容正文' });

    // No TopicSponsor call recorded -> skipped (NOT sent, work NOT marked shared)
    const r1 = await plugin.getScheduler().evaluateTick(day);
    assert.equal(r1.actions[0].status, 'skipped');
    assert.equal(store.listWorks('慈珩', { shareableOnly: true }).length, 1);

    // Prepare a second work and record TopicSponsor -> marked sent and shared
    store.addWork({ agentId: '慈珩', title: '第二篇笔记', stage: 'completed', originKind: 'original', contentText: '第二篇正文' });
    store.setPaused('慈珩', false, day);
    recordedTools = ['TopicSponsor'];
    const r2 = await plugin.getScheduler().evaluateTick(day + 7 * HOUR_MS);
    assert.equal(r2.actions.length, 1);
    assert.equal(r2.actions[0].status, 'sent');
    assert.ok(r2.actions[0].refId !== work.id);
  } finally {
    await plugin.shutdown();
  }
});
