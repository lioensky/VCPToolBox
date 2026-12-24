'use strict';

function extractKeywords(text) {
  const s = String(text || '').trim().toLowerCase();
  if (s.length < 2) return [];
  const tokens = new Set();
  // Chinese bigrams / trigrams for lightweight overlap detection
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
  // English/number tokens
  const enTokens = s.match(/[a-z0-9_]{3,}/g) || [];
  for (const t of enTokens) tokens.add(t);
  return Array.from(tokens);
}

function overlapRatio(sourceText, candidateValue) {
  const keywords = extractKeywords(candidateValue);
  if (keywords.length < 2) return 0;
  const hay = String(sourceText || '').toLowerCase();
  let hits = 0;
  for (const kw of keywords) {
    if (hay.includes(kw)) hits++;
  }
  return hits / keywords.length;
}

function scoreTextRelevance(queryText, candidateText, cueText = '') {
  const q = String(queryText || '').trim();
  const c = String(candidateText || '').trim();
  if (!q || !c) return 0;
  const cue = String(cueText || '').trim();
  const base = overlapRatio(q, c);
  const cueScore = cue ? overlapRatio(q, cue) : 0;
  const bonus = cue.length >= 2 && q.toLowerCase().includes(cue.toLowerCase()) ? 0.35 : 0;
  return Math.min(1, Math.max(base, cueScore * 1.15) + bonus);
}

const MAX_VEC_CACHE = 500;
const MAX_WARM_BATCH = 24;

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
 * 1) Zero-cost conflict detection (exact match + Chinese bigram overlap) against recalled RiverMemo diary excerpts.
 * 2) Semantic conflict detection compatible with ContextBridge v1.4 (embedText/embedBatch + cosineSimilarity) and test mocks (getEmbedding).
 * 3) Non-blocking per-turn relevance ranking using only cached query/item vectors + local keyword overlap, with async background warming.
 * 4) On-demand RiverMemo recall via ContextBridge.recallMemory / retrieveDiary.
 */
function createMemoryBridge(contextBridge = null) {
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
  const inflightWarm = new Set();

  function warmTextsAsync(texts = []) {
    if (!embedMany || !Array.isArray(texts) || texts.length === 0) return;
    const batch = [];
    const seen = new Set();
    for (const raw of texts) {
      const t = String(raw || '').trim();
      if (t.length < 2 || seen.has(t) || itemVectorCache.has(t) || inflightWarm.has(t)) continue;
      seen.add(t);
      batch.push(t);
      if (batch.length >= MAX_WARM_BATCH) break;
    }
    if (batch.length === 0) return;
    for (const t of batch) inflightWarm.add(t);
    Promise.resolve()
      .then(() => embedMany(batch))
      .then((vecs) => {
        if (!Array.isArray(vecs)) return;
        for (let i = 0; i < batch.length; i++) {
          const v = vecs[i];
          if (v && typeof v.length === 'number' && v.length > 0) {
            setBoundedCache(itemVectorCache, batch[i], v);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        for (const t of batch) inflightWarm.delete(t);
      });
  }

  function getCachedQueryVector(queryText = '') {
    if (!contextBridge) return null;
    const q = String(queryText || '').trim();
    if (!q) return null;
    try {
      const direct = typeof contextBridge.getEmbeddingFromCache === 'function'
        ? contextBridge.getEmbeddingFromCache(q, 'user')
        : null;
      if (direct && direct.length) return direct;
      const fuzzy = typeof contextBridge.getFuzzyEmbeddingFromCache === 'function'
        ? contextBridge.getFuzzyEmbeddingFromCache(q, { contextRole: 'user', threshold: 0.86 })?.vector
        : null;
      if (fuzzy && fuzzy.length) return fuzzy;
      const agg = typeof contextBridge.getAggregatedVector === 'function'
        ? contextBridge.getAggregatedVector('user')
        : null;
      if (agg && agg.length) return agg;
      const local = itemVectorCache.get(q);
      if (local && local.length) return local;
    } catch {
      return null;
    }
    return null;
  }

  function scoreItemsForTurn(items, getFields, queryText = '') {
    const scores = new Map();
    if (!Array.isArray(items) || items.length === 0) return scores;
    const q = String(queryText || '').trim();
    if (!q) {
      for (const item of items) scores.set(item, 0);
      return scores;
    }
    const qVec = getCachedQueryVector(q);
    const uncached = [];
    for (const item of items) {
      const { text = '', cue = '' } = getFields(item) || {};
      const cleanText = String(text || '').trim();
      const lex = scoreTextRelevance(q, cleanText, cue);
      let score = lex;
      if (hasSemanticBridge && cleanText) {
        const cachedVec = itemVectorCache.get(cleanText);
        if (cachedVec && qVec) {
          const sem = Math.max(0, Number(cosine(qVec, cachedVec)) || 0);
          score = Math.min(1, Math.max(lex, sem * 0.85 + lex * 0.35));
        } else if (!cachedVec) {
          uncached.push(cleanText);
        }
      }
      scores.set(item, score);
    }
    if (uncached.length > 0) {
      warmTextsAsync(uncached);
    }
    return scores;
  }

  function detectStaleDiaryConflicts(systemText, inactiveFacts = [], closedThreads = []) {
    if (!systemText || typeof systemText !== 'string') return [];
    const conflicts = [];
    const seen = new Set();

    const cleaned = systemText.replace(/【相处底线】[\s\S]*?(?=【|$)/g, '');

    for (const fact of inactiveFacts) {
      const value = String(fact?.value || '').trim();
      if (value.length < 2) continue;
      const exact = cleaned.includes(value);
      const fuzzy = !exact && value.length >= 6 && overlapRatio(cleaned, value) >= 0.72 && cleaned.includes(String(fact.key || ''));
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
      const exact = cleaned.includes(title);
      const fuzzy = !exact && title.length >= 5 && overlapRatio(cleaned, title) >= 0.75;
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

  async function detectSemanticDiaryConflicts(systemText, inactiveFacts = [], closedThreads = [], { threshold = 0.78, timeoutMs = 350 } = {}) {
    const lexical = detectStaleDiaryConflicts(systemText, inactiveFacts, closedThreads);
    if (lexical.length >= 3 || !hasSemanticBridge) {
      return lexical;
    }

    let timer = null;
    try {
      const diaryChunks = String(systemText || '')
        .split(/\n{2,}/)
        .map((c) => c.trim())
        .filter((c) => c.length >= 12 && c.length <= 600 && !c.startsWith('【相处底线】'))
        .slice(0, 6);
      if (!diaryChunks.length) return lexical;

      const candidateFacts = inactiveFacts
        .slice(0, 12)
        .map((fact) => ({ fact, val: String(fact?.value || '').trim() }))
        .filter(({ val }) => val.length >= 4)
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
    scoreItemsForTurn,
    warmTextsAsync
  };
}

module.exports = { createMemoryBridge, extractKeywords, overlapRatio, scoreTextRelevance };
