'use strict';

const NONE_SENTINELS_RE = /^(?:none|__none__|disabled|off|\[\]|无|停用)$/i;
const ALL_SENTINELS_RE = /^(?:\*|all|全部)$/i;

/**
 * Parse TIMEGRAIN_ENABLED_AGENTS / AGENTSOUL_ENABLED_AGENTS into explicit tri-state:
 * - { mode: 'all', agents: [] }  : empty / '*' / 'all' / '全部' (slot-driven default)
 * - { mode: 'none', agents: [] } : 'none' / '__none__' / 'disabled' / 'off' / '[]' / '无' / '停用'
 * - { mode: 'list', agents: [...] } : explicit comma-separated allowlist
 */
function parseEnabledAgentsSpec(raw, explicitMode = '') {
  const forced = String(explicitMode || '').trim().toLowerCase();
  if (forced === 'none') return { mode: 'none', agents: [] };

  if (Array.isArray(raw)) {
    const tokens = raw.map((s) => String(s || '').trim()).filter(Boolean);
    if (tokens.length === 0) {
      if (forced === 'list') return { mode: 'none', agents: [] };
      return { mode: 'all', agents: [] };
    }
    if (tokens.length === 1 && NONE_SENTINELS_RE.test(tokens[0])) {
      return { mode: 'none', agents: [] };
    }
    if (tokens.length === 1 && ALL_SENTINELS_RE.test(tokens[0])) {
      return { mode: 'all', agents: [] };
    }
    const agents = Array.from(new Set(tokens.filter((t) => !NONE_SENTINELS_RE.test(t) && !ALL_SENTINELS_RE.test(t))));
    return agents.length > 0 ? { mode: 'list', agents } : { mode: 'none', agents: [] };
  }

  const str = String(raw ?? '').trim();
  if (!str) {
    if (forced === 'list') return { mode: 'none', agents: [] };
    return { mode: 'all', agents: [] };
  }
  if (NONE_SENTINELS_RE.test(str)) {
    return { mode: 'none', agents: [] };
  }
  if (ALL_SENTINELS_RE.test(str)) {
    return { mode: 'all', agents: [] };
  }

  const rawTokens = str.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  if (rawTokens.length === 0) {
    return { mode: 'none', agents: [] };
  }
  const agents = Array.from(new Set(rawTokens.filter((t) => !NONE_SENTINELS_RE.test(t) && !ALL_SENTINELS_RE.test(t))));
  return agents.length > 0 ? { mode: 'list', agents } : { mode: 'none', agents: [] };
}

function isAgentAllowedBySpec(agentId, spec) {
  const clean = String(agentId || '').trim();
  if (!clean) return false;
  if (!spec || typeof spec !== 'object') return true;
  if (spec.mode === 'none') return false;
  if (spec.mode === 'list') {
    const list = Array.isArray(spec.agents) ? spec.agents : [];
    return list.includes(clean);
  }
  return true;
}

function serializeEnabledAgentsSpec(spec) {
  if (!spec || typeof spec !== 'object' || spec.mode === 'all') return '';
  if (spec.mode === 'none') return 'none';
  const list = Array.isArray(spec.agents) ? spec.agents.map((s) => String(s || '').trim()).filter(Boolean) : [];
  return list.length > 0 ? list.join(',') : 'none';
}

module.exports = {
  NONE_SENTINELS_RE,
  ALL_SENTINELS_RE,
  parseEnabledAgentsSpec,
  isAgentAllowedBySpec,
  serializeEnabledAgentsSpec
};
