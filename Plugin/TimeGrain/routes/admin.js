'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { parseEnabledAgentsSpec, serializeEnabledAgentsSpec } = require('../core/agent-scope');
const { buildAgentAliases } = require('../core/agent-aliases');

const AGENTSOUL_SLOT_RE = /(?:\{\{(?:TimeGrain|AgentSoul)(?:::\s*[^\}\r\n]+)?\}\}|\[\[(?:TimeGrain|AgentSoul)::\s*[^\]\r\n]+\]\])/;
const SYSTEM_HELPER_AGENT_RE = /^(?:Dream.+|MemoMaster)$/i;
const OFFICIAL_PRESET_AGENTS = new Set([
  'Aemeath', 'DeepSeekOfficial', 'Hornet', 'Kerr',
  'Metis', 'ThemeMaidCoco', 'Weiming', 'ExampleMaid'
]);

const EDITABLE_CONFIG_KEYS = new Set([
  'TIMEGRAIN_ENABLED_AGENTS',
  'TIMEGRAIN_CONTEXT_BUDGET',
  'TIMEGRAIN_INJECT_PLACEMENT',
  'TIMEGRAIN_CACHE_BREAKPOINT',
  'TIMEGRAIN_DRIFT_CHECK_TURNS',
  'TIMEGRAIN_MENTION_COOLDOWN_HOURS',
  'TIMEGRAIN_ALLOW_GROUP_PRIVATE_CONTEXT',
  'TIMEGRAIN_PROACTIVE_ENABLED',
  'TIMEGRAIN_QUIET_START',
  'TIMEGRAIN_QUIET_END',
  'TIMEGRAIN_DAILY_GLOBAL_LIMIT',
  'TIMEGRAIN_REFLECT_ENABLED',
  'TIMEGRAIN_REFLECT_MODEL',
  'TIMEGRAIN_REFLECT_NUDGE_TURNS',
  'TIMEGRAIN_REFLECT_TIMEOUT_MS',
  'TIMEGRAIN_LEISURE_ENABLED',
  'TIMEGRAIN_LEISURE_FLOOR_ENABLED',
  'TIMEGRAIN_LEISURE_FLOOR_HOURS',
  'TIMEGRAIN_LEISURE_COOLDOWN_HOURS',
  'TIMEGRAIN_LEISURE_DAILY_GLOBAL_LIMIT',
  'TIMEGRAIN_LEISURE_BUSY_CHAT_MINUTES',
  'TIMEGRAIN_LEISURE_TICK_MINUTES',
  'TIMEGRAIN_LEISURE_SHARE_ENABLED'
]);

const envFileCache = new Map();
const agentSlotCache = new Map();
const AGENT_SLOT_TTL_MS = 15000;

function readEnvMap(envPath) {
  const out = {};
  try {
    if (!fs.existsSync(envPath)) {
      envFileCache.delete(envPath);
      return out;
    }
    const stat = fs.statSync(envPath);
    const cached = envFileCache.get(envPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return { ...cached.map };
    }
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    envFileCache.set(envPath, { mtimeMs: stat.mtimeMs, map: out });
    return { ...out };
  } catch {
    // ignore unreadable config.env
  }
  return out;
}

function updateEnvFile(envPath, updates = {}) {
  const existingLines = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
    : [];
  const remaining = new Map(Object.entries(updates).map(([k, v]) => [k, String(v)]));
  const nextLines = existingLines.map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return raw;
    const idx = trimmed.indexOf('=');
    if (idx === -1) return raw;
    const key = trimmed.slice(0, idx).trim();
    if (!remaining.has(key)) return raw;
    const value = remaining.get(key);
    remaining.delete(key);
    return `${key}=${value}`;
  });
  if (remaining.size > 0) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() !== '') {
      nextLines.push('');
    }
    for (const [k, v] of remaining.entries()) {
      nextLines.push(`${k}=${v}`);
    }
  }
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, `${nextLines.join('\n')}\n`, 'utf8');
  envFileCache.delete(envPath);
  return readEnvMap(envPath);
}

function parseList(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function stripAgentSoulSlots(content) {
  const stripped = String(content || '').replace(
    /^[ \t]*(?:\{\{(?:TimeGrain|AgentSoul)(?:::\s*[^\}\r\n]+)?\}\}|\[\[(?:TimeGrain|AgentSoul)::\s*[^\]\r\n]+\]\])[ \t]*\r?\n?/gm,
    ''
  );
  return stripped.replace(/\n{3,}$/, '\n');
}

function invalidateAgentSlotCache(agentDir) {
  if (agentDir) agentSlotCache.delete(agentDir);
  else agentSlotCache.clear();
}

function scanAgentSlots(agentDir) {
  try {
    if (!fs.existsSync(agentDir)) return [];
    const now = Date.now();
    const cached = agentSlotCache.get(agentDir);
    if (cached && now < cached.expiresAt) {
      return cached.entries;
    }
    const prevFileMap = cached?.fileMap || new Map();
    const nextFileMap = new Map();
    const entries = [];
    for (const dirent of fs.readdirSync(agentDir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.toLowerCase().endsWith('.txt')) continue;
      const name = dirent.name.slice(0, -4).trim();
      if (!name || /backup|\.bak|新建/i.test(name) || SYSTEM_HELPER_AGENT_RE.test(name)) continue;
      const fullPath = path.join(agentDir, dirent.name);
      let hasSlot = false;
      try {
        const mtimeMs = Math.floor(fs.statSync(fullPath).mtimeMs);
        const prev = prevFileMap.get(dirent.name);
        if (prev && prev.mtimeMs === mtimeMs) {
          hasSlot = prev.hasSlot;
        } else {
          const content = fs.readFileSync(fullPath, 'utf8');
          hasSlot = AGENTSOUL_SLOT_RE.test(content);
        }
        nextFileMap.set(dirent.name, { mtimeMs, hasSlot });
      } catch {
        hasSlot = false;
      }
      entries.push({ name, hasSlot });
    }
    agentSlotCache.set(agentDir, {
      expiresAt: now + AGENT_SLOT_TTL_MS,
      fileMap: nextFileMap,
      entries
    });
    return entries;
  } catch {
    return [];
  }
}

function discoverLocalAgents(agentDir = path.resolve(__dirname, '..', '..', '..', 'Agent')) {
  return scanAgentSlots(agentDir)
    .filter((e) => e.hasSlot)
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function listCandidateAgents(agentDir, enabledSpec, dbAgentsSet, extraDirs = {}) {
  const spec = enabledSpec && typeof enabledSpec === 'object' && !Array.isArray(enabledSpec)
    ? enabledSpec
    : parseEnabledAgentsSpec(enabledSpec);
  const enabledSet = new Set(spec.agents || []);
  const dailyNoteRoot = extraDirs.dailyNoteRoot || '';
  const oneRingDataDir = extraDirs.oneRingDataDir || '';
  return scanAgentSlots(agentDir)
    .map(({ name, hasSlot }) => {
      const inDb = dbAgentsSet.has(name);
      const hasDiary = Boolean(dailyNoteRoot && fs.existsSync(path.join(dailyNoteRoot, name)));
      const hasOneRing = Boolean(oneRingDataDir && fs.existsSync(path.join(oneRingDataDir, `${name}.db`)));
      const isPresetSample = OFFICIAL_PRESET_AGENTS.has(name);
      const hasActivityFootprint = hasSlot || inDb || hasDiary || hasOneRing;
      return {
        name,
        hasSlot,
        isEnabled: spec.mode === 'none' ? false : spec.mode === 'list' ? enabledSet.has(name) : hasSlot,
        inDb,
        isPresetSample,
        hasActivityFootprint
      };
    })
    .sort((a, b) => {
      if (a.hasSlot !== b.hasSlot) return a.hasSlot ? -1 : 1;
      if (a.hasActivityFootprint !== b.hasActivityFootprint) return a.hasActivityFootprint ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
}

function defaultReadOnlyMeta(agentId) {
  return {
    agent_id: agentId,
    paused: 0,
    turn_count: 0,
    last_user_at: 0,
    last_proactive_at: 0,
    heartbeat_hours: 18,
    last_leisure_activity_at: 0,
    last_leisure_wake_at: 0,
    leisure_enabled: -1,
    leisure_floor_hours: 0,
    leisure_share_enabled: -1
  };
}

function pickEnv(env, suffix) {
  const tgKey = `TIMEGRAIN_${suffix}`;
  if (env && env[tgKey] !== undefined) return env[tgKey];
  const oldKey = `AGENTSOUL_${suffix}`;
  if (env && env[oldKey] !== undefined) return env[oldKey];
  return undefined;
}

function createTimeGrainRouter(options = {}) {
  const router = express.Router();
  const subRouter = express.Router();
  const pluginRoot = options.pluginRoot || path.resolve(__dirname, '..');
  const projectRoot = options.projectRoot || path.resolve(pluginRoot, '..', '..');
  const tgDbPath = path.join(pluginRoot, 'data', 'timegrain.sqlite');
  const legacyDbPath = path.join(pluginRoot, 'data', 'agentsoul.sqlite');
  const defaultDbPath = fs.existsSync(tgDbPath) ? tgDbPath : (fs.existsSync(legacyDbPath) ? legacyDbPath : tgDbPath);
  const agentDir = options.agentDir || path.join(projectRoot, 'Agent');
  const agentAssistantConfigPath = options.agentAssistantConfigPath
    || path.join(projectRoot, 'Plugin', 'AgentAssistant', 'config.json');
  const configEnvPath = options.configEnvPath || path.join(pluginRoot, 'config.env');
  const dailyNoteRoot = options.dailyNoteDir || (
    fs.existsSync(path.join(projectRoot, 'dailynote'))
      ? path.join(projectRoot, 'dailynote')
      : path.join(projectRoot, 'DailyNote')
  );
  const oneRingDataDir = options.oneRingDataDir || path.join(projectRoot, 'Plugin', 'OneRing', 'data');

  let fallbackStore = null;
  const manualInlineTimeoutMs = Math.max(200, Number(options.manualInlineTimeoutMs ?? 22000));

  async function raceWithBackgroundHandoff(taskPromise, timeoutMs) {
    const guarded = Promise.resolve(taskPromise);
    guarded.catch(() => {});
    let timer = null;
    try {
      return await Promise.race([
        guarded.then((value) => ({ timedOut: false, value })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true, value: null }), timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function loadDeps() {
    const coreAffect = require(path.join(pluginRoot, 'core', 'affect'));
    const coreContext = require(path.join(pluginRoot, 'core', 'context'));
    const dbMod = require(path.join(pluginRoot, 'store', 'db'));
    const metabolismMod = require(path.join(pluginRoot, 'services', 'metabolism'));
    const reflectorMod = require(path.join(pluginRoot, 'services', 'reflector'));
    const leisureMod = require(path.join(pluginRoot, 'services', 'leisure'));
    const schedulerMod = require(path.join(pluginRoot, 'services', 'scheduler'));
    const deliveryMod = require(path.join(pluginRoot, 'services', 'proactive-delivery'));
    const footprintMod = require(path.join(pluginRoot, 'services', 'activity-footprint'));
    const workDrawerMod = require(path.join(pluginRoot, 'store', 'work-drawer'));
    return { coreAffect, coreContext, dbMod, metabolismMod, reflectorMod, leisureMod, schedulerMod, deliveryMod, footprintMod, workDrawerMod };
  }

  function resolveVisibleAgentNames(store) {
    const env = readEnvMap(configEnvPath);
    const enabledSpec = parseEnabledAgentsSpec(pickEnv(env, 'ENABLED_AGENTS'));
    const scannedSlots = scanAgentSlots(agentDir);
    const slottedAgents = scannedSlots
      .filter((e) => e.hasSlot)
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    let names;
    if (enabledSpec.mode === 'none') {
      names = [];
    } else if (enabledSpec.mode === 'list') {
      names = enabledSpec.agents;
    } else if (scannedSlots.length > 0) {
      names = slottedAgents;
    } else {
      names = store.listAllKnownAgents([]);
    }
    return { env, enabledSpec, names };
  }

  function getHostRecordStore(plugin) {
    if (options.toolCallRecordStore) return options.toolCallRecordStore;
    if (plugin?.getToolCallRecordStore) {
      const s = plugin.getToolCallRecordStore();
      if (s) return s;
    }
    const { deliveryMod } = loadDeps();
    return deliveryMod.loadHostToolCallRecordStore(projectRoot);
  }

  function dayStartMs(now) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  const PROACTIVE_KIND_LABELS = Object.freeze({
    heartbeat: '主动问候',
    echo: '惦记回响',
    share: '作品分享',
    spark: '灵光分享',
    leisure_share: '闲暇分享'
  });

  function formatProactiveLogAsExperience(row, { liveRec = null, deliveryMod, footprintMod, dbMod, recordSourceStatus = 'available' }) {
    const parseTags = dbMod.parseProactiveMetaTags || (() => ({}));
    const stripTags = dbMod.stripReservedProactiveTags || ((s) => String(s || '').replace(/\s*\[(?:topic|tcr|reason|cand_topic|cand_tcr|err):[^\]]*\]/gi, '').trim());
    const tags = parseTags(row.summary);
    const cleanSummary = footprintMod.sanitizeText(stripTags(row.summary), 100);
    const kindLabel = PROACTIVE_KIND_LABELS[row.kind] || '主动联系';
    const chk = liveRec ? deliveryMod.verifyCreateTopicRecord(liveRec, row.agent_id) : null;
    const topicId = tags.topicId || chk?.topicId || null;
    const topicName = chk?.topicName ? footprintMod.sanitizeText(chk.topicName, 72) : null;
    const occurredAt = row.sent_at || row.created_at;

    let status = 'ok';
    let settlementReason = 'evidence_unavailable';
    let settlementReasonLabel = '结果待核对';
    let headline = `主动联系状态待核对（${kindLabel}）`;
    if (row.status === 'sent') {
      status = 'shared';
      settlementReason = 'completed';
      settlementReasonLabel = '已发起新话题';
      headline = topicName
        ? `主动发起新话题《${topicName}》（${kindLabel}）`
        : `主动发起新话题（${kindLabel}）`;
    } else if (row.status === 'failed') {
      status = 'error';
      settlementReason = 'error';
      settlementReasonLabel = '投递未成功';
      headline = topicName
        ? `主动发起新话题《${topicName}》未成功（${kindLabel}）`
        : `主动联系投递未成功（${kindLabel}）`;
    }

    const actions = [];
    if (liveRec) {
      const normalized = footprintMod.normalizeAndExtractAction(liveRec, {
        expectedAgentId: row.agent_id,
        association: 'direct'
      });
      if (normalized) actions.push(normalized);
    }

    const outcomes = (row.status === 'sent' && topicId)
      ? [{
          kind: 'share',
          action: 'created',
          topicId,
          title: topicName || '新话题',
          verified: true,
          previewable: false,
          recordId: tags.recordId || liveRec?.id || null,
          association: 'direct',
          associationLabel: '直接证据关联',
          relation: 'direct_event',
          relationLabel: '同轮直接记录',
          at: occurredAt
        }]
      : [];

    return {
      id: row.id,
      agentId: row.agent_id,
      triggerKind: `proactive_${row.kind || 'contact'}`,
      mode: 'share',
      status,
      settlementReason,
      settlementReasonLabel,
      headline,
      summary: cleanSummary || headline,
      error: row.status === 'failed' && tags.error ? footprintMod.sanitizeText(tags.error, 160) : '',
      createdAt: row.created_at,
      createdAtIso: new Date(row.created_at).toISOString(),
      occurredAt,
      occurredAtIso: new Date(occurredAt).toISOString(),
      isLegacy: false,
      serendipity: false,
      explicitRest: false,
      quotedRestMarker: false,
      unauthorizedShareAttempt: false,
      concurrentUserTurn: false,
      recordSource: recordSourceStatus,
      coverage: liveRec ? 'complete' : 'summary_only',
      associationLevel: (liveRec || tags.recordId) ? 'direct' : 'none',
      toolUsedLegacy: '',
      exploredTopics: topicName ? [topicName] : [],
      fetchedCount: 0,
      searchResultCandidateCount: 0,
      categories: ['share'],
      categoryLabels: ['主动分享'],
      actions,
      primaryActionsCount: actions.filter((a) => !a.isAuxiliary).length,
      auxiliaryActionsCount: actions.filter((a) => a.isAuxiliary).length,
      outcomes,
      selfReports: [],
      sourceLogs: [{
        id: row.id,
        triggerKind: `proactive_${row.kind || 'contact'}`,
        mode: 'share',
        status: row.status,
        createdAt: row.created_at,
        summary: cleanSummary
      }],
      verifiedTopicId: topicId,
      toolCallRecordVerified: Boolean(liveRec || tags.recordId),
      diaryChangedHint: false,
      possibleRelatedActivityId: null
    };
  }

  function buildTodaySummary(store, visibleNames, now, { maxProactive, maxLeisure, recStore = null }) {
    const start = dayStartMs(now);
    const pLogs = typeof store.listProactiveLogs === 'function'
      ? store.listProactiveLogs({ agentIds: visibleNames, fromMs: start, limit: 500 }).rows
      : [];
    const { dbMod, deliveryMod, footprintMod } = loadDeps();
    const parseTags = dbMod.parseProactiveMetaTags || (() => ({}));
    const stripTags = dbMod.stripReservedProactiveTags || ((s) => String(s || '').replace(/\s*\[(?:topic|tcr|reason|cand_topic|cand_tcr|err):[^\]]*\]/gi, '').trim());

    const quotaRows = pLogs.filter((r) => ['sent', 'reserved', 'unknown', 'simulated', 'failed'].includes(r.status));
    const tcrIds = Array.from(new Set(
      quotaRows.map((r) => parseTags(r.summary).recordId).filter(Boolean)
    )).slice(0, 20);
    const recById = new Map();
    if (recStore && typeof recStore.getRecordsByIds === 'function' && tcrIds.length > 0) {
      try {
        const fetched = recStore.getRecordsByIds(tcrIds);
        for (const rec of (Array.isArray(fetched) ? fetched : [])) {
          if (rec && rec.id) recById.set(String(rec.id), rec);
        }
      } catch {
        // Non-fatal: still return agentId/kind/summary without live topicName
      }
    }

    const proactive = {
      used: store.countGlobalProactiveToday(now),
      max: maxProactive,
      label: '主动联系额度（全家共享）',
      scheduledCount: pLogs.length,
      confirmedCreatedCount: 0,
      reservedCount: 0,
      unknownCount: 0,
      simulatedCount: 0,
      explicitSkippedCount: 0,
      noDeliveryDetectedCount: 0,
      candidateUnlinkedCount: 0,
      evidenceUnavailableCount: 0,
      failedCount: 0,
      unlinkedCandidates: [],
      quotaItems: []
    };
    for (const row of pLogs) {
      const tags = parseTags(row.summary);
      if (row.status === 'sent') proactive.confirmedCreatedCount += 1;
      else if (row.status === 'reserved') proactive.reservedCount += 1;
      else if (row.status === 'unknown') proactive.unknownCount += 1;
      else if (row.status === 'simulated') proactive.simulatedCount += 1;
      else if (row.status === 'failed') proactive.failedCount += 1;
      else if (row.status === 'skipped') {
        if (tags.reason === 'explicit_skip') proactive.explicitSkippedCount += 1;
        else if (tags.reason === 'candidate_unlinked') {
          proactive.candidateUnlinkedCount += 1;
          proactive.unlinkedCandidates.push({
            id: row.id,
            agentId: row.agent_id,
            kind: row.kind,
            createdAt: row.created_at,
            candidateTopicId: tags.candidateTopicId || null,
            candidateRecordId: tags.candidateRecordId || null
          });
        } else if (tags.reason === 'record_store_disabled' || tags.reason === 'record_query_error' || tags.reason === 'incomplete_evidence') {
          proactive.evidenceUnavailableCount += 1;
        } else {
          proactive.noDeliveryDetectedCount += 1;
        }
      }

      if (['sent', 'reserved', 'unknown', 'simulated', 'failed'].includes(row.status)) {
        const liveRec = tags.recordId ? recById.get(String(tags.recordId)) || null : null;
        const chk = liveRec ? deliveryMod.verifyCreateTopicRecord(liveRec, row.agent_id) : null;
        const cleanTopicName = chk?.topicName ? footprintMod.sanitizeText(chk.topicName, 72) : null;
        const cleanSummary = footprintMod.sanitizeText(stripTags(row.summary), 100);
        proactive.quotaItems.push({
          id: row.id,
          agentId: row.agent_id,
          kind: row.kind,
          kindLabel: PROACTIVE_KIND_LABELS[row.kind] || '主动联系',
          status: row.status,
          createdAt: row.created_at,
          sentAt: row.sent_at || null,
          topicId: tags.topicId || chk?.topicId || null,
          recordId: tags.recordId || null,
          topicName: cleanTopicName || null,
          summary: cleanSummary
        });
      }
    }

    const lLogs = typeof store.queryLeisureLogs === 'function'
      ? store.queryLeisureLogs({ agentIds: visibleNames, excludeBaseline: true, fromMs: start, limit: 500 }).rows
      : store.listLeisureLogs(null, 100).filter((r) => r.created_at >= start && r.trigger_kind !== 'baseline' && visibleNames.includes(r.agent_id));
    const leisure = {
      used: store.countGlobalLeisureToday(now),
      max: maxLeisure,
      label: '自动闲暇额度（全家共享）',
      autoRunCount: 0,
      completedCount: 0,
      restAfterActivityCount: 0,
      explicitRestCount: 0,
      noDetectedActivityCount: 0,
      errorCount: 0,
      autonomousRecordCount: 0,
      agentIds: [],
      autoAgentIds: [],
      quotaItems: []
    };
    const leisureSeenAgents = new Set();
    const leisureAutoSeenAgents = new Set();
    const AUTO_QUOTA_STATUSES = new Set(['ok', 'rest', 'explored', 'created', 'shared', 'unknown']);
    const sortedLLogs = lLogs.slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    for (const row of sortedLLogs) {
      let ev = {};
      try { ev = JSON.parse(row.evidence_json || '{}') || {}; } catch { ev = {}; }
      const isAuto = row.trigger_kind === 'floor' || row.trigger_kind === 'continuation';
      if (row.trigger_kind === 'autonomous') {
        leisure.autonomousRecordCount += 1;
        if (row.agent_id && !leisureSeenAgents.has(row.agent_id)) {
          leisureSeenAgents.add(row.agent_id);
          leisure.agentIds.push(row.agent_id);
        }
        leisure.quotaItems.push({
          id: row.id,
          agentId: row.agent_id,
          triggerKind: row.trigger_kind,
          status: row.status,
          createdAt: row.created_at,
          summary: footprintMod.sanitizeText(row.summary || '', 80)
        });
        continue;
      }
      if (isAuto) {
        leisure.autoRunCount += 1;
        if (row.agent_id && !leisureSeenAgents.has(row.agent_id)) {
          leisureSeenAgents.add(row.agent_id);
          leisure.agentIds.push(row.agent_id);
        }
        if (row.agent_id && AUTO_QUOTA_STATUSES.has(row.status) && !leisureAutoSeenAgents.has(row.agent_id)) {
          leisureAutoSeenAgents.add(row.agent_id);
          leisure.autoAgentIds.push(row.agent_id);
        }
        leisure.quotaItems.push({
          id: row.id,
          agentId: row.agent_id,
          triggerKind: row.trigger_kind,
          status: row.status,
          createdAt: row.created_at,
          summary: footprintMod.sanitizeText(row.summary || '', 80)
        });
      }
      if (row.status === 'error') leisure.errorCount += 1;
      else if (ev.settlementReason === 'rest_after_activity') leisure.restAfterActivityCount += 1;
      else if (row.status === 'rest') {
        if (ev.settlementReason === 'explicit_rest' || ev.explicitRest) leisure.explicitRestCount += 1;
        else leisure.noDetectedActivityCount += 1;
      } else {
        leisure.completedCount += 1;
      }
    }
    return { dayStartMs: start, proactiveQuota: proactive, leisureQuota: leisure };
  }

  function groupAndFormatLogs(rows, { footprintMod, hostRecords = [], recordSourceStatus = 'available' }) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const childMap = new Map();
    const attachedChildIds = new Set();

    for (const row of rows) {
      let ev = {};
      try { ev = JSON.parse(row.evidence_json || '{}') || {}; } catch { ev = {}; }
      if (ev.parentActivityId && ev.parentActivityId !== row.id && byId.has(ev.parentActivityId)) {
        if (!childMap.has(ev.parentActivityId)) childMap.set(ev.parentActivityId, []);
        childMap.get(ev.parentActivityId).push(row);
        attachedChildIds.add(row.id);
      }
    }

    const claimedHostRecordIds = new Set();
    const items = [];
    for (const row of rows) {
      if (attachedChildIds.has(row.id)) continue;
      let ev = {};
      try { ev = JSON.parse(row.evidence_json || '{}') || {}; } catch { ev = {}; }
      const hasV1 = Number(ev.activityEvidenceVersion) >= 1 && Array.isArray(ev.actions);
      if (hasV1) {
        for (const a of ev.actions) {
          if (a?.recordId) claimedHostRecordIds.add(String(a.recordId));
        }
      }
      let enrichedActions = null;
      if (!hasV1 && hostRecords.length > 0) {
        const winStart = row.created_at - 180000;
        const winEnd = row.created_at + 10000;
        enrichedActions = hostRecords
          .filter((r) => {
            const ts = r._startedAtMs || 0;
            return ts >= winStart && ts <= winEnd;
          })
          .map((r) => footprintMod.normalizeAndExtractAction(r, { expectedAgentId: row.agent_id, association: 'window_candidate' }))
          .filter(Boolean);
        for (const a of enrichedActions) {
          if (a.recordId) claimedHostRecordIds.add(a.recordId);
        }
      }
      const item = footprintMod.formatLeisureLogAsExperience(row, {
        groupedChildLogs: childMap.get(row.id) || [],
        enrichedActions,
        recordSourceStatus
      });
      items.push(item);
    }

    // Mark merely time-adjacent (<=5s) ungrouped logs as possibleRelatedActivityId WITHOUT merging (A71).
    for (const item of items) {
      if (item.triggerKind === 'autonomous') {
        const near = items.find((other) =>
          other !== item &&
          other.agentId === item.agentId &&
          (other.triggerKind === 'floor' || other.triggerKind === 'continuation') &&
          Math.abs(other.createdAt - item.createdAt) <= 5000
        );
        if (near) item.possibleRelatedActivityId = near.id;
      }
    }

    return { items, claimedHostRecordIds };
  }

  function isSafeSingleSegment(val) {
    const s = String(val || '');
    if (!s || s.length > 180) return false;
    if (s.includes('\0') || s.includes('..') || s.includes('/') || s.includes('\\') || s.includes(':')) return false;
    const { workDrawerMod } = loadDeps();
    return !workDrawerMod.isWindowsReservedName(s);
  }

  function resolveRuntime() {
    const active = (options.pluginInstance?.getStore?.() ? options.pluginInstance : null)
      || options.pluginManager?.getServiceModule?.('TimeGrain')
      || options.pluginManager?.getServiceModule?.('AgentSoul');
    const liveStore = active?.getStore?.();
    if (liveStore) {
      if (fallbackStore && fallbackStore !== liveStore) {
        try {
          fallbackStore.close();
        } catch {
          // ignore close error
        }
        fallbackStore = null;
      }
      return {
        live: true,
        store: liveStore,
        plugin: active
      };
    }
    if (!fallbackStore) {
      const { dbMod } = loadDeps();
      fallbackStore = dbMod.openSoulDb(options.dbPath || defaultDbPath);
    }
    return {
      live: false,
      store: fallbackStore,
      plugin: null
    };
  }

  function getConfiguredBudget() {
    const env = readEnvMap(configEnvPath);
    const n = Number(pickEnv(env, 'CONTEXT_BUDGET'));
    return Number.isFinite(n) && n >= 100 ? Math.min(4096, Math.round(n)) : 1100;
  }

  function decodeAgent(req) {
    const name = decodeURIComponent(String(req.params.name || '').trim());
    const { workDrawerMod } = loadDeps();
    if (!workDrawerMod.isSafeAgentName(name)) {
      throw new Error('成员名不合法');
    }
    return name;
  }

  function safeHandler(fn) {
    return async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        return res.status(400).json({ status: 'error', error: err.message || '请求失败' });
      }
    };
  }

  subRouter.get('/overview', safeHandler(async (_req, res) => {
    const { store, live, plugin } = resolveRuntime();
    const { coreAffect, leisureMod, schedulerMod } = loadDeps();
    const { finiteNum } = schedulerMod;
    const now = Date.now();
    const { env, enabledSpec, names } = resolveVisibleAgentNames(store);
    const aliasMap = buildAgentAliases(names, agentAssistantConfigPath);
    const agents = names.map((name) => {
      const meta = store.getMeta(name) || {
        paused: 0,
        turn_count: 0,
        last_user_at: 0,
        heartbeat_hours: 18,
        last_leisure_activity_at: 0,
        leisure_enabled: -1
      };
      const affects = store.listAffects(name, { includeResolved: true });
      const proj = coreAffect.projectAffects(affects, now);
      const multimodal = coreAffect.getMultimodalMoodSnapshot(affects, now);
      const threads = store.listThreads(name, { statuses: ['open'], now });
      const pills = store.listPendingPills(name);
      const factsCount = store.listFacts(name, { now }).length;
      const pendingProposals = store.listMetabolismProposals(name, { statuses: ['pending'] }).length;
      const upcomingMilestones = store.getUpcomingMilestones(name, now).length;
      const pendingContinuation = store.listPendingContinuations(name)[0] || null;
      return {
        name,
        aliases: aliasMap[name] || [name],
        paused: meta.paused === 1,
        turnCount: meta.turn_count,
        lastUserAt: meta.last_user_at ? new Date(meta.last_user_at).toISOString() : null,
        heartbeatHours: meta.heartbeat_hours,
        lastLeisureActivityAt: meta.last_leisure_activity_at ? new Date(meta.last_leisure_activity_at).toISOString() : null,
        hasPendingContinuation: Boolean(pendingContinuation),
        multimodal,
        activeAffectsCount: proj.active.length,
        echoAffectsCount: proj.echo.length,
        openThreadsCount: threads.length,
        pendingPillsCount: pills.length,
        factsCount,
        pendingProposalsCount: pendingProposals,
        upcomingMilestonesCount: upcomingMilestones
      };
    });

    const scheduler = plugin?.getScheduler?.();
    const reflector = plugin?.getReflector?.();
    const liveLeisure = plugin?.getLeisure?.();
    const inspectData = plugin?.inspect?.() || {};
    const leisureStatus = liveLeisure
      ? liveLeisure.getStatus(null, now)
      : leisureMod.createLeisureEngine({
          store,
          pluginManager: options.pluginManager || null,
          config: {
            enabled: String(pickEnv(env, 'LEISURE_ENABLED') || 'false').toLowerCase() === 'true',
            floorEnabled: String(pickEnv(env, 'LEISURE_FLOOR_ENABLED') || 'true').toLowerCase() !== 'false',
            floorHours: finiteNum(pickEnv(env, 'LEISURE_FLOOR_HOURS'), 48, { min: 6, max: 336 }),
            wakeCooldownHours: finiteNum(pickEnv(env, 'LEISURE_COOLDOWN_HOURS'), 24, { min: 1, max: 168 }),
            maxDailyGlobal: Math.round(finiteNum(pickEnv(env, 'LEISURE_DAILY_GLOBAL_LIMIT'), 2, { min: 0, max: 20 })),
            busyChatMinutes: Math.round(finiteNum(pickEnv(env, 'LEISURE_BUSY_CHAT_MINUTES'), 15, { min: 0, max: 240 })),
            enabledMode: enabledSpec.mode,
            targetAgents: enabledSpec.agents
          }
        }).getStatus(null, now);
    const proactiveStatus = scheduler?.getStatus ? scheduler.getStatus(null, now) : {
      enabled: Boolean(scheduler?.config?.enabled),
      maxDailyGlobal: Math.round(finiteNum(pickEnv(env, 'DAILY_GLOBAL_LIMIT'), 3, { min: 0, max: 50 })),
      usedToday: store.countGlobalProactiveToday(now),
      timerRunning: false,
      lastTickStatus: 'offline'
    };

    const maxProactive = scheduler ? scheduler.config.maxDailyGlobal : proactiveStatus.maxDailyGlobal;
    const maxLeisure = leisureStatus.maxDailyGlobal ?? 2;
    const todaySummary = buildTodaySummary(store, names, now, {
      maxProactive,
      maxLeisure,
      recStore: getHostRecordStore(plugin)
    });

    return res.json({
      status: 'success',
      version: '1.1.3',
      live,
      contextBudget: inspectData?.config?.budget || getConfiguredBudget(),
      injectPlacement: inspectData?.config?.injectPlacement || (String(pickEnv(readEnvMap(configEnvPath), 'INJECT_PLACEMENT') || 'tail').trim().toLowerCase() === 'inline' ? 'inline' : 'tail'),
      cacheBreakpoint: inspectData?.config?.cacheBreakpoint ?? (String(pickEnv(readEnvMap(configEnvPath), 'CACHE_BREAKPOINT') || 'false').trim().toLowerCase() === 'true'),
      globalProactiveToday: store.countGlobalProactiveToday(now),
      maxGlobalDailyProactive: maxProactive,
      proactiveEnabled: Boolean(scheduler?.config?.enabled),
      proactiveStatus,
      todaySummary,
      reflector: reflector ? reflector.getStatus(null) : { enabled: false, model: '未配置', running: false },
      leisure: leisureStatus,
      recentSkips: inspectData?.recentSkips || [],
      familyPulse: store.listFamilyPulse(null, now, 10),
      agents
    });
  }));

  // --- P19: Global Footprints & Experience Timeline (read-only, bounded, strictly scoped) ---
  subRouter.get('/footprints', safeHandler(async (req, res) => {
    const { store, plugin } = resolveRuntime();
    const { deliveryMod, footprintMod, workDrawerMod } = loadDeps();
    const { names } = resolveVisibleAgentNames(store);
    const visibleSet = new Set(names);

    const agentParam = String(req.query?.agent || '').trim();
    if (agentParam) {
      if (!workDrawerMod.isSafeAgentName(agentParam) || !visibleSet.has(agentParam)) {
        return res.json({
          status: 'success',
          recordSourceStatus: 'available',
          total: 0,
          limit: 20,
          offset: 0,
          hasMore: false,
          items: [],
          unlinkedVisibleActions: [],
          emptyState: 'no_filter_match'
        });
      }
    }
    const targetAgents = agentParam ? [agentParam] : names;
    const categoryParam = String(req.query?.category || '').trim().toLowerCase();
    const queryParam = String(req.query?.q || '').trim().slice(0, 100);
    const includeUnlinked = String(req.query?.includeUnlinked ?? 'true').toLowerCase() !== 'false';
    const limit = Math.max(1, Math.min(50, Math.floor(Number(req.query?.limit) || 20)));
    const offset = Math.max(0, Math.floor(Number(req.query?.offset) || 0));

    const parseBoundaryMs = (raw, isEnd = false) => {
      if (!raw) return null;
      const s = String(raw).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const ms = Date.parse(`${s}T${isEnd ? '23:59:59.999' : '00:00:00.000'}`);
        return Number.isFinite(ms) ? ms : null;
      }
      const n = Number(s);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? ms : null;
    };
    const fromMs = parseBoundaryMs(req.query?.from, false);
    const toMs = parseBoundaryMs(req.query?.to, true);
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      return res.json({
        status: 'success',
        recordSourceStatus: 'available',
        total: 0,
        limit,
        offset,
        hasMore: false,
        items: [],
        unlinkedVisibleActions: [],
        emptyState: 'no_filter_match'
      });
    }

    const rawRows = typeof store.queryLeisureLogs === 'function'
      ? store.queryLeisureLogs({
          agentIds: targetAgents,
          excludeBaseline: true,
          fromMs,
          toMs,
          limit: 500
        }).rows
      : store.listLeisureLogs(agentParam || null, 100).filter((r) => r.trigger_kind !== 'baseline' && targetAgents.includes(r.agent_id));

    // Single bounded host record fetch (zero per-row N+1 queries, A77)
    const needsLegacyEnrich = rawRows.some((r) => {
      try {
        const ev = JSON.parse(r.evidence_json || '{}') || {};
        return !(Number(ev.activityEvidenceVersion) >= 1 && Array.isArray(ev.actions));
      } catch {
        return true;
      }
    });
    const recStore = getHostRecordStore(plugin);
    let recordSourceStatus = 'disabled';
    let hostRecords = [];
    if (recStore && (needsLegacyEnrich || includeUnlinked || queryParam)) {
      const now = Date.now();
      const queryFrom = fromMs ?? (rawRows.length > 0 ? Math.min(...rawRows.map((r) => r.created_at)) - 180000 : now - 7 * 86400000);
      const queryTo = toMs ?? now + 60000;
      const hq = deliveryMod.queryHostToolCallRecords(recStore, {
        agentId: agentParam || null,
        sinceMs: queryFrom,
        untilMs: queryTo,
        includeFailed: true,
        limit: 200
      });
      recordSourceStatus = hq.sourceStatus || (hq.available ? 'available' : 'disabled');
      if (hq.available) {
        hostRecords = hq.records
          .map((r) => ({ ...r, _startedAtMs: deliveryMod.parseRecordTimestampMs(r) }))
          .filter((r) => {
            const unpacked = deliveryMod.unwrapToolCallArgs(r.callContent ?? r.call_content);
            const caller = deliveryMod.extractVerifiedCaller(r, unpacked.ok ? unpacked.args : {});
            if (caller.conflict || !caller.caller) return false;
            return targetAgents.includes(caller.caller);
          });
      }
    } else if (recStore && (typeof recStore.getStatus !== 'function' || recStore.getStatus()?.enabled === true)) {
      recordSourceStatus = 'available';
    }

    const { items: allItems, claimedHostRecordIds } = groupAndFormatLogs(rawRows, {
      footprintMod,
      hostRecords,
      recordSourceStatus
    });

    // Include confirmed/unknown/failed proactive_log entries in the chronicle (never duplicate leisure_share already in allItems).
    const { dbMod } = loadDeps();
    const parseTags = dbMod.parseProactiveMetaTags || (() => ({}));
    const pRows = typeof store.listProactiveLogs === 'function'
      ? store.listProactiveLogs({
          agentIds: targetAgents,
          fromMs,
          toMs,
          statuses: ['sent', 'unknown', 'failed'],
          limit: 200
        }).rows
      : [];
    if (pRows.length > 0) {
      const existingTopicIds = new Set(allItems.map((it) => it.verifiedTopicId).filter(Boolean));
      const hostRecById = new Map(hostRecords.filter((r) => r && r.id).map((r) => [String(r.id), r]));
      const missingTcrIds = Array.from(new Set(
        pRows
          .map((r) => parseTags(r.summary).recordId)
          .filter((rid) => rid && !hostRecById.has(String(rid)))
      )).slice(0, 20);
      if (recStore && typeof recStore.getRecordsByIds === 'function' && missingTcrIds.length > 0) {
        try {
          const fetched = recStore.getRecordsByIds(missingTcrIds);
          for (const rec of (Array.isArray(fetched) ? fetched : [])) {
            if (rec && rec.id) hostRecById.set(String(rec.id), rec);
          }
        } catch {
          // non-fatal
        }
      }

      for (const pRow of pRows) {
        const tags = parseTags(pRow.summary);
        if (tags.recordId) claimedHostRecordIds.add(String(tags.recordId));
        if (tags.topicId && existingTopicIds.has(tags.topicId)) continue;
        if (tags.recordId && allItems.some((it) => it.actions?.some((a) => a.recordId === tags.recordId))) continue;
        let liveRec = tags.recordId ? hostRecById.get(String(tags.recordId)) || null : null;
        if (!liveRec && tags.topicId) {
          for (const hr of hostRecords) {
            const chk = deliveryMod.verifyCreateTopicRecord(hr, pRow.agent_id);
            if (chk.verified && chk.topicId === tags.topicId) {
              liveRec = hr;
              if (hr.id) claimedHostRecordIds.add(String(hr.id));
              break;
            }
          }
        }
        allItems.push(formatProactiveLogAsExperience(pRow, {
          liveRec,
          deliveryMod,
          footprintMod,
          dbMod,
          recordSourceStatus
        }));
      }
    }

    const filtered = allItems.filter((item) => {
      if (categoryParam && categoryParam !== 'all') {
        const hasCat = item.categories.includes(categoryParam)
          || item.actions.some((a) => a.category === categoryParam)
          || (categoryParam === 'rest' && item.status === 'rest');
        if (!hasCat) return false;
      }
      if (queryParam && !footprintMod.matchesSearchKeyword(item, queryParam)) {
        return false;
      }
      return true;
    });

    filtered.sort((a, b) => (b.occurredAt - a.occurredAt) || String(b.id).localeCompare(String(a.id)));
    const paged = filtered.slice(offset, offset + limit);

    let unlinkedVisibleActions = [];
    if (includeUnlinked && hostRecords.length > 0) {
      unlinkedVisibleActions = hostRecords
        .filter((r) => !r.id || !claimedHostRecordIds.has(String(r.id)))
        .map((r) => footprintMod.normalizeAndExtractAction(r, { association: 'unknown' }))
        .filter((a) => {
          if (!a || !a.actorId || !visibleSet.has(a.actorId)) return false;
          if (a.isAuxiliary && !queryParam) return false;
          if (categoryParam && categoryParam !== 'all' && a.category !== categoryParam) return false;
          if (queryParam && !footprintMod.matchesActionKeyword(a, queryParam)) return false;
          return true;
        })
        .sort((a, b) => (b.startedAtMs - a.startedAtMs) || String(b.recordId || '').localeCompare(String(a.recordId || '')))
        .slice(0, 30);
    }

    let emptyState = null;
    if (filtered.length === 0 && unlinkedVisibleActions.length === 0) {
      if (recordSourceStatus === 'disabled' && rawRows.length === 0) emptyState = 'record_store_disabled';
      else if (recordSourceStatus === 'query_error' && rawRows.length === 0) emptyState = 'record_query_error';
      else if (rawRows.length > 0 || categoryParam || queryParam || agentParam) emptyState = 'no_filter_match';
      else emptyState = 'no_activity_in_range';
    }

    return res.json({
      status: 'success',
      recordSourceStatus,
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + paged.length < filtered.length,
      items: paged,
      unlinkedVisibleActions,
      emptyState
    });
  }));

  subRouter.get('/footprints/:id', safeHandler(async (req, res) => {
    const id = String(req.params.id || '').trim();
    const { store, plugin } = resolveRuntime();
    const { deliveryMod, footprintMod } = loadDeps();
    const { names } = resolveVisibleAgentNames(store);
    const row = typeof store.getLeisureLogById === 'function' ? store.getLeisureLogById(id) : null;
    if (!row || !names.includes(row.agent_id)) {
      const pRow = typeof store.getProactiveLogById === 'function' ? store.getProactiveLogById(id) : null;
      if (!pRow || !names.includes(pRow.agent_id)) {
        return res.status(404).json({ status: 'error', error: '未找到对应的活动记录' });
      }
      const { dbMod } = loadDeps();
      const parseTags = dbMod.parseProactiveMetaTags || (() => ({}));
      const tags = parseTags(pRow.summary);
      const recStore = getHostRecordStore(plugin);
      let liveRec = null;
      let recordSourceStatus = 'available';
      if (recStore && typeof recStore.getRecordsByIds === 'function' && tags.recordId) {
        try {
          const fetched = recStore.getRecordsByIds([String(tags.recordId)]);
          liveRec = Array.isArray(fetched) && fetched[0] ? fetched[0] : null;
        } catch {
          recordSourceStatus = 'query_error';
        }
      }
      const item = formatProactiveLogAsExperience(pRow, {
        liveRec,
        deliveryMod,
        footprintMod,
        dbMod,
        recordSourceStatus
      });
      return res.json({ status: 'success', item });
    }
    const item = footprintMod.formatLeisureLogAsExperience(row, { recordSourceStatus: 'available' });

    // Optional bounded host refresh via getRecordsByIds (max 40 IDs, mapped strictly by ID)
    const recStore = getHostRecordStore(plugin);
    const recordIds = Array.from(new Set(item.actions.map((a) => a.recordId).filter(Boolean))).slice(0, 40);
    if (recStore && typeof recStore.getRecordsByIds === 'function' && recordIds.length > 0) {
      try {
        const fetched = recStore.getRecordsByIds(recordIds);
        const byId = new Map((Array.isArray(fetched) ? fetched : []).filter((r) => r && r.id).map((r) => [String(r.id), r]));
        item.actions = item.actions.map((act) => {
          if (!act.recordId) return act;
          const liveRec = byId.get(String(act.recordId));
          if (!liveRec) return { ...act, hostRecordState: 'expired_in_host' };
          const refreshed = footprintMod.normalizeAndExtractAction(liveRec, {
            expectedAgentId: row.agent_id,
            association: act.association
          });
          return refreshed ? { ...refreshed, hostRecordState: 'present' } : { ...act, hostRecordState: 'unavailable' };
        });
      } catch {
        item.recordSource = 'query_error';
      }
    }

    // Re-check current work statuses so withdrawn works never look active
    if (item.outcomes.some((o) => o.kind === 'work' && o.id)) {
      const workMap = new Map(store.listWorks(row.agent_id, { includeWithdrawn: true }).map((w) => [w.id, w]));
      item.outcomes = item.outcomes.map((o) => {
        if (o.kind !== 'work' || !o.id) return o;
        const w = workMap.get(o.id);
        if (!w) return { ...o, state: 'missing', previewable: false };
        if (w.status === 'withdrawn') return { ...o, state: 'withdrawn', previewable: false };
        return { ...o, state: 'active', stage: w.stage, title: w.title };
      });
    }

    return res.json({ status: 'success', item });
  }));

  subRouter.get('/agent/:name/outcome-preview', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, plugin } = resolveRuntime();
    const { names } = resolveVisibleAgentNames(store);
    if (!names.includes(agentId)) {
      return res.status(403).json({ status: 'error', error: '当前成员不在管理端可见范围内' });
    }
    const { workDrawerMod, footprintMod } = loadDeps();
    const kind = String(req.query?.kind || '').trim().toLowerCase();

    if (kind === 'work') {
      const id = String(req.query?.id || '').trim();
      const work = store.listWorks(agentId, { includeWithdrawn: true }).find((w) => w.id === id);
      if (!work) return res.status(404).json({ status: 'error', error: '未找到该作品' });
      if (work.status === 'withdrawn') {
        return res.json({ status: 'success', state: 'withdrawn', kind: 'work', title: work.title, message: '该作品已被撤回，不再展示正文内容。' });
      }
      const worksRoot = plugin?.getWorksRoot?.() || options.worksDir || path.join(pluginRoot, 'data', 'works');
      const drawer = work.artifact_path ? workDrawerMod.readWorkDrawerFile({ worksRoot, agentId, targetPath: work.artifact_path }) : null;
      const rawText = drawer?.content ?? work.content_text ?? work.summary ?? '';
      const truncated = rawText.length > 6000;
      return res.json({
        status: 'success',
        state: 'ok',
        kind: 'work',
        title: work.title,
        stage: work.stage,
        originKind: work.origin_kind,
        verified: work.verified === 1,
        content: rawText.slice(0, 6000),
        truncated
      });
    }

    if (kind === 'diary') {
      const folder = String(req.query?.folder || '').trim();
      const file = String(req.query?.file || '').trim();
      if (!isSafeSingleSegment(folder) || !isSafeSingleSegment(file) || !/\.(?:txt|md)$/i.test(file)) {
        return res.status(400).json({ status: 'error', error: '非法的日记目录或文件名' });
      }
      const personalFolders = new Set([agentId, `${agentId}的知识`, `${agentId}的梦`, `${agentId}timeline`]);
      const sharedFolders = new Set(['公共的知识', '公共的日常', 'VCP论坛', '已整理']);
      const isPersonal = personalFolders.has(folder);
      const isShared = sharedFolders.has(folder);
      if (!isPersonal && !isShared) {
        return res.status(403).json({ status: 'error', error: '该目录不在允许的日记访问范围内' });
      }
      const resolvedRoot = path.resolve(dailyNoteRoot);
      const folderPath = path.resolve(resolvedRoot, folder);
      const targetPath = path.resolve(folderPath, file);
      if (!folderPath.startsWith(resolvedRoot + path.sep) || !targetPath.startsWith(folderPath + path.sep)) {
        return res.status(403).json({ status: 'error', error: '拒绝访问越界路径' });
      }
      if (!fs.existsSync(resolvedRoot) || !fs.existsSync(folderPath)) {
        return res.json({ status: 'success', state: 'missing', kind: 'diary', folder, fileName: file, message: '目标日记文件不存在或已被移除。' });
      }
      const folderStat = fs.lstatSync(folderPath);
      if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
        return res.status(403).json({ status: 'error', error: '拒绝读取符号链接或异常日记目录' });
      }
      if (!fs.existsSync(targetPath)) {
        return res.json({ status: 'success', state: 'missing', kind: 'diary', folder, fileName: file, message: '目标日记文件不存在或已被移除。' });
      }
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return res.status(403).json({ status: 'error', error: '拒绝读取非常规文件或符号链接' });
      }
      const realRoot = fs.realpathSync(resolvedRoot);
      const realTarget = fs.realpathSync(targetPath);
      const rel = path.relative(realRoot, realTarget);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return res.status(403).json({ status: 'error', error: '拒绝访问越界路径' });
      }
      const MAX_PREVIEW_BYTES = 24 * 1024;
      const fd = fs.openSync(targetPath, 'r');
      let rawContent = '';
      let hitByteCap = false;
      try {
        const readCap = Math.min(MAX_PREVIEW_BYTES, Math.max(1, stat.size || MAX_PREVIEW_BYTES));
        const buf = Buffer.allocUnsafe(readCap);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        hitByteCap = (stat.size || 0) > bytesRead;
        rawContent = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      if (isShared) {
        const firstLine = rawContent.split(/\r?\n/, 1)[0] || '';
        const authorMatch = /^\[[^\]]+\]\s*-\s*(.+)$/.exec(firstLine.trim());
        if (!authorMatch || authorMatch[1].trim() !== agentId) {
          return res.status(403).json({ status: 'error', error: '共享目录中仅允许预览本人署名的日记内容' });
        }
      }
      const maxChars = 4000;
      const truncated = hitByteCap || rawContent.length > maxChars;
      return res.json({
        status: 'success',
        state: 'ok',
        kind: 'diary',
        folder,
        fileName: file,
        content: rawContent.slice(0, maxChars),
        truncated
      });
    }

    if (kind === 'interest') {
      const id = String(req.query?.id || '').trim();
      const item = store.listInterests(agentId, { statuses: ['active', 'paused', 'archived'] }).find((x) => x.id === id);
      if (!item) return res.json({ status: 'success', state: 'missing', kind: 'interest', message: '未找到该兴趣记录。' });
      return res.json({
        status: 'success',
        state: 'ok',
        kind: 'interest',
        title: item.topic,
        content: [
          item.question ? `原问题：${item.question}` : '',
          item.progress_note ? `进度：${item.progress_note}` : '',
          item.next_step ? `下一步：${item.next_step}` : ''
        ].filter(Boolean).join('\n'),
        meta: { status: item.status }
      });
    }

    if (kind === 'thread') {
      const id = String(req.query?.id || '').trim();
      const item = store.listThreads(agentId, { statuses: ['open', 'deferred', 'resolved', 'no_follow_up', 'dismissed'] }).find((x) => x.id === id);
      if (!item) return res.json({ status: 'success', state: 'missing', kind: 'thread', message: '未找到该惦记事项。' });
      return res.json({
        status: 'success',
        state: 'ok',
        kind: 'thread',
        title: item.title,
        content: item.summary || '（无额外摘要）',
        meta: { status: item.status, threadKind: item.kind }
      });
    }

    if (kind === 'continuation') {
      const id = String(req.query?.id || '').trim();
      const row = store.db.prepare('SELECT * FROM leisure_continuations WHERE id = ? AND agent_id = ?').get(id, agentId);
      if (!row) return res.json({ status: 'success', state: 'missing', kind: 'continuation', message: '未找到该待续书签。' });
      return res.json({
        status: 'success',
        state: 'ok',
        kind: 'continuation',
        title: row.topic,
        content: row.note || '（无额外备注）',
        meta: { status: row.status, chainDepth: row.chain_depth }
      });
    }

    if (kind === 'forum' || kind === 'topic') {
      const refId = footprintMod.sanitizeText(req.query?.id || '', 64);
      return res.json({
        status: 'success',
        state: 'reference_only',
        kind,
        title: kind === 'forum' ? '论坛互动引用' : '主动话题引用',
        content: refId ? `引用标识：${refId}（请前往对应客户端窗口查看完整正文）` : '请前往对应客户端窗口查看完整正文。'
      });
    }

    return res.status(400).json({ status: 'error', error: `不支持的成果预览类型：${kind}` });
  }));

  subRouter.get('/agent/:name', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, live, plugin } = resolveRuntime();
    const { coreAffect, reflectorMod, leisureMod, schedulerMod } = loadDeps();
    const { finiteNum } = schedulerMod;
    const now = Date.now();
    const meta = store.getMeta(agentId) || defaultReadOnlyMeta(agentId);
    const allAffects = store.listAffects(agentId, { includeResolved: true });
    const affectProj = coreAffect.projectAffects(allAffects, now);
    const liveReflector = plugin?.getReflector?.();
    const reflectorStatus = liveReflector
      ? liveReflector.getStatus(agentId)
      : reflectorMod.createReflector({ store, config: { enabled: false } }).getStatus(agentId);
    const liveLeisure = plugin?.getLeisure?.();
    const liveScheduler = plugin?.getScheduler?.();
    const env = readEnvMap(configEnvPath);
    const leisureStatus = liveLeisure
      ? liveLeisure.getStatus(agentId, now)
      : leisureMod.createLeisureEngine({
          store,
          pluginManager: options.pluginManager || null,
          config: {
            enabled: String(pickEnv(env, 'LEISURE_ENABLED') || 'false').toLowerCase() === 'true',
            floorEnabled: String(pickEnv(env, 'LEISURE_FLOOR_ENABLED') || 'true').toLowerCase() !== 'false',
            floorHours: finiteNum(pickEnv(env, 'LEISURE_FLOOR_HOURS'), 48, { min: 6, max: 336 }),
            wakeCooldownHours: finiteNum(pickEnv(env, 'LEISURE_COOLDOWN_HOURS'), 24, { min: 1, max: 168 }),
            maxDailyGlobal: Math.round(finiteNum(pickEnv(env, 'LEISURE_DAILY_GLOBAL_LIMIT'), 2, { min: 0, max: 20 })),
            busyChatMinutes: Math.round(finiteNum(pickEnv(env, 'LEISURE_BUSY_CHAT_MINUTES'), 15, { min: 0, max: 240 })),
            shareEnabled: String(pickEnv(env, 'LEISURE_SHARE_ENABLED') || 'false').toLowerCase() === 'true'
          }
        }).getStatus(agentId, now);
    const proactiveStatus = liveScheduler?.getStatus ? liveScheduler.getStatus(agentId, now) : null;
    const rawLeisureLogs = store.listLeisureLogs(agentId, 20);
    const { footprintMod } = loadDeps();
    const { items: leisureExperiences } = groupAndFormatLogs(
      rawLeisureLogs.filter((r) => r.trigger_kind !== 'baseline'),
      { footprintMod, hostRecords: [], recordSourceStatus: 'available' }
    );

    return res.json({
      status: 'success',
      live,
      agentId,
      meta: {
        paused: meta.paused === 1,
        turnCount: meta.turn_count,
        lastUserAt: meta.last_user_at ? new Date(meta.last_user_at).toISOString() : null,
        lastProactiveAt: meta.last_proactive_at ? new Date(meta.last_proactive_at).toISOString() : null,
        heartbeatHours: meta.heartbeat_hours,
        lastLeisureActivityAt: meta.last_leisure_activity_at ? new Date(meta.last_leisure_activity_at).toISOString() : null,
        lastLeisureWakeAt: meta.last_leisure_wake_at ? new Date(meta.last_leisure_wake_at).toISOString() : null,
        leisureEnabled: meta.leisure_enabled ?? -1,
        leisureFloorHours: meta.leisure_floor_hours ?? 0,
        leisureShareEnabled: meta.leisure_share_enabled ?? -1
      },
      reflector: reflectorStatus,
      leisure: leisureStatus,
      proactiveStatus,
      leisureLogs: rawLeisureLogs,
      leisureExperiences,
      pendingContinuations: store.listPendingContinuations(agentId),
      multimodal: coreAffect.getMultimodalMoodSnapshot(allAffects, now),
      affects: {
        active: affectProj.active,
        echo: affectProj.echo,
        mixed: affectProj.mixed,
        astrolabe: coreAffect.buildAstrolabeNodes(allAffects, now, 6),
        raw: allAffects.slice(0, 40)
      },
      facts: (() => {
        const cogMod = require(path.join(pluginRoot, 'core', 'cognition-view'));
        const { dbMod } = loadDeps();
        const rawFacts = store.listFacts(agentId, { includeInactive: true, now });
        const groupCounts = new Map();
        for (const f of rawFacts) {
          if (f.status === 'active' && f.valid_until === null && f.category === 'preference' && !dbMod.isSingletonPreferenceKey(f.key, f.value)) {
            const gk = `${f.key}::${f.scope}`;
            groupCounts.set(gk, (groupCounts.get(gk) || 0) + 1);
          }
        }
        return rawFacts.map((f) => {
          const view = cogMod.buildFactRetrievalView(f);
          const isGroupable = f.status === 'active' && f.valid_until === null && f.category === 'preference' && !dbMod.isSingletonPreferenceKey(f.key, f.value);
          return {
            ...f,
            topicGroup: view.topicGroup,
            domainLabel: view.domainLabel || '',
            isOperationalLog: Boolean(view.isOperationalLog),
            siblingCount: isGroupable ? (groupCounts.get(`${f.key}::${f.scope}`) || 0) : 0
          };
        });
      })(),
      threads: store.listThreads(agentId, { statuses: ['open', 'deferred', 'resolved', 'no_follow_up', 'dismissed'], now }),
      pills: store.listPendingPills(agentId),
      experiences: store.listExperiences(agentId, { statuses: ['active', 'trial', 'retired'] }),
      interests: store.listInterests(agentId, { statuses: ['active', 'paused', 'archived'] }),
      works: store.listWorks(agentId, { includeWithdrawn: true }),
      milestones: (() => {
        const today = new Date(now);
        today.setHours(0, 0, 0, 0);
        return store.listMilestones(agentId).map((m) => {
          const parts = String(m.event_date || '').split('-').map(Number);
          if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return m;
          const target = m.annual === 1
            ? new Date(today.getFullYear(), parts[1] - 1, parts[2])
            : new Date(parts[0], parts[1] - 1, parts[2]);
          if (m.annual === 1 && target.getTime() < today.getTime() - 86400000) {
            target.setFullYear(today.getFullYear() + 1);
          }
          const daysUntil = Math.round((target.getTime() - today.getTime()) / 86400000);
          return Number.isFinite(daysUntil) ? { ...m, daysUntil } : m;
        });
      })(),
      upcomingMilestones: store.getUpcomingMilestones(agentId, now),
      metabolismProposals: store.listMetabolismProposals(agentId, { statuses: ['pending', 'approved', 'dismissed'] }),
      reflectionLogs: store.listReflectionLogs(agentId, 12),
      injectionLogs: store.listInjectionLogs(agentId, 20),
      familyPulse: store.listFamilyPulse(agentId, now, 6)
    });
  }));

  subRouter.get('/context/:name', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const scene = req.query.scene === 'technical' ? 'technical' : 'casual';
    const { store, plugin } = resolveRuntime();
    const recallDiagnostics = plugin?.getRecallDiagnostics ? plugin.getRecallDiagnostics(agentId, { limit: 5 }) : [];
    if (plugin?.renderPreview) {
      const budget = plugin.inspect?.()?.config?.budget || getConfiguredBudget();
      return res.json({ status: 'success', budget, recallDiagnostics, ...plugin.renderPreview(agentId, scene) });
    }
    const { coreContext, dbMod } = loadDeps();
    const now = Date.now();
    const meta = store.getMeta(agentId) || defaultReadOnlyMeta(agentId);
    const paused = meta.paused === 1;
    const budget = getConfiguredBudget();
    const rendered = coreContext.renderSoulContext({
      scene,
      pills: paused ? [] : store.listPendingPills(agentId),
      affects: paused ? [] : store.listAffects(agentId, { includeResolved: true }),
      threads: paused ? [] : store.listThreads(agentId, { statuses: ['open'], now }),
      milestones: paused ? [] : store.getUpcomingMilestones(agentId, now),
      familyPulse: paused ? [] : store.listFamilyPulse(agentId, now, 2),
      facts: paused ? [] : store.getActiveFactsForScene(agentId, scene, now),
      experiences: paused ? [] : store.listExperiences(agentId, { statuses: ['active', 'trial'] }),
      interests: paused ? [] : store.listInterests(agentId, { statuses: ['active'] }),
      paused,
      now,
      budget,
      isSingletonPreferenceKey: dbMod.isSingletonPreferenceKey
    });
    return res.json({
      status: 'success',
      text: rendered.text,
      scene: rendered.scene,
      charCount: Array.from(rendered.text).length,
      renderedFactCount: rendered.renderedFactCount,
      coveredFactCount: rendered.coveredFactCount,
      budget,
      recallDiagnostics
    });
  }));

  subRouter.get('/agent/:name/recall-diagnostics', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const limit = Math.max(1, Math.min(20, Math.floor(Number(req.query?.limit) || 10)));
    const { plugin } = resolveRuntime();
    const items = plugin?.getRecallDiagnostics ? plugin.getRecallDiagnostics(agentId, { limit }) : [];
    return res.json({ status: 'success', live: Boolean(plugin?.getRecallDiagnostics), items });
  }));

  subRouter.post('/context/:name/diagnose', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const queryText = String(body.queryText || '').replace(/\0/g, '').trim().slice(0, 2000);
    const rawScene = String(body.scene || '').replace(/\0/g, '').trim();
    const scene = rawScene === 'technical' || rawScene === 'casual' ? rawScene : '';
    const MAX_DIAG_SYSTEM_CHARS = 512 * 1024;
    const systemText = String(body.systemText || '').replace(/\0/g, '').slice(0, MAX_DIAG_SYSTEM_CHARS);
    let systemMessages = null;
    if (Array.isArray(body.systemMessages)) {
      let rem = MAX_DIAG_SYSTEM_CHARS;
      systemMessages = [];
      for (const item of body.systemMessages.slice(0, 32)) {
        if (rem <= 0) break;
        const s = String(item ?? '').replace(/\0/g, '').slice(0, rem);
        if (s.length > 0) {
          systemMessages.push(s);
          rem -= s.length;
        }
      }
    }
    const { store, plugin } = resolveRuntime();

    if (plugin?.diagnoseRecall) {
      const diag = await plugin.diagnoseRecall(agentId, {
        queryText,
        scene,
        systemText,
        systemMessages,
        allowSemanticSystemConflict: false
      });
      return res.json(diag);
    }

    // Offline read-only fallback (lexical only, zero DB writes)
    const { coreContext, dbMod } = loadDeps();
    const cogMod = require(path.join(pluginRoot, 'core', 'cognition-view'));
    const memMod = require(path.join(pluginRoot, 'services', 'memory-bridge'));
    const now = Date.now();
    const meta = store.getMeta(agentId) || defaultReadOnlyMeta(agentId);
    const paused = meta.paused === 1;
    const cleanup = cogMod.inspectQueryCleanup(queryText);
    const resolvedScene = scene || coreContext.detectScene(cleanup.searchQuery || queryText);
    const budget = getConfiguredBudget();
    const facts = paused ? [] : store.getActiveFactsForScene(agentId, resolvedScene, now);
    const inactiveFacts = paused ? [] : store.listInactiveFacts(agentId, { scene: resolvedScene, now });
    const closedThreads = paused ? [] : store.listThreads(agentId, { statuses: ['resolved', 'no_follow_up'], now });
    const diarySource = systemMessages && systemMessages.length > 0 ? systemMessages : systemText;
    const hasDiarySource = Array.isArray(diarySource) ? diarySource.length > 0 : Boolean(diarySource);
    const ragContext = paused ? null : cogMod.extractRecalledDiaryContext(diarySource);
    const bridge = memMod.createMemoryBridge(null);
    const staleConflicts = paused || !hasDiarySource ? [] : bridge.detectStaleDiaryConflicts(ragContext, inactiveFacts, closedThreads, { activeFacts: facts });
    const rendered = coreContext.renderSoulContext({
      scene: resolvedScene,
      pills: paused ? [] : store.listPendingPills(agentId),
      affects: paused ? [] : store.listAffects(agentId, { includeResolved: true }),
      threads: paused ? [] : store.listThreads(agentId, { statuses: ['open'], now }),
      milestones: paused ? [] : store.getUpcomingMilestones(agentId, now),
      familyPulse: paused ? [] : store.listFamilyPulse(agentId, now, 2),
      facts,
      staleConflicts,
      experiences: paused ? [] : store.listExperiences(agentId, { statuses: ['active', 'trial'] }),
      interests: paused ? [] : store.listInterests(agentId, { statuses: ['active'] }),
      paused,
      now,
      budget,
      queryText: cleanup.searchQuery,
      ragContext,
      isSingletonPreferenceKey: dbMod.isSingletonPreferenceKey
    });
    return res.json({
      status: 'success',
      readOnly: true,
      scene: rendered.scene,
      budget,
      usedChars: rendered.usedChars,
      charCount: Array.from(rendered.text).length,
      text: rendered.text,
      includedKeys: rendered.includedKeys,
      queryCleanup: {
        rawLength: cleanup.rawLength,
        cleanLength: cleanup.cleanLength,
        strippedWrappers: cleanup.strippedWrappers,
        searchQuery: cleanup.searchQuery
      },
      vectorPrep: { mode: 'no_bridge', elapsedMs: 0, queryVectorReady: false, queryVectorSource: 'none', totalCandidates: facts.length, cachedBefore: 0, readyAfter: 0, warmedCount: 0, batchesIssued: 0 },
      ragCollaboration: {
        hasExplicitRagBlocks: Boolean(ragContext?.hasExplicitRagBlocks),
        ragBlockCount: ragContext?.ragBlockCount || 0,
        ragTopicGroups: ragContext ? Array.from(ragContext.ragTopicGroups || []) : [],
        ragDiaryBooks: Array.isArray(ragContext?.ragDiaryBooks) ? [...ragContext.ragDiaryBooks] : [],
        segmentCount: ragContext?.segmentCount || 0,
        malformedBlockCount: ragContext?.malformedBlockCount || 0,
        oversizedBlockCount: ragContext?.oversizedBlockCount || 0,
        truncatedBlockCount: ragContext?.truncatedBlockCount || 0,
        omittedBlockCount: ragContext?.omittedBlockCount || 0,
        scanTruncated: Boolean(ragContext?.scanTruncated),
        fallbackUsed: Boolean(ragContext?.fallbackUsed),
        degraded: Boolean(ragContext?.degraded),
        degradedReasons: Array.isArray(ragContext?.degradedReasons) ? [...ragContext.degradedReasons] : []
      },
      renderedFactCount: rendered.renderedFactCount,
      coveredFactCount: rendered.coveredFactCount,
      coveredFactIds: rendered.coveredFactIds,
      conflictCount: staleConflicts.length,
      trace: rendered.factDiagnostics?.trace || []
    });
  }));

  // Candidates & Onboarding
  subRouter.get('/candidates', safeHandler(async (_req, res) => {
    const { store } = resolveRuntime();
    const env = readEnvMap(configEnvPath);
    const enabledSpec = parseEnabledAgentsSpec(pickEnv(env, 'ENABLED_AGENTS'));
    const dbAgentsSet = new Set(store.listAgents().map((a) => a.agent_id));
    const candidates = listCandidateAgents(agentDir, enabledSpec, dbAgentsSet, { dailyNoteRoot, oneRingDataDir });
    return res.json({ status: 'success', enabledMode: enabledSpec.mode, enabledAgents: enabledSpec.agents, candidates });
  }));

  subRouter.post('/onboard', safeHandler(async (req, res) => {
    const rawName = String(req.body?.agentName || '').trim();
    const { workDrawerMod } = loadDeps();
    if (!workDrawerMod.isSafeAgentName(rawName)) {
      return res.status(400).json({ status: 'error', error: '成员名不合法' });
    }
    const insertSlot = req.body?.insertSlot !== false;
    const { store, plugin } = resolveRuntime();
    const resolvedDir = path.resolve(agentDir);
    const agentFile = path.resolve(resolvedDir, `${rawName}.txt`);
    if (!agentFile.startsWith(resolvedDir + path.sep)) {
      return res.status(400).json({ status: 'error', error: '成员路径越界' });
    }
    if (!fs.existsSync(agentFile)) {
      return res.status(404).json({ status: 'error', error: `未找到成员人设文件：${rawName}.txt` });
    }

    let slotInserted = false;
    if (insertSlot) {
      const content = fs.readFileSync(agentFile, 'utf8');
      if (!AGENTSOUL_SLOT_RE.test(content)) {
        const suffix = content.endsWith('\n') ? '' : '\n';
        fs.writeFileSync(agentFile, `${content}${suffix}\n{{TimeGrain::${rawName}}}\n`, 'utf8');
        slotInserted = true;
        invalidateAgentSlotCache(agentDir);
      }
    }

    const env = readEnvMap(configEnvPath);
    const enabledSpec = parseEnabledAgentsSpec(pickEnv(env, 'ENABLED_AGENTS'));
    let enabledUpdated = false;
    let nextSpec = enabledSpec;
    if (enabledSpec.mode === 'none') {
      nextSpec = { mode: 'list', agents: [rawName] };
      const serialized = serializeEnabledAgentsSpec(nextSpec);
      updateEnvFile(configEnvPath, { TIMEGRAIN_ENABLED_AGENTS: serialized });
      enabledUpdated = true;
      plugin?.updateRuntimeConfig?.({ TIMEGRAIN_ENABLED_AGENTS: serialized });
    } else if (enabledSpec.mode === 'list' && !enabledSpec.agents.includes(rawName)) {
      nextSpec = { mode: 'list', agents: [...enabledSpec.agents, rawName] };
      const serialized = serializeEnabledAgentsSpec(nextSpec);
      updateEnvFile(configEnvPath, { TIMEGRAIN_ENABLED_AGENTS: serialized });
      enabledUpdated = true;
      plugin?.updateRuntimeConfig?.({ TIMEGRAIN_ENABLED_AGENTS: serialized });
    }

    store.ensureMeta(rawName);
    store.setPaused(rawName, false);
    return res.json({
      status: 'success',
      agentName: rawName,
      slotInserted,
      enabledUpdated,
      enabledMode: nextSpec.mode,
      enabledAgents: nextSpec.agents
    });
  }));

  subRouter.post('/offboard', safeHandler(async (req, res) => {
    const rawName = String(req.body?.agentName || '').trim();
    const { workDrawerMod } = loadDeps();
    if (!workDrawerMod.isSafeAgentName(rawName)) {
      return res.status(400).json({ status: 'error', error: '成员名不合法' });
    }
    const removeSlot = req.body?.removeSlot !== false;
    const { store, plugin } = resolveRuntime();
    const resolvedDir = path.resolve(agentDir);
    const agentFile = path.resolve(resolvedDir, `${rawName}.txt`);
    if (!agentFile.startsWith(resolvedDir + path.sep)) {
      return res.status(400).json({ status: 'error', error: '成员路径越界' });
    }
    let slotRemoved = false;
    if (removeSlot && fs.existsSync(agentFile)) {
      const content = fs.readFileSync(agentFile, 'utf8');
      if (AGENTSOUL_SLOT_RE.test(content)) {
        const nextContent = stripAgentSoulSlots(content);
        if (nextContent !== content) {
          fs.writeFileSync(agentFile, nextContent, 'utf8');
          slotRemoved = true;
          invalidateAgentSlotCache(agentDir);
        }
      }
    }

    const env = readEnvMap(configEnvPath);
    const enabledSpec = parseEnabledAgentsSpec(pickEnv(env, 'ENABLED_AGENTS'));
    let enabledUpdated = false;
    let nextSpec = enabledSpec;
    if (enabledSpec.mode === 'list' && enabledSpec.agents.includes(rawName)) {
      const remaining = enabledSpec.agents.filter((x) => x !== rawName);
      nextSpec = remaining.length > 0 ? { mode: 'list', agents: remaining } : { mode: 'none', agents: [] };
      const serialized = serializeEnabledAgentsSpec(nextSpec);
      updateEnvFile(configEnvPath, { TIMEGRAIN_ENABLED_AGENTS: serialized });
      enabledUpdated = true;
      plugin?.updateRuntimeConfig?.({ TIMEGRAIN_ENABLED_AGENTS: serialized });
    }

    if (store?.getMeta?.(rawName)) {
      store.setPaused(rawName, true);
    }

    return res.json({
      status: 'success',
      agentName: rawName,
      slotRemoved,
      enabledUpdated,
      enabledMode: nextSpec.mode,
      enabledAgents: nextSpec.agents
    });
  }));

  // Global Config (safe config.env read/write + live reload)
  subRouter.get('/config', safeHandler(async (_req, res) => {
    const env = readEnvMap(configEnvPath);
    const filtered = {};
    for (const key of EDITABLE_CONFIG_KEYS) {
      const suffix = key.replace(/^TIMEGRAIN_/, '');
      const val = pickEnv(env, suffix);
      filtered[key] = val !== undefined ? val : '';
    }
    return res.json({ status: 'success', config: filtered });
  }));

  subRouter.post('/config', safeHandler(async (req, res) => {
    const incoming = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body || {};
    const sanitized = {};
    for (const [rawKey, v] of Object.entries(incoming)) {
      const k = rawKey.startsWith('AGENTSOUL_') ? rawKey.replace(/^AGENTSOUL_/, 'TIMEGRAIN_') : rawKey;
      if (!EDITABLE_CONFIG_KEYS.has(k)) continue;
      sanitized[k] = String(v ?? '').replace(/[\r\n]/g, '').trim();
    }
    if (Object.keys(sanitized).length === 0) {
      return res.status(400).json({ status: 'error', error: '没有可更新的配置项' });
    }
    const updatedEnv = updateEnvFile(configEnvPath, sanitized);
    const { plugin } = resolveRuntime();
    const liveConfig = plugin?.updateRuntimeConfig?.(sanitized) || null;
    const filtered = {};
    for (const key of EDITABLE_CONFIG_KEYS) {
      const suffix = key.replace(/^TIMEGRAIN_/, '');
      const val = pickEnv(updatedEnv, suffix);
      filtered[key] = val !== undefined ? val : '';
    }
    return res.json({ status: 'success', config: filtered, liveApplied: Boolean(liveConfig) });
  }));

  // Leisure endpoints
  subRouter.post('/agent/:name/leisure/run', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const dryRun = Boolean(req.body?.dryRun);
    const force = req.body?.force !== false;
    const serendipity = req.body?.serendipity !== undefined ? Boolean(req.body.serendipity) : undefined;
    const { store, plugin } = resolveRuntime();
    const { leisureMod } = loadDeps();
    const liveLeisure = plugin?.getLeisure?.();
    if (liveLeisure) {
      if (dryRun) {
        const report = await liveLeisure.runAgentLeisure(agentId, { triggerKind: 'manual', dryRun: true, force, serendipity });
        return res.json({ ...report, resultStatus: report.status, status: report.status === 'error' ? 'error' : 'success' });
      }
      const raced = await raceWithBackgroundHandoff(
        liveLeisure.runAgentLeisure(agentId, { triggerKind: 'manual', dryRun: false, force, serendipity }),
        manualInlineTimeoutMs
      );
      if (raced.timedOut) {
        return res.json({
          status: 'success',
          resultStatus: 'running',
          background: true,
          agentId,
          triggerKind: 'manual',
          summary: '自由活动已在后台继续执行，稍后点击刷新即可查看最新记录与作品'
        });
      }
      const report = raced.value;
      return res.json({ ...report, resultStatus: report.status, status: report.status === 'error' ? 'error' : 'success' });
    }
    const tempEngine = leisureMod.createLeisureEngine({
      store,
      pluginManager: options.pluginManager || null,
      config: { enabled: true }
    });
    if (!dryRun) {
      return res.json({ status: 'error', error: '插件当前未在线运行，仅支持 dryRun 预览提示词' });
    }
    const report = await tempEngine.runAgentLeisure(agentId, { triggerKind: 'manual', dryRun: true, force, serendipity });
    return res.json({ ...report, resultStatus: report.status, status: 'success' });
  }));

  subRouter.delete('/agent/:name/leisure/continuation/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const id = req.params.id === 'all' ? null : req.params.id;
    const cancelled = store.cancelLeisureContinuation(agentId, id);
    return res.json({ status: 'success', cancelled });
  }));

  // Affects
  subRouter.post('/agent/:name/affect', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.addAffect({
      agentId,
      mood: req.body?.mood,
      intensity: req.body?.intensity ?? 0.55,
      reason: req.body?.reason || '',
      threadId: req.body?.threadId || null,
      halfLifeHours: req.body?.halfLifeHours
    });
    return res.json({ status: 'success', affect: row });
  }));

  subRouter.patch('/agent/:name/affect/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const mode = req.body?.action === 'reappraise' ? 'reappraised' : 'resolved';
    const row = store.resolveAffect(agentId, req.params.id, { mode });
    if (!row) return res.status(404).json({ status: 'error', error: '情绪记录不存在' });
    return res.json({ status: 'success', affect: row });
  }));

  // Facts (owner UI defaults to userConfirmed = true)
  subRouter.post('/agent/:name/fact', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const rawScope = String(req.body?.scope ?? 'global').trim() || 'global';
    if (!['global', 'casual', 'technical'].includes(rawScope)) {
      throw new Error('场景仅支持 global / casual / technical');
    }
    const rawMode = String(req.body?.mode ?? 'auto').trim() || 'auto';
    if (!['auto', 'append', 'replace'].includes(rawMode)) {
      throw new Error('写入模式仅支持 auto / append / replace');
    }
    let validUntil = null;
    const rawTempHours = req.body?.temporaryHours;
    if (rawTempHours !== undefined && rawTempHours !== null && String(rawTempHours).trim() !== '') {
      const hours = Number(rawTempHours);
      if (!Number.isFinite(hours) || hours < 0.25 || hours > 8760) {
        throw new Error('临时有效时长须在 0.25～8760 小时之间');
      }
      validUntil = Date.now() + Math.round(hours * 3600000);
    }
    const result = store.setFact({
      agentId,
      category: req.body?.category || 'fact',
      key: req.body?.key,
      value: req.body?.value,
      scope: rawScope,
      mode: rawMode,
      validUntil,
      source: 'admin_panel',
      isProtected: Boolean(req.body?.protected),
      userConfirmed: true
    });
    return res.json({ status: 'success', ...result });
  }));

  subRouter.delete('/agent/:name/fact/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const mode = req.query.hard === 'true' ? 'hard' : 'revoke';
    if (mode === 'hard') {
      const ok = store.deleteRecord(agentId, 'user_facts', req.params.id);
      return res.json({ status: ok ? 'success' : 'error', deleted: ok });
    }
    const result = store.revokeFact(agentId, { id: req.params.id, userConfirmed: true });
    return res.json({ status: 'success', ...result });
  }));

  // Threads
  subRouter.post('/agent/:name/thread', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.openThread({
      agentId,
      title: req.body?.title,
      summary: req.body?.summary || '',
      kind: req.body?.kind || 'follow_up',
      followUpAfterHours: req.body?.followUpAfterHours
    });
    return res.json({ status: 'success', thread: row });
  }));

  subRouter.patch('/agent/:name/thread/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    if (req.body?.status) {
      const result = store.setThreadStatus(agentId, req.params.id, req.body.status);
      if (!result) return res.status(404).json({ status: 'error', error: '事项不存在' });
      return res.json({ status: 'success', ...result });
    }
    const row = store.updateThread(agentId, req.params.id, req.body || {});
    if (!row) return res.status(404).json({ status: 'error', error: '事项不存在' });
    return res.json({ status: 'success', thread: row });
  }));

  subRouter.delete('/agent/:name/thread/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteRecord(agentId, 'threads', req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Pills
  subRouter.post('/agent/:name/pill', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.addPill(agentId, req.body?.text, 'user');
    return res.json({ status: 'success', pill: row });
  }));

  subRouter.delete('/agent/:name/pill/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteRecord(agentId, 'pills', req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Experiences
  subRouter.post('/agent/:name/experience', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.addExperience({
      agentId,
      scene: req.body?.scene || 'global',
      triggerCue: req.body?.triggerCue || '',
      guidance: req.body?.guidance,
      evidenceNote: req.body?.evidenceNote || '管理端添加',
      status: req.body?.status === 'active' ? 'active' : 'trial',
      allowResurrectRetired: true
    });
    return res.json({ status: 'success', experience: row });
  }));

  subRouter.patch('/agent/:name/experience/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const action = req.body?.action;
    let row = null;
    if (action === 'retire') {
      row = store.retireExperience(agentId, req.params.id, req.body?.note || '管理端撤回');
    } else if (action === 'restore') {
      row = store.restoreExperience(agentId, req.params.id, req.body?.note || '管理端恢复历史经验');
    } else {
      row = store.promoteExperience(agentId, req.params.id, req.body?.note || '管理端升格');
    }
    if (!row) return res.status(404).json({ status: 'error', error: '经验不存在' });
    return res.json({ status: 'success', experience: row });
  }));

  subRouter.get('/agent/:name/experiences/audit-preview', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const { metabolismMod } = loadDeps();
    const preview = metabolismMod.previewExperienceAudit(store, agentId);
    return res.json({ status: 'success', ...preview });
  }));

  subRouter.post('/agent/:name/experiences/audit-apply', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const { metabolismMod } = loadDeps();
    const result = metabolismMod.applyExperienceAuditAction(store, agentId, req.body || {});
    if (result.status !== 'applied') {
      return res.status(400).json({ status: 'error', ...result });
    }
    return res.json({ status: 'success', ...result });
  }));

  subRouter.delete('/agent/:name/experience/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteRecord(agentId, 'experiences', req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Interests & Works
  subRouter.post('/agent/:name/interest', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const result = store.addInterest({
      agentId,
      topic: req.body?.topic,
      question: req.body?.question || '',
      origin: req.body?.origin || 'self',
      progressNote: req.body?.progressNote || '',
      nextStep: req.body?.nextStep || ''
    });
    return res.json({ status: result.status === 'created' ? 'success' : 'error', ...result });
  }));

  subRouter.patch('/agent/:name/interest/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const result = store.updateInterest(agentId, req.params.id, req.body || {});
    if (!result) return res.status(404).json({ status: 'error', error: '兴趣不存在' });
    return res.json({ status: 'success', ...result });
  }));

  subRouter.post('/agent/:name/work', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, plugin } = resolveRuntime();
    const { workDrawerMod } = loadDeps();
    const worksRoot = plugin?.getWorksRoot?.() || options.worksDir || path.join(pluginRoot, 'data', 'works');
    const contentText = req.body?.contentText || '';
    let artifactPath = req.body?.artifactPath || '';
    let verified;
    if (req.body?.fileName) {
      const saved = workDrawerMod.writeWorkDrawerFile({
        worksRoot,
        agentId,
        fileName: req.body.fileName,
        content: contentText
      });
      artifactPath = saved.fullPath;
      verified = typeof req.body?.verified === 'boolean' ? req.body.verified : undefined;
    }
    const row = store.addWork({
      agentId,
      interestId: req.body?.interestId || null,
      title: req.body?.title,
      kind: req.body?.kind || 'note',
      artifactPath,
      summary: req.body?.summary || '',
      stage: req.body?.stage || 'completed',
      originKind: req.body?.originKind || 'original',
      contentText,
      verified,
      version: req.body?.version || 1
    });
    return res.json({ status: 'success', work: row });
  }));

  subRouter.patch('/agent/:name/work/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, plugin } = resolveRuntime();
    const { workDrawerMod } = loadDeps();
    const worksRoot = plugin?.getWorksRoot?.() || options.worksDir || path.join(pluginRoot, 'data', 'works');
    const updates = { ...(req.body || {}) };
    if (updates.fileName) {
      const prevWork = store.listWorks(agentId, { includeWithdrawn: true }).find((w) => w.id === req.params.id) || null;
      const existingDrawerContent = (updates.contentText === undefined && prevWork?.artifact_path)
        ? workDrawerMod.readWorkDrawerFile({ worksRoot, agentId, targetPath: prevWork.artifact_path })?.content
        : undefined;
      const fileBody = updates.contentText ?? existingDrawerContent ?? prevWork?.content_text ?? '';
      const saved = workDrawerMod.writeWorkDrawerFile({
        worksRoot,
        agentId,
        fileName: updates.fileName,
        content: fileBody
      });
      updates.artifactPath = saved.fullPath;
      updates.verified = typeof updates.verified === 'boolean' ? updates.verified : undefined;
    }
    const row = store.updateWork(agentId, req.params.id, updates);
    if (!row) return res.status(404).json({ status: 'error', error: '作品不存在' });
    return res.json({ status: 'success', work: row });
  }));

  subRouter.get('/agent/:name/work/:id/content', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, plugin } = resolveRuntime();
    const { workDrawerMod } = loadDeps();
    const worksRoot = plugin?.getWorksRoot?.() || options.worksDir || path.join(pluginRoot, 'data', 'works');
    const work = store.listWorks(agentId, { includeWithdrawn: true }).find((w) => w.id === req.params.id);
    if (!work) return res.status(404).json({ status: 'error', error: '作品不存在' });
    const file = work.artifact_path
      ? workDrawerMod.readWorkDrawerFile({ worksRoot, agentId, targetPath: work.artifact_path })
      : null;
    return res.json({
      status: 'success',
      work,
      drawerContent: file ? file.content : null,
      drawerFileName: file ? file.fileName : null
    });
  }));

  subRouter.delete('/agent/:name/work/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.withdrawWork(agentId, req.params.id);
    if (!row) return res.status(404).json({ status: 'error', error: '作品不存在' });
    return res.json({ status: 'success', work: row });
  }));

  // Milestones
  subRouter.post('/agent/:name/milestone', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.addMilestone({
      agentId,
      title: req.body?.title,
      note: req.body?.note || '',
      eventDate: req.body?.eventDate,
      remindBeforeDays: req.body?.remindBeforeDays ?? 3,
      annual: Boolean(req.body?.annual)
    });
    return res.json({ status: 'success', milestone: row });
  }));

  subRouter.delete('/agent/:name/milestone/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteMilestone(agentId, req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Metabolism
  subRouter.post('/agent/:name/metabolism/run', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const { metabolismMod } = loadDeps();
    const report = metabolismMod.runMetabolism(store, agentId, {
      autoApplyLowRisk: req.body?.autoApply !== false
    });
    return res.json({ status: 'success', ...report });
  }));

  subRouter.post('/agent/:name/metabolism/:id/:decision', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const { metabolismMod } = loadDeps();
    const result = metabolismMod.applyMetabolismProposal(store, agentId, req.params.id, req.params.decision);
    return res.json({ status: result.status === 'not_found' ? 'error' : 'success', ...result });
  }));

  // Reflector (idle & diary memory consolidation)
  subRouter.post('/agent/:name/reflect', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, plugin } = resolveRuntime();
    const { reflectorMod } = loadDeps();
    const dryRun = Boolean(req.body?.dryRun);
    const liveReflector = plugin?.getReflector?.();
    const targetReflector = liveReflector || reflectorMod.createReflector({ store, config: { enabled: true } });
    if (dryRun) {
      const report = await targetReflector.reflectAgent(agentId, { reason: 'admin', force: true, dryRun: true });
      return res.json({ status: report.status === 'error' ? 'error' : 'success', ...report });
    }
    const raced = await raceWithBackgroundHandoff(
      targetReflector.reflectAgent(agentId, { reason: 'admin', force: true, dryRun: false }),
      manualInlineTimeoutMs
    );
    if (raced.timedOut) {
      return res.json({
        status: 'success',
        resultStatus: 'running',
        background: true,
        agentId,
        summary: '闲时反刍已在后台继续执行，稍后点击刷新即可查看灵魂整理记录'
      });
    }
    const report = raced.value;
    return res.json({ status: report.status === 'error' ? 'error' : 'success', ...report });
  }));

  // Settings
  subRouter.patch('/agent/:name/settings', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, plugin } = resolveRuntime();
    if (typeof req.body?.paused === 'boolean') {
      store.setPaused(agentId, req.body.paused);
    }
    if (req.body?.heartbeatHours !== undefined) {
      store.setHeartbeatHours(agentId, req.body.heartbeatHours);
    }
    if (
      req.body?.leisureEnabled !== undefined ||
      req.body?.leisureFloorHours !== undefined ||
      req.body?.leisureShareEnabled !== undefined
    ) {
      store.updateAgentLeisureSettings(agentId, {
        leisureEnabled: req.body.leisureEnabled,
        leisureFloorHours: req.body.leisureFloorHours,
        leisureShareEnabled: req.body.leisureShareEnabled
      });
    }
    plugin?.getLeisure?.()?.syncLifecycle?.();
    const meta = store.ensureMeta(agentId);
    return res.json({ status: 'success', meta });
  }));

  for (const layer of subRouter.stack) {
    if (!layer.route) continue;
    const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
    const handlers = layer.route.stack.map((s) => s.handle);
    for (const prefix of ['/time-grain', '/agent-soul-v8']) {
      for (const m of methods) {
        router[m](`${prefix}${layer.route.path}`, ...handlers);
      }
    }
  }
  router.close = () => {
    if (fallbackStore) {
      try {
        fallbackStore.close();
      } catch {
        // ignore close error
      }
      fallbackStore = null;
    }
  };
  return router;
}

createTimeGrainRouter.createTimeGrainRouter = createTimeGrainRouter;
createTimeGrainRouter.createAgentSoulV8Router = createTimeGrainRouter;
module.exports = createTimeGrainRouter;
