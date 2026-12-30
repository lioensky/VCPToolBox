'use strict';

const OPERATIONAL_CLI_RE = /\b(?:git\s+(?:push|pull|commit|checkout|reset|rebase|tag|status|diff|merge|clone)|npm\s+(?:run|install|test|ci|exec)|npx\s+|node\s+(?:--?[a-z]|\S+\.m?js)|pnpm\s+|yarn\s+|docker\s+|curl\s+-|powershell|pwsh|chmod\s+|mkdir\s+|rm\s+-rf|select\s+\*|sqlite3\s+)\b/i;
const TECH_PROPER_NOUN_RE = /\b(?:node|vue|react|next|nuxt|three|chart|d3|p5|electron|express|nest|solid|svelte|ember|backbone|babylon|pixi|anime|day|moment)\.js\b/gi;
const OPERATIONAL_PATH_RE = /(?:[A-Za-z]:[\\/]|\/(?:usr|etc|var|home|opt|src|Plugin|routes|modules|services|store)\/|(?<![.\w])[A-Za-z0-9_][\w.-]*\.(?:m?js|cjs|ts|tsx|vue|py|json|sqlite3?|sql|sh|ps1|bat|env)(?::\d+)?\b)/;
const OPERATIONAL_ENV_RE = /(?:^|[\s，。；：、（）()'"`]|[\u0080-\uFFFF])[A-Z][A-Z0-9_]{1,}\s*=\s*[^\s，。；：、（）()'"`]+/;
const OPERATIONAL_PARAM_RE = /(?:^|[\s，。；：、（）()'"`]|[\u0080-\uFFFF])--[a-z0-9][\w-]{2,}(?:=|\b)|\b(?:localhost|127\.0\.0\.1):\d{2,5}\b|\bcommit\s+[0-9a-f]{7,40}\b/i;

const SOURCE_TOKEN_RE = /\[src:([^\]]+)\]/g;
const BOILERPLATE_PREFIX_RE = /^(?:闲时反刍(?:自动提炼|印证|再次印证)?|管理端添加|管理端升格|历史经验整理)[:：]?\s*/;

function normalizePolicyText(s) {
  return String(s || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigramSet(s) {
  const chars = Array.from(s);
  const out = new Set();
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

function policyBigramSimilarity(a, b) {
  const na = normalizePolicyText(a);
  const nb = normalizePolicyText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ca = Array.from(na);
  const cb = Array.from(nb);
  if (ca.length < 4 || cb.length < 4) return 0;
  const setA = bigramSet(na);
  const setB = bigramSet(nb);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const g of setA) {
    if (setB.has(g)) inter += 1;
  }
  return inter / (setA.size + setB.size - inter);
}

/**
 * Value admission gate for TimeGrain experiences / habits (D10, R25).
 * Blocks raw CLI commands, file paths, env assignments, CLI flags, localhost ports, and commit refs.
 * Allows genuine behavioral, relational, aesthetic, or engineering judgment principles across all scenes.
 */
function assessExperienceAdmission({ scene = 'global', triggerCue = '', guidance = '' } = {}) {
  void scene;
  const cleanGuidance = String(guidance || '').trim();
  if (!cleanGuidance) {
    return { allowed: false, reason: 'empty_guidance' };
  }
  const combined = `${String(triggerCue || '').trim()} ${cleanGuidance}`.trim();
  const sanitizedForPath = combined.replace(TECH_PROPER_NOUN_RE, ' ');
  if (
    OPERATIONAL_CLI_RE.test(combined) ||
    OPERATIONAL_PATH_RE.test(sanitizedForPath) ||
    OPERATIONAL_ENV_RE.test(combined) ||
    OPERATIONAL_PARAM_RE.test(combined)
  ) {
    return { allowed: false, reason: 'operational_command_or_path' };
  }
  return { allowed: true, reason: null };
}

function extractSourceTokens(evidenceNote = '') {
  const tokens = new Set();
  const str = String(evidenceNote || '');
  SOURCE_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = SOURCE_TOKEN_RE.exec(str)) !== null) {
    const t = String(m[1] || '').trim();
    if (t) tokens.add(t);
  }
  return tokens;
}

function attachSourceToken(evidenceNote = '', sourceKey = '') {
  const cleanNote = String(evidenceNote || '').trim();
  const cleanKey = String(sourceKey || '').trim().replace(/[\[\]]/g, '');
  if (!cleanKey) return cleanNote;
  const tag = `[src:${cleanKey}]`;
  if (cleanNote.includes(tag)) return cleanNote;
  return cleanNote ? `${cleanNote} ${tag}` : tag;
}

function stripEvidenceBoilerplate(text) {
  return String(text || '')
    .replace(SOURCE_TOKEN_RE, '')
    .trim()
    .replace(BOILERPLATE_PREFIX_RE, '')
    .trim();
}

/**
 * Detect whether a new evidence note describes the same underlying event
 * as an already-recorded evidence segment (e.g. diary summarizing the same chat).
 */
function isSameEventEvidence(existingEvidenceNote = '', newEvidenceNote = '') {
  const cleanNew = stripEvidenceBoilerplate(newEvidenceNote);
  if (normalizePolicyText(cleanNew).length < 5) return false;
  const segments = String(existingEvidenceNote || '')
    .split(/[;；]+/)
    .map((s) => stripEvidenceBoilerplate(s))
    .filter((s) => normalizePolicyText(s).length >= 5);
  for (const seg of segments) {
    if (policyBigramSimilarity(seg, cleanNew) >= 0.58) {
      return true;
    }
  }
  return false;
}

const DOUBLE_NEGATION_RE = /(?:不得不|不能不|不可不|未尝不|无不|并非不|不是不)/g;
const A_NOT_A_RE = /([是否需能会可好行对妥当够愿敢该要懂明清方])(?:[\u4e00-\u9fa5])?不\1/g;
const NEUTRAL_NEG_WORD_RE = /(?:不同|不少|不仅|不但|不过|不妨|不论|不管|无论|无关|无妨|不知不觉|不经意|不一定|不确定|拿不准|差不多|好不容易|时不时|动不动|非常|非凡|不至于|不光|不止)/g;
const NEGATION_MARKER_RE = /(?:不要|不用|不必|不可|不该|不应该|不宜|不得|不许|不能|不再|绝不|切勿|请勿|切忌|严禁|禁止|避免|无需|无须|勿|别|忌|没有|没|不|减少|克制|少(?=[问说提给用做催追讲写打干插展开解释打断追问干预说教])|\b(?:do\s+not|don't|never|avoid|refrain|stop|no\s+need)\b)/gi;

const DIRECTIVE_ANTONYM_PAIRS = [
  ['主动', '被动'],
  ['详细', '简短'],
  ['详细', '精简'],
  ['展开', '简短'],
  ['展开', '精简'],
  ['直白', '委婉'],
  ['直接', '委婉'],
  ['直接', '含蓄'],
  ['保留', '删除'],
  ['保留', '移除'],
  ['开启', '关闭'],
  ['多问', '少问'],
  ['多说', '少说'],
  ['立刻', '暂缓'],
  ['马上', '暂缓']
];

function sanitizePolarityText(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(DOUBLE_NEGATION_RE, '必')
    .replace(A_NOT_A_RE, '询问')
    .replace(NEUTRAL_NEG_WORD_RE, '中性');
}

function countNegationMarkers(s) {
  const str = String(s || '');
  NEGATION_MARKER_RE.lastIndex = 0;
  const matches = str.match(NEGATION_MARKER_RE);
  return matches ? matches.length : 0;
}

function hasDiffNegation(s) {
  return countNegationMarkers(s) > 0 || /^[不没无勿别禁忌免少减]/.test(String(s || ''));
}

function sharedContentCharsCount(a, b) {
  const ca = new Set(Array.from(normalizePolicyText(a)));
  const cb = new Set(Array.from(normalizePolicyText(b)));
  let n = 0;
  for (const ch of ca) {
    if (cb.has(ch)) n += 1;
  }
  return n;
}

/**
 * Detect whether two experience guidance strings express opposite / contradictory polarity.
 * Distinguishes single-character negation flips ("应该..." vs "不应该...") from
 * same-direction negative paraphrases ("少讲..." vs "不要讲...").
 */
function hasOppositeExperiencePolarity(a, b) {
  const sa = sanitizePolarityText(a);
  const sb = sanitizePolarityText(b);
  if (!sa || !sb) return false;

  const na = normalizePolicyText(sa);
  const nb = normalizePolicyText(sb);
  if (!na || !nb || na === nb) return false;

  // Check 1: Residual diff negation XOR (handles multi-clause sentences cleanly)
  const minLen = Math.min(na.length, nb.length);
  let p = 0;
  while (p < minLen && na[p] === nb[p]) p += 1;
  let q = 0;
  while (q < minLen - p && na[na.length - 1 - q] === nb[nb.length - 1 - q]) q += 1;
  const pureDiffA = na.slice(p, na.length - q);
  const pureDiffB = nb.slice(p, nb.length - q);
  if (pureDiffA.length <= 8 && pureDiffB.length <= 8 && (pureDiffA || pureDiffB)) {
    if (hasDiffNegation(pureDiffA) !== hasDiffNegation(pureDiffB)) {
      return true;
    }
  }

  // Check 2: Clause-aligned & whole-string negation parity
  const clausesA = sa.split(/[，,；;。！!？?]+/).map((x) => x.trim()).filter(Boolean);
  const clausesB = sb.split(/[，,；;。！!？?]+/).map((x) => x.trim()).filter(Boolean);
  if (clausesA.length === clausesB.length && clausesA.length > 0) {
    for (let i = 0; i < clausesA.length; i++) {
      if (sharedContentCharsCount(clausesA[i], clausesB[i]) >= 2) {
        if ((countNegationMarkers(clausesA[i]) > 0) !== (countNegationMarkers(clausesB[i]) > 0)) {
          return true;
        }
      }
    }
  } else if ((countNegationMarkers(sa) > 0) !== (countNegationMarkers(sb) > 0)) {
    return true;
  }

  // Check 3: Directive antonym pairs under equal negation parity
  const negA = countNegationMarkers(sa) > 0;
  const negB = countNegationMarkers(sb) > 0;
  if (negA === negB) {
    for (const [w1, w2] of DIRECTIVE_ANTONYM_PAIRS) {
      const aHas1 = sa.includes(w1) && !sa.includes(w2);
      const aHas2 = sa.includes(w2) && !sa.includes(w1);
      const bHas1 = sb.includes(w1) && !sb.includes(w2);
      const bHas2 = sb.includes(w2) && !sb.includes(w1);
      if ((aHas1 && bHas2) || (aHas2 && bHas1)) {
        return true;
      }
    }
  }

  return false;
}

module.exports = {
  assessExperienceAdmission,
  extractSourceTokens,
  attachSourceToken,
  isSameEventEvidence,
  policyBigramSimilarity,
  hasOppositeExperiencePolarity
};
