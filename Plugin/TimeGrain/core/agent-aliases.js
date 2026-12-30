'use strict';

const fs = require('node:fs');

const PLACEHOLDER_RE = /\{\{\s*([^{}\r\n]+?)\s*\}\}/g;

function normalizeNameKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

function extractPromptKeys(systemPrompt) {
  const text = String(systemPrompt || '');
  const keys = [];
  PLACEHOLDER_RE.lastIndex = 0;
  let match;
  while ((match = PLACEHOLDER_RE.exec(text))) {
    const key = normalizeNameKey(match[1]);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

function extractParentheticalTokens(value) {
  const text = String(value ?? '').normalize('NFKC');
  const tokens = [];
  const re = /\(([^()]*)\)/g;
  let match;
  while ((match = re.exec(text))) {
    const token = normalizeNameKey(match[1]);
    if (token && !tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

function readAgentAssistantAgents(configPath) {
  if (!configPath) return [];
  try {
    if (!fs.existsSync(configPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return Array.isArray(parsed?.agents) ? parsed.agents : [];
  } catch {
    // A missing or malformed AgentAssistant config must never break TimeGrain.
    return [];
  }
}

/**
 * Build display-name/alias lists for TimeGrain agent IDs.
 *
 * Canonical agent IDs remain the Agent/*.txt filenames. Aliases are derived at
 * request time from AgentAssistant entries:
 *   1. Entries sharing the same {{placeholder}} system prompt form a name group.
 *      If exactly one entry's baseName/chineseName matches a real TimeGrain ID,
 *      every display name in that group aliases to that ID.
 *   2. Any AgentAssistant display name whose parenthetical token (or full name)
 *      equals a TimeGrain ID is aliased directly.
 *
 * No current agent names are hard-coded, so new agents following the existing
 * AgentAssistant alias-entry convention are picked up without code changes.
 */
function buildAgentAliases(agentIds, agentAssistantConfigPath) {
  const ids = [];
  const seenIds = new Set();
  for (const raw of Array.isArray(agentIds) ? agentIds : []) {
    const id = String(raw ?? '').trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    ids.push(id);
  }

  const aliasSets = new Map(ids.map((id) => [id, new Set([id])]));
  if (ids.length === 0) return {};

  const idByNorm = new Map(ids.map((id) => [normalizeNameKey(id), id]));
  const entries = readAgentAssistantAgents(agentAssistantConfigPath);
  if (entries.length === 0) {
    return Object.fromEntries(ids.map((id) => [id, [id]]));
  }

  const byPromptKey = new Map();
  const normalizedEntries = [];
  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const names = [];
    for (const value of [rawEntry.baseName, rawEntry.chineseName]) {
      const name = String(value ?? '').trim();
      if (name && !names.includes(name)) names.push(name);
    }
    if (names.length === 0) continue;
    const entry = { names, promptKeys: extractPromptKeys(rawEntry.systemPrompt) };
    normalizedEntries.push(entry);
    for (const key of entry.promptKeys) {
      if (!byPromptKey.has(key)) byPromptKey.set(key, []);
      byPromptKey.get(key).push(entry);
    }
  }

  // Rule 1: placeholder-name groups that contain exactly one canonical ID.
  for (const [key, group] of byPromptKey.entries()) {
    const canonicalIds = new Set();
    for (const entry of group) {
      for (const name of entry.names) {
        const id = idByNorm.get(normalizeNameKey(name));
        if (id) canonicalIds.add(id);
      }
    }
    if (canonicalIds.size !== 1) continue;
    const id = [...canonicalIds][0];
    const aliases = aliasSets.get(id);
    if (!aliases) continue;
    aliases.add(key);
    for (const entry of group) {
      for (const name of entry.names) aliases.add(name);
    }
  }

  // Rule 2: direct name / parenthetical token matches (covers UI names such as
  // "爱弥斯（Aemeath）" even when there is no separate alias entry).
  for (const entry of normalizedEntries) {
    for (const name of entry.names) {
      const directId = idByNorm.get(normalizeNameKey(name));
      if (directId) aliasSets.get(directId).add(name);
      for (const token of extractParentheticalTokens(name)) {
        const id = idByNorm.get(token);
        if (id) aliasSets.get(id).add(name);
      }
    }
  }

  const result = {};
  for (const id of ids) {
    const seen = new Set();
    const aliases = [];
    for (const alias of aliasSets.get(id)) {
      const key = normalizeNameKey(alias);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      aliases.push(alias);
    }
    result[id] = aliases;
  }
  return result;
}

module.exports = {
  normalizeNameKey,
  extractPromptKeys,
  extractParentheticalTokens,
  readAgentAssistantAgents,
  buildAgentAliases
};
