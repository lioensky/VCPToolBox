'use strict';

/**
 * modules/vcpLoop/protocolCorrection.js
 * VCP 工具协议极简纠错模块（仅后端内存态生效，零持久化污染、零流式缓冲阻塞）。
 *
 * 职责边界：
 * 1. 文本协议校验：补足 ToolCallParser.parseBlock 的盲区（未闭合块、重复且不同的 tool_name、
 *    字段分隔符畸变/缺少定界符、保留键名大小写错误、角色名与插件名填反），不依赖下划线私有方法。
 * 2. 原生 FC 诊断：为 admitNativeCalls 拒绝的调用（特别是缺 tool_name 触发 invalid_target 等）
 *    生成清晰中文纠偏提示，挽救原本会直接中断循环的整批被拒场景。
 * 3. ToolExecutor 错位增强：当未找到插件时检测是否与 Agent 角色名/maid 字段填反。
 */

const fs = require('fs');
const path = require('path');
const toolMarkerFuzzyMatcher = require('./toolMarkerFuzzyMatcher');
const dsmlCallAdapter = require('./dsmlCallAdapter');

let defaultAgentManager = null;
try {
  defaultAgentManager = require('../agentManager');
} catch (_) {
  defaultAgentManager = null;
}

const DEFAULT_MAX_CORRECTION_RETRIES = 2;

const RESERVED_KEYS = new Set([
  'tool_name',
  'maid',
  'valet',
  'archery',
  'ink',
  'river',
  'vref',
  'timely_contact',
  'tool_password'
]);

const SYSTEM_RESERVED_ROLES = new Set([
  'maid',
  'valet',
  'assistant',
  'user',
  'system',
  'agent',
  'bot',
  'vcp'
]);

let cachedStaticAgentMap = null;

function getMaxCorrectionRetries(override) {
  if (Number.isInteger(override) && override >= 0) return override;
  const raw = process.env.VCP_PROTOCOL_CORRECTION_RETRIES;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return DEFAULT_MAX_CORRECTION_RETRIES;
}

function getStaticAgentNames() {
  if (cachedStaticAgentMap) return cachedStaticAgentMap;
  const names = new Set();
  const mapPath = path.resolve(__dirname, '../../agent_map.json');
  try {
    if (fs.existsSync(mapPath)) {
      const data = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const k of Object.keys(data)) {
          names.add(k.trim().toLowerCase());
        }
      }
    }
  } catch (_) { /* ignore */ }
  cachedStaticAgentMap = names;
  return cachedStaticAgentMap;
}

function isKnownAgentOrReservedRole(name, agentManager = defaultAgentManager) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (SYSTEM_RESERVED_ROLES.has(lower)) return true;

  if (agentManager && typeof agentManager.isAgent === 'function') {
    try {
      if (agentManager.isAgent(trimmed)) return true;
    } catch (_) { /* ignore */ }
  }
  if (agentManager && agentManager.agentMap instanceof Map) {
    if (agentManager.agentMap.has(trimmed)) return true;
    for (const key of agentManager.agentMap.keys()) {
      if (typeof key === 'string' && key.toLowerCase() === lower) return true;
    }
  }
  return getStaticAgentNames().has(lower);
}

function isKnownPlugin(name, pluginManager) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || !pluginManager || typeof pluginManager.getPlugin !== 'function') return false;
  try {
    return Boolean(pluginManager.getPlugin(trimmed));
  } catch (_) {
    return false;
  }
}

/**
 * 检查 tool_name 与 maid/valet 是否发生角色/插件错位。
 */
function buildRoleToolMismatchHint(toolName, args = {}, options = {}) {
  const pluginManager = options.pluginManager;
  const agentManager = options.agentManager !== undefined ? options.agentManager : defaultAgentManager;
  const cleanToolName = typeof toolName === 'string' ? toolName.trim() : '';
  const maidRaw = typeof args?.maid === 'string' && args.maid.trim()
    ? args.maid.trim()
    : (typeof args?.valet === 'string' ? args.valet.trim() : '');
  const maidKey = typeof args?.valet === 'string' && args.valet.trim() && !String(args?.maid || '').trim()
    ? 'valet'
    : 'maid';

  if (!cleanToolName || cleanToolName.toUpperCase() === 'JEV') {
    return { isMismatch: false, reasonCode: null, hint: '' };
  }

  const toolIsPlugin = isKnownPlugin(cleanToolName, pluginManager);
  if (toolIsPlugin) {
    return { isMismatch: false, reasonCode: null, hint: '' };
  }

  const toolIsRole = isKnownAgentOrReservedRole(cleanToolName, agentManager);
  const maidIsPlugin = Boolean(maidRaw && isKnownPlugin(maidRaw, pluginManager) && !isKnownAgentOrReservedRole(maidRaw, agentManager));

  if (toolIsRole && maidIsPlugin) {
    return {
      isMismatch: true,
      reasonCode: 'ROLE_IN_TOOL_NAME',
      hint: `你把 tool_name 与 ${maidKey} 填反了：tool_name 填成了角色名 "${cleanToolName}"，而 ${maidKey} 填成了插件名 "${maidRaw}"。请将 tool_name 改为 "${maidRaw}"，${maidKey} 改为你的角色署名。`
    };
  }
  if (toolIsRole) {
    return {
      isMismatch: true,
      reasonCode: 'ROLE_IN_TOOL_NAME',
      hint: `tool_name 填成了角色/保留名称 "${cleanToolName}"，而非目标工具插件名；请把署名放在 ${maidKey} 中，并在 tool_name 中填写真实工具名。`
    };
  }
  if (maidIsPlugin) {
    return {
      isMismatch: true,
      reasonCode: 'PLUGIN_IN_MAID',
      hint: `在 ${maidKey} 中误填了插件名 "${maidRaw}"（当前 tool_name 为 "${cleanToolName}"）；请确认 tool_name 填写目标插件，${maidKey} 填写你的角色署名。`
    };
  }

  return { isMismatch: false, reasonCode: null, hint: '' };
}

/**
 * 收集正文中需跳过的保护区间（工具结果汇总域、Markdown 围栏代码块、行内反引号）。
 * 完全独立实现，不依赖 ToolCallParser 任何下划线私有方法。
 */
function collectProtectedRanges(content) {
  if (!content || typeof content !== 'string') return [];
  const ranges = [];
  const len = content.length;
  const TOOL_RESULT_OPEN = '[[VCP调用结果信息汇总:';
  const TOOL_RESULT_CLOSE = 'VCP调用结果结束]]';
  const ROLE_USER_OPEN = '<<<[ROLE_DIVIDE_USER]>>>';
  const ROLE_USER_CLOSE = '<<<[END_ROLE_DIVIDE_USER]>>>';
  const EMOTICONS = ['(`・ω・´)ゞ', '(・`ω´・)', '(`・ω・´)', '(`･ω･´)'];

  const isEmoticonBacktick = (idx) => EMOTICONS.some(emo => {
    const offset = emo.indexOf('`');
    return idx >= offset && content.startsWith(emo, idx - offset);
  });

  const countRun = (idx, ch) => {
    let c = idx;
    while (c < len && content[c] === ch) c += 1;
    return c - idx;
  };

  const findLineEnd = (idx) => {
    const nl = content.indexOf('\n', idx);
    return nl === -1 ? len : nl;
  };

  const lineStartAt = (idx) => (idx === 0 ? 0 : content.lastIndexOf('\n', idx - 1) + 1);

  let cursor = 0;
  while (cursor < len) {
    if (content.startsWith(TOOL_RESULT_OPEN, cursor)) {
      let depth = 1;
      let scan = cursor + TOOL_RESULT_OPEN.length;
      let nextOpen = content.indexOf(TOOL_RESULT_OPEN, scan);
      let regionEnd = len;
      while (scan <= len) {
        const nextClose = content.indexOf(TOOL_RESULT_CLOSE, scan);
        if (nextClose === -1) {
          regionEnd = len;
          break;
        }
        if (nextOpen !== -1 && nextOpen < nextClose) {
          depth += 1;
          scan = nextOpen + TOOL_RESULT_OPEN.length;
          nextOpen = content.indexOf(TOOL_RESULT_OPEN, scan);
          continue;
        }
        depth -= 1;
        scan = nextClose + TOOL_RESULT_CLOSE.length;
        if (depth === 0) {
          regionEnd = scan;
          break;
        }
        if (nextOpen !== -1 && nextOpen < scan) {
          nextOpen = content.indexOf(TOOL_RESULT_OPEN, scan);
        }
      }
      ranges.push({ start: cursor, end: regionEnd, kind: 'tool-result' });
      cursor = regionEnd;
      continue;
    }

    if (content.startsWith(ROLE_USER_OPEN, cursor)) {
      const closeIdx = content.indexOf(ROLE_USER_CLOSE, cursor + ROLE_USER_OPEN.length);
      const regionEnd = closeIdx === -1 ? len : closeIdx + ROLE_USER_CLOSE.length;
      ranges.push({ start: cursor, end: regionEnd, kind: 'role-user' });
      cursor = regionEnd;
      continue;
    }

    const ch = content[cursor];
    if (ch === '`' || ch === '~') {
      const runLen = countRun(cursor, ch);
      const lineStart = lineStartAt(cursor);
      const prefix = content.slice(lineStart, cursor);
      const lineEnd = findLineEnd(cursor + runLen);
      const infoString = content.slice(cursor + runLen, lineEnd);

      const isValidFenceOpen =
        runLen >= 3 &&
        /^[ \t]{0,3}$/.test(prefix) &&
        (ch !== '`' || !infoString.includes('`'));

      if (isValidFenceOpen) {
        let scanLineStart = lineEnd < len ? lineEnd + 1 : len;
        let fenceEnd = len;
        while (scanLineStart <= len) {
          const scanLineEnd = findLineEnd(scanLineStart);
          let mStart = scanLineStart;
          let indent = 0;
          while (
            mStart < scanLineEnd &&
            indent < 3 &&
            (content[mStart] === ' ' || content[mStart] === '\t')
          ) {
            mStart += 1;
            indent += 1;
          }
          if (content[mStart] === ch) {
            const closeLen = countRun(mStart, ch);
            const trailing = content.slice(mStart + closeLen, scanLineEnd);
            if (closeLen >= runLen && /^[ \t]*\r?$/.test(trailing)) {
              fenceEnd = scanLineEnd < len ? scanLineEnd + 1 : scanLineEnd;
              break;
            }
          }
          if (scanLineEnd >= len) break;
          scanLineStart = scanLineEnd + 1;
        }
        ranges.push({ start: cursor, end: fenceEnd, kind: 'fence' });
        cursor = fenceEnd;
        continue;
      }

      if (ch === '`') {
        if (runLen === 1 && isEmoticonBacktick(cursor)) {
          cursor += 1;
          continue;
        }
        const contentStart = cursor + runLen;
        const remainder = content.slice(contentStart);
        const paraBoundary = /\r?\n[ \t]*\r?\n/.exec(remainder);
        const limit = paraBoundary ? contentStart + paraBoundary.index : len;

        let scan = contentStart;
        let inlineEnd = -1;
        while (scan < limit) {
          const nextBt = content.indexOf('`', scan);
          if (nextBt === -1 || nextBt >= limit) break;
          const closeLen = countRun(nextBt, '`');
          if (closeLen === runLen) {
            inlineEnd = nextBt + closeLen;
            break;
          }
          scan = nextBt + closeLen;
        }
        if (inlineEnd !== -1) {
          ranges.push({ start: cursor, end: inlineEnd, kind: 'inline' });
          cursor = inlineEnd;
          continue;
        }
        cursor += runLen;
        continue;
      }
    }
    cursor += 1;
  }

  return ranges;
}

function findContainingRange(ranges, idx) {
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (idx < r.start) return null;
    if (idx < r.end) return r;
  }
  return null;
}

function findWrapperMarker(content, fromIndex, fuzzy, label) {
  // 扫描范围比可执行范围宽：即使括号缺失，也要识别并送入协议纠错。
  // 匹配完整的尖括号序列，避免把畸变外框的一部分误认成标准标记。
  const re = new RegExp(`(?<!<)(<+)(\\[?)${label}(\\]?)(>+)`, 'gi');
  re.lastIndex = fromIndex;
  const m = re.exec(content);
  if (!m) return null;

  const isCanonical = m[0] === `<<<[${label}]>>>`;
  const isFuzzyAccepted = fuzzy && m[2] && m[3] &&
    m[1].length >= 2 && m[1].length <= 4 &&
    m[4].length >= 2 && m[4].length <= 4;
  return { index: m.index, marker: m[0], malformedWrapper: !(isCanonical || isFuzzyAccepted) };
}

function findBlockEndSkippingEscape(content, fromIndex, fuzzy) {
  let cursor = fromIndex;
  const escapeStartRegex = toolMarkerFuzzyMatcher.getEscapeStartRegex(false);
  const escapeEndRegex = toolMarkerFuzzyMatcher.getEscapeEndRegex(false);

  while (cursor < content.length) {
    const remaining = content.slice(cursor);
    const escOpen = escapeStartRegex.exec(remaining);
    const nextEscapeStart = escOpen ? cursor + escOpen.index : -1;
    const endMatch = findWrapperMarker(content, cursor, fuzzy, 'END_TOOL_REQUEST');
    if (!endMatch) return null;
    if (nextEscapeStart === -1 || endMatch.index < nextEscapeStart) {
      return endMatch;
    }
    const afterOpen = nextEscapeStart + escOpen[0].length;
    const escClose = escapeEndRegex.exec(content.slice(afterOpen));
    if (!escClose) {
      return { unclosedEscape: true, fallbackEndMatch: endMatch };
    }
    cursor = afterOpen + escClose.index + escClose[0].length;
  }
  return null;
}

/**
 * 独立扫描块内字段，检测 ToolCallParser.parseBlock 的所有盲区：
 * - 空块 / 未闭合定界符或 ESCAPE
 * - 使用 = 或全角 ： 作为键值分隔符
 * - 缺少「始」...「末」包裹（如裸值或引号值）
 * - 保留键名大小写错误（如 Tool_Name / Maid）
 * - 同一块内出现多个 tool_name 且值不同（绝不能覆盖后执行最后一个）
 * - 缺失 tool_name 与 jev
 */
function inspectBlockFields(blockBody, fuzzy) {
  const trimmed = (blockBody || '').trim();
  if (!trimmed) {
    return { errorCode: 'EMPTY_TOOL_BLOCK', message: '工具调用块为空，缺少必填字段（如 tool_name、maid 等）。' };
  }

  let cursor = 0;
  const len = blockBody.length;
  const toolNames = [];
  const jevs = [];
  const maids = [];
  const valets = [];
  const wsCommaRe = /[\s,，\uFEFF\u200B]+/y;
  const keySepRe = /([A-Za-z0-9_]+)[ \t]*([:=：])\s*/y;
  const escapeStartAnchored = toolMarkerFuzzyMatcher.getEscapeStartRegex(true);
  const escapeEndGlobal = toolMarkerFuzzyMatcher.getEscapeEndRegex(false);

  const matchFieldStart = (pos) => {
    const slice = blockBody.slice(pos);
    const allowed = fuzzy ? ['「始」', '{始}', '{始」', '「始}'] : ['「始」'];
    for (const c of allowed) {
      if (slice.startsWith(c)) return { marker: c, fuzzyMismatch: false };
    }
    if (fuzzy) {
      const m = /^[「{]始(?!ESCAPE)(?:[^\r\n「{]*?[」}])/i.exec(slice);
      if (m) return { marker: m[0], fuzzyMismatch: false };
    } else {
      const m = /^(\{始\}|\{始」|「始\}|[「{]始(?!ESCAPE)[^\r\n「{]*?[」}])/.exec(slice);
      if (m) return { marker: m[0], fuzzyMismatch: true };
    }
    return null;
  };

  const findFieldEnd = (pos) => {
    const candidates = fuzzy ? ['「末」', '{末}', '{末」', '「末}'] : ['「末」'];
    let best = null;
    for (const c of candidates) {
      const idx = blockBody.indexOf(c, pos);
      if (idx !== -1 && (!best || idx < best.index)) {
        best = { index: idx, marker: c };
      }
    }
    if (fuzzy) {
      const re = /[「{]末(?!ESCAPE)(?:[^\r\n「{]*?[」}])/gi;
      re.lastIndex = pos;
      const m = re.exec(blockBody);
      if (m && (!best || m.index < best.index)) {
        best = { index: m.index, marker: m[0] };
      }
    }
    return best;
  };

  while (cursor < len) {
    wsCommaRe.lastIndex = cursor;
    const ws = wsCommaRe.exec(blockBody);
    if (ws) cursor += ws[0].length;
    if (cursor >= len) break;

    if (blockBody.startsWith('//', cursor)) {
      const nl = blockBody.indexOf('\n', cursor);
      cursor = nl === -1 ? len : nl + 1;
      continue;
    }

    keySepRe.lastIndex = cursor;
    const keyMatch = keySepRe.exec(blockBody);
    if (!keyMatch) {
      const lineEnd = blockBody.indexOf('\n', cursor);
      const snippet = blockBody.slice(cursor, lineEnd === -1 ? Math.min(len, cursor + 40) : Math.min(lineEnd, cursor + 40)).trim();
      return {
        errorCode: 'SYNTAX_DISTORTION',
        message: `工具块内存在无法解析的语法片段 "${snippet}"；每个字段必须严格按 \`字段名:「始」值「末」\` 格式书写。`
      };
    }

    const key = keyMatch[1];
    const sep = keyMatch[2];
    cursor += keyMatch[0].length;

    if (sep !== ':') {
      return {
        errorCode: 'SYNTAX_DISTORTION',
        message: `字段 "${key}" 使用了 "${sep}" 作为分隔符，必须使用半角冒号 ":"（如 \`${key}:「始」...「末」\`）。`
      };
    }

    if (RESERVED_KEYS.has(key.toLowerCase()) && !RESERVED_KEYS.has(key)) {
      return {
        errorCode: 'INVALID_KEY_CASING',
        message: `保留字段 "${key}" 大小写错误，必须使用全小写 "${key.toLowerCase()}"。`
      };
    }

    const escStart = escapeStartAnchored.exec(blockBody.slice(cursor));
    let rawValue = '';
    if (escStart) {
      cursor += escStart[0].length;
      const escEnd = escapeEndGlobal.exec(blockBody.slice(cursor));
      if (!escEnd) {
        return {
          errorCode: 'UNCLOSED_ESCAPE',
          message: `字段 "${key}" 使用了「始ESCAPE」但缺少配对的「末ESCAPE」闭合标记。`
        };
      }
      rawValue = blockBody.slice(cursor, cursor + escEnd.index);
      cursor += escEnd.index + escEnd[0].length;
    } else {
      const startMarker = matchFieldStart(cursor);
      if (!startMarker) {
        return {
          errorCode: 'SYNTAX_DISTORTION',
          message: `字段 "${key}" 的值缺少标准包裹符「始」...「末」（请勿使用引号或裸值，必须写成 \`${key}:「始」内容「末」\`）。`
        };
      }
      if (startMarker.fuzzyMismatch) {
        return {
          errorCode: 'SYNTAX_DISTORTION',
          message: `字段 "${key}" 使用了非标准起止符号 "${startMarker.marker}"，请严格使用「始」和「末」。`
        };
      }
      cursor += startMarker.marker.length;
      const endMarker = findFieldEnd(cursor);
      if (!endMarker) {
        return {
          errorCode: 'UNCLOSED_DELIMITER',
          message: `字段 "${key}" 使用了「始」但缺少配对的「末」闭合标记。`
        };
      }
      rawValue = blockBody.slice(cursor, endMarker.index);
      cursor += endMarker.index - cursor + endMarker.marker.length;
    }

    const trimmedValue = rawValue.trim();
    if (key === 'tool_name') {
      toolNames.push(trimmedValue);
    } else if (key.toLowerCase() === 'jev') {
      jevs.push(trimmedValue);
    } else if (key === 'maid') {
      maids.push(trimmedValue);
    } else if (key === 'valet') {
      valets.push(trimmedValue);
    }
  }

  const nonEmptyToolNames = toolNames.filter(Boolean);
  const nonEmptyJevs = jevs.filter(Boolean);

  if (toolNames.length > 0 && nonEmptyToolNames.length === 0 && nonEmptyJevs.length === 0) {
    return {
      errorCode: 'MISSING_TOOL_NAME',
      message: 'tool_name 字段不能为空，请填写具体的工具插件名。'
    };
  }

  if (toolNames.length > 1) {
    const distinct = [...new Set(nonEmptyToolNames)];
    if (distinct.length > 1 || (nonEmptyToolNames.length > 0 && new Set(toolNames).size > 1)) {
      return {
        errorCode: 'DUPLICATE_CONFLICTING_TOOL_NAME',
        message: `同一工具调用块内出现了多个冲突的 tool_name（${toolNames.map(n => `"${n}"`).join('、')}）。每个 <<<[TOOL_REQUEST]>>> 块只能指定一个 tool_name，如需调用多个工具请拆分为多个独立调用块。`
      };
    }
  }

  if (jevs.length > 1 && new Set(jevs).size > 1) {
    return {
      errorCode: 'DUPLICATE_KEY_CONFLICT',
      message: '同一工具调用块内重复定义了值不同的 jev / JEV 字段，导致语义指令冲突；如需执行多个指令请拆分为多个独立调用块。'
    };
  }

  if (maids.length > 0 && valets.length > 0) {
    return {
      errorCode: 'DUPLICATE_KEY_CONFLICT',
      message: '同一工具调用块内不能同时混用 maid 与 valet 署名字段，请只保留其中一个。'
    };
  }

  if (maids.length > 1 && new Set(maids).size > 1) {
    return {
      errorCode: 'DUPLICATE_KEY_CONFLICT',
      message: `同一工具调用块内重复定义了值不同的 maid 署名（${maids.map(n => `"${n}"`).join('、')}），请保持唯一署名。`
    };
  }

  if (valets.length > 1 && new Set(valets).size > 1) {
    return {
      errorCode: 'DUPLICATE_KEY_CONFLICT',
      message: `同一工具调用块内重复定义了值不同的 valet 署名（${valets.map(n => `"${n}"`).join('、')}），请保持唯一署名。`
    };
  }

  if (nonEmptyToolNames.length === 0 && nonEmptyJevs.length === 0) {
    return {
      errorCode: 'MISSING_TOOL_NAME',
      message: '工具调用块缺少必填字段 tool_name（或实验性虚拟字段 JEV）。'
    };
  }

  return null;
}

/**
 * 校验并提取 AI 回复文本中的工具调用（支持返回正常调用与协议错误列表）。
 * @returns {{ validCalls: Array, protocolErrors: Array, hasUnclosedBlock: boolean }}
 */
function inspectTextToolCalls(content, options = {}) {
  const {
    ToolCallParser,
    pluginManager,
    agentManager = defaultAgentManager,
    fuzzyToolMatching = toolMarkerFuzzyMatcher.isEnabled()
  } = options;

  if (!content || typeof content !== 'string') {
    return { validCalls: [], protocolErrors: [], hasUnclosedBlock: false };
  }

  // 上游把原生 DSML 工具调用写进正文时，先翻译成标准 VCP 块再走后续校验；
  // 否则整轮会当成普通散文，既不执行工具也不报协议错误。
  let dsmlConverted = 0;
  if (dsmlCallAdapter.hasDsmlCall(content)) {
    const adapted = dsmlCallAdapter.adapt(content);
    dsmlConverted = adapted.converted;
    content = adapted.text;
  }

  const hasFullParser = ToolCallParser && typeof ToolCallParser.parseBlock === 'function';
  const stripped = (ToolCallParser && typeof ToolCallParser.stripReasoningBlocks === 'function')
    ? ToolCallParser.stripReasoningBlocks(content)
    : content;

  const protectedRanges = collectProtectedRanges(stripped);
  const validCalls = [];
  const protocolErrors = [];
  let hasUnclosedBlock = false;
  let offset = 0;
  let blockIndex = 0;

  while (offset < stripped.length) {
    const startMatch = findWrapperMarker(stripped, offset, fuzzyToolMatching, 'TOOL_REQUEST');
    if (!startMatch) break;

    const containing = findContainingRange(protectedRanges, startMatch.index);
    if (containing) {
      offset = containing.end;
      continue;
    }

    const bodyStart = startMatch.index + startMatch.marker.length;
    const endMatch = findBlockEndSkippingEscape(stripped, bodyStart, fuzzyToolMatching);
    const malformedWrapper = startMatch.malformedWrapper ? startMatch : (endMatch?.malformedWrapper ? endMatch : null);
    if (malformedWrapper) {
      blockIndex += 1;
      protocolErrors.push({
        blockIndex,
        errorCode: 'SYNTAX_DISTORTION',
        message: `第 ${blockIndex} 个工具块外框标记写成了 "${malformedWrapper.marker}"，请使用 <<<[TOOL_REQUEST]>>> 与 <<<[END_TOOL_REQUEST]>>>。`
      });
      const close = endMatch?.fallbackEndMatch ?? endMatch;
      if (!close) {
        hasUnclosedBlock = true;
        break;
      }
      offset = close.index + close.marker.length;
      continue;
    }

    if (!endMatch) {
      blockIndex += 1;
      hasUnclosedBlock = true;
      protocolErrors.push({
        blockIndex,
        errorCode: 'UNCLOSED_TOOL_BLOCK',
        message: `第 ${blockIndex} 个工具调用块开启了 <<<[TOOL_REQUEST]>>>，但缺少闭合标记 <<<[END_TOOL_REQUEST]>>>（若参数内含工具协议字面量，请改用「始ESCAPE」...「末ESCAPE」）。`
      });
      break;
    }

    if (endMatch.unclosedEscape) {
      blockIndex += 1;
      protocolErrors.push({
        blockIndex,
        errorCode: 'UNCLOSED_ESCAPE',
        message: `第 ${blockIndex} 个工具调用块内使用了「始ESCAPE」但缺少配对的「末ESCAPE」闭合标记。`
      });
      offset = endMatch.fallbackEndMatch.index + endMatch.fallbackEndMatch.marker.length;
      continue;
    }

    blockIndex += 1;
    const blockBody = stripped.slice(bodyStart, endMatch.index);
    offset = endMatch.index + endMatch.marker.length;

    const fieldErr = inspectBlockFields(blockBody, fuzzyToolMatching);
    if (fieldErr) {
      protocolErrors.push({ blockIndex, ...fieldErr });
      continue;
    }

    if (!hasFullParser) {
      continue;
    }

    const parsed = ToolCallParser.parseBlock(blockBody);
    if (!parsed) {
      protocolErrors.push({
        blockIndex,
        errorCode: 'MALFORMED_BLOCK_SYNTAX',
        message: `第 ${blockIndex} 个工具块无法被解析器识别，请检查字段格式是否为 \`key:「始」value「末」\`。`
      });
      continue;
    }

    const mismatch = buildRoleToolMismatchHint(parsed.name, parsed.args, { pluginManager, agentManager });
    if (mismatch.isMismatch) {
      protocolErrors.push({
        blockIndex,
        errorCode: mismatch.reasonCode,
        message: `第 ${blockIndex} 个工具调用发生错位：${mismatch.hint}`
      });
      continue;
    }

    validCalls.push(parsed);
  }

  if (!hasFullParser && protocolErrors.length === 0) {
    const fallbackParsed = typeof ToolCallParser?.parse === 'function' ? ToolCallParser.parse(content) : [];
    return {
      validCalls: Array.isArray(fallbackParsed) ? fallbackParsed : [],
      protocolErrors: [],
      hasUnclosedBlock: false
    };
  }

  if (dsmlConverted > 0) {
    console.warn(`[VCP DSML] 正文中的 DSML 工具调用已转换为标准协议块：converted=${dsmlConverted} validCalls=${validCalls.length}`);
  }

  return { validCalls, protocolErrors, hasUnclosedBlock, dsmlConverted };
}

/**
 * 为文本协议错误构造给模型的极简纠错提示（仅进入内存循环，不入库）。
 */
function buildTextCorrectionPrompt(protocolErrors) {
  const list = (Array.isArray(protocolErrors) ? protocolErrors : [])
    .slice(0, 6)
    .map((err, idx) => `${idx + 1}. [${err.errorCode}] ${err.message}`)
    .join('\n');

  return [
    '[系统纠错提示] 你上一轮输出的工具调用未通过 VCP 协议校验，工具未执行：',
    list,
    '',
    '请直接修正以上问题并重新输出完整的工具调用块（保持全小写保留键名、使用冒号与「始」...「末」包裹、每个块只写一个 tool_name、末尾用 <<<[END_TOOL_REQUEST]>>> 闭合）：',
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」你的署名「末」,',
    'tool_name:「始」目标工具名「末」,',
    'command:「始」工具参数「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
}

/**
 * 当同一轮存在部分合法块和部分坏块时，为坏块构造伪工具结果，随本轮工具返回一并喂回模型。
 */
function createTextProtocolErrorResult(protocolError) {
  const msg = `[工具协议格式错误: ${protocolError?.errorCode || 'INVALID_FORMAT'}] ${protocolError?.message || '工具调用格式无效，请修正后重新调用。'}`;
  return {
    name: `VCP协议校验(第${protocolError?.blockIndex || '?'}块)`,
    parts: [{ type: 'text', text: msg }]
  };
}

/**
 * 为原生 FC 被拒批次生成人类/AI 均可读的精准原因诊断。
 */
function diagnoseNativeBatch(rawEntries, batch, pluginManager) {
  const entries = Array.isArray(rawEntries) ? rawEntries : [];
  const rejected = Array.isArray(batch?.rejected) ? batch.rejected : [];
  const diagnostics = [];

  for (const item of rejected.slice(0, 12)) {
    const colonIdx = String(item).indexOf(':');
    const idxStr = colonIdx === -1 ? item : item.slice(0, colonIdx);
    const reason = colonIdx === -1 ? 'invalid_call' : item.slice(colonIdx + 1);
    const idx = Number(idxStr);
    const rawEntry = Number.isInteger(idx) && idx >= 0 ? entries[idx] : null;
    const fn = rawEntry?.function ?? rawEntry?.functionCall;
    const fnName = fn?.name;

    let detail;
    if (reason === 'invalid_target') {
      detail = fnName === 'vcptools'
        ? '调用 vcptools 缺少非空字符串参数 "tool_name"（或 "JEV" 表达式），导致无法定位目标工具。'
        : '工具目标无效（缺少合法 tool_name 或 call.id）。';
    } else if (reason === 'invalid_json') {
      detail = `工具 "${fnName || 'unknown'}" 的 arguments 不是合法的 JSON 字符串。`;
    } else if (reason === 'expected_object') {
      detail = `工具 "${fnName || 'unknown'}" 的参数必须是 JSON 对象（{...}）。`;
    } else if (reason === 'unknown_or_conflicting_name') {
      detail = typeof fnName === 'string' && fnName
        ? (isKnownPlugin(fnName, pluginManager)
          ? `直调工具 "${fnName}" 的参数中出现了冲突的 tool_name 或非法的 JEV 字段。`
          : `未知工具 "${fnName}"；若想调用系统插件，请使用函数 vcptools 并在参数中传入正确的 tool_name。`)
        : '函数名缺失或无效。';
    } else if (reason === 'fragment_conflict' || reason === 'unbound_index' || reason === 'mixed_envelopes' || reason === 'invalid_fragment') {
      detail = `流式函数调用分片损坏（${reason}），请重新生成完整的工具调用参数。`;
    } else {
      detail = `工具调用格式无效（${reason}）。`;
    }

    diagnostics.push({ index: Number.isInteger(idx) ? idx : -1, reason, fnName: fnName || null, detail });
  }

  return diagnostics;
}

/**
 * 为原生 FC 全部被拒生成内存级重发纠偏提示（不污染持久化上下文）。
 */
function buildNativeCorrectionPrompt(diagnostics) {
  const lines = (Array.isArray(diagnostics) ? diagnostics : [])
    .slice(0, 8)
    .map((d, i) => `${i + 1}. [序号 ${d.index >= 0 ? d.index : '?'} / ${d.reason}] ${d.detail}`)
    .join('\n');

  return [
    '[系统纠错提示] 你上一轮发起的原生 Function Calling 工具调用未通过格式校验，本批未执行：',
    lines || '1. 原生工具调用参数不完整或格式无效。',
    '',
    '若使用 `vcptools`，必须在 JSON 参数对象中明确填写非空字段 `tool_name`（以及该工具所需的其他参数，如 `maid`、`command` 等）；或者如果是通用语义路由，则传入非空 `JEV` 字符串。请立即修正后重新发起工具调用。'
  ].join('\n');
}

module.exports = {
  DEFAULT_MAX_CORRECTION_RETRIES,
  getMaxCorrectionRetries,
  isKnownAgentOrReservedRole,
  buildRoleToolMismatchHint,
  collectProtectedRanges,
  inspectBlockFields,
  inspectTextToolCalls,
  buildTextCorrectionPrompt,
  createTextProtocolErrorResult,
  diagnoseNativeBatch,
  buildNativeCorrectionPrompt
};
