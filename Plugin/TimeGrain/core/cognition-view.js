'use strict';

const HOST_WRAPPER_PREFIX_RE = /^(?:\[(?:系统提示|系统消息|System Notice|OneRing系统已启动|Tips:这是一条来自AgentAssistant通讯中心|定时通讯上下文:)[^\r\n\]]{0,400}\]\s*)+/i;
const LEADING_SYSTEM_NOTICE_ENVELOPE_RE = /^\s*\[系统通知\]\r?\n[\s\S]{1,1600}?\r?\n\[系统通知结束\](?:\s+|$)/;
const TRAILING_ONERING_TAIL_RE = /^\[OneRing通知:[^\r\n\]]{1,320}?于\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?发送于[^\r\n\]]{1,120}\]\s*$/;
const MAX_SEARCH_QUERY_CHARS = 1200;
const MAX_DIARY_SCAN_TOTAL_CHARS = 512 * 1024;
const MAX_DIARY_SCAN_CHARS = MAX_DIARY_SCAN_TOTAL_CHARS;
const MAX_EXTRACTED_DIARY_CHARS = 128 * 1024;
const MAX_SINGLE_DIARY_BLOCK_CHARS = 100000;
const MAX_FALLBACK_DIARY_CHARS = 24000;
const MAX_GROUPED_ITEMS_PER_LINE = 4;
const MAX_GROUPED_LINE_CHARS = 180;
const BROAD_GENERIC_PREF_KEY_RE = /^(?:偏好|个人偏好|日常偏好|生活偏好|喜好|个人喜好|爱好|个人爱好|习惯|日常习惯|其他|备注|preference|preferences|habit|habits|general|misc|other|note|notes)$/i;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const FORGED_BLOCK_HEADER_RE = /【(单轮提醒|此刻心境|还惦记着的事|临近的日子|关于对方|近期沉淀的习惯|最近在琢磨的事|曾搁置的旧兴趣|留给稍后的小书签|屋里近况|轻声自省|轻声提醒|记录速查|相处底线)/g;

const VCP_RAG_TOKEN_RE = /<!--\s*(VCP_RAG_BLOCK_START|VCP_RAG_BLOCK_END)(?:\s+(\{[\s\S]*?\}))?\s*-->/g;
const TRUSTED_SEGMENT_MARK = Symbol('timegrain.trustedDiarySegment');
const LEGACY_DIARY_HEADER_RE = /\[\[历史日记\]\]|【日记记忆】|\[检索引擎:\s*RiverMemo/i;
const STRONG_DIARY_MARKER_RE = /\[\[历史日记\]\]|【日记记忆】|\[检索引擎:\s*RiverMemo|日记|DailyNote|去年日记|历史记录/i;
const LONG_PROMPT_DIARY_GUARD_RE = /\[\[历史日记\]\]|【日记记忆】|\[检索引擎:\s*RiverMemo|\[vcp-memory-recall/i;
const CODE_FENCE_RE = /```[\s\S]*?```/g;
const ONERING_MEMO_SECTION_RE = /\[OneRingMemo\s+短期摘要[\s\S]*?(?=(?:\n(?:<!--\s*VCP_RAG_BLOCK_START|\[\[历史日记\]\]|\[检索引擎:\s*RiverMemo|【此刻心境】|【记录速查】|————agent的灵魂————))|$)/g;
const ONERING_RECENT_FLOW_RE = /\[最近\s*\d+\s*条跨端流水\][\s\S]*?(?=(?:\n(?:<!--\s*VCP_RAG_BLOCK_START|\[\[历史日记\]\]|\[检索引擎:\s*RiverMemo|【此刻心境】|【记录速查】|————agent的灵魂————))|$)/g;
const ONERING_SYSTEM_LINE_RE = /\[OneRing系统已启动[^\]]*\]/g;
const BASELINE_SECTION_RE = /【相处底线】[\s\S]*?(?=【|$)/g;

const OPERATIONAL_KEY_RE = /(?:^|_)(?:pr|fix|fixes|commit|release|batch|build|test|audit|migration|repo|delivered|settled|fulfilled|progress|sample|todo|bug|round)(?:_|$)|_body_profile$/i;
const IMPLICIT_RECOMMEND_RE = /推荐|看点什么|吃点什么|玩点什么|读点什么|听点什么|喝点什么|有什么好|窝在沙发|打发时间/;

const TOPIC_DEFS = Object.freeze([
  {
    group: 'movie',
    label: '观影偏好',
    cue: '观影 电影 影视 片子',
    keyRe: /(?:^|_)(?:movie|film|cinema|anime|drama|show|watch)(?:s|_(?:genre|type|pref|preference|style|list|fav))?$|观影|电影|影视|追剧|番剧|片单|影单/i,
    prefValueRe: /(?:喜剧|科幻|悬疑|动作|动画|纪录|恐怖|爱情|文艺|剧情|奇幻|惊悚)片|电影|追剧|番剧/i,
    ragRe: /(?:电影|观影|影院|片单|影单|喜剧片|科幻片|悬疑片|纪录片|追剧|番剧)/i
  },
  {
    group: 'food',
    label: '饮食偏好',
    cue: '饮食 食物 吃 口味',
    keyRe: /(?:^|_)(?:food|diet|cuisine|meal|snack|seafood|dish)(?:s|_.*)?$|饮食|食物|美食|口味|忌口|海鲜|菜系|爱吃|喜欢吃|吃的东西/i,
    prefValueRe: /(?:螃蟹|虾|海鲜|火锅|烧烤|川菜|粤菜|日料|面条|饺子|米饭|甜品|蛋糕|忌口|过敏)/i,
    ragRe: /(?:螃蟹|大闸蟹|海鲜|忌口|火锅|川菜|粤菜|日料|外卖|饮食|口味|晚饭|午饭|吃什么)/i
  },
  {
    group: 'reading',
    label: '阅读偏好',
    cue: '阅读 读书 书籍 小说',
    keyRe: /(?:^|_)(?:book|read|reading|novel|literature)(?:s|_.*)?$|阅读|读书|书单|小说|文学|书籍/i,
    prefValueRe: /(?:科幻小说|推理小说|悬疑小说|散文|随笔|传记|诗集|漫画|轻小说|历史书|读书|阅读)/i,
    ragRe: /(?:读书|阅读|书单|小说|散文|随笔|文学|书荒|书籍)/i
  },
  {
    group: 'game',
    label: '游戏偏好',
    cue: '游戏 游玩 电子游戏',
    keyRe: /(?:^|_)(?:game|gaming|videogame|boardgame)(?:s|_.*)?$|游戏|桌游|电玩|游艺/i,
    prefValueRe: /(?:格斗游戏|动作游戏|角色扮演|策略游戏|解谜游戏|合作桌游|桌游|箱庭|肉鸽|射击游戏|电玩|RPG|ACT|SLG)/i,
    ragRe: /(?:游戏|桌游|电玩|箱庭|格斗|通关|联机)/i
  },
  {
    group: 'music',
    label: '音乐偏好',
    cue: '音乐 听歌 曲目',
    keyRe: /(?:^|_)(?:music|song|playlist|album)(?:s|_.*)?$|音乐|听歌|歌单|曲风|乐器/i,
    prefValueRe: /(?:爵士乐|摇滚|民谣|古典|古风|室内乐|后摇|电子乐|歌单|专辑|听歌|纯音乐)/i,
    ragRe: /(?:音乐|听歌|歌单|专辑|曲风|乐器|配乐)/i
  },
  {
    group: 'drink',
    label: '饮品偏好',
    cue: '饮品 喝茶 咖啡',
    keyRe: /(?:^|_)(?:drink|tea|coffee|beverage)(?:s|_.*)?$|饮品|茶饮|咖啡|喝茶/i,
    prefValueRe: /(?:乌龙茶|绿茶|红茶|普洱|拿铁|美式|手冲|冷萃|奶茶|咖啡|喝茶|饮品)/i,
    ragRe: /(?:喝茶|咖啡|饮品|拿铁|乌龙|冷萃|奶茶|手冲)/i
  },
  {
    group: 'sport',
    label: '运动偏好',
    cue: '运动 锻炼 健身',
    keyRe: /(?:^|_)(?:sport|fitness|exercise|workout)(?:s|_.*)?$|运动|健身|锻炼/i,
    prefValueRe: /(?:跑步|夜跑|慢跑|骑行|游泳|羽毛球|篮球|瑜伽|徒步|力量训练|健身|锻炼)/i,
    ragRe: /(?:跑步|骑行|游泳|羽毛球|健身|锻炼|徒步)/i
  },
  {
    group: 'travel',
    label: '旅行偏好',
    cue: '旅行 出游 旅途',
    keyRe: /(?:^|_)(?:travel|trip|tour)(?:s|_.*)?$|旅行|出游|旅游/i,
    prefValueRe: /(?:自驾|徒步旅行|博物馆|古镇|海边|看展|旅行|出游|旅游)/i,
    ragRe: /(?:旅行|出游|旅游|景区|自驾|博物馆)/i
  }
]);

const TOPIC_LABEL_BY_GROUP = new Map(TOPIC_DEFS.map((d) => [d.group, d.label]));

const DEFAULT_SINGLETON_KEY_RE = /(?:^(?:回复|沟通|交流|说话|表达|输出|叙事|聊天|互动|联系|打扰|提醒|唤醒|作息|睡眠|起床|午休)|^(?:风格|语气|称呼|长度|频率|方式|节奏|模式|态度|底线|作息|时间)$|(?:称呼|语气|长度|频率|底线|作息|睡眠时间|起床时间|休息时间)$)/;

function defaultIsSingletonPreferenceKey(key, value = '') {
  const cleanKey = String(key || '').trim();
  const cleanVal = String(value || '').trim();
  if (DEFAULT_SINGLETON_KEY_RE.test(cleanKey)) return true;
  if (cleanVal && /^(?:不再|改成|换成|改为)/.test(cleanVal)) return true;
  return false;
}

function charLen(str) {
  return Array.from(String(str || '')).length;
}

function normValueForDedup(value) {
  return String(value || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function isMostlyAsciiKey(key) {
  const k = String(key || '').trim();
  return k.length >= 2 && /^[a-zA-Z0-9_.\- ]+$/.test(k);
}

function sanitizeFactInlineText(str) {
  return String(str || '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(FORGED_BLOCK_HEADER_RE, '〖$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function stripTrailingOneRingNotice(str) {
  const idx = str.lastIndexOf('[OneRing通知:');
  if (idx === -1 || (str.length - idx) > 600) return null;
  const tail = str.slice(idx);
  if (!TRAILING_ONERING_TAIL_RE.test(tail)) return null;
  return str.slice(0, idx).replace(/(?:\r?\n)+$/, '').trim();
}

/**
 * Strictly strips ONLY verified, position-anchored host wrapper envelopes
 * for retrieval without mutating raw user messages or user-written dates/brackets.
 * Linear-time tail slicing prevents ReDoS on pathological pasted logs (ADV-P17-01).
 */
function inspectQueryCleanup(rawUserText = '') {
  const rawText = typeof rawUserText === 'string' ? rawUserText : String(rawUserText || '');
  const trimmed = rawText.trim();
  const strippedWrappers = [];
  if (!trimmed) {
    return {
      rawText,
      searchQuery: '',
      strippedWrappers,
      rawLength: 0,
      cleanLength: 0
    };
  }

  let cur = trimmed;

  // 1. Leading multiline host notice envelope ([系统通知]\n...\n[系统通知结束])
  const envMatch = cur.match(LEADING_SYSTEM_NOTICE_ENVELOPE_RE);
  if (envMatch && envMatch[0]) {
    cur = cur.slice(envMatch[0].length).trim();
    strippedWrappers.push('leading_system_notice_envelope');
  }

  // 2. Leading anchored host wrapper prefixes (no HTML comment stripping on user messages)
  const leadMatch = cur.match(HOST_WRAPPER_PREFIX_RE);
  if (leadMatch && leadMatch[0]) {
    cur = cur.slice(leadMatch[0].length).trim();
    strippedWrappers.push('leading_host_prefix');
  }

  // 3. Trailing anchored OneRing timestamp notices (O(1) tail slice, iterative for stacked notices)
  let tailCount = 0;
  while (tailCount < 4) {
    const next = stripTrailingOneRingNotice(cur);
    if (next === null) break;
    cur = next;
    tailCount += 1;
  }
  if (tailCount > 0) {
    strippedWrappers.push(`trailing_onering_notice:${tailCount}`);
  }

  // ADV-P17-02: if wrappers were stripped and nothing remains, keep '' (wrapper-only message)
  // rather than falling back to embedding raw host wrapper chrome!
  let searchQuery = cur ? cur : (strippedWrappers.length > 0 ? '' : trimmed);

  // ADV-P17-01: clamp oversized pasted payloads for bounded embedding & lexical scoring cost
  if (searchQuery && charLen(searchQuery) > MAX_SEARCH_QUERY_CHARS) {
    const chars = Array.from(searchQuery);
    searchQuery = `${chars.slice(0, 800).join('')} … ${chars.slice(-395).join('')}`;
    strippedWrappers.push('clamped_oversized_query');
  }

  return {
    rawText,
    searchQuery,
    strippedWrappers,
    rawLength: charLen(trimmed),
    cleanLength: charLen(searchQuery)
  };
}

function buildCleanSearchQuery(rawUserText = '') {
  return inspectQueryCleanup(rawUserText).searchQuery;
}

function extractMsgText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

function normalizeDiaryInputSegments(input, options = {}) {
  const isExtraTrusted = typeof options?.isTrustedDiaryMessage === 'function'
    ? options.isTrustedDiaryMessage
    : null;
  if (typeof input === 'string') {
    return input.length > 0
      ? [{ messageIndex: 0, role: 'system', source: 'string', text: input }]
      : [];
  }
  if (Array.isArray(input)) {
    const out = [];
    for (let i = 0; i < input.length; i++) {
      const el = input[i];
      if (typeof el === 'string') {
        if (el.length > 0) {
          out.push({ messageIndex: i, role: 'system', source: 'segment', text: el });
        }
        continue;
      }
      if (!el || typeof el !== 'object') continue;
      const hasContentProp = Object.prototype.hasOwnProperty.call(el, 'content');
      if (hasContentProp) {
        const isSys = el.role === 'system';
        const isTrusted = !isSys && Boolean(isExtraTrusted && isExtraTrusted(el) === true);
        if (!isSys && !isTrusted) continue;
        const text = extractMsgText(el.content);
        if (text.length > 0) {
          out.push({
            messageIndex: Number.isInteger(el.messageIndex) ? el.messageIndex : i,
            role: String(el.role || 'system'),
            source: isSys ? 'system' : 'trusted_extra',
            text
          });
        }
      } else if (typeof el.text === 'string' && el.text.length > 0) {
        const isSys = !el.role || el.role === 'system';
        const isStampedTrusted = el[TRUSTED_SEGMENT_MARK] === true;
        const isTrusted = !isSys && (isStampedTrusted || Boolean(isExtraTrusted && isExtraTrusted(el) === true));
        if (!isSys && !isTrusted) continue;
        out.push({
          messageIndex: Number.isInteger(el.messageIndex) ? el.messageIndex : i,
          role: String(el.role || 'system'),
          source: el.source || (isSys ? 'system' : 'trusted_extra'),
          text: el.text
        });
      }
    }
    return out;
  }
  if (input && typeof input === 'object') {
    if (Array.isArray(input.systemSegments)) return normalizeDiaryInputSegments(input.systemSegments, options);
    if (Array.isArray(input.systemMessages)) return normalizeDiaryInputSegments(input.systemMessages, options);
    if (Array.isArray(input.messages)) return normalizeDiaryInputSegments(input.messages, options);
    if (typeof input.systemText === 'string') return normalizeDiaryInputSegments(input.systemText, options);
  }
  return [];
}

function cutContiguousPrefix(text, maxChars) {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  // Avoid splitting a UTF-16 surrogate pair
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF) cut -= 1;
  }
  const minLineBreak = Math.floor(cut * 0.8);
  const lastNl = text.lastIndexOf('\n', cut);
  if (lastNl >= minLineBreak) cut = lastNl;
  return text.slice(0, cut).trimEnd();
}

function removeRanges(text, ranges) {
  if (!ranges || ranges.length === 0) return text;
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of sorted) {
    const start = Math.max(0, s);
    const end = Math.max(start, e);
    if (merged.length === 0 || start > merged[merged.length - 1][1]) {
      merged.push([start, end]);
    } else if (end > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = end;
    }
  }
  let out = '';
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) out += text.slice(cursor, s);
    cursor = Math.max(cursor, e);
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

function parsePositiveBudget(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Extracts actual recalled diary blocks per independent trusted message boundary.
 * - Never concatenates separate messages before matching VCP_RAG_BLOCK delimiters.
 * - Never splices head+tail before parsing (eliminates middle-block loss and cross-block chimeras).
 * - Separates scan budget, total extraction budget, and single-block budget with explicit degradation flags.
 * - Accepts already-extracted context objects idempotently to avoid redundant multi-pass scanning.
 */
function extractRecalledDiaryContext(input = '', options = {}) {
  if (input && typeof input === 'object' && input.__isExtractedDiaryContext === true) {
    return input;
  }

  const maxScanChars = parsePositiveBudget(options?.maxScanChars, MAX_DIARY_SCAN_TOTAL_CHARS);
  const maxTotalDiaryChars = parsePositiveBudget(options?.maxTotalDiaryChars, MAX_EXTRACTED_DIARY_CHARS);
  const maxSingleBlockChars = parsePositiveBudget(options?.maxSingleBlockChars, MAX_SINGLE_DIARY_BLOCK_CHARS);
  const maxFallbackChars = parsePositiveBudget(options?.maxFallbackChars, MAX_FALLBACK_DIARY_CHARS);

  const segments = normalizeDiaryInputSegments(input, options);
  const empty = {
    __isExtractedDiaryContext: true,
    diaryText: '',
    hasExplicitRagBlocks: false,
    ragBlockCount: 0,
    ragTopicGroups: new Set(),
    ragDiaryBooks: [],
    blocks: [],
    segmentCount: segments.length,
    scannedChars: 0,
    extractedChars: 0,
    malformedBlockCount: 0,
    oversizedBlockCount: 0,
    truncatedBlockCount: 0,
    omittedBlockCount: 0,
    scanTruncated: false,
    fallbackUsed: false,
    degraded: false,
    degradedReasons: []
  };
  if (segments.length === 0) return empty;

  const explicitChunks = [];
  const blocks = [];
  const ragDiaryBooks = [];
  const ragTopicGroups = new Set();
  const degradedReasonSet = new Set();
  const preparedForFallback = [];

  let scannedChars = 0;
  let extractedChars = 0;
  let malformedBlockCount = 0;
  let oversizedBlockCount = 0;
  let truncatedBlockCount = 0;
  let omittedBlockCount = 0;
  let scanTruncated = false;

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];
    const remainingScan = maxScanChars - scannedChars;
    if (remainingScan <= 0) {
      scanTruncated = true;
      degradedReasonSet.add('scan_ceiling_reached');
      break;
    }

    let workingText = seg.text;
    if (workingText.length > remainingScan) {
      workingText = workingText.slice(0, remainingScan);
      scanTruncated = true;
      degradedReasonSet.add('scan_ceiling_reached');
    }
    scannedChars += workingText.length;

    const noCode = workingText.includes('```')
      ? workingText.replace(CODE_FENCE_RE, '\n')
      : workingText;

    const brokenSpans = [];
    let segMalformed = 0;
    const hasRagToken = noCode.includes('VCP_RAG_BLOCK_');

    if (hasRagToken) {
      VCP_RAG_TOKEN_RE.lastIndex = 0;
      let openStart = null;
      let match;
      while ((match = VCP_RAG_TOKEN_RE.exec(noCode)) !== null) {
        const tokenType = match[1];
        if (tokenType === 'VCP_RAG_BLOCK_START') {
          if (openStart !== null) {
            segMalformed += 1;
            malformedBlockCount += 1;
            brokenSpans.push([openStart.tokenStart, match.index]);
          }
          openStart = {
            tokenStart: match.index,
            bodyStart: match.index + match[0].length,
            metaJson: match[2] || null
          };
        } else if (tokenType === 'VCP_RAG_BLOCK_END') {
          if (openStart === null) {
            segMalformed += 1;
            malformedBlockCount += 1;
            brokenSpans.push([0, match.index + match[0].length]);
          } else {
            const rawBody = noCode.slice(openStart.bodyStart, match.index).trim();
            let diaryBook = null;
            let semanticGroups = [];
            const blockTopicGroups = new Set();

            if (openStart.metaJson) {
              try {
                const meta = JSON.parse(openStart.metaJson);
                if (meta?.diaryBook) diaryBook = String(meta.diaryBook);
                else if (meta?.diaryName) diaryBook = String(meta.diaryName);
                if (diaryBook) ragDiaryBooks.push(diaryBook);
                if (Array.isArray(meta?.semanticGroups)) {
                  semanticGroups = meta.semanticGroups.map((g) => String(g || ''));
                  for (const sg of semanticGroups) {
                    const lowerSg = sg.toLowerCase();
                    for (const def of TOPIC_DEFS) {
                      if (def.ragRe.test(lowerSg)) {
                        blockTopicGroups.add(def.group);
                        ragTopicGroups.add(def.group);
                      }
                    }
                  }
                }
              } catch {
                // Ignore malformed comment metadata safely
              }
            }

            if (rawBody) {
              for (const def of TOPIC_DEFS) {
                if (def.ragRe.test(rawBody)) {
                  blockTopicGroups.add(def.group);
                  ragTopicGroups.add(def.group);
                }
              }

              const remTotal = Math.max(0, maxTotalDiaryChars - extractedChars);
              if (remTotal === 0) {
                omittedBlockCount += 1;
                truncatedBlockCount += 1;
                degradedReasonSet.add('total_diary_budget_exhausted');
                blocks.push({
                  messageIndex: seg.messageIndex,
                  source: seg.source,
                  diaryBook,
                  semanticGroups,
                  topicGroups: Array.from(blockTopicGroups),
                  body: '',
                  originalLength: rawBody.length,
                  keptLength: 0,
                  isComplete: false,
                  truncated: true,
                  omitted: true,
                  truncationStrategy: 'omitted_over_total_budget',
                  truncationReason: 'total_diary_budget_exhausted'
                });
              } else {
                const cap = Math.min(maxSingleBlockChars, remTotal);
                let keptBody = rawBody;
                let isComplete = true;
                let truncated = false;
                let truncationStrategy = 'none';
                let truncationReason = null;

                if (rawBody.length > cap) {
                  keptBody = cutContiguousPrefix(rawBody, cap);
                  isComplete = false;
                  truncated = true;
                  truncationStrategy = 'contiguous_prefix';
                  const isSingleOver = rawBody.length > maxSingleBlockChars;
                  truncationReason = isSingleOver
                    ? 'single_block_exceeded_budget'
                    : 'total_diary_budget_exhausted';
                  if (isSingleOver) oversizedBlockCount += 1;
                  truncatedBlockCount += 1;
                  degradedReasonSet.add(truncationReason);
                }

                extractedChars += keptBody.length;
                explicitChunks.push(keptBody);
                blocks.push({
                  messageIndex: seg.messageIndex,
                  source: seg.source,
                  diaryBook,
                  semanticGroups,
                  topicGroups: Array.from(blockTopicGroups),
                  body: keptBody,
                  originalLength: rawBody.length,
                  keptLength: keptBody.length,
                  isComplete,
                  truncated,
                  omitted: false,
                  truncationStrategy,
                  truncationReason
                });
              }
            }
            openStart = null;
          }
        }
      }

      if (openStart !== null) {
        segMalformed += 1;
        malformedBlockCount += 1;
        brokenSpans.push([openStart.tokenStart, noCode.length]);
      }
      if (segMalformed > 0) {
        degradedReasonSet.add('malformed_rag_marker');
      }
    }

    preparedForFallback.push({
      seg,
      noCode,
      segMalformed,
      brokenSpans
    });
  }

  if (blocks.length > 0) {
    return {
      __isExtractedDiaryContext: true,
      diaryText: explicitChunks.join('\n\n'),
      hasExplicitRagBlocks: true,
      ragBlockCount: blocks.length,
      ragTopicGroups,
      ragDiaryBooks: Array.from(new Set(ragDiaryBooks)),
      blocks,
      segmentCount: segments.length,
      scannedChars,
      extractedChars,
      malformedBlockCount,
      oversizedBlockCount,
      truncatedBlockCount,
      omittedBlockCount,
      scanTruncated,
      fallbackUsed: false,
      degraded: degradedReasonSet.size > 0,
      degradedReasons: Array.from(degradedReasonSet)
    };
  }

  // Secondary path: quarantined legacy fallback (ONLY when zero explicit VCP_RAG_BLOCKs matched)
  const fallbackChunks = [];
  let fallbackUsed = false;
  let hasExplicitRiverMemo = false;
  let fallbackExtracted = 0;

  for (const item of preparedForFallback) {
    const remFallback = maxFallbackChars - fallbackExtracted;
    if (remFallback <= 0) break;

    let candidate = item.noCode;
    if (item.segMalformed > 0) {
      candidate = removeRanges(candidate, item.brokenSpans);
      // Never let broken VCP_RAG_BLOCK fragments leak through loose fallback matching
      if (!LEGACY_DIARY_HEADER_RE.test(candidate)) continue;
    }

    const hadOneRingMemo = /\[OneRingMemo\s+短期摘要|\[最近\s*\d+\s*条跨端流水\]/.test(candidate);
    const cleaned = candidate
      .replace(ONERING_MEMO_SECTION_RE, '\n')
      .replace(ONERING_RECENT_FLOW_RE, '\n')
      .replace(ONERING_SYSTEM_LINE_RE, '\n')
      .replace(BASELINE_SECTION_RE, '\n')
      .trim();

    if (!cleaned) continue;
    if (hadOneRingMemo && !STRONG_DIARY_MARKER_RE.test(cleaned)) continue;
    // Skip oversized non-RAG persona prompts without explicit diary markers
    if (cleaned.length > 4000 && !LONG_PROMPT_DIARY_GUARD_RE.test(cleaned)) continue;

    let kept = cleaned;
    if (kept.length > remFallback) {
      kept = cutContiguousPrefix(kept, remFallback);
      truncatedBlockCount += 1;
      degradedReasonSet.add('fallback_budget_exceeded');
    }
    if (/\[检索引擎:\s*RiverMemo/i.test(kept)) {
      hasExplicitRiverMemo = true;
      for (const def of TOPIC_DEFS) {
        if (def.ragRe.test(kept)) ragTopicGroups.add(def.group);
      }
    }
    fallbackExtracted += kept.length;
    fallbackChunks.push(kept);
    fallbackUsed = true;
  }

  return {
    __isExtractedDiaryContext: true,
    diaryText: fallbackChunks.join('\n\n'),
    hasExplicitRagBlocks: hasExplicitRiverMemo,
    ragBlockCount: hasExplicitRiverMemo ? fallbackChunks.length : 0,
    ragTopicGroups,
    ragDiaryBooks: [],
    blocks: [],
    segmentCount: segments.length,
    scannedChars,
    extractedChars: fallbackExtracted,
    malformedBlockCount,
    oversizedBlockCount,
    truncatedBlockCount,
    omittedBlockCount,
    scanTruncated,
    fallbackUsed,
    degraded: degradedReasonSet.size > 0,
    degradedReasons: Array.from(degradedReasonSet)
  };
}

/**
 * Builds a non-mutating runtime retrieval view for a user_facts row.
 * CRITICAL: both prepareTurnVectors (index.js) and renderSoulContext (context.js)
 * must reuse this exact function so vector cache keys stay 100% consistent.
 */
function buildFactRetrievalView(fact) {
  const key = String(fact?.key || '').trim();
  const value = String(fact?.value || '').trim();
  const category = String(fact?.category || 'fact').trim();
  const scope = String(fact?.scope || 'global').trim();
  const isTechScope = scope === 'technical';

  const isOperationalLog =
    (isTechScope && OPERATIONAL_KEY_RE.test(key)) ||
    /(?:_settled_|_fulfilled$|_round$|_body_profile$)/i.test(key) ||
    (isTechScope && /^(?:timegrain|agentsoul)_/i.test(key) && (charLen(value) > 100 || /b\d{4}|commit|hash|pr\s*#?\d+/i.test(value)));

  let topicGroup = null;
  let domainLabel = '';
  let domainCue = '';

  // Never classify technical/operational logs into personal hobby topic groups.
  if (!isOperationalLog && !isTechScope) {
    for (const def of TOPIC_DEFS) {
      if (def.keyRe.test(key)) {
        topicGroup = def.group;
        domainLabel = def.label;
        domainCue = def.cue;
        break;
      }
    }
    if (!topicGroup && category === 'preference') {
      for (const def of TOPIC_DEFS) {
        if (def.prefValueRe.test(value)) {
          topicGroup = def.group;
          domainLabel = def.label;
          domainCue = def.cue;
          break;
        }
      }
    }
  }

  const humanizedKey = isMostlyAsciiKey(key)
    ? key.replace(/[_.-]+/g, ' ').trim()
    : '';
  const cueParts = [];
  if (key) cueParts.push(key);
  if (humanizedKey && humanizedKey !== key) cueParts.push(humanizedKey);
  if (domainLabel) cueParts.push(domainLabel);
  if (domainCue) cueParts.push(domainCue);
  const cueText = cueParts.join(' ');

  const searchParts = [];
  if (category === 'preference') searchParts.push('偏好');
  if (cueText) searchParts.push(cueText);
  if (value) searchParts.push(value);
  const searchText = searchParts.join(' ').trim();

  return {
    fact,
    key,
    value,
    category,
    scope,
    isOperationalLog,
    topicGroup,
    domainLabel,
    domainCue,
    cueText,
    searchText
  };
}

function cleanTrailingPeriod(text) {
  return String(text || '').trim().replace(/[。；;]+$/u, '').trim();
}

function formatFactDisplayKey(view) {
  const safeKey = sanitizeFactInlineText(view.key);
  if (isMostlyAsciiKey(view.key) && view.domainLabel) {
    return `${safeKey}（${view.domainLabel}）`;
  }
  return safeKey;
}

function formatSingleFactLine(view) {
  const scopeNote = view.fact.valid_until
    ? '（临时）'
    : view.scope && view.scope !== 'global'
      ? `（${sanitizeFactInlineText(view.scope)}）`
      : '';
  return `· ${formatFactDisplayKey(view)}：${sanitizeFactInlineText(view.value)}${scopeNote}`;
}

function formatGroupedPreferenceLine(views) {
  const primary = views[0];
  const seenVals = new Set();
  const values = [];
  for (const v of views) {
    const cleanVal = sanitizeFactInlineText(v.value);
    const nv = normValueForDedup(cleanVal);
    if (!nv || seenVals.has(nv)) continue;
    seenVals.add(nv);
    values.push(cleanTrailingPeriod(cleanVal));
  }
  const scopeNote = primary.scope && primary.scope !== 'global' ? `（${sanitizeFactInlineText(primary.scope)}）` : '';
  return `· ${formatFactDisplayKey(primary)}：${values.join('；')}${scopeNote}`;
}

/**
 * Core P17.3 / P17.5 / P17.6 pipeline:
 *   1. Independent scoring (with exact breakdown)
 *   2. Optional bounded read-only RiverMemo recalled-block topic assist (active facts only)
 *   3. Bounded topic co-recall (max 2 topics, max 4 siblings/topic, zero transitive cascade)
 *   4. Deterministic multi-value compact expression (preserving distinct values/temp restrictions/sourceIds)
 *   5. Unrelated noise suppression + relevance-aware staleConflicts
 *   6. Candidate pool prepared for short-candidate budget backfill
 */
function selectAndFormatFactsForContext({
  facts = [],
  staleConflicts = [],
  queryText = '',
  scene = 'casual',
  scoreFacts = null,
  ragContext = null,
  maxEntries = 6,
  maxPoolEntries = 12,
  isSingletonPreferenceKey = defaultIsSingletonPreferenceKey
} = {}) {
  const singletonCheck = typeof isSingletonPreferenceKey === 'function'
    ? isSingletonPreferenceKey
    : defaultIsSingletonPreferenceKey;

  const views = (Array.isArray(facts) ? facts : []).map((f) => buildFactRetrievalView(f));
  const hasQuery = Boolean(String(queryText || '').trim());

  // 1. Score all active candidate facts independently
  let scoreMap = new Map();
  let detailMap = new Map();
  if (hasQuery && views.length > 0 && typeof scoreFacts === 'function') {
    const res = scoreFacts(views, queryText);
    if (res && res.scores instanceof Map) {
      scoreMap = res.scores;
      detailMap = res.details instanceof Map ? res.details : new Map();
    } else if (res instanceof Map) {
      scoreMap = res;
    }
  }

  const RELEVANT_THRESHOLD = 0.18;
  const SEED_THRESHOLD = 0.22;
  const MAX_ACTIVE_TOPICS = 2;
  const MAX_SIBLINGS_PER_TOPIC = 4;

  const isImplicitRec = hasQuery && IMPLICIT_RECOMMEND_RE.test(queryText);
  const ragGroups = ragContext?.hasExplicitRagBlocks && ragContext.ragTopicGroups instanceof Set
    ? ragContext.ragTopicGroups
    : null;
  // ADV-P17-06: never let casual diary mentions hijack a query that already matched an explicit topic!
  const hasExplicitQueryTopic = hasQuery && views.some(
    (v) => v.topicGroup && !v.isOperationalLog && ((scoreMap.get(v) ?? detailMap.get(v)?.fused ?? 0) >= RELEVANT_THRESHOLD)
  );
  const liftedRagTopics = new Set();

  const records = views.map((view, idx) => {
    const baseDetail = detailMap.get(view) || {};
    const baseScore = hasQuery ? (scoreMap.get(view) ?? baseDetail.fused ?? 0) : 0;
    const isTemp = view.fact.valid_until != null;
    const isProtectedOrCore = view.category === 'core_identity' || view.fact.protected === 1;
    const isSingleton = view.category === 'preference' && singletonCheck(view.key, view.value);

    // P17.6: Bounded read-only assist from explicit recalled RiverMemo diary blocks onto ALREADY-ACTIVE facts only.
    let ragTopicCueHit = false;
    let score = baseScore;
    if (
      hasQuery &&
      ragGroups &&
      ragGroups.size > 0 &&
      view.topicGroup &&
      ragGroups.has(view.topicGroup) &&
      !view.isOperationalLog &&
      (liftedRagTopics.has(view.topicGroup) || liftedRagTopics.size < MAX_ACTIVE_TOPICS)
    ) {
      if (isImplicitRec && !hasExplicitQueryTopic) {
        ragTopicCueHit = true;
        liftedRagTopics.add(view.topicGroup);
        score = Math.min(1, Math.max(score + 0.10, view.category === 'preference' ? 0.24 : 0.20));
      } else if (!hasExplicitQueryTopic && score >= 0.12) {
        ragTopicCueHit = true;
        liftedRagTopics.add(view.topicGroup);
        score = Math.min(1, score + 0.08);
      }
    }

    const isDirectRelevant = hasQuery && score >= RELEVANT_THRESHOLD;
    const effectiveScore = isDirectRelevant ? score + (isTemp ? 0.12 : 0) : score;
    return {
      view,
      fact: view.fact,
      idx,
      lex: Number(baseDetail.lex ?? baseScore) || 0,
      sem: baseDetail.sem ?? null,
      fused: score,
      baseScore,
      channel: baseDetail.channel || (hasQuery ? 'lexical_only' : 'no_query'),
      vectorCached: Boolean(baseDetail.vectorCached),
      ragTopicCueHit,
      isTemp,
      isProtectedOrCore,
      isSingleton,
      isDirectRelevant,
      associated: false,
      associationSource: null,
      effectiveScore,
      selected: false,
      absorbedInto: null,
      dropReason: null
    };
  });

  // 2. Bounded topic co-recall (no transitive cascade)
  if (hasQuery) {
    const directSeeds = records
      .filter((r) => r.isDirectRelevant && r.fused >= SEED_THRESHOLD && !r.view.isOperationalLog)
      .sort((a, b) => {
        if (Math.abs(b.effectiveScore - a.effectiveScore) > 0.01) return b.effectiveScore - a.effectiveScore;
        return a.idx - b.idx;
      });

    const activatedTopics = new Map(); // group -> highest seed score
    const activatedPrefKeys = new Map(); // `${key}::${scope}` -> highest seed score
    for (const seed of directSeeds) {
      if (seed.view.topicGroup && !activatedTopics.has(seed.view.topicGroup) && activatedTopics.size < MAX_ACTIVE_TOPICS) {
        activatedTopics.set(seed.view.topicGroup, seed.fused);
      }
      // ADV-P17-05: broad generic keys (e.g. "个人偏好") must NOT cross-recall unrelated hobbies!
      if (
        seed.view.category === 'preference' &&
        !seed.isSingleton &&
        seed.view.key &&
        !BROAD_GENERIC_PREF_KEY_RE.test(seed.view.key)
      ) {
        const pk = `${seed.view.key}::${seed.view.scope}::${seed.view.topicGroup || 'untyped'}`;
        if (!activatedPrefKeys.has(pk) && activatedPrefKeys.size < MAX_ACTIVE_TOPICS) {
          activatedPrefKeys.set(pk, seed.fused);
        }
      }
    }

    const siblingsCountByGroup = new Map();
    const siblingCandidates = records
      .filter((r) => !r.isDirectRelevant && !r.view.isOperationalLog)
      .sort((a, b) => {
        // Prioritize active temp restrictions -> permanent preference -> concise fact -> newest idx
        if (a.isTemp !== b.isTemp) return b.isTemp ? 1 : -1;
        const aPref = a.view.category === 'preference' ? 1 : 0;
        const bPref = b.view.category === 'preference' ? 1 : 0;
        if (aPref !== bPref) return bPref - aPref;
        const aShort = charLen(a.view.value) <= 120 ? 1 : 0;
        const bShort = charLen(b.view.value) <= 120 ? 1 : 0;
        if (aShort !== bShort) return bShort - aShort;
        return a.idx - b.idx;
      });

    for (const cand of siblingCandidates) {
      const pk = `${cand.view.key}::${cand.view.scope}::${cand.view.topicGroup || 'untyped'}`;
      if (
        cand.view.category === 'preference' &&
        !cand.isSingleton &&
        !BROAD_GENERIC_PREF_KEY_RE.test(cand.view.key) &&
        activatedPrefKeys.has(pk)
      ) {
        const gKey = `key:${pk}`;
        const used = siblingsCountByGroup.get(gKey) || 0;
        if (used < MAX_SIBLINGS_PER_TOPIC) {
          cand.associated = true;
          cand.associationSource = 'same_key_preference';
          cand.effectiveScore = Math.max(cand.fused, activatedPrefKeys.get(pk) * 0.85) + (cand.isTemp ? 0.12 : 0);
          siblingsCountByGroup.set(gKey, used + 1);
          continue;
        }
      }
      if (cand.view.topicGroup && activatedTopics.has(cand.view.topicGroup)) {
        // Only pull concise domain facts or preferences / active temporary restrictions
        const allowedFact = cand.isTemp || cand.view.category === 'preference' || charLen(cand.view.value) <= 120;
        if (!allowedFact) continue;
        const gKey = `topic:${cand.view.topicGroup}`;
        const used = siblingsCountByGroup.get(gKey) || 0;
        if (used < MAX_SIBLINGS_PER_TOPIC) {
          cand.associated = true;
          cand.associationSource = `topic_group:${cand.view.topicGroup}`;
          cand.effectiveScore = Math.max(cand.fused, activatedTopics.get(cand.view.topicGroup) * 0.82) + (cand.isTemp ? 0.12 : 0);
          siblingsCountByGroup.set(gKey, used + 1);
        }
      }
    }
  }

  // 3. Separate relevant/associated vs unrelated fallback with strict noise suppression (P17.5 / A58)
  let eligibleRecords = [];
  if (!hasQuery) {
    // Static admin preview without query: prefer concise non-operational facts first
    const concise = records.filter((r) => !(r.view.isOperationalLog && charLen(r.view.value) > 140));
    const longOps = records.filter((r) => r.view.isOperationalLog && charLen(r.view.value) > 140);
    eligibleRecords = [...concise, ...longOps].slice(0, maxPoolEntries);
    for (const r of records) {
      if (!eligibleRecords.includes(r)) r.dropReason = 'entry_limit';
    }
  } else {
    const matched = records
      .filter((r) => r.isDirectRelevant || r.associated)
      .sort((a, b) => {
        if (Math.abs(b.effectiveScore - a.effectiveScore) > 0.01) return b.effectiveScore - a.effectiveScore;
        if (a.isDirectRelevant !== b.isDirectRelevant) return a.isDirectRelevant ? -1 : 1;
        return a.idx - b.idx;
      });

    const coreAndStyle = [];
    const unrelatedTemp = [];
    const shortBaselineFacts = [];
    const hasAnyMatched = matched.length > 0;

    for (const r of records) {
      if (r.isDirectRelevant || r.associated) continue;

      if (r.isProtectedOrCore || (r.isSingleton && charLen(r.view.value) <= 100)) {
        coreAndStyle.push(r);
        continue;
      }
      if (r.view.category === 'preference' && !r.isSingleton) {
        r.dropReason = 'below_relevance_preference';
        continue;
      }
      if (r.view.topicGroup && !r.isTemp) {
        r.dropReason = 'below_relevance_domain_fact';
        continue;
      }
      if (r.view.isOperationalLog || charLen(r.view.value) > 100) {
        r.dropReason = 'unrelated_long_or_operational';
        continue;
      }
      if (r.isTemp && !hasAnyMatched && unrelatedTemp.length < 2) {
        unrelatedTemp.push(r);
        continue;
      }
      if (r.isTemp && hasAnyMatched) {
        r.dropReason = 'unrelated_temp_suppressed';
        continue;
      }
      if (!hasAnyMatched && shortBaselineFacts.length < 2) {
        // Preserve concise scene-specific/general baseline facts when nothing matched (e.g. technical scene with 1 concise fact)
        if (!r.view.topicGroup && (r.view.scope === 'global' || r.view.scope === scene)) {
          shortBaselineFacts.push(r);
          continue;
        }
      }
      r.dropReason = 'below_relevance';
    }

    eligibleRecords = [
      ...matched,
      ...coreAndStyle.slice(0, 2),
      ...unrelatedTemp,
      ...shortBaselineFacts
    ];
    for (const r of coreAndStyle.slice(2)) r.dropReason = 'entry_limit';
  }

  // 4. Deterministic chunked compact grouping for coexisting permanent multi-value preferences (R31.5 / R31.6 / ADV-P17-04 / ADV-P17-05)
  // Temporary restrictions, singleton preferences, untyped broad generic keys, and different-key facts NEVER merge.
  const entries = [];
  const permanentGroupMap = new Map(); // `${key}::${scope}::${topicGroup}` -> active chunk entry
  const permanentChunkSeq = new Map(); // baseKey -> chunk count
  const hasMatched = records.some((r) => r.isDirectRelevant || r.associated);

  for (const r of eligibleRecords) {
    const isBroadUntyped = BROAD_GENERIC_PREF_KEY_RE.test(r.view.key) && !r.view.topicGroup;
    const canGroup = !r.isTemp && r.view.category === 'preference' && !r.isSingleton && r.view.key && !isBroadUntyped;
    if (canGroup) {
      const baseKey = `${r.view.key}::${r.view.scope}::${r.view.topicGroup || 'untyped'}`;
      const existing = permanentGroupMap.get(baseKey);
      if (existing && existing.records.length < MAX_GROUPED_ITEMS_PER_LINE) {
        const candidateViews = [...existing.records.map((x) => x.view), r.view];
        const candidateText = formatGroupedPreferenceLine(candidateViews);
        if (charLen(candidateText) <= MAX_GROUPED_LINE_CHARS) {
          existing.records.push(r);
          existing.sourceIds.push(r.fact.id);
          existing.text = candidateText;
          existing.topicGroup = existing.topicGroup || r.view.topicGroup;
          continue;
        }
      }
      const nextChunk = (permanentChunkSeq.get(baseKey) || 0) + 1;
      permanentChunkSeq.set(baseKey, nextChunk);
      const entry = {
        kind: 'fact',
        groupKey: nextChunk > 1 ? `${baseKey}#${nextChunk}` : baseKey,
        topicGroup: r.view.topicGroup,
        records: [r],
        sourceIds: [r.fact.id],
        text: formatSingleFactLine(r.view),
        isFact: true,
        isGrouped: false,
        maxEntriesCap: maxEntries
      };
      permanentGroupMap.set(baseKey, entry);
      entries.push(entry);
    } else {
      entries.push({
        kind: 'fact',
        groupKey: null,
        topicGroup: r.view.topicGroup,
        records: [r],
        sourceIds: [r.fact.id],
        text: formatSingleFactLine(r.view),
        isFact: true,
        isGrouped: false,
        maxEntriesCap: maxEntries
      });
    }
  }
  for (const e of entries) {
    e.isGrouped = e.records.length > 1;
  }

  // Trim oversized pool while recording dropReason cleanly
  const poolEntries = entries.slice(0, maxPoolEntries);
  for (const dropped of entries.slice(maxPoolEntries)) {
    for (const r of dropped.records) {
      r.dropReason = r.dropReason || 'entry_limit';
    }
  }

  // 5. Relevance-aware staleConflicts (R33.5 / A62)
  const conflictList = Array.isArray(staleConflicts) ? staleConflicts.filter(Boolean) : [];
  let selectedConflicts = [];
  if (conflictList.length > 0) {
    if (hasQuery && typeof scoreFacts === 'function') {
      const conflictViews = conflictList.map((text, idx) => ({ text, idx, cueText: text, searchText: text }));
      const cRes = scoreFacts(conflictViews, queryText);
      const cScores = cRes?.scores instanceof Map ? cRes.scores : (cRes instanceof Map ? cRes : new Map());
      const scoredConflicts = conflictViews.map((cv) => ({
        text: cv.text,
        idx: cv.idx,
        score: cScores.get(cv) || 0,
        relevant: (cScores.get(cv) || 0) >= RELEVANT_THRESHOLD
      }));
      scoredConflicts.sort((a, b) => {
        if (a.relevant !== b.relevant) return a.relevant ? -1 : 1;
        if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
        return a.idx - b.idx;
      });
      const relevantConflicts = scoredConflicts.filter((c) => c.relevant).slice(0, 3);
      const unrelatedConflicts = scoredConflicts.filter((c) => !c.relevant);
      const unrelatedCap = hasMatched ? 1 : 3;
      selectedConflicts = [
        ...relevantConflicts,
        ...unrelatedConflicts.slice(0, unrelatedCap)
      ].slice(0, 3);
    } else {
      selectedConflicts = conflictList.slice(0, hasMatched ? 1 : 3).map((text, idx) => ({ text, idx, score: 0, relevant: false }));
    }
  }

  const conflictEntries = selectedConflicts.map((c) => ({
    kind: 'conflict',
    text: `· 注意：${c.text}`,
    isFact: false,
    relevantConflict: c.relevant,
    sourceIds: [],
    records: []
  }));

  // Keep relevant conflicts before facts; unrelated background conflict placed after top relevant facts if present
  const headConflicts = hasMatched ? conflictEntries.filter((c) => c.relevantConflict) : conflictEntries;
  const tailConflicts = hasMatched ? conflictEntries.filter((c) => !c.relevantConflict) : [];

  return {
    lineEntries: [...headConflicts, ...poolEntries, ...tailConflicts],
    maxFactEntries: maxEntries,
    records,
    hasMatched,
    selectedConflictCount: selectedConflicts.length,
    topicLabelByGroup: TOPIC_LABEL_BY_GROUP
  };
}

function finalizeFactDiagnostics(records = [], fittedEntries = [], skippedEntries = []) {
  const fittedSet = new Set(fittedEntries);
  const byRecord = new Map();
  for (const r of records) byRecord.set(r, r);

  for (const e of fittedEntries) {
    if (!e.isFact) continue;
    const isGrouped = e.records.length > 1;
    for (let i = 0; i < e.records.length; i++) {
      const r = byRecord.get(e.records[i]);
      if (!r) continue;
      r.selected = true;
      r.absorbedInto = isGrouped && i > 0 ? e.groupKey : null;
      r.dropReason = null;
    }
  }
  for (const { entry, reason } of skippedEntries) {
    if (!entry.isFact || fittedSet.has(entry)) continue;
    for (const rawR of entry.records) {
      const r = byRecord.get(rawR);
      if (!r || r.selected) continue;
      r.dropReason = reason;
    }
  }

  const coveredIds = [];
  const seenIds = new Set();
  for (const e of fittedEntries) {
    if (!e.isFact) continue;
    for (const id of e.sourceIds || []) {
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        coveredIds.push(id);
      }
    }
  }

  const sortedRecords = [...records].sort((a, b) => {
    if (a.selected !== b.selected) return a.selected ? -1 : 1;
    if (Math.abs(b.effectiveScore - a.effectiveScore) > 0.001) return b.effectiveScore - a.effectiveScore;
    return a.idx - b.idx;
  });

  const trace = sortedRecords.map((r, rankIdx) => ({
    id: r.fact.id,
    key: r.view.key,
    category: r.view.category,
    scope: r.view.scope,
    topicGroup: r.view.topicGroup,
    isTemp: r.isTemp,
    isOperationalLog: r.view.isOperationalLog,
    lex: Number(r.lex.toFixed(4)),
    sem: r.sem === null ? null : Number(Number(r.sem).toFixed(4)),
    fused: Number(r.fused.toFixed(4)),
    channel: r.channel,
    ragTopicCueHit: r.ragTopicCueHit,
    associationSource: r.associationSource,
    rank: rankIdx + 1,
    selected: r.selected,
    absorbedInto: r.absorbedInto,
    dropReason: r.dropReason
  }));

  return {
    renderedFactCount: fittedEntries.filter((e) => e.isFact).length,
    coveredFactCount: coveredIds.length,
    coveredFactIds: coveredIds,
    candidateCount: records.length,
    groupedCount: fittedEntries.filter((e) => e.isFact && e.records.length > 1).length,
    trace
  };
}

module.exports = {
  TOPIC_DEFS,
  TRUSTED_SEGMENT_MARK,
  MAX_DIARY_SCAN_CHARS,
  MAX_DIARY_SCAN_TOTAL_CHARS,
  MAX_EXTRACTED_DIARY_CHARS,
  MAX_SINGLE_DIARY_BLOCK_CHARS,
  MAX_FALLBACK_DIARY_CHARS,
  inspectQueryCleanup,
  buildCleanSearchQuery,
  extractRecalledDiaryContext,
  buildFactRetrievalView,
  selectAndFormatFactsForContext,
  finalizeFactDiagnostics,
  defaultIsSingletonPreferenceKey
};
