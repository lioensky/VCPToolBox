'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const contextBudget = require('../modules/contextBudget');
const finalContextStore = require('../modules/finalContextStore');
const jevFoldFilter = require('../modules/jevFoldFilter');
const { resolveDynamicFoldProtocol } = require('../modules/messageProcessor');
const {
  classifyMediaPart,
  stripConsumedHeavyInlineMedia,
  adaptMediaPartsForTargetModel
} = require('../modules/mediaPartUtils');

test('#821 & #860: WAV wrapped in image_url is metered as audio (excluded from image count) and adapted/downgraded per target model', () => {
  const wavBase64 = Buffer.alloc(128 * 1024, 0x52).toString('base64');
  const pngBase64 = Buffer.alloc(8 * 1024, 0x89).toString('base64');
  const wavPart = { type: 'image_url', image_url: { url: `data:audio/wav;base64,${wavBase64}` } };
  const pngPart = { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } };

  assert.equal(classifyMediaPart(wavPart).kind, 'audio');
  assert.equal(classifyMediaPart(pngPart).kind, 'image');

  // Audio tokens scale with audio size rather than static IMAGE_PART_TOKENS (765), while PNG stays constant 765
  const audioMsgTokens = contextBudget.estimateMessageTokens({ role: 'user', content: [wavPart] });
  const imageMsgTokens = contextBudget.estimateMessageTokens({ role: 'user', content: [pngPart] });
  assert.equal(imageMsgTokens, 765 + 4);
  assert.notEqual(audioMsgTokens, imageMsgTokens);

  // FinalContextStore distinguishes audio note from image note
  finalContextStore.setLastFinalContext({
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: [wavPart, pngPart] }]
  });
  const snap = finalContextStore.getLastFinalContext();
  const summarizedParts = snap.summary.blocks[0].parts;
  assert.equal(summarizedParts[0].note, '[多模态附件：音频]');
  assert.equal(summarizedParts[1].note, '[多模态附件：图片]');

  // Fallback adaptation:
  // 1) Gemini primary keeps native inline data:audio/wav in image_url
  const forGemini = adaptMediaPartsForTargetModel([{ role: 'user', content: [wavPart] }], 'gemini-2.5-pro', { isFallbackAttempt: false });
  assert.equal(forGemini.adaptedCount, 0);

  // 2) Audio-capable OpenAI model converts to standard input_audio
  const forAudioModel = adaptMediaPartsForTargetModel([{ role: 'user', content: [wavPart] }], 'gpt-4o-audio-preview', { isFallbackAttempt: true });
  assert.equal(forAudioModel.adaptedCount, 1);
  assert.equal(forAudioModel.messages[0].content[0].type, 'input_audio');
  assert.equal(forAudioModel.messages[0].content[0].input_audio.format, 'wav');

  // 3) Fallback to non-audio OpenAI/Claude or text-only model downgrades audio to safe text notice (preventing HTTP 400)
  const forClaudeFallback = adaptMediaPartsForTargetModel([{ role: 'user', content: [wavPart, pngPart] }], 'claude-sonnet-4', { isFallbackAttempt: true });
  assert.equal(forClaudeFallback.adaptedCount, 1);
  assert.equal(forClaudeFallback.messages[0].content[0].type, 'text');
  assert.equal(forClaudeFallback.messages[0].content[1].type, 'image_url'); // image preserved on vision model

  const forTextOnly = adaptMediaPartsForTargetModel([{ role: 'user', content: [wavPart, pngPart] }], 'deepseek-chat', { isTextOnly: true, isFallbackAttempt: true });
  assert.equal(forTextOnly.adaptedCount, 2);
  assert.ok(forTextOnly.messages[0].content.every(p => p.type === 'text'));
});

test('#860: stripConsumedHeavyInlineMedia anneals >2MB historical audio/video in tool continuations while preserving current round media', () => {
  const bigAudio = 'data:audio/wav;base64,' + 'A'.repeat(3 * 1024 * 1024);
  const smallImage = 'data:image/png;base64,' + 'B'.repeat(4096);
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '听一下这段录音' }, { type: 'image_url', image_url: { url: bigAudio } }] },
    { role: 'assistant', content: '正在调用工具分析' },
    { role: 'user', content: [{ type: 'text', text: '最新工具刚读入的新音频' }, { type: 'image_url', image_url: { url: bigAudio } }, { type: 'image_url', image_url: { url: smallImage } }] }
  ];

  // Protect >= roundStartIndex (2), anneal < 2
  const res = stripConsumedHeavyInlineMedia(messages, { beforeIndex: 2, byteThreshold: 2 * 1024 * 1024 });
  assert.equal(res.strippedCount, 1);
  assert.equal(res.messages[0].content[1].type, 'text');
  assert.match(res.messages[0].content[1].text, /省略重复上传/);
  // Latest round (index 2) untouched
  assert.equal(res.messages[2].content[1].type, 'image_url');
});

test('#859: FileOperator ReadFile caps single-line 1.5MB minified text and ContextBudget slimOversizedLatestToolResults bounds gigantic latest tool slot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-fo-859-'));
  try {
    const giantJsonPath = path.join(tmpDir, 'history.json');
    const line = '{"msg":"' + 'x'.repeat(100000) + '"}';
    fs.writeFileSync(giantJsonPath, Array.from({ length: 16 }, () => line).join('\n'), 'utf8'); // ~1.6 MB in 16 lines

    const pluginResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'Plugin', 'FileOperator', 'FileOperator.js')], {
        env: { ...process.env, ALLOWED_DIRECTORIES: tmpDir, MAX_TEXT_RETURN_CHARS: '50000' }
      });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => {
        if (code !== 0) return reject(new Error(err || `exit ${code}`));
        resolve(JSON.parse(out));
      });
      child.stdin.end(JSON.stringify({ command: 'ReadFile', filePath: giantJsonPath, lines: 'tail:60' }));
    });

    assert.equal(pluginResult.status, 'success');
    const payload = typeof pluginResult.result === 'string' ? JSON.parse(pluginResult.result) : pluginResult.result;
    assert.equal(payload.details.textTruncation.truncated, true);
    assert.equal(payload.details.textTruncation.mode, 'tail');
    assert.equal(payload.details.textTruncation.limitChars, 50000);
    assert.ok(payload.content[1].text.length < 52000, `expected bounded text, got ${payload.content[1].text.length}`);

    // ContextBudget fallback guard for gigantic latest tool result (>= roundStartIndex)
    const messages = [
      { role: 'user', content: '读取大文件' },
      { role: 'assistant', content: '调用工具' },
      { role: 'tool', tool_call_id: 'call_1', content: 'H'.repeat(300000) } // ~100k tokens
    ];
    const guard = contextBudget.createBudgetGuard({ limit: 30000, mode: 'enforce' });
    // Regular slimToFit protects >= roundStartIndex (2), so slimmed === 0
    assert.equal(contextBudget.slimToFit(messages, 2, () => guard.check({ messages }, 'tool_loop', { silent: true }).over), 0);
    assert.equal(guard.check({ messages }, 'tool_loop', { silent: true }).over, true);

    // Fallback guard slims the gigantic latest tool slot while preserving >20k chars of head+tail
    const fallbackSlimmed = contextBudget.slimOversizedLatestToolResults(messages, 2, () => guard.check({ messages }, 'tool_loop', { silent: true }).over);
    assert.ok(fallbackSlimmed >= 1);
    assert.equal(guard.check({ messages }, 'tool_loop', { silent: true }).over, false);
    assert.ok(messages[2].content.length > 20000 && messages[2].content.length < 40000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#793 & #830: jevFoldFilter shards >32 questions atomically, opens signal circuit on timeout, and SkillBridge bounds fallback chars', async () => {
  jevFoldFilter.clearTurnCache();
  const prevEnv = {
    JevFoldFilter: process.env.JevFoldFilter,
    JevFoldMinChars: process.env.JevFoldMinChars,
    JevFoldMaxQuestions: process.env.JevFoldMaxQuestions,
    JevFoldGate: process.env.JevFoldGate
  };
  process.env.JevFoldFilter = 'true';
  process.env.JevFoldMinChars = '0';
  process.env.JevFoldMaxQuestions = '32';
  process.env.JevFoldGate = '0.5';

  try {
    // 1. 40 descriptions + 1 turn_intent = 41 questions -> must split into 2 concurrent shards (32 + 9 <= 32 each)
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
    // Force JEV enabled without valid client by mocking jevClient temporarily via require.cache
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
      // All 8 skill paths must still be exposed as pointers!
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
