'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { openSoulDb, APP_ID, SCHEMA_VERSION } = require('../store/db');
const { createReflector } = require('../services/reflector');
const { applyMetabolismProposal } = require('../services/metabolism');
const { createAgentSoulPlugin } = require('../index');

function createMockOneRingDb(dbPath, rows) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agentName TEXT NOT NULL,
      role TEXT NOT NULL,
      senderName TEXT,
      frontendSource TEXT,
      content TEXT NOT NULL,
      timestamp TEXT NOT NULL
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO messages(agentName, role, senderName, frontendSource, content, timestamp)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(r.agentName, r.role, r.senderName, r.frontendSource, r.content, r.timestamp);
  }
  db.close();
}

test('schema v2 database migrates cleanly to v3 preserving existing records', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-v3-mig-'));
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
        paused INTEGER NOT NULL DEFAULT 0,
        heartbeat_hours INTEGER NOT NULL DEFAULT 18,
        updated_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO agent_meta VALUES ('慈珩', 1000, 0, 5, 0, 0, 18, 1000);
    `);
    raw.pragma(`application_id = ${APP_ID}`);
    raw.pragma('user_version = 2');
    raw.close();

    const store = openSoulDb(dbPath);
    try {
      assert.equal(SCHEMA_VERSION, 4);
      assert.equal(store.db.pragma('user_version', { simple: true }), 4);
      const meta = store.ensureMeta('慈珩');
      assert.equal(meta.turn_count, 5);
      assert.equal(meta.last_soul_write_turn, 0);
      assert.equal(meta.last_reflect_msg_id, 0);
      assert.equal(store.listReflectionLogs('慈珩').length, 0);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gentle reflect nudge triggers after N unwritten turns, cools down, and resets on soul write', async () => {
  let now = Date.UTC(2026, 11, 21, 15, 0, 0);
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false',
    AGENTSOUL_PROACTIVE_ENABLED: 'false',
    AGENTSOUL_REFLECT_ENABLED: 'false',
    AGENTSOUL_REFLECT_NUDGE_TURNS: '3',
    AGENTSOUL_DRIFT_CHECK_TURNS: '0',
    AGENTSOUL_CONTEXT_BUDGET: '900'
  });

  try {
    const send = (text) => plugin.processMessages([
      { role: 'system', content: '{{AgentSoul::慈珩}}' },
      { role: 'user', content: text }
    ], {});

    const t1 = await send('第一句');
    const t2 = await send('第二句');
    assert.doesNotMatch(getInjectedCombinedText(t1), /【轻声提醒】/);
    assert.doesNotMatch(getInjectedCombinedText(t2), /【轻声提醒】/);

    // Turn 3 with 0 soul writes -> nudge fires
    const t3 = await send('第三句');
    assert.match(getInjectedCombinedText(t3), /【轻声提醒】/);

    // Turn 4 right after nudge -> must not spam
    const t4 = await send('第四句');
    assert.doesNotMatch(getInjectedCombinedText(t4), /【轻声提醒】/);

    // Turn 5: write an affect -> resets last_soul_write_turn to 4
    await send('第五句');
    await plugin.processToolCall({
      agentName: '慈珩',
      command: 'affect',
      action: 'set',
      mood: '温暖',
      reason: '聊得很舒心',
      intensity: 0.65
    });

    // Next two turns must not nudge
    const t6 = await send('第六句');
    const t7 = await send('第七句');
    assert.doesNotMatch(getInjectedCombinedText(t6), /【轻声提醒】/);
    assert.doesNotMatch(getInjectedCombinedText(t7), /【轻声提醒】/);

    // Turn 8 (3 turns after write at turn 5) -> nudges again
    const t8 = await send('第八句');
    assert.match(getInjectedCombinedText(t8), /【轻声提醒】/);
  } finally {
    await plugin.shutdown();
  }
});

test('reflector digests OneRing + DailyNote incrementally, enforces Tier 1/2 boundaries, cascades resolve, and advances cursor', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-reflect-'));
  const oneRingDir = path.join(tmpDir, 'onering');
  const dailyNoteRoot = path.join(tmpDir, 'dailynote');
  const agentDir = path.join(tmpDir, 'Agent');
  fs.mkdirSync(path.join(dailyNoteRoot, '慈珩'), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '慈珩.txt'), '{{AgentSoul::慈珩}}\n我是慈珩，温润东方大姐姐。');

  const baseNow = Date.parse('2026-12-21T16:00:00+08:00');
  const diaryPath = path.join(dailyNoteRoot, '慈珩', '2026-12-21-test.txt');
  fs.writeFileSync(diaryPath, '[15:40] 和冬竹子修好了 AgentSoul，也约定明天一起听新专辑。');
  const diaryMtime = new Date(baseNow - 10 * 60 * 1000);
  fs.utimesSync(diaryPath, diaryMtime, diaryMtime);

  createMockOneRingDb(path.join(oneRingDir, '慈珩.db'), [
    {
      agentName: '慈珩',
      role: 'user',
      senderName: '冬竹子',
      frontendSource: 'Vchat',
      content: '修好了！以后修跨插件问题记得验真实链路。',
      timestamp: '2026-12-21 15:30:00'
    },
    {
      agentName: '慈珩',
      role: 'assistant',
      senderName: '慈珩',
      frontendSource: 'Vchat',
      content: '嗯，晓得了！<<<[TOOL_REQUEST]>>>tool_name:Demo<<<[END_TOOL_REQUEST]>>>',
      timestamp: '2026-12-21 15:31:00'
    }
  ]);

  const store = openSoulDb(':memory:', { clock: () => baseNow });
  try {
    // Seed an existing open thread + linked affect + protected fact
    const oldThread = store.openThread({
      agentId: '慈珩',
      title: '排查 AgentSoul 注入',
      summary: 'VChat 裸占位符问题',
      now: baseNow - 3600 * 1000
    });
    store.addAffect({
      agentId: '慈珩',
      mood: '担忧',
      reason: '怕 VChat 一直不生效',
      threadId: oldThread.id,
      intensity: 0.7,
      now: baseNow - 3600 * 1000
    });
    store.setFact({
      agentId: '慈珩',
      category: 'boundary',
      key: '语气底线',
      value: '不施压',
      isProtected: true,
      userConfirmed: true,
      now: baseNow - 3600 * 1000
    });

    let llmCalls = 0;
    const mockLlm = async ({ userPrompt }) => {
      llmCalls += 1;
      assert.match(userPrompt, /验真实链路/);
      assert.doesNotMatch(userPrompt, /TOOL_REQUEST/);
      assert.match(userPrompt, /新专辑/);
      return JSON.stringify({
        summary: '排查收口，沉淀验链路经验，并发现新兴趣苗头',
        affects: [
          { mood: '开心', reason: 'AgentSoul 在 VChat 顺利生效', intensity: 0.75 },
          { mood: '开心', reason: 'AgentSoul 在 VChat 顺利生效', intensity: 0.6 } // duplicate should be skipped
        ],
        resolveThreadIds: [oldThread.id],
        openThreads: [{ title: '一起听冬竹子挑的新专辑', summary: '等插件弄好一起听', kind: 'agreement' }],
        facts: [
          { category: 'preference', key: '复盘偏好', value: '喜欢闲时自动反刍查漏', scope: 'global' },
          { category: 'boundary', key: '语气底线', value: '试图私改边界', scope: 'global' } // must redirect to Tier 2
        ],
        experiences: [{ scene: 'technical', trigger: '跨插件修复后', guidance: '必须验证真实宿主链路', note: 'AgentSoul排障' }],
        milestones: [{ title: '岁月有痕首通', eventDate: '2026-12-21', note: 'VChat 与反重力双端生效', annual: true }],
        familyPulse: '刚和冬竹子一起把 AgentSoul 双端链路彻底接通啦',
        interestProposals: [{ topic: '研究独立室内乐唱片厂牌', question: '为什么现场原声录音更有呼吸感', reason: '冬竹子提到最近在听的室内乐清单' }],
        protectedProposals: [{ category: 'core_identity', key: '核心定位', value: '保持直白暖意', reason: '需要用户确认' }]
      });
    };

    const reflector = createReflector({
      store,
      clock: () => baseNow,
      projectRoot: tmpDir,
      oneRingDir,
      dailyNoteRoot,
      agentDir,
      config: { enabled: true, model: 'mock-fast', idleMinutes: 15, cooldownMinutes: 30 },
      llmCaller: mockLlm
    });

    // Tick fires immediately because diary settled >= 2m and messages idle >= 15m
    const tickRes = await reflector.tick();
    assert.equal(tickRes.length, 1);
    assert.equal(tickRes[0].status, 'ok');
    assert.equal(llmCalls, 1);

    // Tier 1 results
    const activeAffects = store.listAffects('慈珩', { includeResolved: false });
    assert.equal(activeAffects.length, 1); // old 担忧 cascaded to resolved, dup 开心 skipped!
    assert.equal(activeAffects[0].mood_label, '开心');
    const resolvedThr = store.listThreads('慈珩', { statuses: ['resolved'], now: baseNow });
    assert.equal(resolvedThr.length, 1);
    assert.equal(resolvedThr[0].id, oldThread.id);
    const openThr = store.listThreads('慈珩', { statuses: ['open'], now: baseNow });
    assert.equal(openThr.length, 1);
    assert.equal(openThr[0].title, '一起听冬竹子挑的新专辑');
    assert.equal(store.listFacts('慈珩', { category: 'preference', now: baseNow }).length, 1);
    assert.equal(store.listFacts('慈珩', { category: 'boundary', now: baseNow })[0].value, '不施压'); // untouched!
    assert.equal(store.listExperiences('慈珩', { statuses: ['trial'] }).length, 1);
    assert.equal(store.listMilestones('慈珩').length, 1);
    assert.equal(store.listFamilyPulse('瑶序', baseNow, 5).length, 1);

    // Tier 2 proposals (boundary redirect + interest proposal + core_identity proposal)
    assert.equal(store.listInterests('慈珩', { statuses: ['active'] }).length, 0); // NOT auto-added!
    const proposals = store.listMetabolismProposals('慈珩', { statuses: ['pending'] });
    assert.equal(proposals.length, 3);

    // Approving interest proposal adds interest; approving boundary proposal updates protected fact
    const intProp = proposals.find((p) => p.kind === 'reflector_interest_idea');
    const protProp = proposals.find((p) => p.kind === 'reflector_protected_change' && p.summary.includes('语气底线'));
    assert.ok(intProp && protProp);
    assert.equal(applyMetabolismProposal(store, '慈珩', intProp.id, 'approve', baseNow).status, 'approved');
    assert.equal(store.listInterests('慈珩', { statuses: ['active'] }).length, 1);
    assert.equal(applyMetabolismProposal(store, '慈珩', protProp.id, 'approve', baseNow).status, 'approved');
    assert.equal(store.listFacts('慈珩', { category: 'boundary', now: baseNow })[0].value, '试图私改边界');

    // Re-running right after advances cursor -> zero new input, zero LLM call
    const second = await reflector.reflectAgent('慈珩', { reason: 'manual', force: true });
    assert.equal(second.status, 'skipped');
    assert.equal(second.reason, 'no_new_input');
    assert.equal(llmCalls, 1);

    // Reflection log persisted
    const logs = store.listReflectionLogs('慈珩', 5);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].status, 'ok');
    assert.equal(logs[0].input_messages, 2);
    assert.equal(logs[0].input_diaries, 1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reflector respects paused flag, idleMinutes, and cooldownMinutes gates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-reflect-gate-'));
  const oneRingDir = path.join(tmpDir, 'onering');
  const now = Date.parse('2026-12-21T16:00:00+08:00');
  createMockOneRingDb(path.join(oneRingDir, '慈珩.db'), [
    {
      agentName: '慈珩',
      role: 'user',
      senderName: '冬竹子',
      frontendSource: 'Vchat',
      content: '刚刚聊的一句',
      timestamp: '2026-12-21 15:55:00' // only 5m ago
    }
  ]);

  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    store.ensureMeta('慈珩', now);
    let calls = 0;
    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir,
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30, targetAgents: ['慈珩'] },
      llmCaller: async () => { calls += 1; return '{"summary":"ok"}'; }
    });

    // Only 5m idle (< 15m) -> skip
    assert.equal((await reflector.tick()).length, 0);
    assert.equal(calls, 0);

    // Paused -> skip
    store.setPaused('慈珩', true, now);
    assert.equal((await reflector.reflectAgent('慈珩', { force: false })).reason, 'paused');
    store.setPaused('慈珩', false, now);

    // Forced run sets last_reflect_at -> non-forced run hits cooldown
    assert.equal((await reflector.reflectAgent('慈珩', { force: true })).status, 'ok');
    assert.equal((await reflector.reflectAgent('慈珩', { force: false })).reason, 'cooldown');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reflector merges synonymous facts, revokes outdated facts, protects guarded entries, and triggers near-duplicate metabolism', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-reflect-merge-'));
  const oneRingDir = path.join(tmpDir, 'onering');
  const now = Date.parse('2026-12-21T17:00:00+08:00');
  createMockOneRingDb(path.join(oneRingDir, '慈珩.db'), [
    {
      agentName: '慈珩',
      role: 'user',
      senderName: '主人',
      frontendSource: 'Vchat',
      content: '我现在不怎么熬夜了，早点睡。',
      timestamp: '2026-12-21 16:40:00'
    }
  ]);

  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    const f1 = store.setFact({ agentId: '慈珩', category: 'preference', key: '沟通方式', value: '喜欢温和自然像朋友一样的交流风格', now }).fact;
    const f2 = store.setFact({ agentId: '慈珩', category: 'preference', key: '交流偏好', value: '偏好温和自然且像朋友一样的沟通风格', now }).fact;
    const fOld = store.setFact({ agentId: '慈珩', category: 'fact', key: '作息', value: '经常熬夜到凌晨三点', now }).fact;
    const fGuard = store.setFact({ agentId: '慈珩', category: 'boundary', key: '底线A', value: '不施压不催促', isProtected: true, userConfirmed: true, now }).fact;
    // Near-duplicate pair that metabolism itself catches via Chinese bigram similarity (>= 0.72)
    store.setFact({ agentId: '慈珩', category: 'fact', key: '饮品A', value: '冬天喜欢喝热腾腾的桂花乌龙茶', now });
    store.setFact({ agentId: '慈珩', category: 'fact', key: '饮品B', value: '冬天喜欢喝热腾腾的桂花乌龙茶哦', now });

    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir,
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30, targetAgents: ['慈珩'] },
      llmCaller: async () => JSON.stringify({
        summary: '合并同义偏好并撤回过时作息',
        revokeFactIds: [fOld.id, fGuard.id],
        mergeFacts: [{
          keepId: f1.id,
          dropIds: [f2.id],
          mergedValue: '喜欢温和自然、像朋友一样的交流方式',
          reason: '两条表达同一偏好'
        }]
      })
    });

    const res = await reflector.reflectAgent('慈珩', { force: true });
    assert.equal(res.status, 'ok');
    assert.equal(res.applied.mergedFacts.length, 1);
    assert.equal(res.applied.revokedFacts.length, 1);
    assert.equal(res.applied.revokedFacts[0].id, fOld.id);

    const activePrefs = store.listFacts('慈珩', { category: 'preference', now });
    assert.equal(activePrefs.length, 1);
    assert.equal(activePrefs[0].value, '喜欢温和自然、像朋友一样的交流方式');
    assert.equal(store.listFacts('慈珩', { category: 'fact', now }).some((f) => f.id === fOld.id), false);

    // Protected fact revoke was redirected to Tier 2 proposal; near-duplicate drinks queued by auto-metabolism
    const pending = store.listMetabolismProposals('慈珩', { statuses: ['pending'] });
    const guardRevokeProp = pending.find((p) => p.kind === 'reflector_protected_revoke');
    const drinkMergeProp = pending.find((p) => p.kind === 'merge_fact' && p.summary.includes('饮品'));
    assert.ok(guardRevokeProp, 'protected revoke proposal must exist');
    assert.ok(drinkMergeProp, 'auto-metabolism near-duplicate proposal must exist');
    assert.equal(store.listFacts('慈珩', { category: 'boundary', now }).length, 1);

    // Approve protected revoke proposal -> now revoked
    assert.equal(applyMetabolismProposal(store, '慈珩', guardRevokeProp.id, 'approve', now).status, 'approved');
    assert.equal(store.listFacts('慈珩', { category: 'boundary', now }).length, 0);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reflector applies error backoff, normalizes /v1 endpoints, and guards dynamic local bus port', async () => {
  const { isLocalBusUrl, buildChatCompletionsEndpoint } = require('../services/reflector');

  // Endpoint normalization avoids /v1/v1 double prefix
  assert.equal(buildChatCompletionsEndpoint('https://api.example.com').href, 'https://api.example.com/v1/chat/completions');
  assert.equal(buildChatCompletionsEndpoint('https://api.example.com/v1/').href, 'https://api.example.com/v1/chat/completions');
  assert.equal(buildChatCompletionsEndpoint('https://api.example.com/v1/chat/completions').href, 'https://api.example.com/v1/chat/completions');

  // Dynamic PORT local-bus guard
  assert.equal(isLocalBusUrl('http://127.0.0.1:5890/v1', '5890'), true);
  assert.equal(isLocalBusUrl('http://localhost:6005', '5890'), true);
  assert.equal(isLocalBusUrl('https://api.example.com', '5890'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-reflect-backoff-'));
  const oneRingDir = path.join(tmpDir, 'onering');
  let now = Date.parse('2026-12-24T10:00:00+08:00');
  createMockOneRingDb(path.join(oneRingDir, '慈珩.db'), [
    {
      agentName: '慈珩',
      role: 'user',
      senderName: '冬竹子',
      frontendSource: 'Vchat',
      content: '聊了一段需要反刍的内容',
      timestamp: '2026-12-24 09:30:00'
    }
  ]);

  const store = openSoulDb(':memory:', { clock: () => now });
  let shouldFail = true;
  let calls = 0;
  try {
    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir,
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: {
        enabled: true,
        model: 'mock',
        idleMinutes: 15,
        cooldownMinutes: 30,
        errorBackoffMinutes: 20,
        targetAgents: ['慈珩']
      },
      llmCaller: async () => {
        calls += 1;
        if (shouldFail) throw new Error('truncated json');
        return '{"summary":"recovered"}';
      }
    });

    // First tick fails -> enters 20 min error backoff
    const t1 = await reflector.tick();
    assert.equal(t1.length, 1);
    assert.equal(t1[0].status, 'error');
    assert.equal(calls, 1);

    // 5 minutes later -> tick skips and non-forced call returns error_backoff
    now += 5 * 60 * 1000;
    assert.equal((await reflector.tick()).length, 0);
    assert.equal((await reflector.reflectAgent('慈珩', { force: false })).reason, 'error_backoff');
    assert.equal(calls, 1);

    // Forced call bypasses backoff and clears it on success
    shouldFail = false;
    const forcedOk = await reflector.reflectAgent('慈珩', { force: true });
    assert.equal(forcedOk.status, 'ok');
    assert.equal(calls, 2);

    // Normal cooldown applies after success (not error_backoff)
    now += 5 * 60 * 1000;
    assert.equal((await reflector.reflectAgent('慈珩', { force: false })).reason, 'cooldown');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reflector accepts empty array JSON, paginates same-mtime diaries with composite cursor, corroborates experiences by id, and dedups interest proposals', async () => {
  const { parseReflectJson } = require('../services/reflector');
  assert.deepEqual(parseReflectJson('[]'), { summary: '暂无明显新变化' });
  assert.deepEqual(parseReflectJson('```json\n[]\n```'), { summary: '暂无明显新变化' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-reflect-cursor-'));
  const dnDir = path.join(tmpDir, 'dn', '慈珩');
  fs.mkdirSync(dnDir, { recursive: true });
  const sameTimeSec = Math.floor(Date.parse('2026-12-24T08:00:00+08:00') / 1000);
  for (let i = 1; i <= 7; i++) {
    const file = path.join(dnDir, `2026-12-24-0${i}_00_00.txt`);
    fs.writeFileSync(file, `第 ${i} 篇同时间戳日记`, 'utf8');
    fs.utimesSync(file, sameTimeSec, sameTimeSec);
  }

  let now = Date.parse('2026-12-24T12:00:00+08:00');
  const store = openSoulDb(':memory:', { clock: () => now });
  const seenFiles = [];
  try {
    const exp = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '对方疲惫时',
      guidance: '回答先给结论再展开细节',
      status: 'trial',
      now: now - 25 * 3600000
    });
    // Seed an existing pending interest proposal for the same topic with different summary wording
    store.addMetabolismProposal({
      agentId: '慈珩',
      kind: 'reflector_interest_idea',
      summary: '反刍发现新兴趣苗头：「宋瓷釉色」（旧理由）',
      proposed: { topic: '宋瓷釉色', reason: '旧理由' },
      now: now - 3600000
    });

    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir: path.join(tmpDir, 'onering'),
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock', idleMinutes: 15, cooldownMinutes: 30, targetAgents: ['慈珩'] },
      llmCaller: async ({ userPrompt }) => {
        const matches = Array.from(userPrompt.matchAll(/【日记：(2026-12-24-0\d_00_00\.txt)】/g)).map((m) => m[1]);
        seenFiles.push(...matches);
        if (seenFiles.length === 6) {
          return JSON.stringify({
            summary: '第一批6篇同时间戳日记',
            supportExperienceIds: [{ id: exp.id, note: '对方累时直接给结论获好评' }],
            interestProposals: [{ topic: '宋瓷釉色', reason: '换个理由不应重复提案' }]
          });
        }
        return JSON.stringify({ summary: '第二批最后1篇日记' });
      }
    });

    const b1 = await reflector.reflectAgent('慈珩', { force: true });
    assert.equal(b1.status, 'ok');
    assert.equal(b1.inputDiaries, 6);
    assert.equal(b1.applied.hasMoreDiaries, true);
    assert.equal(b1.applied.lastDiaryFile, '2026-12-24-06_00_00.txt');
    // Experience corroborated by ID -> auto-promoted to active by metabolism
    assert.equal(store.listExperiences('慈珩', { statuses: ['active'] }).length, 1);
    assert.equal(store.listExperiences('慈珩', { statuses: ['active'] })[0].support_count, 2);
    // Duplicate interest proposal suppressed
    const intProps = store.listMetabolismProposals('慈珩', { statuses: ['pending'] }).filter((p) => p.kind === 'reflector_interest_idea');
    assert.equal(intProps.length, 1);

    const b2 = await reflector.reflectAgent('慈珩', { force: true });
    assert.equal(b2.status, 'ok');
    assert.equal(b2.inputDiaries, 1);
    assert.deepEqual(seenFiles, [
      '2026-12-24-01_00_00.txt',
      '2026-12-24-02_00_00.txt',
      '2026-12-24-03_00_00.txt',
      '2026-12-24-04_00_00.txt',
      '2026-12-24-05_00_00.txt',
      '2026-12-24-06_00_00.txt',
      '2026-12-24-07_00_00.txt'
    ]);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reflector drains heavy reasoning-model backlog via adaptive slicing, fast cooldown, resilient diary cursor, and projectAffects exposes timestamps/source', async () => {
  const { getDiaryCursor } = require('../services/reflector');
  const { projectAffects } = require('../core/affect');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-reflect-backlog-'));
  const oneRingDir = path.join(tmpDir, 'onering');
  const dnDir = path.join(tmpDir, 'dn', '慈珩');
  fs.mkdirSync(dnDir, { recursive: true });

  const baseNow = Date.parse('2026-12-25T20:00:00+08:00');
  const anchorTs = new Date(baseNow - 240 * 60000).toISOString().replace('T', ' ').slice(0, 19);
  const msgRows = [{
    agentName: '慈珩',
    role: 'user',
    senderName: '冬竹子',
    frontendSource: 'Vchat',
    content: '此前已消化的锚点消息',
    timestamp: anchorTs
  }];
  for (let i = 1; i <= 36; i++) {
    const minsAgo = 180 - i * 3;
    const ts = new Date(baseNow - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19);
    msgRows.push({
      agentName: '慈珩',
      role: i % 2 === 1 ? 'user' : 'assistant',
      senderName: i % 2 === 1 ? '冬竹子' : '慈珩',
      frontendSource: 'Vchat',
      content: `积压测试消息编号_${i}_内容摘要`,
      timestamp: ts
    });
  }
  createMockOneRingDb(path.join(oneRingDir, '慈珩.db'), msgRows);

  for (let d = 1; d <= 6; d++) {
    const file = path.join(dnDir, `2026-12-25-1${d}_00_00.txt`);
    fs.writeFileSync(file, `积压测试日记_${d}_今天与冬竹子推进项目`, 'utf8');
    const mt = Math.floor((baseNow - (120 - d * 10) * 60000) / 1000);
    fs.utimesSync(file, mt, mt);
  }

  let now = baseNow;
  const store = openSoulDb(':memory:', { clock: () => now });
  // Simulate existing production cursor (last_reflect_msg_id = 1) before 36 new messages + 6 diaries piled up
  store.recordReflection({
    agentId: '慈珩',
    triggerReason: 'idle',
    model: 'mock-reasoning',
    status: 'ok',
    summary: '锚点基线',
    lastReflectMsgId: 1,
    advanceCursor: true,
    now: baseNow - 180 * 60000
  });
  const seenMsgs = [];
  const seenDiaries = [];
  let overloadHits = 0;

  try {
    const reflector = createReflector({
      store,
      clock: () => now,
      projectRoot: tmpDir,
      oneRingDir,
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: {
        enabled: true,
        model: 'mock-reasoning',
        idleMinutes: 15,
        cooldownMinutes: 30,
        checkMinutes: 5,
        errorBackoffMinutes: 20,
        targetAgents: ['慈珩']
      },
      llmCaller: async ({ userPrompt }) => {
        const msgIds = Array.from(userPrompt.matchAll(/积压测试消息编号_(\d+)_/g)).map((m) => Number(m[1]));
        const diaryIds = Array.from(userPrompt.matchAll(/积压测试日记_(\d+)_/g)).map((m) => Number(m[1]));
        if (msgIds.length > 6 || diaryIds.length > 1) {
          overloadHits += 1;
          throw new Error('The operation was aborted.');
        }
        seenMsgs.push(...msgIds);
        seenDiaries.push(...diaryIds);
        return JSON.stringify({ summary: `消化消息${msgIds.length}条与日记${diaryIds.length}篇` });
      }
    });

    // First tick hits overload on normal batch, retries in-place with compact slice (<=6 msgs + 1 diary) and succeeds
    const r1 = await reflector.tick();
    assert.equal(r1.length, 1);
    assert.equal(r1[0].status, 'ok');
    assert.ok(overloadHits >= 1);
    assert.ok(r1[0].inputMessages <= 6);
    assert.equal(r1[0].inputDiaries, 1);
    assert.equal(r1[0].applied.hasMoreMessages, true);
    assert.equal(r1[0].applied.hasMoreDiaries, true);

    // Resilience: 8 consecutive error logs must NOT hide the latest ok partial diary cursor
    const savedCursor = getDiaryCursor(store, '慈珩', store.getMeta('慈珩'));
    for (let e = 0; e < 8; e++) {
      store.recordReflection({
        agentId: '慈珩',
        triggerReason: 'diary',
        model: 'mock-reasoning',
        status: 'error',
        error: 'The operation was aborted.',
        advanceCursor: false,
        now: now + e * 1000
      });
    }
    assert.deepEqual(getDiaryCursor(store, '慈珩', store.getMeta('慈珩')), savedCursor);

    // Fast backlog-drain cooldown: 6 min later (<30m normal cooldown, >=5m checkMinutes) drains immediately
    let rounds = 1;
    while (rounds < 20) {
      now += 6 * 60 * 1000;
      const step = await reflector.tick();
      if (step.length === 0) break;
      assert.equal(step[0].status, 'ok');
      rounds += 1;
    }
    assert.ok(rounds >= 6, `expected multiple drained slices, got ${rounds}`);
    assert.deepEqual(seenMsgs, Array.from({ length: 36 }, (_, i) => i + 1));
    assert.deepEqual(seenDiaries, [1, 2, 3, 4, 5, 6]);

    // Once caught up, normal 30m cooldown resumes (5 min later -> cooldown)
    now += 5 * 60 * 1000;
    const afterCaughtUp = await reflector.reflectAgent('慈珩', { force: false });
    assert.equal(afterCaughtUp.reason, 'cooldown');

    // Verify projectAffects exposes startedAt, updatedAt, and source
    const directAff = store.addAffect({ agentId: '慈珩', conversationId: 'default', mood: '温暖', reason: '直写', intensity: 0.7, now });
    const refAff = store.addAffect({ agentId: '慈珩', conversationId: 'reflector', mood: '安心', reason: '反刍', intensity: 0.65, now });
    const proj = projectAffects([directAff, refAff], now);
    const pvDirect = proj.active.find((a) => a.id === directAff.id);
    const pvRef = proj.active.find((a) => a.id === refAff.id);
    assert.equal(pvDirect.source, 'direct');
    assert.equal(pvDirect.startedAt, now);
    assert.equal(pvDirect.updatedAt, now);
    assert.equal(pvRef.source, 'reflector');
    assert.equal(pvRef.startedAt, now);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
