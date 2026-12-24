'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { HOUR_MS } = require('../core/affect');
const { runMetabolism } = require('./metabolism');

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

function collectOneRingMessages(oneRingDir, agentId, { sinceId = 0, sinceMs = 0, now = Date.now(), limit = 36, probeCache = null } = {}) {
  const result = { messages: [], maxId: sinceId, latestMs: 0 };
  if (!oneRingDir || !agentId) return result;
  const dbPath = path.join(oneRingDir, `${agentId}.db`);
  if (!fs.existsSync(dbPath)) return result;

  const sig = probeCache && sinceId > 0 ? getSqliteFileSignature(dbPath) : '';
  if (probeCache && sinceId > 0 && sig) {
    const cached = probeCache.get(agentId);
    if (cached && cached.sinceId === sinceId && cached.sig === sig) {
      return { messages: [], maxId: sinceId, latestMs: 0, cached: true };
    }
  }

  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    return result;
  }

  let db = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 2000 });
    db.pragma('query_only = ON');

    let rows = [];
    if (sinceId > 0) {
      rows = db.prepare(`
        SELECT id, role, senderName, frontendSource, content, timestamp
        FROM messages
        WHERE id > ? AND role IN ('user', 'assistant')
        ORDER BY id ASC
        LIMIT ?
      `).all(sinceId, Math.max(1, Math.min(100, limit)));
    } else {
      const cutoffMs = sinceMs > 0 ? sinceMs : now - 12 * HOUR_MS;
      const allRecent = db.prepare(`
        SELECT id, role, senderName, frontendSource, content, timestamp
        FROM messages
        WHERE role IN ('user', 'assistant')
        ORDER BY id DESC
        LIMIT ?
      `).all(Math.max(1, Math.min(100, limit)));
      rows = allRecent
        .reverse()
        .filter((r) => parseTimestampMs(r.timestamp) >= cutoffMs);
    }

    for (const row of rows) {
      const id = Number(row.id) || 0;
      if (id > result.maxId) result.maxId = id;
      const tsMs = parseTimestampMs(row.timestamp);
      if (tsMs > result.latestMs) result.latestMs = tsMs;
      const clean = clamp(stripToolBlocks(row.content), 450);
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
  } catch {
    // Non-blocking: missing/busy OneRing DB simply yields no messages.
  } finally {
    try {
      db?.close?.();
    } catch {
      // Ignore close errors.
    }
  }
  if (probeCache && sinceId > 0 && sig) {
    if (result.messages.length === 0) {
      probeCache.set(agentId, { sinceId, sig });
    } else {
      probeCache.delete(agentId);
    }
  }
  return result;
}

function collectRecentDiaries(dailyNoteRoot, agentId, { sinceMs = 0, sinceFile = '', maxFiles = 6, recentWindowDays = 0 } = {}) {
  const result = { diaries: [], latestMtimeMs: 0, lastConsumedMtimeMs: sinceMs, lastConsumedFile: sinceFile, hasMoreDiaries: false };
  if (!dailyNoteRoot || !agentId) return result;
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
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    const picked = entries.slice(0, maxFiles);
    result.hasMoreDiaries = entries.length > picked.length;
    if (picked.length > 0) {
      result.lastConsumedMtimeMs = picked[picked.length - 1].mtimeMs;
      result.lastConsumedFile = picked[picked.length - 1].name;
    }
    for (const item of picked) {
      const content = clamp(fs.readFileSync(item.fullPath, 'utf8'), 1200);
      if (!content) continue;
      result.diaries.push({
        fileName: item.name,
        mtimeMs: item.mtimeMs,
        content
      });
    }
  } catch {
    // Non-blocking.
  }
  return result;
}

function getDiaryCursor(store, agentId, meta) {
  try {
    const logs = store.listReflectionLogs(agentId, 5);
    const latestOk = logs.find((l) => l.status === 'ok');
    if (latestOk?.applied_json) {
      const applied = JSON.parse(latestOk.applied_json);
      if (applied?.hasMoreDiaries === true && Number(applied.lastDiaryMtimeMs) > 0) {
        return {
          sinceMs: Number(applied.lastDiaryMtimeMs),
          sinceFile: String(applied.lastDiaryFile || '')
        };
      }
    }
  } catch {
    // Fall back to last_reflect_at
  }
  return { sinceMs: meta?.last_reflect_at || 0, sinceFile: '' };
}

function readPersonaExcerpt(agentDir, agentId) {
  if (!agentDir || !agentId) return '';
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

function buildReflectPrompt({ agentId, personaExcerpt = '', currentState = {}, messages = [], diaries = [] }) {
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
7. 若已有事实中存在不同 key 但意思重叠/重复的多条记录，可在 mergeFacts 中指定 keepId、dropIds 与 mergedValue 合并精炼（含受保护项时会自动转为待审提案）。
8. 禁止引用不存在的 id；每个数组最多保留最值得的 1~3 条。
9. 尊重「${agentId}」自身的人设底色与表达气质，提炼经验或兴趣苗头时贴合她本人的视角，不要套用千篇一律的通用模板。若新经历再次印证了【当前已有状态】中的某条已有经验（experiences），请将其 id 填入 supportExperienceIds（或 { "id": "...", "note": "本次印证依据" }）累加印证次数，不要换个措辞在 experiences 中重复新建。若新经历明确推翻或使某条已有经验不再适用，可在 retireExperienceIds 中填入其 id。
10. 区分长期稳定偏好与一时状态：凡带有“今天/这会儿/这两天/刚忙完太累”等明显当下情境的临时表达（如“今天太累不想听长解释”），要么仅记入 affects/threads 而不写入 facts，要么写入 facts 时必须设置合理的 temporaryHours（如 12~72 小时自动过期），严禁将偶然情绪或短期状态固化为永久偏好。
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
  "experiences": [{ "scene": "global|casual|technical", "trigger": "触发场景", "guidance": "可复用做法", "note": "依据" }],
  "supportExperienceIds": [],
  "retireExperienceIds": [],
  "milestones": [{ "title": "纪念日标题", "eventDate": "YYYY-MM-DD", "note": "说明", "annual": false }],
  "familyPulse": "",
  "interestProposals": [{ "topic": "兴趣主题", "question": "想琢磨的问题", "reason": "为何值得关注" }],
  "protectedProposals": [{ "category": "boundary|core_identity", "key": "键名", "value": "建议值", "reason": "依据" }]
}`;

  const stateText = JSON.stringify({
    activeAffects: (currentState.affects || []).map((a) => ({ id: a.id, mood: a.mood_label, reason: a.reason })),
    openThreads: (currentState.threads || []).map((t) => ({ id: t.id, title: t.title, summary: t.summary })),
    activeFacts: (currentState.facts || []).slice(0, 35).map((f) => ({ id: f.id, category: f.category, key: f.key, value: f.value, protected: f.protected === 1 })),
    experiences: (currentState.experiences || []).slice(0, 12).map((e) => ({ id: e.id, scene: e.scene, trigger: e.trigger_cue, guidance: e.behavior_guidance, status: e.status })),
    interests: (currentState.interests || []).map((i) => ({ topic: i.topic, status: i.status }))
  }, null, 2);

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
    '请直接输出严格符合上述结构的 JSON。'
  ].filter(Boolean).join('\n\n');

  return { systemPrompt, userPrompt };
}

function parseReflectJson(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) throw new Error('反刍模型返回为空');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  if (candidate.startsWith('[')) {
    try {
      const arr = JSON.parse(candidate);
      if (Array.isArray(arr) && arr.length === 0) {
        return { summary: '暂无明显新变化' };
      }
    } catch {
      // Fall through to object extraction / standard error reporting.
    }
  }
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('反刍模型返回中未找到 JSON 对象');
  }
  const obj = JSON.parse(candidate.slice(start, end + 1));
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('反刍 JSON 顶层必须是对象');
  }
  return obj;
}

function asArray(val, maxLen) {
  if (!Array.isArray(val)) return [];
  return val.slice(0, maxLen);
}

function isDuplicateAffect(existingActive, mood, reason) {
  const nm = norm(mood);
  const nr = norm(reason);
  return existingActive.some((a) => {
    const am = norm(a.mood_label);
    const ar = norm(a.reason);
    if (nm && am && nm === am) return true;
    if (nr && ar && nr.length >= 6 && ar.length >= 6 && (ar.includes(nr) || nr.includes(ar))) return true;
    return false;
  });
}

function applyReflectionOutput(store, agentId, parsed = {}, { now = Date.now(), dryRun = false } = {}) {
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
    if (!mood || isDuplicateAffect(activeAffects, mood, reason)) continue;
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

  // Merge duplicate/overlapping facts across different keys
  for (const item of asArray(parsed.mergeFacts, 2)) {
    const keepId = String(item?.keepId || '').trim();
    const keep = activeFactById.get(keepId);
    if (!keep) continue;
    const dropIds = asArray(item?.dropIds, 4)
      .map((x) => String(x || '').trim())
      .filter((id) => id && id !== keepId && activeFactById.has(id));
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
        agentId,
        category: keep.category,
        key: keep.key,
        value: mergedValue,
        scope: keep.scope,
        source: 'reflector_merge',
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
    if (dryRun) {
      applied.experiences.push({ scene, triggerCue, guidance, dryRun: true });
    } else {
      const row = store.addExperience({
        agentId,
        scene,
        triggerCue,
        guidance,
        evidenceNote: note ? `闲时反刍：${note}` : '闲时反刍自动提炼',
        status: 'trial',
        now
      });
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
        now
      });
      if (res?.experience) {
        existingExpSupport.set(eid, res.experience.support_count);
        applied.supportedExperiences.push({
          id: eid,
          scene: res.experience.scene,
          guidance: res.experience.behavior_guidance,
          supportCount: res.experience.support_count,
          incremented: res.incremented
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

async function defaultHttpCaller({ apiUrl, apiKey, model, systemPrompt, userPrompt, timeoutMs = 60000, localPort = '' }) {
  if (!apiUrl || !apiKey) throw new Error('反刍器未配置上游 API_URL / API_Key（禁止回落本机总线）');
  if (isLocalBusUrl(apiUrl, localPort)) throw new Error('反刍器禁止调用本机 VCP 总线端口，避免循环递归');
  if (!model) throw new Error('反刍器未配置模型（可填 AGENTSOUL_REFLECT_MODEL 或配置 OneRingConfig.json memo.model）');

  const endpoint = buildChatCompletionsEndpoint(apiUrl);
  const { default: fetch } = await import('node-fetch');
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
        max_tokens: 3200,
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
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('反刍器上游返回空内容');
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

function createReflector({
  store,
  clock = Date.now,
  projectRoot = path.resolve(__dirname, '..', '..', '..'),
  oneRingDir = null,
  dailyNoteRoot = null,
  agentDir = null,
  config = {},
  llmCaller = null,
  isExternalBusy = null
} = {}) {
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
    timeoutMs: Math.max(5000, Number(config.timeoutMs) || 60000),
    targetAgents: Array.isArray(config.targetAgents) ? config.targetAgents : []
  };

  const runningAgents = new Set();
  const oneRingProbeCache = new Map();
  const idleStreakByAgent = new Map();
  const errorBackoffUntilByAgent = new Map();
  let tickCounter = 0;
  let upstreamCache = { key: '', value: null, expiresAt: 0 };
  let timer = null;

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
    const meta = store.ensureMeta(agentId, now);
    if (meta.paused === 1 && !force) {
      return { status: 'skipped', reason: 'paused' };
    }
    if (!force && typeof isExternalBusy === 'function' && isExternalBusy(agentId)) {
      return { status: 'skipped', reason: 'leisure_running' };
    }
    if (!force && meta.last_leisure_wake_at > 0 && now - meta.last_leisure_wake_at < LEISURE_SETTLE_MS) {
      return { status: 'skipped', reason: 'leisure_settling' };
    }
    if (!force && meta.last_reflect_at > 0 && now - meta.last_reflect_at < cfg.cooldownMinutes * MINUTE_MS) {
      return { status: 'skipped', reason: 'cooldown' };
    }
    const backoffUntil = errorBackoffUntilByAgent.get(agentId) || 0;
    if (!force && backoffUntil > now) {
      return { status: 'skipped', reason: 'error_backoff' };
    }

    const msgBatch = collectOneRingMessages(resolvedOneRingDir, agentId, {
      sinceId: meta.last_reflect_msg_id || 0,
      sinceMs: meta.last_reflect_at || 0,
      now,
      probeCache: force ? null : oneRingProbeCache
    });
    const diaryCursor = getDiaryCursor(store, agentId, meta);
    const diaryBatch = collectRecentDiaries(resolvedDailyNoteRoot, agentId, {
      sinceMs: diaryCursor.sinceMs,
      sinceFile: diaryCursor.sinceFile,
      recentWindowDays: force ? 0 : 14
    });

    if (msgBatch.messages.length === 0 && diaryBatch.diaries.length === 0) {
      return { status: 'skipped', reason: 'no_new_input', inputMessages: 0, inputDiaries: 0 };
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
      const personaExcerpt = readPersonaExcerpt(resolvedAgentDir, agentId);
      const { systemPrompt, userPrompt } = buildReflectPrompt({
        agentId,
        personaExcerpt,
        currentState,
        messages: msgBatch.messages,
        diaries: diaryBatch.diaries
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

      const parsed = parseReflectJson(rawOutput);
      const summary = String(parsed.summary || '').trim() || '已完成一次静默复盘';
      let applied;
      let proposals;
      let metabolismAutoApplied = 0;

      if (dryRun) {
        ({ applied, proposals } = applyReflectionOutput(store, agentId, parsed, { now, dryRun: true }));
        applied.lastDiaryMtimeMs = diaryBatch.lastConsumedMtimeMs;
        applied.lastDiaryFile = diaryBatch.lastConsumedFile;
        applied.hasMoreDiaries = diaryBatch.hasMoreDiaries;
      } else {
        const commitReflect = store.db.transaction(() => {
          const out = applyReflectionOutput(store, agentId, parsed, { now, dryRun: false });
          out.applied.lastDiaryMtimeMs = diaryBatch.lastConsumedMtimeMs;
          out.applied.lastDiaryFile = diaryBatch.lastConsumedFile;
          out.applied.hasMoreDiaries = diaryBatch.hasMoreDiaries;
          store.recordReflection({
            agentId,
            triggerReason: reason,
            model: upstream.model || 'custom',
            inputMessages: msgBatch.messages.length,
            inputDiaries: diaryBatch.diaries.length,
            applied: out.applied,
            proposalsCreated: out.proposals.length,
            summary,
            status: 'ok',
            lastReflectMsgId: msgBatch.maxId,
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
        errorBackoffUntilByAgent.delete(agentId);
      }

      return {
        status: 'ok',
        agentId,
        dryRun,
        reason,
        model: upstream.model || 'custom',
        inputMessages: msgBatch.messages.length,
        inputDiaries: diaryBatch.diaries.length,
        summary,
        applied,
        metabolismAutoApplied,
        proposalsCreated: proposals.length,
        proposals
      };
    } catch (err) {
      if (!dryRun) {
        errorBackoffUntilByAgent.set(agentId, now + cfg.errorBackoffMinutes * MINUTE_MS);
        store.recordReflection({
          agentId,
          triggerReason: reason,
          model: upstream.model || '',
          inputMessages: msgBatch.messages.length,
          inputDiaries: diaryBatch.diaries.length,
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
    const windowDays = tickCounter % 12 === 0 ? 0 : 14;
    const now = clock();
    const candidates = cfg.targetAgents.length > 0 ? cfg.targetAgents : store.listAllKnownAgents([]);
    const results = [];

    for (const agentId of candidates) {
      const meta = store.getMeta(agentId) || store.ensureMeta(agentId, now);
      if (meta.paused === 1) continue;
      if (runningAgents.has(agentId)) continue;
      if (typeof isExternalBusy === 'function' && isExternalBusy(agentId)) continue;
      if (meta.last_leisure_wake_at > 0 && now - meta.last_leisure_wake_at < LEISURE_SETTLE_MS) continue;
      if (meta.last_reflect_at > 0 && now - meta.last_reflect_at < cfg.cooldownMinutes * MINUTE_MS) continue;
      if ((errorBackoffUntilByAgent.get(agentId) || 0) > now) continue;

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

      const msgProbe = collectOneRingMessages(resolvedOneRingDir, agentId, {
        sinceId: meta.last_reflect_msg_id || 0,
        sinceMs: meta.last_reflect_at || 0,
        now,
        limit: 12,
        probeCache: oneRingProbeCache
      });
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
        if (msgProbe.messages.length === 0 && diaryProbe.diaries.length === 0) {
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

  function start() {
    if (!cfg.enabled || timer) return;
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
  buildReflectPrompt,
  parseReflectJson,
  applyReflectionOutput,
  resolveReflectUpstream,
  isLocalBusUrl,
  buildChatCompletionsEndpoint,
  createReflector
};
