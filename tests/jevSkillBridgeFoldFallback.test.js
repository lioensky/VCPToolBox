'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jevFoldFilter = require('../modules/jevFoldFilter');
const { resolveDynamicFoldProtocol } = require('../modules/messageProcessor');

test('#830: jevFoldFilter defaults to JEV 1.1.6 256-question single request, shards only past maxQuestions, opens signal circuit on timeout, and SkillBridge bounds fallback chars', async () => {
  jevFoldFilter.clearTurnCache();
  const prevEnv = {
    JevFoldFilter: process.env.JevFoldFilter,
    JevFoldMinChars: process.env.JevFoldMinChars,
    JevFoldMaxQuestions: process.env.JevFoldMaxQuestions,
    JevFoldGate: process.env.JevFoldGate
  };
  process.env.JevFoldFilter = 'true';
  process.env.JevFoldMinChars = '0';
  delete process.env.JevFoldMaxQuestions;
  process.env.JevFoldGate = '0.5';

  try {
    // 0. Default maxQuestions is 256 (JEV 1.1.6): 70 descriptions + 1 turn_intent = 71 questions -> 1 single request, zero token duplication
    assert.equal(jevFoldFilter.getConfig().maxQuestions, 256);
    let singleBatchCalls = 0;
    const seventyCands = Array.from({ length: 70 }, (_, i) => ({
      description: `原生区块_${i}`,
      content: '正文'.repeat(100)
    }));
    const singleRes = await jevFoldFilter.filterCandidates({
      userContent: '测试默认 256 上限不拆片',
      candidates: seventyCands,
      universe: [],
      client: {
        isConfigured: () => true,
        decide: async (_state, questions) => {
          singleBatchCalls++;
          assert.equal(Object.keys(questions).length, 71);
          const answers = {};
          for (const k of Object.keys(questions)) answers[k] = { type: 'noul', noul: 0.9 };
          return { answers };
        }
      }
    });
    assert.equal(singleRes.applied, true);
    assert.equal(singleBatchCalls, 1);

    // 1. Explicit JevFoldMaxQuestions=32 (or >256 blocks): 40 descriptions + 1 turn_intent = 41 questions -> 2 concurrent shards
    jevFoldFilter.clearTurnCache();
    process.env.JevFoldMaxQuestions = '32';
    const shardSizes = [];
    const fortyCands = Array.from({ length: 40 }, (_, i) => ({
      description: `技能描述_${i}`,
      content: '正文'.repeat(100)
    }));
    const shardingClient = {
      isConfigured: () => true,
      decide: async (_state, questions) => {
        const keys = Object.keys(questions);
        assert.ok(keys.length <= 32, `shard exceeded 32 questions: ${keys.length}`);
        shardSizes.push(keys.length);
        const answers = {};
        for (const [k, q] of Object.entries(questions)) {
          if (k === 'turn_intent') answers[k] = { type: 'noul', noul: 0.95 };
          else answers[k] = { type: 'noul', noul: q.instructions.includes('技能描述_37') ? 0.92 : 0.1 };
        }
        return { answers };
      }
    };
    const shardRes = await jevFoldFilter.filterCandidates({
      userContent: '执行第 37 号技能',
      candidates: fortyCands,
      universe: [],
      client: shardingClient
    });
    assert.equal(shardRes.applied, true);
    assert.equal(shardSizes.length, 2);
    assert.equal(shardRes.droppedIndices.length, 39);
    assert.equal(shardRes.droppedIndices.includes(37), false);

    // 2. Per-signal timeout circuit breaker prevents repeated 4s waits on same AbortController
    jevFoldFilter.clearTurnCache();
    const ac = new AbortController();
    let timeoutCalls = 0;
    const timeoutClient = {
      isConfigured: () => true,
      decide: async () => {
        timeoutCalls++;
        const err = new Error('request timed out');
        err.code = 'ETIMEDOUT';
        throw err;
      }
    };
    const firstTimeout = await jevFoldFilter.filterCandidates({
      userContent: '第一次超时消息',
      candidates: [{ description: '技能A', content: 'x'.repeat(2000) }],
      universe: [],
      signal: ac.signal,
      client: timeoutClient
    });
    assert.equal(firstTimeout.applied, false);
    assert.equal(timeoutCalls, 1);

    const secondShortCircuit = await jevFoldFilter.filterCandidates({
      userContent: '同轮第二个占位符',
      candidates: [{ description: '技能B', content: 'x'.repeat(2000) }],
      universe: [],
      signal: ac.signal,
      client: timeoutClient
    });
    assert.equal(secondShortCircuit.applied, false);
    assert.equal(secondShortCircuit.reason, 'jev_signal_circuit_open');
    assert.equal(timeoutCalls, 1, 'second fold block on same timed-out signal must short-circuit immediately');

    // 3. SkillBridge bounded char fallback on JEV failure
    const heavyFoldObj = {
      vcp_dynamic_fold: true,
      dynamic_fold_strategy: 'toolbox_block_similarity',
      fallback_char_budget: 6000,
      fold_blocks: [
        { threshold: 0, content: '这里是Skill技能目录总览' },
        ...Array.from({ length: 8 }, (_, idx) => ({
          threshold: 0.3,
          description: `技能${idx}核心适用场景与排除边界`,
          content: `- Skill: skill-${idx}\n- 路径: /skills/skill-${idx}/SKILL.md\n\n` + `技能${idx}详细正文`.repeat(600)
        }))
      ]
    };
    const jevClientPath = require.resolve('../modules/jevClient');
    const origJevClient = require.cache[jevClientPath];
    require.cache[jevClientPath] = {
      id: jevClientPath,
      filename: jevClientPath,
      loaded: true,
      exports: {
        isConfigured: () => true,
        decide: async () => { const e = new Error('HTTP 502'); e.code = 'JEV_HTTP_502'; throw e; }
      }
    };
    try {
      jevFoldFilter.clearTurnCache();
      const fakeRag = {
        _getWeightedAverageVector: (vecs) => vecs.find(Boolean) || [1, 0],
        getSingleEmbeddingCached: async (txt) => txt.includes('技能2') ? [1, 0] : [0.9, 0.1]
      };
      const prevPluginMgr = global.pluginManager;
      const out = await resolveDynamicFoldProtocol(heavyFoldObj, {
        messages: [{ role: 'user', content: '请使用技能2完成任务' }],
        pluginManager: {
          getServiceModule: () => fakeRag,
          messagePreprocessors: new Map([['RAGDiaryPlugin', fakeRag]])
        }
      }, 'VCPSkillBridge');
      assert.ok(out.length < 10000, `expected bounded fallback < 10000 chars, got ${out.length}`);
      for (let idx = 0; idx < 8; idx++) {
        assert.match(out, new RegExp(`/skills/skill-${idx}/SKILL\\.md`));
      }
      if (prevPluginMgr !== undefined) global.pluginManager = prevPluginMgr;
    } finally {
      if (origJevClient) require.cache[jevClientPath] = origJevClient;
      else delete require.cache[jevClientPath];
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jevFoldFilter.clearTurnCache();
  }
});
