'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openSoulDb, SCHEMA_VERSION, isSingletonPreferenceKey } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { resolveRequestIdentity } = require('../core/identity');
const { detectScene, renderSoulContext } = require('../core/context');
const {
  inspectQueryCleanup,
  buildCleanSearchQuery,
  extractRecalledDiaryContext,
  buildFactRetrievalView
} = require('../core/cognition-view');
const { createMemoryBridge, scoreTextRelevance } = require('../services/memory-bridge');
const { createAgentSoulPlugin } = require('../index');

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i];
  return s;
}

function makeSemanticVector(text) {
  const s = String(text || '').toLowerCase();
  const v = [0, 0, 0, 0, 0, 0, 0, 0];
  if (/电影|观影|喜剧片|科幻片|片子|窝在沙发|看点什么|影单/.test(s)) v[0] += 1;
  if (/螃蟹|虾|鲈鱼|海鲜|饮食|爱吃|忌口|吃什么|清蒸/.test(s)) v[1] += 1;
  if (/游戏|格斗|箱庭|桌游|解谜|玩点什么/.test(s)) v[2] += 1;
  if (/读书|阅读|小说|硬科幻|考据|随笔|书荒|书单/.test(s)) v[3] += 1;
  if (/sqlite|报错|房贷|星期几|等额本息/.test(s)) v[4] += 1;
  if (/热拿铁|冰咖啡|咖啡/.test(s)) v[5] += 1;
  if (/火锅|辣火锅|清汤锅/.test(s)) v[6] += 1;
  const norm = Math.hypot(...v);
  if (norm === 0) return [0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02];
  return v.map((x) => x / norm);
}

function makeControllableBridge({
  delayMs = 0,
  batchDelayMap = null,
  throwOnEmbed = false,
  hostUserCache = new Map(),
  onEmbedBatch = null
} = {}) {
  const stats = { embedBatchCalls: 0, embedTextCalls: 0, totalTexts: 0, batches: [] };
  const bridge = {
    recallMemory: async () => ({ direct: [], associated: [] }),
    getEmbeddingFromCache(text, role) {
      if (role === 'user' && hostUserCache.has(text)) return hostUserCache.get(text);
      return null;
    },
    async embedText(text) {
      stats.embedTextCalls += 1;
      stats.totalTexts += 1;
      if (throwOnEmbed) throw new Error('upstream_unavailable');
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return makeSemanticVector(text);
    },
    async embedBatch(arr) {
      stats.embedBatchCalls += 1;
      stats.totalTexts += arr.length;
      stats.batches.push(arr.length);
      if (typeof onEmbedBatch === 'function') onEmbedBatch(arr, stats.embedBatchCalls);
      if (throwOnEmbed) throw new Error('upstream_unavailable');
      const d = batchDelayMap ? (batchDelayMap[stats.embedBatchCalls] ?? delayMs) : delayMs;
      if (d > 0) await new Promise((r) => setTimeout(r, d));
      return arr.map((t) => makeSemanticVector(t));
    },
    cosineSimilarity: (a, b) => dot(a, b)
  };
  return { bridge, stats };
}

function makeRealisticBaselineFacts() {
  return [
    {
      id: 'fct_legacy_movie',
      category: 'fact',
      key: 'movie_preference',
      value: '冬竹子平时偏爱硬科幻电影，之前还聊过几部星际旅行题材的经典片子，很喜欢慢节奏的叙事氛围。',
      scope: 'global',
      valid_until: null
    },
    {
      id: 'fct_new_comedy',
      category: 'preference',
      key: 'movie_genre',
      value: '冬竹子喜欢看喜剧片。',
      scope: 'global',
      valid_until: null
    },
    {
      id: 'fct_new_scifi',
      category: 'preference',
      key: 'movie_genre',
      value: '冬竹子喜欢看科幻片。',
      scope: 'global',
      valid_until: null
    },
    {
      id: 'fct_ops_1',
      category: 'fact',
      key: 'third_party_body_profile',
      value: '帮朋友转问的健康档案参考：身高157cm，体重98斤，平时久坐较多，膝盖不太好，需要避开深蹲跳跃等高冲击动作，并补充饮水与拉伸。这只是一次性的第三方参考记录，不应该在闲聊时一直占着上下文预算。',
      scope: 'casual',
      valid_until: null
    },
    {
      id: 'fct_ops_2',
      category: 'fact',
      key: 'forum_debts_settled_20261223',
      value: '论坛几条未结回帖已经在12月23日全部补完并标记已处理，后续不用再重复检查这一批旧帖子的回复状态和时间戳流水信息。',
      scope: 'casual',
      valid_until: null
    },
    {
      id: 'fct_ops_3',
      category: 'fact',
      key: 'morning_post_fangban_fulfilled',
      value: '本周早间贴板任务已经履行完毕，核对无误后无需继续挂念。',
      scope: 'casual',
      valid_until: null
    },
    {
      id: 'fct_ops_4',
      category: 'fact',
      key: 'winter_solstice_forum_round',
      value: '冬至当晚的社区轮次交流已经正常结束，汇总备注已入库归档，不需要反复带入日常对话上下文里占位。',
      scope: 'casual',
      valid_until: null
    },
    {
      id: 'fct_tech_film',
      category: 'fact',
      key: 'agentsoul_film_progress',
      value: '宣传片渲染进度完成，已输出1080p母带等待审片。',
      scope: 'technical',
      valid_until: null
    },
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `fct_misc_${i + 1}`,
      category: i % 3 === 0 ? 'preference' : 'fact',
      key: i % 3 === 0 ? `life_note_${i + 1}` : `misc_item_${i + 1}`,
      value: i % 3 === 0 ? `平时偶尔喜欢看风景散步和拍照（条目${i + 1}）` : `普通历史生活备忘记录编号${i + 1}。`,
      scope: 'global',
      valid_until: null
    })),
    {
      id: 'fct_style',
      category: 'preference',
      key: '回复风格',
      value: '自然短句，别端着',
      scope: 'global',
      valid_until: null
    }
  ];
}

test('A50: query cleanup strips anchored host wrappers while preserving user dates/brackets/quotes and turn classification', () => {
  const core = '昨晚说过喜剧片，还喜欢看科幻片';
  const tail = '\n[OneRing通知:冬竹子于2026-12-25 16:03:59.112发送于Vchat；这是一个新对话的起点]';
  const leadEnv = '[系统通知]\n这是一条前置系统消息\n[系统通知结束]\n';

  const plainId = resolveRequestIdentity([
    { role: 'system', content: '{{AgentSoul::慈珩}}' },
    { role: 'user', content: core }
  ]);
  const wrappedId = resolveRequestIdentity([
    { role: 'system', content: '{{AgentSoul::慈珩}}' },
    { role: 'user', content: `${leadEnv}${core}${tail}` }
  ]);
  const multiModalId = resolveRequestIdentity([
    { role: 'system', content: '{{AgentSoul::慈珩}}' },
    {
      role: 'user',
      content: [
        { type: 'text', text: `${core}${tail}` },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }
      ]
    }
  ]);

  assert.equal(plainId.searchQuery, core);
  assert.equal(wrappedId.searchQuery, core);
  assert.equal(multiModalId.searchQuery, core);
  assert.equal(detectScene(wrappedId.searchQuery), detectScene(plainId.searchQuery));
  assert.ok(wrappedId.queryCleanup.strippedWrappers.includes('leading_system_notice_envelope'));
  assert.ok(wrappedId.queryCleanup.strippedWrappers.some((s) => s.startsWith('trailing_onering_notice:')));
  // Raw text untouched
  assert.match(wrappedId.lastUserText, /\[OneRing通知:/);

  // User-written dates, brackets, inline quotes preserved
  const userAuthored = '[置顶] 2026-12-25 晚饭想引用“[OneRing通知:示例]”问个问题';
  const cleaned = inspectQueryCleanup(userAuthored);
  assert.equal(cleaned.searchQuery, userAuthored);
  assert.equal(cleaned.strippedWrappers.length, 0);

  // Tool continuation classification preserved
  const toolId = resolveRequestIdentity([
    { role: 'system', content: '{{AgentSoul::慈珩}}' },
    { role: 'user', content: `帮我查一下${tail}` },
    { role: 'assistant', content: '查到了' },
    { role: 'user', content: '<<<[TOOL_RESULT]>>>{"ok":true}' }
  ]);
  assert.equal(toolId.isToolContinuation, true);
  assert.equal(toolId.isRealUserDirect, false);
});

test('A51+A52: real topicId vs unknown, concurrent request-isolated diagnostics, privacy defaults, fault tolerance, and diagnoseRecall parity', async () => {
  const now = Date.UTC(2026, 11, 25, 18, 0, 0);
  const { bridge } = makeControllableBridge({ delayMs: 0 });
  let shouldThrowDiag = false;
  const plugin = createAgentSoulPlugin({
    dbPath: ':memory:',
    clock: () => now,
    onRecallDiagnostic: () => {
      if (shouldThrowDiag) throw new Error('diag_boom');
    }
  });
  await plugin.initialize(
    { AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' },
    { contextBridge: bridge }
  );

  try {
    const store = plugin.getStore();
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片。', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片。', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '冬竹子喜欢吃螃蟹。', now });
    store.addExperience({ agentId: '慈珩', scene: 'casual', triggerCue: '晚饭', guidance: '先问口味偏好', status: 'active', now });
    store.addInterest({ agentId: '慈珩', topic: '摄影构图', progressNote: '夜景长曝光', status: 'active', now });

    // Real topicId resolution vs unknown fallback
    const [outA, outB] = await Promise.all([
      plugin.processMessages(
        [
          { role: 'system', content: '{{AgentSoul::慈珩}}' },
          { role: 'user', content: '今晚想找部电影看看' }
        ],
        { vcpchatExtensions: { requestContext: { topicId: 'topic_movie_01' } } }
      ),
      plugin.processMessages(
        [
          { role: 'system', content: '{{AgentSoul::慈珩}}' },
          { role: 'user', content: '今天中午有什么我爱吃的' }
        ],
        {}
      )
    ]);

    assert.match(getInjectedCombinedText(outA), /喜剧片/);
    assert.match(getInjectedCombinedText(outB), /螃蟹/);

    const diags = plugin.getRecallDiagnostics('慈珩', { limit: 10 });
    assert.equal(diags.length, 2);
    const diagMovie = diags.find((d) => d.conversationId === 'topic_movie_01');
    const diagUnknown = diags.find((d) => d.conversationId === 'unknown');
    assert.ok(diagMovie, 'real topicId from vcpchatExtensions.requestContext.topicId must be captured');
    assert.equal(diagMovie.conversationIdSource, 'vcpchatExtensions.requestContext.topicId');
    assert.ok(diagUnknown, 'missing topicId must be labeled unknown rather than misleading default');
    assert.equal(diagUnknown.conversationIdSource, 'unknown');

    // Stage-isolated stats: experiences/interests must NOT overwrite facts stats (A52)
    assert.equal(diagMovie.stages.facts.stage, 'facts');
    assert.equal(diagMovie.stages.facts.total, 3);
    assert.ok(diagMovie.stages.experiences);

    // Privacy default: zero raw user prompts or private fact values persisted in diagnostics
    const serialized = JSON.stringify(diags);
    assert.doesNotMatch(serialized, /今晚想找部电影看看/);
    assert.doesNotMatch(serialized, /喜欢吃螃蟹/);

    // Fault tolerance: throwing diagnostic hook must NOT block normal chat
    shouldThrowDiag = true;
    const pill = store.addPill('慈珩', '提醒早点休息', 'user', now);
    const outFault = await plugin.processMessages(
      [
        { role: 'system', content: '{{AgentSoul::慈珩}}' },
        { role: 'user', content: '今晚想找部电影看看' }
      ],
      { vcpchatExtensions: { requestContext: { topicId: 'topic_safe' } } }
    );
    assert.match(getInjectedCombinedText(outFault), /提醒早点休息/);

    // On-demand diagnoseRecall is read-only (does NOT consume pills or increment turn_count)
    store.addPill('慈珩', '只读测试药盒', 'user', now);
    const beforeTurn = store.getMeta('慈珩').turn_count;
    const dryDiag = await plugin.diagnoseRecall('慈珩', { queryText: '我平时喜欢看哪些电影？' });
    assert.equal(dryDiag.readOnly, true);
    assert.equal(store.getMeta('慈珩').turn_count, beforeTurn);
    assert.equal(store.listPendingPills('慈珩').some((p) => p.text === '只读测试药盒'), true);
    assert.equal(dryDiag.renderedFactCount, 1);
    assert.equal(dryDiag.coveredFactCount, 2);
    assert.ok(pill.id);
  } finally {
    await plugin.shutdown();
  }
});

test('A53+A54: retrieval view safety (technical ops never misclassified as movie hobby), cache-key parity, and offline baselines A-F', async () => {
  const opsView = buildFactRetrievalView({
    id: 'fct_tech_film',
    category: 'fact',
    key: 'agentsoul_film_progress',
    value: '宣传片渲染完成',
    scope: 'technical'
  });
  assert.equal(opsView.topicGroup, null, 'scope=technical film progress must NEVER be classified as personal movie hobby');
  assert.equal(opsView.isOperationalLog, true);

  const unknownView = buildFactRetrievalView({
    id: 'fct_custom',
    category: 'fact',
    key: 'custom_xyz_note',
    value: '自定义备注内容',
    scope: 'global'
  });
  assert.equal(unknownView.topicGroup, null);
  assert.match(unknownView.searchText, /自定义备注内容/);
  assert.equal(unknownView.fact.key, 'custom_xyz_note'); // raw object untouched

  // Direct entity strictly outranks generic verbal-glue ("欢看")
  const comedyView = buildFactRetrievalView({ id: '1', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片。', scope: 'global' });
  const scifiView = buildFactRetrievalView({ id: '2', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片。', scope: 'global' });
  const glueOnlyView = buildFactRetrievalView({ id: '3', category: 'preference', key: 'life_note', value: '平时偶尔喜欢看风景', scope: 'global' });
  const sComedy = scoreTextRelevance('我喜欢看什么喜剧电影？', comedyView.searchText, comedyView.cueText);
  const sScifi = scoreTextRelevance('我喜欢看什么喜剧电影？', scifiView.searchText, scifiView.cueText);
  const sGlue = scoreTextRelevance('我喜欢看什么喜剧电影？', glueOnlyView.searchText, glueOnlyView.cueText);
  assert.ok(sComedy > sScifi, `expected comedy (${sComedy}) > scifi (${sScifi})`);
  assert.ok(sGlue < 0.18, `glue-only match ("欢看") must stay below 0.18, got ${sGlue}`);

  // All 6 offline baselines A-F (pure lexical, no vector bridge, 39 realistic facts incl. 4 long casual ops blobs)
  const facts = makeRealisticBaselineFacts().filter((f) => f.scope !== 'technical');
  const tail = '\n[OneRing通知:冬竹子于2026-12-25 16:03:59.112发送于Vchat；这是一个新对话的起点]';
  const cases = [
    ['A', '昨晚说过喜剧片，还喜欢看科幻片'],
    ['B', `昨晚说过喜剧片，还喜欢看科幻片${tail}`],
    ['C', '珩儿，我平时喜欢看哪些类型的电影呀？'],
    ['D', '今晚想找部电影看看，按照我的喜好推荐几部吧。'],
    ['E', '我喜欢看什么喜剧电影？'],
    ['F', '我喜欢看什么科幻电影？']
  ];
  for (const [label, rawQuery] of cases) {
    const cleanQ = buildCleanSearchQuery(rawQuery);
    const out = renderSoulContext({
      scene: 'casual',
      facts,
      queryText: cleanQ,
      now: Date.UTC(2026, 11, 25, 16, 0, 0),
      budget: 1100,
      isSingletonPreferenceKey
    });
    assert.ok(out.text.includes('喜剧片'), `baseline ${label} must include 喜剧片`);
    assert.ok(out.text.includes('科幻片'), `baseline ${label} must include 科幻片`);
    assert.ok(out.coveredFactIds.includes('fct_new_comedy'), `baseline ${label} must cover fct_new_comedy`);
    assert.ok(out.coveredFactIds.includes('fct_new_scifi'), `baseline ${label} must cover fct_new_scifi`);
    assert.doesNotMatch(out.text, /身高157cm/, `baseline ${label} must not be crowded by unrelated long casual profile`);
  }

  // Vector cache-key parity: Turn 1 prepares vectors via buildFactRetrievalView, Turn 2 issues 0 extra embed batches
  const now = Date.UTC(2026, 11, 25, 18, 0, 0);
  const { bridge, stats } = makeControllableBridge({ delayMs: 0 });
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' }, { contextBridge: bridge });
  try {
    const store = plugin.getStore();
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片。', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片。', now });
    await plugin.processMessages([
      { role: 'system', content: '{{AgentSoul::慈珩}}' },
      { role: 'user', content: '今晚想找部电影看看' }
    ]);
    const callsAfterT1 = stats.embedBatchCalls;
    await plugin.processMessages([
      { role: 'system', content: '{{AgentSoul::慈珩}}' },
      { role: 'user', content: '今晚想找部电影看看' }
    ]);
    assert.equal(stats.embedBatchCalls, callsAfterT1, 'warm Turn 2 must hit exact same buildFactRetrievalView cache key with 0 extra batches');
  } finally {
    await plugin.shutdown();
  }
});

test('A55+A56+A57+A58: multi-value compact expression without legacy crutch, 110+ cross-domain unseen fixtures, lifecycle revoke/temp/isolation, and zero hobby leakage on negative prompts', async () => {
  const now = Date.UTC(2026, 11, 25, 18, 30, 0);
  const { bridge } = makeControllableBridge({ delayMs: 0 });
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩,瑶序', AGENTSOUL_CONTEXT_BUDGET: '1100' }, { contextBridge: bridge });

  try {
    const store = plugin.getStore();
    assert.equal(SCHEMA_VERSION, 4);

    // A55: NO legacy movie_preference at all — verify both new preferences enter compacted with traceable IDs
    const cId = store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片。', mode: 'append', now: now - 300 * HOUR_MS }).fact.id;
    const sId = store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片。', mode: 'append', now: now - 300 * HOUR_MS }).fact.id;
    // A56: Cross-domain unseen fixtures (food, game, reading) buried under 110+ unrelated & long records
    const crabId = store.setFact({ agentId: '慈珩', category: 'preference', key: 'diet_pref', value: '冬竹子喜欢吃螃蟹', mode: 'append', now: now - 280 * HOUR_MS }).fact.id;
    const shrimpId = store.setFact({ agentId: '慈珩', category: 'preference', key: 'diet_pref', value: '冬竹子喜欢吃虾', mode: 'append', now: now - 280 * HOUR_MS }).fact.id;
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'game_genre', value: '冬竹子喜欢玩箱庭探索动作游戏', mode: 'append', now: now - 260 * HOUR_MS });
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'game_genre', value: '冬竹子喜欢玩合作解谜桌游', mode: 'append', now: now - 260 * HOUR_MS });
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'book_genre', value: '冬竹子喜欢读硬科幻小说', mode: 'append', now: now - 240 * HOUR_MS });
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'book_genre', value: '冬竹子喜欢读历史考据随笔', mode: 'append', now: now - 240 * HOUR_MS });
    // Style preference (singleton)
    store.setFact({ agentId: '慈珩', category: 'preference', key: '回复风格', value: '自然短句', now: now - 200 * HOUR_MS });
    // Technical-scoped isolation record
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'diet_pref', value: '加班点餐要清淡', scope: 'technical', now });
    // 110 unrelated & long operational blobs
    for (let i = 0; i < 110; i++) {
      store.setFact({
        agentId: '慈珩',
        category: i % 2 === 0 ? 'fact' : 'preference',
        key: i % 5 === 0 ? `ops_batch_settled_${i}` : `unrelated_topic_${i}`,
        value: i % 5 === 0
          ? `这是一条很长的一次性运维批次流水记录编号${i}，包含提交哈希与验证清单，不应该在普通聊天时挤占任何长期认知预算空间。`
          : `无关生活琐碎备忘条目${i}`,
        scope: 'global',
        now: now - (110 - i) * 60000
      });
    }

    // A55 movie prompts
    for (const q of [
      '今晚想找部电影看看，按照我的喜好推荐几部吧。',
      '平时喜欢看哪些类型的电影呀？'
    ]) {
      const diag = await plugin.diagnoseRecall('慈珩', { queryText: q });
      assert.match(diag.text, /喜剧片/);
      assert.match(diag.text, /科幻片/);
      assert.ok(diag.coveredFactIds.includes(cId));
      assert.ok(diag.coveredFactIds.includes(sId));
      // Compacted into 1 line for movie_genre!
      assert.match(diag.text, /movie_genre（观影偏好）：.*；.*/);
    }

    // A56 cross-domain unseen prompts
    const foodDiag = await plugin.diagnoseRecall('慈珩', { queryText: '今天中午想吃点什么，按我饮食偏好推荐' });
    assert.match(foodDiag.text, /螃蟹/);
    assert.match(foodDiag.text, /虾/);
    assert.ok(foodDiag.coveredFactIds.includes(crabId) && foodDiag.coveredFactIds.includes(shrimpId));

    const gameDiag = await plugin.diagnoseRecall('慈珩', { queryText: '周末想玩点游戏，有什么推荐的吗' });
    assert.match(gameDiag.text, /箱庭探索动作游戏/);
    assert.match(gameDiag.text, /合作解谜桌游/);

    const readDiag = await plugin.diagnoseRecall('慈珩', { queryText: '最近书荒了，推荐几本书读读' });
    assert.match(readDiag.text, /硬科幻小说/);
    assert.match(readDiag.text, /历史考据随笔/);

    // A58 unrelated negative queries: ZERO hobby leakage & ZERO long operational blobs!
    for (const negQ of ['帮我查一下 SQLite 数据库报错', '帮我算一下等额本息房贷', '今天星期几呀']) {
      const negDiag = await plugin.diagnoseRecall('慈珩', { queryText: negQ });
      assert.doesNotMatch(negDiag.text, /喜剧片|科幻片|螃蟹|箱庭探索|硬科幻小说|ops_batch_settled/);
    }

    // A57 lifecycle: temporary restriction coexists separately, expires cleanly; revoke 1 sibling preserves the other; zero DB growth
    const rowsBefore = store.listFacts('慈珩', { now }).length;
    store.setFact({
      agentId: '慈珩',
      category: 'preference',
      key: 'diet_pref',
      value: '这周吃药暂时忌口不吃海鲜',
      validUntil: now + 48 * HOUR_MS,
      now
    });
    const restricted = await plugin.diagnoseRecall('慈珩', { queryText: '今晚想吃螃蟹海鲜' });
    assert.match(restricted.text, /暂时忌口不吃海鲜（临时）/);
    assert.match(restricted.text, /螃蟹/);
    assert.match(restricted.text, /虾/);

    // Revoke only 喜剧片 -> 科幻片 stays immediately!
    store.revokeFact('慈珩', { id: cId, now });
    const afterRevoke = await plugin.diagnoseRecall('慈珩', { queryText: '我喜欢看什么电影？' });
    assert.doesNotMatch(afterRevoke.text, /喜剧片/);
    assert.match(afterRevoke.text, /科幻片/);

    // Cross-agent isolation (瑶序 sees none of 慈珩's preferences)
    const yaoDiag = await plugin.diagnoseRecall('瑶序', { queryText: '我喜欢看什么电影？' });
    assert.doesNotMatch(yaoDiag.text, /科幻片|螃蟹/);

    // Repeated read-only recalls create 0 new facts
    for (let i = 0; i < 8; i++) {
      await plugin.diagnoseRecall('慈珩', { queryText: '推荐几部电影' });
    }
    assert.equal(store.listFacts('慈珩', { now }).length, rowsBefore); // +1 temp -1 revoked = net 0!
  } finally {
    await plugin.shutdown();
  }
});

test('A59+A60: semantic bridge cold/warm/partial/timeout/error/topic-switch matrix & in-flight deduplication', async () => {
  const now = Date.UTC(2026, 11, 25, 19, 0, 0);

  // 1. Timeout graceful degradation
  const slowBridge = makeControllableBridge({ delayMs: 400 });
  const mbSlow = createMemoryBridge(slowBridge.bridge);
  const prepSlow = await mbSlow.prepareTurnVectors('今晚找部电影', ['偏好 movie_genre 喜剧片'], { timeoutMs: 30 });
  assert.ok(['partial_timeout', 'lexical_fallback_timeout'].includes(prepSlow.mode));

  // 2. Upstream error graceful degradation
  const errBridge = makeControllableBridge({ throwOnEmbed: true });
  const mbErr = createMemoryBridge(errBridge.bridge);
  const prepErr = await mbErr.prepareTurnVectors('今晚找部电影', ['偏好 movie_genre 喜剧片'], { timeoutMs: 100 });
  assert.equal(prepErr.mode, 'bridge_error');
  const errScore = mbErr.scoreItemsDetailedForTurn(
    [{ text: '偏好 movie_genre 观影偏好 电影 喜剧片', cue: '电影' }],
    (x) => x,
    '今晚找部电影',
    { stage: 'facts' }
  );
  assert.equal(errScore.stats.semanticHits, 0);
  assert.equal(errScore.stats.lexicalFallbacks, 1);

  // 3. In-flight deduplication under concurrent identical cold prepare
  const dedupBridge = makeControllableBridge({ delayMs: 25 });
  const mbDedup = createMemoryBridge(dedupBridge.bridge);
  await Promise.all([
    mbDedup.prepareTurnVectors('查询A', ['候选1', '候选2'], { timeoutMs: 200 }),
    mbDedup.prepareTurnVectors('查询A', ['候选1', '候选2'], { timeoutMs: 200 })
  ]);
  assert.equal(dedupBridge.stats.embedBatchCalls, 1, 'concurrent identical uncached texts must reuse in-flight promise');

  // 4. Warm hit + rapid cross-topic switch (zero stale vector cross-contamination)
  const warmBridge = makeControllableBridge({ delayMs: 0 });
  const mbWarm = createMemoryBridge(warmBridge.bridge);
  const cands = [
    { text: '偏好 movie_genre 观影偏好 电影 喜剧片', cue: 'movie_genre 电影' },
    { text: '偏好 diet_pref 饮食偏好 食物 吃 螃蟹', cue: 'diet_pref 饮食' }
  ];
  await mbWarm.prepareTurnVectors('今晚想看电影', cands.map((c) => c.text));
  const afterMovie = warmBridge.stats.embedBatchCalls;
  const movieRes = mbWarm.scoreItemsDetailedForTurn(cands, (x) => x, '今晚想看电影', { stage: 'facts' });
  assert.equal(movieRes.details.get(cands[0]).channel, 'hybrid');
  assert.ok(movieRes.scores.get(cands[0]) > movieRes.scores.get(cands[1]));
  assert.equal(warmBridge.stats.embedBatchCalls, afterMovie);

  await mbWarm.prepareTurnVectors('今天中午爱吃螃蟹', cands.map((c) => c.text));
  const foodRes = mbWarm.scoreItemsDetailedForTurn(cands, (x) => x, '今天中午爱吃螃蟹', { stage: 'facts' });
  assert.ok(foodRes.scores.get(cands[1]) > foodRes.scores.get(cands[0]));

  // 5. Partial cache miss: unwarmed lexical hit stays accurate without being crushed
  const partialBridge = makeControllableBridge({ delayMs: 0 });
  const mbPartial = createMemoryBridge(partialBridge.bridge);
  await mbPartial.prepareTurnVectors('电影', [cands[0].text]);
  const partialRes = mbPartial.scoreItemsDetailedForTurn(cands, (x) => x, '电影', { stage: 'facts' });
  assert.equal(partialRes.details.get(cands[0]).channel, 'hybrid');
  assert.equal(partialRes.details.get(cands[1]).channel, 'lexical_partial_unwarmed');
  assert.ok(now > 0);
});

test('A61+A62: 1100-char budget backfill for shorter relevant candidates & OneRingMemo-immune diary conflict detection', () => {
  const now = Date.UTC(2026, 11, 25, 19, 30, 0);
  const longVerboseMovie = {
    id: 'f_long',
    category: 'fact',
    key: 'movie_long_note',
    value: '冬竹子非常喜欢看电影，尤其是节奏沉稳的科幻电影和温暖的喜剧电影，曾经写过一段很长的观影心得笔记。'.repeat(7),
    scope: 'global',
    valid_until: null
  };
  const shortComedy = { id: 'f_c', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片。', scope: 'global', valid_until: null };
  const shortScifi = { id: 'f_s', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片。', scope: 'global', valid_until: null };

  // Tight budget: f_long cannot fit whole, so shorter relevant preferences MUST backfill cleanly!
  const out = renderSoulContext({
    scene: 'casual',
    facts: [longVerboseMovie, shortComedy, shortScifi],
    queryText: '今晚想找部电影看看',
    now,
    budget: 180,
    includeToolHint: false,
    isSingletonPreferenceKey
  });
  assert.match(out.text, /喜剧片/);
  assert.match(out.text, /科幻片/);
  const longTrace = out.factDiagnostics.trace.find((t) => t.id === 'f_long');
  assert.equal(longTrace.dropReason, 'budget_exceeded');
  assert.ok(out.usedChars <= 180);

  // A62: OneRingMemo 24h timeline summary must produce ZERO false staleConflicts!
  const mb = createMemoryBridge(null);
  const inactiveFacts = [
    { key: '饮食偏好', value: '喜欢吃辣火锅', status: 'revoked' },
    { key: '早晨饮品', value: '喝冰咖啡', status: 'superseded' },
    { key: 'movie_genre', value: '旧恐怖片', status: 'revoked' }
  ];
  const oneRingOnlySystem = [
    '[OneRingMemo 短期摘要 (2026-12-25)]',
    '- 今天聊过以前喜欢吃辣火锅、喝冰咖啡、还提到旧恐怖片。',
    '[最近 2 条跨端流水]',
    '- [2026-12-25 18:00] 慈珩: 晓得啦',
    '{{AgentSoul::慈珩}}'
  ].join('\n');
  assert.equal(extractRecalledDiaryContext(oneRingOnlySystem).diaryText, '');
  assert.deepEqual(mb.detectStaleDiaryConflicts(oneRingOnlySystem, inactiveFacts, []), []);

  // Real VCP_RAG_BLOCK STILL catches conflicts accurately!
  const ragSystem = [
    oneRingOnlySystem,
    '<!-- VCP_RAG_BLOCK_START {"diaryBook":"慈珩"} -->',
    '去年日记提到冬竹子以前最喜欢吃辣火锅。',
    '<!-- VCP_RAG_BLOCK_END -->'
  ].join('\n');
  const conflicts = mb.detectStaleDiaryConflicts(ragSystem, inactiveFacts, []);
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /喜欢吃辣火锅.*已被撤回/);

  // 3 unrelated historical conflicts must not starve relevant facts!
  const outWithConflicts = renderSoulContext({
    scene: 'casual',
    facts: [shortComedy, shortScifi],
    staleConflicts: [
      '旧记忆中的「甲：无关历史冲突A」已被撤回，请勿再提起或沿用。',
      '旧记忆中的「乙：无关历史冲突B」已被撤回，请勿再提起或沿用。',
      '旧记忆中的「丙：无关历史冲突C」已被撤回，请勿再提起或沿用。'
    ],
    queryText: '今晚想找部电影看看',
    now,
    budget: 1100,
    isSingletonPreferenceKey
  });
  assert.match(outWithConflicts.text, /喜剧片/);
  assert.match(outWithConflicts.text, /科幻片/);
  const renderedConflictLines = (outWithConflicts.text.match(/· 注意：/g) || []).length;
  assert.ok(renderedConflictLines <= 1, `expected unrelated conflicts capped to <=1 when relevant facts matched, got ${renderedConflictLines}`);
});

test('A63+A64+A65: ContextBridge user-cache zero-ms reuse after wrapper strip, RiverMemo read-only topic assist without resurrecting revoked values, and standalone fallback', async () => {
  const now = Date.UTC(2026, 11, 25, 20, 0, 0);
  const cleanQuery = '今晚没什么事，想窝在沙发上看点什么推荐';
  const tail = '\n[OneRing通知:冬竹子于2026-12-25 20:00:00.000发送于Vchat；这是一个新对话的起点]';
  const hostUserCache = new Map([[cleanQuery, makeSemanticVector(cleanQuery)]]);
  const { bridge, stats } = makeControllableBridge({ delayMs: 0, hostUserCache });

  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩,瑶序', AGENTSOUL_CONTEXT_BUDGET: '1100' }, { contextBridge: bridge });

  try {
    const store = plugin.getStore();
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片。', mode: 'append', now });
    store.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片。', mode: 'append', now });
    const hotpotId = store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '喜欢吃辣火锅', mode: 'append', now: now - 50 * HOUR_MS }).fact.id;
    store.revokeFact('慈珩', { id: hotpotId, now: now - 10 * HOUR_MS });
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '喜欢吃清汤锅', mode: 'append', now: now - 5 * HOUR_MS });

    // A63: Host user cache reused immediately after OneRing tail stripping!
    const ragMovieSys = [
      '<!-- VCP_RAG_BLOCK_START {"diaryBook":"慈珩","semanticGroups":["观影"]} -->',
      '上周日记里提到晚上看了一部很有趣的电影。',
      '<!-- VCP_RAG_BLOCK_END -->',
      '{{AgentSoul::慈珩}}'
    ].join('\n');
    const outCollab = await plugin.processMessages([
      { role: 'system', content: ragMovieSys },
      { role: 'user', content: `${cleanQuery}${tail}` }
    ]);
    assert.match(getInjectedCombinedText(outCollab), /喜剧片/);
    assert.match(getInjectedCombinedText(outCollab), /科幻片/);
    const diagCollab = plugin.getRecallDiagnostics('慈珩', { limit: 1 })[0];
    assert.equal(diagCollab.vectorPrep.queryVectorSource, 'host_user_cache');
    assert.equal(diagCollab.ragCollaboration.hasExplicitRagBlocks, true);
    assert.ok(diagCollab.ragCollaboration.ragTopicGroups.includes('movie'));
    assert.equal(stats.embedTextCalls, 0);

    // A64: Recalled diary enthusiastically mentions REVOKED 辣火锅 -> MUST NOT resurrect, MUST warn, ZERO DB writeback
    const ragRevokedSys = [
      '<!-- VCP_RAG_BLOCK_START {"diaryBook":"慈珩"} -->',
      '去年冬天日记写着冬竹子最喜欢吃辣火锅啦，特别香。',
      '<!-- VCP_RAG_BLOCK_END -->',
      '{{AgentSoul::慈珩}}'
    ].join('\n');
    const outRevoked = await plugin.processMessages([
      { role: 'system', content: ragRevokedSys },
      { role: 'user', content: '今晚想吃点什么热乎的推荐一下' }
    ]);
    assert.match(getInjectedCombinedText(outRevoked), /喜欢吃辣火锅.*已被撤回/);
    assert.match(getInjectedCombinedText(outRevoked), /清汤锅/);
    assert.equal(
      store.getActiveFactsForScene('慈珩', 'casual', now).some((f) => f.value === '喜欢吃辣火锅'),
      false,
      'revoked fact must NEVER be resurrected by RiverMemo diary cue'
    );

    // Standalone fallback without ContextBridge or RAG blocks (A63)
    const standalone = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
    await standalone.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' }, { contextBridge: null });
    try {
      const ss = standalone.getStore();
      ss.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片。', mode: 'append', now });
      ss.setFact({ agentId: '慈珩', category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片。', mode: 'append', now });
      const sOut = await standalone.processMessages([
        { role: 'system', content: '{{AgentSoul::慈珩}}' },
        { role: 'user', content: '今晚想找部电影看看' }
      ]);
      assert.match(getInjectedCombinedText(sOut), /喜剧片/);
      assert.match(getInjectedCombinedText(sOut), /科幻片/);
      const sDiag = standalone.getRecallDiagnostics('慈珩', { limit: 1 })[0];
      assert.equal(sDiag.vectorPrep.mode, 'no_bridge');
      assert.equal(sDiag.ragCollaboration.hasExplicitRagBlocks, false);
    } finally {
      await standalone.shutdown();
    }
  } finally {
    await plugin.shutdown();
  }
});

test('A65: admin recall-diagnostics, diagnose & P17-enriched fact routes work against isolated temp DB', async () => {
  const createRouter = require('../routes/admin');
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:' });
  await plugin.initialize({ AGENTSOUL_ENABLED_AGENTS: '慈珩', AGENTSOUL_CONTEXT_BUDGET: '1100' });
  try {
    const router = createRouter({ dbPath: ':memory:', pluginManager: null, pluginInstance: plugin });
    const stackPaths = router.stack.filter((l) => l.route).map((l) => l.route.path);
    assert.ok(stackPaths.includes('/agent-soul-v8/agent/:name/recall-diagnostics'));
    assert.ok(stackPaths.includes('/agent-soul-v8/context/:name/diagnose'));

    const findHandler = (method, routePath) => {
      const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
      assert.ok(layer, `route ${method.toUpperCase()} ${routePath} missing`);
      return layer.route.stack[0].handle;
    };
    const invoke = async (handler, req) => {
      let statusCode = 200;
      let payload = null;
      const res = {
        status(code) { statusCode = code; return this; },
        json(data) { payload = data; return this; }
      };
      await handler(req, res);
      return { statusCode, payload };
    };

    const postFact = findHandler('post', '/agent-soul-v8/agent/:name/fact');
    const getAgent = findHandler('get', '/agent-soul-v8/agent/:name');

    // Invalid scope rejected with 400
    const badScope = await invoke(postFact, {
      params: { name: '慈珩' },
      body: { category: 'preference', key: 'movie_genre', value: '喜欢看喜剧片', scope: 'typo' }
    });
    assert.equal(badScope.statusCode, 400);

    // Multi-value append + temporaryHours + technical ops fact
    const r1 = await invoke(postFact, {
      params: { name: '慈珩' },
      body: { category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看喜剧片', scope: 'global', mode: 'append' }
    });
    assert.equal(r1.statusCode, 200);
    const r2 = await invoke(postFact, {
      params: { name: '慈珩' },
      body: { category: 'preference', key: 'movie_genre', value: '冬竹子喜欢看科幻片', scope: 'global', mode: 'append' }
    });
    assert.equal(r2.statusCode, 200);
    const rTemp = await invoke(postFact, {
      params: { name: '慈珩' },
      body: { category: 'preference', key: '饮食偏好', value: '这周忌口不吃海鲜', scope: 'global', temporaryHours: 48 }
    });
    assert.equal(rTemp.statusCode, 200);
    assert.ok(rTemp.payload.fact.valid_until > Date.now());
    const rOps = await invoke(postFact, {
      params: { name: '慈珩' },
      body: { category: 'fact', key: 'agentsoul_film_progress', value: '母带渲染完成', scope: 'technical' }
    });
    assert.equal(rOps.statusCode, 200);

    // Enriched GET /agent/:name exposes domainLabel, topicGroup, siblingCount, and isOperationalLog
    const agentRes = await invoke(getAgent, { params: { name: '慈珩' }, query: {} });
    assert.equal(agentRes.statusCode, 200);
    const comedy = agentRes.payload.facts.find((f) => f.value === '冬竹子喜欢看喜剧片');
    assert.equal(comedy.domainLabel, '观影偏好');
    assert.equal(comedy.topicGroup, 'movie');
    assert.equal(comedy.siblingCount, 2);
    const ops = agentRes.payload.facts.find((f) => f.key === 'agentsoul_film_progress');
    assert.equal(ops.isOperationalLog, true);
    assert.equal(ops.topicGroup, null);
  } finally {
    await plugin.shutdown();
  }
});
