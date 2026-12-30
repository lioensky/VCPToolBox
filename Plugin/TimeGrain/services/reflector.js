'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { HOUR_MS, intensityAt } = require('../core/affect');
const { runMetabolism } = require('./metabolism');
const { assessExperienceAdmission, policyBigramSimilarity } = require('../core/experience-policy');
const { createMemoryBridge } = require('./memory-bridge');
const { isSafeAgentName } = require('../store/work-drawer');
const { parseEnabledAgentsSpec, isAgentAllowedBySpec } = require('../core/agent-scope');

const VCP_TOOL_USE_FORBIDDEN = '[[VCPToolUse=Forbidden]]';
const TOOL_BLOCK_RE = /<<<\[TOOL_REQUEST\]>>>[\s\S]*?<<<\[END_TOOL_REQUEST\]>>>/g;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MINUTE_MS = 60 * 1000;
const DIARY_SETTLE_MS = 2 * MINUTE_MS;
const LEISURE_SETTLE_MS = 3 * MINUTE_MS;

function norm(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function clamp(text, maxChars) {
  const s = String(text || '').trim();
  if (!s) return '';
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  if (maxChars < 120) return `${chars.slice(0, maxChars).join('')}…`;
  const headLen = Math.floor(maxChars * 0.62);
  const tailLen = maxChars - headLen;
  return `${chars.slice(0, headLen).join('')}\n…\n${chars.slice(chars.length - tailLen).join('')}`;
}

function stripToolBlocks(text) {
  return String(text || '').replace(TOOL_BLOCK_RE, ' ').replace(/\s+\n/g, '\n').trim();
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '').trim();
  if (!s) return 0;
  const iso = s.includes('T') ? s : s.replace(' ', 'T');
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readOneRingMemoModel(projectRoot) {
  try {
    const cfgPath = path.join(projectRoot, 'Plugin', 'OneRing', 'OneRingConfig.json');
    if (!fs.existsSync(cfgPath)) return '';
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return String(raw?.memo?.model || '').trim();
  } catch {
    return '';
  }
}

function readRootDefaultModel(projectRoot) {
  if (!projectRoot) return '';
  try {
    const envPath = path.join(projectRoot, 'config.env');
    if (!fs.existsSync(envPath)) return '';
    const envMap = {};
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      envMap[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    const keys = ['Default_Model', 'Model', 'Tool_Model', 'Super_Model'];
    for (const key of keys) {
      if (envMap[key]) return envMap[key];
    }
    return '';
  } catch {
    return '';
  }
}

function readRootPort(projectRoot) {
  if (!projectRoot) return '';
  try {
    const envPath = path.join(projectRoot, 'config.env');
    if (!fs.existsSync(envPath)) return '';
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      if (line.slice(0, idx).trim() === 'PORT') {
        return line.slice(idx + 1).trim();
      }
    }
    return '';
  } catch {
    return '';
  }
}

function resolveReflectUpstream(config = {}, projectRoot = '') {
  let vaultUpstream = null;
  if (projectRoot) {
    try {
      const trustPath = path.join(projectRoot, 'modules', 'trustRuntime');
      vaultUpstream = require(trustPath).upstream();
    } catch {
      vaultUpstream = null;
    }
  }
  const apiUrl = String(config.apiUrl || vaultUpstream?.apiUrl || process.env.API_URL || '').trim();
  const apiKey = String(config.apiKey || vaultUpstream?.apiKey || process.env.API_Key || '').trim();
  const model = String(config.model || readOneRingMemoModel(projectRoot) || readRootDefaultModel(projectRoot) || '').trim();
  const localPort = String(readRootPort(projectRoot) || process.env.PORT || '6005').trim();
  return { apiUrl, apiKey, model, localPort };
}

function isLocalBusUrl(apiUrl, localPort = '') {
  try {
    const u = new URL(apiUrl);
    if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return false;
    const busPort = String(localPort || process.env.PORT || '6005').trim();
    return u.port === busPort || u.port === '6005';
  } catch {
    return false;
  }
}

function buildChatCompletionsEndpoint(apiUrl) {
  const base = String(apiUrl || '').trim().replace(/\/+$/, '');
  let full;
  if (/\/chat\/completions$/i.test(base)) {
    full = base;
  } else if (/\/v1$/i.test(base)) {
    full = `${base}/chat/completions`;
  } else {
    full = `${base}/v1/chat/completions`;
  }
  const endpoint = new URL(full);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error('反刍器 API_URL 无效');
  }
  return endpoint;
}

function getSqliteFileSignature(dbPath) {
  try {
    const dbStat = fs.statSync(dbPath);
    let walSig = '0';
    try {
      const walStat = fs.statSync(`${dbPath}-wal`);
      walSig = `${Math.floor(walStat.mtimeMs)}:${walStat.size}`;
    } catch {
      walSig = '0';
    }
    return `${Math.floor(dbStat.mtimeMs)}:${dbStat.size}:${walSig}`;
  } catch {
    return '';
  }
}

function collectOneRingMessages(oneRingDir, agentId, { sinceId = 0, sinceMs = 0, now = Date.now(), limit = 16, maxCharsPerMsg = 450, probeCache = null } = {}) {
  const result = { messages: [], maxId: sinceId, latestMs: 0, hasMoreMessages: false, dbReadOk: false };
  if (!oneRingDir || !isSafeAgentName(agentId)) return result;
  const dbPath = path.join(oneRingDir, `${agentId}.db`);
  if (!fs.existsSync(dbPath)) return result;

  const sig = probeCache && sinceId > 0 ? getSqliteFileSignature(dbPath) : '';
  if (probeCache && sinceId > 0 && sig) {
    const cached = probeCache.get(agentId);
    if (cached && cached.sinceId === sinceId && cached.sig === sig) {
      return { messages: [], maxId: sinceId, latestMs: 0, hasMoreMessages: false, cached: true };
    }
  }

  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    return result;
  }

  const effectiveLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 16)));
  let db = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 2000 });
    db.pragma('query_only = ON');

    let rows = [];
    if (sinceId > 0) {
      let cursorId = sinceId;
      const MAX_EMPTY_SCAN_PAGES = 6;
      for (let page = 0; page < MAX_EMPTY_SCAN_PAGES; page++) {
        const queried = db.prepare(`
          SELECT id, role, senderName, frontendSource, content, timestamp
          FROM messages
          WHERE id > ? AND role IN ('user', 'assistant')
          ORDER BY id ASC
          LIMIT ?
        `).all(cursorId, effectiveLimit + 1);
        const pageHasMore = queried.length > effectiveLimit;
        const pageRows = pageHasMore ? queried.slice(0, effectiveLimit) : queried;
        result.hasMoreMessages = pageHasMore;
        if (pageRows.length === 0) break;
        for (const row of pageRows) {
          const id = Number(row.id) || 0;
          if (id > result.maxId) result.maxId = id;
          cursorId = Math.max(cursorId, id);
          const tsMs = parseTimestampMs(row.timestamp);
          if (tsMs > result.latestMs) result.latestMs = tsMs;
          const clean = clamp(stripToolBlocks(row.content), maxCharsPerMsg);
          if (!clean) continue;
          result.messages.push({
            id,
            role: row.role,
            sender: row.senderName || (row.role === 'assistant' ? agentId : '用户'),
            source: row.frontendSource || 'unknown',
            timestamp: row.timestamp || '',
            content: clean
          });
        }
        // Stop once we have real content or reached the end of the table.
        if (result.messages.length > 0 || !pageHasMore) break;
      }
      rows = [];
    } else {
      const cutoffMs = sinceMs > 0 ? sinceMs : now - 12 * HOUR_MS;
      const allRecent = db.prepare(`
        SELECT id, role, senderName, frontendSource, content, timestamp
        FROM messages
        WHERE role IN ('user', 'assistant')
        ORDER BY id DESC
        LIMIT ?
      `).all(effectiveLimit);
      rows = allRecent
        .reverse()
        .filter((r) => parseTimestampMs(r.timestamp) >= cutoffMs);
    }

    for (const row of rows) {
      const id = Number(row.id) || 0;
      if (id > result.maxId) result.maxId = id;
      const tsMs = parseTimestampMs(row.timestamp);
      if (tsMs > result.latestMs) result.latestMs = tsMs;
      const clean = clamp(stripToolBlocks(row.content), maxCharsPerMsg);
      if (!clean) continue;
      result.messages.push({
        id,
        role: row.role,
        sender: row.senderName || (row.role === 'assistant' ? agentId : '用户'),
        source: row.frontendSource || 'unknown',
        timestamp: row.timestamp || '',
        content: clean
      });
    }
    result.dbReadOk = true;
  } catch {
    result.dbReadOk = false;
    // Non-blocking: missing/busy OneRing DB simply yields no messages.
  } finally {
    try {
      db?.close?.();
    } catch {
      // Ignore close errors.
    }
  }
  if (probeCache && sinceId > 0 && sig) {
    if (result.dbReadOk && result.messages.length === 0 && !result.hasMoreMessages) {
      probeCache.set(agentId, { sinceId, sig });
    } else {
      probeCache.delete(agentId);
    }
  }
  return result;
}

function collectRecentDiaries(dailyNoteRoot, agentId, { sinceMs = 0, sinceFile = '', maxFiles = 6, maxCharsPerDiary = 1200, recentWindowDays = 0 } = {}) {
  const result = {
    diaries: [],
    latestMtimeMs: 0,
    lastConsumedMtimeMs: sinceMs,
    lastConsumedFile: sinceFile,
    hasMoreDiaries: false,
    sliceFirstFile: '',
    sliceLastFile: ''
  };
  if (!dailyNoteRoot || !isSafeAgentName(agentId)) return result;
  const dir = path.join(dailyNoteRoot, agentId);
  if (!fs.existsSync(dir)) return result;

  const cutoffDateStr = sinceMs > 0 && recentWindowDays > 0
    ? new Date(Math.max(0, sinceMs - (recentWindowDays + 1) * 86400000)).toISOString().slice(0, 10)
    : '';

  try {
    const entries = [];
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!dirent.isFile()) continue;
      const name = dirent.name;
      if (!name.toLowerCase().endsWith('.txt')) continue;
      if (cutoffDateStr && /^\d{4}-\d{2}-\d{2}/.test(name) && name.slice(0, 10) < cutoffDateStr) continue;
      const fullPath = path.join(dir, name);
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      const mtimeMs = Math.floor(stat.mtimeMs);
      if (mtimeMs > result.latestMtimeMs) result.latestMtimeMs = mtimeMs;
      if (mtimeMs < sinceMs || (mtimeMs === sinceMs && (!sinceFile || name <= sinceFile))) continue;
      entries.push({ name, fullPath, mtimeMs });
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const maxReads = Math.max(maxFiles * 4, maxFiles + 12);
    let reads = 0;
    let idx = 0;
    while (idx < entries.length && result.diaries.length < maxFiles && reads < maxReads) {
      const item = entries[idx++];
      reads += 1;
      if (!result.sliceFirstFile) result.sliceFirstFile = item.name;
      result.sliceLastFile = item.name;
      result.lastConsumedMtimeMs = item.mtimeMs;
      result.lastConsumedFile = item.name;
      const content = clamp(fs.readFileSync(item.fullPath, 'utf8'), maxCharsPerDiary);
      if (!content) continue;
      result.diaries.push({
        fileName: item.name,
        mtimeMs: item.mtimeMs,
        content
      });
    }
    result.hasMoreDiaries = idx < entries.length;
  } catch {
    // Non-blocking.
  }
  return result;
}

function getLatestOkApplied(store, agentId) {
  try {
    let latestOk = null;
    if (store?.db && typeof store.db.prepare === 'function') {
      latestOk = store.db.prepare(`
        SELECT applied_json FROM reflection_logs
        WHERE agent_id = ? AND status = 'ok'
        ORDER BY created_at DESC LIMIT 1
      `).get(agentId) || null;
    } else if (typeof store?.listReflectionLogs === 'function') {
      const logs = store.listReflectionLogs(agentId, 100) || [];
      latestOk = logs.find((l) => l.status === 'ok') || null;
    }
    if (latestOk?.applied_json) {
      return JSON.parse(latestOk.applied_json);
    }
  } catch {
    // Ignore malformed JSON or missing table.
  }
  return null;
}

function getDiaryCursor(store, agentId, meta) {
  const applied = getLatestOkApplied(store, agentId);
  if (applied?.hasMoreDiaries === true && Number(applied.lastDiaryMtimeMs) > 0) {
    return {
      sinceMs: Number(applied.lastDiaryMtimeMs),
      sinceFile: String(applied.lastDiaryFile || '')
    };
  }
  return { sinceMs: meta?.last_reflect_at || 0, sinceFile: '' };
}

function hasPendingBacklog(store, agentId) {
  const applied = getLatestOkApplied(store, agentId);
  return Boolean(applied?.hasMoreMessages === true || applied?.hasMoreDiaries === true);
}

function isOverloadOrTruncateError(err) {
  const msg = String(err?.message || err || '');
  return /aborted|timeout|max_tokens|思考过长|空正文|Expected\s+['",}\]]|Unexpected\s+end\s+of\s+JSON|Unterminated\s+string|未找到\s*JSON/i.test(msg);
}

function readPersonaExcerpt(agentDir, agentId) {
  if (!agentDir || !isSafeAgentName(agentId)) return '';
  const filePath = path.join(agentDir, `${agentId}.txt`);
  if (!fs.existsSync(filePath)) return '';
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const kept = raw
      .split(/\r?\n/)
      .filter((line) => {
        const t = line.trim();
        if (!t) return true;
        if (/^\[\[.*\]\]$/.test(t) || /^\{\{.*\}\}$/.test(t) || /^《《.*》》$/.test(t)) return false;
        return true;
      })
      .join('\n');
    return clamp(kept, 600);
  } catch {
    return '';
  }
}

function selectRelevantFactsForReflect(facts = [], queryText = '', scoreItems = null, maxCount = 35) {
  if (!Array.isArray(facts) || facts.length <= maxCount) return facts;
  const q = String(queryText || '').trim();
  if (!q) return facts.slice(0, maxCount);
  const scores = typeof scoreItems === 'function'
    ? scoreItems(facts, (f) => ({
        text: `${f.category === 'preference' ? '偏好 ' : ''}${f.key} ${f.value}`,
        cue: f.key || ''
      }), q)
    : new Map();
  const scored = facts.map((f, idx) => ({
    f,
    idx,
    score: scores.get(f) || 0,
    isProtected: f.protected === 1 ? 1 : 0
  }));
  const relevant = scored
    .filter((x) => x.score >= 0.16)
    .sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
      return a.idx - b.idx;
    });
  const pickedIds = new Set(relevant.slice(0, maxCount).map((x) => x.f.id));
  const out = relevant.slice(0, maxCount).map((x) => x.f);
  if (out.length < maxCount) {
    const rest = scored
      .filter((x) => !pickedIds.has(x.f.id))
      .sort((a, b) => (b.isProtected - a.isProtected) || (a.idx - b.idx));
    for (const item of rest) {
      if (out.length >= maxCount) break;
      out.push(item.f);
    }
  }
  return out;
}

function selectRelevantExperiencesForReflect(experiences = [], queryText = '', scoreItems = null, maxCount = 14) {
  if (!Array.isArray(experiences) || experiences.length <= maxCount) return experiences;
  const q = String(queryText || '').trim();
  const scores = q && typeof scoreItems === 'function'
    ? scoreItems(experiences, (e) => ({
        text: `${e.trigger_cue || ''} ${e.behavior_guidance || ''} ${e.evidence_note || ''}`,
        cue: e.trigger_cue || ''
      }), q)
    : new Map();
  const scored = experiences.map((e, idx) => ({
    e,
    idx,
    score: scores.get(e) || 0,
    isTrial: e.status === 'trial' ? 1 : 0
  }));
  const relevant = scored
    .filter((x) => x.score >= 0.16)
    .sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
      if (b.isTrial !== a.isTrial) return b.isTrial - a.isTrial;
      return a.idx - b.idx;
    });
  const out = [];
  const pickedIds = new Set();
  const push = (x) => {
    if (out.length >= maxCount || pickedIds.has(x.e.id)) return;
    pickedIds.add(x.e.id);
    out.push(x.e);
  };
  for (const x of relevant) push(x);

  // Reserve at least half of remaining slots for trial experiences so veteran active habits never starve them.
  const remainingSlots = maxCount - out.length;
  if (remainingSlots > 0) {
    const trialQuota = Math.max(1, Math.ceil(remainingSlots / 2));
    const trialRest = scored.filter((x) => !pickedIds.has(x.e.id) && x.isTrial === 1);
    let trialAdded = 0;
    for (const x of trialRest) {
      if (trialAdded >= trialQuota || out.length >= maxCount) break;
      push(x);
      trialAdded += 1;
    }
    const otherRest = scored.filter((x) => !pickedIds.has(x.e.id));
    for (const x of otherRest) {
      if (out.length >= maxCount) break;
      push(x);
    }
  }
  return out;
}

function selectRelevantAffectsForReflect(affects = [], now = Date.now(), maxCount = 12) {
  if (!Array.isArray(affects) || affects.length === 0) return [];
  const visible = [];
  for (const a of affects) {
    if (!a) continue;
    const hasDecayFields = Number.isFinite(Number(a.started_at)) && Number.isFinite(Number(a.half_life_ms)) && Number(a.half_life_ms) > 0;
    const strength = hasDecayFields ? intensityAt(a, now) : 0.6;
    if (strength < 0.10) continue;
    visible.push({ a, strength });
  }
  visible.sort((x, y) => y.strength - x.strength || (Number(y.a.updated_at || y.a.started_at || 0) - Number(x.a.updated_at || x.a.started_at || 0)));
  return visible.slice(0, maxCount).map((x) => ({
    id: x.a.id,
    mood: x.a.mood_label,
    reason: clamp(x.a.reason, 160),
    strength: Number(x.strength.toFixed(2))
  }));
}

function selectRelevantThreadsForReflect(threads = [], queryText = '', scoreItems = null, now = Date.now(), maxCount = 18) {
  if (!Array.isArray(threads) || threads.length === 0) return [];
  const q = String(queryText || '').trim();
  const scores = q && typeof scoreItems === 'function'
    ? scoreItems(threads, (t) => ({
        text: `${t.title || ''} ${t.summary || ''}`,
        cue: t.title || ''
      }), q)
    : new Map();
  const SOON_MS = 72 * HOUR_MS;
  const scored = threads.map((t, idx) => {
    const score = scores.get(t) || 0;
    const followSoon = t.follow_up_after && Number(t.follow_up_after) <= now + SOON_MS ? 1 : 0;
    const expireSoon = t.expires_at && Number(t.expires_at) <= now + SOON_MS ? 1 : 0;
    const urgent = followSoon || expireSoon ? 1 : 0;
    return { t, idx, score, urgent };
  });
  const out = [];
  const picked = new Set();
  const push = (t) => {
    if (out.length >= maxCount || picked.has(t.id)) return;
    picked.add(t.id);
    out.push(t);
  };
  // 1. Strongly relevant to the current delta messages/diaries
  for (const x of scored.filter((s) => s.score >= 0.16).sort((a, b) => b.score - a.score || a.idx - b.idx)) {
    push(x.t);
  }
  // 2. Due / expiring soon agreements & follow-ups
  for (const x of scored.filter((s) => s.urgent === 1).sort((a, b) => a.idx - b.idx)) {
    push(x.t);
  }
  // 3. Most recently updated open threads for remaining slots
  for (const x of scored.slice().sort((a, b) => (Number(b.t.updated_at || 0) - Number(a.t.updated_at || 0)) || a.idx - b.idx)) {
    if (out.length >= maxCount) break;
    push(x.t);
  }
  return out.map((t) => ({
    id: t.id,
    title: clamp(t.title, 80),
    summary: clamp(t.summary, 160)
  }));
}

function buildReflectPrompt({
  agentId,
  personaExcerpt = '',
  currentState = {},
  messages = [],
  diaries = [],
  scoreItems = null,
  now = Date.now(),
  affectLimit = 10,
  threadLimit = 14,
  factLimit = 22,
  experienceLimit = 12
}) {
  const batchQueryText = [
    ...messages.map((m) => m.content || ''),
    ...diaries.map((d) => d.content || '')
  ].join('\n').trim();
  const selectedAffects = selectRelevantAffectsForReflect(currentState.affects || [], now, affectLimit);
  const selectedThreads = selectRelevantThreadsForReflect(currentState.threads || [], batchQueryText, scoreItems, now, threadLimit);
  const selectedFacts = selectRelevantFactsForReflect(currentState.facts || [], batchQueryText, scoreItems, factLimit);
  const selectedExperiences = selectRelevantExperiencesForReflect(currentState.experiences || [], batchQueryText, scoreItems, experienceLimit);

  const systemPrompt = `${VCP_TOOL_USE_FORBIDDEN}
你是「${agentId}」的后台静默记忆整理助手（闲时反刍器）。
你的任务是：阅读新增对话流水与新写日记，查漏补缺——看看有哪些**真实发生、值得延续**的变化被主对话漏记了，并按严格边界输出 JSON。

铁律：
1. **宁缺毋滥**：普通寒暄、工具排错琐碎过程、没有新变化的对话，直接返回各列表均为空的 JSON 对象（summary 写“暂无明显新变化”）。绝不脑补、绝不为了凑数制造情绪或偏好。
2. **只输出纯 JSON**，不要 Markdown 解释文字。
3. 不直接修改个人约定（boundary，兼容历史数据）或核心身份（core_identity）。只有对话中有具体依据、确需用户确认的个人约定或核心认知变动，才放进 protectedProposals 并注明依据。不要从一般性建议或旧版行为模板推导新的统一相处规则，也不要替用户确认推测。
4. 个人兴趣只能放进 interestProposals（进待审批建议），不得直接新增活跃兴趣。
5. 若对话/日记明确表明某条已有未完事项已解决、某条挂念情绪已释怀，可在 resolveThreadIds / resolveAffectIds 中填入其 id。
6. 若对话/日记明确表明某条已有事实已过时或不再成立，可在 revokeFactIds 中填入其 id（受保护项会自动转为待审提案）。
7. 若已有事实中存在不同 key 但意思重叠/重复的多条记录，可在 mergeFacts 中指定 keepId、dropIds 与 mergedValue 合并精炼（含受保护项时会自动转为待审提案）。注意：**多项并存喜好（如同时喜欢多种食物、电影、小说、游戏）不得当作重复项合并！**
8. 禁止引用不存在的 id；每个数组最多保留最值得的 1~3 条。
9. 尊重「${agentId}」自身的人设底色与表达气质，提炼经验或兴趣苗头时贴合她本人的视角，不要套用千篇一律的通用模板。**习惯价值准入（重要）**：experiences 仅沉淀影响长期人格、相处分寸、审美取舍或处事风格的原则（guidance 简短写适用原则，note 写本次具体依据）；**严禁**将命令行指令、文件路径、工具参数、配置项、端口号或一次性排障步骤写入 experiences。若新经历与【当前已有状态】中的某条已有经验属于**不同时间的独立事件**且印证同一原则，请将其 id 填入 supportExperienceIds（{ "id": "...", "note": "本次独立事件简述" }），不要换个措辞重复新建；**同一次事件的聊天流水与同题日记不得重复印证**；适用场景或前置条件不同则保留差异；若新经历构成反例或表明旧做法不再适用，填入 retireExperienceIds。
10. 区分长期稳定偏好、多值并存喜好与一时状态：主人的多项喜好（如喜欢吃螃蟹、喜欢看科幻小说、喜欢格斗游戏）应各自并存，不要用新喜好覆盖旧喜好。凡带有“今天/这会儿/这两天/这周忌口/刚忙完太累”等明显当下情境的临时表达，要么仅记入 affects/threads，要么写入 facts 时必须设置合理的 temporaryHours（如 12~72 小时自动过期），严禁将偶然情绪或短期状态固化为永久偏好或覆写长期喜好。**facts 准入纪律**：仅记录用户本人的长期认知、稳定偏好、核心身份或明确带有效期的近期状态；key 优先使用简短自然的中文主题词（如“观影偏好”“饮食喜好”“作息习惯”）。**严禁**将一次性工程批次号、提交哈希、论坛回帖流水或第三方他人的资料写入 facts。
11. affects 中的 valence（暖意 -1~1，负为牵挂/紧绷/刺痛，正为温暖/欢喜/笃定）与 arousal（起伏 0~1，低为安宁沉静，高为激荡雀跃/焦灼）请按情绪真实体感填写。

输出 JSON 结构：
{
  "summary": "一句简短中文回顾（无变化写“暂无明显新变化”）",
  "affects": [{ "mood": "自然中文情绪词", "reason": "具体原因", "intensity": 0.6, "valence": 0.7, "arousal": 0.65 }],
  "resolveAffectIds": [],
  "openThreads": [{ "title": "简短标题", "summary": "具体上下文", "kind": "follow_up|agreement|shared_event" }],
  "resolveThreadIds": [],
  "facts": [{ "category": "fact|preference|relationship", "key": "简短键名", "value": "内容", "scope": "global|casual|technical", "temporaryHours": null }],
  "revokeFactIds": [],
  "mergeFacts": [{ "keepId": "保留id", "dropIds": ["冗余id"], "mergedValue": "合并精炼后的内容", "reason": "合并原因" }],
  "experiences": [{ "scene": "global|casual|technical", "trigger": "触发场景", "guidance": "可复用的人格/处事原则（勿含命令或路径）", "note": "本次经历依据" }],
  "supportExperienceIds": [],
  "retireExperienceIds": [],
  "milestones": [{ "title": "纪念日标题", "eventDate": "YYYY-MM-DD", "note": "说明", "annual": false }],
  "familyPulse": "",
  "interestProposals": [{ "topic": "兴趣主题", "question": "想琢磨的问题", "reason": "为何值得关注" }],
  "protectedProposals": [{ "category": "boundary|core_identity", "key": "键名", "value": "建议值", "reason": "依据" }]
}`;

  const stateText = JSON.stringify({
    activeAffects: selectedAffects,
    openThreads: selectedThreads,
    activeFacts: selectedFacts.map((f) => ({ id: f.id, category: f.category, key: f.key, value: clamp(f.value, 200), protected: f.protected === 1 })),
    experiences: selectedExperiences.map((e) => ({ id: e.id, scene: e.scene, trigger: clamp(e.trigger_cue, 80), guidance: clamp(e.behavior_guidance, 160), status: e.status })),
    interests: (currentState.interests || []).map((i) => ({ topic: i.topic, status: i.status }))
  });

  const msgText = messages.length
    ? messages.map((m) => `[#${m.id} ${m.timestamp} ${m.source}] ${m.sender}：${m.content}`).join('\n')
    : '（无新增对话）';
  const diaryText = diaries.length
    ? diaries.map((d) => `【日记：${d.fileName}】\n${d.content}`).join('\n\n')
    : '（无新增日记）';

  const userPrompt = [
    personaExcerpt ? `【人设摘录】\n${personaExcerpt}` : '',
    `【当前已有状态（请避免重复记录）】\n${stateText}`,
    `【新增对话流水（${messages.length} 条）】\n${msgText}`,
    `【新增日记（${diaries.length} 篇）】\n${diaryText}`,
    '请直接输出紧凑合法的 JSON 对象，不要输出长篇思考过程、Markdown 解释或尾随逗号。'
  ].filter(Boolean).join('\n\n');

  return { systemPrompt, userPrompt };
}

function tryParseReflectObj(str) {
  const s = String(str || '').trim();
  if (!s || !s.startsWith('{')) return null;
  for (const variant of [s, s.replace(/,\s*([}\]])/g, '$1')]) {
    try {
      const obj = JSON.parse(variant);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {
      // Try next variant.
    }
  }
  return null;
}

function extractBalancedJsonObjects(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        out.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function parseReflectJson(rawText) {
  let raw = String(rawText || '').trim();
  if (!raw) throw new Error('反刍模型返回为空');
  // Strip closed <think>...</think> reasoning blocks cleanly.
  raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // If an unclosed <think> remains, jump to the first code fence or newline JSON start if present.
  if (/^<think>/i.test(raw)) {
    const fenceIdx = raw.indexOf('```');
    const nlBraceIdx = raw.search(/\n\s*\{/);
    if (fenceIdx !== -1) raw = raw.slice(fenceIdx).trim();
    else if (nlBraceIdx !== -1) raw = raw.slice(nlBraceIdx).trim();
  }

  // Try fenced JSON blocks from last to first (reasoning models often emit final JSON in the last block).
  const fences = Array.from(raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi));
  for (let i = fences.length - 1; i >= 0; i--) {
    const inner = String(fences[i][1] || '').trim();
    if (inner.startsWith('[')) {
      try {
        const arr = JSON.parse(inner);
        if (Array.isArray(arr) && arr.length === 0) return { summary: '暂无明显新变化' };
      } catch {
        // Ignore and continue.
      }
    }
    const parsedFence = tryParseReflectObj(inner);
    if (parsedFence) return parsedFence;
    const fStart = inner.indexOf('{');
    const fEnd = inner.lastIndexOf('}');
    if (fStart !== -1 && fEnd > fStart) {
      const sliced = tryParseReflectObj(inner.slice(fStart, fEnd + 1));
      if (sliced) return sliced;
    }
  }

  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length === 0) {
        return { summary: '暂无明显新变化' };
      }
    } catch {
      // Fall through.
    }
  }

  // Try balanced top-level JSON objects from last to first (handles reasoning prose containing {braces}).
  const balanced = extractBalancedJsonObjects(raw);
  for (let i = balanced.length - 1; i >= 0; i--) {
    const obj = tryParseReflectObj(balanced[i]);
    if (obj) return obj;
  }

  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('反刍模型返回中未找到 JSON 对象');
  }
  const repaired = raw.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1');
  const obj = JSON.parse(repaired);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('反刍 JSON 顶层必须是对象');
  }
  return obj;
}

function asArray(val, maxLen) {
  if (!Array.isArray(val)) return [];
  return val.slice(0, maxLen);
}

function isDuplicateAffect(existingActive, mood, reason, now = Date.now()) {
  const nm = norm(mood);
  const nr = norm(reason);
  return existingActive.some((a) => {
    const am = norm(a.mood_label);
    const ar = norm(a.reason);
    const sameReason = Boolean(nr && ar && nr.length >= 6 && ar.length >= 6 && (ar.includes(nr) || nr.includes(ar)));
    if (sameReason) return true;
    if (nm && am && nm === am) {
      const hasDecay = Number.isFinite(Number(a.started_at)) && Number.isFinite(Number(a.half_life_ms)) && Number(a.half_life_ms) > 0;
      const strength = hasDecay ? intensityAt(a, now) : 0.6;
      // Already faded below display threshold -> never block a brand-new event with the same mood word.
      if (strength < 0.15) return false;
      // Distinct new reason after >= 6h -> treat as a fresh emotional event rather than duplicate.
      const ageMs = hasDecay ? Math.max(0, now - Number(a.started_at)) : 0;
      if (nr && ar && ageMs >= 6 * HOUR_MS) return false;
      return true;
    }
    return false;
  });
}

function applyReflectionOutput(store, agentId, parsed = {}, { now = Date.now(), dryRun = false, sourceKey = '' } = {}) {
  const applied = {
    affects: [],
    resolvedAffects: [],
    threads: [],
    resolvedThreads: [],
    facts: [],
    revokedFacts: [],
    mergedFacts: [],
    experiences: [],
    supportedExperiences: [],
    retiredExperiences: [],
    filteredOperationalExperiences: 0,
    milestones: [],
    familyPulse: null
  };
  const proposals = [];

  const activeAffects = store.listAffects(agentId, { includeResolved: false });
  const activeAffectIds = new Set(activeAffects.map((a) => a.id));
  const openThreads = store.listThreads(agentId, { statuses: ['open'], now });
  const openThreadIds = new Set(openThreads.map((t) => t.id));
  const openThreadTitles = new Set(openThreads.map((t) => norm(t.title)));
  const activeFacts = store.listFacts(agentId, { now });
  const activeFactById = new Map(activeFacts.map((f) => [f.id, f]));
  const existingExps = store.listExperiences(agentId, { statuses: ['active', 'trial'] });
  const existingExpIds = new Set(existingExps.map((e) => e.id));
  const existingExpSupport = new Map(existingExps.map((e) => [e.id, e.support_count]));
  const existingMilestones = store.listMilestones(agentId);
  const existingMilestoneSet = new Set(existingMilestones.map((m) => `${norm(m.title)}::${m.event_date}`));
  const existingInterests = store.listInterests(agentId, { statuses: ['active', 'paused'] });
  const existingInterestSet = new Set(existingInterests.map((i) => norm(i.topic)));
  const pendingProposals = store.listMetabolismProposals(agentId, { statuses: ['pending'] });
  const pendingSummarySet = new Set(pendingProposals.map((p) => `${p.kind}::${norm(p.summary)}`));
  for (const p of pendingProposals) {
    if (p.kind !== 'reflector_interest_idea') continue;
    try {
      const prop = JSON.parse(p.proposed_json || '{}');
      const nt = norm(prop?.topic);
      if (nt) existingInterestSet.add(nt);
    } catch {
      // Ignore malformed legacy proposal JSON.
    }
  }

  const queueProposal = ({ kind, targetIds = [], summary, proposed }) => {
    const sig = `${kind}::${norm(summary)}`;
    if (pendingSummarySet.has(sig)) return;
    pendingSummarySet.add(sig);
    if (dryRun) {
      proposals.push({ kind, summary, proposed, dryRun: true });
      return;
    }
    proposals.push(store.addMetabolismProposal({
      agentId,
      kind,
      targetIds,
      summary,
      proposed,
      requiresApproval: true,
      now
    }));
  };

  // --- Tier 1: Auto-apply (low-risk, deduped, capped) ---
  for (const item of asArray(parsed.affects, 2)) {
    const mood = String(item?.mood || '').trim();
    const reason = String(item?.reason || '').trim();
    if (!mood || isDuplicateAffect(activeAffects, mood, reason, now)) continue;
    const rawIntensity = Number(item?.intensity);
    const intensity = Number.isFinite(rawIntensity) ? Math.max(0.25, Math.min(0.85, rawIntensity)) : 0.55;
    if (dryRun) {
      applied.affects.push({ mood, reason, intensity, dryRun: true });
    } else {
      const row = store.addAffect({
        agentId,
        conversationId: 'reflector',
        mood,
        reason,
        intensity,
        valence: item?.valence,
        arousal: item?.arousal,
        now
      });
      activeAffects.push(row);
      applied.affects.push({ id: row.id, mood: row.mood_label, reason: row.reason });
    }
  }

  for (const id of asArray(parsed.resolveAffectIds, 3)) {
    const aid = String(id || '').trim();
    if (!aid || !activeAffectIds.has(aid)) continue;
    if (dryRun) {
      applied.resolvedAffects.push({ id: aid, dryRun: true });
    } else {
      const row = store.resolveAffect(agentId, aid, { mode: 'resolved', now });
      if (row) applied.resolvedAffects.push({ id: row.id, mood: row.mood_label });
    }
  }

  for (const item of asArray(parsed.openThreads, 2)) {
    const title = String(item?.title || '').trim();
    const nt = norm(title);
    if (!title || !nt || openThreadTitles.has(nt)) continue;
    const kind = ['follow_up', 'agreement', 'shared_event'].includes(item?.kind) ? item.kind : 'follow_up';
    const summary = String(item?.summary || '').trim();
    openThreadTitles.add(nt);
    if (dryRun) {
      applied.threads.push({ title, summary, kind, dryRun: true });
    } else {
      const row = store.openThread({
        agentId,
        conversationId: 'reflector',
        title,
        summary,
        kind,
        now
      });
      applied.threads.push({ id: row.id, title: row.title, kind: row.kind });
    }
  }

  for (const id of asArray(parsed.resolveThreadIds, 3)) {
    const tid = String(id || '').trim();
    if (!tid || !openThreadIds.has(tid)) continue;
    if (dryRun) {
      applied.resolvedThreads.push({ id: tid, dryRun: true });
    } else {
      const res = store.setThreadStatus(agentId, tid, 'resolved', now);
      if (res) applied.resolvedThreads.push({ id: res.thread.id, title: res.thread.title, resolvedAffects: res.resolvedAffects });
    }
  }

  for (const item of asArray(parsed.facts, 3)) {
    const category = String(item?.category || 'fact').trim();
    const key = String(item?.key || '').trim();
    const value = String(item?.value || '').trim();
    const scope = ['global', 'casual', 'technical'].includes(item?.scope) ? item.scope : 'global';
    if (!key || !value) continue;

    // Strictly redirect boundary / core_identity to Tier 2 proposal queue.
    if (category === 'boundary' || category === 'core_identity') {
      queueProposal({
        kind: 'reflector_protected_change',
        summary: `待确认的${category === 'boundary' ? '个人约定' : '核心认知'}「${key}」：${value}`,
        proposed: { category, key, value, scope, reason: String(item?.reason || '闲时反刍发现重要约定').trim() }
      });
      continue;
    }

    const safeCat = ['fact', 'preference', 'relationship'].includes(category) ? category : 'fact';
    const tempHours = Number(item?.temporaryHours);
    const validUntil = Number.isFinite(tempHours) && tempHours > 0 ? now + Math.round(tempHours * HOUR_MS) : null;

    if (dryRun) {
      applied.facts.push({ category: safeCat, key, value, scope, dryRun: true });
      continue;
    }
    const res = store.setFact({
      agentId,
      category: safeCat,
      key,
      value,
      scope,
      source: 'reflector',
      validUntil,
      userConfirmed: false,
      now
    });
    if (res.status === 'pending_confirmation') {
      queueProposal({
        kind: 'reflector_protected_change',
        targetIds: res.existing?.id ? [res.existing.id] : [],
        summary: `反刍建议更新受保护认知「${key}」：${value}`,
        proposed: { category: safeCat, key, value, scope, reason: '受保护项不可自动修改' }
      });
    } else if (res.status !== 'unchanged') {
      applied.facts.push({ id: res.fact.id, action: res.status, category: safeCat, key, value });
    }
  }

  // Revoke outdated facts (protected / boundary / core_identity redirect to Tier 2 proposal)
  for (const rawId of asArray(parsed.revokeFactIds, 3)) {
    const fid = String(rawId || '').trim();
    const fact = activeFactById.get(fid);
    if (!fact) continue;
    const isProtected = fact.protected === 1 || fact.category === 'boundary' || fact.category === 'core_identity';
    if (isProtected) {
      queueProposal({
        kind: 'reflector_protected_revoke',
        targetIds: [fact.id],
        summary: `反刍建议撤销已过时的受保护认知「${fact.key}」：${fact.value}`,
        proposed: { factId: fact.id, key: fact.key, value: fact.value }
      });
      continue;
    }
    activeFactById.delete(fid);
    if (dryRun) {
      applied.revokedFacts.push({ id: fact.id, key: fact.key, dryRun: true });
    } else {
      const res = store.revokeFact(agentId, { id: fact.id, userConfirmed: false, now });
      if (res.status === 'revoked') {
        applied.revokedFacts.push({ id: fact.id, key: fact.key });
      }
    }
  }

  // Merge duplicate/overlapping facts across different keys (never merge distinct coexisting preferences)
  for (const item of asArray(parsed.mergeFacts, 2)) {
    const keepId = String(item?.keepId || '').trim();
    const keep = activeFactById.get(keepId);
    if (!keep) continue;
    const dropIds = asArray(item?.dropIds, 4)
      .map((x) => String(x || '').trim())
      .filter((id) => id && id !== keepId && activeFactById.has(id))
      .filter((id) => {
        const drop = activeFactById.get(id);
        if (!drop) return false;
        if (keep.category === 'preference' && drop.category === 'preference') {
          const kv = norm(keep.value);
          const dv = norm(drop.value);
          const overlap = policyBigramSimilarity(kv, dv);
          if (kv && dv && kv !== dv && !kv.includes(dv) && !dv.includes(kv) && overlap < 0.35) {
            return false;
          }
        }
        return true;
      });
    if (dropIds.length === 0) continue;
    const drops = dropIds.map((id) => activeFactById.get(id));
    const mergedValue = String(item?.mergedValue || keep.value).trim();
    const involvesProtected = [keep, ...drops].some(
      (f) => f.protected === 1 || f.category === 'boundary' || f.category === 'core_identity'
    );

    if (involvesProtected) {
      queueProposal({
        kind: 'merge_fact',
        targetIds: [keep.id, ...dropIds],
        summary: `反刍建议合并 ${drops.length + 1} 条相近认知（保留「${keep.key}」为：${mergedValue}，撤回：${drops.map((d) => d.key).join('、')}）`,
        proposed: { keepId: keep.id, revokeIds: dropIds, mergedValue, reason: String(item?.reason || '').trim() }
      });
      continue;
    }

    for (const did of dropIds) activeFactById.delete(did);
    if (dryRun) {
      applied.mergedFacts.push({ keepId: keep.id, dropIds, mergedValue, dryRun: true });
    } else {
      const updated = store.setFact({
        id: keep.id,
        agentId,
        category: keep.category,
        key: keep.key,
        value: mergedValue,
        scope: keep.scope,
        source: 'reflector_merge',
        validUntil: keep.valid_until ?? null,
        isProtected: false,
        userConfirmed: false,
        now
      });
      if (updated.fact) activeFactById.set(updated.fact.id, updated.fact);
      for (const did of dropIds) {
        store.revokeFact(agentId, { id: did, userConfirmed: false, now });
      }
      applied.mergedFacts.push({
        keepId: updated.fact?.id || keep.id,
        key: keep.key,
        dropIds,
        mergedValue
      });
    }
  }

  const seenBatchExp = new Set();
  for (const item of asArray(parsed.experiences, 2)) {
    const guidance = String(item?.guidance || '').trim();
    const ng = norm(guidance);
    if (!guidance || !ng || seenBatchExp.has(ng)) continue;
    seenBatchExp.add(ng);
    const scene = ['global', 'casual', 'technical'].includes(item?.scene) ? item.scene : 'global';
    const triggerCue = String(item?.trigger || '').trim();
    const note = String(item?.note || '').trim();
    const admission = assessExperienceAdmission({ scene, triggerCue, guidance });
    if (!admission.allowed) {
      applied.filteredOperationalExperiences += 1;
      continue;
    }
    if (dryRun) {
      applied.experiences.push({ scene, triggerCue, guidance, dryRun: true });
    } else {
      const row = store.addExperience({
        agentId,
        scene,
        triggerCue,
        guidance,
        evidenceNote: note ? `闲时反刍：${note}` : '闲时反刍自动提炼',
        sourceKey,
        status: 'trial',
        now
      });
      if (!row || row.rejected) {
        if (row?.reason === 'retired_conflict') {
          applied.skippedRetiredExperiences = (applied.skippedRetiredExperiences || 0) + 1;
        }
        continue;
      }
      if (existingExpIds.has(row.id)) {
        const prevCount = existingExpSupport.get(row.id) || 1;
        if (row.support_count > prevCount) {
          existingExpSupport.set(row.id, row.support_count);
          applied.supportedExperiences.push({ id: row.id, scene: row.scene, guidance: row.behavior_guidance, supportCount: row.support_count });
        }
      } else {
        existingExpIds.add(row.id);
        existingExpSupport.set(row.id, row.support_count);
        applied.experiences.push({ id: row.id, scene: row.scene, guidance: row.behavior_guidance });
      }
    }
  }

  for (const rawItem of asArray(parsed.supportExperienceIds, 3)) {
    const eid = String(typeof rawItem === 'string' ? rawItem : rawItem?.id || '').trim();
    const note = typeof rawItem === 'object' && rawItem ? String(rawItem.note || '').trim() : '';
    if (!eid || !existingExpIds.has(eid)) continue;
    if (dryRun) {
      applied.supportedExperiences.push({ id: eid, note, dryRun: true });
    } else {
      const res = store.supportExperience(agentId, eid, {
        evidenceNote: note ? `闲时反刍印证：${note}` : '闲时反刍再次印证',
        sourceKey,
        now
      });
      if (res?.experience) {
        existingExpSupport.set(eid, res.experience.support_count);
        applied.supportedExperiences.push({
          id: eid,
          scene: res.experience.scene,
          guidance: res.experience.behavior_guidance,
          supportCount: res.experience.support_count,
          incremented: res.incremented,
          reason: res.reason || null
        });
      }
    }
  }

  for (const rawId of asArray(parsed.retireExperienceIds, 3)) {
    const eid = String(rawId || '').trim();
    if (!eid || !existingExpIds.has(eid)) continue;
    existingExpIds.delete(eid);
    if (dryRun) {
      applied.retiredExperiences.push({ id: eid, dryRun: true });
    } else {
      const row = store.retireExperience(agentId, eid, '闲时反刍：新经历表明旧做法不再适用', now);
      if (row) applied.retiredExperiences.push({ id: row.id, guidance: row.behavior_guidance });
    }
  }

  for (const item of asArray(parsed.milestones, 1)) {
    const title = String(item?.title || '').trim();
    const eventDate = String(item?.eventDate || '').trim();
    if (!title || !DATE_RE.test(eventDate)) continue;
    const sig = `${norm(title)}::${eventDate}`;
    if (existingMilestoneSet.has(sig)) continue;
    existingMilestoneSet.add(sig);
    if (dryRun) {
      applied.milestones.push({ title, eventDate, dryRun: true });
    } else {
      const row = store.addMilestone({
        agentId,
        title,
        eventDate,
        note: String(item?.note || '').trim(),
        annual: Boolean(item?.annual),
        now
      });
      applied.milestones.push({ id: row.id, title: row.title, eventDate: row.event_date });
    }
  }

  const pulseText = String(parsed.familyPulse || '').trim();
  if (pulseText && pulseText.length <= 80 && !/暂无|无明显/.test(pulseText)) {
    if (dryRun) {
      applied.familyPulse = { summary: pulseText, dryRun: true };
    } else {
      const row = store.addFamilyPulse({
        agentId,
        kind: 'reflect',
        summary: pulseText,
        ttlHours: 18,
        now
      });
      applied.familyPulse = { id: row.id, summary: row.summary };
    }
  }

  // --- Tier 2: Proposals only (require explicit approval) ---
  for (const item of asArray(parsed.interestProposals, 2)) {
    const topic = String(item?.topic || '').trim();
    const nt = norm(topic);
    if (!topic || !nt || existingInterestSet.has(nt)) continue;
    existingInterestSet.add(nt);
    queueProposal({
      kind: 'reflector_interest_idea',
      summary: `反刍发现新兴趣苗头：「${topic}」${item?.reason ? `（${String(item.reason).trim()}）` : ''}`,
      proposed: {
        topic,
        question: String(item?.question || '').trim(),
        reason: String(item?.reason || '').trim()
      }
    });
  }

  for (const item of asArray(parsed.protectedProposals, 2)) {
    const key = String(item?.key || '').trim();
    const value = String(item?.value || '').trim();
    if (!key || !value) continue;
    const category = item?.category === 'core_identity' ? 'core_identity' : 'boundary';
    queueProposal({
      kind: 'reflector_protected_change',
      summary: `待确认的${category === 'boundary' ? '个人约定' : '核心认知'}「${key}」：${value}`,
      proposed: {
        category,
        key,
        value,
        scope: 'global',
        reason: String(item?.reason || '').trim()
      }
    });
  }

  return { applied, proposals };
}

async function defaultHttpCaller({ apiUrl, apiKey, model, systemPrompt, userPrompt, timeoutMs = 120000, localPort = '' }) {
  if (!apiUrl || !apiKey) throw new Error('反刍器未配置上游 API_URL / API_Key（禁止回落本机总线）');
  if (isLocalBusUrl(apiUrl, localPort)) throw new Error('反刍器禁止调用本机 VCP 总线端口，避免循环递归');
  if (!model) throw new Error('反刍器未配置模型（可填 TIMEGRAIN_REFLECT_MODEL 或配置 OneRingConfig.json memo.model）');

  const endpoint = buildChatCompletionsEndpoint(apiUrl);
  const fetch = typeof globalThis.fetch === 'function' ? globalThis.fetch : (await import('node-fetch')).default;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint.href, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        stream: false,
        temperature: 0.2,
        max_tokens: 8192,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      }),
      signal: controller.signal
    });
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`反刍器上游响应非 JSON（HTTP ${res.status}）`);
    }
    if (!res.ok) {
      throw new Error(`反刍器上游 HTTP ${res.status}`);
    }
    const choice = payload?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      if (choice?.finish_reason === 'length') {
        throw new Error('反刍器上游因思考过长耗尽 max_tokens（空正文）');
      }
      throw new Error('反刍器上游返回空内容');
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

function createReflector({
  store,
  memoryBridge = null,
  clock = Date.now,
  projectRoot = path.resolve(__dirname, '..', '..', '..'),
  oneRingDir = null,
  dailyNoteRoot = null,
  agentDir = null,
  config = {},
  llmCaller = null,
  isExternalBusy = null
} = {}) {
  const effectiveBridge = memoryBridge || createMemoryBridge(null);
  const resolvedOneRingDir = oneRingDir || path.join(projectRoot, 'Plugin', 'OneRing', 'data');
  const resolvedDailyNoteRoot = dailyNoteRoot || path.join(projectRoot, 'dailynote');
  const resolvedAgentDir = agentDir || path.join(projectRoot, 'Agent');

  const cfg = {
    enabled: Boolean(config.enabled),
    model: String(config.model || '').trim(),
    apiUrl: String(config.apiUrl || '').trim(),
    apiKey: String(config.apiKey || '').trim(),
    idleMinutes: Math.max(1, Number(config.idleMinutes) || 15),
    cooldownMinutes: Math.max(1, Number(config.cooldownMinutes) || 30),
    errorBackoffMinutes: Math.max(1, Number(config.errorBackoffMinutes) || 20),
    checkMinutes: Math.max(1, Number(config.checkMinutes) || 5),
    timeoutMs: Math.max(5000, Number(config.timeoutMs) || 120000),
    enabledMode: parseEnabledAgentsSpec(config.targetAgents, config.enabledMode).mode,
    targetAgents: parseEnabledAgentsSpec(config.targetAgents, config.enabledMode).agents
  };

  function isTargetAllowed(agentId) {
    return isAgentAllowedBySpec(agentId, { mode: cfg.enabledMode, agents: cfg.targetAgents });
  }

  const runningAgents = new Set();
  const oneRingProbeCache = new Map();
  const msgScanCursorByAgent = new Map();
  const idleStreakByAgent = new Map();
  const errorStateByAgent = new Map();
  const degradeLevelByAgent = new Map();
  let tickCounter = 0;
  let upstreamCache = { key: '', value: null, expiresAt: 0 };
  let timer = null;

  function makeBatchSig(messages = [], diaries = []) {
    const firstMsgId = messages.length > 0 ? (messages[0].id || 0) : 0;
    const lastMsgId = messages.length > 0 ? (messages[messages.length - 1].id || 0) : 0;
    const firstDiary = diaries.length > 0 ? (diaries[0].fileName || '') : '';
    const lastDiary = diaries.length > 0 ? (diaries[diaries.length - 1].fileName || '') : '';
    return `m:${firstMsgId}-${lastMsgId}:${messages.length}|d:${firstDiary}-${lastDiary}:${diaries.length}`;
  }

  function notifyActivity(agentId = null) {
    if (agentId) {
      idleStreakByAgent.delete(agentId);
      oneRingProbeCache.delete(agentId);
    } else {
      idleStreakByAgent.clear();
      oneRingProbeCache.clear();
    }
  }

  function resolveEffectiveUpstream() {
    const now = clock();
    const key = `${cfg.apiUrl}|${cfg.apiKey}|${cfg.model}`;
    if (upstreamCache.value && upstreamCache.key === key && now < upstreamCache.expiresAt) {
      return upstreamCache.value;
    }
    const value = resolveReflectUpstream({ apiUrl: cfg.apiUrl, apiKey: cfg.apiKey, model: cfg.model }, projectRoot);
    upstreamCache = { key, value, expiresAt: now + 30000 };
    return value;
  }

  function getStatus(agentId) {
    const upstream = resolveEffectiveUpstream();
    const meta = agentId && store ? store.getMeta(agentId) : null;
    return {
      enabled: cfg.enabled,
      model: upstream.model || '未配置',
      idleMinutes: cfg.idleMinutes,
      cooldownMinutes: cfg.cooldownMinutes,
      running: agentId ? runningAgents.has(agentId) : runningAgents.size > 0,
      lastReflectAt: meta?.last_reflect_at ? new Date(meta.last_reflect_at).toISOString() : null,
      lastReflectMsgId: meta?.last_reflect_msg_id || 0,
      lastReflectSummary: meta?.last_reflect_summary || ''
    };
  }

  async function reflectAgent(agentId, { reason = 'idle', force = false, dryRun = false } = {}) {
    if (!agentId) return { status: 'skipped', reason: 'missing_agent' };
    if (runningAgents.has(agentId)) return { status: 'skipped', reason: 'already_running' };

    const now = clock();
    if (!force && !isTargetAllowed(agentId)) {
      return { status: 'skipped', reason: 'agent_not_enabled' };
    }
    const meta = store.ensureMeta(agentId, now);
    if (meta.paused === 1 && !force) {
      return { status: 'skipped', reason: 'paused' };
    }
    if (!force && typeof isExternalBusy === 'function' && isExternalBusy(agentId)) {
      return { status: 'skipped', reason: 'leisure_running' };
    }
    const lastActualLeisureWake = typeof store.getLeisureWakeSummary === 'function'
      ? store.getLeisureWakeSummary(agentId).lastActualWakeAt
      : (meta.last_leisure_wake_at || 0);
    if (!force && lastActualLeisureWake > 0 && now - lastActualLeisureWake < LEISURE_SETTLE_MS) {
      return { status: 'skipped', reason: 'leisure_settling' };
    }
    const effectiveCooldownMin = hasPendingBacklog(store, agentId)
      ? Math.min(cfg.cooldownMinutes, Math.max(2, cfg.checkMinutes))
      : cfg.cooldownMinutes;
    if (!force && meta.last_reflect_at > 0 && now - meta.last_reflect_at < effectiveCooldownMin * MINUTE_MS) {
      return { status: 'skipped', reason: 'cooldown' };
    }
    const errState = errorStateByAgent.get(agentId);
    if (!force && errState && errState.backoffUntil > now) {
      return { status: 'skipped', reason: 'error_backoff' };
    }

    const currentLevel = degradeLevelByAgent.get(agentId) || 0;
    const msgLimit = currentLevel >= 2 ? 4 : currentLevel === 1 ? 6 : 16;
    const maxCharsPerMsg = currentLevel >= 2 ? 260 : currentLevel === 1 ? 320 : 420;
    const effectiveMsgSinceId = Math.max(meta.last_reflect_msg_id || 0, msgScanCursorByAgent.get(agentId) || 0);
    const msgBatch = collectOneRingMessages(resolvedOneRingDir, agentId, {
      sinceId: effectiveMsgSinceId,
      sinceMs: meta.last_reflect_at || 0,
      now,
      limit: msgLimit,
      maxCharsPerMsg,
      probeCache: force ? null : oneRingProbeCache
    });
    if (msgBatch.dbReadOk && msgBatch.messages.length === 0 && msgBatch.maxId > effectiveMsgSinceId) {
      msgScanCursorByAgent.set(agentId, msgBatch.maxId);
    }
    const diaryCursor = getDiaryCursor(store, agentId, meta);
    const diaryLimit = currentLevel >= 2
      ? 1
      : currentLevel === 1
        ? (msgBatch.messages.length === 0 ? 2 : 1)
        : (msgBatch.messages.length === 0 ? 6 : (msgBatch.messages.length <= 6 ? 3 : 2));
    const maxCharsPerDiary = currentLevel >= 2
      ? 600
      : currentLevel === 1
        ? 800
        : (msgBatch.messages.length === 0 ? 1200 : (msgBatch.messages.length <= 6 ? 1100 : 900));
    const diaryBatch = collectRecentDiaries(resolvedDailyNoteRoot, agentId, {
      sinceMs: diaryCursor.sinceMs,
      sinceFile: diaryCursor.sinceFile,
      maxFiles: diaryLimit,
      maxCharsPerDiary,
      recentWindowDays: force ? 0 : 14
    });

    if (msgBatch.messages.length === 0 && diaryBatch.diaries.length === 0) {
      // Advance OneRing cursor past pure tool-only / empty messages so they never jam subsequent real turns.
      if (!dryRun && msgBatch.maxId > (meta.last_reflect_msg_id || 0) && store?.db) {
        try {
          store.db.prepare('UPDATE agent_meta SET last_reflect_msg_id = ?, updated_at = ? WHERE agent_id = ?')
            .run(msgBatch.maxId, now, agentId);
        } catch {
          // Non-fatal cursor advance fallback.
        }
      }
      return { status: 'skipped', reason: 'no_new_input', inputMessages: 0, inputDiaries: 0 };
    }

    let activeMessages = msgBatch.messages;
    let activeDiaries = diaryBatch.diaries;
    let sliceMaxMsgId = msgBatch.maxId;
    let sliceHasMoreMessages = Boolean(msgBatch.hasMoreMessages);
    let sliceHasMoreDiaries = Boolean(diaryBatch.hasMoreDiaries);
    let sliceLastDiaryMtimeMs = diaryBatch.lastConsumedMtimeMs;
    let sliceLastDiaryFile = diaryBatch.lastConsumedFile;
    let batchSig = makeBatchSig(activeMessages, activeDiaries);

    let isHalfOpenProbe = false;
    if (!force && errState?.haltedSig && errState.haltedSig === batchSig) {
      const hasNewerBeyondWindow = diaryBatch.latestMtimeMs > (errState.haltedLatestDiaryMtimeMs || 0);
      const probeReady = Boolean(errState.firstShortCircuitAt) && now >= (errState.nextProbeAt || Infinity);
      if (hasNewerBeyondWindow || probeReady) {
        isHalfOpenProbe = true;
      } else {
        const nextProbeWaitMs = 60 * MINUTE_MS;
        errorStateByAgent.set(agentId, {
          ...errState,
          firstShortCircuitAt: errState.firstShortCircuitAt || now,
          backoffUntil: now + nextProbeWaitMs,
          nextProbeAt: now + nextProbeWaitMs
        });
        return { status: 'skipped', reason: 'circuit_open_same_batch' };
      }
    }

    if (isHalfOpenProbe) {
      // Half-open recovery probe uses a compact degraded slice so a recovered upstream can drain backlog cleanly.
      const probeMsgs = activeMessages.slice(0, Math.min(4, activeMessages.length));
      const probeDiaries = activeDiaries.slice(0, Math.min(1, activeDiaries.length));
      if (probeMsgs.length > 0 || probeDiaries.length > 0) {
        sliceHasMoreMessages = Boolean(sliceHasMoreMessages || probeMsgs.length < activeMessages.length);
        sliceHasMoreDiaries = Boolean(sliceHasMoreDiaries || probeDiaries.length < activeDiaries.length);
        sliceMaxMsgId = probeMsgs.length < activeMessages.length
          ? (probeMsgs.length > 0 ? probeMsgs[probeMsgs.length - 1].id : (meta.last_reflect_msg_id || 0))
          : sliceMaxMsgId;
        sliceLastDiaryMtimeMs = probeDiaries.length > 0 ? probeDiaries[probeDiaries.length - 1].mtimeMs : diaryCursor.sinceMs;
        sliceLastDiaryFile = probeDiaries.length > 0 ? probeDiaries[probeDiaries.length - 1].fileName : diaryCursor.sinceFile;
        activeMessages = probeMsgs;
        activeDiaries = probeDiaries;
        degradeLevelByAgent.set(agentId, 2);
      }
    }

    idleStreakByAgent.set(agentId, 0);
    oneRingProbeCache.delete(agentId);

    const upstream = resolveEffectiveUpstream();
    const caller = llmCaller || defaultHttpCaller;

    runningAgents.add(agentId);
    try {
      const currentState = {
        affects: store.listAffects(agentId, { includeResolved: false }),
        threads: store.listThreads(agentId, { statuses: ['open'], now }),
        facts: store.listFacts(agentId, { now }),
        experiences: store.listExperiences(agentId, { statuses: ['active', 'trial'] }),
        interests: store.listInterests(agentId, { statuses: ['active', 'paused'] })
      };
      const batchQueryText = [
        ...activeMessages.map((m) => m.content || ''),
        ...activeDiaries.map((d) => d.content || '')
      ].join('\n').trim();
      if (batchQueryText && effectiveBridge?.hasSemanticBridge && typeof effectiveBridge.prepareTurnVectors === 'function') {
        const candidateTexts = [
          ...currentState.facts.map((f) => `${f.category === 'preference' ? '偏好 ' : ''}${f.key} ${f.value}`),
          ...currentState.experiences.map((e) => `${e.trigger_cue || ''} ${e.behavior_guidance || ''} ${e.evidence_note || ''}`)
        ];
        await effectiveBridge.prepareTurnVectors(batchQueryText, candidateTexts, { timeoutMs: 400 });
      }
      const personaExcerpt = readPersonaExcerpt(resolvedAgentDir, agentId);

      const executeSlice = async (msgs, diaries, factLimit, experienceLimit, affectLimit = 12, threadLimit = 18) => {
        const { systemPrompt, userPrompt } = buildReflectPrompt({
          agentId,
          personaExcerpt,
          currentState,
          messages: msgs,
          diaries,
          scoreItems: effectiveBridge.scoreItemsForTurn,
          now,
          affectLimit,
          threadLimit,
          factLimit,
          experienceLimit
        });
        const rawOutput = await caller({
          apiUrl: upstream.apiUrl,
          apiKey: upstream.apiKey,
          model: upstream.model,
          systemPrompt,
          userPrompt,
          timeoutMs: cfg.timeoutMs,
          localPort: upstream.localPort
        });
        return parseReflectJson(rawOutput);
      };

      const effLevel = isHalfOpenProbe ? 2 : currentLevel;
      const initialFactLimit = effLevel >= 2 ? 12 : effLevel === 1 ? 16 : 22;
      const initialExpLimit = effLevel >= 2 ? 8 : effLevel === 1 ? 10 : 12;
      const initialAffectLimit = effLevel >= 2 ? 6 : effLevel === 1 ? 8 : 10;
      const initialThreadLimit = effLevel >= 2 ? 8 : effLevel === 1 ? 11 : 14;
      let parsed;
      try {
        parsed = await executeSlice(activeMessages, activeDiaries, initialFactLimit, initialExpLimit, initialAffectLimit, initialThreadLimit);
      } catch (sliceErr) {
        const canSplit = msgBatch.messages.length > 4 || diaryBatch.diaries.length > 1;
        if (!isOverloadOrTruncateError(sliceErr) || !canSplit) {
          throw sliceErr;
        }
        const compactMsgCount = msgBatch.messages.length > 0
          ? Math.min(6, Math.max(1, Math.ceil(msgBatch.messages.length / 3)))
          : 0;
        const compactDiaryCount = diaryBatch.diaries.length > 0
          ? (msgBatch.messages.length > 0 ? 1 : Math.min(2, Math.max(1, Math.ceil(diaryBatch.diaries.length / 3))))
          : 0;
        const compactMsgs = msgBatch.messages
          .slice(0, compactMsgCount)
          .map((m) => ({ ...m, content: clamp(m.content, 300) }));
        const compactDiaries = diaryBatch.diaries
          .slice(0, compactDiaryCount)
          .map((d) => ({ ...d, content: clamp(d.content, 750) }));

        activeMessages = compactMsgs;
        activeDiaries = compactDiaries;
        sliceMaxMsgId = compactMsgs.length < msgBatch.messages.length
          ? (compactMsgs.length > 0 ? compactMsgs[compactMsgs.length - 1].id : (meta.last_reflect_msg_id || 0))
          : msgBatch.maxId;
        sliceHasMoreMessages = Boolean(msgBatch.hasMoreMessages || compactMsgs.length < msgBatch.messages.length);
        sliceHasMoreDiaries = Boolean(diaryBatch.hasMoreDiaries || compactDiaries.length < diaryBatch.diaries.length);
        sliceLastDiaryMtimeMs = compactDiaries.length > 0 ? compactDiaries[compactDiaries.length - 1].mtimeMs : diaryCursor.sinceMs;
        sliceLastDiaryFile = compactDiaries.length > 0 ? compactDiaries[compactDiaries.length - 1].fileName : diaryCursor.sinceFile;
        batchSig = makeBatchSig(activeMessages, activeDiaries);
        degradeLevelByAgent.set(agentId, Math.max(1, currentLevel));
        parsed = await executeSlice(activeMessages, activeDiaries, 20, 10);
      }

      const sourceParts = [];
      if (activeMessages.length > 0) {
        const minId = activeMessages[0].id;
        const maxId = activeMessages[activeMessages.length - 1].id;
        sourceParts.push(`msg:${minId}-${maxId}`);
      }
      if (activeDiaries.length > 0) {
        sourceParts.push(`diary:${activeDiaries.map((d) => d.fileName).join(',')}`);
      }
      const batchSourceKey = sourceParts.join('|');
      const summary = String(parsed.summary || '').trim() || '已完成一次静默复盘';
      let applied;
      let proposals;
      let metabolismAutoApplied = 0;

      if (dryRun) {
        ({ applied, proposals } = applyReflectionOutput(store, agentId, parsed, { now, dryRun: true, sourceKey: batchSourceKey }));
        applied.lastDiaryMtimeMs = sliceLastDiaryMtimeMs;
        applied.lastDiaryFile = sliceLastDiaryFile;
        applied.hasMoreDiaries = sliceHasMoreDiaries;
        applied.hasMoreMessages = sliceHasMoreMessages;
      } else {
        // Re-check paused state right before writing so mid-flight pause freezes state immediately.
        if (!force && store.getMeta(agentId)?.paused === 1) {
          return { status: 'skipped', reason: 'paused_mid_flight' };
        }
        const commitReflect = store.db.transaction(() => {
          const out = applyReflectionOutput(store, agentId, parsed, { now, dryRun: false, sourceKey: batchSourceKey });
          out.applied.lastDiaryMtimeMs = sliceLastDiaryMtimeMs;
          out.applied.lastDiaryFile = sliceLastDiaryFile;
          out.applied.hasMoreDiaries = sliceHasMoreDiaries;
          out.applied.hasMoreMessages = sliceHasMoreMessages;
          store.recordReflection({
            agentId,
            triggerReason: reason,
            model: upstream.model || 'custom',
            inputMessages: activeMessages.length,
            inputDiaries: activeDiaries.length,
            applied: out.applied,
            proposalsCreated: out.proposals.length,
            summary,
            status: 'ok',
            lastReflectMsgId: sliceMaxMsgId,
            advanceCursor: true,
            now
          });
          const mtb = runMetabolism(store, agentId, { now, autoApplyLowRisk: true });
          return { ...out, metabolismAutoApplied: mtb.autoApplied.length };
        });
        const committed = commitReflect();
        applied = committed.applied;
        proposals = committed.proposals;
        metabolismAutoApplied = committed.metabolismAutoApplied;
        errorStateByAgent.delete(agentId);
        if (!sliceHasMoreMessages && !sliceHasMoreDiaries) {
          degradeLevelByAgent.delete(agentId);
        }
      }

      return {
        status: 'ok',
        agentId,
        dryRun,
        reason,
        model: upstream.model || 'custom',
        inputMessages: activeMessages.length,
        inputDiaries: activeDiaries.length,
        summary,
        applied,
        metabolismAutoApplied,
        proposalsCreated: proposals.length,
        proposals
      };
    } catch (err) {
      if (!dryRun) {
        if (isOverloadOrTruncateError(err)) {
          degradeLevelByAgent.set(agentId, Math.min(2, currentLevel + 1));
        }
        const prev = errorStateByAgent.get(agentId);
        const sameBatch = prev && prev.batchSig === batchSig;
        const count = sameBatch ? prev.count + 1 : (isHalfOpenProbe ? Math.max(3, (prev?.count || 2) + 1) : 1);
        const backoffMin = Math.min(360, cfg.errorBackoffMinutes * Math.pow(2, Math.min(4, count - 1)));
        const haltedSig = count >= 3 ? batchSig : null;
        const probeCooldownMin = isHalfOpenProbe ? Math.min(360, backoffMin) : 60;
        errorStateByAgent.set(agentId, {
          count,
          backoffUntil: now + backoffMin * MINUTE_MS,
          batchSig,
          haltedSig,
          haltedLatestDiaryMtimeMs: Math.max(diaryBatch.latestMtimeMs || 0, prev?.haltedLatestDiaryMtimeMs || 0),
          firstShortCircuitAt: isHalfOpenProbe ? (prev?.firstShortCircuitAt || now) : null,
          nextProbeAt: isHalfOpenProbe ? now + probeCooldownMin * MINUTE_MS : null
        });
        store.recordReflection({
          agentId,
          triggerReason: reason,
          model: upstream.model || '',
          inputMessages: activeMessages.length,
          inputDiaries: activeDiaries.length,
          status: 'error',
          error: err?.message || '反刍执行失败',
          advanceCursor: false,
          now
        });
      }
      return {
        status: 'error',
        agentId,
        reason,
        error: err?.message || '反刍执行失败'
      };
    } finally {
      runningAgents.delete(agentId);
    }
  }

  async function tick() {
    if (!cfg.enabled) return [];
    tickCounter += 1;
    const windowDays = tickCounter % 12 === 0 ? 30 : 14;
    const now = clock();
    const candidates = cfg.enabledMode === 'none'
      ? []
      : cfg.enabledMode === 'list'
        ? cfg.targetAgents
        : store.listAllKnownAgents([]);
    const results = [];

    for (const agentId of candidates) {
      const meta = store.getMeta(agentId) || store.ensureMeta(agentId, now);
      if (meta.paused === 1) continue;
      if (runningAgents.has(agentId)) continue;
      if (typeof isExternalBusy === 'function' && isExternalBusy(agentId)) continue;
      const lastActualWake = typeof store.getLeisureWakeSummary === 'function'
        ? store.getLeisureWakeSummary(agentId).lastActualWakeAt
        : (meta.last_leisure_wake_at || 0);
      if (lastActualWake > 0 && now - lastActualWake < LEISURE_SETTLE_MS) continue;
      const effectiveCooldownMin = hasPendingBacklog(store, agentId)
        ? Math.min(cfg.cooldownMinutes, Math.max(2, cfg.checkMinutes))
        : cfg.cooldownMinutes;
      if (meta.last_reflect_at > 0 && now - meta.last_reflect_at < effectiveCooldownMin * MINUTE_MS) continue;
      if ((errorStateByAgent.get(agentId)?.backoffUntil || 0) > now) continue;

      const lastKnownTouch = Math.max(
        meta.last_user_at || 0,
        meta.last_reflect_at || 0,
        meta.last_leisure_wake_at || 0,
        meta.last_leisure_activity_at || 0
      );
      const streak = idleStreakByAgent.get(agentId) || 0;
      if (streak >= 3 && lastKnownTouch > 0 && now - lastKnownTouch >= 2 * HOUR_MS && streak % 6 !== 0) {
        idleStreakByAgent.set(agentId, streak + 1);
        continue;
      }

      const effectiveProbeSinceId = Math.max(meta.last_reflect_msg_id || 0, msgScanCursorByAgent.get(agentId) || 0);
      const msgProbe = collectOneRingMessages(resolvedOneRingDir, agentId, {
        sinceId: effectiveProbeSinceId,
        sinceMs: meta.last_reflect_at || 0,
        now,
        limit: 12,
        probeCache: oneRingProbeCache
      });
      if (msgProbe.dbReadOk && msgProbe.messages.length === 0 && msgProbe.maxId > effectiveProbeSinceId) {
        msgScanCursorByAgent.set(agentId, msgProbe.maxId);
      }
      const diaryProbeCursor = getDiaryCursor(store, agentId, meta);
      const diaryProbe = collectRecentDiaries(resolvedDailyNoteRoot, agentId, {
        sinceMs: diaryProbeCursor.sinceMs,
        sinceFile: diaryProbeCursor.sinceFile,
        maxFiles: 1,
        recentWindowDays: windowDays
      });

      const hasNewDiary = diaryProbe.diaries.length > 0 && now - diaryProbe.latestMtimeMs >= DIARY_SETTLE_MS;
      const latestActivity = Math.max(meta.last_user_at || 0, msgProbe.latestMs || 0);
      const hasIdleMessages = msgProbe.messages.length > 0 && latestActivity > 0 && now - latestActivity >= cfg.idleMinutes * MINUTE_MS;

      if (!hasNewDiary && !hasIdleMessages) {
        if (msgProbe.messages.length === 0 && diaryProbe.diaries.length === 0 && !msgProbe.hasMoreMessages && !diaryProbe.hasMoreDiaries) {
          idleStreakByAgent.set(agentId, streak + 1);
        } else {
          idleStreakByAgent.set(agentId, 0);
        }
        continue;
      }
      idleStreakByAgent.set(agentId, 0);
      const triggerReason = hasNewDiary ? 'diary' : 'idle';
      results.push(await reflectAgent(agentId, { reason: triggerReason, force: false, dryRun: false }));
    }
    return results;
  }

  function updateConfig(patch = {}) {
    if (patch.enabled !== undefined) cfg.enabled = Boolean(patch.enabled);
    if (patch.model !== undefined) cfg.model = String(patch.model || '').trim();
    if (patch.targetAgents !== undefined || patch.enabledMode !== undefined) {
      const spec = parseEnabledAgentsSpec(
        patch.targetAgents !== undefined ? patch.targetAgents : cfg.targetAgents,
        patch.enabledMode !== undefined ? patch.enabledMode : cfg.enabledMode
      );
      cfg.enabledMode = spec.mode;
      cfg.targetAgents = spec.agents;
    }
    stop();
    if (cfg.enabled && cfg.enabledMode !== 'none') start();
    return { ...cfg };
  }

  function start() {
    if (!cfg.enabled || cfg.enabledMode === 'none' || timer) return;
    timer = setInterval(() => {
      tick().catch(() => {});
    }, cfg.checkMinutes * MINUTE_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    config: cfg,
    getStatus,
    isEnabled: () => Boolean(cfg.enabled),
    isAgentAllowed: (agentId) => isTargetAllowed(agentId),
    updateConfig,
    notifyActivity,
    reflectAgent,
    tick,
    start,
    stop
  };
}

module.exports = {
  collectOneRingMessages,
  collectRecentDiaries,
  readPersonaExcerpt,
  selectRelevantFactsForReflect,
  selectRelevantExperiencesForReflect,
  buildReflectPrompt,
  parseReflectJson,
  applyReflectionOutput,
  resolveReflectUpstream,
  isLocalBusUrl,
  buildChatCompletionsEndpoint,
  isOverloadOrTruncateError,
  getDiaryCursor,
  createReflector
};
