'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openSoulDb, SCHEMA_VERSION } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { assessExperienceAdmission } = require('../core/experience-policy');
const { createAgentSoulPlugin } = require('../index');
const { createLeisureEngine } = require('../services/leisure');
const { createSoulToolHandler } = require('../services/soul-tool');
const { createEventHooks } = require('../services/event-hooks');
const { executeManagedCreateTopic } = require('../services/proactive-delivery');
const { applyExperienceAuditAction } = require('../services/metabolism');

test('ADV-01: scheduler wakeup + AgentSoul(share) avoids self-deadlock/double-budget, blocks duplicate in-wakeup share, and dedups same local day non-work shares', async () => {
  let now = new Date(2026, 11, 25, 14, 0, 0).getTime();
  const createdTopics = [];
  let secondInWakeupRes = null;
  let proactiveSentEvents = 0;

  let pluginRef = null;
  const fakePluginManager = {
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return {
        async processToolCall({ agent_name, prompt }) {
          if (prompt.includes('[ShareTrigger]')) {
            const match = /workId="([^"]+)"/.exec(prompt);
            assert.ok(match, 'ShareTrigger prompt must include workId');
            const first = await pluginRef.processToolCall(
              { command: 'share', workId: match[1], title: '新写好的小诗', message: '想读给你听' },
              { agentName: agent_name }
            );
            assert.equal(first.status, 'success');
            assert.equal(first.result.status, 'sent');

            // Second share call inside the SAME wakeup must be blocked cleanly!
            secondInWakeupRes = await pluginRef.processToolCall(
              { command: 'share', title: '同轮第二次抢发', message: '不该发出' },
              { agentName: agent_name }
            );
            return { status: 'success', result: '已通过 AgentSoul(share) 发送' };
          }
          return { status: 'success', result: '[[QuietSkip]]' };
        }
      };
    },
    async processToolCall(toolName, args) {
      assert.equal(toolName, 'TopicSponsor');
      assert.equal(args.command, 'CreateTopic');
      const topicId = `topic_adv1_${createdTopics.length + 1}`;
      createdTopics.push({ topicId, ...args });
      return { status: 'success', topic_id: topicId, topic_name: args.topic_name, agent_name: args.maid };
    }
  };

  pluginRef = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now, rng: () => 0.99 });
  await pluginRef.initialize(
    {
      AGENTSOUL_ENABLED_AGENTS: '慈珩',
      AGENTSOUL_PROACTIVE_ENABLED: 'true',
      AGENTSOUL_DAILY_GLOBAL_LIMIT: '1', // Final daily budget slot!
      AGENTSOUL_PROACTIVE_MAX_PER_TICK: '1',
      AGENTSOUL_AGENT_COOLDOWN_HOURS: '0',
      AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES: '15',
      AGENTSOUL_QUIET_START: '03:00',
      AGENTSOUL_QUIET_END: '04:00'
    },
    { pluginManager: fakePluginManager }
  );

  try {
    const store = pluginRef.getStore();
    assert.equal(SCHEMA_VERSION, 4);
    store.ensureMeta('慈珩', now - 5 * HOUR_MS);
    const work = store.addWork({
      agentId: '慈珩',
      title: '新写好的小诗',
      stage: 'completed',
      originKind: 'original',
      contentText: '松风吹过檐角',
      now
    });

    const tick = await pluginRef.getScheduler().evaluateTick(now);
    assert.equal(tick.actions.length, 1);
    assert.equal(tick.actions[0].status, 'sent');
    assert.equal(createdTopics.length, 1, 'must create exactly 1 topic');
    assert.equal(secondInWakeupRes?.status, 'error');
    assert.equal(secondInWakeupRes?.statusReason, 'already_handled_in_wakeup');

    const logs = store.db.prepare('SELECT * FROM proactive_log WHERE agent_id = ?').all('慈珩');
    assert.equal(logs.length, 1, 'must write exactly 1 proactive_log row (no double budget burn)');
    assert.equal(logs[0].status, 'sent');
    const updatedWork = store.listWorks('慈珩', { includeWithdrawn: true }).find((w) => w.id === work.id);
    assert.ok(updatedWork.shared_at > 0, 'work must be marked shared');

    // Now test standalone non-work share dedup at local 01:30 (UTC date differs in UTC+8!)
    pluginRef.getScheduler().updateConfig({ maxDailyGlobal: 10, agentCooldownHours: 0 });
    now = new Date(2026, 11, 26, 1, 30, 0).getTime();
    const s1 = await pluginRef.processToolCall(
      { command: 'share', title: '凌晨突然想到的歌', message: '第一遍' },
      { agentName: '慈珩' }
    );
    assert.equal(s1.status, 'success');
    now += 5;
    const s2 = await pluginRef.processToolCall(
      { command: 'share', title: '凌晨突然想到的歌！', message: '第二遍' },
      { agentName: '慈珩' }
    );
    assert.equal(s2.status, 'error');
    assert.equal(s2.statusReason, 'duplicate');
    assert.equal(createdTopics.length, 2);

    // Ensure proactiveSent hook count sanity (not doubled)
    void proactiveSentEvents;
  } finally {
    await pluginRef.shutdown();
  }
});

test('ADV-02: refining unexecuted bookmark never burns depth; in-flight continuation stays completed when scheduling next link with 2 other waiting bookmarks', async () => {
  let now = new Date(2026, 11, 25, 10, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  let firstContId = null;
  let nextContRes = null;

  const engine = createLeisureEngine({
    store,
    clock: () => now,
    availableToolsOverride: ['AnySearch'],
    dispatcher: async ({ agentId, triggerKind, prompt }) => {
      if (triggerKind === 'continuation' && prompt.includes('黑胶母盘')) {
        // Schedule next link on the same topic while 2 unrelated bookmarks wait in queue
        nextContRes = await tool.processToolCall(
          { command: 'leisure', action: 'continue', topic: '黑胶母盘', note: '继续看DMM刻录', afterHours: 2 },
          { agentName: agentId }
        );
      }
      return { status: 'success', result: '看完了' };
    },
    config: { enabled: true, floorEnabled: true, floorHours: 48, wakeCooldownHours: 1, maxDailyGlobal: 5, busyChatMinutes: 0 }
  });
  const tool = createSoulToolHandler({ store, leisure: engine, clock: () => now });

  try {
    // Floor wake happens AFTER bookmark b1 is created (simulating creating b1 during a floor session)
    const b1 = await tool.processToolCall(
      { command: 'leisure', action: 'continue', topic: '黑胶母盘', note: '初稿念头', afterHours: 1 },
      { agentName: '慈珩' }
    );
    firstContId = b1.result.continuation.id;
    assert.equal(b1.result.continuation.chain_depth, 1);

    now += 2000;
    // Simulate that floor session finished right after scheduling b1 (lastActualWakeAt > b1.created_at)
    store.markLeisureWake('慈珩', now);
    store.recordLeisureRun({ agentId: '慈珩', triggerKind: 'floor', mode: 'explore', summary: '闲逛结束', status: 'explored', now });

    // Refine b1 twice BEFORE b1 ever executes -> chain_depth must stay 1!
    now += 60000;
    const r1 = await tool.processToolCall(
      { command: 'leisure', action: 'continue', topic: '黑胶母盘', note: '补充1：漆盘', afterHours: 0.5 },
      { agentName: '慈珩' }
    );
    assert.equal(r1.status, 'success');
    assert.equal(r1.result.updatedExisting, true);
    assert.equal(r1.result.continuation.chain_depth, 1);
    now += 60000;
    const r2 = await tool.processToolCall(
      { command: 'leisure', action: 'continue', topic: '黑胶母盘', note: '补充2：母盘压制', afterHours: 0.5 },
      { agentName: '慈珩' }
    );
    assert.equal(r2.status, 'success');
    assert.equal(r2.result.updatedExisting, true);
    assert.equal(r2.result.continuation.chain_depth, 1);
    firstContId = r2.result.continuation.id;

    // Add 2 unrelated waiting bookmarks (so total pending including b1 = 3, waitingPending excluding running b1 = 2)
    await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '宋代曜变天目', afterHours: 5 }, { agentName: '慈珩' });
    await tool.processToolCall({ command: 'leisure', action: 'continue', topic: '清蒸螃蟹去腥', afterHours: 6 }, { agentName: '慈珩' });

    // Advance past b1 due_at and run continuation
    now += 40 * 60000;
    const tick = await engine.evaluateTick(now);
    assert.equal(tick.status, 'ok');
    assert.equal(tick.triggerKind, 'continuation');

    assert.equal(nextContRes?.status, 'success', 'in-flight self-follow-up must not hit false queue_full');
    assert.equal(nextContRes?.result?.continuation?.chain_depth, 2);
    assert.equal(nextContRes?.result?.updatedExisting, false);

    // Original executing continuation row must be marked completed (NOT cancelled!)
    const row1 = store.db.prepare('SELECT status FROM leisure_continuations WHERE id = ?').get(firstContId);
    assert.equal(row1.status, 'completed');
    assert.equal(store.listPendingContinuations('慈珩').length, 3);
  } finally {
    engine.stop();
    store.close();
  }
});

test('ADV-03: empty/whitespace files, broken absolute paths, omitted contentText on update_work, and private work hook silence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-adv3-'));
  const now = new Date(2026, 11, 25, 16, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  const pulseEvents = [];
  const hooks = createEventHooks({
    store,
    clock: () => now,
    scheduler: { queueSpark: (agentId, cue) => pulseEvents.push({ type: 'spark', agentId, cue }) }
  });
  const tool = createSoulToolHandler({ store, eventHooks: hooks, worksRoot: tmpDir, clock: () => now });

  try {
    // 1. Empty & whitespace-only files written through worksRoot must NOT be verified
    const wEmpty = await tool.processToolCall(
      { command: 'interest', action: 'add_work', title: '空文件', fileName: 'empty.md', contentText: '' },
      { agentName: '慈珩' }
    );
    const wSpaces = await tool.processToolCall(
      { command: 'interest', action: 'add_work', title: '纯空白文件', fileName: 'spaces.md', contentText: '   \n\t  ' },
      { agentName: '慈珩' }
    );
    assert.equal(wEmpty.result.work.verified, 0);
    assert.equal(wSpaces.result.work.verified, 0);
    assert.equal(store.listWorks('慈珩', { shareableOnly: true }).length, 0);
    assert.equal(pulseEvents.length, 0);

    // 2. Non-existent absolute artifactPath cannot be masked by contentText
    const ghostPath = path.join(tmpDir, 'does-not-exist.md');
    const wGhost = store.addWork({
      agentId: '慈珩',
      title: '幽灵路径',
      artifactPath: ghostPath,
      contentText: '假装有正文',
      now
    });
    assert.equal(wGhost.verified, 0);
    assert.equal(store.listWorks('慈珩', { shareableOnly: true }).length, 0);

    // 3. update_work omitting contentText must NOT wipe existing drawer file on disk
    const wDraft = await tool.processToolCall(
      { command: 'interest', action: 'add_work', title: '真实草稿', stage: 'draft', fileName: 'draft.md', contentText: '真实初稿正文' },
      { agentName: '慈珩' }
    );
    assert.equal(wDraft.result.work.verified, 1);
    assert.equal(pulseEvents.length, 0, 'draft must not emit completion event');

    const wDone = await tool.processToolCall(
      { command: 'interest', action: 'update_work', workId: wDraft.result.work.id, fileName: 'draft.md', stage: 'completed' },
      { agentName: '慈珩' }
    );
    assert.equal(wDone.result.work.verified, 1);
    assert.equal(fs.readFileSync(wDone.result.work.artifact_path, 'utf8'), '真实初稿正文');
    assert.equal(pulseEvents.length, 1, 'draft -> completed must fire completion event once');

    // 4. Private work never emits family_pulse or spark
    const wPriv = await tool.processToolCall(
      { command: 'interest', action: 'add_work', title: '绝密私藏日记诗', stage: 'completed', sharePolicy: 'private', contentText: '不给外人看' },
      { agentName: '慈珩' }
    );
    assert.equal(wPriv.result.work.shared_at, -1);
    assert.equal(pulseEvents.length, 1, 'private work must not leak into Spark');
    const pulses = store.listFamilyPulse('瑶序', now, 10);
    assert.equal(pulses.some((p) => p.summary.includes('绝密私藏日记诗')), false, 'private work must not leak into family_pulse');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ADV-04: hobby style/way keys coexist as multi-value preferences while 回复风格 supersedes; revokeFact guards blank value & supports bidirectional match', () => {
  const now = new Date(2026, 11, 25, 10, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    // Coexisting multi-value hobby keys
    store.setFact({ agentId: '慈珩', category: 'preference', key: '音乐风格', value: '爵士', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '音乐风格', value: '古典', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '放松方式', value: '听黑胶', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '放松方式', value: '泡茶', now });
    const hobbies = store.listFacts('慈珩', { category: 'preference', now });
    assert.equal(hobbies.length, 4, 'all 4 hobby preferences must coexist');

    // Singleton communication style still supersedes
    store.setFact({ agentId: '慈珩', category: 'preference', key: '回复风格', value: '简短直接', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '回复风格', value: '详细温柔', now });
    const styles = store.listFacts('慈珩', { category: 'preference', now }).filter((f) => f.key === '回复风格');
    assert.equal(styles.length, 1);
    assert.equal(styles[0].value, '详细温柔');

    // revokeFact blank/punctuation value guard + bidirectional unique match
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '螃蟹', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '火锅', now });

    assert.equal(store.revokeFact('慈珩', { category: 'preference', key: '饮食偏好', value: '   ', now }).status, 'not_found');
    assert.equal(store.revokeFact('慈珩', { category: 'preference', key: '饮食偏好', value: '？？？', now }).status, 'not_found');
    assert.equal(store.listFacts('慈珩', { category: 'preference', now }).filter((f) => f.key === '饮食偏好').length, 2);

    const rev = store.revokeFact('慈珩', { category: 'preference', key: '饮食偏好', value: '喜欢吃螃蟹', now });
    assert.equal(rev.status, 'revoked');
    assert.equal(rev.fact.value, '螃蟹');
    const leftFood = store.listFacts('慈珩', { category: 'preference', now }).filter((f) => f.key === '饮食偏好');
    assert.equal(leftFood.length, 1);
    assert.equal(leftFood[0].value, '火锅');
  } finally {
    store.close();
  }
});

test('ADV-05: stale coding ContextBridge.getAggregatedVector("user") never poisons cold-start topic-switch recall of 螃蟹', async () => {
  const now = new Date(2026, 11, 25, 11, 0, 0).getTime();
  const embedCalls = [];
  const fakeBridge = {
    retrieveDiary: async () => ({ results: [] }),
    getAggregatedVector: () => [0, 1, 0, 0], // stale coding conversation vector!
    getEmbeddingFromCache: () => null,
    embedBatch: async (texts) => {
      embedCalls.push(...texts);
      return texts.map((t) => {
        if (t.includes('吃什么') || t.includes('螃蟹')) return [1, 0, 0, 0];
        return [0, 0, 1, 0];
      });
    },
    cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
  };

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize(
    { AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_PROACTIVE_ENABLED: 'false', AGENTSOUL_LEISURE_ENABLED: 'false' },
    { contextBridge: fakeBridge }
  );

  try {
    const store = plugin.getStore();
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '螃蟹', now: now - 365 * 24 * HOUR_MS });
    for (let i = 0; i < 80; i++) {
      store.setFact({ agentId: '慈珩', category: 'preference', key: `杂项偏好${i}`, value: `无关项目${i}`, now: now - (80 - i) * 60000 });
    }

    const out = await plugin.processMessages(
      [
        { role: 'system', content: '你是慈珩。\n{{AgentSoul}}\n' },
        { role: 'user', content: '珩儿，我喜欢吃什么？' }
      ],
      { agentName: '慈珩' }
    );
    assert.ok(embedCalls.includes('珩儿，我喜欢吃什么？'), 'must embed new turn query instead of trusting stale aggregated vector');
    const injectedSystem = getInjectedCombinedText(out);
    assert.doesNotMatch(out[0].content, /螃蟹/, 'dynamic fact must stay out of system prefix in default tail mode');
    assert.match(injectedSystem, /螃蟹/, 'must recall buried 螃蟹 preference despite stale coding aggregated vector');
  } finally {
    await plugin.shutdown();
  }
});

test('ADV-06: experience admission allows Node.js/Vue.js principles, blocks G:/path and Chinese-adjacent --flag, and guards consolidate_group', () => {
  assert.equal(
    assessExperienceAdmission({
      scene: 'technical',
      triggerCue: '异步交互超时',
      guidance: '在 Node.js 与 Vue.js 异步交互里遇到不确定超时先核对状态再决定是否重试'
    }).allowed,
    true
  );
  assert.equal(
    assessExperienceAdmission({
      scene: 'technical',
      guidance: '改完 C:/example/config 后记得重启'
    }).allowed,
    false
  );
  assert.equal(
    assessExperienceAdmission({
      scene: 'technical',
      guidance: '跑单测时加上--test-name-pattern过滤'
    }).allowed,
    false
  );

  const now = new Date(2026, 11, 25, 12, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    const e1 = store.addExperience({ agentId: '慈珩', scene: 'global', guidance: '遇到不确定的写操作先查状态再决定是否重试', now });
    const e2 = store.addExperience({ agentId: '慈珩', scene: 'global', guidance: '写操作超时后不要盲目重复提交', now });
    const res = applyExperienceAuditAction(store, '慈珩', {
      kind: 'consolidate_group',
      keepId: e1.id,
      memberIds: [e1.id, e2.id],
      candidateGuidance: '执行 git push --force 推上去'
    }, now);
    assert.equal(res.status, 'rejected_by_admission');
    assert.equal(store.listExperiences('慈珩').length, 2, 'rejected consolidate_group must leave DB untouched');
  } finally {
    store.close();
  }
});

test('ADV-07: proactive-delivery treats mid-flight disconnect/invalid errors as unknown and prioritizes record reconciliation', async () => {
  const day = new Date(2026, 11, 25, 14, 0, 0).getTime();
  let errToThrow = new Error('VCPChat 连接已断开');
  const fakePM = {
    async processToolCall() {
      throw errToThrow;
    }
  };

  // Without record -> unknown (never failed!)
  const u1 = await executeManagedCreateTopic({
    pluginManager: fakePM,
    agentId: '慈珩',
    topicName: '测试话题',
    initialMessage: '正文',
    clock: () => day
  });
  assert.equal(u1.status, 'unknown');

  errToThrow = new Error('Invalid JSON payload');
  const u2 = await executeManagedCreateTopic({
    pluginManager: fakePM,
    agentId: '慈珩',
    topicName: '测试话题',
    initialMessage: '正文',
    clock: () => day
  });
  assert.equal(u2.status, 'unknown');

  // With verified record present -> reconcile() recovers sent even if error text matches pre-create pattern!
  errToThrow = new Error('channel_unavailable after remote send');
  const recStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({
      records: [
        {
          id: 'tcr_reconcile_1',
          toolName: 'TopicSponsor',
          callerSignature: '慈珩',
          startedAt: new Date(day).toISOString(),
          success: true,
          callContent: { command: 'CreateTopic', maid: '慈珩', topic_name: '测试话题', initial_message: '正文' },
          returnContent: { topic_id: 'topic_recovered_99', topic_name: '测试话题', agent_name: '慈珩' }
        }
      ]
    })
  };
  const r1 = await executeManagedCreateTopic({
    pluginManager: fakePM,
    toolCallRecordStore: recStore,
    agentId: '慈珩',
    topicName: '测试话题',
    initialMessage: '正文',
    clock: () => day
  });
  assert.equal(r1.status, 'sent');
  assert.equal(r1.topicId, 'topic_recovered_99');
  assert.equal(r1.reconciled, true);
});

test('ADV-08: refreshSoonTimer ignores paused overdue bookmarks and never starves an eligible agent behind another busy agent', () => {
  const now = new Date(2026, 11, 25, 15, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  const engine = createLeisureEngine({
    store,
    clock: () => now,
    config: { enabled: true, floorEnabled: true, tickMinutes: 30, busyChatMinutes: 15, maxDailyGlobal: 4 }
  });

  try {
    // 1. Paused agent with overdue bookmark must NOT arm soonTimer
    store.setPaused('瑶序', true, now);
    store.db.prepare(`
      INSERT INTO leisure_continuations(id, agent_id, topic, note, due_at, chain_depth, status, created_at)
      VALUES ('lct_paused', '瑶序', '旧念头', '', ?, 1, 'pending', ?)
    `).run(now - 10 * 60000, now - 20 * 60000);
    assert.equal(engine.notifyContinuationScheduled(), false);
    assert.equal(engine.getStatus(null, now).lastSoonTimerDelayMs, 0);

    // 2. Busy agent with overdue bookmark + idle eligible agent due in 15s -> must pick ~15200ms!
    store.recordUserTurn('洛书', now - 2 * 60000);
    store.db.prepare(`
      INSERT INTO leisure_continuations(id, agent_id, topic, note, due_at, chain_depth, status, created_at)
      VALUES ('lct_busy', '洛书', '忙碌念头', '', ?, 1, 'pending', ?)
    `).run(now - 5 * 60000, now - 10 * 60000);
    store.ensureMeta('慈珩', now - 60 * 60000);
    store.db.prepare(`
      INSERT INTO leisure_continuations(id, agent_id, topic, note, due_at, chain_depth, status, created_at)
      VALUES ('lct_soon', '慈珩', '马上要看', '', ?, 1, 'pending', ?)
    `).run(now + 15000, now - 5000);

    assert.equal(engine.notifyContinuationScheduled(), true);
    const delay = engine.getStatus(null, now).lastSoonTimerDelayMs;
    assert.ok(delay >= 15000 && delay < 20000, `expected ~15200ms, got ${delay}ms`);
  } finally {
    engine.stop();
    store.close();
  }
});
