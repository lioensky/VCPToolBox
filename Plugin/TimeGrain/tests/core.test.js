'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { injectContext, SLOT } = require('../core/inject');
const {
  resolveEmotionMeta,
  inferAffectCoords,
  intensityAt,
  projectAffects,
  buildAstrolabeNodes,
  ASTROLABE_PALETTE,
  WARM_PALETTE,
  COOL_PALETTE,
  getMultimodalMoodSnapshot,
  HOUR_MS
} = require('../core/affect');
const { detectScene, renderSoulContext } = require('../core/context');

test('injectContext preserves __oneRingMeta, symbols, frozen objects, and multimodal parts', () => {
  const sym = Symbol('trace');
  const systemMsg = Object.freeze({
    role: 'system',
    content: Object.freeze([
      Object.freeze({ type: 'text', text: `前缀 ${SLOT} 后缀` }),
      Object.freeze({ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } })
    ]),
    [sym]: 'keep-me'
  });
  const userMsg = Object.freeze({ role: 'user', content: `用户里提到 ${SLOT} 不应被替换` });
  const messages = [systemMsg, userMsg];
  Object.defineProperty(messages, '__oneRingMeta', {
    value: { agentName: '慈珩', frontendSource: 'Vchat', turnId: 't1' },
    enumerable: false,
    configurable: true
  });

  const res = injectContext(messages, '【此刻心境】\n· 心里正温暖');
  assert.equal(res.injected, true);
  assert.equal(res.count, 1);
  assert.notEqual(res.messages, messages);
  assert.deepEqual(res.messages.__oneRingMeta, { agentName: '慈珩', frontendSource: 'Vchat', turnId: 't1' });
  assert.equal(res.messages[0][sym], 'keep-me');
  assert.equal(res.messages[0].content[0].text, '前缀 【此刻心境】\n· 心里正温暖 后缀');
  assert.equal(res.messages[0].content[1].type, 'image_url');
  assert.equal(res.messages[1].content, `用户里提到 ${SLOT} 不应被替换`);
  assert.equal(messages[0].content[0].text, `前缀 ${SLOT} 后缀`);
});

test('injectContext skips when no system slot exists', () => {
  const messages = [{ role: 'user', content: `hello ${SLOT}` }];
  const res = injectContext(messages, 'dynamic');
  assert.equal(res.injected, false);
  assert.equal(res.messages, messages);
});

test('affect supports custom natural Chinese moods, half-life decay, linger echo, and mixed emotions', () => {
  const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
  const custom = resolveEmotionMeta('有点舍不得又带点骄傲');
  assert.equal(custom.moodLabel, '有点舍不得又带点骄傲');
  assert.ok(custom.halfLifeMs > 0);

  const warm = {
    id: 'a1', kind: 'warmth', mood_label: '温暖', reason: '冬竹子半夜来分享新歌单',
    valence: 1, arousal: 0.3, initial_strength: 0.8, half_life_ms: 8 * HOUR_MS,
    started_at: t0, status: 'active', resolved_at: null, residual_factor: 1
  };
  const concern = {
    id: 'a2', kind: 'concern', mood_label: '牵挂', reason: '冬竹子连续熬夜',
    valence: -1, arousal: 0.49, initial_strength: 0.8, half_life_ms: 8 * HOUR_MS,
    started_at: t0, status: 'active', resolved_at: null, residual_factor: 1
  };

  const p0 = projectAffects([warm, concern], t0);
  assert.equal(p0.mixed, true);
  assert.equal(p0.active.length, 2);

  // Repeated reads at the same timestamp must not double-decay
  assert.equal(intensityAt(warm, t0 + 8 * HOUR_MS), 0.4);
  assert.equal(intensityAt(warm, t0 + 8 * HOUR_MS), 0.4);

  // After 16 hours -> 0.2 -> echo stage
  const p16 = projectAffects([warm], t0 + 16 * HOUR_MS);
  assert.equal(p16.active.length, 0);
  assert.equal(p16.echo.length, 1);
  assert.equal(p16.echo[0].stage, 'echo');

  // After 32 hours -> 0.05 -> naturally faded
  const p32 = projectAffects([warm], t0 + 32 * HOUR_MS);
  assert.equal(p32.count, 0);
});

test('renderSoulContext preserves natural affect across scenes while filtering scene-specific interests', () => {
  const t0 = Date.UTC(2026, 11, 20, 12, 0, 0);
  const affects = [{
    id: 'a1', kind: 'concern', mood_label: '牵挂', reason: '冬竹子昨晚熬夜修 bug',
    valence: -1, arousal: 0.49, initial_strength: 0.7, half_life_ms: 8 * HOUR_MS,
    started_at: t0, status: 'active', resolved_at: null, residual_factor: 1
  }];
  const interests = [{ topic: '奇幻桌游吟游诗人剧本', progress_note: '构思了两段开场白', next_step: '和洛书对设定' }];

  const techScene = detectScene('帮我看看 SQLite 接口报错和测试用例怎么修');
  assert.equal(techScene, 'technical');

  const techOut = renderSoulContext({ scene: techScene, affects, interests, now: t0, budget: 600 });
  assert.match(techOut.text, /冬竹子昨晚熬夜修 bug/);
  assert.doesNotMatch(techOut.text, /【相处底线】|情绪收在心底|不影响事实判断和专业结论/);
  assert.match(techOut.text, /【此刻心境】/);
  assert.doesNotMatch(techOut.text, /奇幻桌游/);
  const techProse = techOut.text.split('【记录速查】')[0];
  assert.doesNotMatch(techProse, /intensity|valence|0\.7|亲密度/i);

  const casualOut = renderSoulContext({ scene: 'casual', affects, interests, now: t0, budget: 600 });
  assert.match(casualOut.text, /奇幻桌游吟游诗人剧本/);
  assert.doesNotMatch(casualOut.text, /【相处底线】|情绪收在心底/);
  const affectOnly = (scene) => renderSoulContext({ scene, affects, now: t0, includeToolHint: false }).text;
  assert.equal(affectOnly('technical'), affectOnly('casual'));
});

test('paused context keeps a nonempty pause marker without consuming pills', () => {
  const out = renderSoulContext({
    paused: true,
    pills: [{ id: 'p1', text: '单轮提醒内容' }]
  });
  assert.match(out.text, /已暂停动态状态注入/);
  assert.doesNotMatch(out.text, /【相处底线】|单轮提醒内容|【记录速查】/);
  assert.deepEqual(out.consumedPillIds, []);
});

test('an empty state has no mandatory relationship prose', () => {
  const out = renderSoulContext({ includeToolHint: false });
  assert.equal(out.text, '');
  assert.equal(out.usedChars, 0);
});

test('affect resolves literary Chinese mood roots and aggregates weighted valence/arousal', () => {
  const joyMeta = resolveEmotionMeta('亲手写出第三十九个音的恍惚与欢喜');
  assert.equal(joyMeta.kind, 'joy');
  assert.equal(joyMeta.valence, 1);
  assert.equal(joyMeta.arousal, 0.7);

  const delightMeta = resolveEmotionMeta('接手片场的跃跃欲试');
  assert.equal(delightMeta.kind, 'delight');
  assert.equal(delightMeta.valence, 1);
  assert.equal(delightMeta.arousal, 0.85);

  const admireMeta = resolveEmotionMeta('被否得心服口服');
  assert.equal(admireMeta.kind, 'admiration');
  assert.equal(admireMeta.valence, 1);
  assert.equal(admireMeta.arousal, 0.5);

  const shyMeta = resolveEmotionMeta('耳根发烫的羞窘');
  assert.equal(shyMeta.kind, 'embarrassment');
  assert.equal(shyMeta.valence, -0.2);
  assert.equal(shyMeta.arousal, 0.56);

  const jealousMeta = resolveEmotionMeta('酸溜溜的小吃味');
  assert.equal(jealousMeta.kind, 'disappointment');
  assert.equal(jealousMeta.valence, -1);
  assert.equal(jealousMeta.arousal, 0.35);

  const t0 = Date.UTC(2026, 11, 23, 1, 0, 0);
  const snap = getMultimodalMoodSnapshot([
    {
      id: 'w1', kind: 'joy', mood_label: '欢喜',
      valence: 1, arousal: 0.7, initial_strength: 0.6, half_life_ms: 4 * HOUR_MS,
      started_at: t0, status: 'active', resolved_at: null, residual_factor: 1
    },
    {
      id: 'w2', kind: 'concern', mood_label: '牵挂',
      valence: -1, arousal: 0.3, initial_strength: 0.4, half_life_ms: 4 * HOUR_MS,
      started_at: t0, status: 'active', resolved_at: null, residual_factor: 1
    }
  ], t0);
  assert.equal(snap.dominantMood, '欢喜');
  assert.equal(snap.valence, 0.2);
  assert.equal(snap.arousal, 0.54);
  assert.equal(snap.warmthHint, 'calm');
  assert.equal(snap.mixed, true);
});

test('multi-root clause grammar resolves literary compounds and explicit coordinate overrides', () => {
  assert.equal(resolveEmotionMeta('酣畅').kind, 'vigor');
  assert.equal(resolveEmotionMeta('刺痛').kind, 'sting');
  assert.equal(resolveEmotionMeta('如释重负').kind, 'relief');
  assert.equal(resolveEmotionMeta('警醒').kind, 'vigilance');

  const heavyClear = resolveEmotionMeta('沉重但通透');
  assert.equal(heavyClear.kind, 'clarity');
  assert.equal(heavyClear.valence, 0.32);
  assert.equal(heavyClear.arousal, 0.5);

  const reliefSting = resolveEmotionMeta('释然又刺痛');
  assert.equal(reliefSting.kind, 'sting');
  assert.equal(reliefSting.valence, 0.09);
  assert.equal(reliefSting.arousal, 0.44);

  const shyHappy = resolveEmotionMeta('害羞又开心');
  assert.equal(shyHappy.kind, 'joy');
  assert.equal(shyHappy.valence, 0.4);
  assert.equal(shyHappy.arousal, 0.63);

  const warmLaugh = resolveEmotionMeta('被人惦记名声的暖与好笑');
  assert.equal(warmLaugh.kind, 'amusement');
  assert.equal(warmLaugh.valence, 0.93);
  assert.equal(warmLaugh.arousal, 0.46);

  const shockCalm = resolveEmotionMeta('震撼后的平静');
  assert.equal(shockCalm.kind, 'serenity');
  assert.equal(shockCalm.valence, 0.55);
  assert.equal(shockCalm.arousal, 0.24);

  const overridden = resolveEmotionMeta('未收录诗意词', undefined, { valence: -0.65, arousal: 0.77 });
  assert.equal(overridden.valence, -0.65);
  assert.equal(overridden.arousal, 0.77);
});

test('projectAffects re-infers legacy custom rows, deduplicates duplicate labels, and builds spaced astrolabe nodes', () => {
  const t0 = Date.UTC(2026, 11, 23, 6, 0, 0);
  const reInferred = inferAffectCoords('酣畅', 0, 0.4, 'custom');
  assert.equal(reInferred.kind, 'vigor');
  assert.equal(reInferred.valence, 0.92);

  const rows = [
    { id: 'r1', kind: 'custom', mood_label: '酣畅', valence: 0, arousal: 0.4, initial_strength: 0.78, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' },
    { id: 'r2', kind: 'custom', mood_label: '酣畅', valence: 0, arousal: 0.4, initial_strength: 0.52, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' },
    { id: 'r3', kind: 'custom', mood_label: '刺痛', valence: 0, arousal: 0.4, initial_strength: 0.66, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' },
    { id: 'r4', kind: 'relief', mood_label: '如释重负', valence: 0, arousal: 0.4, initial_strength: 0.62, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' },
    { id: 'r5', kind: 'joy', mood_label: '害羞又开心', valence: 1, arousal: 0.7, initial_strength: 0.58, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' },
    { id: 'r6', kind: 'custom', mood_label: '警醒', valence: 0, arousal: 0.4, initial_strength: 0.54, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' },
    { id: 'r7', kind: 'custom', mood_label: '沉重但通透', valence: 0, arousal: 0.4, initial_strength: 0.48, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' },
    { id: 'r8', kind: 'custom', mood_label: '专注', valence: 0, arousal: 0.4, initial_strength: 0.42, half_life_ms: 6 * HOUR_MS, started_at: t0, status: 'active' }
  ];

  const proj = projectAffects(rows, t0);
  assert.equal(proj.active.filter((x) => x.moodLabel === '酣畅').length, 1);
  assert.equal(proj.active[0].intensity, 0.78);
  assert.equal(proj.active.find((x) => x.moodLabel === '害羞又开心').valence, 0.4);

  const nodes = buildAstrolabeNodes(rows, t0, 6);
  assert.equal(nodes.length, 6);
  assert.equal(nodes[0].moodLabel, '酣畅');
  assert.equal(nodes[0].color, ASTROLABE_PALETTE[0]);
  assert.ok(WARM_PALETTE.includes(nodes[0].color));
  assert.ok(COOL_PALETTE.includes(nodes.find((n) => n.moodLabel === '刺痛').color));
  assert.ok([...WARM_PALETTE, ...COOL_PALETTE].includes(nodes[5].color));

  const byAngle = nodes.slice().sort((a, b) => a.angle - b.angle);
  const minGap = (29.5 * Math.PI) / 180;
  for (let i = 0; i < byAngle.length; i++) {
    let diff = byAngle[(i + 1) % byAngle.length].angle - byAngle[i].angle;
    if (i === byAngle.length - 1) diff += Math.PI * 2;
    assert.ok(diff >= minGap, `Expected angular gap >= 29.5 deg, got ${(diff * 180 / Math.PI).toFixed(1)} deg`);
  }
});

test('soul-tool preserves sibling parameter aliases (note/emotion/summary/text) for affect, thread, and pill', async () => {
  const { openSoulDb } = require('../store/db');
  const { createSoulToolHandler } = require('../services/soul-tool');
  const store = openSoulDb(':memory:');
  try {
    const handler = createSoulToolHandler({ store });
    const affRes = await handler.processToolCall({
      agentName: '观澜',
      command: 'affect',
      emotion: '畅快得意又踏实',
      intensity: 0.82,
      note: '和冬竹子一起把日程工作台与指标兜底全套落盘验绿。'
    });
    assert.equal(affRes.status, 'success');
    assert.equal(affRes.result.mood, '畅快得意又踏实');
    assert.equal(affRes.result.reason, '和冬竹子一起把日程工作台与指标兜底全套落盘验绿。');

    const thrRes = await handler.processToolCall({
      agentName: '观澜',
      command: 'thread',
      action: 'open',
      topic: '回访本周实证复盘',
      note: '周五晚间对照真实结果看一遍偏差。'
    });
    assert.equal(thrRes.status, 'success');
    const threads = store.listThreads('观澜', { statuses: ['open'] });
    assert.equal(threads[0].title, '回访本周实证复盘');
    assert.equal(threads[0].summary, '周五晚间对照真实结果看一遍偏差。');

    const pillRes = await handler.processToolCall({
      agentName: '观澜',
      command: 'pill',
      note: '下轮回复简短直接一点。'
    });
    assert.equal(pillRes.status, 'success');
    assert.equal(pillRes.result.text, '下轮回复简短直接一点。');
  } finally {
    store.close();
  }
});
