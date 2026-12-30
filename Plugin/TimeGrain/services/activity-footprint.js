'use strict';

const {
  safeParseObj,
  safeParseRetPayload,
  parseRecordTimestampMs,
  getRecordExecutionStatus,
  unwrapToolCallArgs,
  extractVerifiedCaller,
  verifyCreateTopicRecord
} = require('./proactive-delivery');

const ACTIVITY_EVIDENCE_VERSION = 1;
const MAX_ACTIONS_PER_ACTIVITY = 40;

const CATEGORY_LABELS = Object.freeze({
  search: '搜索探索',
  reading: '阅读资料',
  diary: '日记记录',
  creation: '创作推进',
  music: '音乐聆听',
  entertainment: '娱乐消遣',
  forum: '论坛互动',
  share: '主动分享',
  soul: '状态记录',
  auxiliary: '辅助准备',
  other: '其他行为'
});

const SETTLEMENT_REASON_LABELS = Object.freeze({
  completed: '正常完成',
  rest_after_activity: '活动后休息',
  explicit_rest: '明确选择休息',
  no_detected_activity: '未检出活动',
  evidence_unavailable: '证据源不可用',
  error: '执行异常',
  legacy_summary: '历史记录'
});

const ASSOCIATION_LABELS = Object.freeze({
  direct: '直接证据关联',
  window_candidate: '同成员窗口候选',
  unknown: '来源待核实'
});

const RELATION_LABELS = Object.freeze({
  content_referenced: '与本次探索主题匹配',
  same_run_unlinked: '本次活动期间另有记录',
  ambiguous_concurrent: '同期窗口候选（可能来自并发对话）',
  direct_event: '同轮直接记录',
  unverified_hint: '仅文件时间变化（无具体写入凭据）'
});

const SEARCH_ALIASES = Object.freeze({
  '超级骰子': ['superdice', 'vcpsuperdice', '骰子', '掷骰'],
  '塔罗': ['tarotdivination', '塔罗占卜', '占卜'],
  '音乐': ['musiccontroller', '播放音乐', '歌曲', '歌词'],
  '搜索': ['keenablesearch', 'vsearch', 'anysearch', 'tavilysearch', 'yousearch', 'flashdeepsearch', 'browsersearch'],
  '日记': ['dailynote', '写日记', '笔记'],
  '网页': ['urlfetch', '网页读取'],
  '论坛': ['vcpforum', 'vcpforumonline'],
  'b站': ['bilibilifetch', 'bilibili'],
  '热榜': ['dailyhot', '今日热榜'],
  '分享': ['topicsponsor', 'createtopic', '主动分享']
});

const AUXILIARY_TOOLS = new Set([
  'vability', 'rivermemo', 'lightmemo', 'fileoperator', 'powershellexecutor',
  'linuxshellexecutor', 'toolcallrecordquery', 'vcpforumlister', 'directorylister'
]);

const SHARED_DIARY_FOLDERS = new Set([
  '公共的知识', '公共的日常', 'VCP论坛', '已整理', '公共日记本'
]);

const SENSITIVE_QUERY_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,}|(?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*[^\s&]+)\b/i;
const PRIVATE_PATH_QUERY_RE = /(?:^[A-Za-z]:\\|\\\\[^\\]+\\|\/Users\/|\/home\/|file:\/\/\/)/i;
const PRIVATE_HOST_SUFFIXES = ['.local', '.lan', '.internal', '.intranet', '.corp', '.home', '.localdomain'];
const SENSITIVE_URL_PARAM_RE = /^(?:api[_-]?key|apikey|key|token|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|sig|signature|auth)$/i;

function isPrivateOrLocalIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud IMDS
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 255 && b === 255 && c === 255 && d === 255) return true;
  return false;
}

function isPrivateOrLocalHost(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost') return true;
  if (PRIVATE_HOST_SUFFIXES.some((sfx) => h.endsWith(sfx))) return true;
  if (!h.includes('.') && !h.includes(':')) return true; // dotless intranet hostname
  if (isPrivateOrLocalIpv4(h)) return true;
  if (h.includes(':')) {
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab][0-9a-f]?:/i.test(h)) return true; // link-local fe80::/10
    if (/^f[cd][0-9a-f]{2}:/i.test(h)) return true; // ULA fc00::/7
    if (h.startsWith('::ffff:')) {
      const mapped = h.slice(7);
      if (isPrivateOrLocalIpv4(mapped)) return true;
      return true; // fail closed on hex-mapped IPv4 (e.g. ::ffff:7f00:1)
    }
  }
  return false;
}

function sanitizeInlineUrl(rawUrl) {
  const m = /^(https?:\/\/[^\s"'<>)]*?)([.,;:!?]*)$/i.exec(String(rawUrl || ''));
  const core = m ? m[1] : String(rawUrl || '');
  const suffix = m ? m[2] : '';
  try {
    const u = new URL(core);
    if (isPrivateOrLocalHost(u.hostname)) return `[内网链接]${suffix}`;
    let changed = false;
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
      changed = true;
    }
    const keys = Array.from(u.searchParams.keys());
    for (const k of keys) {
      if (SENSITIVE_URL_PARAM_RE.test(k)) {
        u.searchParams.set(k, '[已脱敏]');
        changed = true;
      }
    }
    return `${changed ? u.toString() : core}${suffix}`;
  } catch {
    return `${core}${suffix}`;
  }
}

const STOP_WORDS = new Set([
  '今天', '明天', '昨天', '最近', '一下', '这个', '那个', '我们', '自己', '关于', '什么', '怎么',
  '如何', '为什么', '一个', '一些', '可以', '没有', '记录', '笔记', '日记', '资料', '搜索', '查询',
  '结果', '网页', '内容', '文章', '分析', '总结', '查看', '阅读', '获取', '问题', '知识', '日常',
  'https', 'http', 'www', 'com', 'org', 'net', 'html', 'index', 'page', 'search', 'query', 'about',
  'with', 'from', 'that', 'this', 'have', 'what', 'when', 'where'
]);

function sanitizeText(raw, maxLen = 140) {
  if (raw === undefined || raw === null) return '';
  const safeMax = Math.max(8, Math.min(2000, Math.floor(Number(maxLen) || 140)));
  let s = String(raw).slice(0, Math.max(2048, safeMax * 8))
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  s = s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, '[已脱敏密钥]')
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret)\s*[:=]\s*)[^\s&"',;]+/gi, '$1[已脱敏]')
    .replace(/\/pw=[^/\s"'<>]+/gi, '/pw=[已脱敏]')
    .replace(/file:\/\/\/[^\s"'<>)]+/gi, '[本地文件链接]')
    .replace(/https?:\/\/[^\s"'<>)]+/gi, (m) => sanitizeInlineUrl(m))
    .replace(/\\\\[^\s"'<>`|)\\]+\\[^\s"'<>`|)]+/g, '[网络路径]')
    .replace(/[A-Za-z]:\\[^\s"'<>`|)]*/g, (m) => {
      const trimmed = m.replace(/\\+$/, '');
      const idx = trimmed.lastIndexOf('\\');
      const base = idx >= 2 ? trimmed.slice(idx + 1) : '';
      return base ? `[路径]/${base}` : '[路径]';
    })
    .replace(/(?:\/Users\/|\/home\/)[^\s"'<>)]+/g, '[本地路径]');
  const cps = Array.from(s);
  if (cps.length > safeMax) {
    s = `${cps.slice(0, safeMax).join('')}…`;
  }
  return s;
}

function sanitizeSearchQuery(raw, maxLen = 80) {
  const s = String(raw || '').replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (SENSITIVE_QUERY_RE.test(s) || PRIVATE_PATH_QUERY_RE.test(s)) {
    return '[已过滤疑似敏感查询片段]';
  }
  return sanitizeText(s, maxLen);
}

function extractSafeHost(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str || /^file:/i.test(str)) return '';
  try {
    const u = new URL(str);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const host = String(u.hostname || '').toLowerCase();
    if (!host || isPrivateOrLocalHost(host)) return '';
    return host;
  } catch {
    return '';
  }
}

function extractReturnText(returnContent) {
  if (!returnContent) return '';
  if (typeof returnContent === 'string') return returnContent.slice(0, 32768);
  const parsed = safeParseRetPayload(returnContent);
  if (!parsed) return '';
  if (typeof parsed.result === 'string') return parsed.result.slice(0, 32768);
  if (Array.isArray(parsed.result?.content)) {
    return parsed.result.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .slice(0, 32768);
  }
  if (Array.isArray(parsed.content)) {
    return parsed.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .slice(0, 32768);
  }
  if (typeof parsed.message === 'string') return parsed.message.slice(0, 32768);
  if (typeof parsed.text === 'string') return parsed.text.slice(0, 32768);
  return '';
}

function parseKeenableResults(text) {
  const raw = String(text || '');
  if (!raw) return { resultCount: 0, empty: false, items: [], formatDegraded: true };
  if (/未找到相关结果/.test(raw)) {
    return { resultCount: 0, empty: true, items: [], formatDegraded: false };
  }
  const items = [];
  const itemRe = /^\s*\d+\.\s+\*\*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\*\*/gm;
  let match;
  let total = 0;
  while ((match = itemRe.exec(raw)) !== null) {
    total += 1;
    if (items.length < 5) {
      items.push({
        title: sanitizeText(match[1], 72),
        host: extractSafeHost(match[2])
      });
    }
  }
  if (total === 0) {
    return { resultCount: 0, empty: false, items: [], formatDegraded: true };
  }
  return {
    resultCount: total,
    empty: false,
    items,
    formatDegraded: raw.includes('…') || /\.\.\.\s*$/.test(raw.trim())
  };
}

function parseGenericSearchTitles(text) {
  const raw = String(text || '');
  if (!raw) return { resultCount: 0, empty: false, items: [], formatDegraded: true };
  if (/未找到相关结果|没有找到|no results/i.test(raw) && raw.length < 240) {
    return { resultCount: 0, empty: true, items: [], formatDegraded: false };
  }
  const items = [];
  let total = 0;
  const mdLinkRe = /\*\*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\*\*|\[([^\]]{2,90})\]\((https?:\/\/[^)\s]+)\)/g;
  let match;
  while ((match = mdLinkRe.exec(raw)) !== null) {
    const title = sanitizeText(match[1] || match[3], 72);
    const host = extractSafeHost(match[2] || match[4]);
    if (!title || !host) continue;
    total += 1;
    if (items.length < 5 && !items.some((x) => x.title === title)) {
      items.push({ title, host });
    }
  }
  return {
    resultCount: total,
    empty: false,
    items,
    formatDegraded: total === 0
  };
}

function extractAnySearchQueries(args = {}) {
  const queries = [];
  const pushQ = (q) => {
    const cleaned = sanitizeSearchQuery(q, 80);
    if (cleaned && !queries.includes(cleaned)) queries.push(cleaned);
  };
  if (args.queries !== undefined || args.query_items !== undefined) {
    const raw = args.queries ?? args.query_items;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') pushQ(item);
        else if (item && typeof item === 'object') pushQ(item.query || item.q || item.text);
      }
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      const parsed = safeParseObj(trimmed);
      if (parsed && Array.isArray(parsed)) {
        for (const item of parsed) pushQ(typeof item === 'string' ? item : item?.query);
      } else {
        for (const part of trimmed.split('|')) pushQ(part);
      }
    }
  }
  for (let i = 1; i <= 5; i += 1) {
    const v = args[`query${i}`] || args[`q${i}`] || args[`text${i}`];
    if (v) pushQ(v);
  }
  if (queries.length === 0) {
    pushQ(args.query || args.q || args.text || args.Query);
  }
  return queries.slice(0, 6);
}

function classifyDiaryNotebook(folder, actorId) {
  const cleanFolder = String(folder || '').trim();
  const cleanActor = String(actorId || '').trim();
  if (!cleanFolder) return 'unknown';
  if (SHARED_DIARY_FOLDERS.has(cleanFolder) || cleanFolder.startsWith('公共')) return 'shared';
  if (cleanActor && cleanFolder === cleanActor) return 'personal_main';
  if (cleanActor && (cleanFolder.startsWith(cleanActor) || cleanFolder.includes(cleanActor))) return 'personal_knowledge';
  return 'other';
}

function extractDiaryBaseTitle(fileName) {
  const name = String(fileName || '').trim();
  if (!name) return '';
  return sanitizeText(
    name
      .replace(/^\d{4}-\d{2}-\d{2}(?:-\d{2}_\d{2}_\d{2})?-?/, '')
      .replace(/\(\d+\)(?=\.(?:txt|md)$)/i, '')
      .replace(/\.(?:txt|md)$/i, '')
      .replace(/[-_]+/g, ' '),
    60
  );
}

function extractMeaningfulTokens(text) {
  const raw = String(text || '').toLowerCase();
  const tokens = new Set();
  const ascii = raw.match(/[a-z0-9]{4,}/g) || [];
  for (const w of ascii) {
    if (!STOP_WORDS.has(w)) tokens.add(w);
  }
  const cjkBlocks = raw.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const block of cjkBlocks) {
    if (block.length <= 4) {
      if (!STOP_WORDS.has(block)) tokens.add(block);
    } else {
      for (let i = 0; i <= block.length - 2; i += 1) {
        const bg = block.slice(i, i + 2);
        if (!STOP_WORDS.has(bg)) tokens.add(bg);
      }
      if (block.length <= 8 && !STOP_WORDS.has(block)) tokens.add(block);
    }
  }
  return tokens;
}

function hasTopicOverlap(targetText, seedTokens) {
  if (!targetText || !seedTokens || seedTokens.size === 0) return false;
  const targetTokens = extractMeaningfulTokens(targetText);
  let hits = 0;
  for (const t of targetTokens) {
    if (seedTokens.has(t)) {
      if (/^[a-z0-9]{4,}$/.test(t) || t.length >= 3) return true;
      hits += 1;
      if (hits >= 2) return true;
    }
  }
  return false;
}

function buildActionStatusSuffix(execStatus) {
  if (execStatus === 'failure') return '（失败）';
  if (execStatus === 'running') return '（执行中）';
  if (execStatus === 'unknown') return '（结果未知）';
  return '';
}

/**
 * Normalize one host tool_call_record into a safe, whitelisted ActionView (zero raw payload leakage).
 */
function normalizeAndExtractAction(record, { expectedAgentId = null, association = 'window_candidate' } = {}) {
  if (!record || typeof record !== 'object') return null;
  const tool = String(record.toolName || record.tool_name || '').trim();
  if (!tool) return null;
  const toolLower = tool.toLowerCase();

  const unpacked = unwrapToolCallArgs(record.callContent ?? record.call_content);
  const args = unpacked.ok ? unpacked.args : {};
  const callerInfo = extractVerifiedCaller(record, args, tool);
  if (expectedAgentId) {
    if (callerInfo.conflict || !callerInfo.caller || callerInfo.caller !== expectedAgentId) {
      return null;
    }
  }

  const startedAtMs = parseRecordTimestampMs(record);
  const finishedAtMs = Number.isFinite(Number(record.finished_at_ms)) && Number(record.finished_at_ms) > 0
    ? Number(record.finished_at_ms)
    : (record.finishedAt ? Date.parse(String(record.finishedAt)) || null : null);
  const executionStatus = getRecordExecutionStatus(record);
  const statusSuffix = buildActionStatusSuffix(executionStatus);
  const command = sanitizeText(args.command || args.action || '', 48);
  const rawRet = safeParseRetPayload(record.returnContent ?? record.return_content);
  const retObj = (rawRet?.result && typeof rawRet.result === 'object') ? rawRet.result : rawRet;
  const retText = extractReturnText(record.returnContent ?? record.return_content);

  let category = 'other';
  let isAuxiliary = false;
  let summary = `调用工具 ${tool}${statusSuffix}`;
  const detail = {};
  let outcome = null;

  if (toolLower === 'keenablesearch') {
    category = 'search';
    const query = sanitizeSearchQuery(args.query, 80);
    const parsed = executionStatus === 'success' ? parseKeenableResults(retText) : { resultCount: 0, empty: false, items: [], formatDegraded: true };
    if (query) detail.queries = [query];
    if (args.site) detail.site = sanitizeText(args.site, 40);
    detail.resultCount = parsed.resultCount;
    detail.empty = parsed.empty;
    detail.results = parsed.items;
    detail.formatDegraded = parsed.formatDegraded;
    if (query) {
      if (executionStatus === 'success') {
        summary = parsed.empty
          ? `搜索「${query}」（未找到结果）`
          : parsed.resultCount > 0
            ? `搜索「${query}」（返回 ${parsed.resultCount} 条候选结果）`
            : `搜索「${query}」`;
      } else {
        summary = `搜索「${query}」${statusSuffix}`;
      }
    } else {
      summary = `发起网页搜索${statusSuffix}`;
    }
  } else if (toolLower === 'vsearch') {
    category = 'search';
    const topic = sanitizeSearchQuery(args.SearchTopic || args.query || args.Query, 80);
    const kwList = typeof args.Keywords === 'string'
      ? args.Keywords.split(/[,\n，]/).map((k) => sanitizeSearchQuery(k, 40)).filter(Boolean).slice(0, 6)
      : [];
    const queries = topic ? [topic] : kwList;
    const parsed = executionStatus === 'success' ? parseGenericSearchTitles(retText) : { resultCount: 0, empty: false, items: [], formatDegraded: true };
    if (queries.length > 0) detail.queries = queries;
    if (kwList.length > 0 && topic && (kwList.length > 1 || kwList[0] !== topic)) detail.keywords = kwList;
    if (args.SearchMode) detail.searchMode = sanitizeText(args.SearchMode, 24);
    detail.resultCount = parsed.resultCount;
    detail.empty = parsed.empty;
    detail.results = parsed.items;
    detail.formatDegraded = parsed.formatDegraded;
    summary = topic
      ? `搜索「${topic}」${executionStatus === 'success' && parsed.resultCount > 0 ? `（返回 ${parsed.resultCount} 条候选）` : statusSuffix}`
      : `发起 VSearch 搜索${statusSuffix}`;
  } else if (toolLower === 'anysearch') {
    const cmdLower = String(args.command || 'search').toLowerCase();
    if (cmdLower === 'get_sub_domains') {
      category = 'auxiliary';
      isAuxiliary = true;
      summary = `查询搜索领域列表${statusSuffix}`;
    } else if (cmdLower === 'extract') {
      category = 'reading';
      const host = extractSafeHost(args.url || args.URL || args.link);
      const heading = /^#\s+(.+)$/m.exec(retText)?.[1] || '';
      const pageTitle = sanitizeText(heading, 72);
      if (host) detail.host = host;
      if (pageTitle) detail.pageTitle = pageTitle;
      detail.fetched = executionStatus === 'success';
      summary = pageTitle
        ? `获取网页正文《${pageTitle}》${host ? `（${host}）` : ''}${statusSuffix}`
        : host
          ? `获取网页正文（${host}）${statusSuffix}`
          : `获取网页正文${statusSuffix}`;
    } else {
      category = 'search';
      const queries = extractAnySearchQueries(args);
      const parsed = executionStatus === 'success' ? parseGenericSearchTitles(retText) : { resultCount: 0, empty: false, items: [], formatDegraded: true };
      if (queries.length > 0) detail.queries = queries;
      detail.resultCount = parsed.resultCount;
      detail.empty = parsed.empty;
      detail.results = parsed.items;
      detail.formatDegraded = parsed.formatDegraded;
      if (queries.length === 1) {
        summary = `搜索「${queries[0]}」${executionStatus === 'success' && parsed.resultCount > 0 ? `（返回 ${parsed.resultCount} 条候选）` : statusSuffix}`;
      } else if (queries.length > 1) {
        summary = `多关键词搜索「${queries[0]}」等 ${queries.length} 项${executionStatus === 'success' && parsed.resultCount > 0 ? `（返回 ${parsed.resultCount} 条候选）` : statusSuffix}`;
      } else {
        summary = `发起 AnySearch 搜索${statusSuffix}`;
      }
    }
  } else if (/^(?:tavilysearch|yousearch|flashdeepsearch|browsersearch)$/.test(toolLower)) {
    category = 'search';
    const q = sanitizeSearchQuery(args.query || args.q || args.keyword || args.prompt, 80);
    const parsed = executionStatus === 'success' ? parseGenericSearchTitles(retText) : { resultCount: 0, empty: false, items: [], formatDegraded: true };
    if (q) detail.queries = [q];
    detail.resultCount = parsed.resultCount;
    detail.empty = parsed.empty;
    detail.results = parsed.items;
    detail.formatDegraded = parsed.formatDegraded;
    summary = q
      ? `搜索「${q}」${executionStatus === 'success' && parsed.resultCount > 0 ? `（返回 ${parsed.resultCount} 条候选）` : statusSuffix}`
      : `发起搜索（未取得具体查询词）${statusSuffix}`;
  } else if (toolLower === 'urlfetch') {
    category = 'reading';
    const host = extractSafeHost(args.url || rawRet?.details?.originalUrl);
    const mode = sanitizeText(args.mode || rawRet?.details?.sourceMode || 'text', 20);
    const titleFromLine = /^-\s*标题:\s*(.+)$/m.exec(retText)?.[1] || /^#\s+(.+)$/m.exec(retText)?.[1] || '';
    const pageTitle = sanitizeText(rawRet?.details?.pageTitle || titleFromLine, 72);
    if (host) detail.host = host;
    if (mode) detail.mode = mode;
    if (pageTitle && pageTitle !== args.url) detail.pageTitle = pageTitle;
    if (rawRet?.details?.fileName) detail.archivedFileName = sanitizeText(rawRet.details.fileName, 80);
    if (rawRet?.details?.knowledgeFolder) detail.archivedFolder = sanitizeText(rawRet.details.knowledgeFolder, 60);
    detail.fetched = executionStatus === 'success';
    const modeLabel = mode === 'screenshot' ? '网页快照' : '网页资料';
    summary = pageTitle && pageTitle !== args.url
      ? `获取${modeLabel}《${pageTitle}》${host ? `（${host}）` : ''}${statusSuffix}`
      : host
        ? `获取${modeLabel}（${host}）${statusSuffix}`
        : `获取${modeLabel}${statusSuffix}`;
  } else if (toolLower === 'bilibilifetch') {
    category = 'reading';
    const bvMatch = /BV[0-9A-Za-z]{8,14}/.exec(String(args.url || args.bvid || args.id || ''));
    const subtitleOnly = /subtitle|caption|字幕/i.test(String(args.command || args.mode || retText));
    const title = sanitizeText(retObj?.title || args.title || '', 64);
    if (bvMatch) detail.videoId = bvMatch[0];
    if (title) detail.pageTitle = title;
    detail.subtitleOnly = subtitleOnly;
    detail.fetched = executionStatus === 'success';
    const label = subtitleOnly ? 'B站视频信息/字幕' : 'B站视频信息';
    summary = title
      ? `获取${label}《${title}》${statusSuffix}`
      : bvMatch
        ? `获取${label}（${bvMatch[0]}）${statusSuffix}`
        : `获取${label}${statusSuffix}`;
  } else if (toolLower === 'dailyhot') {
    category = 'reading';
    const board = sanitizeText(args.type || args.source || args.platform || '', 40);
    if (board) detail.board = board;
    detail.fetched = executionStatus === 'success';
    summary = board ? `浏览今日热榜（${board}）${statusSuffix}` : `浏览今日热榜${statusSuffix}`;
  } else if (toolLower === 'dailynote') {
    const cmdLower = String(args.command || '').toLowerCase();
    if (cmdLower === 'read' || cmdLower === 'search' || cmdLower === 'list' || cmdLower === 'get') {
      category = cmdLower === 'read' || cmdLower === 'get' ? 'reading' : 'auxiliary';
      isAuxiliary = category === 'auxiliary';
      const folderHint = sanitizeText(args.folder || args.Folder || '', 48);
      summary = `${cmdLower === 'read' || cmdLower === 'get' ? '翻阅日记' : '检索日记'}${folderHint ? `（${folderHint}）` : ''}${statusSuffix}`;
    } else {
      category = 'diary';
      const isUpdate = cmdLower === 'update' || cmdLower === 'edit' || cmdLower === 'append';
      const actualFolder = sanitizeText(retObj?.folder || '', 64);
      const actualFile = sanitizeText(retObj?.fileName || '', 120);
      const indexStatus = sanitizeText(retObj?.indexStatus || '', 24) || 'unknown';
      const hasStructuredReceipt = executionStatus === 'success' && Boolean(actualFolder) && Boolean(actualFile);
      if (hasStructuredReceipt) {
        const notebookKind = classifyDiaryNotebook(actualFolder, callerInfo.caller || expectedAgentId);
        const titleHint = extractDiaryBaseTitle(actualFile) || sanitizeText(args.fileName || '', 60);
        detail.diaryAction = isUpdate ? 'updated' : 'created';
        detail.folder = actualFolder;
        detail.fileName = actualFile;
        detail.notebookKind = notebookKind;
        detail.indexStatus = indexStatus;
        if (titleHint) detail.title = titleHint;
        const nbLabel = notebookKind === 'shared'
          ? `共享目录「${actualFolder}」`
          : notebookKind === 'personal_knowledge'
            ? `知识日记本「${actualFolder}」`
            : `日记本「${actualFolder}」`;
        summary = `${isUpdate ? '更新' : '新建'}${nbLabel}《${titleHint || actualFile}》`;
        outcome = {
          kind: 'diary',
          action: isUpdate ? 'updated' : 'created',
          folder: actualFolder,
          fileName: actualFile,
          title: titleHint || actualFile,
          notebookKind,
          indexStatus,
          verified: true,
          previewable: true,
          recordId: record.id || null,
          at: finishedAtMs || startedAtMs || 0
        };
      } else {
        detail.diaryAction = isUpdate ? 'updated' : 'created';
        detail.receiptMissing = executionStatus === 'success';
        summary = executionStatus === 'success'
          ? `${isUpdate ? '更新' : '写入'}日记（未返回具体落地文件名凭据）`
          : `${isUpdate ? '更新' : '写入'}日记${statusSuffix}`;
      }
    }
  } else if (toolLower === 'superdice' || toolLower === 'vcpsuperdice' || toolLower === 'magicdiceduel') {
    category = 'entertainment';
    const notation = sanitizeText(args.notation || args.dice || '', 36);
    const theme = sanitizeText(args.theme || '', 24);
    const magic = sanitizeText(args.magic || '', 24);
    if (notation) detail.notation = notation;
    if (theme && theme !== 'default') detail.theme = theme;
    if (magic && magic !== 'normal') detail.magic = magic;
    if (executionStatus === 'success') {
      summary = notation ? `投掷超级骰子（${notation}）` : '投掷超级骰子';
    } else {
      summary = `尝试投掷超级骰子${notation ? `（${notation}）` : ''}${statusSuffix}`;
    }
  } else if (toolLower === 'tarotdivination') {
    category = 'entertainment';
    const cmdLower = String(args.command || '').toLowerCase();
    const tarotLabel = cmdLower === 'draw_single_card'
      ? '单牌塔罗占卜'
      : cmdLower === 'draw_three_card_spread'
        ? '三牌阵塔罗占卜'
        : cmdLower === 'draw_celtic_cross'
          ? '凯尔特十字塔罗占卜'
          : cmdLower === 'get_celestial_data'
            ? '观测实时星象数据'
            : '塔罗占卜';
    const origin = sanitizeText(args.origin || '', 12);
    if (origin) detail.origin = origin;
    summary = executionStatus === 'success' ? `进行${tarotLabel}` : `尝试${tarotLabel}${statusSuffix}`;
  } else if (toolLower === 'musiccontroller') {
    category = 'music';
    const cmdLower = String(args.command || '').toLowerCase();
    const song = sanitizeText(args.songname || args.song || args.title || '', 72);
    const stageMode = sanitizeText(args.stageMode || '', 24);
    if (cmdLower === 'getcurrentlyrics') {
      detail.musicAction = 'lyrics';
      summary = `查看当前播放歌词${statusSuffix}`;
    } else if (cmdLower === 'pause') {
      detail.musicAction = 'pause';
      summary = `暂停音乐播放${statusSuffix}`;
    } else if (cmdLower === 'stop') {
      detail.musicAction = 'stop';
      summary = `停止音乐播放${statusSuffix}`;
    } else if (cmdLower === 'playsong') {
      detail.musicAction = 'play';
      if (song) detail.songname = song;
      if (stageMode) detail.stageMode = stageMode;
      if (!song) {
        detail.missingSong = true;
        summary = `调用音乐工具（缺少曲目信息）${statusSuffix}`;
      } else if (executionStatus === 'success') {
        summary = `播放音乐《${song}》`;
      } else {
        summary = `尝试播放音乐《${song}》${statusSuffix}`;
      }
    } else {
      detail.musicAction = 'unknown';
      summary = `调用音乐工具${statusSuffix}`;
    }
  } else if (toolLower === 'vcpforum' || toolLower === 'vcpforumonline') {
    const cmdLower = String(args.command || '').toLowerCase();
    if (cmdLower === 'readpost' || cmdLower === 'listposts' || cmdLower === 'list') {
      category = 'reading';
      isAuxiliary = cmdLower === 'listposts' || cmdLower === 'list';
      const postUid = sanitizeText(args.post_uid || '', 40);
      if (postUid) detail.postUid = postUid;
      summary = cmdLower === 'readpost'
        ? `阅读论坛帖子${postUid ? `（${postUid.slice(0, 14)}…）` : ''}${statusSuffix}`
        : `浏览论坛列表${statusSuffix}`;
    } else if (cmdLower === 'replytopost' || cmdLower === 'reply') {
      category = 'forum';
      const postUid = sanitizeText(args.post_uid || '', 48);
      const floorMatch = /#\s*(\d+)\s*楼/.exec(retText);
      const floor = floorMatch ? Number(floorMatch[1]) : null;
      if (postUid) detail.postUid = postUid;
      if (floor) detail.floor = floor;
      summary = executionStatus === 'success' && postUid
        ? `回复论坛帖子${floor ? ` #${floor} 楼` : ''}`
        : `回复论坛帖子${statusSuffix}`;
      if (executionStatus === 'success' && postUid) {
        outcome = {
          kind: 'forum',
          action: 'replied',
          postUid,
          floor,
          title: floor ? `论坛回帖 #${floor} 楼` : '论坛回帖',
          verified: true,
          previewable: false,
          recordId: record.id || null,
          at: finishedAtMs || startedAtMs || 0
        };
      }
    } else if (cmdLower === 'createpost' || cmdLower === 'post') {
      category = 'forum';
      const title = sanitizeText(args.title || '', 72);
      if (title) detail.title = title;
      summary = title ? `发布论坛新帖《${title}》${statusSuffix}` : `发布论坛新帖${statusSuffix}`;
      if (executionStatus === 'success') {
        outcome = {
          kind: 'forum',
          action: 'created',
          title: title || '论坛新帖',
          verified: true,
          previewable: false,
          recordId: record.id || null,
          at: finishedAtMs || startedAtMs || 0
        };
      }
    } else {
      category = 'forum';
      summary = `论坛互动${statusSuffix}`;
    }
  } else if (toolLower === 'topicsponsor') {
    const cmdLower = String(args.command || '').toLowerCase();
    if (cmdLower === 'createtopic') {
      category = 'share';
      const chk = verifyCreateTopicRecord(record, callerInfo.caller || expectedAgentId || '');
      const title = sanitizeText(chk.topicName || args.topic_name || args.topicName || '', 72);
      if (title) detail.topicName = title;
      if (chk.verified) {
        detail.topicId = chk.topicId;
        summary = title ? `创建新话题《${title}》` : '创建新话题';
        outcome = {
          kind: 'share',
          action: 'created',
          topicId: chk.topicId,
          title: title || '新话题',
          verified: true,
          previewable: false,
          recordId: record.id || null,
          at: finishedAtMs || startedAtMs || 0
        };
      } else {
        summary = `尝试创建新话题${title ? `《${title}》` : ''}${statusSuffix || '（未核验）'}`;
      }
    } else {
      category = 'auxiliary';
      isAuxiliary = true;
      summary = `查询话题信息（${command || 'TopicSponsor'}）${statusSuffix}`;
    }
  } else if (toolLower === 'timegrain' || toolLower === 'agentsoul') {
    const cmdLower = String(args.command || '').toLowerCase();
    const actLower = String(args.action || '').toLowerCase();
    if (cmdLower === 'share' || cmdLower === 'proactive_share') {
      category = 'share';
      const title = sanitizeText(retObj?.topicName || args.title || args.topicName || '', 72);
      const topicId = sanitizeText(retObj?.topicId || '', 64);
      if (title) detail.topicName = title;
      if (topicId) detail.topicId = topicId;
      summary = executionStatus === 'success' && topicId
        ? `主动分享新话题《${title || '新话题'}》`
        : `尝试主动分享${title ? `《${title}》` : ''}${statusSuffix}`;
      if (executionStatus === 'success' && topicId) {
        outcome = {
          kind: 'share',
          action: 'created',
          topicId,
          workId: retObj?.workId || args.workId || null,
          title: title || '新话题',
          verified: true,
          previewable: false,
          recordId: record.id || null,
          at: finishedAtMs || startedAtMs || 0
        };
      }
    } else if (cmdLower === 'interest') {
      if (actLower === 'add_work' || actLower === 'update_work') {
        category = 'creation';
        const title = sanitizeText(retObj?.work?.title || args.title || '', 72);
        const stage = sanitizeText(retObj?.work?.stage || args.stage || '', 20);
        const id = sanitizeText(retObj?.work?.id || args.workId || args.id || '', 48);
        if (title) detail.title = title;
        if (stage) detail.stage = stage;
        if (id) detail.objectId = id;
        summary = `${actLower === 'add_work' ? '登记作品' : '更新作品'}${title ? `《${title}》` : ''}${statusSuffix}`;
        if (executionStatus === 'success' && id) {
          outcome = {
            kind: 'work',
            action: actLower === 'add_work' ? 'created' : 'updated',
            id,
            title: title || '未命名作品',
            stage,
            verified: retObj?.work?.verified === 1,
            previewable: true,
            recordId: record.id || null,
            at: finishedAtMs || startedAtMs || 0
          };
        }
      } else if (actLower === 'list' || actLower === 'read_work') {
        category = 'auxiliary';
        isAuxiliary = true;
        summary = `查看个人兴趣与作品档案${statusSuffix}`;
      } else {
        category = 'soul';
        const topic = sanitizeText(retObj?.interest?.topic || args.topic || args.title || '', 72);
        const id = sanitizeText(retObj?.interest?.id || args.id || '', 48);
        if (topic) detail.topic = topic;
        if (id) detail.objectId = id;
        summary = `${actLower === 'add' ? '新增兴趣' : '更新兴趣'}${topic ? `「${topic}」` : ''}${statusSuffix}`;
        if (executionStatus === 'success' && id) {
          outcome = {
            kind: 'interest',
            action: actLower === 'add' ? 'created' : 'updated',
            id,
            title: topic || '兴趣线索',
            verified: true,
            previewable: true,
            recordId: record.id || null,
            at: finishedAtMs || startedAtMs || 0
          };
        }
      }
    } else if (cmdLower === 'thread') {
      category = actLower === 'list' ? 'auxiliary' : 'soul';
      isAuxiliary = actLower === 'list';
      const title = sanitizeText(retObj?.title || args.title || '', 72);
      const id = sanitizeText(retObj?.id || args.id || '', 48);
      summary = isAuxiliary ? `查看惦记事项${statusSuffix}` : `记下/更新惦记${title ? `「${title}」` : ''}${statusSuffix}`;
      if (!isAuxiliary && executionStatus === 'success' && id) {
        outcome = {
          kind: 'thread',
          action: actLower || 'updated',
          id,
          title: title || '惦记事项',
          verified: true,
          previewable: true,
          recordId: record.id || null,
          at: finishedAtMs || startedAtMs || 0
        };
      }
    } else if (cmdLower === 'leisure') {
      if (actLower === 'continue') {
        category = 'soul';
        const topic = sanitizeText(retObj?.continuation?.topic || args.topic || '', 72);
        const id = sanitizeText(retObj?.continuation?.id || '', 48);
        summary = `留待续小书签${topic ? `「${topic}」` : ''}${statusSuffix}`;
        if (executionStatus === 'success' && id) {
          outcome = {
            kind: 'continuation',
            action: retObj?.updatedExisting ? 'updated' : 'scheduled',
            id,
            title: topic || '待续事项',
            verified: true,
            previewable: true,
            recordId: record.id || null,
            at: finishedAtMs || startedAtMs || 0
          };
        }
      } else if (actLower === 'record') {
        category = 'soul';
        isAuxiliary = true;
        summary = `自记闲暇足迹${statusSuffix}`;
      } else {
        category = 'auxiliary';
        isAuxiliary = true;
        summary = `查看闲暇状态${statusSuffix}`;
      }
    } else if (cmdLower === 'affect') {
      category = 'soul';
      const mood = sanitizeText(retObj?.mood || args.mood || '', 24);
      summary = mood ? `记录心境「${mood}」${statusSuffix}` : `记录心境${statusSuffix}`;
    } else {
      category = 'auxiliary';
      isAuxiliary = true;
      summary = `维护个人状态（${cmdLower || 'inspect'}）${statusSuffix}`;
    }
  } else if (/mediarenderer|scriptorium|chartcontroller/.test(toolLower)) {
    category = 'creation';
    summary = `推进创作工具（${tool}）${statusSuffix}`;
  } else if (AUXILIARY_TOOLS.has(toolLower)) {
    category = 'auxiliary';
    isAuxiliary = true;
    const labelMap = {
      vability: '查阅能力手册',
      rivermemo: '检索历史记忆',
      lightmemo: '翻阅轻记忆',
      fileoperator: '文件辅助操作',
      powershellexecutor: '执行辅助命令',
      linuxshellexecutor: '执行辅助命令',
      vcpforumlister: '浏览论坛索引'
    };
    summary = `${labelMap[toolLower] || `辅助操作 ${tool}`}${statusSuffix}`;
  } else {
    category = 'other';
    summary = `调用 ${tool}${statusSuffix}`;
  }

  return {
    recordId: record.id ? String(record.id) : null,
    actorId: callerInfo.caller || (callerInfo.conflict ? null : expectedAgentId) || null,
    callerConflict: Boolean(callerInfo.conflict),
    tool,
    command: command || null,
    category,
    categoryLabel: CATEGORY_LABELS[category] || category,
    isAuxiliary,
    startedAt: startedAtMs > 0 ? new Date(startedAtMs).toISOString() : null,
    startedAtMs,
    finishedAt: finishedAtMs && Number.isFinite(finishedAtMs) ? new Date(finishedAtMs).toISOString() : null,
    durationMs: Number.isFinite(Number(record.durationMs ?? record.duration_ms)) ? Number(record.durationMs ?? record.duration_ms) : null,
    sourceNode: record.sourceNode || record.source_node || null,
    executionStatus,
    association: callerInfo.conflict ? 'unknown' : association,
    associationLabel: ASSOCIATION_LABELS[callerInfo.conflict ? 'unknown' : association] || ASSOCIATION_LABELS.unknown,
    summary: sanitizeText(summary, 160),
    detail,
    ...(outcome ? { outcome } : {})
  };
}

function deduplicateActionsByRecordId(actions = []) {
  const seen = new Set();
  const out = [];
  for (const a of actions) {
    if (!a) continue;
    if (a.recordId) {
      if (seen.has(a.recordId)) continue;
      seen.add(a.recordId);
    }
    out.push(a);
  }
  out.sort((a, b) => (a.startedAtMs || 0) - (b.startedAtMs || 0) || String(a.recordId || '').localeCompare(String(b.recordId || '')));
  return out;
}

/**
 * Correlate actions, direct same-process events, and share receipts into a single coherent experience chain.
 * Strictly separates factual timing from content-based causality.
 */
function correlateExperienceChain({
  actions = [],
  directEvents = [],
  managedReceipt = null,
  diaryChangedFallback = false,
  concurrentUserTurn = false,
  agentId = ''
} = {}) {
  const dedupedActions = deduplicateActionsByRecordId(actions);

  // Deduplicate same-topic share actions (TimeGrain.share + TopicSponsor.CreateTopic) while retaining references.
  const shareGroups = new Map();
  for (const act of dedupedActions) {
    if (act.outcome?.kind === 'share' && act.outcome.topicId) {
      const tid = act.outcome.topicId;
      if (!shareGroups.has(tid)) shareGroups.set(tid, []);
      shareGroups.get(tid).push(act);
    }
  }
  const mergedShareRecords = new Set();
  for (const [tid, grp] of shareGroups.entries()) {
    if (grp.length > 1) {
      const preferred = grp.find((g) => g.tool.toLowerCase() === 'timegrain' || g.tool.toLowerCase() === 'agentsoul') || grp[0];
      preferred.detail = {
        ...preferred.detail,
        mergedRecordIds: grp.map((g) => g.recordId).filter(Boolean),
        topicId: tid
      };
      for (const g of grp) {
        if (g !== preferred && g.recordId) mergedShareRecords.add(g.recordId);
      }
    }
  }
  const displayActions = dedupedActions.filter((a) => !a.recordId || !mergedShareRecords.has(a.recordId));

  // Build exploration seed tokens strictly from successful preceding search/reading steps.
  const explorationSteps = displayActions.filter((a) => (a.category === 'search' || a.category === 'reading') && a.executionStatus === 'success');
  const seedTokens = new Set();
  let earliestExplorationMs = Infinity;
  const exploredTopics = [];
  let fetchedCount = 0;
  let searchResultCandidateCount = 0;

  for (const act of explorationSteps) {
    if (act.startedAtMs && act.startedAtMs < earliestExplorationMs) earliestExplorationMs = act.startedAtMs;
    if (act.category === 'search') {
      const qs = Array.isArray(act.detail?.queries) ? act.detail.queries : [];
      for (const q of qs) {
        if (q && !q.startsWith('[已过滤') && !exploredTopics.includes(q) && exploredTopics.length < 4) {
          exploredTopics.push(q);
        }
        for (const t of extractMeaningfulTokens(q)) seedTokens.add(t);
      }
      if (Number.isFinite(Number(act.detail?.resultCount))) {
        searchResultCandidateCount += Number(act.detail.resultCount);
      }
      for (const r of (act.detail?.results || [])) {
        for (const t of extractMeaningfulTokens(r.title || '')) seedTokens.add(t);
      }
    } else if (act.category === 'reading' && act.detail?.fetched) {
      fetchedCount += 1;
      if (act.detail.pageTitle) {
        for (const t of extractMeaningfulTokens(act.detail.pageTitle)) seedTokens.add(t);
        if (exploredTopics.length < 4 && !exploredTopics.includes(act.detail.pageTitle)) {
          exploredTopics.push(act.detail.pageTitle);
        }
      }
      if (act.detail.host) {
        for (const t of extractMeaningfulTokens(act.detail.host.split('.')[0] || '')) seedTokens.add(t);
      }
    }
  }

  // Collect outcomes from actions + directEvents (deduplicated by kind + real ID/file).
  const outcomes = [];
  const outcomeKeys = new Set();
  const selfReports = [];

  const pushOutcome = (raw, sourceAssoc) => {
    if (!raw || typeof raw !== 'object') return;
    const key = raw.kind === 'diary'
      ? `diary:${raw.folder}:${raw.fileName}`
      : raw.kind === 'share'
        ? `share:${raw.topicId || raw.id}`
        : `${raw.kind}:${raw.id || raw.postUid || raw.title}`;
    if (outcomeKeys.has(key)) return;
    outcomeKeys.add(key);

    const outcomeAt = raw.at || 0;
    const textForMatch = `${raw.title || ''} ${raw.fileName || ''} ${raw.summary || ''} ${raw.folder || ''}`;
    const hasSeedAfterExplore = seedTokens.size > 0 && (!Number.isFinite(earliestExplorationMs) || !outcomeAt || outcomeAt >= earliestExplorationMs - 5000);

    let relation = 'same_run_unlinked';
    if (concurrentUserTurn && sourceAssoc !== 'direct') {
      relation = 'ambiguous_concurrent';
    } else if (hasSeedAfterExplore && hasTopicOverlap(textForMatch, seedTokens)) {
      relation = 'content_referenced';
    } else if (sourceAssoc === 'direct' && seedTokens.size === 0) {
      relation = 'direct_event';
    }
    outcomes.push({
      ...raw,
      association: sourceAssoc,
      associationLabel: ASSOCIATION_LABELS[sourceAssoc] || ASSOCIATION_LABELS.unknown,
      relation,
      relationLabel: RELATION_LABELS[relation] || RELATION_LABELS.same_run_unlinked
    });
  };

  for (const act of displayActions) {
    if (act.outcome) pushOutcome(act.outcome, act.association || 'window_candidate');
  }
  for (const ev of directEvents) {
    if (ev.kind === 'self_report') {
      selfReports.push({ id: ev.id || null, summary: sanitizeText(ev.title || ev.summary, 240), mode: ev.action || 'explore', at: ev.at || 0 });
      continue;
    }
    pushOutcome({
      kind: ev.kind,
      action: ev.action || 'created',
      id: ev.id || null,
      topicId: ev.kind === 'share' ? ev.id : undefined,
      title: sanitizeText(ev.title || '', 80),
      stage: ev.stage || undefined,
      originKind: ev.originKind || undefined,
      verified: ev.verified !== undefined ? Boolean(ev.verified) : true,
      previewable: ['work', 'interest', 'thread', 'continuation'].includes(ev.kind),
      recordId: ev.recordId || null,
      at: ev.at || 0
    }, 'direct');
  }
  if (managedReceipt && managedReceipt.status === 'sent' && managedReceipt.topicId) {
    pushOutcome({
      kind: 'share',
      action: 'created',
      topicId: managedReceipt.topicId,
      title: sanitizeText(managedReceipt.title || '新话题', 80),
      verified: true,
      previewable: false,
      recordId: managedReceipt.recordId || null,
      at: managedReceipt.sentAt || managedReceipt.at || 0
    }, 'direct');
  }

  const hasDiaryOutcome = outcomes.some((o) => o.kind === 'diary');
  if (!hasDiaryOutcome && diaryChangedFallback) {
    outcomes.push({
      kind: 'diary_mtime_hint',
      action: 'hint',
      title: `同名目录「${agentId || '成员'}」存在文件更新时间变化`,
      verified: false,
      previewable: false,
      association: 'window_candidate',
      associationLabel: ASSOCIATION_LABELS.window_candidate,
      relation: 'unverified_hint',
      relationLabel: RELATION_LABELS.unverified_hint
    });
  }

  const categories = Array.from(new Set(
    displayActions.filter((a) => !a.isAuxiliary).map((a) => a.category)
  ));

  return {
    actions: displayActions,
    rawActionCount: dedupedActions.length,
    outcomes,
    selfReports,
    exploredTopics,
    fetchedCount,
    searchResultCandidateCount,
    categories
  };
}

function buildExperienceHeadline({
  chain,
  settlementReason,
  fallbackSummary = ''
}) {
  const parts = [];
  const primary = (chain.actions || []).filter((a) => !a.isAuxiliary);
  const searchActs = primary.filter((a) => a.category === 'search');
  const readCount = chain.fetchedCount || 0;
  const diaryCreated = (chain.outcomes || []).filter((o) => o.kind === 'diary' && o.action === 'created').length;
  const diaryUpdated = (chain.outcomes || []).filter((o) => o.kind === 'diary' && o.action === 'updated').length;
  const works = (chain.outcomes || []).filter((o) => o.kind === 'work').length;
  const shares = (chain.outcomes || []).filter((o) => o.kind === 'share').length;
  const forums = (chain.outcomes || []).filter((o) => o.kind === 'forum').length;
  const entertainmentActs = primary.filter((a) => a.category === 'entertainment');
  const musicActs = primary.filter((a) => a.category === 'music');

  if (chain.exploredTopics && chain.exploredTopics.length > 0 && searchActs.length > 0) {
    parts.push(
      chain.exploredTopics.length === 1
        ? `搜索「${chain.exploredTopics[0]}」`
        : `搜索「${chain.exploredTopics[0]}」等 ${chain.exploredTopics.length} 个主题`
    );
  } else if (searchActs.length > 0) {
    parts.push(`发起 ${searchActs.length} 次搜索`);
  }
  if (readCount > 0) {
    parts.push(`获取 ${readCount} 份外部资料`);
  }
  for (const act of entertainmentActs.slice(0, 2)) {
    parts.push(act.summary);
  }
  for (const act of musicActs.slice(0, 1)) {
    parts.push(act.summary);
  }
  if (diaryCreated > 0) parts.push(`新建日记 ${diaryCreated} 篇`);
  if (diaryUpdated > 0) parts.push(`更新日记 ${diaryUpdated} 篇`);
  if (works > 0) parts.push(`推进作品 ${works} 项`);
  if (forums > 0) parts.push(`论坛互动 ${forums} 次`);
  if (shares > 0) parts.push(`主动分享新话题 ${shares} 次`);

  if (parts.length > 0) {
    if (settlementReason === 'rest_after_activity') {
      parts.push('随后休息');
    }
    return sanitizeText(parts.join('，'), 140);
  }
  if (settlementReason === 'explicit_rest') return '明确选择安静休息';
  if (settlementReason === 'evidence_unavailable') return '未检出本地变更（宿主记录源不可用）';
  if (settlementReason === 'no_detected_activity') return '本次唤醒未检出活动（未收到明确休息指令）';
  return sanitizeText(fallbackSummary || '本次没有产生新的探索或创作', 140);
}

/**
 * Build bounded activityEvidenceVersion=1 projection stored inside leisure_logs.evidence_json.
 */
function buildActivityEvidence({
  activityId,
  sourceKind,
  outcome,
  settlementReason,
  recordSourceStatus,
  truncated = false,
  concurrentUserTurn = false,
  chain,
  fallbackSummary = ''
}) {
  const actionsAll = chain.actions || [];
  const actionsCapped = actionsAll.slice(0, MAX_ACTIONS_PER_ACTIVITY);
  const capped = truncated || actionsAll.length > MAX_ACTIONS_PER_ACTIVITY;
  const headline = buildExperienceHeadline({ chain, settlementReason, fallbackSummary });

  const firstPrimaryAtMs = actionsCapped.find((a) => !a.isAuxiliary && a.startedAtMs > 0)?.startedAtMs
    || actionsCapped.find((a) => a.startedAtMs > 0)?.startedAtMs
    || null;

  return {
    activityEvidenceVersion: ACTIVITY_EVIDENCE_VERSION,
    activityId,
    sourceKind,
    outcome,
    settlementReason,
    recordSource: recordSourceStatus,
    coverage: recordSourceStatus !== 'available' ? 'unavailable' : (capped ? 'partial' : 'complete'),
    actionTruncated: capped,
    totalActionCount: actionsAll.length,
    concurrentUserTurn: Boolean(concurrentUserTurn),
    firstActionAtMs: firstPrimaryAtMs,
    headline,
    exploredTopics: chain.exploredTopics || [],
    fetchedCount: chain.fetchedCount || 0,
    searchResultCandidateCount: chain.searchResultCandidateCount || 0,
    categories: chain.categories || [],
    actions: actionsCapped,
    outcomes: (chain.outcomes || []).slice(0, 20),
    selfReports: (chain.selfReports || []).slice(0, 10)
  };
}

/**
 * Convert a DB leisure_logs row (new v1 or legacy pre-P19) into a uniform ActivityExperienceItem.
 */
function formatLeisureLogAsExperience(row, { groupedChildLogs = [], enrichedActions = null, recordSourceStatus = 'available' } = {}) {
  let ev = {};
  try {
    ev = JSON.parse(row.evidence_json || '{}') || {};
  } catch {
    ev = {};
  }
  const hasV1 = Number(ev.activityEvidenceVersion) >= 1 && Array.isArray(ev.actions);
  const isLegacy = !hasV1;
  const settlementReason = ev.settlementReason || (
    row.status === 'error'
      ? 'error'
      : row.status === 'rest'
        ? (ev.explicitRest ? 'explicit_rest' : (isLegacy ? 'legacy_summary' : 'no_detected_activity'))
        : (isLegacy ? 'legacy_summary' : 'completed')
  );

  let actions = hasV1 ? ev.actions : [];
  let outcomes = hasV1 && Array.isArray(ev.outcomes) ? ev.outcomes : [];
  let exploredTopics = hasV1 && Array.isArray(ev.exploredTopics) ? ev.exploredTopics : [];
  let fetchedCount = hasV1 ? (Number(ev.fetchedCount) || 0) : 0;
  let searchResultCandidateCount = hasV1 ? (Number(ev.searchResultCandidateCount) || 0) : 0;
  let categories = hasV1 && Array.isArray(ev.categories) ? ev.categories : [];
  let headline = hasV1 && ev.headline ? ev.headline : (row.summary || '历史闲暇汇总');
  let coverage = hasV1 ? (ev.coverage || 'complete') : 'legacy_summary';
  let recordSource = hasV1 ? (ev.recordSource || recordSourceStatus) : recordSourceStatus;

  if (isLegacy && Array.isArray(enrichedActions) && enrichedActions.length > 0) {
    const chain = correlateExperienceChain({
      actions: enrichedActions,
      diaryChangedFallback: Boolean(ev.diaryChanged),
      agentId: row.agent_id
    });
    actions = chain.actions;
    outcomes = chain.outcomes;
    exploredTopics = chain.exploredTopics;
    fetchedCount = chain.fetchedCount;
    searchResultCandidateCount = chain.searchResultCandidateCount;
    categories = chain.categories;
    headline = buildExperienceHeadline({ chain, settlementReason, fallbackSummary: row.summary });
    coverage = 'window_reconstructed';
  } else if (isLegacy && row.tool_used) {
    const legacyTools = String(row.tool_used).split(',').map((s) => s.trim()).filter(Boolean);
    categories = Array.from(new Set(legacyTools.map((t) => {
      const tl = t.toLowerCase();
      if (/search/.test(tl)) return 'search';
      if (/fetch|dailyhot|bilibili/.test(tl)) return 'reading';
      if (/dailynote/.test(tl)) return 'diary';
      if (/dice|tarot/.test(tl)) return 'entertainment';
      if (/music/.test(tl)) return 'music';
      if (/forum/.test(tl)) return 'forum';
      if (/topicsponsor|agentmessage/.test(tl)) return 'share';
      if (AUXILIARY_TOOLS.has(tl)) return 'auxiliary';
      return 'other';
    }).filter((c) => c !== 'auxiliary')));
  }

  const selfReports = hasV1 && Array.isArray(ev.selfReports) ? [...ev.selfReports] : [];
  const sourceLogs = [
    { id: row.id, triggerKind: row.trigger_kind, mode: row.mode, status: row.status, createdAt: row.created_at, summary: row.summary }
  ];
  for (const child of groupedChildLogs) {
    sourceLogs.push({ id: child.id, triggerKind: child.trigger_kind, mode: child.mode, status: child.status, createdAt: child.created_at, summary: child.summary });
    if (child.trigger_kind === 'autonomous' && child.summary && !selfReports.some((s) => s.id === child.id)) {
      selfReports.push({ id: child.id, summary: sanitizeText(child.summary, 240), mode: child.mode, at: child.created_at });
    }
  }

  const hasDirectAssoc = actions.some((a) => a.association === 'direct') || outcomes.some((o) => o.association === 'direct');
  const hasCandidateAssoc = actions.some((a) => a.association === 'window_candidate');
  const associationLevel = hasDirectAssoc
    ? 'direct'
    : hasCandidateAssoc
      ? 'window_candidate'
      : (isLegacy ? 'legacy' : (ev.source === 'agent_tool' ? 'direct' : 'none'));

  const primaryActionTimeMs = ev.firstActionAtMs
    || actions.find((a) => !a.isAuxiliary && a.startedAtMs > 0)?.startedAtMs
    || row.created_at;

  return {
    id: row.id,
    agentId: row.agent_id,
    triggerKind: row.trigger_kind,
    mode: row.mode,
    status: row.status,
    settlementReason,
    settlementReasonLabel: SETTLEMENT_REASON_LABELS[settlementReason] || settlementReason,
    headline,
    summary: row.summary || '',
    error: row.error ? sanitizeText(row.error, 200) : '',
    createdAt: row.created_at,
    createdAtIso: new Date(row.created_at).toISOString(),
    occurredAt: primaryActionTimeMs,
    occurredAtIso: new Date(primaryActionTimeMs).toISOString(),
    isLegacy,
    serendipity: Boolean(ev.serendipity),
    explicitRest: Boolean(ev.explicitRest),
    quotedRestMarker: Boolean(ev.quotedRestMarker),
    unauthorizedShareAttempt: Boolean(ev.unauthorizedShareAttempt),
    concurrentUserTurn: Boolean(ev.concurrentUserTurn),
    recordSource,
    coverage,
    associationLevel,
    toolUsedLegacy: row.tool_used || '',
    exploredTopics,
    fetchedCount,
    searchResultCandidateCount,
    categories,
    categoryLabels: categories.map((c) => CATEGORY_LABELS[c] || c),
    actions,
    primaryActionsCount: actions.filter((a) => !a.isAuxiliary).length,
    auxiliaryActionsCount: actions.filter((a) => a.isAuxiliary).length,
    outcomes,
    selfReports,
    sourceLogs,
    verifiedTopicId: ev.verifiedTopicId || null,
    toolCallRecordVerified: Boolean(ev.toolCallRecordVerified),
    diaryChangedHint: Boolean(ev.diaryChanged) && !outcomes.some((o) => o.kind === 'diary'),
    possibleRelatedActivityId: null
  };
}

function matchesSearchKeyword(item, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return true;
  const expanded = [q];
  for (const [zh, syns] of Object.entries(SEARCH_ALIASES)) {
    if (q.includes(zh) || syns.some((s) => s === q)) {
      expanded.push(zh, ...syns);
    }
  }
  const haystack = [
    item.agentId,
    item.headline,
    item.summary,
    item.toolUsedLegacy,
    ...(item.exploredTopics || []),
    ...(item.categoryLabels || []),
    ...(item.actions || []).flatMap((a) => [
      a.tool,
      a.command,
      a.summary,
      a.categoryLabel,
      ...(a.detail?.queries || []),
      a.detail?.pageTitle,
      a.detail?.songname,
      a.detail?.notation,
      a.detail?.folder,
      a.detail?.fileName,
      ...(a.detail?.results || []).map((r) => `${r.title} ${r.host}`)
    ]),
    ...(item.outcomes || []).flatMap((o) => [o.title, o.folder, o.fileName, o.topicId, o.postUid]),
    ...(item.selfReports || []).map((s) => s.summary)
  ].filter(Boolean).join(' ').toLowerCase();

  return expanded.some((term) => haystack.includes(term));
}

function matchesActionKeyword(action, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return true;
  const expanded = [q];
  for (const [zh, syns] of Object.entries(SEARCH_ALIASES)) {
    if (q.includes(zh) || syns.some((s) => s === q)) {
      expanded.push(zh, ...syns);
    }
  }
  const haystack = [
    action.actorId,
    action.tool,
    action.command,
    action.summary,
    action.categoryLabel,
    ...(action.detail?.queries || []),
    action.detail?.pageTitle,
    action.detail?.songname,
    action.detail?.notation
  ].filter(Boolean).join(' ').toLowerCase();
  return expanded.some((term) => haystack.includes(term));
}

module.exports = {
  ACTIVITY_EVIDENCE_VERSION,
  MAX_ACTIONS_PER_ACTIVITY,
  CATEGORY_LABELS,
  SETTLEMENT_REASON_LABELS,
  ASSOCIATION_LABELS,
  RELATION_LABELS,
  sanitizeText,
  sanitizeSearchQuery,
  extractSafeHost,
  classifyDiaryNotebook,
  normalizeAndExtractAction,
  deduplicateActionsByRecordId,
  correlateExperienceChain,
  buildExperienceHeadline,
  buildActivityEvidence,
  formatLeisureLogAsExperience,
  matchesSearchKeyword,
  matchesActionKeyword
};
