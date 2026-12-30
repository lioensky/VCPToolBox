'use strict';

const { extractRecalledDiaryContext } = require('../core/cognition-view');

const LOW_INFO_BIGRAMS = new Set([
  '我喜', '喜欢', '我爱', '什么', '有什', '怎么', '怎样', '哪些',
  '觉得', '平时', '日常', '一般', '通常', '今天', '今晚', '明天', '昨天', '昨晚',
  '现在', '最近', '中午', '晚上', '早上', '下午', '周末',
  '是不', '不是', '可以', '没有', '一个', '自己', '我们', '你们',
  '偏好', '习惯', '爱好', '请问', '告诉', '一下', '还有', '还是',
  '按照', '我的', '喜好', '几个', '几部', '一些', '有点', '没事',
  '时候', '一直', '特别', '非常', '比较', '其实', '真的', '好像',
  '说过', '记得', '提到', '之前', '以前', '那时', '这里', '那里',
  '好看', '好听', '好玩', '好吃', '好读', '好喝', '看一', '读一', '吃一', '玩一', '听一'
]);

// Cross-word verbal glue & host wrapper bigrams: low discrimination alone, never warrant a 0.55 floor.
const MEDIUM_GLUE_BIGRAMS = new Set([
  '欢看', '爱看', '想看', '看的', '看点', '找部', '看几',
  '欢吃', '爱吃', '想吃', '吃的', '吃点',
  '欢玩', '爱玩', '想玩', '玩的', '玩点',
  '欢读', '爱读', '想读', '读的', '读点',
  '欢听', '爱听', '想听', '听的', '听点',
  '类型', '推荐', '发送', '通知', '起点', '对话', '聊聊', '随便'
]);

const SCAFFOLDING_CHARS_RE = /我|你|他|她|它|咱们|大家|请问|觉得|平时|日常|一般|通常|最近|今天|今晚|明天|昨天|昨晚|周末|中午|晚上|早上|下午|现在|有什么|哪些|怎么|怎样|是不是|喜欢|爱|爱好|一下|一点|一些|好看|好听|好玩|好吃|好|最|很|都|也|还|的|了|吗|呢|吧|啊|呀|哦|唔|嗯|在|是|和|跟|与|或|个|这|那|偏好|习惯|说|过|记|得|些|什|么|有|没|想|要|给|点|部|找|按|照|推|荐/g;

function isPureNumericToken(token) {
  return /^\d+$/.test(String(token || ''));
}

function extractKeywords(text) {
  const s = String(text || '').trim().slice(0, 2400).toLowerCase();
  if (s.length < 2) return [];
  const tokens = new Set();
  const zhRuns = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of zhRuns) {
    if (run.length === 2) {
      tokens.add(run);
    } else {
      for (let i = 0; i <= run.length - 2; i++) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }
  const enTokens = s.match(/[a-z0-9_]{3,}/g) || [];
  for (const t of enTokens) tokens.add(t);
  return Array.from(tokens);
}

function tokenWeight(token) {
  if (!token) return 0;
  if (isPureNumericToken(token)) return 0.1;
  if (LOW_INFO_BIGRAMS.has(token)) return 0.06;
  if (MEDIUM_GLUE_BIGRAMS.has(token)) return 0.28;
  return 1.0;
}

function extractStrongTokens(text) {
  return extractKeywords(text).filter((t) => tokenWeight(t) >= 0.9);
}

function extractCoreContentChars(text) {
  const stripped = String(text || '')
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
    .replace(SCAFFOLDING_CHARS_RE, '');
  const out = new Set();
  for (const ch of Array.from(stripped)) {
    if (/[\u4e00-\u9fa5]/.test(ch)) out.add(ch);
  }
  return Array.from(out);
}

function overlapRatio(sourceText, candidateValue) {
  const keywords = extractKeywords(candidateValue);
  if (keywords.length < 1) return 0;
  const hay = String(sourceText || '').toLowerCase();
  let totalWeight = 0;
  let hitWeight = 0;
  for (const kw of keywords) {
    const w = tokenWeight(kw);
    totalWeight += w;
    if (hay.includes(kw)) hitWeight += w;
  }
  return totalWeight > 0 ? hitWeight / totalWeight : 0;
}

/**
 * Discriminating lexical relevance scorer (P17.2 / R30 / A54).
 * Removes the flat 0.55 single-bigram floor so direct entities strictly outrank
 * generic verbal-glue fragments ("欢看") and timestamp noise.
 */
function scoreTextRelevance(queryText, candidateText, cueText = '') {
  const q = String(queryText || '').trim().toLowerCase();
  const c = String(candidateText || '').trim().toLowerCase();
  if (!q || !c) return 0;
  const cue = String(cueText || '').trim().toLowerCase();
  const hay = cue ? `${cue} ${c}` : c;

  // 1. Weighted candidate-side overlap
  const candBase = overlapRatio(q, c);
  const cueScore = cue ? overlapRatio(q, cue) : 0;

  // 2. Query-side strong content tokens vs verbal glue tokens
  const qTokens = extractKeywords(q);
  let strongTotal = 0;
  let strongHits = 0;
  let strongCueHits = 0;
  let glueHits = 0;

  for (const qt of qTokens) {
    const w = tokenWeight(qt);
    if (w >= 0.9) {
      strongTotal += 1;
      if (hay.includes(qt)) {
        strongHits += 1;
        if (cue && cue.includes(qt)) strongCueHits += 1;
      }
    } else if (w >= 0.25 && hay.includes(qt)) {
      glueHits += 1;
    }
  }

  const strongRatio = strongTotal > 0 ? strongHits / strongTotal : 0;

  // 3. Direct cue containment (exact short cue inside query, excluding low-info/glue)
  const cueParts = cue ? cue.split(/\s+/).filter((p) => p.length >= 2) : [];
  const hasDirectCueContainment = cueParts.some(
    (part) => tokenWeight(part) >= 0.9 && q.includes(part)
  );

  // 4. Compute monotonic discriminating score
  let score = 0;
  if (strongHits >= 1) {
    // Monotonic curve: 1 strong hit (~0.36-0.58), 2+ strong hits (~0.56-0.88), cue hit bonus
    const multiHitBonus = Math.min(0.32, (strongHits - 1) * 0.14);
    const cueBonus = strongCueHits >= 1 ? 0.06 : 0;
    const exactEntityBonus = strongHits >= 1 && (hasDirectCueContainment || strongRatio >= 0.5) ? 0.08 : 0;
    const base = 0.30 + multiHitBonus + 0.22 * strongRatio + cueBonus + exactEntityBonus;
    score = Math.max(base, candBase * 0.9, cueScore * 0.95);
  } else {
    // Glue-only hits stay below RELEVANT_THRESHOLD (0.18) unless corroborated by a core cue char!
    const glueScore = glueHits >= 1 ? Math.min(0.16, 0.10 + 0.06 * Math.min(1, glueHits / 2)) : 0;
    score = Math.max(glueScore, Math.min(0.16, candBase * 0.6));
  }

  if (hasDirectCueContainment) {
    score = Math.max(score, 0.62);
  }

  // 5. Core single-character fallback for short natural Chinese questions (e.g. 我爱吃什么 / 珩儿，我喜欢吃什么？)
  // Evaluate both whole query and individual punctuation-delimited clauses so a leading vocative/name never dilutes a short question.
  if (score < 0.24) {
    const rawClauses = q.slice(0, 2400).split(/[，,。！？!?；;：:\s]+/).map((s) => s.trim()).filter(Boolean);
    const clauses = rawClauses.length > 8
      ? [...rawClauses.slice(0, 4), ...rawClauses.slice(-4)]
      : rawClauses;
    const scopes = clauses.length > 1 ? [q.slice(0, 2400), ...clauses] : [q.slice(0, 2400)];
    for (const scopeText of scopes) {
      const qCoreChars = extractCoreContentChars(scopeText);
      if (qCoreChars.length < 1 || qCoreChars.length > 6) continue;
      let matchedChars = 0;
      let matchedCueChars = 0;
      for (const ch of qCoreChars) {
        if (hay.includes(ch)) matchedChars += 1;
        if (cue && cue.includes(ch)) matchedCueChars += 1;
      }
      if (matchedChars > 0) {
        // Require either a full/high ratio in the clause OR cue-verified hit (never dilute on stray vocative names)
        const charRatio = matchedChars / qCoreChars.length;
        const charScore = (matchedCueChars >= 1 && charRatio >= 0.34)
          ? Math.max(0.24 * charRatio, 0.20)
          : 0.24 * charRatio;
        const glueCueAssist = (glueHits >= 1 && matchedCueChars >= 1) ? 0.22 : 0;
        score = Math.max(score, charScore, glueCueAssist);
      }
    }
  }

  return Math.min(1, score);
}

const MAX_VEC_CACHE = 3000;
const MAX_WARM_BATCH = 48;

function setBoundedCache(cache, key, value) {
  if (!key || !value) return;
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_VEC_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/**
 * Native VCP memory integration without building a second vector DB.
 * P17 enhancements:
 * - In-flight embedding promise deduplication (no duplicate upstream calls under concurrency)
 * - Prioritized batch preparation + accurate timing/channel diagnostics
 * - Per-stage isolated stats collector (never clobbered by experiences/interests)
 * - Diary-scoped conflict detection excluding OneRingMemo 24h summaries
 */
function createMemoryBridge(contextBridge = null, bridgeOptions = {}) {
  const hardEmbedTimeoutMs = Math.max(50, Number(bridgeOptions?.hardEmbedTimeoutMs) || 5000);
  const failureBackoffMs = Math.max(0, Number(bridgeOptions?.failureBackoffMs ?? 15000));
  const failureThreshold = Math.max(1, Number(bridgeOptions?.failureThreshold) || 3);
  const nowFn = typeof bridgeOptions?.clock === 'function' ? bridgeOptions.clock : Date.now;

  const embedOne = typeof contextBridge?.embedText === 'function'
    ? (text, opts) => contextBridge.embedText(text, opts)
    : typeof contextBridge?.getEmbedding === 'function'
      ? (text) => contextBridge.getEmbedding(text)
      : null;
  const embedMany = typeof contextBridge?.embedBatch === 'function'
    ? (texts) => contextBridge.embedBatch(texts)
    : embedOne
      ? (texts) => Promise.all(texts.map((t) => embedOne(t)))
      : null;
  const cosine = typeof contextBridge?.cosineSimilarity === 'function'
    ? (a, b) => contextBridge.cosineSimilarity(a, b)
    : null;
  const hasContextBridge = Boolean(
    contextBridge && (
      typeof contextBridge.retrieveDiary === 'function' ||
      typeof contextBridge.recallMemory === 'function'
    )
  );
  const hasSemanticBridge = Boolean(embedMany && cosine);

  const itemVectorCache = new Map();
  const inFlightPromises = new Map(); // text -> Promise<number[] | null>
  let consecutiveFailures = 0;
  let backoffUntil = 0;
  let lastScoreStats = {
    stage: 'generic',
    semanticHits: 0,
    lexicalFallbacks: 0,
    partialUnwarmed: 0,
    queryVectorAvailable: false,
    queryVectorSource: 'none',
    hasSemanticBridge
  };

  function collectMissingTexts(texts = []) {
    const out = [];
    const seen = new Set();
    for (const raw of texts) {
      const t = String(raw || '').trim();
      if (t.length < 2 || seen.has(t) || itemVectorCache.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  function countCachedTexts(texts = []) {
    const seen = new Set();
    let total = 0;
    let cached = 0;
    for (const raw of texts) {
      const t = String(raw || '').trim();
      if (t.length < 2 || seen.has(t)) continue;
      seen.add(t);
      total += 1;
      if (itemVectorCache.has(t)) cached += 1;
    }
    return { total, cached };
  }

  async function embedChunkAndCache(batch) {
    if (!batch.length || !embedMany) return { stored: 0, failed: false, issued: false };

    const freshTexts = [];
    const awaitExisting = [];
    for (const t of batch) {
      if (itemVectorCache.has(t)) continue;
      const existingPromise = inFlightPromises.get(t);
      if (existingPromise) {
        awaitExisting.push(existingPromise);
      } else {
        freshTexts.push(t);
      }
    }

    let stored = 0;
    let failed = false;
    let issued = false;

    if (freshTexts.length > 0) {
      issued = true;
      const resolvers = new Map();
      for (const t of freshTexts) {
        let resFn;
        const p = new Promise((resolve) => {
          resFn = resolve;
        });
        inFlightPromises.set(t, p);
        resolvers.set(t, resFn);
      }

      let hardTimer = null;
      try {
        const batchPromise = Promise.resolve().then(() => embedMany(freshTexts));
        batchPromise.catch(() => {});
        const timeoutPromise = new Promise((_, reject) => {
          hardTimer = setTimeout(() => reject(new Error('embed_hard_timeout')), hardEmbedTimeoutMs);
        });
        const vecs = await Promise.race([batchPromise, timeoutPromise]);
        if (Array.isArray(vecs)) {
          let batchValid = 0;
          for (let i = 0; i < freshTexts.length; i++) {
            const t = freshTexts[i];
            const v = vecs[i];
            if (v && typeof v.length === 'number' && v.length > 0) {
              setBoundedCache(itemVectorCache, t, v);
              stored += 1;
              batchValid += 1;
              resolvers.get(t)(v);
            } else {
              resolvers.get(t)(null);
            }
          }
          if (batchValid > 0) {
            consecutiveFailures = 0;
            backoffUntil = 0;
          }
        } else {
          for (const t of freshTexts) resolvers.get(t)(null);
        }
      } catch {
        failed = true;
        consecutiveFailures += 1;
        if (failureBackoffMs > 0 && consecutiveFailures >= failureThreshold) {
          backoffUntil = nowFn() + failureBackoffMs;
        }
        for (const t of freshTexts) resolvers.get(t)(null);
      } finally {
        if (hardTimer) clearTimeout(hardTimer);
        for (const t of freshTexts) inFlightPromises.delete(t);
      }
    }

    if (awaitExisting.length > 0) {
      try {
        const awaited = await Promise.all(awaitExisting);
        for (const v of awaited) {
          if (v && typeof v.length === 'number' && v.length > 0) stored += 1;
        }
      } catch {
        // Non-blocking fallback
      }
    }

    return { stored, failed, issued };
  }

  function warmTextsAsync(texts = []) {
    if (!embedMany || !Array.isArray(texts) || texts.length === 0) return;
    if (nowFn() < backoffUntil) return;
    const missing = collectMissingTexts(texts).filter((t) => !inFlightPromises.has(t)).slice(0, MAX_VEC_CACHE);
    if (missing.length === 0) return;
    const chunks = [];
    for (let i = 0; i < missing.length; i += MAX_WARM_BATCH) {
      chunks.push(missing.slice(i, i + MAX_WARM_BATCH));
    }
    Promise.resolve()
      .then(async () => {
        for (const chunk of chunks) {
          await embedChunkAndCache(chunk);
        }
      })
      .catch(() => {});
  }

  function lookupSpecificQueryVector(queryText = '') {
    const q = String(queryText || '').trim();
    if (!q) return { vector: null, source: 'none' };
    try {
      if (contextBridge && typeof contextBridge.getEmbeddingFromCache === 'function') {
        const directUser = contextBridge.getEmbeddingFromCache(q, 'user');
        if (directUser && directUser.length) return { vector: directUser, source: 'host_user_cache' };
        const directAny = contextBridge.getEmbeddingFromCache(q);
        if (directAny && directAny.length) return { vector: directAny, source: 'host_cache' };
      }
      const local = itemVectorCache.get(q);
      if (local && local.length) return { vector: local, source: 'local_cache' };
      if (contextBridge && typeof contextBridge.getFuzzyEmbeddingFromCache === 'function') {
        const fuzzy = contextBridge.getFuzzyEmbeddingFromCache(q, { contextRole: 'user', threshold: 0.86 })?.vector;
        if (fuzzy && fuzzy.length) return { vector: fuzzy, source: 'host_fuzzy_cache' };
      }
    } catch {
      return { vector: null, source: 'error' };
    }
    return { vector: null, source: 'missing' };
  }

  function getCachedQueryVector(queryText = '') {
    return lookupSpecificQueryVector(queryText).vector;
  }

  async function prepareTurnVectors(queryText = '', candidateTexts = [], { timeoutMs = 250, priorityTexts = [] } = {}) {
    const startedAt = Date.now();
    const { total: totalCandidates, cached: cachedBefore } = countCachedTexts(candidateTexts);

    if (!hasSemanticBridge) {
      return {
        mode: 'no_bridge',
        elapsedMs: Date.now() - startedAt,
        queryVectorReady: false,
        queryVectorSource: 'none',
        totalCandidates,
        cachedBefore,
        readyAfter: cachedBefore,
        warmedCount: 0,
        batchesIssued: 0
      };
    }

    if (nowFn() < backoffUntil) {
      return {
        mode: 'bridge_error',
        backoffActive: true,
        elapsedMs: 0,
        queryVectorReady: false,
        queryVectorSource: 'backoff',
        totalCandidates,
        cachedBefore,
        readyAfter: cachedBefore,
        warmedCount: 0,
        batchesIssued: 0
      };
    }

    const cleanQuery = String(queryText || '').trim();
    // Never fall back to a stale rolling aggregated vector across topic switches (R32.3).
    const qLookup = cleanQuery ? lookupSpecificQueryVector(cleanQuery) : { vector: null, source: 'none' };
    const needQuery = Boolean(cleanQuery && !qLookup.vector);

    const prioritySet = new Set(priorityTexts.map((t) => String(t || '').trim()).filter(Boolean));
    const missingCandidates = collectMissingTexts(candidateTexts).slice(0, MAX_VEC_CACHE);
    if (missingCandidates.length > 1) {
      missingCandidates.sort((a, b) => {
        const aPrio = prioritySet.has(a) ? 1 : 0;
        const bPrio = prioritySet.has(b) ? 1 : 0;
        if (aPrio !== bPrio) return bPrio - aPrio;
        if (cleanQuery) {
          return scoreTextRelevance(cleanQuery, b) - scoreTextRelevance(cleanQuery, a);
        }
        return 0;
      });
    }

    const missing = needQuery
      ? [cleanQuery, ...missingCandidates.filter((t) => t !== cleanQuery)]
      : missingCandidates;

    if (missing.length === 0) {
      return {
        mode: 'warm_hit',
        elapsedMs: Date.now() - startedAt,
        queryVectorReady: Boolean(qLookup.vector),
        queryVectorSource: qLookup.source,
        totalCandidates,
        cachedBefore,
        readyAfter: cachedBefore,
        warmedCount: 0,
        batchesIssued: 0
      };
    }

    const chunks = [];
    for (let i = 0; i < missing.length; i += MAX_WARM_BATCH) {
      chunks.push(missing.slice(i, i + MAX_WARM_BATCH));
    }

    let warmedCount = 0;
    let batchesIssued = 0;
    let hadError = false;
    let timedOut = false;

    const workPromise = (async () => {
      for (const chunk of chunks) {
        const res = await embedChunkAndCache(chunk);
        warmedCount += res.stored;
        if (res.issued) batchesIssued += 1;
        if (res.failed) hadError = true;
      }
      return warmedCount;
    })();
    workPromise.catch(() => {});

    let timer = null;
    try {
      await Promise.race([
        workPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, Math.max(20, Number(timeoutMs) || 250));
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const afterLookup = cleanQuery ? lookupSpecificQueryVector(cleanQuery) : { vector: null, source: 'none' };
    const { cached: readyAfter } = countCachedTexts(candidateTexts);
    let mode = 'cold_ready';
    if (timedOut) {
      mode = readyAfter > cachedBefore || afterLookup.vector ? 'partial_timeout' : 'lexical_fallback_timeout';
    } else if (hadError && warmedCount === 0 && !afterLookup.vector) {
      mode = 'bridge_error';
    } else if (!afterLookup.vector && readyAfter < totalCandidates) {
      mode = 'lexical_fallback';
    }

    return {
      mode,
      elapsedMs: Date.now() - startedAt,
      queryVectorReady: Boolean(afterLookup.vector),
      queryVectorSource: qLookup.vector ? qLookup.source : (afterLookup.vector ? 'embedded' : afterLookup.source),
      totalCandidates,
      cachedBefore,
      readyAfter,
      warmedCount,
      batchesIssued
    };
  }

  function scoreItemsDetailedForTurn(items, getFields, queryText = '', { stage = 'generic', collector = null } = {}) {
    const scores = new Map();
    const details = new Map();
    if (!Array.isArray(items) || items.length === 0) {
      const emptyStats = {
        stage,
        total: 0,
        semanticHits: 0,
        lexicalFallbacks: 0,
        partialUnwarmed: 0,
        queryVectorAvailable: false,
        queryVectorSource: 'none',
        hasSemanticBridge
      };
      if (collector && typeof collector === 'object') {
        if (!collector.stages) collector.stages = Object.create(null);
        collector.stages[stage] = emptyStats;
      }
      return { scores, details, stats: emptyStats };
    }

    const q = String(queryText || '').trim();
    if (!q) {
      for (const item of items) {
        scores.set(item, 0);
        details.set(item, { lex: 0, sem: null, fused: 0, channel: 'no_query', vectorCached: false });
      }
      const stats = {
        stage,
        total: items.length,
        semanticHits: 0,
        lexicalFallbacks: items.length,
        partialUnwarmed: 0,
        queryVectorAvailable: false,
        queryVectorSource: 'none',
        hasSemanticBridge
      };
      if (collector && typeof collector === 'object') {
        if (!collector.stages) collector.stages = Object.create(null);
        collector.stages[stage] = stats;
      }
      return { scores, details, stats };
    }

    const qLookup = lookupSpecificQueryVector(q);
    const qVec = qLookup.vector;
    const uncached = [];
    let semanticHits = 0;
    let lexicalFallbacks = 0;
    let partialUnwarmed = 0;

    for (const item of items) {
      const { text = '', cue = '' } = getFields(item) || {};
      const cleanText = String(text || '').trim();
      const lex = scoreTextRelevance(q, cleanText, cue);
      let fused = lex;
      let sem = null;
      let channel = 'lexical_only';
      let vectorCached = false;

      if (hasSemanticBridge && cleanText) {
        const cachedVec = itemVectorCache.get(cleanText);
        if (cachedVec && qVec) {
          vectorCached = true;
          sem = Math.max(0, Number(cosine(qVec, cachedVec)) || 0);
          // Avoid lifting completely unrelated items on low baseline cosine drift (< 0.24)
          const effectiveSem = sem >= 0.24 ? sem : 0;
          fused = effectiveSem > 0 ? Math.min(1, Math.max(lex, effectiveSem * 0.85 + lex * 0.35)) : lex;
          channel = 'hybrid';
          semanticHits += 1;
        } else if (qVec && !cachedVec) {
          partialUnwarmed += 1;
          lexicalFallbacks += 1;
          channel = 'lexical_partial_unwarmed';
          uncached.push(cleanText);
        } else {
          lexicalFallbacks += 1;
          channel = 'lexical_only';
          if (!cachedVec) uncached.push(cleanText);
        }
      } else {
        lexicalFallbacks += 1;
      }

      scores.set(item, fused);
      details.set(item, { lex, sem, fused, channel, vectorCached });
    }

    const stats = {
      stage,
      total: items.length,
      semanticHits,
      lexicalFallbacks,
      partialUnwarmed,
      queryVectorAvailable: Boolean(qVec),
      queryVectorSource: qLookup.source,
      hasSemanticBridge
    };

    lastScoreStats = stats;
    if (collector && typeof collector === 'object') {
      if (!collector.stages) collector.stages = Object.create(null);
      collector.stages[stage] = stats;
    }
    if (uncached.length > 0) {
      warmTextsAsync(uncached);
    }
    return { scores, details, stats };
  }

  function scoreItemsForTurn(items, getFields, queryText = '', opts = {}) {
    return scoreItemsDetailedForTurn(items, getFields, queryText, opts).scores;
  }

  function getLastScoreStats() {
    return { ...lastScoreStats };
  }

  function filterReAdoptedInactiveFacts(inactiveFacts = [], activeFacts = null) {
    if (!Array.isArray(inactiveFacts) || inactiveFacts.length === 0) return [];
    if (!Array.isArray(activeFacts) || activeFacts.length === 0) return inactiveFacts;
    const normKV = (v) => String(v || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    const activeSet = new Set();
    for (const af of activeFacts) {
      const ak = normKV(af?.key);
      const av = normKV(af?.value);
      if (ak && av) activeSet.add(`${ak}::${av}`);
    }
    if (activeSet.size === 0) return inactiveFacts;
    return inactiveFacts.filter((f) => {
      const fk = normKV(f?.key);
      const fv = normKV(f?.value);
      if (!fk || !fv) return true;
      return !activeSet.has(`${fk}::${fv}`);
    });
  }

  const MAX_SEMANTIC_DIARY_CHUNKS = 6;
  const MAX_SEMANTIC_BLOCK_SCAN_CHARS = 16384;

  function overlapRatioPreLowered(lowerHay, candidateValue) {
    const keywords = extractKeywords(candidateValue);
    if (keywords.length < 1) return 0;
    let totalWeight = 0;
    let hitWeight = 0;
    for (const kw of keywords) {
      const w = tokenWeight(kw);
      totalWeight += w;
      if (lowerHay.includes(kw)) hitWeight += w;
    }
    return totalWeight > 0 ? hitWeight / totalWeight : 0;
  }

  function sampleSemanticDiaryChunks(ragCtx) {
    const blocks = Array.isArray(ragCtx?.blocks)
      ? ragCtx.blocks.filter((b) => b && typeof b.body === 'string' && b.body.length > 0)
      : [];
    if (blocks.length === 0) {
      return String(ragCtx?.diaryText || '')
        .slice(0, 32768)
        .split(/\n{2,}/)
        .map((c) => c.trim())
        .filter((c) => c.length >= 12 && c.length <= 600 && !c.startsWith('【相处底线】'))
        .slice(0, MAX_SEMANTIC_DIARY_CHUNKS);
    }
    const perBlock = blocks.map((b) =>
      b.body
        .slice(0, MAX_SEMANTIC_BLOCK_SCAN_CHARS)
        .split(/\n{2,}/)
        .map((c) => c.trim())
        .filter((c) => c.length >= 12 && c.length <= 600 && !c.startsWith('【相处底线】'))
    );
    const picked = [];
    let round = 0;
    while (picked.length < MAX_SEMANTIC_DIARY_CHUNKS) {
      let addedAny = false;
      for (let i = 0; i < perBlock.length && picked.length < MAX_SEMANTIC_DIARY_CHUNKS; i++) {
        if (round < perBlock[i].length) {
          picked.push(perBlock[i][round]);
          addedAny = true;
        }
      }
      if (!addedAny) break;
      round += 1;
    }
    return picked;
  }

  function detectStaleDiaryConflicts(diaryInput, inactiveFacts = [], closedThreads = [], options = {}) {
    if (!diaryInput) return [];
    const ragCtx = extractRecalledDiaryContext(diaryInput);
    const { diaryText } = ragCtx;
    if (!diaryText) return [];

    const effectiveInactiveFacts = filterReAdoptedInactiveFacts(inactiveFacts, options?.activeFacts);
    const conflicts = [];
    const seen = new Set();
    let diaryLower = null;
    const getLower = () => {
      if (diaryLower === null) diaryLower = diaryText.toLowerCase();
      return diaryLower;
    };

    for (const fact of effectiveInactiveFacts) {
      const value = String(fact?.value || '').trim();
      if (value.length < 2) continue;
      const exact = diaryText.includes(value);
      const fuzzy = !exact && value.length >= 6 && overlapRatioPreLowered(getLower(), value) >= 0.72 && diaryText.includes(String(fact.key || ''));
      if (exact || fuzzy) {
        const msg = fact.status === 'superseded'
          ? `旧记忆中的「${fact.key}：${value}」已更新，请以当前为准，勿沿用旧值。`
          : `旧记忆中的「${fact.key}：${value}」已被撤回，请勿再提起或沿用。`;
        if (!seen.has(msg)) {
          seen.add(msg);
          conflicts.push(msg);
        }
      }
    }

    for (const thread of closedThreads) {
      const title = String(thread?.title || '').trim();
      if (title.length < 2) continue;
      const exact = diaryText.includes(title);
      const fuzzy = !exact && title.length >= 5 && overlapRatioPreLowered(getLower(), title) >= 0.75;
      if (exact || fuzzy) {
        const msg = thread.status === 'resolved'
          ? `旧记录提及的「${title}」已经解决，不必再当作未完事项追问。`
          : `对方已明确表示「${title}」不用再追问，请保持克制。`;
        if (!seen.has(msg)) {
          seen.add(msg);
          conflicts.push(msg);
        }
      }
    }

    return conflicts.slice(0, 3);
  }

  async function detectSemanticDiaryConflicts(diaryInput, inactiveFacts = [], closedThreads = [], { threshold = 0.78, timeoutMs = 350, queryText = '', activeFacts = null } = {}) {
    if (!diaryInput) return [];
    const ragCtx = extractRecalledDiaryContext(diaryInput);
    const effectiveInactiveFacts = filterReAdoptedInactiveFacts(inactiveFacts, activeFacts);
    const lexical = detectStaleDiaryConflicts(ragCtx, effectiveInactiveFacts, closedThreads);
    if (lexical.length >= 3 || !hasSemanticBridge) {
      return lexical;
    }

    const { diaryText } = ragCtx;
    if (!diaryText) return lexical;

    let timer = null;
    try {
      const diaryChunks = sampleSemanticDiaryChunks(ragCtx);
      if (!diaryChunks.length) return lexical;

      const relevanceHay = `${diaryText}\n${String(queryText || '')}`.trim();
      const candidateFacts = effectiveInactiveFacts
        .map((fact) => ({
          fact,
          val: String(fact?.value || '').trim(),
          rel: scoreTextRelevance(relevanceHay, `${fact?.key || ''} ${fact?.value || ''}`, fact?.key || '')
        }))
        .filter(({ val }) => val.length >= 4)
        .sort((a, b) => {
          if (Math.abs(b.rel - a.rel) > 0.01) return b.rel - a.rel;
          return (b.fact?.updated_at || 0) - (a.fact?.updated_at || 0);
        })
        .slice(0, 16)
        .map(({ fact, val }) => ({ fact, val, text: `${fact.key}：${val}` }));
      if (!candidateFacts.length) return lexical;

      const missing = [];
      const seenMissing = new Set();
      for (const t of [...diaryChunks, ...candidateFacts.map((f) => f.text)]) {
        if (!itemVectorCache.has(t) && !seenMissing.has(t)) {
          seenMissing.add(t);
          missing.push(t);
        }
      }
      if (missing.length > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('semantic_conflict_timeout')), timeoutMs);
        });
        const vecs = await Promise.race([embedMany(missing), timeoutPromise]);
        if (Array.isArray(vecs)) {
          for (let i = 0; i < missing.length; i++) {
            const v = vecs[i];
            if (v && typeof v.length === 'number' && v.length > 0) {
              setBoundedCache(itemVectorCache, missing[i], v);
            }
          }
        }
      }

      const chunkVecs = diaryChunks.map((c) => itemVectorCache.get(c)).filter(Boolean);
      if (!chunkVecs.length) return lexical;

      const out = [...lexical];
      const seen = new Set(lexical);
      for (const { fact, val, text } of candidateFacts) {
        if (out.length >= 3) break;
        const msg = fact.status === 'superseded'
          ? `旧记忆中的「${fact.key}：${val}」已更新，请以当前为准，勿沿用旧值。`
          : `旧记忆中的「${fact.key}：${val}」已被撤回，请勿再提起或沿用。`;
        if (seen.has(msg)) continue;
        const fVec = itemVectorCache.get(text);
        if (!fVec) continue;
        const hit = chunkVecs.some((cv) => cv && cosine(cv, fVec) >= threshold);
        if (hit) {
          seen.add(msg);
          out.push(msg);
        }
      }
      return out.slice(0, 3);
    } catch {
      return lexical;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function recallDiaryContext(agentName, queryText, { queryVector = null, k = 4, diaryNames = null, associate = false, coreTags = [] } = {}) {
    if (!hasContextBridge) {
      return { available: false, results: [] };
    }
    const names = Array.isArray(diaryNames) && diaryNames.length > 0
      ? diaryNames
      : [agentName, `${agentName}的知识`, '公共的知识'];
    try {
      if (typeof contextBridge.recallMemory === 'function' && !queryVector) {
        const res = await contextBridge.recallMemory({
          query: queryText,
          diaries: names,
          k,
          associate,
          coreTags
        });
        return {
          available: true,
          results: Array.isArray(res?.direct) ? res.direct : [],
          associated: Array.isArray(res?.associated) ? res.associated : [],
          metaFormula: res?.metaFormula || null
        };
      }
      if (typeof contextBridge.retrieveDiary !== 'function') {
        return { available: false, results: [] };
      }
      const vector = queryVector || (embedOne ? await embedOne(queryText, { contextRole: 'user' }) : null);
      if (!vector) return { available: true, results: [] };
      const res = await contextBridge.retrieveDiary({
        diaryNames: names,
        queryVector: vector,
        queryText,
        k,
        coreTags,
        engine: 'rivermemo',
        fallback: 'knn'
      });
      return { available: true, results: Array.isArray(res?.results) ? res.results : [], meta: res?.meta || null };
    } catch {
      return { available: false, results: [] };
    }
  }

  return {
    hasContextBridge,
    hasSemanticBridge,
    detectStaleDiaryConflicts,
    detectSemanticDiaryConflicts,
    recallDiaryContext,
    getCachedQueryVector,
    prepareTurnVectors,
    scoreItemsForTurn,
    scoreItemsDetailedForTurn,
    getLastScoreStats,
    warmTextsAsync
  };
}

module.exports = { createMemoryBridge, extractKeywords, overlapRatio, scoreTextRelevance };
