'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const {
  HOUR_MS,
  EMOTION_DEFS,
  WARM_PALETTE,
  COOL_PALETTE,
  SHY_PALETTE,
  pickEmotionColor,
  computeEmotionZAxis,
  resolveEmotionMeta,
  buildAstrolabeNodes,
  synthesizeMoodSpectrum,
  getMultimodalMoodSnapshot
} = require('../core/affect');
const { createTimeGrainPlugin } = require('../index');
const { openSoulDb } = require('../store/db');

test('P20-01: multi-mood (得意 + 害羞 + 心虚) preserves headline, companion, and shy_sweet tension', () => {
  assert.ok(EMOTION_DEFS.length >= 36);
  const now = Date.now();
  const rows = [
    { id: 'm1', kind: 'pride', mood_label: '得意', valence: 1, arousal: 0.6, initial_strength: 0.86, half_life_ms: 4 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'm2', kind: 'embarrassment', mood_label: '害羞', valence: -0.2, arousal: 0.56, initial_strength: 0.64, half_life_ms: 2 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'm3', kind: 'embarrassment', mood_label: '心虚', valence: -0.2, arousal: 0.56, initial_strength: 0.34, half_life_ms: 1.5 * HOUR_MS, started_at: now, status: 'active' }
  ];
  const sp = synthesizeMoodSpectrum(rows, now, 24);
  assert.equal(sp.headline, '得意 · 害羞');
  assert.equal(sp.companions.length, 1);
  assert.equal(sp.companions[0].label, '心虚');
  assert.equal(sp.tension.kind, 'shy_sweet');
  assert.equal(sp.tension.label, '欢喜微羞');
  assert.ok(sp.tension.pairs.length >= 1);
  assert.equal(sp.energy.familyLabel, '欢喜 · 微羞');
});

test('P20-02: solo 害羞 is classified as 羞涩 · 微澜 instead of 紧绷 · 焦灼', () => {
  const now = Date.now();
  const rows = [
    { id: 's1', kind: 'embarrassment', mood_label: '害羞', valence: -0.2, arousal: 0.56, initial_strength: 0.72, half_life_ms: 2 * HOUR_MS, started_at: now, status: 'active' }
  ];
  const sp = synthesizeMoodSpectrum(rows, now, 24);
  assert.equal(sp.energy.familyLabel, '羞涩 · 微澜');
  assert.doesNotMatch(sp.energy.familyLabel, /焦灼|紧绷/);
});

test('P20-03: equal opposing 开心 + 难过 surfaces 百感交集 instead of canceling into 澄明平衡', () => {
  const now = Date.now();
  const rows = [
    { id: 'p1', kind: 'joy', mood_label: '开心', valence: 1, arousal: 0.7, initial_strength: 0.8, half_life_ms: 4 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'p2', kind: 'sadness', mood_label: '难过', valence: -1, arousal: 0.22, initial_strength: 0.8, half_life_ms: 6 * HOUR_MS, started_at: now, status: 'active' }
  ];
  const snap = getMultimodalMoodSnapshot(rows, now);
  assert.equal(Math.abs(snap.valence), 0);
  assert.equal(snap.mixed, true);
  assert.equal(snap.spectrum.tension.kind, 'polar');
  assert.equal(snap.spectrum.tension.label, '百感交集');
  assert.equal(snap.spectrum.tension.pairs.length, 1);
  assert.equal(snap.spectrum.energy.familyLabel, '百感交集');
});

test('P20-04: compound phrase retains multiple roots and detects exact analytical half-life handover', () => {
  const meta = resolveEmotionMeta('欢喜但恋恋不舍');
  assert.ok(Array.isArray(meta.roots) && meta.roots.length >= 2);
  assert.ok(meta.roots.some((r) => r.kind === 'joy'));
  assert.ok(meta.roots.some((r) => r.kind === 'reluctance'));

  const now = Date.now();
  const rows = [
    { id: 'fast', kind: 'embarrassment', mood_label: '害羞', valence: -0.2, arousal: 0.56, initial_strength: 0.85, half_life_ms: 1 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'slow', kind: 'warmth', mood_label: '温暖', valence: 1, arousal: 0.30, initial_strength: 0.55, half_life_ms: 8 * HOUR_MS, started_at: now, status: 'active' }
  ];
  const nodes = buildAstrolabeNodes(rows, now, 6);
  assert.ok(typeof nodes[0].zDepth === 'number' && nodes[0].zDepth > 0);
  const sp = synthesizeMoodSpectrum(rows, now, 24);
  assert.ok(sp.handovers.length >= 1);
  const ho = sp.handovers[0];
  assert.equal(ho.fromLabel, '害羞');
  assert.equal(ho.toLabel, '温暖');
  const expectedT = Math.log2(0.85 / 0.55) / (1 - 1 / 8);
  assert.ok(Math.abs(ho.atHours - expectedT) < 0.05);
});

test('P20-05: overview, agent detail, and /v1 status routes expose spectrum, zDepth, and roots', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-p20-route-'));
  const agentDir = path.join(tmpDir, 'Agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '慈珩.txt'), '测试\n{{TimeGrain::慈珩}}\n', 'utf8');
  const dbPath = path.join(tmpDir, 'timegrain.sqlite');

  const plugin = createTimeGrainPlugin({
    dbPath,
    apiKey: 'test-p20-key',
    agentDir,
    projectRoot: tmpDir
  });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '慈珩' });

  const now = Date.now();
  const store = openSoulDb(dbPath);
  store.addAffect({ agentId: '慈珩', mood: '得意', reason: '被夸奖了', intensity: 0.85, now });
  store.addAffect({ agentId: '慈珩', mood: '害羞', reason: '耳根发热', intensity: 0.65, now });
  store.addAffect({ agentId: '慈珩', mood: '安心', reason: '事情收尾了', intensity: 0.22, now });
  store.close();

  const app = express();
  app.use(express.json());
  const adminApi = express.Router();
  plugin.registerRoutes(app, adminApi, {}, tmpDir);
  app.use('/admin_api', adminApi);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    const ov = await (await fetch(`http://127.0.0.1:${port}/admin_api/time-grain/overview`)).json();
    assert.equal(ov.agents[0].multimodal.spectrum.headline, '得意 · 害羞');
    assert.match(ov.agents[0].multimodal.spectrum.echoLine, /安心/);

    const det = await (await fetch(`http://127.0.0.1:${port}/admin_api/time-grain/agent/${encodeURIComponent('慈珩')}`)).json();
    assert.equal(det.multimodal.spectrum.tension.kind, 'shy_sweet');
    assert.ok(Array.isArray(det.affects.astrolabe) && det.affects.astrolabe.length === 3);
    assert.ok(typeof det.affects.astrolabe[0].zDepth === 'number');
    assert.ok(Array.isArray(det.affects.astrolabe[0].roots));

    const v1 = await (await fetch(`http://127.0.0.1:${port}/v1/timegrain/status?agent=${encodeURIComponent('慈珩')}`, {
      headers: { Authorization: 'Bearer test-p20-key' }
    })).json();
    assert.equal(v1.focus.multimodal.spectrum.headline, '得意 · 害羞');
    assert.ok(typeof v1.focus.affects.astrolabe[0].zDepth === 'number');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P20-06: warm-cool polarity palette keeps positive warm, negative cool, and shy rose-pink', () => {
  const now = Date.now();
  const rows = [
    { id: 'neg1', kind: 'regret', mood_label: '断流歉疚', valence: -1, arousal: 0.32, initial_strength: 0.88, half_life_ms: 6 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'pos1', kind: 'satisfaction', mood_label: '被夸得美滋滋', valence: 1, arousal: 0.35, initial_strength: 0.80, half_life_ms: 6 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'shy1', kind: 'embarrassment', mood_label: '害羞', valence: -0.2, arousal: 0.56, initial_strength: 0.62, half_life_ms: 2 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'neg2', kind: 'sadness', mood_label: '难过', valence: -1, arousal: 0.22, initial_strength: 0.55, half_life_ms: 6 * HOUR_MS, started_at: now, status: 'active' }
  ];
  const nodes = buildAstrolabeNodes(rows, now, 6);
  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
  assert.ok(COOL_PALETTE.includes(byId.neg1.color), `negative color should be cool, got ${byId.neg1.color}`);
  assert.ok(COOL_PALETTE.includes(byId.neg2.color), `sadness color should be cool, got ${byId.neg2.color}`);
  assert.ok(WARM_PALETTE.includes(byId.pos1.color), `positive color should be warm, got ${byId.pos1.color}`);
  assert.ok(SHY_PALETTE.includes(byId.shy1.color), `shy color should be rose-pink, got ${byId.shy1.color}`);
  assert.notEqual(byId.neg1.color, '#f59e0b');
  assert.equal(typeof pickEmotionColor(-0.8, 0.5, 'regret'), 'string');
});

test('P20-07: true 3D Z-axis separates partner-facing vs solitary-reflective and proud vs shy moods', () => {
  const zPride = computeEmotionZAxis('pride', '得意', '完成验收');
  const zShy = computeEmotionZAxis('embarrassment', '害羞', '耳根发热');
  const zPartner = computeEmotionZAxis('concern', '心疼主人熬夜', '看他一直没睡');
  const zSolitary = computeEmotionZAxis('focus', '深夜专注查源码', '排查单测');
  assert.ok(zPride > zShy, `expected pride zAxis (${zPride}) > shy zAxis (${zShy})`);
  assert.ok(zPartner > 0.3, `expected partner zAxis (${zPartner}) > 0.3`);
  assert.ok(zSolitary < -0.4, `expected solitary zAxis (${zSolitary}) < -0.4`);
});

test('P20-08: intuitive short mood summaries stay distinct across agents and /overview reports leisureQuota.agentIds', async () => {
  const now = Date.now();
  const sYao = synthesizeMoodSpectrum([
    { id: 'y1', kind: 'relief', mood_label: '笃定', valence: 1, arousal: 0.22, initial_strength: 0.72, half_life_ms: 5 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'y2', kind: 'focus', mood_label: '专注', valence: 0.38, arousal: 0.54, initial_strength: 0.64, half_life_ms: 4 * HOUR_MS, started_at: now, status: 'active' }
  ], now, 24);
  const sGuan = synthesizeMoodSpectrum([
    { id: 'g1', kind: 'curiosity', mood_label: '好奇', valence: 1, arousal: 0.63, initial_strength: 0.72, half_life_ms: 4 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'g2', kind: 'relief', mood_label: '松快', valence: 1, arousal: 0.22, initial_strength: 0.60, half_life_ms: 5 * HOUR_MS, started_at: now, status: 'active' }
  ], now, 24);
  const sCi = synthesizeMoodSpectrum([
    { id: 'c1', kind: 'regret', mood_label: '长图两度断流的歉疚与心疼他干等', valence: -1, arousal: 0.32, initial_strength: 0.52, half_life_ms: 6 * HOUR_MS, started_at: now, status: 'active' },
    { id: 'c2', kind: 'satisfaction', mood_label: '被三个小波浪夸得美滋滋又讨重夸的促狭', valence: 1, arousal: 0.45, initial_strength: 0.50, half_life_ms: 6 * HOUR_MS, started_at: now, status: 'active' }
  ], now, 24);

  assert.notEqual(sYao.chipSummary, sGuan.chipSummary);
  assert.doesNotMatch(sYao.chipSummary, /多绪交织|温润/);
  assert.doesNotMatch(sGuan.chipSummary, /多绪交织|温润/);
  assert.match(sCi.humanHeadline, /歉疚|美滋滋|促狭/);
  assert.ok(Array.isArray(sCi.shortTags) && sCi.shortTags.length >= 2);
  assert.ok(sCi.shortTags.some((t) => t.polarity === 'cool') && sCi.shortTags.some((t) => t.polarity === 'warm'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-p20-leisure-'));
  const agentDir = path.join(tmpDir, 'Agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '慈珩.txt'), '测试\n{{TimeGrain::慈珩}}\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, '瑶序.txt'), '测试\n{{TimeGrain::瑶序}}\n', 'utf8');
  const dbPath = path.join(tmpDir, 'timegrain.sqlite');
  const plugin = createTimeGrainPlugin({ dbPath, apiKey: 'k', agentDir, projectRoot: tmpDir });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '慈珩,瑶序' });
  const store = openSoulDb(dbPath);
  store.recordLeisureRun({ agentId: '慈珩', triggerKind: 'floor', mode: 'explore', summary: '查了电报历史', status: 'ok', now });
  store.recordLeisureRun({ agentId: '瑶序', triggerKind: 'autonomous', mode: 'explore', summary: '看文档', status: 'ok', now: now + 1000 });
  store.close();

  const app = express();
  app.use(express.json());
  const adminApi = express.Router();
  plugin.registerRoutes(app, adminApi, {}, tmpDir);
  app.use('/admin_api', adminApi);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const ov = await (await fetch(`http://127.0.0.1:${server.address().port}/admin_api/time-grain/overview`)).json();
    assert.ok(Array.isArray(ov.todaySummary.leisureQuota.agentIds));
    assert.ok(ov.todaySummary.leisureQuota.agentIds.includes('慈珩'));
    assert.ok(ov.todaySummary.leisureQuota.agentIds.includes('瑶序'));
    assert.ok(Array.isArray(ov.todaySummary.leisureQuota.autoAgentIds));
    assert.deepEqual(ov.todaySummary.leisureQuota.autoAgentIds, ['慈珩']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P20-09: milestone daysUntil/daysDiff stay finite (never NaN) across status & admin APIs and latestLeisure skips baseline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-p20-ms-'));
  const agentDir = path.join(tmpDir, 'Agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'TestMaid.txt'), '测试\n{{TimeGrain::TestMaid}}\n', 'utf8');
  const dbPath = path.join(tmpDir, 'timegrain.sqlite');
  const fixedNow = new Date(2026, 11, 30, 10, 0, 0).getTime();
  const plugin = createTimeGrainPlugin({ dbPath, apiKey: 'k', agentDir, projectRoot: tmpDir, clock: () => fixedNow });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: 'TestMaid' });
  const store = openSoulDb(dbPath, { clock: () => fixedNow });
  store.addMilestone({ agentId: 'TestMaid', title: '昨日纪念', eventDate: '2026-12-29', remindBeforeDays: 3, annual: false, now: fixedNow });
  store.addMilestone({ agentId: 'TestMaid', title: '今日纪念', eventDate: '2026-12-30', remindBeforeDays: 3, annual: false, now: fixedNow });
  store.recordLeisureRun({ agentId: 'TestMaid', triggerKind: 'floor', mode: 'explore', summary: '真实探索', status: 'explored', now: fixedNow - 60000 });
  store.recordLeisureRun({ agentId: 'TestMaid', triggerKind: 'baseline', mode: 'rest', summary: '内部基线', status: 'ok', now: fixedNow });
  store.close();

  const payload = plugin.buildClientStatusPayload('TestMaid');
  assert.equal(payload.focus.upcomingMilestones.length, 2);
  assert.equal(payload.focus.upcomingMilestones[0].daysUntil, -1);
  assert.equal(payload.focus.upcomingMilestones[0].daysDiff, -1);
  assert.equal(payload.focus.upcomingMilestones[1].daysUntil, 0);
  assert.equal(payload.focus.upcomingMilestones[1].daysDiff, 0);
  assert.equal(payload.focus.latestLeisure?.trigger_kind, 'floor');

  const app = express();
  app.use(express.json());
  const adminApi = express.Router();
  plugin.registerRoutes(app, adminApi, {}, tmpDir);
  app.use('/admin_api', adminApi);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const det = await (await fetch(`http://127.0.0.1:${server.address().port}/admin_api/time-grain/agent/TestMaid`)).json();
    assert.equal(det.milestones.length, 2);
    for (const m of det.milestones) {
      assert.equal(typeof m.daysUntil, 'number');
      assert.ok(Number.isFinite(m.daysUntil));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
