'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const { openSoulDb, SCHEMA_VERSION, MAX_PENDING_CONTINUATIONS } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { createScheduler } = require('../services/scheduler');
const { createLeisureEngine } = require('../services/leisure');
const { createReflector } = require('../services/reflector');
const { createSoulToolHandler } = require('../services/soul-tool');
const { createEventHooks } = require('../services/event-hooks');
const { createAgentSoulPlugin } = require('../index');
const { verifyCreateTopicRecord, executeManagedCreateTopic } = require('../services/proactive-delivery');
const createAgentSoulV8Router = require('../routes/admin');

test('A26+A27: zero-interest member keeps 3 concurrent bookmarks, blocks 4th cleanly, increments same-topic depth, blocks rename evasion, and backs off when busy', async () => {
  let now = new Date(2026, 11, 25, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  let dispatched = [];
  let evadeChecked = false;
  const engine = createLeisureEngine({
    store,
    clock: () => now,
    availableToolsOverride: ['AnySearch'],
    dispatcher: async ({ agentId, prompt, triggerKind }) => {
      dispatched.push({ agentId, prompt, triggerKind });
      // Inside a depth-2 run, attempt renaming topic to evade chain cap
      if (triggerKind === 'continuation' && prompt.includes('黑胶母盘刻录') && engine.getActiveContinuationDepth(agentId) >= 2) {
        const evade = await tool.processToolCall(
          { command: 'leisure', action: 'continue', topic: '换成新标题继续钻牛角尖', afterHours: 0.5 },
          { agentName: agentId }
        );
        assert.equal(evade.status, 'error');
        evadeChecked = true;
      }
      return { status: 'success', result: '看完了' };
    },
    config: { enabled: true, floorEnabled: true, floorHours: 48, busyChatMinutes: 15, maxDailyGlobal: 4 }
  });
  const tool = createSoulToolHandler({ store, leisure: engine, clock: () => now });

  try {
    assert.equal(MAX_PENDING_CONTINUATIONS, 3);
    assert.equal(store.listInterests('慈珩').length, 0);

    // 1. Add 3 distinct bookmarks without any registered interest — none overwrites another!
    const b1 = await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '黑胶母盘刻录', note: '想弄清沟槽如何记录声音', afterHours: 0.5 }, { agentName: '慈珩' });
    const b2 = await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '清蒸螃蟹去腥', note: '留着周末查', afterHours: 3 }, { agentName: '慈珩' });
    const b3 = await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '宋代曜变天目', note: '好奇釉色成因', afterHours: 4 }, { agentName: '慈珩' });
    assert.equal(b1.status, 'success');
    assert.equal(b2.status, 'success');
    assert.equal(b3.status, 'success');
    assert.equal(b1.result.continuation.chain_depth, 1);
    assert.equal(b2.result.continuation.chain_depth, 1);
    assert.equal(b3.result.continuation.chain_depth, 1);
    assert.equal(store.listPendingContinuations('慈珩').length, 3);

    // 2. 4th unrelated bookmark returns queue_full without dropping existing 3
    const b4 = await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '第四个无关念头', afterHours: 5 }, { agentName: '慈珩' });
    assert.equal(b4.status, 'error');
    assert.match(b4.error, /最多并存 3 条/);
    assert.equal(store.listPendingContinuations('慈珩').length, 3);

    // 3. Updating same topic before wake refines it without burning depth
    const b1Refine = await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '黑胶母盘刻录', note: '补充：顺便看看DMM金属母盘', afterHours: 0.5 }, { agentName: '慈珩' });
    assert.equal(b1Refine.status, 'success');
    assert.equal(b1Refine.result.updatedExisting, true);
    assert.equal(b1Refine.result.continuation.chain_depth, 1);
    assert.equal(store.listPendingContinuations('慈珩').length, 3);

    // 4. Advance past b1 due_at while user is chatting -> stays pending & soonTimer backs off >= 60s
    now += 40 * 60000;
    store.recordUserTurn('慈珩', now - 2 * 60000);
    engine.start();
    const busyTick = await engine.evaluateTick(now);
    assert.equal(busyTick.status, 'idle');
    assert.equal(store.listPendingContinuations('慈珩').length, 3);
    engine.notifyContinuationScheduled();
    assert.ok(engine.getStatus(null, now).lastSoonTimerDelayMs >= 60000, 'overdue waiting continuation must not loop at 1s');
    engine.stop();

    // 5. After busy_chat clears, continuation runs & recovers rich context (matching interest + draft work)
    store.addInterest({ agentId: '慈珩', topic: '黑胶母盘', question: '漆盘刻录原理', progressNote: '刚读完简介', nextStep: '对比DMM', now });
    store.addWork({ agentId: '慈珩', title: '黑胶母盘刻录笔记', stage: 'draft', originKind: 'original', contentText: '草稿开头', now });
    now += 20 * 60000;
    const run1 = await engine.evaluateTick(now);
    assert.equal(run1.status, 'ok');
    assert.equal(run1.triggerKind, 'continuation');
    assert.match(dispatched[0].prompt, /漆盘刻录原理/);
    assert.match(dispatched[0].prompt, /黑胶母盘刻录笔记/);

    // 6. Follow-up on SAME completed topic increments depth 1 -> 2; running depth-2 blocks rename evasion
    const b1Second = await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '黑胶母盘刻录', note: '再看一轮细节', afterHours: 0.5 }, { agentName: '慈珩' });
    assert.equal(b1Second.status, 'success');
    assert.equal(b1Second.result.continuation.chain_depth, 2);
    now += 40 * 60000;
    const run2 = await engine.evaluateTick(now);
    assert.equal(run2.status, 'ok');
    assert.equal(run2.triggerKind, 'continuation');
    assert.equal(evadeChecked, true, 'depth-2 rename evasion check must run and be blocked');
    // Unrelated b2 bookmark is still untouched and ready!
    assert.equal(store.listPendingContinuations('慈珩').some((c) => c.topic === '清蒸螃蟹去腥'), true);
  } finally {
    engine.stop();
    store.close();
  }
});

test('A29+A30+A31+A33: all 5 formal channels unify on CreateTopic with strict receipts, pre-flight gates, unknown block, and no blind true fallback', async () => {
  const day = new Date(2026, 11, 25, 14, 0, 0).getTime();
  const createdTopics = [];
  let topicBehavior = 'ok';
  const fakePluginManager = {
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return {
        async processToolCall({ agent_name, prompt }) {
          if (prompt.includes('EchoTrigger')) {
            return { status: 'success', result: '<<<[CREATE_TOPIC]>>>{"topic_name":"旧约定续聊","initial_message":"之前约好今天聊聊新电影，现在方便吗？"}<<<[END_CREATE_TOPIC]>>>' };
          }
          if (prompt.includes('ShareTrigger')) {
            return { status: 'success', result: '<<<[CREATE_TOPIC]>>>{"topic_name":"新完成的小诗","initial_message":"刚写完一首小诗给你看看"}<<<[END_CREATE_TOPIC]>>>' };
          }
          if (prompt.includes('SparkTrigger')) {
            return { status: 'success', result: '<<<[CREATE_TOPIC]>>>{"topic_name":"突然想到一个点子","initial_message":"刚刚想到一个有意思的念头"}<<<[END_CREATE_TOPIC]>>>' };
          }
          if (prompt.includes('HeartbeatTrigger')) {
            return { status: 'success', result: '<<<[CREATE_TOPIC]>>>{"topic_name":"来打个招呼","initial_message":"有阵子没聊啦，你那边一切都好吗"}<<<[END_CREATE_TOPIC]>>>' };
          }
          return { status: 'success', result: `普通回复未创建话题 (${agent_name})` };
        }
      };
    },
    async processToolCall(toolName, args) {
      assert.equal(toolName, 'TopicSponsor');
      assert.equal(args.command, 'CreateTopic');
      if (topicBehavior === 'timeout') throw new Error('request timed out');
      if (topicBehavior === 'definitive_fail') throw new Error('topic_name 不能为空');
      if (topicBehavior === 'missing_id') return { status: 'success', topic_name: args.topic_name };
      const topicId = `topic_${createdTopics.length + 1}`;
      createdTopics.push({ topicId, ...args });
      return { status: 'success', topic_id: topicId, topic_name: args.topic_name, agent_name: args.maid, tool_call_record_id: `tcr_ct_${createdTopics.length}` };
    }
  };

  // 1. Verify strict record validation rejects false positives (A31)
  assert.equal(verifyCreateTopicRecord({ toolName: 'AgentMessage', maid: '慈珩', success: true }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'VCPForum', maid: '慈珩', success: true }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'TopicSponsor', callerSignature: '慈珩', success: true, callContent: { command: 'ListRecentTopics', maid: '慈珩' }, returnContent: { topic_id: 'x' } }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'TopicSponsor', callerSignature: '慈珩', success: true, callContent: { command: 'ReplyToTopic', maid: '慈珩' }, returnContent: { topic_id: 'x' } }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'TopicSponsor', callerSignature: '慈珩', success: true, callContent: { command: 'CreateFlowlockTopic', maid: '慈珩' }, returnContent: { topic_id: 'x' } }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'TopicSponsor', callerSignature: '瑶序', success: true, callContent: { command: 'CreateTopic', maid: '瑶序' }, returnContent: { topic_id: 't99', agent_name: '瑶序' } }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'TopicSponsor', callerSignature: '慈珩', success: false, callContent: { command: 'CreateTopic', maid: '慈珩' }, returnContent: { topic_id: 't99' } }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'TopicSponsor', callerSignature: '慈珩', success: true, callContent: { command: 'CreateTopic', maid: '慈珩' }, returnContent: {} }, '慈珩').verified, false);
  assert.equal(verifyCreateTopicRecord({ toolName: 'TopicSponsor', callerSignature: '慈珩', success: true, callContent: { command: 'CreateTopic', maid: '慈珩' }, returnContent: { topic_id: 't_ok', agent_name: '慈珩' } }, '慈珩').verified, true);

  // 2. Real plugin flow covering Echo, Share, Spark, Heartbeat + managed leisure_share + pre-flight gates + busy_chat on scheduler
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => day, rng: () => 0.99 });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩,瑶序,绘璃,洛书',
    AGENTSOUL_PROACTIVE_ENABLED: 'true',
    AGENTSOUL_DAILY_GLOBAL_LIMIT: '10',
    AGENTSOUL_PROACTIVE_MAX_PER_TICK: '4',
    AGENTSOUL_AGENT_COOLDOWN_HOURS: '0',
    AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES: '15',
    AGENTSOUL_QUIET_START: '23:00',
    AGENTSOUL_QUIET_END: '08:30',
    AGENTSOUL_LEISURE_ENABLED: 'true',
    AGENTSOUL_LEISURE_SHARE_ENABLED: 'false'
  }, { pluginManager: fakePluginManager });

  try {
    const store = plugin.getStore();
    // Echo (慈珩)
    store.ensureMeta('慈珩', day - 5 * HOUR_MS);
    store.openThread({ agentId: '慈珩', title: '聊聊新电影', summary: '昨天约好午后聊', followUpAfterHours: 1, now: day - 2 * HOUR_MS });
    // Share (瑶序)
    store.ensureMeta('瑶序', day - 5 * HOUR_MS);
    const yWork = store.addWork({ agentId: '瑶序', title: '小诗完稿', stage: 'completed', originKind: 'original', contentText: '霜落庭前', now: day });
    // Spark (绘璃)
    store.ensureMeta('绘璃', day - 5 * HOUR_MS);
    plugin.getScheduler().queueSpark('绘璃', '新灵感');
    // Heartbeat (洛书) — test busy_chat avoidance first!
    store.recordUserTurn('洛书', day - 2 * 60000);

    const tick1 = await plugin.getScheduler().evaluateTick(day);
    assert.equal(tick1.actions.length, 3, '洛书 should be skipped due to busy_chat');
    assert.equal(tick1.actions.every((a) => a.status === 'sent' && a.topicId), true);
    assert.equal(createdTopics.length, 3);
    assert.ok(store.listWorks('瑶序', { includeWithdrawn: true }).find((w) => w.id === yWork.id).shared_at > 0);

    // Move 洛书 last_user_at back 25h so Heartbeat fires cleanly
    store.db.prepare('UPDATE agent_meta SET last_user_at = ? WHERE agent_id = ?').run(day - 25 * HOUR_MS, '洛书');
    const tick2 = await plugin.getScheduler().evaluateTick(day);
    assert.equal(tick2.actions.length, 1);
    assert.equal(tick2.actions[0].kind, 'heartbeat');
    assert.equal(tick2.actions[0].status, 'sent');
    assert.equal(createdTopics.length, 4);

    // Pre-flight block on leisure_share when leisure shareEnabled=false (A30)
    const blockedShare = await plugin.processToolCall(
      { command: 'share', source: 'leisure', title: '未授权分享', message: '想发出去' },
      { agentName: '慈珩' }
    );
    assert.equal(blockedShare.status, 'error');
    assert.equal(blockedShare.statusReason, 'leisure_share_disabled');
    assert.equal(createdTopics.length, 4, 'TopicSponsor must NOT be called when blocked');

    // Timeout marks unknown and blocks duplicate resend (A33)
    const wUnknown = store.addWork({ agentId: '慈珩', title: '结果未知作品', stage: 'completed', originKind: 'original', contentText: '正文', now: day });
    topicBehavior = 'timeout';
    const unkRes = await plugin.processToolCall(
      { command: 'share', title: '尝试分享', message: '正文内容', workId: wUnknown.id },
      { agentName: '慈珩' }
    );
    assert.equal(unkRes.status, 'error');
    assert.equal(unkRes.deliveryStatus, 'unknown');
    assert.equal(store.listWorks('慈珩', { includeWithdrawn: true }).find((w) => w.id === wUnknown.id).shared_at, null);
    assert.equal(store.hasUnresolvedProactiveForRef('慈珩', 'share', wUnknown.id), true);
    const dupRes = await plugin.processToolCall(
      { command: 'share', title: '盲目重试', message: '正文内容', workId: wUnknown.id },
      { agentName: '慈珩' }
    );
    assert.equal(dupRes.status, 'error');
    assert.equal(dupRes.statusReason, 'duplicate_or_unknown');

    // Definitive failure marks failed without marking work shared
    topicBehavior = 'definitive_fail';
    const failOutcome = await executeManagedCreateTopic({ pluginManager: fakePluginManager, agentId: '慈珩', topicName: '测试', initialMessage: '内容', clock: () => day });
    assert.equal(failOutcome.status, 'failed');
    topicBehavior = 'missing_id';
    const missOutcome = await executeManagedCreateTopic({ pluginManager: fakePluginManager, agentId: '慈珩', topicName: '测试', initialMessage: '内容', clock: () => day });
    assert.equal(missOutcome.status, 'unknown');
  } finally {
    await plugin.shutdown();
  }
});

test('A31 extra: queryRecords host contract works and plain text reply with disabled recordStore never fakes sent', async () => {
  const day = new Date(2026, 11, 25, 15, 0, 0).getTime();
  const fakePluginManager = {
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return { async processToolCall() { return { status: 'success', result: '我只是随便应了一声，没有建话题' }; } };
    }
  };
  const realShapeStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({
      status: 'success',
      records: [
        {
          id: 'tcr_host_1',
          toolName: 'TopicSponsor',
          callerSignature: '慈珩',
          sourceNode: 'TimeGrain',
          startedAt: new Date(day).toISOString(),
          success: true,
          status: 'success',
          callContent: { tool_name: 'TopicSponsor', arguments: { command: 'CreateTopic', maid: '慈珩', topic_name: '真实宿主回执' } },
          returnContent: { topic_id: 'topic_real_001', topic_name: '真实宿主回执', agent_name: '慈珩' }
        }
      ]
    })
  };

  // Without recordStore -> MUST NOT blindly return true!
  const pNoStore = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => day, rng: () => 0.99 });
  await pNoStore.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_PROACTIVE_ENABLED: 'true', AGENTSOUL_QUIET_START: '23:00', AGENTSOUL_QUIET_END: '08:30' }, { pluginManager: fakePluginManager });
  try {
    pNoStore.getStore().ensureMeta('慈珩', day - 10 * HOUR_MS);
    pNoStore.getStore().openThread({ agentId: '慈珩', title: '约定', followUpAfterHours: 0, now: day - HOUR_MS });
    const r = await pNoStore.getScheduler().evaluateTick(day);
    assert.equal(r.actions[0].status, 'skipped');
  } finally {
    await pNoStore.shutdown();
  }

  // With real queryRecords shape -> strictly verifies topic_id & marks sent!
  const pWithStore = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => day, rng: () => 0.99, toolCallRecordStore: realShapeStore });
  await pWithStore.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_PROACTIVE_ENABLED: 'true', AGENTSOUL_QUIET_START: '23:00', AGENTSOUL_QUIET_END: '08:30' }, { pluginManager: fakePluginManager });
  try {
    pWithStore.getStore().ensureMeta('慈珩', day - 10 * HOUR_MS);
    pWithStore.getStore().openThread({ agentId: '慈珩', title: '约定', followUpAfterHours: 0, now: day - HOUR_MS });
    const r = await pWithStore.getScheduler().evaluateTick(day);
    assert.equal(r.actions[0].status, 'sent');
    assert.equal(r.actions[0].topicId, 'topic_real_001');
  } finally {
    await pWithStore.shutdown();
  }
});

test('A11+A34+A35: work artifact verification, draft->completed transition fires once, private stays private, QuietSkip deferred unblocks on v2, mid-flight version mismatch guarded', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-p13-'));
  const now = new Date(2026, 11, 25, 16, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  let workEvents = 0;
  const hooks = {
    onWorkCreated: () => { workEvents += 1; }
  };
  const tool = createSoulToolHandler({ store, eventHooks: hooks, clock: () => now });

  try {
    // Pure title-only, missing path, 0-byte file -> verified=0, never fire onWorkCreated, never shareableOnly
    const emptyPath = path.join(tmpDir, 'empty.md');
    fs.writeFileSync(emptyPath, '');
    const wTitleOnly = (await tool.processToolCall({ command: 'interest', action: 'add_work', title: '纯标题空壳' }, { agentName: '慈珩' })).result.work;
    const wMissing = (await tool.processToolCall({ command: 'interest', action: 'add_work', title: '不存在的文件', artifactPath: path.join(tmpDir, 'gone.md') }, { agentName: '慈珩' })).result.work;
    const wZeroByte = (await tool.processToolCall({ command: 'interest', action: 'add_work', title: '空文件', artifactPath: emptyPath }, { agentName: '慈珩' })).result.work;
    assert.equal(wTitleOnly.verified, 0);
    assert.equal(wMissing.verified, 0);
    assert.equal(wZeroByte.verified, 0);
    assert.equal(workEvents, 0);
    assert.equal(store.listWorks('慈珩', { shareableOnly: true }).length, 0);

    // Draft -> Completed fires onWorkCreated EXACTLY once; subsequent title edit does NOT re-fire
    const draft = (await tool.processToolCall({ command: 'interest', action: 'add_work', title: '草稿诗', stage: 'draft', contentText: '起笔' }, { agentName: '慈珩' })).result.work;
    assert.equal(workEvents, 0);
    await tool.processToolCall({ command: 'interest', action: 'update_work', workId: draft.id, stage: 'completed', contentText: '成稿两句' }, { agentName: '慈珩' });
    assert.equal(workEvents, 1);
    await tool.processToolCall({ command: 'interest', action: 'update_work', workId: draft.id, title: '草稿诗（润色标题）' }, { agentName: '慈珩' });
    assert.equal(workEvents, 1);

    // Deleting real artifact file before share tick disqualifies it via reverifyWork
    const realFile = path.join(tmpDir, 'real.md');
    fs.writeFileSync(realFile, '有真实正文内容');
    const wFile = (await tool.processToolCall({ command: 'interest', action: 'add_work', title: '真实文件作品', artifactPath: realFile }, { agentName: '慈珩' })).result.work;
    assert.equal(wFile.verified, 1);
    fs.unlinkSync(realFile);
    const rechecked = store.reverifyWork('慈珩', wFile.id, now + 1000);
    assert.equal(rechecked.verified, 0);

    // Private work (shared_at = -1) excluded from shareableOnly until explicitly restored to normal
    const wPriv = (await tool.processToolCall({ command: 'interest', action: 'add_work', title: '私密手记', contentText: '只留给自己', sharePolicy: 'private' }, { agentName: '慈珩' })).result.work;
    assert.equal(wPriv.shared_at, -1);
    assert.equal(store.listWorks('慈珩', { shareableOnly: true }).some((w) => w.id === wPriv.id), false);

    // QuietSkip deferral stops nagging on v1; bumping to v2 makes eligible again; mid-flight version mismatch does not mark v2 shared
    store.withdrawWork('慈珩', draft.id, now);
    const wDef = (await tool.processToolCall({ command: 'interest', action: 'add_work', title: '暂缓分享作品', contentText: '第一版正文', version: 1 }, { agentName: '慈珩' })).result.work;
    const schedSkip = createScheduler({
      store,
      clock: () => now,
      rng: () => 0.99,
      dispatcher: async () => ({ status: 'skipped', delivered: false }),
      config: { enabled: true, maxDailyGlobal: 3, agentCooldownHours: 0, busyChatMinutes: 0 }
    });
    assert.equal((await schedSkip.evaluateTick(now)).actions[0].status, 'skipped');
    assert.equal((await schedSkip.evaluateTick(now + 1000, { dryRun: true })).actions.length, 0, 'v1 should not keep nagging after QuietSkip');

    store.updateWork('慈珩', wDef.id, { version: 2, contentText: '第二版修订正文' }, now + 2000);
    const v2Preview = await schedSkip.evaluateTick(now + 2000, { dryRun: true });
    assert.equal(v2Preview.actions.length, 1);
    assert.equal(v2Preview.actions[0].workVersion, 2);

    const staleMark = store.markWorkShared('慈珩', wDef.id, now + 3000, { expectedVersion: 1 });
    assert.equal(staleMark.marked, false);
    assert.equal(staleMark.reason, 'version_changed_mid_flight');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('A36+A37: baseline separated from actual wakes (does not block reflector), legacy labeled, 0 values preserved across runtime & admin, tick errors recover', async () => {
  let now = new Date(2026, 11, 25, 14, 0, 0).getTime();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-p12-'));
  const envPath = path.join(tmpDir, 'config.env');
  fs.writeFileSync(envPath, 'AGENTSOUL_ENABLED_AGENTS=慈珩\nAGENTSOUL_LEISURE_ENABLED=true\nAGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT=0\nAGENTSOUL_LEISURE_BUSY_CHAT_MINUTES=0\n', 'utf8');

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_LEISURE_ENABLED: 'true',
    AGENTSOUL_LEISURE_FLOOR_ENABLED: 'true',
    AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT: '0',
    AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES: '0',
    AGENTSOUL_AGENT_COOLDOWN_HOURS: '0'
  });

  const app = express();
  app.use(express.json());
  app.use('/admin_api', createAgentSoulV8Router({
    pluginInstance: plugin,
    configEnvPath: envPath
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const store = plugin.getStore();
    assert.equal(SCHEMA_VERSION, 4);
    // Zero values preserved at cold start and through admin overview!
    assert.equal(plugin.getLeisure().config.maxDailyGlobal, 0);
    assert.equal(plugin.getLeisure().config.busyChatMinutes, 0);
    assert.equal(plugin.getScheduler().config.agentCooldownHours, 0);

    // Update to non-zero then back to explicit 0 -> MUST NOT revert to default 2/15!
    plugin.updateRuntimeConfig({ AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT: '4', AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES: '20' });
    plugin.updateRuntimeConfig({ AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT: '0', AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES: '0' });
    assert.equal(plugin.getLeisure().config.maxDailyGlobal, 0);
    assert.equal(plugin.getLeisure().config.busyChatMinutes, 0);

    const ov = await (await fetch(`http://127.0.0.1:${port}/admin_api/agent-soul-v8/overview`)).json();
    assert.equal(ov.leisure.maxDailyGlobal, 0);
    assert.equal(ov.leisure.busyChatMinutes, 0);

    // Cold-start baseline initialization separates baseline from real wake and does NOT block reflector with leisure_settling!
    store.ensureMeta('慈珩', now);
    store.markLeisureBaseline('慈珩', now);
    const wakeInfo = store.getLeisureWakeSummary('慈珩');
    assert.equal(wakeInfo.wakeTimestampKind, 'baseline_only');
    assert.equal(wakeInfo.lastActualWakeAt, 0);
    assert.equal(wakeInfo.baselineInitializedAt, now);

    const reflector = createReflector({ store, clock: () => now, config: { enabled: true } });
    const refRes = await reflector.reflectAgent('慈珩', { reason: 'idle', force: false });
    assert.notEqual(refRes.reason, 'leisure_settling', 'baseline initialization must NOT look like an actual leisure wake');

    // Legacy row without baseline/actual wake log reports legacy_baseline_or_unverified
    store.ensureMeta('旧成员', now);
    store.markLeisureWake('旧成员', now - 24 * HOUR_MS);
    assert.equal(store.getLeisureWakeSummary('旧成员').wakeTimestampKind, 'legacy_baseline_or_unverified');

    // Error resilience: dispatcher throws -> recorded in lastError; next tick recovers!
    let shouldThrow = true;
    const flakySched = createScheduler({
      store,
      clock: () => now,
      rng: () => 0.99,
      dispatcher: async () => {
        if (shouldThrow) throw new Error('boom_network');
        return { status: 'sent', delivered: true, topicId: 't_recovered' };
      },
      config: { enabled: true, maxDailyGlobal: 3, agentCooldownHours: 0, busyChatMinutes: 0 }
    });
    store.openThread({ agentId: '慈珩', title: '故障测试1', followUpAfterHours: 0, now: now - HOUR_MS });
    const rErr = await flakySched.evaluateTick(now);
    assert.equal(rErr.actions[0].status, 'unknown');
    assert.match(flakySched.getStatus().lastError.message, /boom_network/);

    shouldThrow = false;
    store.openThread({ agentId: '慈珩', title: '恢复测试2', followUpAfterHours: 0, now: now - HOUR_MS });
    const rOk = await flakySched.evaluateTick(now + 1000);
    assert.equal(rOk.actions[0].status, 'sent');
    assert.equal(rOk.actions[0].topicId, 't_recovered');
  } finally {
    server.close();
    await plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
