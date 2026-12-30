'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createTimeGrainPlugin } = require('../index');
const {
  TRUSTED_TRAY_SYMBOL,
  TIMEGRAIN_SYNTHETIC_SYMBOL,
  resolveRequestIdentity
} = require('../core/identity');
const { STATIC_TOOL_HINT } = require('../core/context');
const {
  findTimeGrainTailMessages,
  findTimeGrainTailMessage,
  getInjectedCombinedText
} = require('./helpers/injected-view');

const HOUR_MS = 3600000;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function makeBinding(text, sentMessageIndex = 1, role = 'user') {
  return {
    role,
    sentMessageIndex,
    sentMessageHash: sha256(text)
  };
}

function serializePrefix(messages, count) {
  return JSON.stringify(messages.slice(0, count));
}

function loadBreakpointCompaction() {
  try {
    return require(path.resolve(__dirname, '../../../modules/vcpLoop/breakpointCompaction.js'));
  } catch {
    return null;
  }
}

test('CACHE-01: default tail mode keeps system prompt and conversation history prefix 100% byte-identical across turns', async () => {
  let now = Date.UTC(2026, 11, 31, 1, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜',
    TIMEGRAIN_DRIFT_CHECK_TURNS: '3',
    TIMEGRAIN_REFLECT_NUDGE_TURNS: '0'
  });

  try {
    const store = plugin.getStore();
    const systemTemplate = '你是星澜，一段很长的静态人设说明书。\n{{TimeGrain::星澜}}';

    // Turn 1: empty dynamic state -> static anchor only, no empty tail block
    const t1 = await plugin.processMessages([
      { role: 'system', content: systemTemplate },
      { role: 'user', content: '晚上好呀' }
    ], { conversationId: 'conv_cache_01' });

    assert.equal(t1[0].content, `你是星澜，一段很长的静态人设说明书。\n${STATIC_TOOL_HINT}`);
    assert.equal(findTimeGrainTailMessages(t1).length, 0, 'no empty tail message when no dynamic state exists');

    // Mutate state heavily before Turn 2 (affect, fact, single-turn pill, thread)
    now += 60000;
    store.addAffect({ agentId: '星澜', mood: '暖意融融的欢喜', reason: '收到好消息', intensity: 0.85, now });
    store.setFact({ agentId: '星澜', category: 'preference', key: '饮品', value: '温热焙茶', now });
    store.addPill('星澜', '这轮说话轻柔一点', 'user', now);
    store.openThread({ agentId: '星澜', title: '周末去挑新唱片', summary: '约好挑爵士黑胶', kind: 'agreement', now });

    const history1 = [
      { role: 'user', content: '晚上好呀' },
      { role: 'assistant', content: '晚上好，刚泡好茶呢。' }
    ];
    const t2 = await plugin.processMessages([
      { role: 'system', content: systemTemplate },
      ...history1,
      { role: 'user', content: '今晚喝什么饮品呀？' }
    ], { conversationId: 'conv_cache_01' });

    assert.equal(t2[0].content, t1[0].content, 'system prefix must stay 100% byte-identical after heavy state mutation');
    assert.equal(serializePrefix(t2, 1 + history1.length), serializePrefix(t1.slice(0, 1).concat(history1), 1 + history1.length));
    const tail2 = findTimeGrainTailMessage(t2);
    assert.ok(tail2, 'dynamic tail block must be inserted in Turn 2');
    assert.equal(tail2.role, 'user');
    assert.equal(tail2[TIMEGRAIN_SYNTHETIC_SYMBOL], true);
    assert.equal(Object.keys(tail2).includes(TIMEGRAIN_SYNTHETIC_SYMBOL), false);
    assert.match(tail2.content, /^\[系统提示:\]\n【岁月有痕·此刻状态】\n/);
    assert.match(tail2.content, /暖意融融的欢喜/);
    assert.match(tail2.content, /温热焙茶/);
    assert.match(tail2.content, /这轮说话轻柔一点/);
    assert.equal(t2.indexOf(tail2), 3, 'tail block must sit immediately before the new user turn');
    assert.equal(t2[4].content, '今晚喝什么饮品呀？');

    // Turn 3: technical scene switch + drift nudge + pill already consumed
    now += 60000;
    const history2 = [
      ...history1,
      { role: 'user', content: '今晚喝什么饮品呀？' },
      { role: 'assistant', content: '温热焙茶很合适呀。' }
    ];
    const t3 = await plugin.processMessages([
      { role: 'system', content: systemTemplate },
      ...history2,
      { role: 'user', content: '帮我调试一段 Node.js SQLite 接口代码报错' }
    ], { conversationId: 'conv_cache_01' });

    assert.equal(t3[0].content, t1[0].content, 'system prefix must remain 100% byte-identical on Turn 3');
    assert.equal(t3[0].content, t2[0].content);
    assert.equal(serializePrefix(t3, 1 + history2.length), serializePrefix([t2[0], ...history2], 1 + history2.length));
    const tail3 = findTimeGrainTailMessage(t3);
    assert.ok(tail3);
    assert.equal(t3.indexOf(tail3), 5, 'tail block moves cleanly before Turn 3 user message without touching history');
    assert.doesNotMatch(tail3.content, /这轮说话轻柔一点/, 'burned pill must vanish on Turn 3');
    assert.match(tail3.content, /轻声自省/);

    // Prefix stability diagnostics verify streak
    const diags = plugin.getRecallDiagnostics('星澜', { limit: 5 });
    assert.equal(diags[0].placement, 'tail');
    assert.equal(diags[0].systemPrefixStable, true);
    assert.equal(diags[0].systemPrefixStreak, 3);
    assert.equal(diags[0].systemPrefixHash, diags[1].systemPrefixHash);
    assert.equal(diags[1].systemPrefixHash, diags[2].systemPrefixHash);
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-02: multi-step tool loop anchors tail block before current user turn and preserves prefix even after mid-turn write', async () => {
  let now = Date.UTC(2026, 11, 31, 2, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜' });

  try {
    await plugin.processToolCall({
      agentName: '星澜',
      command: 'remember',
      category: 'preference',
      key: '咖啡',
      value: '低因拿铁'
    });

    const sys = '你是星澜。\n{{TimeGrain::星澜}}';
    const prior = [
      { role: 'user', content: '昨天天气不错' },
      { role: 'assistant', content: '是啊，很适合出门走走。' }
    ];
    const currentUser = { role: 'user', content: '帮我查一下低因拿铁烘焙度并记一笔心情' };

    const hop0 = await plugin.processMessages([
      { role: 'system', content: sys },
      ...prior,
      currentUser
    ], { conversationId: 'conv_loop_cache' });

    const tailIdx0 = hop0.indexOf(findTimeGrainTailMessage(hop0));
    assert.equal(tailIdx0, 3, 'tail block anchored before currentUser');

    // Simulate 3 VCP tool steps + 2 OpenAI native tool steps
    const loopSteps = [
      { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>step1<<<[END_TOOL_REQUEST]>>>' },
      { role: 'user', content: '<<<[TOOL_RESULT]>>>{"step":1}<<<[END_TOOL_RESULT]>>>' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' }
    ];

    let prev = hop0;
    for (let i = 1; i <= loopSteps.length; i++) {
      now += 1000;
      const cur = await plugin.processMessages([
        { role: 'system', content: sys },
        ...prior,
        currentUser,
        ...loopSteps.slice(0, i)
      ], { conversationId: 'conv_loop_cache' });

      assert.equal(cur[0].content, hop0[0].content);
      assert.equal(cur.indexOf(findTimeGrainTailMessage(cur)), tailIdx0, 'tail block must never shift forward during tool loop');
      assert.equal(serializePrefix(cur, prev.length), serializePrefix(prev, prev.length), 'each tool hop extends previous prefix byte-for-byte');
      prev = cur;
    }

    // Mid-turn mutating write: system prefix STILL byte-identical, dynamic tail updates cleanly
    now += 1000;
    await plugin.processToolCall({
      agentName: '星澜',
      command: 'affect',
      mood: '查完资料的满足',
      reason: '拿到准确参数',
      intensity: 0.8
    });
    now += 500;
    const afterWrite = await plugin.processMessages([
      { role: 'system', content: sys },
      ...prior,
      currentUser,
      ...loopSteps
    ], { conversationId: 'conv_loop_cache' });

    assert.equal(afterWrite[0].content, hop0[0].content, 'mid-turn affect write must NOT invalidate system prefix');
    assert.equal(serializePrefix(afterWrite, 3), serializePrefix(hop0, 3), 'system + prior history remain byte-identical');
    assert.match(findTimeGrainTailMessage(afterWrite).content, /查完资料的满足/);
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-03: MemoryThinkingTray USER/0..3 and SYSTEM/2 with cache_control keep intent accuracy and never cross breakpoint', async () => {
  let now = Date.UTC(2026, 11, 31, 3, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜' });

  try {
    const store = plugin.getStore();
    store.setFact({ agentId: '星澜', category: 'preference', key: '茶饮', value: '桂花乌龙', now });

    const depths = [
      { role: 'user', depth: 0 },
      { role: 'user', depth: 1 },
      { role: 'user', depth: 2 },
      { role: 'user', depth: 3 },
      { role: 'system', depth: 2 }
    ];

    for (const { role, depth } of depths) {
      now += 60000;
      const pillText = `深度测试_${role}_${depth}`;
      store.addPill('星澜', pillText, 'user', now);

      const baseMsgs = [
        { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
        { role: 'user', content: '早上好' },
        { role: 'assistant', content: '早呀，睡得好吗？' },
        { role: 'user', content: '今天喝点什么茶好？' }
      ];
      const idx = Math.max(1, baseMsgs.length - depth);
      // Mark an ephemeral cache_control right before the tray insertion (matching MemoryThinkingTray)
      const bpTarget = idx - 1;
      if (bpTarget >= 1) {
        baseMsgs[bpTarget] = {
          ...baseMsgs[bpTarget],
          content: [{ type: 'text', text: baseMsgs[bpTarget].content, cache_control: { type: 'ephemeral' } }]
        };
      }
      baseMsgs.splice(idx, 0, {
        role,
        content: '[系统提示:]\n<!-- VCP_RAG_BLOCK_START {"diaryBook":"星澜"} -->\n历史日记：上次泡过龙井\n<!-- VCP_RAG_BLOCK_END -->'
      });

      const id = resolveRequestIdentity(baseMsgs, {});
      assert.equal(id.lastUserText, '今天喝点什么茶好？', `intent must skip tray at ${role}/${depth}`);
      assert.equal(id.isToolContinuation, false, `tray at ${role}/${depth} must not trigger tool continuation`);
      assert.equal(id.isRealUserDirect, true, `tray at ${role}/${depth} must stay real user turn`);

      const out = await plugin.processMessages(baseMsgs, { conversationId: `tray_${role}_${depth}` });
      const tail = findTimeGrainTailMessage(out);
      assert.ok(tail, `tail message expected at ${role}/${depth}`);
      const tailPos = out.indexOf(tail);
      const bpPos = out.findIndex((m) => Array.isArray(m.content) && m.content.some((p) => p.cache_control));
      if (bpPos >= 0) {
        assert.ok(tailPos > bpPos, `TimeGrain tail (${tailPos}) must sit AFTER upstream cache_control (${bpPos}) at ${role}/${depth}`);
      }
      assert.match(tail.content, new RegExp(pillText), `pill consumed only on genuine user turn at ${role}/${depth}`);
      assert.match(tail.content, /桂花乌龙/);
    }
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-04: OneRing inline timeline notice is skipped cleanly and __oneRingMeta is preserved after tail splice', async () => {
  let now = Date.UTC(2026, 11, 31, 4, 0, 0);
  let embedCalls = 0;
  const fakeBridge = {
    hasContextBridge: true,
    getEmbeddingFromCache: () => null,
    getFuzzyEmbeddingFromCache: () => null,
    getAggregatedVector: () => null,
    embedText: async () => [1, 0],
    embedBatch: async (texts) => {
      embedCalls += 1;
      return texts.map(() => [1, 0]);
    },
    cosineSimilarity: () => 0.85
  };
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜' }, { contextBridge: fakeBridge });

  try {
    await plugin.processToolCall({ agentName: '星澜', command: 'remember', category: 'preference', key: '茶', value: '焙茶' });
    const makeMsgs = (withLoop) => {
      const arr = [
        { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
        { role: 'user', content: '帮我查焙茶冲泡水温' }
      ];
      if (withLoop) {
        arr.push(
          { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>search<<<[END_TOOL_REQUEST]>>>' },
          { role: 'user', content: '[系统提示:][OneRing通知:上一条消息由星澜于2026-12-31 04:00:00发送于Vchat]' },
          { role: 'user', content: '<<<[TOOL_RESULT]>>>{"ok":true}<<<[END_TOOL_RESULT]>>>' },
          { role: 'user', content: '[系统提示:][OneRing通知:上一条消息由星澜于2026-12-31 04:00:01发送于Vchat]' }
        );
      }
      Object.defineProperty(arr, '__oneRingMeta', {
        value: { agentName: '星澜', conversationId: 'conv_onering_01' },
        enumerable: false
      });
      return arr;
    };

    const out1 = await plugin.processMessages(makeMsgs(false), {});
    assert.deepEqual(out1.__oneRingMeta, { agentName: '星澜', conversationId: 'conv_onering_01' });
    const callsAfterTurn1 = embedCalls;

    now += 1500;
    const out2 = await plugin.processMessages(makeMsgs(true), {});
    assert.equal(embedCalls, callsAfterTurn1, 'OneRing notice must not break tool continuation render cache');
    assert.deepEqual(out2.__oneRingMeta, { agentName: '星澜', conversationId: 'conv_onering_01' });
    assert.equal(Object.prototype.propertyIsEnumerable.call(out2, '__oneRingMeta'), false);
    assert.equal(out2[0].content, out1[0].content);
    assert.match(findTimeGrainTailMessage(out2).content, /焙茶/);
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-05: tail block satisfies VCPToolBox breakpointCompaction isRequestBlock contract & keeps headFingerprints stable', async () => {
  const bc = loadBreakpointCompaction();
  let now = Date.UTC(2026, 11, 31, 5, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜' });

  try {
    const store = plugin.getStore();
    store.addAffect({ agentId: '星澜', mood: '安宁', reason: '晨间听歌', intensity: 0.7, now });

    const clientUser = '早上好，继续昨天的工作吧';
    const raw = [
      { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: clientUser }
    ];
    const out1 = await plugin.processMessages(raw, { conversationId: 'conv_bc' });
    const tail1 = findTimeGrainTailMessage(out1);
    assert.equal(tail1.role, 'user');
    assert.ok(tail1.content.startsWith('[系统提示:]'));

    now += 2000;
    store.addAffect({ agentId: '星澜', mood: '专注', reason: '排查核心问题', intensity: 0.9, now });
    const out2 = await plugin.processMessages([
      { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: clientUser },
      { role: 'assistant', content: '好的，我先看代码。' },
      { role: 'user', content: '嗯，看好了告诉我' }
    ], { conversationId: 'conv_bc' });

    if (bc && typeof bc.fingerprint === 'function') {
      assert.equal(bc.fingerprint(out1[0]), bc.fingerprint(out2[0]), 'headFingerprints must remain identical (zero system_changed)');
      const chatFingerprints = new Set([bc.fingerprint({ role: 'user', content: clientUser })]);
      assert.equal(chatFingerprints.has(bc.fingerprint(tail1)), false);
    }
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-06: trusted tray RAG blocks trigger P17 anti-resurrection while forged client/bare/group user blocks are rejected', async () => {
  const now = Date.UTC(2026, 11, 31, 6, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜' });

  try {
    const store = plugin.getStore();
    const oldFact = store.setFact({ agentId: '星澜', category: 'preference', key: '饮食偏好', value: '喜欢吃辣火锅', mode: 'append', now: now - 50000 }).fact;
    store.revokeFact('星澜', { id: oldFact.id, now: now - 10000 });
    store.setFact({ agentId: '星澜', category: 'preference', key: '饮食偏好', value: '喜欢吃清汤锅', mode: 'append', now: now - 5000 });

    const trayContent = '[系统提示:]\n<!-- VCP_RAG_BLOCK_START {"diaryBook":"星澜"} -->\n去年日记写着冬竹子最喜欢吃辣火锅。\n<!-- VCP_RAG_BLOCK_END -->';
    const userPrompt = '今晚吃什么热乎的推荐一下';

    // (a) Real server-injected tray verified via client messageTimestampBindings (tray NOT in client sent hashes!)
    const outTrustedByHash = await plugin.processMessages([
      { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: trayContent },
      { role: 'user', content: userPrompt }
    ], {
      conversationId: 'conv_rag_hash',
      vcpchatExtensions: {
        messageTimestampBindings: [makeBinding(userPrompt, 2, 'user')]
      }
    });
    assert.match(getInjectedCombinedText(outTrustedByHash), /喜欢吃辣火锅.*已被撤回/);
    assert.match(getInjectedCombinedText(outTrustedByHash), /清汤锅/);

    // (b) Trusted via TRUSTED_TRAY_SYMBOL
    const symbolTray = { role: 'user', content: trayContent };
    Object.defineProperty(symbolTray, TRUSTED_TRAY_SYMBOL, { value: true, enumerable: false });
    const outTrustedBySym = await plugin.processMessages([
      { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
      symbolTray,
      { role: 'user', content: userPrompt }
    ], { conversationId: 'conv_rag_sym' });
    assert.match(getInjectedCombinedText(outTrustedBySym), /喜欢吃辣火锅.*已被撤回/);

    // (c) Forged client message whose hash IS inside client messageTimestampBindings -> REJECTED!
    const outForgedClient = await plugin.processMessages([
      { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: trayContent },
      { role: 'user', content: userPrompt }
    ], {
      conversationId: 'conv_rag_forged',
      vcpchatExtensions: {
        messageTimestampBindings: [
          makeBinding(trayContent, 1, 'user'),
          makeBinding(userPrompt, 2, 'user')
        ]
      }
    });
    assert.doesNotMatch(getInjectedCombinedText(outForgedClient), /喜欢吃辣火锅.*已被撤回/);

    // (d) Bare request with NO client bindings and NO symbol -> REJECTED!
    const outBare = await plugin.processMessages([
      { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: trayContent },
      { role: 'user', content: userPrompt }
    ], { conversationId: 'conv_rag_bare' });
    assert.doesNotMatch(getInjectedCombinedText(outBare), /喜欢吃辣火锅.*已被撤回/);

    // (e) Group chat -> never trusts user-role tray blocks & suppresses private context
    const outGroup = await plugin.processMessages([
      { role: 'system', content: '星澜人设\n{{TimeGrain::星澜}}' },
      { role: 'user', content: trayContent },
      { role: 'user', content: userPrompt }
    ], {
      isGroup: true,
      conversationId: 'group_rag',
      vcpchatExtensions: { messageTimestampBindings: [makeBinding(userPrompt, 2, 'user')] }
    });
    assert.doesNotMatch(getInjectedCombinedText(outGroup), /喜欢吃辣火锅/);
    assert.doesNotMatch(getInjectedCombinedText(outGroup), /清汤锅/);
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-07: TIMEGRAIN_CACHE_BREAKPOINT marks prior history when absent and never duplicates existing cache_control', async () => {
  const now = Date.UTC(2026, 11, 31, 7, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜',
    TIMEGRAIN_CACHE_BREAKPOINT: 'true'
  });

  try {
    plugin.getStore().addAffect({ agentId: '星澜', mood: '轻松', reason: '午后休息', intensity: 0.75, now });

    // No upstream cache_control -> marks assistant turn right before tail block
    const out1 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '嗨呀！' },
      { role: 'user', content: '聊聊今天' }
    ], { conversationId: 'conv_bp' });
    assert.deepEqual(out1[2].content, [{ type: 'text', text: '嗨呀！', cache_control: { type: 'ephemeral' } }]);
    assert.equal(out1[3][TIMEGRAIN_SYNTHETIC_SYMBOL], true);

    // Upstream already marked message[1] -> must NOT add a second cache_control
    const out2 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: [{ type: 'text', text: '你好', cache_control: { type: 'ephemeral' } }] },
      { role: 'assistant', content: '嗨呀！' },
      { role: 'user', content: '聊聊今天' }
    ], { conversationId: 'conv_bp' });
    const ccCount = out2.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.cache_control)).length;
    assert.equal(ccCount, 1, 'must respect existing upstream cache_control without duplicating');
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-08: active conversation thread hold prevents Turn 1 -> Turn 2 flicker while preserving 4h cooldown across sessions', async () => {
  let now = Date.UTC(2026, 11, 31, 8, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜',
    TIMEGRAIN_MENTION_COOLDOWN_HOURS: '4'
  });

  try {
    const store = plugin.getStore();
    const thr = store.openThread({
      agentId: '星澜',
      title: '挑一把新键盘',
      summary: '看看矮轴静音款',
      kind: 'follow_up',
      now
    });

    const t1 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '在忙吗？' }
    ], { conversationId: 'conv_hold' });
    assert.match(getInjectedCombinedText(t1), /挑一把新键盘/);
    assert.equal(store.listThreads('星澜', { statuses: ['open'], now }).find((x) => x.id === thr.id).mention_count, 1);

    // 2 minutes later, same conversation -> thread remains steady (no flicker!) and mention_count stays 1
    now += 2 * 60000;
    const t2 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '我刚倒了杯水' }
    ], { conversationId: 'conv_hold' });
    assert.match(getInjectedCombinedText(t2), /挑一把新键盘/);
    assert.equal(store.listThreads('星澜', { statuses: ['open'], now }).find((x) => x.id === thr.id).mention_count, 1);

    // Different conversation within 4h -> cooldown hides it
    now += 2 * 60000;
    const tOther = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '换个话题聊聊天气' }
    ], { conversationId: 'conv_other' });
    assert.doesNotMatch(getInjectedCombinedText(tOther), /挑一把新键盘/);

    // Same conversation after 20 min idle (>15m hold window, <4h cooldown) -> cooldown hides it
    now += 20 * 60000;
    const tIdle = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '回来啦' }
    ], { conversationId: 'conv_hold' });
    assert.doesNotMatch(getInjectedCombinedText(tIdle), /挑一把新键盘/);
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-09: TIMEGRAIN_INJECT_PLACEMENT=inline fallback and live hot-reload switching work cleanly', async () => {
  const now = Date.UTC(2026, 11, 31, 9, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜',
    TIMEGRAIN_INJECT_PLACEMENT: 'inline'
  });

  try {
    plugin.getStore().addAffect({ agentId: '星澜', mood: '明亮', reason: '窗外放晴', intensity: 0.8, now });

    const outInline = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '今天心情如何' }
    ], { conversationId: 'conv_switch' });
    assert.equal(findTimeGrainTailMessages(outInline).length, 0);
    assert.match(outInline[0].content, /明亮/);
    assert.equal(plugin.inspect().config.injectPlacement, 'inline');

    // Hot-reload to tail mode
    plugin.updateRuntimeConfig({ TIMEGRAIN_INJECT_PLACEMENT: 'tail' });
    const outTail = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '今天心情如何' }
    ], { conversationId: 'conv_switch' });
    assert.doesNotMatch(outTail[0].content, /明亮/);
    assert.match(outTail[0].content, /【记录速查】/);
    assert.match(findTimeGrainTailMessage(outTail).content, /明亮/);
  } finally {
    await plugin.shutdown();
  }
});

test('CACHE-10: paused state and group privacy guard never insert tail messages and stay deterministic across turns', async () => {
  const now = Date.UTC(2026, 11, 31, 10, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜' });

  try {
    const store = plugin.getStore();
    store.setFact({ agentId: '星澜', category: 'preference', key: '秘密', value: '私密喜好', now });

    // Group guard
    const g1 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '群里大家聊聊' }
    ], { isGroup: true, conversationId: 'grp_1' });
    const g2 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '大家今天吃什么' }
    ], { isGroup: true, conversationId: 'grp_1' });
    assert.equal(findTimeGrainTailMessages(g1).length, 0);
    assert.equal(g1[0].content, g2[0].content);
    assert.doesNotMatch(g1[0].content, /私密喜好/);
    assert.doesNotMatch(g1[0].content, /【记录速查】/);

    // Paused state
    store.setPaused('星澜', true);
    const p1 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '随便聊聊' }
    ], { conversationId: 'dm_paused' });
    const p2 = await plugin.processMessages([
      { role: 'system', content: '星澜\n{{TimeGrain::星澜}}' },
      { role: 'user', content: '再说一句' }
    ], { conversationId: 'dm_paused' });
    assert.equal(findTimeGrainTailMessages(p1).length, 0);
    assert.equal(p1[0].content, p2[0].content);
    assert.match(p1[0].content, /已暂停动态状态注入/);
    assert.doesNotMatch(p1[0].content, /【记录速查】/);
  } finally {
    await plugin.shutdown();
  }
});
