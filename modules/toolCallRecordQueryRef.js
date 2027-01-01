// modules/toolCallRecordQueryRef.js
'use strict';

const QUERY_REF_VERSION = 1;
const QUERY_REF_MODES = new Set(['detail', 'batch_detail', 'list']);
const QUERY_REF_FORMATS = new Set(['markdown', 'json']);
const POINTER_PRESERVED_META_KEYS = Object.freeze(['__vcpApprovalFeedback', 'MaidName', 'timestamp']);

const MAX_RECORD_CHARS = 500_000;
const MAX_INLINE_IMAGE_READ_CHARS = 32 * 1024 * 1024;
const QUERY_REF_CARD_READ_CAP = 32_768;
const MAX_EXPAND_IDS = 20;
const MAX_FOLD_DEPTH = 32;

// 线性时间（无回溯、零 ReDoS）的内联多媒体（image/audio/video）base64 扫描器头部匹配（兼容 ;codecs=... / ;charset=... 等参数）。
const DATA_MEDIA_HEADER_RE = /data:((?:image|audio|video)\/[a-zA-Z0-9.+_-]+)(?:;[ \t]*[a-zA-Z0-9._-]+=(?:"[^"\r\n;]{0,64}"|[a-zA-Z0-9._,+-]+)){0,4};base64,/gi;

const TEXT_CONTENT_WRAPPER_OPEN_RE = /^\s*\{\s*(?:"[a-zA-Z0-9_-]{1,32}"\s*:\s*(?:"[^"\\\r\n]{0,64}"|-?\d+(?:\.\d+)?|true|false|null)\s*,\s*){0,4}"content"\s*:\s*\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"/;
const TEXT_CONTENT_WRAPPER_NEXT_BLOCK_RE = /^\s*\}\s*,\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"/;
const TEXT_CONTENT_WRAPPER_SHELL_OUTPUT_SEP_RE = /^\s*\}\s*\]\s*,\s*"output"\s*:\s*"/;
const TEXT_CONTENT_WRAPPER_TAIL_EXACT_RE = /"\s*\}\s*\]\s*\}$/;
const TEXT_CONTENT_WRAPPER_TAIL_CAND_RE = /"\s*\}\s*\]/g;
const SHELL_RESULTS_OUTPUT_CLOSE_RE = /"\s*,\s*"(?:taskId|status|command|executionType|terminalId|durationMs|note)"\s*:/g;
const MAX_LEADING_TEXT_BLOCKS = 4;
const MAX_LEADING_BLOCK_SCAN_CHARS = 1024;
const MAX_TRAILING_META_SCAN_CHARS = 16384;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function dedupeStrings(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  const seen = new Set();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function buildQueryRef({
  mode,
  format = 'markdown',
  requestedIds = [],
  matchedIds = [],
  missingIds = [],
  total = null,
  limit = null,
  offset = null
} = {}) {
  const safeMode = QUERY_REF_MODES.has(mode) ? mode : 'list';
  const safeFormat = QUERY_REF_FORMATS.has(format) ? format : 'markdown';
  const safeRequestedIds = dedupeStrings(requestedIds);
  const safeMatchedIds = dedupeStrings(matchedIds);
  const safeMissingIds = dedupeStrings(missingIds);

  const ref = {
    version: QUERY_REF_VERSION,
    mode: safeMode,
    format: safeFormat,
    requestedIds: safeRequestedIds,
    matchedIds: safeMatchedIds,
    missingIds: safeMissingIds,
    total: Number.isFinite(total) ? total : safeMatchedIds.length
  };
  if (Number.isFinite(limit)) ref.limit = limit;
  if (Number.isFinite(offset)) ref.offset = offset;
  return ref;
}

function isValidQueryRef(value) {
  if (!isPlainObject(value)) return false;
  if (value.version !== QUERY_REF_VERSION) return false;
  if (!QUERY_REF_MODES.has(value.mode)) return false;
  if (!Array.isArray(value.requestedIds) || !value.requestedIds.every(item => typeof item === 'string')) return false;
  if (!Array.isArray(value.matchedIds) || !value.matchedIds.every(item => typeof item === 'string')) return false;
  if (!Array.isArray(value.missingIds) || !value.missingIds.every(item => typeof item === 'string')) return false;
  return true;
}

// 仅在 ToolCallRecordQuery 正常查询分支携带合法 queryRef 时收敛为纯指针对象。
// 构造新对象，严禁原地修改调用方传入的 result。
function collapsePointerReturnContent(toolName, result) {
  if (toolName !== 'ToolCallRecordQuery') return result;
  if (!isPlainObject(result) || !isValidQueryRef(result.queryRef)) return result;

  const collapsed = { queryRef: result.queryRef };
  for (const key of POINTER_PRESERVED_META_KEYS) {
    if (result[key] !== undefined) {
      collapsed[key] = result[key];
    }
  }
  return collapsed;
}

// 解析可选的正整数 maxChars；未传/空/布尔/0/负数/NaN/Infinity/非数字 返回 null（表示全量读取）。
function normalizeMaxChars(rawMaxChars) {
  if (rawMaxChars === undefined || rawMaxChars === null || rawMaxChars === '') {
    return null;
  }
  if (typeof rawMaxChars === 'boolean') return null;
  const parsed = Number(rawMaxChars);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  const floored = Math.floor(parsed);
  if (floored <= 0) return null;
  return Math.min(floored, MAX_RECORD_CHARS);
}

// 零堆分配 Unicode 码点计数。
function countCodePoints(text) {
  let count = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) i += 1;
    }
    count += 1;
  }
  return count;
}

// 零堆分配按 Unicode 码点截断前缀，正确保持 UTF-16 高低代理对完整（绝不劈裂 emoji）。
function sliceByCodePoints(text, maxCodePoints) {
  let count = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    if (count === maxCodePoints) {
      return { text: text.slice(0, i), truncated: true };
    }
    const code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        i += 2;
        count += 1;
        continue;
      }
    }
    i += 1;
    count += 1;
  }
  return { text, truncated: false };
}

// 零堆分配按 Unicode 码点截取后缀，绝不劈裂 UTF-16 高低代理对。
function sliceLastCodePoints(text, maxCodePoints) {
  if (maxCodePoints <= 0) return '';
  let count = 0;
  let i = text.length;
  while (i > 0) {
    if (count === maxCodePoints) return text.slice(i);
    const code = text.charCodeAt(i - 1);
    if (code >= 0xDC00 && code <= 0xDFFF && i - 2 >= 0) {
      const prev = text.charCodeAt(i - 2);
      if (prev >= 0xD800 && prev <= 0xDBFF) {
        i -= 2;
        count += 1;
        continue;
      }
    }
    i -= 1;
    count += 1;
  }
  return text;
}

function isBase64BodyChar(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||  // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) ||  // 0-9
    c === 43 ||              // +
    c === 47 ||              // /
    c === 95 ||              // _
    c === 45                 // -
  );
}

function isAnyLineBreakAt(str, pos) {
  const ch = str[pos];
  if (ch === '\n' || ch === '\r') return true;
  return ch === '\\' && (str[pos + 1] === 'n' || str[pos + 1] === 'r');
}

// 读取单个换行标记（真实 \r\n / \n / \r 或 JSON 转义 \\r\\n / \\n / \\r）。
// 紧随第二个换行标记（空行）时返回 0，杜绝跨段落误吞正文。
function readSingleLineBreakLen(str, pos) {
  const len = str.length;
  let step = 0;
  if (str[pos] === '\r' && str[pos + 1] === '\n') step = 2;
  else if (str[pos] === '\n' || str[pos] === '\r') step = 1;
  else if (str[pos] === '\\' && str[pos + 1] === 'r' && str[pos + 2] === '\\' && str[pos + 3] === 'n') step = 4;
  else if (str[pos] === '\\' && (str[pos + 1] === 'n' || str[pos + 1] === 'r')) step = 2;
  if (step === 0) return 0;

  const next = pos + step;
  if (next < len && isAnyLineBreakAt(str, next)) return 0;
  return step;
}

function readBase64Segment(str, start) {
  const len = str.length;
  let pos = start;
  while (pos < len && isBase64BodyChar(str[pos])) pos += 1;
  const bodyEnd = pos;
  let padCount = 0;
  while (pos < len && str[pos] === '=' && padCount < 2) {
    pos += 1;
    padCount += 1;
  }
  return {
    start,
    bodyEnd,
    bodyLen: bodyEnd - start,
    padCount,
    totalLen: pos - start,
    end: pos
  };
}

function isValidContinuationSegment(str, seg, prevBodyLen = 0) {
  if (seg.totalLen === 0) return false;
  const nextCh = str[seg.end];
  // 带 padding（= 或 ==）：优先按 4 字符对齐判定；长续行带 == 填充也予以接受。
  if (seg.padCount > 0) {
    if (seg.totalLen % 4 === 0) return true;
    return seg.padCount === 2 && seg.bodyLen >= 16;
  }
  // 紧跟 ':' 的通常是英文标题/键名（如 "Caption: a cute cat"）
  if (nextCh === ':') return false;
  // 换行后的短英文驼峰行（如 `NextLineOnly"`）不误吞为 base64 尾段
  if (seg.bodyLen < 16 && /^[A-Z][a-z]+(?:[A-Z][a-z]+)*$/.test(str.slice(seg.start, seg.end))) {
    return false;
  }
  // 标准 MIME 换行续行（至少 16 字符且 4 字符对齐）
  if (seg.bodyLen >= 16 && seg.bodyLen % 4 === 0) return true;
  // 短的最终未填充 base64 行（如 4/8/12 字符），仅在紧跟闭合引号/括号/字符串结尾时接受
  if (seg.bodyLen >= 4 && seg.bodyLen % 4 === 0) {
    if (nextCh === undefined || nextCh === '"' || nextCh === "'" || nextCh === '}' || nextCh === ']') {
      return true;
    }
    if (nextCh === '\\' && str[seg.end + 1] === '"') return true;
  }
  if (prevBodyLen >= 60 && seg.bodyLen >= 4 && (nextCh === undefined || nextCh === '"' || nextCh === "'")) {
    return true;
  }
  return false;
}

function scanBase64Payload(str, startPos) {
  const len = str.length;
  let pos = startPos;
  let totalPayloadChars = 0;
  let lastSeg = readBase64Segment(str, pos);
  if (lastSeg.totalLen === 0) {
    return {
      end: startPos,
      totalPayloadChars: 0,
      consumedTrailingEllipsis: false
    };
  }
  pos = lastSeg.end;
  totalPayloadChars += lastSeg.totalLen;

  // 一旦遇到 '=' / '==' 填充立即终止，绝不跨换行继续吞正文。
  while (lastSeg.padCount === 0 && lastSeg.bodyLen >= 16 && lastSeg.bodyLen % 4 === 0) {
    const lbLen = readSingleLineBreakLen(str, pos);
    if (lbLen === 0) break;
    const nextSeg = readBase64Segment(str, pos + lbLen);
    if (!isValidContinuationSegment(str, nextSeg, lastSeg.bodyLen)) break;
    pos = nextSeg.end;
    totalPayloadChars += nextSeg.totalLen;
    lastSeg = nextSeg;
  }

  let consumedTrailingEllipsis = false;
  if (pos === len - 1 && str[pos] === '…') {
    pos += 1;
    consumedTrailingEllipsis = true;
  }

  return {
    end: pos,
    totalPayloadChars,
    consumedTrailingEllipsis
  };
}

function formatInlineOmittedNotice(mime) {
  const lower = String(mime || '').toLowerCase();
  if (lower.startsWith('audio/')) return `[已省略内联音频数据: ${mime}]`;
  if (lower.startsWith('video/')) return `[已省略内联视频数据: ${mime}]`;
  return `[已省略内联图片数据: ${mime}]`;
}

function foldBase64Payload(str) {
  const empty = { text: str, folded: false };
  if (!str || !/data:(?:image|audio|video)\//i.test(str)) return empty;

  DATA_MEDIA_HEADER_RE.lastIndex = 0;
  let out = '';
  let lastIndex = 0;
  let folded = false;
  let match;

  while ((match = DATA_MEDIA_HEADER_RE.exec(str)) !== null) {
    const matchStart = match.index;
    const headerEnd = DATA_MEDIA_HEADER_RE.lastIndex;
    const mime = match[1];
    const scan = scanBase64Payload(str, headerEnd);

    if (scan.totalPayloadChars >= 32 || scan.consumedTrailingEllipsis) {
      out += str.slice(lastIndex, matchStart);
      out += formatInlineOmittedNotice(mime);
      folded = true;
      lastIndex = scan.end;
      DATA_MEDIA_HEADER_RE.lastIndex = scan.end;
    } else {
      out += str.slice(lastIndex, scan.end);
      lastIndex = scan.end;
      DATA_MEDIA_HEADER_RE.lastIndex = scan.end;
    }
  }

  if (!folded) return empty;
  out += str.slice(lastIndex);
  return { text: out, folded };
}

function foldInlineBase64(value, seen = new WeakSet(), depth = 0, stats = null) {
  if (value == null) return value;
  if (typeof value === 'string') {
    const res = foldBase64Payload(value);
    if (res.folded && stats) stats.folded = true;
    return res.text;
  }
  if (depth > MAX_FOLD_DEPTH) return value;
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => foldInlineBase64(item, seen, depth + 1, stats));
    }
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = foldInlineBase64(child, seen, depth + 1, stats);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function foldRecordFields(record) {
  if (!isPlainObject(record)) return record;
  const stats = { folded: false };
  const callContent = foldInlineBase64(record.callContent, new WeakSet(), 0, stats);
  const returnContent = foldInlineBase64(record.returnContent, new WeakSet(), 0, stats);
  const errorText = foldInlineBase64(record.errorText, new WeakSet(), 0, stats);
  const out = {
    ...record,
    callContent,
    returnContent,
    errorText
  };
  if (stats.folded || record.sanitized === true) {
    out.sanitized = true;
  }
  return out;
}

function buildTruncatedMarker(omittedChars) {
  return `\n...[已省略中间 ${Math.max(0, omittedChars)} 字符]...\n`;
}

// 规划 SQLite 源头头尾切片预算，保证 head + marker + tail <= maxChars（按 Unicode 码点计）。
function planHeadTailBudget(totalLen, maxChars) {
  if (maxChars <= 1) {
    return { mode: 'tiny', head: maxChars, tail: 0, marker: '', omitted: Math.max(0, totalLen - maxChars) };
  }
  const sampleMarkerLen = buildTruncatedMarker(Math.max(1, totalLen)).length;
  if (maxChars < sampleMarkerLen + 2) {
    return {
      mode: 'ellipsis',
      head: maxChars - 1,
      tail: 0,
      marker: '…',
      omitted: Math.max(0, totalLen - (maxChars - 1))
    };
  }
  const contentBudget = maxChars - sampleMarkerLen;
  const head = Math.ceil(contentBudget / 2);
  const tail = Math.floor(contentBudget / 2);
  const omitted = Math.max(0, totalLen - head - tail);
  return { mode: 'head_tail', head, tail, marker: buildTruncatedMarker(omitted), omitted };
}

function isEscapedQuoteAt(str, quoteIndex) {
  let backslashes = 0;
  for (let i = quoteIndex - 1; i >= 0 && str[i] === '\\'; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function unescapeJsonStringFragment(str, { isHead = false } = {}) {
  let out = '';
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const ch = str[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= len) {
      // 头段末尾落单的 '\'（逃逸序列被截断）直接丢弃，避免残骸泄露
      if (!isHead) out += ch;
      break;
    }
    const next = str[i + 1];
    if (next === 'n') { out += '\n'; i += 1; }
    else if (next === 'r') { out += '\r'; i += 1; }
    else if (next === 't') { out += '\t'; i += 1; }
    else if (next === '"') { out += '"'; i += 1; }
    else if (next === '\\') { out += '\\'; i += 1; }
    else if (next === '/') { out += '/'; i += 1; }
    else if (next === 'b') { out += '\b'; i += 1; }
    else if (next === 'f') { out += '\f'; i += 1; }
    else if (next === 'u') {
      const hex = str.slice(i + 2, i + 6);
      if (hex.length < 4 && isHead) break;
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        const code = parseInt(hex, 16);
        if (code >= 0xD800 && code <= 0xDBFF) {
          if (str[i + 6] === '\\' && str[i + 7] === 'u') {
            const lowHex = str.slice(i + 8, i + 12);
            if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
              const lowCode = parseInt(lowHex, 16);
              if (lowCode >= 0xDC00 && lowCode <= 0xDFFF) {
                out += String.fromCharCode(code, lowCode);
                i += 11;
                continue;
              }
            }
            // head 末尾高代理后跟着残缺 \u... 低代理，整对丢弃
            if (isHead && i + 12 > len && /^[0-9a-fA-F]*$/.test(lowHex)) break;
          } else if (isHead && str[i + 6] === '\\' && i + 7 >= len) {
            break;
          }
          if (isHead && i + 6 >= len) break;
          out += `\\u${hex}`;
          i += 5;
          continue;
        }
        if (code >= 0xDC00 && code <= 0xDFFF) {
          // tail 开头遇到被切开的孤立低代理，直接丢弃避免产生非法 UTF-16 码元
          if (!isHead && out.length === 0) {
            i += 5;
            continue;
          }
          out += `\\u${hex}`;
          i += 5;
          continue;
        }
        out += String.fromCharCode(code);
        i += 5;
      } else {
        out += ch;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function analyzeTailJsonState(tail, { initialEscaped = false } = {}) {
  let quoteCount = 0;
  let escaped = initialEscaped;
  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '"') quoteCount += 1;
  }
  const initialInString = quoteCount % 2 === 1;
  let inString = initialInString;
  escaped = initialEscaped;
  let balance = 0;
  let minBalance = 0;
  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') balance += 1;
    else if (ch === '}' || ch === ']') {
      balance -= 1;
      if (balance < minBalance) minBalance = balance;
    }
  }
  return { initialInString, initialDepth: Math.max(0, -minBalance) };
}

function prettyPrintJsonFragment(str, { isTail = false, initialEscaped = false, maxOutputChars = Infinity } = {}) {
  const { initialInString, initialDepth } = isTail
    ? analyzeTailJsonState(str, { initialEscaped })
    : { initialInString: false, initialDepth: 0 };
  let inString = initialInString;
  let escaped = isTail ? initialEscaped : false;
  let depth = initialDepth;
  const parts = [];
  let outLen = 0;
  let consumedRaw = 0;
  let pendingWsRaw = 0;
  const totalRaw = countCodePoints(str);
  const len = str.length;
  const indentOf = (d) => '  '.repeat(Math.min(d, 16));

  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    let token = str[i];
    let step = 1;
    let stepRawCount = 1;
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        token = str.slice(i, i + 2);
        step = 2;
      }
    }

    let emit = '';
    let rawTokenInSuffix = false;
    if (inString) {
      emit = token;
      if (escaped) escaped = false;
      else if (token === '\\') escaped = true;
      else if (token === '"') inString = false;
    } else if (token === '"') {
      inString = true;
      emit = token;
    } else if (token === '{' || token === '[') {
      let j = i + step;
      while (j < len && (str[j] === ' ' || str[j] === '\t' || str[j] === '\r' || str[j] === '\n')) j++;
      const closing = token === '{' ? '}' : ']';
      if (j < len && str[j] === closing) {
        emit = `${token}${closing}`;
        step = (j - i) + 1;
        stepRawCount = countCodePoints(str.slice(i, i + step));
      } else {
        depth += 1;
        emit = `${token}\n${indentOf(depth)}`;
      }
    } else if (token === '}' || token === ']') {
      depth = Math.max(0, depth - 1);
      // tail 首字符就是闭合括号时，省略与 marker 末尾换行重复的前导 '\n'
      const leadingNl = (isTail && parts.length === 0) ? '' : '\n';
      emit = `${leadingNl}${indentOf(depth)}${token}`;
      rawTokenInSuffix = true;
    } else if (token === ',') {
      emit = `,\n${indentOf(depth)}`;
    } else if (token === ':') {
      emit = ': ';
    } else if (token === ' ' || token === '\t' || token === '\r' || token === '\n') {
      i += step - 1;
      pendingWsRaw += 1;
      continue;
    } else {
      emit = token;
    }

    const emitLen = countCodePoints(emit);
    if (!isTail && outLen + emitLen > maxOutputChars) {
      break;
    }
    const wsRaw = pendingWsRaw;
    pendingWsRaw = 0;
    if (isTail) {
      parts.push({ text: emit, emitLen, rawCount: stepRawCount, wsRaw, rawTokenInSuffix });
    } else {
      parts.push(emit);
      consumedRaw += wsRaw + stepRawCount;
    }
    outLen += emitLen;
    i += step - 1;
  }

  if (!isTail) {
    return {
      text: parts.join(''),
      truncatedExtra: Math.max(0, totalRaw - consumedRaw),
      endedInString: inString,
      endedEscaped: inString && escaped
    };
  }

  // tail 精确反向按输出预算拣选，并用原始码点数回算 truncatedExtra（绝不把缩进空格算进省略数）
  if (outLen <= maxOutputChars) {
    let text = '';
    let keptRaw = 0;
    for (let k = 0; k < parts.length; k++) {
      text += parts[k].text;
      keptRaw += (k > 0 ? parts[k].wsRaw : 0) + parts[k].rawCount;
    }
    // 尾部纯空白字符（pendingWsRaw）也算入未截断原文字数
    keptRaw += pendingWsRaw;
    return {
      text,
      truncatedExtra: Math.max(0, totalRaw - keptRaw),
      endedInString: inString,
      endedEscaped: inString && escaped
    };
  }

  const chosen = [];
  let keptOutLen = 0;
  let keptRaw = pendingWsRaw;
  let prevChunkWsRaw = 0;
  for (let k = parts.length - 1; k >= 0; k--) {
    const chunk = parts[k];
    if (keptOutLen + chunk.emitLen <= maxOutputChars) {
      chosen.push(chunk.text);
      keptOutLen += chunk.emitLen;
      keptRaw += chunk.rawCount + prevChunkWsRaw;
      prevChunkWsRaw = chunk.wsRaw;
    } else {
      const rem = maxOutputChars - keptOutLen;
      if (rem > 0) {
        const partial = sliceLastCodePoints(chunk.text, rem);
        if (chunk.rawTokenInSuffix) {
          chosen.push(partial);
          keptOutLen += rem;
          // 原始闭合括号固定在 emit 末尾，只要 rem >= 1 就一定保留了该原始字符
          keptRaw += 1 + prevChunkWsRaw;
        } else if (chunk.rawCount > 1 && /\S/.test(partial)) {
          // 折叠空对象/数组 "{}" / "[]" 切到只剩 "}" / "]"
          chosen.push(partial);
          keptOutLen += rem;
          keptRaw += 1 + prevChunkWsRaw;
        }
      }
      break;
    }
  }
  chosen.reverse();
  return {
    text: chosen.join(''),
    truncatedExtra: Math.max(0, totalRaw - keptRaw),
    endedInString: inString,
    endedEscaped: inString && escaped
  };
}

function clampHeadTailToMaxChars(headText, tailText, marker, maxChars) {
  const markerLen = countCodePoints(marker);
  const headLen = countCodePoints(headText);
  const tailLen = countCodePoints(tailText);
  if (headLen + markerLen + tailLen <= maxChars) {
    return `${headText}${marker}${tailText}`;
  }
  const available = Math.max(0, maxChars - markerLen);
  if (available === 0) {
    return sliceByCodePoints(`${headText}${tailText}`, maxChars).text;
  }
  let headCap = Math.min(headLen, Math.ceil(available / 2));
  let tailCap = Math.min(tailLen, available - headCap);
  if (headCap + tailCap < available) {
    headCap = Math.min(headLen, available - tailCap);
  }
  const clampedHead = headCap < headLen ? sliceByCodePoints(headText, headCap).text : headText;
  const clampedTail = tailCap < tailLen ? sliceLastCodePoints(tailText, tailCap) : tailText;
  return `${clampedHead}${marker}${clampedTail}`;
}

function formatOversizedImageNotice(byteOrCharLen, maxChars, { hasImage = true } = {}) {
  const mb = (byteOrCharLen / (1024 * 1024)).toFixed(1);
  const reason = hasImage ? '且含内联图片，为保护内存已跳过完整展开' : '，为保护内存已跳过完整展开';
  const notice = `[该记录字段体积过大（约 ${mb} MB）${reason}]`;
  return sliceByCodePoints(notice, maxChars).text;
}

function findUnescapedQuote(str, start = 0, end = str.length) {
  let escaped = false;
  for (let i = start; i < end; i++) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') return i;
  }
  return -1;
}

function matchMcpTextWrapperHead(foldedHead) {
  const openMatch = TEXT_CONTENT_WRAPPER_OPEN_RE.exec(foldedHead);
  if (!openMatch) return null;

  let bodyStart = openMatch[0].length;
  const prefixTexts = [];

  for (let blockIdx = 0; blockIdx < MAX_LEADING_TEXT_BLOCKS; blockIdx++) {
    const scanEnd = Math.min(foldedHead.length, bodyStart + MAX_LEADING_BLOCK_SCAN_CHARS);
    const closeQuote = findUnescapedQuote(foldedHead, bodyStart, scanEnd);
    if (closeQuote === -1) break;

    const after = foldedHead.slice(closeQuote + 1);
    const nextMatch = TEXT_CONTENT_WRAPPER_NEXT_BLOCK_RE.exec(after);
    if (nextMatch) {
      prefixTexts.push(unescapeJsonStringFragment(foldedHead.slice(bodyStart, closeQuote)));
      bodyStart = closeQuote + 1 + nextMatch[0].length;
      continue;
    }
    if (TEXT_CONTENT_WRAPPER_SHELL_OUTPUT_SEP_RE.test(after)) {
      return {
        innerHead: foldedHead.slice(bodyStart, closeQuote),
        prefixText: prefixTexts.length > 0 ? `${prefixTexts.join('\n')}\n` : '',
        headComplete: true
      };
    }
    return null;
  }

  // LinuxShellExecutor 记录中 content[0].text 可能在 250KB head 窗口内闭合，其后紧跟 "}],"output":"
  const shellSepPos = findUnescapedQuote(foldedHead, bodyStart, foldedHead.length);
  if (shellSepPos !== -1) {
    if (TEXT_CONTENT_WRAPPER_SHELL_OUTPUT_SEP_RE.test(foldedHead.slice(shellSepPos + 1, shellSepPos + 48))) {
      return {
        innerHead: foldedHead.slice(bodyStart, shellSepPos),
        prefixText: prefixTexts.length > 0 ? `${prefixTexts.join('\n')}\n` : '',
        headComplete: true
      };
    }
    return null;
  }

  return {
    innerHead: foldedHead.slice(bodyStart),
    prefixText: prefixTexts.length > 0 ? `${prefixTexts.join('\n')}\n` : '',
    headComplete: false
  };
}

function findLastUnescapedQuote(str, endExclusive) {
  for (let i = endExclusive - 1; i >= 0; i--) {
    if (str[i] === '"' && !isEscapedQuoteAt(str, i)) return i;
  }
  return -1;
}

function matchShellResultsOutputTail(foldedTail, trimmedEndLen) {
  const scanStart = Math.max(0, trimmedEndLen - MAX_TRAILING_META_SCAN_CHARS);
  const windowStr = foldedTail.slice(scanStart, trimmedEndLen);
  const candidates = [];
  SHELL_RESULTS_OUTPUT_CLOSE_RE.lastIndex = 0;
  let m;
  while ((m = SHELL_RESULTS_OUTPUT_CLOSE_RE.exec(windowStr)) !== null) {
    candidates.push(scanStart + m.index);
  }

  for (let i = 0; i < candidates.length; i++) {
    const closeIdx = candidates[i];
    if (isEscapedQuoteAt(foldedTail, closeIdx)) continue;
    const afterQuote = foldedTail.slice(closeIdx + 1, trimmedEndLen);
    try {
      const parsed = JSON.parse(`{"results":[{"output":""${afterQuote}`);
      if (!isPlainObject(parsed) || !Array.isArray(parsed.results) || parsed.results.length !== 1) continue;
    } catch (_) {
      continue;
    }
    const openIdx = findLastUnescapedQuote(foldedTail, closeIdx);
    if (openIdx === -1) {
      return { innerTail: foldedTail.slice(0, closeIdx), tailComplete: false, fromShellResults: true };
    }
    const beforeOpen = foldedTail.slice(Math.max(0, openIdx - 24), openIdx).trimEnd();
    if (beforeOpen.endsWith('"output":')) {
      return { innerTail: foldedTail.slice(openIdx + 1, closeIdx), tailComplete: true, fromShellResults: true };
    }
    // 切口恰好劈在 tail 开头前几个字符的转义序列（如 `\"` / `\\\"`）中间时，仍视为 results[0].output 尾部片段
    if (openIdx < 16 && !beforeOpen.includes(':')) {
      return { innerTail: foldedTail.slice(0, closeIdx), tailComplete: false, fromShellResults: true };
    }
  }
  return null;
}

function matchMcpTextWrapperTail(foldedTail) {
  const exact = TEXT_CONTENT_WRAPPER_TAIL_EXACT_RE.exec(foldedTail);
  if (exact && !isEscapedQuoteAt(foldedTail, exact.index)) {
    const innerTail = foldedTail.slice(0, exact.index);
    return findUnescapedQuote(innerTail) === -1 ? { innerTail, tailComplete: false, fromShellResults: false } : null;
  }

  const trimmedEndLen = foldedTail.trimEnd().length;
  if (trimmedEndLen === 0 || foldedTail[trimmedEndLen - 1] !== '}') return null;

  const scanStart = Math.max(0, trimmedEndLen - MAX_TRAILING_META_SCAN_CHARS);
  const windowStr = foldedTail.slice(scanStart, trimmedEndLen);
  const candidates = [];
  TEXT_CONTENT_WRAPPER_TAIL_CAND_RE.lastIndex = 0;
  let m;
  while ((m = TEXT_CONTENT_WRAPPER_TAIL_CAND_RE.exec(windowStr)) !== null) {
    candidates.push({ absIndex: scanStart + m.index, endAbs: scanStart + m.index + m[0].length });
  }

  for (let i = candidates.length - 1; i >= 0; i--) {
    const { absIndex, endAbs } = candidates[i];
    if (isEscapedQuoteAt(foldedTail, absIndex)) continue;
    const afterArray = foldedTail.slice(endAbs, trimmedEndLen).trimStart();
    if (afterArray === '}') {
      const innerTail = foldedTail.slice(0, absIndex);
      return findUnescapedQuote(innerTail) === -1 ? { innerTail, tailComplete: false, fromShellResults: false } : null;
    }
    if (!afterArray.startsWith(',')) continue;
    try {
      const parsed = JSON.parse(`{${afterArray.slice(1)}`);
      if (!isPlainObject(parsed)) continue;
    } catch (_) {
      continue;
    }
    const innerTail = foldedTail.slice(0, absIndex);
    if (findUnescapedQuote(innerTail) === -1) {
      return { innerTail, tailComplete: false, fromShellResults: false };
    }
  }

  return matchShellResultsOutputTail(foldedTail, trimmedEndLen);
}

function formatTruncatedField(head, tail, { totalLen, maxChars, budget, isJson = true, meta = null, skipBase64Fold = false } = {}) {
  if (budget.mode === 'tiny') {
    const text = skipBase64Fold
      ? head
      : (() => {
        const res = foldBase64Payload(head);
        if (res.folded && meta) meta.sanitized = true;
        return res.text;
      })();
    return sliceByCodePoints(text, maxChars).text;
  }
  if (budget.mode === 'ellipsis') {
    const text = skipBase64Fold
      ? head
      : (() => {
        const res = foldBase64Payload(head);
        if (res.folded && meta) meta.sanitized = true;
        return res.text;
      })();
    return `${sliceByCodePoints(text, Math.max(0, maxChars - 1)).text}…`;
  }

  let foldedHead = head;
  let foldedTail = tail;
  if (!skipBase64Fold) {
    const headFold = foldBase64Payload(head);
    foldedHead = headFold.text;
    const tailFold = foldBase64Payload(tail);
    foldedTail = tailFold.text;
    if (meta && (headFold.folded || tailFold.folded)) {
      meta.sanitized = true;
    }
  }

  if (!isJson) {
    return clampHeadTailToMaxChars(foldedHead, foldedTail, budget.marker, maxChars);
  }

  // 层 1a：纯 JSON 字符串载荷 "..."
  if (foldedHead.startsWith('"')) {
    const innerHead = foldedHead.slice(1);
    const innerTail = foldedTail.endsWith('"') && !isEscapedQuoteAt(foldedTail, foldedTail.length - 1)
      ? foldedTail.slice(0, -1)
      : foldedTail;
    return clampHeadTailToMaxChars(
      unescapeJsonStringFragment(innerHead, { isHead: true }),
      unescapeJsonStringFragment(innerTail),
      budget.marker,
      maxChars
    );
  }

  // 层 1b：MCP 文本载荷（兼容顶层 status 等短标量字段、前置短 text 块、尾随元数据及 LinuxShellExecutor 重复 results[0].output）
  const headInfo = matchMcpTextWrapperHead(foldedHead);
  const tailInfo = headInfo ? matchMcpTextWrapperTail(foldedTail) : null;
  if (headInfo && tailInfo) {
    const headText = `${headInfo.prefixText}${unescapeJsonStringFragment(headInfo.innerHead, { isHead: !headInfo.headComplete })}`;
    if (headInfo.headComplete && tailInfo.fromShellResults && tailInfo.tailComplete) {
      const dedupeNotice = '\n...[已折叠原记录重复的 output/results 副本]...';
      const noticeLen = countCodePoints(dedupeNotice);
      if (maxChars < noticeLen) {
        return sliceByCodePoints(headText, maxChars).text;
      }
      const trimmedHead = sliceByCodePoints(headText, maxChars - noticeLen).text;
      return `${trimmedHead}${dedupeNotice}`;
    }
    return clampHeadTailToMaxChars(
      headText,
      unescapeJsonStringFragment(tailInfo.innerTail),
      budget.marker,
      maxChars
    );
  }

  // 层 2：复杂嵌套 JSON 对象/数组，线性扫描器轻量缩进美化且严格不超出 maxChars
  if (/^\s*[\[{]/.test(foldedHead)) {
    const sampleMarkerLen = buildTruncatedMarker(Math.max(1, totalLen)).length;
    const available = Math.max(0, maxChars - sampleMarkerLen);
    const headBudget = Math.ceil(available / 2);
    const tailBudget = Math.floor(available / 2);
    const prettyHead = prettyPrintJsonFragment(foldedHead, { isTail: false, maxOutputChars: headBudget });
    // 仅当 head/tail 紧邻（无中间省略、head 未发生折叠或二次裁剪）时，将 head 末尾字符串转义态传递给 tail
    const tailInitialEscaped =
      budget.omitted === 0 &&
      prettyHead.truncatedExtra === 0 &&
      foldedHead === head &&
      prettyHead.endedEscaped;
    const prettyTail = prettyPrintJsonFragment(foldedTail, {
      isTail: true,
      initialEscaped: tailInitialEscaped,
      maxOutputChars: tailBudget
    });
    const finalOmitted = Math.min(totalLen, Math.max(0, budget.omitted + prettyHead.truncatedExtra + prettyTail.truncatedExtra));
    return `${prettyHead.text}${buildTruncatedMarker(finalOmitted)}${prettyTail.text}`;
  }

  return clampHeadTailToMaxChars(foldedHead, foldedTail, budget.marker, maxChars);
}

function resolvePointerReturnContent(record, store) {
  if (isPlainObject(record.returnContent) && isValidQueryRef(record.returnContent.queryRef)) {
    return { content: record.returnContent, fromStore: false };
  }
  if (
    record.toolName === 'ToolCallRecordQuery' &&
    record.truncated === true &&
    typeof record.returnContent === 'string' &&
    typeof store?.getQueryRefPointerById === 'function'
  ) {
    const pointer = store.getQueryRefPointerById(record.id);
    if (isPlainObject(pointer) && isValidQueryRef(pointer.queryRef)) {
      return { content: pointer, fromStore: true };
    }
  }
  return null;
}

// 读侧单层装配（零写盘、零插件层反向依赖、不递归展开嵌套 ToolCallRecordQuery）。
function hydrateRecordForRead(record, { maxChars = undefined, store = null } = {}) {
  if (!isPlainObject(record)) return record;

  const normalizedMaxChars = normalizeMaxChars(maxChars);
  const pointerInfo = resolvePointerReturnContent(record, store);
  const foldedRecord = foldRecordFields(record);

  if (!pointerInfo || !store) {
    return foldedRecord;
  }

  const pointerStats = { folded: false };
  const pointerContent = pointerInfo.fromStore
    ? foldInlineBase64(pointerInfo.content, new WeakSet(), 0, pointerStats)
    : foldedRecord.returnContent;

  const matchedIds = dedupeStrings(pointerContent.queryRef.matchedIds);
  const expandIds = matchedIds.slice(0, MAX_EXPAND_IDS);
  const unexpandedIds = matchedIds.slice(MAX_EXPAND_IDS);

  const expandedRecords = [];
  const deletedIds = [];
  let anyChildTruncated = false;
  let anyChildSanitized = false;

  if (expandIds.length > 0) {
    if (normalizedMaxChars !== null) {
      // 无暗帽：直接使用传入 maxChars 作为总预算均分给展开的子记录（1 条给满，20 条均分）。
      const childMaxChars = Math.max(1, Math.floor(normalizedMaxChars / expandIds.length));
      for (const childId of expandIds) {
        const child = store.getRecordById(childId, { maxChars: childMaxChars });
        if (!child) {
          deletedIds.push(childId);
          continue;
        }
        if (child.truncated === true) anyChildTruncated = true;
        // 严格单层：即使子记录也是 ToolCallRecordQuery，也不再递归展开。
        const foldedChild = foldRecordFields(child);
        if (foldedChild.sanitized === true) anyChildSanitized = true;
        expandedRecords.push(foldedChild);
      }
    } else {
      const fetched = store.getRecordsByIds(expandIds);
      const byId = new Map(fetched.map(item => [item.id, item]));
      for (const childId of expandIds) {
        const child = byId.get(childId);
        if (!child) {
          deletedIds.push(childId);
          continue;
        }
        const foldedChild = foldRecordFields(child);
        if (foldedChild.sanitized === true) anyChildSanitized = true;
        expandedRecords.push(foldedChild);
      }
    }
  }

  const hydratedReturnContent = {
    ...pointerContent,
    expandedRecords,
    expandedCount: expandedRecords.length,
    ...(deletedIds.length > 0 ? { deletedIds } : {}),
    ...(unexpandedIds.length > 0
      ? { truncatedCount: unexpandedIds.length, unexpandedIds }
      : {})
  };

  const result = {
    ...foldedRecord,
    returnContent: hydratedReturnContent
  };

  if (foldedRecord.sanitized === true || pointerStats.folded || anyChildSanitized) {
    result.sanitized = true;
  }

  if (normalizedMaxChars !== null || record.truncated === true || anyChildTruncated || unexpandedIds.length > 0) {
    result.truncated = record.truncated === true || anyChildTruncated || unexpandedIds.length > 0;
  }

  return result;
}

module.exports = {
  QUERY_REF_VERSION,
  MAX_RECORD_CHARS,
  MAX_INLINE_IMAGE_READ_CHARS,
  QUERY_REF_CARD_READ_CAP,
  MAX_EXPAND_IDS,
  buildQueryRef,
  isValidQueryRef,
  collapsePointerReturnContent,
  normalizeMaxChars,
  countCodePoints,
  sliceByCodePoints,
  sliceLastCodePoints,
  foldBase64Payload,
  foldInlineBase64,
  formatOversizedImageNotice,
  planHeadTailBudget,
  formatTruncatedField,
  hydrateRecordForRead
};
