'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const coreAffect = require('./core/affect');
const { injectContext, injectTailContext, findSlots } = require('./core/inject');
const { resolveRequestIdentity, cleanName, getTextContent } = require('./core/identity');
const { detectScene, renderSoulContext } = require('./core/context');
const { parseEnabledAgentsSpec, isAgentAllowedBySpec } = require('./core/agent-scope');
const { buildAgentAliases } = require('./core/agent-aliases');
const {
  inspectQueryCleanup,
  buildCleanSearchQuery,
  buildFactRetrievalView,
  extractRecalledDiaryContext
} = require('./core/cognition-view');
const { openSoulDb, isSingletonPreferenceKey } = require('./store/db');
const { createSoulToolHandler } = require('./services/soul-tool');
const { createMemoryBridge } = require('./services/memory-bridge');
const { createScheduler, finiteNum } = require('./services/scheduler');
const { createEventHooks } = require('./services/event-hooks');
const { createReflector } = require('./services/reflector');
const { createLeisureEngine, loadToolCallRecordStore, queryRecentToolCalls } = require('./services/leisure');
const {
  extractCreateTopicBlock,
  verifyCreateTopicRecord,
  executeManagedCreateTopic,
  inspectControlMarker,
  queryHostToolCallRecords
} = require('./services/proactive-delivery');
const { runMetabolism, applyMetabolismProposal } = require('./services/metabolism');
const createTimeGrainRouter = require('./routes/admin');

function pickCfg(cfg, suffix) {
  const tgKey = `TIMEGRAIN_${suffix}`;
  if (cfg && cfg[tgKey] !== undefined) return cfg[tgKey];
  const oldKey = `AGENTSOUL_${suffix}`;
  if (cfg && cfg[oldKey] !== undefined) return cfg[oldKey];
  return undefined;
}

function hasCfg(obj, suffix) {
  return Boolean(obj && (obj[`TIMEGRAIN_${suffix}`] !== undefined || obj[`AGENTSOUL_${suffix}`] !== undefined));
}

function getFileMtimeMax(filePath) {
  let maxMs = 0;
  for (const suffix of ['', '-wal']) {
    try {
      const s = fs.statSync(`${filePath}${suffix}`);
      if (s.isFile() && s.mtimeMs > maxMs) maxMs = s.mtimeMs;
    } catch {
      // ignore missing file
    }
  }
  return maxMs;
}

async function syncLegacyV8DataIfNewer(pluginDir, targetDbPath, legacyPluginDir = null) {
  const legacyDir = path.join(legacyPluginDir || path.resolve(pluginDir, '..', 'AgentSoulV8'), 'data');
  const legacyDbPath = path.join(legacyDir, 'agentsoul.sqlite');
  if (!fs.existsSync(legacyDbPath)) return false;

  // One-time initial migration ONLY: never overwrite an already-initialized timegrain.sqlite
  // even if legacy agentsoul.sqlite has a newer mtime (prevents wiping newer TimeGrain state).
  const targetExists = fs.existsSync(targetDbPath);
  let syncedDb = false;
  if (!targetExists) {
    fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
    const Database = require('better-sqlite3');
    const src = new Database(legacyDbPath, { readonly: true, fileMustExist: true });
    try {
      await src.backup(targetDbPath);
      syncedDb = true;
      console.log(`[TimeGrain] Initial legacy SQLite migration completed: ${legacyDbPath} -> ${targetDbPath}`);
    } finally {
      src.close();
    }
  } else {
    const legacyMtime = getFileMtimeMax(legacyDbPath);
    const targetMtime = getFileMtimeMax(targetDbPath);
    if (legacyMtime > targetMtime + 100) {
      console.warn(`[TimeGrain] Skipped overwriting existing ${targetDbPath} with legacy ${legacyDbPath} (already initialized).`);
    }
  }

  const legacyWorks = path.join(legacyDir, 'works');
  const targetWorks = path.join(path.dirname(targetDbPath), 'works');
  if (fs.existsSync(legacyWorks)) {
    const copyMissingOnly = (srcDir, dstDir) => {
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const s = path.join(srcDir, entry.name);
        const d = path.join(dstDir, entry.name);
        if (entry.isDirectory()) copyMissingOnly(s, d);
        else if (entry.isFile() && !fs.existsSync(d)) {
          fs.copyFileSync(s, d);
        }
      }
    };
    copyMissingOnly(legacyWorks, targetWorks);
  }
  return syncedDb;
}

function migrateLegacyV8Environment(legacyDir, targetConfigEnvPath) {
  const result = { inheritedConfig: false, archivedOrphanManifest: false };
  if (!legacyDir || !fs.existsSync(legacyDir)) return result;

  const legacyConfigPath = path.join(legacyDir, 'config.env');
  if (targetConfigEnvPath && !fs.existsSync(targetConfigEnvPath) && fs.existsSync(legacyConfigPath)) {
    const raw = fs.readFileSync(legacyConfigPath, 'utf8');
    const converted = raw
      .split(/\r?\n/)
      .map((line) => {
        const m = /^(\s*)AGENTSOUL_([A-Z0-9_]+)(\s*=.*)$/.exec(line);
        return m ? `${m[1]}TIMEGRAIN_${m[2]}${m[3]}` : line;
      })
      .join('\n');
    fs.mkdirSync(path.dirname(targetConfigEnvPath), { recursive: true });
    fs.writeFileSync(targetConfigEnvPath, converted, 'utf8');
    result.inheritedConfig = true;
    console.log(`[TimeGrain] Inherited legacy config.env from ${legacyConfigPath} -> ${targetConfigEnvPath}`);
  }

  const legacyEntryPath = path.join(legacyDir, 'index.js');
  const legacyManifestPath = path.join(legacyDir, 'plugin-manifest.json');
  if (!fs.existsSync(legacyEntryPath) && fs.existsSync(legacyManifestPath)) {
    const archivedPath = path.join(legacyDir, 'plugin-manifest.json.migrated');
    fs.rmSync(archivedPath, { force: true });
    fs.renameSync(legacyManifestPath, archivedPath);
    result.archivedOrphanManifest = true;
    console.log(`[TimeGrain] Archived orphan legacy manifest ${legacyManifestPath} -> ${archivedPath}`);
  }

  return result;
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function toNum(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeInjectPlacement(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'inline' || v === 'system') return 'inline';
  return 'tail';
}

function computeLeadingSystemPrefixHash(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const parts = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== 'system') break;
    parts.push(getTextContent(m.content));
  }
  if (parts.length === 0) return '';
  return crypto.createHash('sha256').update(parts.join('\n\0\n'), 'utf8').digest('hex').slice(0, 12);
}

function parseList(value) {
  if (Array.isArray(value)) return value.map((s) => String(s).trim()).filter(Boolean);
  if (typeof value !== 'string' || !value.trim()) return [];
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function verifyBearerApiKey(req, expectedKey) {
  const expected = String(expectedKey ?? process.env.Key ?? '').trim();
  if (!expected) return false;
  const auth = String(req?.headers?.authorization || '');
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return false;
  const provided = match[1].trim();
  if (!provided) return false;
  return crypto.timingSafeEqual(sha256Hex(provided), sha256Hex(expected));
}

function loadEnvFile(envPath) {
  const out = {};
  try {
    if (!fs.existsSync(envPath)) return out;
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  } catch {
    // Ignore unreadable config.env and fall back to defaults.
  }
  return out;
}

const QUIET_SKIP_RE = /\[\[QuietSkip\]\]/i;

function hasDirectRunBinding(result, rec, chk, reservationId, { isClaimedByOther = null, expectedTopicName = '', expectedMessage = '' } = {}) {
  // Explicit runId conflict ALWAYS rejects first (even if sourceNode === 'TimeGrain').
  if (reservationId && chk?.runId && chk.runId !== reservationId) {
    return false;
  }
  if (typeof isClaimedByOther === 'function' && isClaimedByOther(chk, 'proactive', reservationId)) {
    return false;
  }
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  if (expectedTopicName && chk?.topicName && chk.topicName !== expectedTopicName) {
    return false;
  }
  if (expectedMessage && chk?.initialMessage && norm(chk.initialMessage) !== norm(expectedMessage)) {
    return false;
  }
  if (reservationId && chk?.runId && chk.runId === reservationId) return true;
  if (result && typeof result === 'object') {
    const ids = [];
    if (result.recordId) ids.push(String(result.recordId).trim());
    if (result.tool_call_record_id) ids.push(String(result.tool_call_record_id).trim());
    if (Array.isArray(result.toolCallRecordIds)) {
      for (const x of result.toolCallRecordIds) if (x) ids.push(String(x).trim());
    }
    if (Array.isArray(result.recordIds)) {
      for (const x of result.recordIds) if (x) ids.push(String(x).trim());
    }
    if (rec?.id && ids.includes(String(rec.id).trim())) return true;
    const directTopic = String(result.topicId || result.topic_id || '').trim();
    if (directTopic && chk?.topicId && directTopic === chk.topicId) return true;
  }
  if (chk?.sourceNode === 'TimeGrain' && !chk?.runId) {
    if (expectedTopicName || expectedMessage) {
      return Boolean(
        (!expectedTopicName || chk?.topicName === expectedTopicName) &&
        (!expectedMessage || (chk?.initialMessage && norm(chk.initialMessage) === norm(expectedMessage)))
      );
    }
    return true;
  }
  return false;
}

function createVcpAgentDispatcher(
  dependencies = {},
  {
    projectRoot = '',
    toolCallRecordStore = null,
    proactiveDeliverer = null,
    checkDeliveryGate = null,
    consumeManagedShareReceipt = null,
    getInFlightReservation = null,
    claimShareArtifact = null,
    isShareClaimedByOther = null,
    clock = Date.now
  } = {}
) {
  return async ({ agentId, prompt, reservationId = null }) => {
    const agentAssistant = dependencies?.pluginManager?.getServiceModule?.('AgentAssistant');
    if (!agentAssistant || typeof agentAssistant.processToolCall !== 'function') {
      return { status: 'failed', delivered: false, reason: 'agent_assistant_unavailable', error: 'agent_assistant_unavailable' };
    }
    const startedAt = clock();
    const fullPrompt = `${prompt}\n\n（若真有想说的话，正式联系主人统一开独立新话题：可调用 TimeGrain(command="share", title="话题标题", message="正文")，或直接输出 <<<[CREATE_TOPIC]>>>{"topic_name":"话题标题","initial_message":"正文"}<<<[END_CREATE_TOPIC]>>>，或调用 TopicSponsor(command="CreateTopic")；若此刻没什么可说的，安静回复 [[QuietSkip]] 即可，不必勉强发送。）`;
    const result = await agentAssistant.processToolCall({
      agent_name: agentId,
      prompt: fullPrompt,
      maid: 'TimeGrain',
      temporary_contact: 'true'
    });
    const endNow = clock();
    const isDispatchError = Boolean(result && typeof result === 'object' && result.status === 'error');
    const text = isDispatchError ? '' : (typeof result === 'string' ? result : String(result?.result || result?.message || ''));
    const skipMarker = inspectControlMarker(text, 'QuietSkip');

    // Priority 1: Verified managed share receipt (always wins over QuietSkip / text blocks!)
    const inFlightRes = typeof getInFlightReservation === 'function' ? getInFlightReservation(agentId) : null;
    const ownerId = reservationId || inFlightRes?.entryId || null;
    const managedReceipt = (inFlightRes?.receipt && (inFlightRes.receipt.status === 'sent' || inFlightRes.receipt.status === 'unknown'))
      ? inFlightRes.receipt
      : (typeof consumeManagedShareReceipt === 'function'
          ? consumeManagedShareReceipt(agentId, { ownerKind: 'proactive', ownerId, sinceMs: startedAt - 1000 })
          : null);
    if (managedReceipt && (managedReceipt.status === 'sent' || managedReceipt.status === 'unknown')) {
      return {
        status: managedReceipt.status,
        delivered: managedReceipt.status === 'sent',
        topicId: managedReceipt.topicId || null,
        recordId: managedReceipt.recordId || null,
        sentAt: managedReceipt.sentAt || managedReceipt.at || endNow,
        reason: managedReceipt.status === 'sent' ? 'managed_share_receipt' : 'managed_share_unknown',
        error: managedReceipt.error || null
      };
    }

    const structuredHint = extractCreateTopicBlock(text);

    // Priority 2: Inspect host TopicSponsor records (including failed/running to explain evidence accurately)
    const recStore = toolCallRecordStore || loadToolCallRecordStore(projectRoot);
    const toolQuery = queryHostToolCallRecords(recStore, {
      agentId,
      sinceMs: startedAt - 2000,
      untilMs: endNow + 1000,
      includeFailed: true,
      toolNames: ['TopicSponsor']
    });
    let candidateCheck = null;
    let sawTopicAttempt = false;
    let sawFailedAttempt = false;
    let sawIncompleteEvidence = false;
    if (toolQuery.available) {
      for (const rec of toolQuery.records) {
        const tn = String(rec?.toolName || rec?.tool_name || '').toLowerCase();
        if (tn !== 'topicsponsor') continue;
        const chk = verifyCreateTopicRecord(rec, agentId);
        if (chk.verified && typeof isShareClaimedByOther === 'function' && isShareClaimedByOther(chk, 'proactive', ownerId)) {
          continue;
        }
        if (chk.verified && ownerId && chk.runId && chk.runId !== ownerId) {
          continue;
        }
        sawTopicAttempt = true;
        if (chk.verified) {
          if (hasDirectRunBinding(result, rec, chk, ownerId, {
            isClaimedByOther: isShareClaimedByOther,
            expectedTopicName: structuredHint?.topicName || '',
            expectedMessage: structuredHint?.initialMessage || ''
          })) {
            return {
              status: 'sent',
              delivered: true,
              topicId: chk.topicId,
              recordId: chk.recordId || null,
              sentAt: chk.startedAtMs || endNow,
              reason: 'verified_direct_record'
            };
          }
          if (!candidateCheck) candidateCheck = chk;
        } else if (chk.reason === 'record_failed') {
          sawFailedAttempt = true;
        } else if (['missing_payload', 'invalid_call_content', 'invalid_nested_arguments', 'payload_field_conflict', 'missing_or_error_return', 'missing_topic_id', 'record_not_succeeded', 'caller_identity_conflict'].includes(chk.reason)) {
          sawIncompleteEvidence = true;
        }
      }
    }

    // If an explicit managed share failed this turn, keep diagnostic context if nothing else delivered.
    if (isDispatchError) {
      return {
        status: 'failed',
        delivered: false,
        reason: 'dispatch_error',
        error: String(result.error || result.message || 'dispatch_error')
      };
    }

    // If unlinked candidate exists (e.g. same caller within window, no direct binding) and no explicit block,
    // surface as candidate_unlinked WITHOUT claiming sent or deducting proactive quota (R43 / A84).
    const block = extractCreateTopicBlock(text);
    if (candidateCheck && !block) {
      return {
        status: 'skipped',
        delivered: false,
        reason: 'candidate_unlinked',
        candidateTopicId: candidateCheck.topicId || null,
        candidateRecordId: candidateCheck.recordId || null
      };
    }

    // Priority 3: Explicit structured CreateTopic block -> final delivery gate check + single managed execution
    if (block && !skipMarker.explicit && typeof proactiveDeliverer === 'function') {
      if (typeof checkDeliveryGate === 'function') {
        const gate = checkDeliveryGate(agentId);
        if (gate && gate.allowed === false) {
          return {
            status: 'skipped',
            delivered: false,
            reason: `delivery_gate_${gate.reason || 'blocked'}`
          };
        }
      }
      const delivered = await proactiveDeliverer({
        agentId,
        topicName: block.topicName,
        initialMessage: block.initialMessage,
        runId: ownerId
      });
      if (delivered?.status === 'sent' && typeof claimShareArtifact === 'function') {
        claimShareArtifact({
          agentId,
          recordId: delivered.recordId || null,
          topicId: delivered.topicId || null,
          ownerKind: 'proactive',
          ownerId,
          at: delivered.sentAt || endNow
        });
      }
      return {
        ...delivered,
        reason: delivered?.status === 'sent' ? 'managed_block' : (delivered?.reason || 'managed_block_' + (delivered?.status || 'failed'))
      };
    }

    // Priority 4: Distinguish explicit skip vs quoted marker vs evidence gap vs failed attempt vs zero match (R44 / A86)
    if (skipMarker.explicit) {
      return { status: 'skipped', delivered: false, reason: 'explicit_skip' };
    }
    if (managedReceipt && managedReceipt.status === 'failed') {
      return {
        status: 'failed',
        delivered: false,
        reason: 'managed_share_failed',
        error: managedReceipt.error || null
      };
    }
    if (toolQuery.sourceStatus === 'disabled') {
      return { status: 'skipped', delivered: false, reason: 'record_store_disabled', error: 'no_verified_create_topic_receipt' };
    }
    if (toolQuery.sourceStatus === 'query_error') {
      return { status: 'skipped', delivered: false, reason: 'record_query_error', error: toolQuery.error || 'record_query_error' };
    }
    if (sawFailedAttempt) {
      return { status: 'failed', delivered: false, reason: 'delivery_attempt_failed' };
    }
    if (sawIncompleteEvidence) {
      return { status: 'skipped', delivered: false, reason: 'incomplete_evidence' };
    }
    if (sawTopicAttempt && candidateCheck) {
      return {
        status: 'skipped',
        delivered: false,
        reason: 'candidate_unlinked',
        candidateTopicId: candidateCheck.topicId || null,
        candidateRecordId: candidateCheck.recordId || null
      };
    }
    return {
      status: 'skipped',
      delivered: false,
      reason: skipMarker.quotedOnly ? 'no_delivery_detected_quoted_skip' : 'no_delivery_detected'
    };
  };
}

function createVcpLeisureDispatcher(dependencies = {}) {
  return async ({ agentId, prompt }) => {
    const agentAssistant = dependencies?.pluginManager?.getServiceModule?.('AgentAssistant');
    if (!agentAssistant || typeof agentAssistant.processToolCall !== 'function') {
      return { skipped: true, reason: 'agent_assistant_unavailable' };
    }
    return agentAssistant.processToolCall({
      agent_name: agentId,
      prompt,
      maid: 'TimeGrain',
      temporary_contact: 'true'
    });
  };
}

function createTimeGrainPlugin(options = {}) {
  let store = null;
  let toolHandler = null;
  let memoryBridge = null;
  let scheduler = null;
  let eventHooks = null;
  let reflector = null;
  let leisure = null;
  let runtimeConfig = {};
  let hostDependencies = {};
  let initialized = false;
  const recentSkips = [];
  const recentRecallDiagnostics = new Map(); // agentId -> bounded array (max 20)
  const inFlightPills = new Set();
  const lastLoggedInjectionByAgent = new Map();
  const recentTurnRenderCache = new Map(); // agentId -> { key, placement, staticAnchorText, dynamicText, renderedText, renderedAt }
  const lastMutationAtByAgent = new Map(); // agentId -> timestamp of last mutating tool call
  const activeThreadSessionByAgent = new Map(); // agentId -> { conversationId, lastSeenAt, threadIds: Set }
  const lastSystemPrefixByAgent = new Map(); // agentKey -> { hash, streak }
  const TOOL_CONTINUATION_CACHE_TTL_MS = 120 * 1000;
  const ACTIVE_THREAD_SESSION_HOLD_MS = 15 * 60 * 1000;

  function trackSystemPrefixStability(agentId, isGroup, messages) {
    const hash = computeLeadingSystemPrefixHash(messages);
    if (!agentId || !hash) {
      return { systemPrefixHash: hash, systemPrefixStable: false, systemPrefixStreak: 0 };
    }
    const key = `${agentId}:${isGroup ? 'group' : 'direct'}`;
    const prev = lastSystemPrefixByAgent.get(key);
    if (prev && prev.hash === hash) {
      const nextStreak = (prev.streak || 1) + 1;
      lastSystemPrefixByAgent.set(key, { hash, streak: nextStreak });
      return { systemPrefixHash: hash, systemPrefixStable: true, systemPrefixStreak: nextStreak };
    }
    lastSystemPrefixByAgent.set(key, { hash, streak: 1 });
    return { systemPrefixHash: hash, systemPrefixStable: false, systemPrefixStreak: 1 };
  }
  let reqSeq = 0;
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;

  const MAX_DIAG_AGENTS = 32;
  function recordRecallDiagnostic(agentId, summary) {
    if (!agentId || !summary) return;
    try {
      if (typeof options.onRecallDiagnostic === 'function') {
        options.onRecallDiagnostic(summary);
      }
      if (!recentRecallDiagnostics.has(agentId) && recentRecallDiagnostics.size >= MAX_DIAG_AGENTS) {
        const oldestKey = recentRecallDiagnostics.keys().next().value;
        if (oldestKey !== undefined) recentRecallDiagnostics.delete(oldestKey);
      }
      const list = recentRecallDiagnostics.get(agentId) || [];
      list.push(summary);
      if (list.length > 20) list.splice(0, list.length - 20);
      recentRecallDiagnostics.set(agentId, list);
    } catch {
      // Diagnostic errors must NEVER block normal chat (A52).
    }
  }

  function recordSkip({ agentId = null, reason, scene = null, detail = null }) {
    recentSkips.push({ at: clock(), agentId, reason, scene, detail });
    if (recentSkips.length > 20) recentSkips.splice(0, recentSkips.length - 20);
  }

  async function initialize(initialConfig = {}, dependencies = {}) {
    if (initialized) await shutdown();
    hostDependencies = dependencies || {};

    const normalizeEnvLayer = (raw = {}) => {
      const out = {};
      for (const [k, v] of Object.entries(raw || {})) {
        if (k.startsWith('AGENTSOUL_')) out[`TIMEGRAIN_${k.slice('AGENTSOUL_'.length)}`] = v;
      }
      for (const [k, v] of Object.entries(raw || {})) {
        if (!k.startsWith('AGENTSOUL_')) out[k] = v;
      }
      return out;
    };
    const configEnvPath = options.configEnvPath || path.join(__dirname, 'config.env');
    const legacyPluginDir = options.legacyPluginDir !== undefined
      ? options.legacyPluginDir
      : (!options.dbPath && !options.configEnvPath ? path.resolve(__dirname, '..', 'AgentSoulV8') : null);
    if (legacyPluginDir) {
      try {
        migrateLegacyV8Environment(legacyPluginDir, configEnvPath);
      } catch (migErr) {
        console.warn('[TimeGrain] Legacy environment migration skipped:', migErr.message);
      }
    }
    const fileConfig = loadEnvFile(configEnvPath);
    const cfg = { ...normalizeEnvLayer(fileConfig), ...normalizeEnvLayer(initialConfig) };
    const debug = toBool(pickCfg(cfg, 'DEBUG'), false);
    const explicitDbPath = options.dbPath || pickCfg(cfg, 'DB_PATH');
    const dbPath = explicitDbPath || path.join(__dirname, 'data', 'timegrain.sqlite');
    if (legacyPluginDir && dbPath !== ':memory:') {
      try {
        await syncLegacyV8DataIfNewer(__dirname, dbPath, legacyPluginDir);
      } catch (syncErr) {
        console.warn('[TimeGrain] Legacy SQLite delta-sync skipped:', syncErr.message);
      }
    }
    const enabledSpec = parseEnabledAgentsSpec(pickCfg(cfg, 'ENABLED_AGENTS'));
    const enabledAgents = enabledSpec.agents;

    function isAgentEnabled(name) {
      return isAgentAllowedBySpec(name, {
        mode: runtimeConfig.enabledMode,
        agents: runtimeConfig.enabledAgents
      });
    }

    runtimeConfig = {
      debug,
      dbPath,
      enabledMode: enabledSpec.mode,
      enabledAgents,
      budget: Math.max(100, Math.min(4096, Math.round(toNum(pickCfg(cfg, 'CONTEXT_BUDGET'), 1100)))),
      injectPlacement: normalizeInjectPlacement(pickCfg(cfg, 'INJECT_PLACEMENT')),
      cacheBreakpoint: toBool(pickCfg(cfg, 'CACHE_BREAKPOINT'), false),
      driftInterval: Math.max(0, Math.round(toNum(pickCfg(cfg, 'DRIFT_CHECK_TURNS'), 20))),
      reflectNudgeTurns: Math.max(0, Math.round(toNum(pickCfg(cfg, 'REFLECT_NUDGE_TURNS'), 8))),
      reflectEnabled: toBool(pickCfg(cfg, 'REFLECT_ENABLED'), false),
      mentionCooldownHours: Math.max(0, toNum(pickCfg(cfg, 'MENTION_COOLDOWN_HOURS'), 4)),
      proactiveEnabled: toBool(pickCfg(cfg, 'PROACTIVE_ENABLED'), false),
      leisureEnabled: toBool(pickCfg(cfg, 'LEISURE_ENABLED'), false),
      detailedRecallDiagnostics: toBool(pickCfg(cfg, 'RECALL_DIAGNOSTICS_DETAIL'), false),
      allowGroupPrivateContext: toBool(pickCfg(cfg, 'ALLOW_GROUP_PRIVATE_CONTEXT'), false)
    };

    const worksRoot = options.worksDir || (dbPath !== ':memory:' ? path.join(path.dirname(dbPath), 'works') : null);
    store = openSoulDb(dbPath, {
      clock,
      allowedArtifactRoots: worksRoot ? [worksRoot] : []
    });

    const projectRoot = options.projectRoot || path.resolve(__dirname, '..', '..');
    const managedShareReceipts = new Map();
    const claimedShareRegistry = new Map();
    const MAX_CLAIMED_SHARE_ENTRIES = 200;
    const trimClaimedShareRegistry = () => {
      while (claimedShareRegistry.size > MAX_CLAIMED_SHARE_ENTRIES) {
        const oldestKey = claimedShareRegistry.keys().next().value;
        if (!oldestKey) break;
        claimedShareRegistry.delete(oldestKey);
      }
    };
    const claimShareArtifact = ({ agentId, recordId = null, topicId = null, ownerKind = null, ownerId = null, at = clock() } = {}) => {
      if (!ownerKind && !ownerId) return;
      const entry = {
        agentId: agentId || null,
        ownerKind: ownerKind || null,
        ownerId: ownerId || null,
        at: at || clock()
      };
      if (recordId) claimedShareRegistry.set(`rec:${String(recordId).trim()}`, entry);
      if (topicId) claimedShareRegistry.set(`top:${String(topicId).trim()}`, entry);
      trimClaimedShareRegistry();
    };
    const isShareClaimedByOther = (ref, expectedOwnerKind = null, expectedOwnerId = null) => {
      if (!ref || typeof ref !== 'object') return false;
      const keys = [];
      if (ref.recordId) keys.push(`rec:${String(ref.recordId).trim()}`);
      if (ref.topicId) keys.push(`top:${String(ref.topicId).trim()}`);
      for (const k of keys) {
        const claim = claimedShareRegistry.get(k);
        if (!claim) continue;
        if (expectedOwnerKind && claim.ownerKind && claim.ownerKind !== expectedOwnerKind) return true;
        if (expectedOwnerId && claim.ownerId && claim.ownerId !== expectedOwnerId) return true;
      }
      return false;
    };
    const recordManagedShareReceipt = (agentId, receipt) => {
      if (!agentId || !receipt) return;
      const item = {
        ...receipt,
        ownerKind: receipt.ownerKind || null,
        ownerId: receipt.ownerId || null,
        at: receipt.at || clock()
      };
      claimShareArtifact({
        agentId,
        recordId: item.recordId || null,
        topicId: item.topicId || null,
        ownerKind: item.ownerKind,
        ownerId: item.ownerId,
        at: item.at
      });
      const list = managedShareReceipts.get(agentId) || [];
      list.push(item);
      if (list.length > 20) list.splice(0, list.length - 20);
      managedShareReceipts.set(agentId, list);
    };
    const consumeManagedShareReceipt = (agentId, sinceMsOrOpts = 0) => {
      const list = managedShareReceipts.get(agentId);
      if (!list || list.length === 0) return null;
      const isObj = sinceMsOrOpts && typeof sinceMsOrOpts === 'object';
      const sinceMs = isObj ? (Number(sinceMsOrOpts.sinceMs) || 0) : (Number(sinceMsOrOpts) || 0);
      const ownerKind = isObj ? (sinceMsOrOpts.ownerKind || null) : null;
      const ownerId = isObj ? (sinceMsOrOpts.ownerId || null) : null;
      let idx = -1;
      if (ownerId) {
        idx = list.findIndex((r) => r?.ownerId && r.ownerId === ownerId);
      }
      if (idx === -1) {
        idx = list.findIndex((r) => {
          if (ownerId && r?.ownerId && r.ownerId !== ownerId) return false;
          if (ownerKind && r?.ownerKind && r.ownerKind !== ownerKind) return false;
          return (r?.at || 0) >= sinceMs;
        });
      }
      if (idx === -1) return null;
      const [picked] = list.splice(idx, 1);
      return picked;
    };
    const proactiveDeliverer = options.proactiveDeliverer || (
      dependencies?.pluginManager
        ? ({ agentId, topicName, initialMessage, runId = null }) => executeManagedCreateTopic({
            pluginManager: dependencies.pluginManager,
            toolCallRecordStore: options.toolCallRecordStore || null,
            projectRoot,
            agentId,
            topicName,
            initialMessage,
            runId,
            isClaimedByOther: (ref) => isShareClaimedByOther(ref, 'proactive', runId),
            clock
          })
        : null
    );

    memoryBridge = createMemoryBridge(dependencies?.contextBridge || null, options.memoryBridgeOptions);
    scheduler = createScheduler({
      store,
      clock,
      rng: options.rng,
      isExternalBusy: (agentId) => Boolean(leisure?.isAgentRunning?.(agentId) || reflector?.getStatus?.(agentId)?.running),
      onProactiveSent: (payload) => eventHooks?.onProactiveSent?.(payload),
      dispatcher: options.dispatcher || (
        dependencies?.pluginManager
          ? createVcpAgentDispatcher(dependencies, {
              projectRoot,
              toolCallRecordStore: options.toolCallRecordStore || null,
              proactiveDeliverer,
              checkDeliveryGate: (aid) => scheduler?.checkShareGate?.(aid, clock(), { ignoreInFlight: true }) || { allowed: true },
              consumeManagedShareReceipt,
              getInFlightReservation: (aid) => scheduler?.getInFlightReservation?.(aid) || null,
              claimShareArtifact,
              isShareClaimedByOther,
              clock
            })
          : null
      ),
      config: {
        enabled: runtimeConfig.proactiveEnabled,
        quietStart: pickCfg(cfg, 'QUIET_START') || '23:00',
        quietEnd: pickCfg(cfg, 'QUIET_END') || '08:30',
        maxDailyGlobal: Math.round(finiteNum(pickCfg(cfg, 'DAILY_GLOBAL_LIMIT'), 3, { min: 0, max: 50 })),
        maxPerTick: Math.round(finiteNum(pickCfg(cfg, 'PROACTIVE_MAX_PER_TICK'), 1, { min: 1, max: 20 })),
        agentCooldownHours: finiteNum(pickCfg(cfg, 'AGENT_COOLDOWN_HOURS'), 6, { min: 0, max: 168 }),
        busyChatMinutes: Math.round(finiteNum(pickCfg(cfg, 'LEISURE_BUSY_CHAT_MINUTES'), 15, { min: 0, max: 240 })),
        sparkProbability: finiteNum(pickCfg(cfg, 'SPARK_PROBABILITY'), 0.25, { min: 0, max: 1 }),
        tickIntervalMs: Math.round(finiteNum(pickCfg(cfg, 'TICK_MINUTES'), 30, { min: 1 })) * 60000,
        enabledMode: enabledSpec.mode,
        targetAgents: enabledAgents
      }
    });
    eventHooks = createEventHooks({ store, scheduler, clock, rng: options.rng });
    const defaultDailyNoteRoot = fs.existsSync(path.join(projectRoot, 'dailynote'))
      ? path.join(projectRoot, 'dailynote')
      : path.join(projectRoot, 'DailyNote');
    reflector = createReflector({
      store,
      memoryBridge,
      clock,
      projectRoot,
      oneRingDir: options.oneRingDir || null,
      dailyNoteRoot: options.dailyNoteRoot || defaultDailyNoteRoot,
      agentDir: options.agentDir || null,
      llmCaller: options.reflectorLlmCaller || null,
      isExternalBusy: (agentId) => Boolean(leisure?.getStatus?.(null)?.runningAgents?.includes(agentId) || scheduler?.getInFlightReservation?.(agentId)),
      config: {
        enabled: runtimeConfig.reflectEnabled,
        model: pickCfg(cfg, 'REFLECT_MODEL') || '',
        apiUrl: pickCfg(cfg, 'REFLECT_API_URL') || '',
        apiKey: pickCfg(cfg, 'REFLECT_API_KEY') || '',
        idleMinutes: toNum(pickCfg(cfg, 'REFLECT_IDLE_MINUTES'), 15),
        cooldownMinutes: toNum(pickCfg(cfg, 'REFLECT_COOLDOWN_MINUTES'), 30),
        checkMinutes: toNum(pickCfg(cfg, 'REFLECT_CHECK_MINUTES'), 5),
        timeoutMs: toNum(pickCfg(cfg, 'REFLECT_TIMEOUT_MS'), 120000),
        enabledMode: enabledSpec.mode,
        targetAgents: enabledAgents
      }
    });
    leisure = createLeisureEngine({
      store,
      pluginManager: dependencies?.pluginManager || null,
      dispatcher: options.leisureDispatcher || createVcpLeisureDispatcher(dependencies),
      toolCallRecordStore: options.toolCallRecordStore || null,
      projectRoot,
      dailyNoteRoot: options.dailyNoteRoot || defaultDailyNoteRoot,
      availableToolsOverride: options.availableToolsOverride || null,
      isExternalBusy: (agentId) => Boolean(reflector?.getStatus?.(agentId)?.running || scheduler?.getInFlightReservation?.(agentId)),
      consumeManagedShareReceipt,
      isShareClaimedByOther,
      clock,
      rng: options.rng,
      config: {
        enabled: runtimeConfig.leisureEnabled,
        floorEnabled: toBool(pickCfg(cfg, 'LEISURE_FLOOR_ENABLED'), true),
        floorHours: finiteNum(pickCfg(cfg, 'LEISURE_FLOOR_HOURS'), 48, { min: 6, max: 336 }),
        wakeCooldownHours: finiteNum(pickCfg(cfg, 'LEISURE_COOLDOWN_HOURS'), 24, { min: 1, max: 168 }),
        maxDailyGlobal: Math.round(finiteNum(pickCfg(cfg, 'LEISURE_DAILY_GLOBAL_LIMIT'), 2, { min: 0, max: 20 })),
        busyChatMinutes: Math.round(finiteNum(pickCfg(cfg, 'LEISURE_BUSY_CHAT_MINUTES'), 15, { min: 0, max: 240 })),
        quietStart: pickCfg(cfg, 'QUIET_START') || '23:00',
        quietEnd: pickCfg(cfg, 'QUIET_END') || '08:30',
        tickMinutes: Math.round(finiteNum(pickCfg(cfg, 'LEISURE_TICK_MINUTES'), 30, { min: 1, max: 240 })),
        shareEnabled: toBool(pickCfg(cfg, 'LEISURE_SHARE_ENABLED'), false),
        enabledMode: enabledSpec.mode,
        targetAgents: enabledAgents
      }
    });
    toolHandler = createSoulToolHandler({
      store,
      scheduler,
      eventHooks,
      reflector,
      leisure,
      proactiveDeliverer,
      onManagedShareReceipt: recordManagedShareReceipt,
      worksRoot,
      clock
    });

    if (runtimeConfig.proactiveEnabled) {
      scheduler.start();
    }
    if (runtimeConfig.reflectEnabled) {
      reflector.start();
    }
    leisure.syncLifecycle();

    initialized = true;
    console.log(
      `[TimeGrain] Initialized. db=${dbPath}, agents=${enabledSpec.mode === 'none' ? 'none' : enabledSpec.mode === 'list' ? enabledAgents.join(',') : 'all'}, contextBridge=${memoryBridge.hasContextBridge}, proactive=${runtimeConfig.proactiveEnabled}`
    );
    return { status: 'initialized', version: '1.1.3' };
  }

  async function processMessages(messages, requestConfig = {}) {
    if (!initialized || !store) return messages;
    try {
      const identity = resolveRequestIdentity(messages, requestConfig);
      if (!identity.agentName) {
        if (findSlots(messages).length > 0) {
          recordSkip({ agentId: null, reason: 'identity_missing', scene: null, detail: 'slot_present' });
          console.warn('[TimeGrain] skipped: identity_missing (TimeGrain/AgentSoul slot present in system prompt)');
        }
        return messages;
      }
      if (!isAgentAllowedBySpec(identity.agentName, { mode: runtimeConfig.enabledMode, agents: runtimeConfig.enabledAgents })) {
        if (findSlots(messages).length > 0) {
          recordSkip({ agentId: identity.agentName, reason: 'agent_not_enabled', scene: null, detail: identity.identitySource });
          console.warn(`[TimeGrain] skipped: agent_not_enabled (${identity.agentName}, source=${identity.identitySource})`);
        } else if (runtimeConfig.debug) {
          console.log(`[TimeGrain] skipped: agent_not_enabled (${identity.agentName})`);
        }
        return messages;
      }

      const now = clock();
      const agentId = identity.agentName;
      // Read-only meta lookup first so non-user / background turns never create ghost agent_meta rows (ADV-P17-08).
      const existingMeta = store.getMeta(agentId);
      const meta = existingMeta || {
        paused: 0,
        turn_count: 0,
        last_drift_check_turn: 0,
        last_soul_write_turn: 0,
        last_nudge_turn: 0
      };
      const effectiveUserText = identity.unwrappedUserText || identity.lastUserText;
      const queryCleanup = identity.queryCleanup || inspectQueryCleanup(effectiveUserText);
      const searchQuery = queryCleanup.strippedWrappers?.length > 0 && queryCleanup.searchQuery === ''
        ? ''
        : (identity.searchQuery ?? queryCleanup.searchQuery ?? buildCleanSearchQuery(effectiveUserText));
      const scene = detectScene(searchQuery || (queryCleanup.strippedWrappers?.length > 0 ? '' : effectiveUserText));
      const paused = meta.paused === 1;
      const isGroupRestricted = Boolean(identity.isGroup && !runtimeConfig.allowGroupPrivateContext);
      if (isGroupRestricted) {
        const cleared = injectContext(messages, '', requestConfig?.signal, { targetAgentName: agentId, allowEmpty: true });
        recordSkip({ agentId, reason: 'group_private_blocked', scene, detail: identity.conversationId || 'group' });
        if (runtimeConfig.debug) {
          console.log(`[TimeGrain] group privacy guard active for ${agentId}; skipped private context injection`);
        }
        return cleared.injected ? cleared.messages : messages;
      }

      const placement = runtimeConfig.injectPlacement === 'inline' ? 'inline' : 'tail';
      const applyInjection = (targetMessages, staticText, dynamicText, inlineText) => {
        if (placement === 'tail') {
          return injectTailContext(targetMessages, {
            staticText,
            dynamicText,
            targetAgentName: agentId,
            realUserIndex: identity.realUserIndex,
            cacheBreakpoint: Boolean(runtimeConfig.cacheBreakpoint),
            signal: requestConfig?.signal
          });
        }
        const res = injectContext(targetMessages, inlineText, requestConfig?.signal, { targetAgentName: agentId });
        return { ...res, tailInserted: false, tailIndex: -1, cacheIndex: -1 };
      };

      const contCacheKey = `${agentId}|${identity.conversationId || ''}|${searchQuery}`;
      if (identity.isToolContinuation && !paused) {
        const cached = recentTurnRenderCache.get(agentId);
        const lastMutAt = lastMutationAtByAgent.get(agentId) || 0;
        const metaUpdatedAt = Number(meta.updated_at || 0);
        if (
          cached &&
          cached.key === contCacheKey &&
          cached.placement === placement &&
          now - cached.renderedAt <= TOOL_CONTINUATION_CACHE_TTL_MS &&
          lastMutAt <= cached.renderedAt &&
          metaUpdatedAt <= cached.renderedAt
        ) {
          const reused = applyInjection(messages, cached.staticAnchorText, cached.dynamicText, cached.renderedText);
          if (runtimeConfig.debug) {
            console.log(`[TimeGrain] Reused same-turn context for ${agentId} on tool continuation (${placement})`);
          }
          return reused.injected ? reused.messages : messages;
        }
      }

      const requestId = `req_${now}_${++reqSeq}`;
      const diagCollector = { stages: Object.create(null) };
      const ragContext = paused ? null : extractRecalledDiaryContext(identity.systemSegments || identity.systemText);

      const pills = identity.isRealUserDirect && !paused
        ? store.listPendingPills(agentId).filter((p) => !inFlightPills.has(p.id))
        : [];
      const claimedPillIds = pills.map((p) => p.id);
      for (const pid of claimedPillIds) inFlightPills.add(pid);
      try {
        const affects = paused ? [] : store.listAffects(agentId, { includeResolved: true });
        const cooldownMs = runtimeConfig.mentionCooldownHours * 3600000;
        const prevThreadSession = activeThreadSessionByAgent.get(agentId);
        const sameActiveThreadSession = Boolean(
          prevThreadSession &&
          identity.conversationId &&
          identity.conversationId !== 'unknown' &&
          prevThreadSession.conversationId === identity.conversationId &&
          now - prevThreadSession.lastSeenAt <= ACTIVE_THREAD_SESSION_HOLD_MS
        );
        const heldThreadIds = sameActiveThreadSession ? prevThreadSession.threadIds : new Set();
        const allOpenThreads = paused ? [] : store.listThreads(agentId, { statuses: ['open'], now });
        const threads = cooldownMs > 0
          ? allOpenThreads.filter((t) => heldThreadIds.has(t.id) || !t.last_mentioned_at || now - t.last_mentioned_at >= cooldownMs)
          : allOpenThreads;
        const milestones = paused ? [] : store.getUpcomingMilestones(agentId, now);
        const familyPulse = paused ? [] : store.listFamilyPulse(agentId, now, 2);
        const facts = paused ? [] : store.getActiveFactsForScene(agentId, scene, now);
        const inactiveFacts = paused ? [] : store.listInactiveFacts(agentId, { scene, now });
        const closedThreads = paused ? [] : store.listThreads(agentId, {
          statuses: ['resolved', 'no_follow_up'],
          now
        });
        const experiences = paused ? [] : store.listExperiences(agentId, { statuses: ['active', 'trial'] });
        const interests = paused ? [] : store.listInterests(agentId, { statuses: ['active'] });
        const pausedInterests = paused ? [] : store.listInterests(agentId, { statuses: ['paused'] });
        const pendingContinuations = paused ? [] : store.listPendingContinuations(agentId);

        let vectorPrep = {
          mode: paused || !searchQuery ? 'skipped' : 'no_bridge',
          elapsedMs: 0,
          queryVectorReady: false,
          queryVectorSource: 'none',
          totalCandidates: 0,
          cachedBefore: 0,
          readyAfter: 0,
          warmedCount: 0,
          batchesIssued: 0
        };
        if (!paused && searchQuery && memoryBridge?.hasSemanticBridge && typeof memoryBridge.prepareTurnVectors === 'function') {
          const factViewTexts = facts.map((f) => buildFactRetrievalView(f).searchText);
          const candidateTexts = [
            ...factViewTexts,
            ...threads.map((t) => `${t.title || ''} ${t.summary || ''}`),
            ...experiences.map((e) => `${e.trigger_cue || ''} ${e.behavior_guidance || ''}`),
            ...interests.map((i) => `${i.topic || ''} ${i.progress_note || ''} ${i.next_step || ''}`),
            ...pausedInterests.map((i) => `${i.topic || ''} ${i.question || ''} ${i.progress_note || ''}`)
          ];
          vectorPrep = await memoryBridge.prepareTurnVectors(searchQuery, candidateTexts, {
            timeoutMs: 250,
            priorityTexts: factViewTexts
          });
        }

        const staleConflicts = paused
          ? []
          : memoryBridge.hasSemanticBridge
            ? await memoryBridge.detectSemanticDiaryConflicts(ragContext, inactiveFacts, closedThreads, { queryText: searchQuery, activeFacts: facts })
            : memoryBridge.detectStaleDiaryConflicts(ragContext, inactiveFacts, closedThreads, { activeFacts: facts });

        const needDriftCheck =
          identity.isRealUserDirect &&
          !paused &&
          runtimeConfig.driftInterval > 0 &&
          meta.turn_count + 1 - meta.last_drift_check_turn >= runtimeConfig.driftInterval;

        const lastWriteOrNudge = Math.max(meta.last_soul_write_turn || 0, meta.last_nudge_turn || 0);
        const needReflectNudge =
          identity.isRealUserDirect &&
          !paused &&
          runtimeConfig.reflectNudgeTurns > 0 &&
          meta.turn_count + 1 - lastWriteOrNudge >= runtimeConfig.reflectNudgeTurns;

        const rendered = renderSoulContext({
          scene,
          pills,
          affects,
          threads,
          milestones,
          familyPulse,
          facts,
          staleConflicts,
          experiences,
          interests,
          pausedInterests,
          pendingContinuations,
          needDriftCheck,
          needReflectNudge,
          paused,
          now,
          budget: runtimeConfig.budget,
          queryText: searchQuery,
          scoreItems: memoryBridge ? memoryBridge.scoreItemsForTurn : null,
          scoreItemsDetailed: memoryBridge ? memoryBridge.scoreItemsDetailedForTurn : null,
          ragContext,
          diagnosticsCollector: diagCollector,
          isSingletonPreferenceKey
        });

        const injected = applyInjection(messages, rendered.staticAnchorText, rendered.dynamicText, rendered.text);
        if (!injected.injected) {
          if (injected.reason === 'invalid_context') {
            recordSkip({ agentId, reason: 'invalid_context', scene, detail: identity.identitySource });
            console.warn(`[TimeGrain] skipped: invalid_context (${agentId}, scene=${scene})`);
          } else if (runtimeConfig.debug) {
            console.log(`[TimeGrain] skipped: ${injected.reason} (${agentId})`);
          }
          return messages;
        }

        const prefixStability = trackSystemPrefixStability(agentId, Boolean(identity.isGroup), injected.messages);

        if (!paused) {
          recentTurnRenderCache.set(agentId, {
            key: contCacheKey,
            placement,
            staticAnchorText: rendered.staticAnchorText,
            dynamicText: rendered.dynamicText,
            renderedText: rendered.text,
            renderedAt: now
          });
        }

        const factDiag = rendered.factDiagnostics || {
          renderedFactCount: rendered.renderedFactCount || 0,
          coveredFactCount: rendered.coveredFactCount || 0,
          coveredFactIds: rendered.coveredFactIds || [],
          candidateCount: facts.length,
          groupedCount: 0,
          trace: []
        };
        const includePrivateText = Boolean(runtimeConfig.detailedRecallDiagnostics);
        if (!identity.isToolContinuation) {
          recordRecallDiagnostic(agentId, {
            requestId,
            timestamp: now,
            conversationId: identity.conversationId,
            conversationIdSource: identity.conversationIdSource || 'unknown',
            isGenuineUserTurn: Boolean(identity.isRealUserDirect),
            scene,
            paused,
            rawQueryLength: queryCleanup.rawLength,
            cleanQueryLength: queryCleanup.cleanLength,
            strippedWrappers: queryCleanup.strippedWrappers,
            ...(includePrivateText ? { queryPreview: searchQuery.slice(0, 200) } : {}),
            vectorPrep,
            ragCollaboration: summarizeRagCollaboration(ragContext),
            stages: diagCollector.stages,
            candidateCount: factDiag.candidateCount,
            renderedFactCount: factDiag.renderedFactCount,
            coveredFactCount: factDiag.coveredFactCount,
            groupedCount: factDiag.groupedCount,
            conflictCount: staleConflicts.length,
            usedChars: rendered.usedChars,
            budget: runtimeConfig.budget,
            placement,
            tailInserted: Boolean(injected.tailInserted),
            systemPrefixHash: prefixStability.systemPrefixHash,
            systemPrefixStable: prefixStability.systemPrefixStable,
            systemPrefixStreak: prefixStability.systemPrefixStreak,
            includedKeys: rendered.includedKeys,
            trace: factDiag.trace.map((item) => ({
              id: item.id,
              key: includePrivateText ? item.key : undefined,
              category: item.category,
              scope: item.scope,
              topicGroup: item.topicGroup,
              isTemp: item.isTemp,
              isOperationalLog: item.isOperationalLog,
              lex: item.lex,
              sem: item.sem,
              fused: item.fused,
              channel: item.channel,
              ragTopicCueHit: item.ragTopicCueHit,
              associationSource: item.associationSource,
              rank: item.rank,
              selected: item.selected,
              absorbedInto: item.absorbedInto,
              dropReason: item.dropReason
            }))
          });
        }

        const injSig = `${identity.conversationId}|${scene}|${rendered.consumedPillIds.join(',')}|${rendered.text}`;
        const prevInj = lastLoggedInjectionByAgent.get(agentId);
        if ((existingMeta || identity.isRealUserDirect) && (!prevInj || prevInj.sig !== injSig || (now - prevInj.at) >= 60000)) {
          store.logInjection({
            agentId,
            conversationId: identity.conversationId,
            scene,
            charCount: Array.from(rendered.text).length,
            affectCount: rendered.affectCount,
            threadCount: rendered.mentionedThreadIds.length,
            factCount: rendered.renderedFactCount,
            pillCount: rendered.consumedPillIds.length,
            conflictCount: staleConflicts.length,
            previewText: rendered.text,
            now
          });
          lastLoggedInjectionByAgent.set(agentId, { sig: injSig, at: now });
        }

        if (identity.isRealUserDirect && !paused) {
          store.ensureMeta(agentId, now);
          reflector?.notifyActivity?.(agentId);
          store.recordUserTurn(agentId, now, rendered.driftShown ? runtimeConfig.driftInterval : 0);
          if (rendered.nudgeShown) {
            store.markNudgeShown(agentId, now);
          }
          if (rendered.consumedPillIds.length > 0) {
            store.consumePills(agentId, rendered.consumedPillIds, now);
          }
          if (rendered.mentionedThreadIds.length > 0) {
            const newlyMentionedIds = rendered.mentionedThreadIds.filter((id) => !heldThreadIds.has(id));
            if (newlyMentionedIds.length > 0) {
              store.recordThreadMentions(newlyMentionedIds, now);
            }
            if (identity.conversationId && identity.conversationId !== 'unknown') {
              activeThreadSessionByAgent.set(agentId, {
                conversationId: identity.conversationId,
                lastSeenAt: now,
                threadIds: new Set([...heldThreadIds, ...rendered.mentionedThreadIds])
              });
            }
          }
        }

        if (runtimeConfig.debug) {
          console.log(`[TimeGrain] Injected ${agentId} (${scene}, source=${identity.identitySource}, ${rendered.usedChars} chars, pills=${rendered.consumedPillIds.length})`);
        }
        return injected.messages;
      } finally {
        for (const pid of claimedPillIds) inFlightPills.delete(pid);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || requestConfig?.signal?.aborted) throw err;
      recordSkip({ agentId: null, reason: 'error', scene: null, detail: String(err?.message || err).slice(0, 120) });
      console.warn('[TimeGrain] processMessages skipped on error:', err.message);
      return messages;
    }
  }

  async function processToolCall(args = {}, directContext = {}) {
    if (!initialized || !toolHandler) {
      return { status: 'error', error: 'TimeGrain 尚未初始化' };
    }
    const callerAgent = cleanName(directContext?.agentName) || cleanName(directContext?.maid) || cleanName(args?.agentName) || cleanName(args?.maid);
    if (callerAgent && !isAgentAllowedBySpec(callerAgent, { mode: runtimeConfig.enabledMode, agents: runtimeConfig.enabledAgents })) {
      recordSkip({ agentId: callerAgent, reason: 'tool_agent_not_enabled', scene: null, detail: String(args?.command || 'inspect') });
      return { status: 'error', error: `成员「${callerAgent}」尚未启用 TimeGrain` };
    }
    if (!callerAgent || store?.getMeta(callerAgent)?.paused !== 1) {
      reflector?.notifyActivity?.(callerAgent || null);
    }
    const res = await toolHandler.processToolCall(args, directContext);
    const cmd = String(args?.command || '').trim().toLowerCase();
    const act = String(args?.action || '').trim().toLowerCase();
    const isReadOnlyCall = cmd === 'inspect' || ['list', 'status', 'read_work'].includes(act);
    if (callerAgent && !isReadOnlyCall && res?.status !== 'error') {
      lastMutationAtByAgent.set(callerAgent, clock());
    }
    return res;
  }

  async function shutdown() {
    if (leisure) {
      leisure.stop();
      leisure = null;
    }
    if (reflector) {
      reflector.stop();
      reflector = null;
    }
    if (scheduler) {
      scheduler.stop();
      scheduler = null;
    }
    if (store) {
      store.close();
      store = null;
    }
    toolHandler = null;
    memoryBridge = null;
    eventHooks = null;
    hostDependencies = {};
    recentSkips.length = 0;
    recentRecallDiagnostics.clear();
    lastLoggedInjectionByAgent.clear();
    recentTurnRenderCache.clear();
    lastMutationAtByAgent.clear();
    activeThreadSessionByAgent.clear();
    lastSystemPrefixByAgent.clear();
    initialized = false;
  }

  function getRecallDiagnostics(agentId, { limit = 10 } = {}) {
    if (!agentId) return [];
    const list = recentRecallDiagnostics.get(agentId) || [];
    const safeLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 10)));
    return list.slice(-safeLimit).reverse();
  }

  function summarizeRagCollaboration(ragContext) {
    if (!ragContext) {
      return {
        hasExplicitRagBlocks: false,
        ragBlockCount: 0,
        ragTopicGroups: [],
        ragDiaryBooks: [],
        segmentCount: 0,
        malformedBlockCount: 0,
        oversizedBlockCount: 0,
        truncatedBlockCount: 0,
        omittedBlockCount: 0,
        scanTruncated: false,
        fallbackUsed: false,
        degraded: false,
        degradedReasons: []
      };
    }
    return {
      hasExplicitRagBlocks: Boolean(ragContext.hasExplicitRagBlocks),
      ragBlockCount: ragContext.ragBlockCount || 0,
      ragTopicGroups: Array.from(ragContext.ragTopicGroups || []),
      ragDiaryBooks: Array.isArray(ragContext.ragDiaryBooks) ? [...ragContext.ragDiaryBooks] : [],
      segmentCount: ragContext.segmentCount || 0,
      malformedBlockCount: ragContext.malformedBlockCount || 0,
      oversizedBlockCount: ragContext.oversizedBlockCount || 0,
      truncatedBlockCount: ragContext.truncatedBlockCount || 0,
      omittedBlockCount: ragContext.omittedBlockCount || 0,
      scanTruncated: Boolean(ragContext.scanTruncated),
      fallbackUsed: Boolean(ragContext.fallbackUsed),
      degraded: Boolean(ragContext.degraded),
      degradedReasons: Array.isArray(ragContext.degradedReasons) ? [...ragContext.degradedReasons] : []
    };
  }

  async function diagnoseRecall(agentId, { queryText = '', scene = '', systemText = '', systemMessages = null, messages = null, allowSemanticSystemConflict = true } = {}) {
    if (!store) return { status: 'error', error: 'TimeGrain 尚未初始化' };
    const now = clock();
    const meta = store.getMeta(agentId);
    const paused = meta?.paused === 1;
    const cleanup = inspectQueryCleanup(String(queryText || ''));
    const cleanQuery = cleanup.searchQuery;
    const resolvedScene = scene === 'technical' || scene === 'casual'
      ? scene
      : detectScene(cleanQuery || queryText);

    const facts = paused ? [] : store.getActiveFactsForScene(agentId, resolvedScene, now);
    const inactiveFacts = paused ? [] : store.listInactiveFacts(agentId, { scene: resolvedScene, now });
    const closedThreads = paused ? [] : store.listThreads(agentId, { statuses: ['resolved', 'no_follow_up'], now });
    const experiences = paused ? [] : store.listExperiences(agentId, { statuses: ['active', 'trial'] });
    const interests = paused ? [] : store.listInterests(agentId, { statuses: ['active'] });
    const pausedInterests = paused ? [] : store.listInterests(agentId, { statuses: ['paused'] });
    const threads = paused ? [] : store.listThreads(agentId, { statuses: ['open'], now });
    const diarySource = Array.isArray(systemMessages)
      ? systemMessages
      : (Array.isArray(messages) ? messages : systemText);
    const hasDiarySource = Array.isArray(diarySource) ? diarySource.length > 0 : Boolean(diarySource);
    const ragContext = paused ? null : extractRecalledDiaryContext(diarySource);
    const diagCollector = { stages: Object.create(null) };

    let vectorPrep = {
      mode: paused || !cleanQuery ? 'skipped' : 'no_bridge',
      elapsedMs: 0,
      queryVectorReady: false,
      queryVectorSource: 'none',
      totalCandidates: 0,
      cachedBefore: 0,
      readyAfter: 0,
      warmedCount: 0,
      batchesIssued: 0
    };
    if (!paused && cleanQuery && memoryBridge?.hasSemanticBridge && typeof memoryBridge.prepareTurnVectors === 'function') {
      const factViewTexts = facts.map((f) => buildFactRetrievalView(f).searchText);
      vectorPrep = await memoryBridge.prepareTurnVectors(cleanQuery, factViewTexts, {
        timeoutMs: 250,
        priorityTexts: factViewTexts
      });
    }

    const staleConflicts = paused || !hasDiarySource
      ? []
      : (allowSemanticSystemConflict && memoryBridge?.hasSemanticBridge)
        ? await memoryBridge.detectSemanticDiaryConflicts(ragContext, inactiveFacts, closedThreads, { queryText: cleanQuery, activeFacts: facts })
        : (memoryBridge ? memoryBridge.detectStaleDiaryConflicts(ragContext, inactiveFacts, closedThreads, { activeFacts: facts }) : []);

    const rendered = renderSoulContext({
      scene: resolvedScene,
      pills: paused ? [] : store.listPendingPills(agentId),
      affects: paused ? [] : store.listAffects(agentId, { includeResolved: true }),
      threads,
      milestones: paused ? [] : store.getUpcomingMilestones(agentId, now),
      familyPulse: paused ? [] : store.listFamilyPulse(agentId, now, 2),
      facts,
      staleConflicts,
      experiences,
      interests,
      pausedInterests,
      paused,
      now,
      budget: runtimeConfig.budget || 1100,
      queryText: cleanQuery,
      scoreItems: memoryBridge ? memoryBridge.scoreItemsForTurn : null,
      scoreItemsDetailed: memoryBridge ? memoryBridge.scoreItemsDetailedForTurn : null,
      ragContext,
      diagnosticsCollector: diagCollector,
      isSingletonPreferenceKey
    });

    return {
      status: 'success',
      readOnly: true,
      scene: rendered.scene,
      budget: runtimeConfig.budget || 1100,
      placement: runtimeConfig.injectPlacement === 'inline' ? 'inline' : 'tail',
      usedChars: rendered.usedChars,
      charCount: Array.from(rendered.text).length,
      text: rendered.text,
      includedKeys: rendered.includedKeys,
      queryCleanup: {
        rawLength: cleanup.rawLength,
        cleanLength: cleanup.cleanLength,
        strippedWrappers: cleanup.strippedWrappers,
        searchQuery: cleanQuery
      },
      vectorPrep,
      ragCollaboration: summarizeRagCollaboration(ragContext),
      stages: diagCollector.stages,
      renderedFactCount: rendered.renderedFactCount,
      coveredFactCount: rendered.coveredFactCount,
      coveredFactIds: rendered.coveredFactIds,
      conflictCount: staleConflicts.length,
      trace: rendered.factDiagnostics?.trace || []
    };
  }

  function renderPreview(agentId, scene = 'casual') {
    if (!store) return { text: '', scene, charCount: 0 };
    const now = clock();
    const meta = store.getMeta(agentId);
    const paused = meta?.paused === 1;
    const rendered = renderSoulContext({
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
      budget: runtimeConfig.budget || 1100,
      isSingletonPreferenceKey
    });
    return {
      text: rendered.text,
      scene: rendered.scene,
      charCount: Array.from(rendered.text).length,
      affectCount: rendered.affectCount,
      pillCount: rendered.consumedPillIds.length,
      renderedFactCount: rendered.renderedFactCount,
      coveredFactCount: rendered.coveredFactCount
    };
  }

  function updateRuntimeConfig(patch = {}) {
    if (hasCfg(patch, 'ENABLED_AGENTS')) {
      const nextSpec = parseEnabledAgentsSpec(pickCfg(patch, 'ENABLED_AGENTS'));
      runtimeConfig.enabledMode = nextSpec.mode;
      runtimeConfig.enabledAgents = nextSpec.agents;
      if (scheduler?.updateConfig) scheduler.updateConfig({ enabledMode: nextSpec.mode, targetAgents: nextSpec.agents });
      else if (scheduler?.config) {
        scheduler.config.enabledMode = nextSpec.mode;
        scheduler.config.targetAgents = nextSpec.agents;
      }
      if (reflector?.updateConfig) reflector.updateConfig({ enabledMode: nextSpec.mode, targetAgents: nextSpec.agents });
      else if (reflector?.config) {
        reflector.config.enabledMode = nextSpec.mode;
        reflector.config.targetAgents = nextSpec.agents;
      }
      if (leisure) leisure.updateConfig({ enabledMode: nextSpec.mode, targetAgents: nextSpec.agents });
    }
    if (hasCfg(patch, 'CONTEXT_BUDGET')) {
      runtimeConfig.budget = Math.max(100, Math.min(4096, Math.round(toNum(pickCfg(patch, 'CONTEXT_BUDGET'), runtimeConfig.budget || 1100))));
    }
    if (hasCfg(patch, 'INJECT_PLACEMENT')) {
      const nextPlacement = normalizeInjectPlacement(pickCfg(patch, 'INJECT_PLACEMENT'));
      if (nextPlacement !== runtimeConfig.injectPlacement) {
        runtimeConfig.injectPlacement = nextPlacement;
        recentTurnRenderCache.clear();
      }
    }
    if (hasCfg(patch, 'CACHE_BREAKPOINT')) {
      runtimeConfig.cacheBreakpoint = toBool(pickCfg(patch, 'CACHE_BREAKPOINT'), false);
    }
    if (hasCfg(patch, 'DRIFT_CHECK_TURNS')) {
      runtimeConfig.driftInterval = Math.max(0, Math.round(toNum(pickCfg(patch, 'DRIFT_CHECK_TURNS'), 20)));
    }
    if (hasCfg(patch, 'REFLECT_NUDGE_TURNS')) {
      runtimeConfig.reflectNudgeTurns = Math.max(0, Math.round(toNum(pickCfg(patch, 'REFLECT_NUDGE_TURNS'), 8)));
    }
    if (hasCfg(patch, 'MENTION_COOLDOWN_HOURS')) {
      runtimeConfig.mentionCooldownHours = Math.max(0, toNum(pickCfg(patch, 'MENTION_COOLDOWN_HOURS'), 4));
    }
    if (hasCfg(patch, 'PROACTIVE_ENABLED')) {
      runtimeConfig.proactiveEnabled = toBool(pickCfg(patch, 'PROACTIVE_ENABLED'), false);
    }
    if (scheduler) {
      const schedPatch = {};
      if (hasCfg(patch, 'PROACTIVE_ENABLED')) schedPatch.enabled = runtimeConfig.proactiveEnabled;
      if (hasCfg(patch, 'QUIET_START')) schedPatch.quietStart = String(pickCfg(patch, 'QUIET_START'));
      if (hasCfg(patch, 'QUIET_END')) schedPatch.quietEnd = String(pickCfg(patch, 'QUIET_END'));
      if (hasCfg(patch, 'DAILY_GLOBAL_LIMIT')) schedPatch.maxDailyGlobal = Math.round(finiteNum(pickCfg(patch, 'DAILY_GLOBAL_LIMIT'), 3, { min: 0, max: 50 }));
      if (hasCfg(patch, 'AGENT_COOLDOWN_HOURS')) schedPatch.agentCooldownHours = finiteNum(pickCfg(patch, 'AGENT_COOLDOWN_HOURS'), 6, { min: 0, max: 168 });
      if (hasCfg(patch, 'LEISURE_BUSY_CHAT_MINUTES')) schedPatch.busyChatMinutes = Math.round(finiteNum(pickCfg(patch, 'LEISURE_BUSY_CHAT_MINUTES'), 15, { min: 0, max: 240 }));
      if (Object.keys(schedPatch).length > 0) scheduler.updateConfig(schedPatch);
    }
    if (hasCfg(patch, 'LEISURE_ENABLED')) {
      runtimeConfig.leisureEnabled = toBool(pickCfg(patch, 'LEISURE_ENABLED'), false);
    }
    if (leisure) {
      const leisurePatch = {};
      if (hasCfg(patch, 'LEISURE_ENABLED')) leisurePatch.enabled = runtimeConfig.leisureEnabled;
      if (hasCfg(patch, 'LEISURE_FLOOR_ENABLED')) leisurePatch.floorEnabled = toBool(pickCfg(patch, 'LEISURE_FLOOR_ENABLED'), true);
      if (hasCfg(patch, 'LEISURE_FLOOR_HOURS')) leisurePatch.floorHours = finiteNum(pickCfg(patch, 'LEISURE_FLOOR_HOURS'), 48, { min: 6, max: 336 });
      if (hasCfg(patch, 'LEISURE_COOLDOWN_HOURS')) leisurePatch.wakeCooldownHours = finiteNum(pickCfg(patch, 'LEISURE_COOLDOWN_HOURS'), 24, { min: 1, max: 168 });
      if (hasCfg(patch, 'LEISURE_DAILY_GLOBAL_LIMIT')) leisurePatch.maxDailyGlobal = Math.round(finiteNum(pickCfg(patch, 'LEISURE_DAILY_GLOBAL_LIMIT'), 2, { min: 0, max: 20 }));
      if (hasCfg(patch, 'LEISURE_BUSY_CHAT_MINUTES')) leisurePatch.busyChatMinutes = Math.round(finiteNum(pickCfg(patch, 'LEISURE_BUSY_CHAT_MINUTES'), 15, { min: 0, max: 240 }));
      if (hasCfg(patch, 'LEISURE_TICK_MINUTES')) leisurePatch.tickMinutes = Math.round(finiteNum(pickCfg(patch, 'LEISURE_TICK_MINUTES'), 30, { min: 1, max: 240 }));
      if (hasCfg(patch, 'LEISURE_SHARE_ENABLED')) leisurePatch.shareEnabled = toBool(pickCfg(patch, 'LEISURE_SHARE_ENABLED'), false);
      if (hasCfg(patch, 'QUIET_START')) leisurePatch.quietStart = String(pickCfg(patch, 'QUIET_START'));
      if (hasCfg(patch, 'QUIET_END')) leisurePatch.quietEnd = String(pickCfg(patch, 'QUIET_END'));
      if (Object.keys(leisurePatch).length > 0) leisure.updateConfig(leisurePatch);
    }
    if (hasCfg(patch, 'REFLECT_MODEL') && reflector?.config) {
      reflector.config.model = String(pickCfg(patch, 'REFLECT_MODEL') || '').trim();
    }
    if (hasCfg(patch, 'REFLECT_ENABLED')) {
      runtimeConfig.reflectEnabled = toBool(pickCfg(patch, 'REFLECT_ENABLED'), false);
      if (reflector?.config) {
        reflector.config.enabled = runtimeConfig.reflectEnabled;
        if (runtimeConfig.reflectEnabled) reflector.start();
        else reflector.stop();
      }
    }
    return { ...runtimeConfig };
  }

  function inspect() {
    return {
      initialized,
      version: '1.1.3',
      hasContextBridge: Boolean(memoryBridge?.hasContextBridge),
      hasSemanticBridge: Boolean(memoryBridge?.hasSemanticBridge),
      config: { ...runtimeConfig },
      agents: store ? store.listAgents().length : 0,
      leisure: leisure ? leisure.getStatus(null) : null,
      recentSkips: [...recentSkips]
    };
  }

  function buildClientStatusPayload(focusAgentName = '') {
    if (!initialized || !store) return null;
    const now = clock();
    const names = runtimeConfig.enabledMode === 'none'
      ? []
      : runtimeConfig.enabledMode === 'list'
        ? runtimeConfig.enabledAgents
        : store.listAgents().map((a) => a.agent_id);
    const agentAssistantConfigPath = options.agentAssistantConfigPath
      || path.join(options.projectRoot || path.resolve(__dirname, '..', '..'), 'Plugin', 'AgentAssistant', 'config.json');
    const aliasMap = buildAgentAliases(names, agentAssistantConfigPath);

    const agents = names.map((name) => {
      const meta = store.getMeta(name) || {
        paused: 0,
        turn_count: 0,
        last_user_at: 0,
        last_leisure_activity_at: 0
      };
      const allAffects = store.listAffects(name, { includeResolved: true });
      const proj = coreAffect.projectAffects(allAffects, now);
      const multimodal = coreAffect.getMultimodalMoodSnapshot(allAffects, now);
      const openThreads = store.listThreads(name, { statuses: ['open'], now });
      const pendingPills = store.listPendingPills(name);
      const factsCount = store.listFacts(name, { now }).length;
      const upcomingMilestonesCount = store.getUpcomingMilestones(name, now).length;
      const hasPendingContinuation = store.listPendingContinuations(name).length > 0;
      return {
        name,
        aliases: aliasMap[name] || [name],
        paused: meta.paused === 1,
        turnCount: meta.turn_count || 0,
        lastUserAt: meta.last_user_at ? new Date(meta.last_user_at).toISOString() : null,
        lastLeisureActivityAt: meta.last_leisure_activity_at ? new Date(meta.last_leisure_activity_at).toISOString() : null,
        hasPendingContinuation,
        multimodal,
        activeAffectsCount: proj.active.length,
        echoAffectsCount: proj.echo.length,
        openThreadsCount: openThreads.length,
        pendingPillsCount: pendingPills.length,
        factsCount,
        upcomingMilestonesCount
      };
    });

    const requested = String(focusAgentName || '').trim();
    let focusId = '';
    if (requested && (names.includes(requested) || store.getMeta(requested))) {
      focusId = requested;
    } else if (agents.length > 0) {
      focusId = agents[0].name;
    }

    let focus = null;
    if (focusId) {
      const meta = store.getMeta(focusId) || { paused: 0 };
      const allAffects = store.listAffects(focusId, { includeResolved: true });
      const rawById = new Map(allAffects.map((r) => [r.id, r]));
      const attachHalfLife = (a) => ({
        ...a,
        halfLifeHours: Number((((rawById.get(a.id)?.half_life_ms) || 21600000) / 3600000).toFixed(2))
      });
      const proj = coreAffect.projectAffects(allAffects, now);
      const multimodal = coreAffect.getMultimodalMoodSnapshot(allAffects, now);
      const openThreads = store.listThreads(focusId, { statuses: ['open'], now });
      const pendingPills = store.listPendingPills(focusId);
      const milestones = store.getUpcomingMilestones(focusId, now);
      const latestLeisure = store.listLeisureLogs(focusId, 5).find((r) => r.trigger_kind !== 'baseline') || null;
      const latestWork = store.listWorks(focusId, { includeWithdrawn: false })[0] || null;
      focus = {
        agentId: focusId,
        paused: meta.paused === 1,
        multimodal,
        affects: {
          active: proj.active.slice(0, 8).map(attachHalfLife),
          echo: proj.echo.slice(0, 6).map(attachHalfLife),
          astrolabe: coreAffect.buildAstrolabeNodes(allAffects, now, 6)
        },
        threads: openThreads.slice(0, 4).map((t) => ({
          id: t.id,
          kind: t.kind,
          title: t.title,
          summary: t.summary || ''
        })),
        pills: pendingPills.slice(0, 3).map((p) => ({
          id: p.id,
          text: p.text,
          source: p.source || 'self'
        })),
        upcomingMilestones: milestones.slice(0, 2).map((m) => ({
          id: m.id,
          title: m.title,
          event_date: m.event_date,
          annual: m.annual,
          daysUntil: m.daysUntil,
          daysDiff: m.daysUntil
        })),
        latestLeisure,
        latestWork
      };
    }

    return {
      status: 'success',
      version: '1.1.3',
      timestamp: new Date(now).toISOString(),
      agents,
      focus
    };
  }

  function registerRoutes(app, adminApiRouter, pluginConfig, projectBasePath) {
    // Keep exact 4-parameter signature (no defaults): VCPToolBox/Plugin.js checks registerRoutes.length >= 4
    // to decide whether to inject the authenticated adminApiRouter.
    void pluginConfig;
    if (app && typeof app.get === 'function') {
      const statusHandler = (req, res) => {
        if (!verifyBearerApiKey(req, options.apiKey)) {
          return res.status(401).json({ status: 'error', error: 'Unauthorized' });
        }
        if (!initialized || !store) {
          return res.status(503).json({ status: 'error', error: 'TimeGrain not initialized' });
        }
        try {
          const agentParam = typeof req.query?.agent === 'string' ? req.query.agent.trim() : '';
          return res.status(200).json(buildClientStatusPayload(agentParam));
        } catch (err) {
          return res.status(500).json({ status: 'error', error: err.message || 'Status query failed' });
        }
      };
      app.get('/v1/timegrain/status', statusHandler);
      app.get('/v1/agentsoul/status', statusHandler);
    }
    if (adminApiRouter && typeof adminApiRouter.use === 'function' && !adminApiRouter.__timeGrainMounted) {
      Object.defineProperty(adminApiRouter, '__timeGrainMounted', {
        value: true,
        enumerable: false,
        configurable: true
      });
      const resolvedProjectRoot = projectBasePath || options.projectRoot || path.resolve(__dirname, '..', '..');
      adminApiRouter.use('/', createTimeGrainRouter({
        projectRoot: resolvedProjectRoot,
        pluginRoot: __dirname,
        dbPath: runtimeConfig.dbPath || options.dbPath,
        configEnvPath: options.configEnvPath || path.join(__dirname, 'config.env'),
        agentDir: options.agentDir,
        dailyNoteDir: options.dailyNoteRoot,
        oneRingDataDir: options.oneRingDir,
        worksDir: options.worksDir,
        pluginManager: hostDependencies?.pluginManager || null,
        pluginInstance: pluginApi
      }));
    }
  }

  const pluginApi = {
    initialize,
    processMessages,
    processToolCall,
    shutdown,
    inspect,
    renderPreview,
    getRecallDiagnostics,
    diagnoseRecall,
    updateRuntimeConfig,
    buildClientStatusPayload,
    registerRoutes,
    getScheduler: () => scheduler,
    getReflector: () => reflector,
    getLeisure: () => leisure,
    runAgentLeisure: (agentId, opts) => (leisure ? leisure.runAgentLeisure(agentId, opts) : { status: 'skipped', reason: 'disabled' }),
    reflectAgent: (agentId, opts) => (reflector ? reflector.reflectAgent(agentId, opts) : { status: 'skipped', reason: 'disabled' }),
    getStore: () => store,
    getWorksRoot: () => options.worksDir || (runtimeConfig.dbPath && runtimeConfig.dbPath !== ':memory:' ? path.join(path.dirname(runtimeConfig.dbPath), 'works') : null),
    getEventHooks: () => eventHooks,
    runMetabolism: (agentId, opts) => (store ? runMetabolism(store, agentId, opts) : null),
    applyMetabolismProposal: (agentId, id, decision) => (store ? applyMetabolismProposal(store, agentId, id, decision, clock()) : null)
  };
  return pluginApi;
}

const defaultInstance = createTimeGrainPlugin();

module.exports = {
  ...defaultInstance,
  createTimeGrainPlugin,
  createAgentSoulPlugin: createTimeGrainPlugin
};
