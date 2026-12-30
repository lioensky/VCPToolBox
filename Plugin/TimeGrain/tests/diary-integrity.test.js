'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const {
  MAX_SINGLE_DIARY_BLOCK_CHARS,
  MAX_EXTRACTED_DIARY_CHARS,
  extractRecalledDiaryContext
} = require('../core/cognition-view');
const { collectSystemSegments, resolveRequestIdentity } = require('../core/identity');
const { createMemoryBridge } = require('../services/memory-bridge');
const { createTimeGrainPlugin } = require('../index');
const createTimeGrainRouter = require('../routes/admin');

const formatterPath = path.resolve(__dirname, '..', '..', 'RAGDiaryPlugin', 'RAGResultFormatter.js');
const RAGResultFormatter = fs.existsSync(formatterPath) ? require(formatterPath) : null;

function formatBlock(body, metadata = { diaryBook: 'SyntheticBook' }, displayName = '合成日记本') {
  if (RAGResultFormatter && typeof RAGResultFormatter.formatStandardResults === 'function') {
    return RAGResultFormatter.formatStandardResults(
      [{ text: body, fullPath: `${metadata.diaryBook || 'synth'}/entry.txt`, source: 'rag' }],
      displayName,
      metadata
    );
  }
  const metaStr = JSON.stringify(metadata);
  return `<!-- VCP_RAG_BLOCK_START ${metaStr} -->[检索引擎: RiverMemo V5；双曲 Chunk 召回与双曲 Tag 观测，原生 RiverMemo 读出。]\\n\n[--- 从"${displayName}"中检索到的相关记忆片段 ---]\n* ${body}\n    [路径: file:///${metadata.diaryBook || 'synth'}/entry.txt]\n[--- 记忆片段结束 ---]\n<!-- VCP_RAG_BLOCK_END -->`;
}

function innerOf(block) {
  const s = block.indexOf('-->');
  const e = block.lastIndexOf('<!-- VCP_RAG_BLOCK_END -->');
  return block.slice(s + 3, e).trim();
}

function buildSizedBody(n, tag) {
  const head = `[HEAD_${tag}] `;
  const mid = ` [MID_${tag}] `;
  const tail = ` [TAIL_${tag}]`;
  const avail = Math.max(0, n - head.length - mid.length - tail.length);
  const left = Math.floor(avail / 2);
  const right = avail - left;
  return `${head}${'甲'.repeat(left)}${mid}${'乙'.repeat(right)}${tail}`;
}

function startTestServer(router) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/admin_api', router);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('DIARY-01: all 10 single-block sizes (1k..90k) preserve exact full body and middle canary verbatim', () => {
  const sizes = [1000, 19000, 30000, 39000, 39500, 40000, 41000, 45000, 60000, 90000];
  for (const n of sizes) {
    const body = buildSizedBody(n, `S${n}`);
    const block = formatBlock(body, { diaryBook: `Book_${n}` }, `合成_${n}`);
    const expectedInner = innerOf(block);
    const ctx = extractRecalledDiaryContext(block);

    assert.equal(ctx.ragBlockCount, 1, `size=${n} block count`);
    assert.equal(ctx.hasExplicitRagBlocks, true, `size=${n} explicit flag`);
    assert.equal(ctx.blocks.length, 1, `size=${n} blocks length`);
    assert.equal(ctx.blocks[0].isComplete, true, `size=${n} must be complete`);
    assert.equal(ctx.blocks[0].truncated, false, `size=${n} must not truncate`);
    assert.equal(ctx.blocks[0].body.includes(`[MID_S${n}]`), true, `size=${n} middle canary missing`);
    assert.equal(ctx.blocks[0].body, expectedInner, `size=${n} full body must match verbatim`);
    assert.equal(ctx.degraded, false, `size=${n} must not degrade`);
  }
});

test('DIARY-02: 3 independent blocks (8k/12k/15k/19k/25k each) stay separated with independent metadata, topics, and conflict detection', async () => {
  const sizes = [8000, 12000, 15000, 19000, 25000];
  for (const n of sizes) {
    const b1 = formatBlock(`${buildSizedBody(n, `A${n}`)} 讨论了螃蟹`, { diaryBook: 'BookA', semanticGroups: ['饮食'] }, '本A');
    const b2 = formatBlock(`${buildSizedBody(n, `B${n}`)} 去年最喜欢吃辣火锅`, { diaryBook: 'BookB', semanticGroups: ['观影'] }, '本B');
    const b3 = formatBlock(`${buildSizedBody(n, `C${n}`)} 听了一场爵士乐演出`, { diaryBook: 'BookC', semanticGroups: ['音乐'] }, '本C');
    const combined = `${b1}\n\n${b2}\n\n${b3}`;
    const ctx = extractRecalledDiaryContext(combined);

    assert.equal(ctx.ragBlockCount, 3, `size=${n} must detect all 3 blocks`);
    assert.deepEqual(ctx.ragDiaryBooks, ['BookA', 'BookB', 'BookC']);
    assert.equal(ctx.blocks[0].body, innerOf(b1), `size=${n} block 0 verbatim`);
    assert.equal(ctx.blocks[1].body, innerOf(b2), `size=${n} block 1 verbatim`);
    assert.equal(ctx.blocks[2].body, innerOf(b3), `size=${n} block 2 verbatim`);
    assert.ok(ctx.blocks[0].topicGroups.includes('food'));
    assert.ok(ctx.blocks[1].topicGroups.includes('movie'));
    assert.ok(ctx.blocks[2].topicGroups.includes('music'));
    assert.equal(ctx.blocks[0].body.includes(`[TAIL_C${n}]`), false, 'must never stitch block 1 start with block 3 end');

    // Lexical conflict check hits middle block (BookB) & semantic check samples fairly across blocks
    const mbLex = createMemoryBridge(null);
    const conflicts = mbLex.detectStaleDiaryConflicts(
      ctx,
      [{ key: '饮食偏好', value: '喜欢吃辣火锅', status: 'revoked' }],
      [{ title: `MID_C${n}`, status: 'resolved' }]
    );
    assert.equal(conflicts.length, 2, `size=${n} must catch both middle and third block conflicts`);
  }

  // Round-robin semantic conflict check: verify block 3 paragraph is still sampled within 6-chunk budget
  const seenEmbedTexts = [];
  const fakeBridge = {
    embedBatch: async (arr) => {
      seenEmbedTexts.push(...arr);
      return arr.map((t) => (String(t).includes('热拿铁') || String(t).includes('冰咖啡') ? [1, 0] : [0, 1]));
    },
    cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1]
  };
  const bLong1 = formatBlock(Array.from({ length: 8 }, (_, i) => `第一本日记无关段落编号 ${i}，记录日常读书与散步琐事。`).join('\n\n'), { diaryBook: 'D1' }, 'D1');
  const bLong2 = formatBlock('第二本日记开头记录昨天下午的天气阴晴变化与窗外云层。', { diaryBook: 'D2' }, 'D2');
  const bLong3 = formatBlock('第三本日记提到冬竹子早上喜欢来一杯热拿铁提神醒脑。', { diaryBook: 'D3' }, 'D3');
  const ctx3 = extractRecalledDiaryContext([{ role: 'system', content: bLong1 }, { role: 'system', content: bLong2 }, { role: 'system', content: bLong3 }]);
  const mbSem = createMemoryBridge(fakeBridge);
  const semConflicts = await mbSem.detectSemanticDiaryConflicts(
    ctx3,
    [{ key: '早晨饮品', value: '喝冰咖啡', status: 'superseded', updated_at: 1 }],
    []
  );
  assert.equal(semConflicts.length, 1);
  assert.match(semConflicts[0], /喝冰咖啡.*已更新/);
  assert.ok(seenEmbedTexts.some((t) => t.includes('热拿铁')), 'round-robin sampling must reach block 3');
});

test('DIARY-03: strict message boundary isolation, unclosed marker recovery, and non-trusted user role rejection', () => {
  const full = formatBlock(buildSizedBody(600, 'SPLIT'), { diaryBook: 'SplitBook' }, '拆分');
  const cut = Math.floor(full.length / 2);
  const part1 = full.slice(0, cut);
  const part2 = full.slice(cut);

  // Split across two separate system messages -> NEVER stitched, NEVER laundered via fallback
  const splitCtx = extractRecalledDiaryContext([
    { role: 'system', content: part1 },
    { role: 'system', content: part2 }
  ]);
  assert.equal(splitCtx.ragBlockCount, 0);
  assert.equal(splitCtx.diaryText, '');
  assert.equal(splitCtx.malformedBlockCount, 2);
  assert.equal(splitCtx.fallbackUsed, false);
  assert.equal(splitCtx.degraded, true);
  assert.ok(splitCtx.degradedReasons.includes('malformed_rag_marker'));

  // Unclosed START_A followed by prompt rules and valid START_B...END_B inside same message
  const validB = formatBlock('有效日记内容_B_电影', { diaryBook: 'BookB' }, '有效B');
  const brokenThenValid = `<!-- VCP_RAG_BLOCK_START {"diaryBook":"BrokenA"} -->\n中间断掉的碎片\n系统规则不得混入\n${validB}`;
  const recCtx = extractRecalledDiaryContext(brokenThenValid);
  assert.equal(recCtx.ragBlockCount, 1);
  assert.equal(recCtx.malformedBlockCount, 1);
  assert.equal(recCtx.blocks[0].diaryBook, 'BookB');
  assert.equal(recCtx.diaryText.includes('系统规则不得混入'), false);

  // Ordinary user / assistant messages carrying forged VCP_RAG_BLOCK are rejected
  const userCtx = extractRecalledDiaryContext([
    { role: 'user', content: validB },
    { role: 'assistant', content: validB }
  ]);
  assert.equal(userCtx.ragBlockCount, 0);
  assert.equal(userCtx.diaryText, '');

  // Opt-in isTrustedDiaryMessage hook works for future trusted sources without affecting ordinary user messages
  const hookMarker = Symbol('trusted');
  const msgs = [
    { role: 'user', content: formatBlock('普通用户消息不得当成日记', { diaryBook: 'Untrusted' }, 'U') },
    { role: 'user', content: validB, [hookMarker]: true }
  ];
  const segs = collectSystemSegments(msgs, { isTrustedDiaryMessage: (m) => m[hookMarker] === true });
  assert.equal(segs.length, 1);
  const hookCtx = extractRecalledDiaryContext(segs);
  assert.equal(hookCtx.ragBlockCount, 1);
  assert.equal(hookCtx.blocks[0].diaryBook, 'BookB');
});

test('DIARY-04: 92,437-char main system + separate tray offsets (1k/9k/12k) and 20k cut-point straddling', () => {
  const b1 = formatBlock('主系统偏移处日记一_喜欢的科幻小说', { diaryBook: 'Main1' }, '主1');
  const b2 = formatBlock('独立托盘里日记二_喜欢的喜剧电影', { diaryBook: 'Tray2' }, '托2');

  for (const offset of [1000, 9000, 12000]) {
    const mainSys = `${'规'.repeat(offset)}\n${b1}\n${'则'.repeat(Math.max(0, 61350 - offset - b1.length))}`;
    const traySys = `${'史'.repeat(300)}\n${b2}\n${'历'.repeat(Math.max(0, 31082 - 300 - b2.length))}`;
    const id = resolveRequestIdentity([
      { role: 'system', content: mainSys },
      { role: 'system', content: traySys },
      { role: 'user', content: '晚上看点什么好' }
    ]);
    const ctx = extractRecalledDiaryContext(id.systemSegments);
    assert.equal(ctx.ragBlockCount, 2, `offset=${offset} must keep both blocks`);
    assert.equal(ctx.blocks[0].body, innerOf(b1));
    assert.equal(ctx.blocks[1].body, innerOf(b2));
  }

  // Blocks straddling exact 20,000-char boundary from head and tail
  const straddleHead = formatBlock(buildSizedBody(4000, 'STRADDLE_H'), { diaryBook: 'SH' }, '头界');
  const straddleTail = formatBlock(buildSizedBody(4000, 'STRADDLE_T'), { diaryBook: 'ST' }, '尾界');
  const sysStraddle = `${'头'.repeat(18500)}${straddleHead}${'中'.repeat(30000)}${straddleTail}${'尾'.repeat(18500)}`;
  const ctxStraddle = extractRecalledDiaryContext(sysStraddle);
  assert.equal(ctxStraddle.ragBlockCount, 2);
  assert.equal(ctxStraddle.blocks[0].body, innerOf(straddleHead));
  assert.equal(ctxStraddle.blocks[1].body, innerOf(straddleTail));
});

test('DIARY-05: oversized single block and total extraction budget degrade contiguously with explicit flags', () => {
  // Single block exceeding default MAX_SINGLE_DIARY_BLOCK_CHARS (100,000)
  const hugeBody = buildSizedBody(MAX_SINGLE_DIARY_BLOCK_CHARS + 35000, 'HUGE');
  const hugeBlock = formatBlock(hugeBody, { diaryBook: 'HugeBook' }, '超大');
  const expectedHuge = innerOf(hugeBlock);
  const ctxHuge = extractRecalledDiaryContext(hugeBlock);
  assert.equal(ctxHuge.ragBlockCount, 1);
  assert.equal(ctxHuge.blocks[0].isComplete, false);
  assert.equal(ctxHuge.blocks[0].truncated, true);
  assert.equal(ctxHuge.blocks[0].truncationStrategy, 'contiguous_prefix');
  assert.equal(ctxHuge.oversizedBlockCount, 1);
  assert.equal(ctxHuge.degraded, true);
  assert.ok(ctxHuge.degradedReasons.includes('single_block_exceeded_budget'));
  assert.ok(expectedHuge.startsWith(ctxHuge.blocks[0].body), 'must be strictly contiguous prefix (no head+tail splice!)');
  assert.equal(ctxHuge.blocks[0].body.includes('[TAIL_HUGE]'), false);

  // Custom 40,000 single-block cap on 90,000-char block
  const b90 = formatBlock(buildSizedBody(90000, 'B90'), { diaryBook: 'B90' }, '九万');
  const ctx40 = extractRecalledDiaryContext(b90, { maxSingleBlockChars: 40000 });
  assert.equal(ctx40.blocks[0].isComplete, false);
  assert.equal(ctx40.blocks[0].truncationStrategy, 'contiguous_prefix');
  assert.ok(innerOf(b90).startsWith(ctx40.blocks[0].body));

  // Total extraction budget exhaustion omits trailing overflow block explicitly
  const bm1 = formatBlock(buildSizedBody(50000, 'M1'), { diaryBook: 'M1' }, '一');
  const bm2 = formatBlock(buildSizedBody(50000, 'M2'), { diaryBook: 'M2' }, '二');
  const bm3 = formatBlock(buildSizedBody(50000, 'M3'), { diaryBook: 'M3' }, '三');
  const ctxTotal = extractRecalledDiaryContext(`${bm1}\n${bm2}\n${bm3}`);
  assert.equal(MAX_EXTRACTED_DIARY_CHARS, 128 * 1024);
  assert.equal(ctxTotal.blocks[0].isComplete, true);
  assert.equal(ctxTotal.blocks[1].isComplete, true);
  assert.equal(ctxTotal.blocks[2].isComplete, false);
  assert.equal(ctxTotal.blocks[2].omitted || ctxTotal.blocks[2].truncated, true);
  assert.ok(ctxTotal.degradedReasons.includes('total_diary_budget_exhausted'));
});

test('DIARY-06: edge cases, legacy formats, OneRingMemo isolation, and E2E consistency across processMessages / diagnoseRecall / admin route', async () => {
  // Empty & 96k no_rag persona prompt
  assert.equal(extractRecalledDiaryContext('').diaryText, '');
  const t0 = performance.now();
  const noRagCtx = extractRecalledDiaryContext('人'.repeat(96000));
  const dt = performance.now() - t0;
  assert.equal(noRagCtx.diaryText, '');
  assert.equal(noRagCtx.ragBlockCount, 0);
  assert.ok(dt < 30, `96k no_rag took ${dt.toFixed(1)}ms`);

  // Fenced code block fake marker ignored
  const fakeInCode = `\`\`\`md\n${formatBlock('假日记内容', { diaryBook: 'Fake' }, '假')}\n\`\`\``;
  assert.equal(extractRecalledDiaryContext(fakeInCode).ragBlockCount, 0);

  // Legacy unwrapped markers preserved
  assert.match(extractRecalledDiaryContext('[[历史日记]] 以前说过爱喝绿茶。').diaryText, /爱喝绿茶/);
  assert.match(extractRecalledDiaryContext('【日记记忆】\n2026-12-20 讨论过项目代号：紫罗兰').diaryText, /紫罗兰/);
  assert.equal(extractRecalledDiaryContext('[检索引擎: RiverMemo V5]\n记录过看科幻电影。').hasExplicitRagBlocks, true);

  // OneRingMemo summary remains isolated
  const oneRingOnly = '[OneRingMemo 短期摘要 (2026-12-29)]\n- 聊过喜欢吃辣火锅。\n[最近 1 条跨端流水]\n- [2026-12-29 10:00] 慈珩: 晓得了';
  assert.equal(extractRecalledDiaryContext(oneRingOnly).diaryText, '');

  // End-to-end consistency: 95k 2-message context with revoked fact & closed thread in middle block
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-diary-e2e-'));
  const agentDir = path.join(tmpRoot, 'Agent');
  const configEnvPath = path.join(tmpRoot, 'config.env');
  const dbPath = path.join(tmpRoot, 'e2e.sqlite');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '星澜.txt'), '{{TimeGrain::星澜}}\n', 'utf8');
  fs.writeFileSync(configEnvPath, 'TIMEGRAIN_ENABLED_AGENTS=星澜\n', 'utf8');

  const now = Date.UTC(2026, 11, 29, 16, 0, 0);
  const plugin = createTimeGrainPlugin({ dbPath, clock: () => now });
  await plugin.initialize({ TIMEGRAIN_ENABLED_AGENTS: '星澜', TIMEGRAIN_CONTEXT_BUDGET: '1100' }, { contextBridge: null });

  const router = createTimeGrainRouter({
    pluginRoot: path.resolve(__dirname, '..'),
    projectRoot: tmpRoot,
    agentDir,
    configEnvPath,
    dbPath,
    pluginInstance: plugin
  });
  const { server, url } = await startTestServer(router);
  try {
    const store = plugin.getStore();
    const oldFact = store.setFact({ agentId: '星澜', category: 'preference', key: '饮食偏好', value: '喜欢吃辣火锅', mode: 'append', now: now - 50000 }).fact;
    store.revokeFact('星澜', { id: oldFact.id, now: now - 10000 });
    store.setFact({ agentId: '星澜', category: 'preference', key: '饮食偏好', value: '喜欢吃清汤锅', mode: 'append', now: now - 5000 });
    const th = store.openThread({ agentId: '星澜', title: '旧待办事项', summary: '早已处理完', kind: 'follow_up', now: now - 50000 });
    store.setThreadStatus('星澜', th.id, 'resolved', now - 10000);

    const midRag = formatBlock('去年日记写着冬竹子以前喜欢吃辣火锅，而且提到旧待办事项还没弄完。', { diaryBook: '星澜', semanticGroups: ['饮食'] }, '星澜日记');
    const msgSys1 = `${'前'.repeat(48000)}\n${midRag}\n${'后'.repeat(46000)}\n{{TimeGrain::星澜}}`;
    const msgSys2 = '独立补充系统消息，包含无关说明。';

    const outMsgs = await plugin.processMessages([
      { role: 'system', content: msgSys1 },
      { role: 'system', content: msgSys2 },
      { role: 'user', content: '今晚想吃点什么热乎的推荐一下' }
    ]);
    assert.match(getInjectedCombinedText(outMsgs), /喜欢吃辣火锅.*已被撤回/);
    assert.match(getInjectedCombinedText(outMsgs), /喜欢吃清汤锅/);
    const procDiag = plugin.getRecallDiagnostics('星澜', { limit: 1 })[0];

    const directDiag = await plugin.diagnoseRecall('星澜', {
      queryText: '今晚想吃点什么热乎的推荐一下',
      systemMessages: [msgSys1, msgSys2],
      allowSemanticSystemConflict: false
    });
    const httpResp = await fetch(`${url}/admin_api/time-grain/context/${encodeURIComponent('星澜')}/diagnose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queryText: '今晚想吃点什么热乎的推荐一下', systemMessages: [msgSys1, msgSys2] })
    });
    const httpDiag = await httpResp.json();

    assert.equal(httpResp.status, 200);
    assert.equal(procDiag.ragCollaboration.ragBlockCount, 1);
    assert.equal(directDiag.ragCollaboration.ragBlockCount, 1);
    assert.equal(httpDiag.ragCollaboration.ragBlockCount, 1);
    assert.deepEqual(directDiag.ragCollaboration.ragTopicGroups, procDiag.ragCollaboration.ragTopicGroups);
    assert.deepEqual(httpDiag.ragCollaboration.ragTopicGroups, procDiag.ragCollaboration.ragTopicGroups);
    assert.equal(directDiag.conflictCount, 2);
    assert.equal(httpDiag.conflictCount, 2);
    assert.equal(procDiag.conflictCount, 2);
    assert.equal(httpDiag.ragCollaboration.degraded, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    router.close?.();
    plugin.shutdown();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
