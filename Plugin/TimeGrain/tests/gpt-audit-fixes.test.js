'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { HOUR_MS } = require('../core/affect');
const { hasOppositeExperiencePolarity } = require('../core/experience-policy');
const { parseEnabledAgentsSpec, isAgentAllowedBySpec } = require('../core/agent-scope');
const { openSoulDb } = require('../store/db');
const { createMemoryBridge } = require('../services/memory-bridge');
const { runMetabolism, previewExperienceAudit } = require('../services/metabolism');
const { renderSoulContext } = require('../core/context');
const { createTimeGrainPlugin } = require('../index');
const createTimeGrainRouter = require('../routes/admin');

test('AUDIT-1: opposite-polarity experiences never merge or auto-promote, while same-direction paraphrases still corroborate', () => {
  const t0 = Date.UTC(2026, 11, 26, 10, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => t0 });
  try {
    assert.equal(
      hasOppositeExperiencePolarity(
        '在讨论项目进展时，应该主动询问对方是否需要进一步的详细解释。',
        '在讨论项目进展时，不应该主动询问对方是否需要进一步的详细解释。'
      ),
      true
    );
    assert.equal(
      hasOppositeExperiencePolarity(
        '对方没追问时，应该主动询问是否需要展开。',
        '对方没追问时，不应该主动询问是否需要展开。'
      ),
      true
    );
    assert.equal(
      hasOppositeExperiencePolarity(
        '疲惫时少讲大道理',
        '疲惫时不要讲大道理'
      ),
      false
    );
    assert.equal(
      hasOppositeExperiencePolarity(
        '讨论技术时保持详细解释',
        '讨论技术时保持简短解释'
      ),
      true
    );

    const e1 = store.addExperience({
      agentId: 'Alpha',
      scene: 'technical',
      triggerCue: '讨论项目进展',
      guidance: '在讨论项目进展时，应该主动询问对方是否需要进一步的详细解释。',
      evidenceNote: '第一次记录',
      sourceKey: 's1',
      now: t0
    });
    const e2 = store.addExperience({
      agentId: 'Alpha',
      scene: 'technical',
      triggerCue: '讨论项目进展',
      guidance: '在讨论项目进展时，不应该主动询问对方是否需要进一步的详细解释。',
      evidenceNote: '三小时后收到相反反馈',
      sourceKey: 's2',
      now: t0 + 3 * HOUR_MS
    });

    assert.notEqual(e1.id, e2.id, 'opposite experience MUST NOT merge into original');
    assert.equal(e1.support_count, 1);
    assert.equal(e2.support_count, 1);

    const met = runMetabolism(store, 'Alpha', { now: t0 + 4 * HOUR_MS, autoApplyLowRisk: true });
    assert.equal(met.autoApplied.filter((x) => x.kind === 'promote_experience').length, 0);
    assert.equal(store.listExperiences('Alpha', { statuses: ['active'] }).length, 0);

    const audit = previewExperienceAudit(store, 'Alpha');
    assert.ok(audit.potentialConflicts.some((c) => (
      (c.aId === e1.id && c.bId === e2.id) || (c.aId === e2.id && c.bId === e1.id)
    )), 'audit preview should surface opposite pair as potential conflict');
    assert.equal(audit.consolidationGroups.length, 0);

    // Same-direction negative paraphrases MUST still merge and corroborate across 2+ hours
    const p1 = store.addExperience({
      agentId: 'Alpha',
      scene: 'casual',
      triggerCue: '对方疲惫',
      guidance: '对方情绪疲惫的时候请不要立刻讲大道理，先安静陪着歇一会儿',
      evidenceNote: '第一次',
      sourceKey: 'p1',
      now: t0
    });
    const p2 = store.addExperience({
      agentId: 'Alpha',
      scene: 'casual',
      triggerCue: '对方疲惫',
      guidance: '对方情绪疲惫的时候先不要立刻讲大道理，先安静陪着歇一会儿',
      evidenceNote: '第二次',
      sourceKey: 'p2',
      now: t0 + 3 * HOUR_MS
    });
    assert.equal(p1.id, p2.id);
    assert.equal(p2.support_count, 2);
  } finally {
    store.close();
  }
});

test('AUDIT-2: reverting a fact back to an earlier value suppresses contradictory stale warnings while keeping truly superseded values', () => {
  const t0 = Date.UTC(2026, 11, 26, 10, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => t0 });
  try {
    store.setFact({ agentId: 'Alpha', category: 'fact', key: '项目代号', value: '紫罗兰', now: t0 });
    store.setFact({ agentId: 'Alpha', category: 'fact', key: '项目代号', value: '向日葵', now: t0 + 1000 });
    store.setFact({ agentId: 'Alpha', category: 'fact', key: '项目代号', value: '紫罗兰', now: t0 + 2000 });

    const active = store.getActiveFactsForScene('Alpha', 'casual', t0 + 3000);
    const inactiveFiltered = store.listInactiveFacts('Alpha', { scene: 'casual', now: t0 + 3000 });
    assert.equal(active.length, 1);
    assert.equal(active[0].value, '紫罗兰');
    assert.ok(inactiveFiltered.every((f) => f.value !== '紫罗兰'), 're-adopted value must be filtered from inactiveFacts');
    assert.ok(inactiveFiltered.some((f) => f.value === '向日葵'), 'truly superseded value must remain');

    const bridge = createMemoryBridge(null);
    const diarySystem = '【日记记忆】\n2026-12-20 讨论过项目代号：紫罗兰';
    const rawInactive = store.listInactiveFacts('Alpha', { excludeActive: false });
    assert.equal(
      bridge.detectStaleDiaryConflicts(diarySystem, inactiveFiltered, []).length,
      0,
      'no stale conflict should fire for currently active value 紫罗兰'
    );
    assert.equal(
      bridge.detectStaleDiaryConflicts(diarySystem, rawInactive, [], { activeFacts: active }).length,
      0,
      'memory-bridge defense-in-depth must also suppress re-adopted value'
    );
    const sunflowerDiary = '【日记记忆】\n2026-12-21 讨论过项目代号：向日葵';
    assert.equal(
      bridge.detectStaleDiaryConflicts(sunflowerDiary, inactiveFiltered, [], { activeFacts: active }).length,
      1,
      'superseded value 向日葵 must still trigger stale conflict warning'
    );
  } finally {
    store.close();
  }
});

test('AUDIT-3: tri-state ENABLED_AGENTS ensures offboarding the last member sets none and never widens permissions', async () => {
  assert.deepEqual(parseEnabledAgentsSpec(''), { mode: 'all', agents: [] });
  assert.deepEqual(parseEnabledAgentsSpec('none'), { mode: 'none', agents: [] });
  assert.deepEqual(parseEnabledAgentsSpec('Alpha,Beta'), { mode: 'list', agents: ['Alpha', 'Beta'] });
  assert.equal(isAgentAllowedBySpec('Alpha', { mode: 'none', agents: [] }), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-offboard-'));
  const agentDir = path.join(tmpDir, 'Agent');
  const envPath = path.join(tmpDir, 'config.env');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'Alpha.txt'), 'Alpha persona\n{{TimeGrain::Alpha}}\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, 'Beta.txt'), 'Beta persona\n{{TimeGrain::Beta}}\n', 'utf8');
  fs.writeFileSync(envPath, 'TIMEGRAIN_ENABLED_AGENTS=Alpha\nTIMEGRAIN_PROACTIVE_ENABLED=true\nTIMEGRAIN_LEISURE_ENABLED=true\n', 'utf8');

  const now = new Date(2026, 11, 26, 15, 0, 0).getTime();
  const plugin = createTimeGrainPlugin({
    dbPath: ':memory:',
    agentDir,
    configEnvPath: envPath,
    projectRoot: tmpDir,
    clock: () => now
  });
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: 'Alpha',
    TIMEGRAIN_PROACTIVE_ENABLED: 'true',
    TIMEGRAIN_LEISURE_ENABLED: 'true',
    TIMEGRAIN_REFLECT_ENABLED: 'true'
  });

  const app = express();
  app.use(express.json());
  app.use('/admin_api', createTimeGrainRouter({
    pluginManager: { getServiceModule: (n) => (n === 'TimeGrain' ? plugin : null) },
    agentDir,
    configEnvPath: envPath,
    pluginInstance: plugin
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const fetchFn = typeof globalThis.fetch === 'function' ? globalThis.fetch : (await import('node-fetch')).default;

  try {
    const store = plugin.getStore();
    store.ensureMeta('Alpha', now - 72 * HOUR_MS);
    store.ensureMeta('Beta', now - 72 * HOUR_MS);

    // Offboard the only whitelisted member Alpha -> config becomes explicit "none"
    const offRes = await (await fetchFn(`http://127.0.0.1:${port}/admin_api/time-grain/offboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentName: 'Alpha', removeSlot: true })
    })).json();
    assert.equal(offRes.status, 'success');
    assert.equal(offRes.enabledMode, 'none');
    assert.deepEqual(offRes.enabledAgents, []);
    assert.match(fs.readFileSync(envPath, 'utf8'), /TIMEGRAIN_ENABLED_AGENTS=none/);

    // Neither Alpha nor Beta may run anywhere
    assert.equal(plugin.getScheduler().checkShareGate('Alpha', now).allowed, false);
    assert.equal(plugin.getScheduler().checkShareGate('Beta', now).allowed, false);
    assert.equal(plugin.getLeisure().checkEligibility('Alpha', now, { initBaseline: false }).eligible, false);
    assert.equal(plugin.getLeisure().checkEligibility('Beta', now, { initBaseline: false }).eligible, false);
    assert.equal(plugin.getLeisure().hasAnyEnabledAgent?.() ?? plugin.getLeisure().getStatus(null, now).anyEnabled, false);
    assert.deepEqual(await plugin.getReflector().tick(), []);

    const toolBeta = await plugin.processToolCall({ agentName: 'Beta', command: 'inspect' }, {});
    assert.equal(toolBeta.status, 'error');

    const msgBeta = await plugin.processMessages([
      { role: 'system', content: '{{TimeGrain::Beta}}' },
      { role: 'user', content: 'hi' }
    ], {});
    assert.equal(msgBeta[0].content, '{{TimeGrain::Beta}}');

    // Overview returns empty array under explicit none
    const ov = await (await fetchFn(`http://127.0.0.1:${port}/admin_api/time-grain/overview`)).json();
    assert.deepEqual(ov.agents, []);

    // Re-onboarding Beta transitions none -> list ['Beta'] without re-enabling Alpha
    const onRes = await (await fetchFn(`http://127.0.0.1:${port}/admin_api/time-grain/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentName: 'Beta', insertSlot: true })
    })).json();
    assert.equal(onRes.enabledMode, 'list');
    assert.deepEqual(onRes.enabledAgents, ['Beta']);
    assert.equal(plugin.getScheduler().checkShareGate('Alpha', now).allowed, false);
    assert.equal(plugin.getScheduler().checkShareGate('Beta', now).allowed, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUDIT-4: disabled reflector and paused agent strictly enforce tool/turn/diary boundaries while admin manual dryRun remains available', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-pause-'));
  const dnDir = path.join(tmpDir, 'dailynote', 'Alpha');
  fs.mkdirSync(dnDir, { recursive: true });
  fs.writeFileSync(path.join(dnDir, '2026-12-26-01_00_00-secret.txt'), '私密日记测试内容。', 'utf8');

  let llmCalls = 0;
  const plugin = createTimeGrainPlugin({
    dbPath: ':memory:',
    dailyNoteRoot: path.join(tmpDir, 'dailynote'),
    projectRoot: tmpDir,
    reflectorLlmCaller: async () => {
      llmCalls += 1;
      return JSON.stringify({ summary: '管理员单次手动复盘' });
    }
  });
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: 'Alpha',
    TIMEGRAIN_REFLECT_ENABLED: 'false'
  });

  const app = express();
  app.use(express.json());
  app.use('/admin_api', createTimeGrainRouter({
    pluginManager: { getServiceModule: (n) => (n === 'TimeGrain' ? plugin : null) },
    pluginInstance: plugin,
    dailyNoteDir: path.join(tmpDir, 'dailynote')
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const fetchFn = typeof globalThis.fetch === 'function' ? globalThis.fetch : (await import('node-fetch')).default;

  try {
    // 1. Even before pausing, global TIMEGRAIN_REFLECT_ENABLED=false blocks tool reflect
    const blockedReflect = await plugin.processToolCall({ agentName: 'Alpha', command: 'reflect' }, {});
    assert.equal(blockedReflect.status, 'error');
    assert.equal(llmCalls, 0);

    // 2. Pause Alpha -> write tools rejected, turns do NOT increment, fixed tool hint absent
    const pauseRes = await plugin.processToolCall({ agentName: 'Alpha', command: 'manage', action: 'pause' }, {});
    assert.equal(pauseRes.status, 'success');

    const turnsBefore = plugin.getStore().getMeta('Alpha').turn_count;
    const pausedOut = await plugin.processMessages([
      { role: 'system', content: '人设\n{{TimeGrain::Alpha}}' },
      { role: 'user', content: '随便聊聊' }
    ], {});
    assert.match(pausedOut[0].content, /已暂停动态状态注入/);
    assert.doesNotMatch(pausedOut[0].content, /【记录速查】/);
    assert.equal(plugin.getStore().getMeta('Alpha').turn_count, turnsBefore);

    const blockedRemember = await plugin.processToolCall({
      agentName: 'Alpha',
      command: 'remember',
      category: 'fact',
      key: '测试',
      value: '暂停期间不应写入'
    }, {});
    assert.equal(blockedRemember.status, 'error');
    assert.equal(plugin.getStore().listFacts('Alpha').length, 0);

    const blockedPausedReflect = await plugin.processToolCall({ agentName: 'Alpha', command: 'reflect' }, {});
    assert.equal(blockedPausedReflect.status, 'error');
    assert.equal(llmCalls, 0);

    // Read-only inspect and manage(resume) MUST still work while paused
    assert.equal((await plugin.processToolCall({ agentName: 'Alpha', command: 'inspect' }, {})).status, 'success');

    // Admin HTTP manual dryRun bypasses tool restriction
    const adminReflect = await (await fetchFn(`http://127.0.0.1:${port}/admin_api/time-grain/agent/Alpha/reflect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true })
    })).json();
    assert.ok(['success', 'ok'].includes(adminReflect.status), `expected success/ok, got ${adminReflect.status}`);
    assert.equal(llmCalls, 1);

    assert.equal((await plugin.processToolCall({ agentName: 'Alpha', command: 'manage', action: 'resume' }, {})).status, 'success');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUDIT-5: unrelated situational trial experiences stay suppressed while relevant queries recall them, and fixed tool hint is compact', () => {
  const now = Date.UTC(2026, 11, 26, 10, 0, 0);
  const experiences = [{
    id: 'exp_art',
    scene: 'casual',
    trigger_cue: '讨论画展',
    behavior_guidance: '先确认要看哪类画作再建议路线',
    status: 'trial',
    support_count: 1,
    updated_at: now
  }];

  const unrelated = renderSoulContext({
    scene: 'casual',
    experiences,
    queryText: '今晚吃点什么好？',
    now,
    budget: 1100
  });
  assert.doesNotMatch(unrelated.text, /先确认要看哪类画作/);

  const relevant = renderSoulContext({
    scene: 'casual',
    experiences,
    queryText: '周末去看画展怎么选路线？',
    now,
    budget: 1100
  });
  assert.match(relevant.text, /先确认要看哪类画作再建议路线（还在试）/);

  const hintOnly = renderSoulContext({ scene: 'casual', now, budget: 1100, includeToolHint: true }).text;
  assert.match(hintOnly, /【记录速查】/);
  assert.ok(Array.from(hintOnly).length < 300, `expected slim tool hint < 300 chars, got ${Array.from(hintOnly).length}`);
});
