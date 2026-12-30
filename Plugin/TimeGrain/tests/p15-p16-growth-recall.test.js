'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openSoulDb, SCHEMA_VERSION } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { renderSoulContext } = require('../core/context');
const { createMemoryBridge, scoreTextRelevance } = require('../services/memory-bridge');
const { createReflector, buildReflectPrompt, applyReflectionOutput } = require('../services/reflector');
const { runMetabolism, previewExperienceAudit, applyExperienceAuditAction } = require('../services/metabolism');
const { createSoulToolHandler } = require('../services/soul-tool');
const { createAgentSoulPlugin } = require('../index');

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i];
  return s;
}

// Lightweight deterministic semantic vector encoder for isolated tests (food/seafood, scifi/books, movies, games, photo, lute, style)
function makeFakeSemanticVector(text) {
  const s = String(text || '').toLowerCase();
  const v = [0, 0, 0, 0, 0, 0, 0, 0];
  if (/螃蟹|虾|海鲜|吃|饮食|食物|午餐|中午/.test(s)) v[0] += 1;
  if (/科幻|小说|读|书|书荒/.test(s)) v[1] += 1;
  if (/喜剧|电影|片子|观影/.test(s)) v[2] += 1;
  if (/格斗|游戏|街霸|对局/.test(s)) v[3] += 1;
  if (/摄影|长曝光|构图|相机/.test(s)) v[4] += 1;
  if (/古琴|泛音|调律|琴弦/.test(s)) v[5] += 1;
  if (/评审|代码取舍|先审再改|验证真实|诚实|不确定/.test(s)) v[6] += 1;
  if (/忌口|不吃海鲜|海鲜过敏/.test(s)) { v[0] += 0.9; v[7] += 0.6; }
  const norm = Math.hypot(...v);
  if (norm === 0) return [0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
  return v.map((x) => x / norm);
}

function createFakeContextBridge({ delayMs = 0, prefillQueryCache = false } = {}) {
  const stats = { embedBatchCalls: 0, embedTextCalls: 0, batchSizes: [] };
  const bridge = {
    recallMemory: async () => ({ direct: [], associated: [] }),
    async embedText(t) {
      stats.embedTextCalls += 1;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return makeFakeSemanticVector(t);
    },
    async embedBatch(arr) {
      stats.embedBatchCalls += 1;
      stats.batchSizes.push(arr.length);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return arr.map((t) => makeFakeSemanticVector(t));
    },
    getEmbeddingFromCache(t) {
      return prefillQueryCache ? makeFakeSemanticVector(t) : null;
    },
    cosineSimilarity: (a, b) => dot(a, b)
  };
  return { bridge, stats };
}

function makeUnrelatedPreferences(count = 100) {
  const topics = [
    ['电影偏好', '喜欢看科幻片和喜剧电影'],
    ['游戏偏好', '喜欢玩横版格斗游戏'],
    ['摄影兴趣', '喜欢拍夜景长曝光和城市街景'],
    ['音乐收藏', '喜欢听室内乐和后摇专辑'],
    ['运动记录', '喜欢傍晚慢跑和羽毛球'],
    ['文学偏好', '喜欢读推理短篇和散文随笔'],
    ['旅行想法', '喜欢逛老书店和博物馆'],
    ['茶饮习惯', '喜欢泡乌龙茶和冷萃绿茶'],
    ['桌游偏好', '喜欢合作解谜类桌游'],
    ['播客偏好', '喜欢听历史考据与天文科普']
  ];
  const out = [];
  for (let i = 0; i < count; i++) {
    const [k, v] = topics[i % topics.length];
    out.push({ key: `${k}_${i + 1}`, value: `${v}（第${i + 1}条记录）` });
  }
  return out;
}

test('A38: experience value gate rejects CLI commands, paths, env params, and commit hashes while allowing technical principles', () => {
  const now = Date.UTC(2026, 11, 25, 9, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  const tool = createSoulToolHandler({ store, clock: () => now });
  try {
    return (async () => {
      const badCases = [
        '执行 git push -u origin main --tags 发布仓库',
        '跑单测用 node --test tests/*.test.js',
        '修复位于 services/reflector.js:346 的游标问题',
        '设置 AGENTSOUL_CONTEXT_BUDGET=1100 生效',
        '确认提交 commit a8cdac6 已推送到远端'
      ];
      for (const guidance of badCases) {
        const res = await tool.processToolCall(
          { command: 'experience', action: 'add', scene: 'technical', guidance },
          { agentName: '慈珩' }
        );
        assert.equal(res.status, 'error', `should reject: ${guidance}`);
        assert.equal(res.reason, 'operational_command_or_path');
      }

      // Genuine technical engineering principle MUST be allowed
      const good = await tool.processToolCall(
        {
          command: 'experience',
          action: 'add',
          scene: 'technical',
          trigger: '排查异常且无直接证据时',
          guidance: '先坦诚说明不确定性，再继续核验一手证据，不武断归因'
        },
        { agentName: '慈珩' }
      );
      assert.equal(good.status, 'success');
      assert.equal(good.result.status, 'trial');

      // Reflector output gate filters operational items while admitting genuine principles
      const { applied } = applyReflectionOutput(
        store,
        '慈珩',
        {
          experiences: [
            { scene: 'technical', trigger: '打包时', guidance: '运行 npm run build 检查前端' },
            { scene: 'technical', trigger: '跨插件修改后', guidance: '不仅看单测，还需核对真实宿主接口契约', note: 'ToolCallRecord 契约教训' }
          ]
        },
        { now, sourceKey: 'msg:1-5' }
      );
      assert.equal(applied.filteredOperationalExperiences, 1);
      assert.equal(applied.experiences.length, 1);
      assert.equal(store.listExperiences('慈珩', { statuses: ['trial'] }).length, 2);
    })().finally(() => store.close());
  } catch (err) {
    store.close();
    throw err;
  }
});

test('A38+A39: interest pause/archive never deletes habits formed around it', async () => {
  const now = Date.UTC(2026, 11, 25, 9, 5, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    const intRes = store.addInterest({ agentId: '慈珩', topic: '古琴泛音', progressNote: '在琢磨余韵留白', now });
    const exp1 = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '表达复杂情绪时',
      guidance: '学会适当留白，不必把每句话都解释满',
      evidenceNote: '琢磨古琴留白时悟出',
      now
    });
    const exp2 = store.addExperience({
      agentId: '慈珩',
      scene: 'global',
      triggerCue: '节奏偏急时',
      guidance: '先稳住呼吸再回应',
      evidenceNote: '练琴节奏感迁移',
      now
    });
    store.updateInterest('慈珩', intRes.interest.id, { status: 'paused' }, now + 1000);
    assert.equal(store.listExperiences('慈珩', { statuses: ['active', 'trial'] }).length, 2);

    store.updateInterest('慈珩', intRes.interest.id, { status: 'archived' }, now + 2000);
    const remaining = store.listExperiences('慈珩', { statuses: ['active', 'trial'] }).map((e) => e.id);
    assert.ok(remaining.includes(exp1.id));
    assert.ok(remaining.includes(exp2.id));
  } finally {
    store.close();
  }
});

test('A40: with >12 active habits, early relevant trial experience is selected into reflector and corroborated to active', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-p15-a40-'));
  const baseNow = Date.UTC(2026, 11, 25, 10, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => baseNow });
  try {
    // Seed early relevant trial experience
    const earlyTrial = store.addExperience({
      agentId: '慈珩',
      scene: 'technical',
      triggerCue: '代码评审做取舍时',
      guidance: '先辨清核心需求边界，不为假设性风险堆叠冗余防御',
      evidenceNote: '第一次评审复盘',
      sourceKey: 'msg:1-10',
      now: baseNow - 72 * HOUR_MS
    });
    // Seed 15 newer active habits (would completely push earlyTrial out of a naive slice(0, 12))
    for (let i = 1; i <= 15; i++) {
      const row = store.addExperience({
        agentId: '慈珩',
        scene: 'casual',
        triggerCue: `日常聊天场景${i}`,
        guidance: `保持自然呼吸感和第${i}种温暖停顿`,
        status: 'active',
        now: baseNow - i * HOUR_MS
      });
      assert.equal(row.status, 'active');
    }

    const dailyDir = path.join(tmpDir, 'dn', '慈珩');
    fs.mkdirSync(dailyDir, { recursive: true });
    const dPath = path.join(dailyDir, '2026-12-25-review.txt');
    fs.writeFileSync(dPath, '今天又一次在代码评审做取舍时，果断砍掉过度防御，优先保住核心需求边界。');
    const dt = new Date(baseNow - 5 * 60000);
    fs.utimesSync(dPath, dt, dt);

    let capturedPrompt = '';
    const reflector = createReflector({
      store,
      clock: () => baseNow,
      projectRoot: tmpDir,
      oneRingDir: path.join(tmpDir, 'or'),
      dailyNoteRoot: path.join(tmpDir, 'dn'),
      agentDir: path.join(tmpDir, 'ag'),
      config: { enabled: true, model: 'mock' },
      llmCaller: async ({ userPrompt }) => {
        capturedPrompt = userPrompt;
        return JSON.stringify({
          summary: '第二次独立评审验证了克制防御的原则',
          supportExperienceIds: [{ id: earlyTrial.id, note: '圣诞节代码评审再次果断聚焦核心边界' }]
        });
      }
    });

    const report = await reflector.reflectAgent('慈珩', { force: true });
    assert.equal(report.status, 'ok');
    assert.match(capturedPrompt, new RegExp(earlyTrial.id), 'early trial experience MUST appear in reflector prompt');

    const promoted = store.listExperiences('慈珩', { statuses: ['active'] }).find((e) => e.id === earlyTrial.id);
    assert.ok(promoted, 'trial experience should be promoted to active after 2nd independent corroboration');
    assert.equal(promoted.support_count, 2);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('A41: duplicate source, same-event diary summary (>3h later), recall never inflate support_count; different conditions stay separate; counterexample retires', () => {
  const t0 = Date.UTC(2026, 11, 25, 8, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => t0 });
  try {
    const exp = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '对方烦躁吐苦水时',
      guidance: '先安静倾听陪伴，不要急着端出长清单解决方案',
      evidenceNote: '昨晚聊到加班烦躁，她先陪我听完没列清单',
      sourceKey: 'msg:100-110',
      now: t0
    });
    assert.equal(exp.support_count, 1);

    // 1. Same sourceKey even 10 hours later -> must NOT increment
    const dupSource = store.supportExperience('慈珩', exp.id, {
      evidenceNote: '重新反刍同一批消息',
      sourceKey: 'msg:100-110',
      now: t0 + 10 * HOUR_MS
    });
    assert.equal(dupSource.incremented, false);
    assert.equal(dupSource.reason, 'duplicate_source');
    assert.equal(dupSource.experience.support_count, 1);

    // 2. Different sourceKey (diary) summarizing the SAME event 5 hours later -> must NOT increment
    const sameEvent = store.supportExperience('慈珩', exp.id, {
      evidenceNote: '闲时反刍印证：昨晚聊到加班烦躁，先陪我听完没列清单',
      sourceKey: 'diary:2026-12-25.txt',
      now: t0 + 5 * HOUR_MS
    });
    assert.equal(sameEvent.incremented, false);
    assert.equal(sameEvent.reason, 'duplicate_event');
    assert.equal(sameEvent.experience.support_count, 1);

    // 3. Repeated context recall -> must NOT increment
    renderSoulContext({
      scene: 'casual',
      experiences: [exp],
      queryText: '我今天烦躁吐苦水',
      now: t0 + 6 * HOUR_MS
    });
    assert.equal(store.listExperiences('慈珩')[0].support_count, 1);

    // 4. Independent event with new wording 2 days later -> DOES increment!
    const indep = store.supportExperience('慈珩', exp.id, {
      evidenceNote: '周六午后项目受挫时，先顺着情绪聊了两句让气氛松下来',
      sourceKey: 'msg:240-255',
      now: t0 + 48 * HOUR_MS
    });
    assert.equal(indep.incremented, true);
    assert.equal(indep.experience.support_count, 2);

    // 5. Same guidance text under a DISTINCT condition (technical vs casual) stays separate
    const techExp = store.addExperience({
      agentId: '慈珩',
      scene: 'technical',
      triggerCue: '紧急线上故障排查时',
      guidance: '先安静倾听陪伴，不要急着端出长清单解决方案',
      now: t0 + 72 * HOUR_MS
    });
    assert.notEqual(techExp.id, exp.id);

    // 6. Counterexample retires the experience instead of incrementing
    applyReflectionOutput(store, '慈珩', { retireExperienceIds: [techExp.id] }, { now: t0 + 75 * HOUR_MS });
    assert.equal(store.listExperiences('慈珩', { statuses: ['retired'] })[0].id, techExp.id);
  } finally {
    store.close();
  }
});

test('A42: read-only experience audit preview mutates zero rows; confirmed apply is traceable and reversible', () => {
  const now = Date.UTC(2026, 11, 25, 11, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    const noise = store.addExperience({
      agentId: '慈珩',
      scene: 'technical',
      triggerCue: '运行测试',
      guidance: '执行 npm run build 检查编译结果',
      now
    });
    const p1 = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '对方疲惫时',
      guidance: '先放慢语速简短关心一下，不要催着解决正事',
      evidenceNote: '依据A',
      now: now - 10 * HOUR_MS
    });
    const p2 = store.addExperience({
      agentId: '慈珩',
      scene: 'casual',
      triggerCue: '对方疲惫时',
      guidance: '先放慢语速简短关心，少催促先休息',
      evidenceNote: '依据B',
      now: now - 2 * HOUR_MS
    });
    // Opposite polarity pair -> must be flagged as conflict, NOT merged
    store.addExperience({
      agentId: '慈珩',
      scene: 'global',
      triggerCue: '做架构评审时',
      guidance: '优先给出完整详尽的多方案对比分析',
      now
    });
    store.addExperience({
      agentId: '慈珩',
      scene: 'global',
      triggerCue: '做架构评审时',
      guidance: '不要给出完整详尽的多方案对比分析，只留结论',
      now
    });

    const beforeSnapshot = JSON.stringify(store.listExperiences('慈珩', { statuses: ['active', 'trial', 'retired'] }));
    const preview = previewExperienceAudit(store, '慈珩');
    const afterSnapshot = JSON.stringify(store.listExperiences('慈珩', { statuses: ['active', 'trial', 'retired'] }));

    assert.equal(preview.readOnly, true);
    assert.equal(afterSnapshot, beforeSnapshot, 'preview MUST NOT mutate SQLite');
    assert.equal(preview.cleanupCandidates.length, 1);
    assert.equal(preview.cleanupCandidates[0].id, noise.id);
    assert.equal(preview.consolidationGroups.length, 1);
    assert.equal(preview.consolidationGroups[0].conservativelyVerifiedSupportCount, 1);
    assert.ok(preview.potentialConflicts.length >= 1);

    // Apply retire operational noise + verify restore
    const retiredRes = applyExperienceAuditAction(store, '慈珩', { kind: 'retire_operational', id: noise.id }, now + 1000);
    assert.equal(retiredRes.status, 'applied');
    const restored = store.restoreExperience('慈珩', noise.id, '人工撤回归档', now + 2000);
    assert.equal(restored.status, 'trial');

    // Apply consolidation group -> conservative support count preserved (1, NOT 2) + sibling reversible
    const g = preview.consolidationGroups[0];
    const mergedRes = applyExperienceAuditAction(
      store,
      '慈珩',
      {
        kind: 'consolidate_group',
        keepId: g.keepId,
        memberIds: g.memberIds,
        candidateGuidance: g.candidateGuidance,
        candidateTriggerCue: g.candidateTriggerCue
      },
      now + 3000
    );
    assert.equal(mergedRes.status, 'applied');
    assert.equal(mergedRes.supportCount, 1);
    assert.equal(mergedRes.retiredIds.length, 1);
    assert.match(mergedRes.experience.evidence_note, /归并自/);
    const otherId = g.memberIds.find((id) => id !== g.keepId);
    assert.ok(otherId === p1.id || otherId === p2.id);
    assert.equal(store.restoreExperience('慈珩', otherId, '恢复原条', now + 4000).status, 'trial');
  } finally {
    store.close();
  }
});

test('A43+A44: 《被时间埋起来的螃蟹》 — 3 phrasings × 5 natural questions across cold-start semantic, warm-cache semantic, pure lexical fallback, and cross-domain generalization', async () => {
  const phrasings = [
    { label: 'A', key: '饮食偏好', value: '螃蟹' },
    { label: 'B', key: '喜欢吃的食物', value: '螃蟹' },
    { label: 'C', key: '海鲜偏好', value: '喜欢吃螃蟹' }
  ];
  const naturalQuestions = [
    '我喜欢吃什么',
    '我爱吃什么',
    '今天中午有什么我爱吃的',
    '我平时有什么饮食偏好',
    '我有什么喜欢的海鲜'
  ];
  const unrelated = makeUnrelatedPreferences(100);
  const now = Date.UTC(2026, 11, 25, 11, 30, 0);

  // 1. Semantic Bridge COLD START (empty cache on Turn 1 via real plugin.processMessages!)
  const coldReport = { hits: 0, total: 0 };
  for (const p of phrasings) {
    for (const q of naturalQuestions) {
      const { bridge, stats } = createFakeContextBridge({ delayMs: 0, prefillQueryCache: false });
      const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
      await plugin.initialize(
        { AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' },
        { contextBridge: bridge }
      );
      try {
        const store = plugin.getStore();
        store.setFact({ agentId: '慈珩', category: 'preference', key: p.key, value: p.value, now: now - 365 * 24 * HOUR_MS });
        for (let i = 0; i < unrelated.length; i++) {
          store.setFact({ agentId: '慈珩', category: 'preference', key: unrelated[i].key, value: unrelated[i].value, now: now - (100 - i) * HOUR_MS });
        }
        const out = await plugin.processMessages([
          { role: 'system', content: '{{AgentSoul::慈珩}}' },
          { role: 'user', content: q }
        ]);
        coldReport.total += 1;
        if (getInjectedCombinedText(out).includes('螃蟹')) coldReport.hits += 1;
        assert.ok(stats.embedBatchCalls >= 2, 'should warm ALL 101+ facts across multiple batches on Turn 1');
      } finally {
        await plugin.shutdown();
      }
    }
  }
  assert.equal(coldReport.hits, 15, `cold-start semantic expected 15/15, got ${coldReport.hits}/${coldReport.total}`);

  // 2. Semantic Bridge WARM CACHE (no new embed calls needed on Turn 2)
  const { bridge: warmBridge, stats: warmStats } = createFakeContextBridge({ delayMs: 0, prefillQueryCache: true });
  const warmPlugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await warmPlugin.initialize(
    { AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' },
    { contextBridge: warmBridge }
  );
  try {
    const store = warmPlugin.getStore();
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '螃蟹', now: now - 365 * 24 * HOUR_MS });
    for (let i = 0; i < unrelated.length; i++) {
      store.setFact({ agentId: '慈珩', category: 'preference', key: unrelated[i].key, value: unrelated[i].value, now: now - (100 - i) * HOUR_MS });
    }
    await warmPlugin.processMessages([
      { role: 'system', content: '{{AgentSoul::慈珩}}' },
      { role: 'user', content: '我爱吃什么' }
    ]);
    const callsAfterWarm = warmStats.embedBatchCalls;
    const warmOut = await warmPlugin.processMessages([
      { role: 'system', content: '{{AgentSoul::慈珩}}' },
      { role: 'user', content: '我爱吃什么' }
    ]);
    assert.match(getInjectedCombinedText(warmOut), /螃蟹/);
    assert.equal(warmStats.embedBatchCalls, callsAfterWarm, 'warm cache should issue zero extra embed batches');
  } finally {
    await warmPlugin.shutdown();
  }

  // 3. Pure Local Lexical Fallback (contextBridge = null) — natural questions + direct entity with LONG candidate text
  let lexHits = 0;
  let lexTotal = 0;
  const lexStore = openSoulDb(':memory:', { clock: () => now });
  try {
    for (const p of phrasings) {
      const fCrab = { id: 'f_crab', category: 'preference', key: p.key, value: p.value, scope: 'global', valid_until: null };
      const allFacts = [
        ...unrelated.map((u, idx) => ({ id: `u_${idx}`, category: 'preference', key: u.key, value: u.value, scope: 'global', valid_until: null })),
        fCrab
      ];
      for (const q of naturalQuestions) {
        lexTotal += 1;
        const rendered = renderSoulContext({ scene: 'casual', facts: allFacts, queryText: q, now, budget: 1100 });
        if (rendered.text.includes('螃蟹')) lexHits += 1;
      }
      // Direct entity query even when candidate is long (60+ chars)
      const longCrab = {
        id: 'f_long',
        category: 'preference',
        key: p.key,
        value: '每年秋天只要有空就特别想找个馆子清蒸几只膏肥黄满的大闸螃蟹再配点姜醋慢慢剥着吃特别解馋',
        scope: 'global',
        valid_until: null
      };
      const directOut = renderSoulContext({
        scene: 'casual',
        facts: [...allFacts.slice(0, 100), longCrab],
        queryText: '螃蟹',
        now,
        budget: 1100
      });
      assert.match(directOut.text, /大闸螃蟹/, `direct entity query must beat long candidate dilution for phrasing ${p.label}`);
    }
    // Separately record honest lexical fallback score (no domain synonym hardcoding; A44 requires separate reporting)
    assert.ok(lexHits >= 8, `pure lexical fallback expected >=8/15 (up from baseline 7/15), got ${lexHits}/${lexTotal}`);

    // 4. Cross-domain generalization (no food/crab hardcoding): reading preference buried under 100 non-book preferences
    const nonBookTopics = [
      ['饮食偏好', '喜欢吃川菜和小笼包'],
      ['运动记录', '喜欢夜跑和骑行'],
      ['音乐偏好', '喜欢听爵士乐和古风'],
      ['咖啡习惯', '喜欢手冲浅烘埃塞']
    ];
    const buriedFacts = [];
    for (let i = 0; i < 100; i++) {
      const [k, v] = nonBookTopics[i % nonBookTopics.length];
      buriedFacts.push({ id: `nb_${i}`, category: 'preference', key: `${k}_${i}`, value: v, scope: 'global', valid_until: null });
    }
    buriedFacts.push({ id: 'book_old', category: 'preference', key: '阅读偏好', value: '喜欢读硬科幻小说', scope: 'global', valid_until: null });
    // 4a. Pure lexical fallback with shared verb ("读")
    const bookLex = renderSoulContext({
      scene: 'casual',
      facts: buriedFacts,
      queryText: '周末有什么我喜欢读的书',
      now,
      budget: 1100
    });
    assert.match(bookLex.text, /硬科幻小说/, 'cross-domain lexical recall must surface buried reading preference');
    // 4b. Semantic bridge cold-start with zero shared characters ("周末书荒了有什么我爱看的书")
    const { bridge: bookBridge } = createFakeContextBridge({ delayMs: 0, prefillQueryCache: false });
    const bookPlugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
    await bookPlugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' }, { contextBridge: bookBridge });
    try {
      const bs = bookPlugin.getStore();
      bs.setFact({ agentId: '慈珩', category: 'preference', key: '阅读偏好', value: '喜欢读硬科幻小说', now: now - 365 * 24 * HOUR_MS });
      for (let i = 0; i < 100; i++) {
        const [k, v] = nonBookTopics[i % nonBookTopics.length];
        bs.setFact({ agentId: '慈珩', category: 'preference', key: `${k}_${i}`, value: v, now: now - (100 - i) * HOUR_MS });
      }
      const bookSemOut = await bookPlugin.processMessages([
        { role: 'system', content: '{{AgentSoul::慈珩}}' },
        { role: 'user', content: '周末书荒了有什么我爱看的书' }
      ]);
      assert.match(getInjectedCombinedText(bookSemOut), /硬科幻小说/, 'cross-domain semantic recall must surface buried reading preference on Turn 1');
    } finally {
      await bookPlugin.shutdown();
    }
  } finally {
    lexStore.close();
  }
});

test('A45+A46: 8 unrelated temporary states never crowd out relevant crab preference; relevant restriction coexists then expires cleanly; multi-value preferences coexist & scoped revoke', () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  const tool = createSoulToolHandler({ store, clock: () => now });
  try {
    return (async () => {
      // Multi-value coexistence under identical key (A46)
      await tool.processToolCall({ command: 'remember', category: 'preference', key: '饮食偏好', value: '喜欢吃螃蟹', scope: 'global' }, { agentName: '慈珩' });
      await tool.processToolCall({ command: 'remember', category: 'preference', key: '饮食偏好', value: '喜欢吃虾', scope: 'global' }, { agentName: '慈珩' });
      // Also a technical-scoped entry sharing same key name to test strict scope isolation
      await tool.processToolCall({ command: 'remember', category: 'preference', key: '饮食偏好', value: '加班点外卖要清淡', scope: 'technical' }, { agentName: '慈珩' });

      const activeGlobal = store.getActiveFactsForScene('慈珩', 'casual', now);
      assert.equal(activeGlobal.filter((f) => f.key === '饮食偏好').length, 2);

      // Add 8 unrelated temporary states (A45)
      for (let i = 1; i <= 8; i++) {
        store.setFact({
          agentId: '慈珩',
          category: 'fact',
          key: `临时日程${i}`,
          value: `下午${i}点开会`,
          validUntil: now + 24 * HOUR_MS,
          now
        });
      }

      const withUnrelatedTemp = renderSoulContext({
        scene: 'casual',
        facts: store.getActiveFactsForScene('慈珩', 'casual', now),
        queryText: '我爱吃什么',
        now,
        budget: 1100
      });
      assert.match(withUnrelatedTemp.text, /喜欢吃螃蟹/, '8 unrelated temporary states must NOT crowd out relevant crab preference');
      assert.match(withUnrelatedTemp.text, /喜欢吃虾/);

      // Add relevant temporary restriction (72h) — MUST NOT supersede permanent crab/shrimp!
      store.setFact({
        agentId: '慈珩',
        category: 'preference',
        key: '饮食偏好',
        value: '这周吃药暂时忌口不吃海鲜',
        validUntil: now + 72 * HOUR_MS,
        now
      });
      const bothOut = renderSoulContext({
        scene: 'casual',
        facts: store.getActiveFactsForScene('慈珩', 'casual', now),
        queryText: '今天中午想吃螃蟹海鲜',
        now,
        budget: 1100
      });
      assert.match(bothOut.text, /暂时忌口不吃海鲜/);
      assert.match(bothOut.text, /喜欢吃螃蟹/);

      // After 72h, temporary restriction expires while permanent crab & shrimp remain intact
      const afterExpire = store.getActiveFactsForScene('慈珩', 'casual', now + 73 * HOUR_MS);
      assert.equal(afterExpire.some((f) => f.value.includes('忌口')), false);
      assert.equal(afterExpire.some((f) => f.value === '喜欢吃螃蟹'), true);
      assert.equal(afterExpire.some((f) => f.value === '喜欢吃虾'), true);

      // Scoped revoke by value removes ONLY crab, preserving shrimp & technical-scope entry (A46)
      const rev = await tool.processToolCall({
        command: 'remember',
        action: 'revoke',
        category: 'preference',
        key: '饮食偏好',
        value: '螃蟹',
        scope: 'global'
      }, { agentName: '慈珩' });
      assert.equal(rev.status, 'success');
      assert.equal(rev.result.value, '喜欢吃螃蟹');
      const afterRevokeCasual = store.getActiveFactsForScene('慈珩', 'casual', now + 73 * HOUR_MS);
      assert.equal(afterRevokeCasual.some((f) => f.value === '喜欢吃螃蟹'), false);
      assert.equal(afterRevokeCasual.some((f) => f.value === '喜欢吃虾'), true);
      const afterRevokeTech = store.getActiveFactsForScene('慈珩', 'technical', now + 73 * HOUR_MS);
      assert.equal(afterRevokeTech.some((f) => f.value === '加班点外卖要清淡'), true);
    })().finally(() => store.close());
  } catch (err) {
    store.close();
    throw err;
  }
});

test('A47: revoked fact older than 50 inactive changes still triggers anti-resurrection; clear_revoked removes it permanently', async () => {
  const now = Date.UTC(2026, 11, 25, 12, 30, 0);
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' });
  try {
    const store = plugin.getStore();
    assert.equal(SCHEMA_VERSION, 4);
    const oldCrab = store.setFact({
      agentId: '慈珩',
      category: 'preference',
      key: '饮食偏好',
      value: '喜欢吃大闸螃蟹',
      now: now - 200 * HOUR_MS
    }).fact;
    store.revokeFact('慈珩', { id: oldCrab.id, now: now - 150 * HOUR_MS });

    // Create 65 newer inactive facts (> 50)
    for (let i = 1; i <= 65; i++) {
      const f = store.setFact({
        agentId: '慈珩',
        category: 'fact',
        key: `旧键_${i}`,
        value: `旧值_${i}`,
        now: now - (100 - i) * HOUR_MS
      }).fact;
      store.revokeFact('慈珩', { id: f.id, now: now - (99 - i) * HOUR_MS });
    }

    const out = await plugin.processMessages([
      { role: 'system', content: '[[旧日记]] 冬竹子去年说最喜欢吃大闸螃蟹。\n{{AgentSoul::慈珩}}' },
      { role: 'user', content: '晚上吃什么呀' }
    ]);
    assert.match(getInjectedCombinedText(out), /喜欢吃大闸螃蟹」已被撤回/);

    // Explicit cleanup permanently deletes revoked records; must NOT resurrect
    await plugin.processToolCall({ command: 'manage', action: 'clear_revoked' }, { agentName: '慈珩' });
    assert.equal(store.listInactiveFacts('慈珩').length, 0);
    const outCleared = await plugin.processMessages([
      { role: 'system', content: '[[旧日记]] 冬竹子去年说最喜欢吃大闸螃蟹。\n{{AgentSoul::慈珩}}' },
      { role: 'user', content: '晚上吃什么呀' }
    ]);
    assert.doesNotMatch(getInjectedCombinedText(outCleared), /喜欢吃大闸螃蟹」已被撤回/);
  } finally {
    await plugin.shutdown();
  }
});

test('A48: with >35 active facts, reflector still retrieves early relevant preference at #55 without inflating support_count', () => {
  const now = Date.UTC(2026, 11, 25, 13, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    const target = store.setFact({
      agentId: '慈珩',
      category: 'preference',
      key: '饮食偏好',
      value: '喜欢吃螃蟹',
      now: now - 200 * HOUR_MS
    }).fact;
    for (let i = 1; i <= 59; i++) {
      store.setFact({
        agentId: '慈珩',
        category: 'preference',
        key: `其他偏好_${i}`,
        value: `喜欢听第${i}首室内乐`,
        now: now - (60 - i) * HOUR_MS
      });
    }
    const bridge = createMemoryBridge(null);
    const { userPrompt } = buildReflectPrompt({
      agentId: '慈珩',
      currentState: { facts: store.listFacts('慈珩', { now }), experiences: [], affects: [], threads: [], interests: [] },
      messages: [{ id: 1, timestamp: '2026-12-25', source: 'Vchat', sender: '冬竹子', content: '今晚想去吃清蒸螃蟹' }],
      diaries: [],
      scoreItems: bridge.scoreItemsForTurn
    });
    assert.match(userPrompt, new RegExp(target.id));
    assert.match(userPrompt, /喜欢吃螃蟹/);
  } finally {
    store.close();
  }
});

test('A49: paused interest is recalled as read-only historical note when queried without reactivation or scheduling', async () => {
  const now = Date.UTC(2026, 11, 25, 13, 30, 0);
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' });
  try {
    const store = plugin.getStore();
    const paused = store.addInterest({
      agentId: '慈珩',
      topic: '古琴泛音调律',
      progressNote: '之前刚整理完七弦定音草稿',
      now
    }).interest;
    store.updateInterest('慈珩', paused.id, { status: 'paused' }, now + 1000);

    const archived = store.addInterest({
      agentId: '慈珩',
      topic: '废旧水彩临摹',
      progressNote: '早已放弃',
      now
    }).interest;
    store.updateInterest('慈珩', archived.id, { status: 'archived' }, now + 1000);

    const out = await plugin.processMessages([
      { role: 'system', content: '{{AgentSoul::慈珩}}' },
      { role: 'user', content: '还记得之前琢磨过的古琴泛音调律吗' }
    ]);
    assert.match(getInjectedCombinedText(out), /曾搁置的旧兴趣/);
    assert.match(getInjectedCombinedText(out), /古琴泛音调律/);
    assert.match(getInjectedCombinedText(out), /未恢复活跃/);
    assert.doesNotMatch(getInjectedCombinedText(out), /废旧水彩临摹/);
    assert.equal(store.listInterests('慈珩', { statuses: ['paused'] })[0].id, paused.id);
    assert.equal(store.listInterests('慈珩', { statuses: ['active'] }).length, 0);
    assert.equal(store.listPendingContinuations('慈珩').length, 0);
  } finally {
    await plugin.shutdown();
  }
});

test('metabolism merge_fact never conflates distinct preference values', () => {
  const now = Date.UTC(2026, 11, 25, 14, 0, 0);
  const store = openSoulDb(':memory:', { clock: () => now });
  try {
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '平时特别喜欢吃螃蟹', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '海鲜喜好', value: '平时特别喜欢吃大虾', now });
    const report = runMetabolism(store, '慈珩', { now, autoApplyLowRisk: true });
    assert.equal(report.pendingProposals.filter((p) => p.kind === 'merge_fact').length, 0);
    assert.ok(scoreTextRelevance('螃蟹', '大虾', '') < 0.18);
  } finally {
    store.close();
  }
});
