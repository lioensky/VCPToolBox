'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const coreAffect = require('./core/affect');
const { injectContext, findSlots } = require('./core/inject');
const { resolveRequestIdentity, cleanName } = require('./core/identity');
const { detectScene, renderSoulContext } = require('./core/context');
const { parseEnabledAgentsSpec, isAgentAllowedBySpec } = require('./core/agent-scope');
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
const { extractCreateTopicBlock, verifyCreateTopicRecord, executeManagedCreateTopic } = require('./services/proactive-delivery');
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

  const legacyMtime = getFileMtimeMax(legacyDbPath);
  const targetMtime = getFileMtimeMax(targetDbPath);
  const shouldSyncDb = !fs.existsSync(targetDbPath) || legacyMtime > targetMtime + 100;
  if (shouldSyncDb) {
    fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
    const Database = require('better-sqlite3');
    const src = new Database(legacyDbPath, { readonly: true, fileMustExist: true });
    try {
      await src.backup(targetDbPath);
      console.log(`[TimeGrain] Synced newer legacy SQLite from ${legacyDbPath} -> ${targetDbPath}`);
    } finally {
      src.close();
    }
  }

  const legacyWorks = path.join(legacyDir, 'works');
  const targetWorks = path.join(path.dirname(targetDbPath), 'works');
  if (fs.existsSync(legacyWorks)) {
    const copyMissingOrNewer = (srcDir, dstDir) => {
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const s = path.join(srcDir, entry.name);
        const d = path.join(dstDir, entry.name);
        if (entry.isDirectory()) copyMissingOrNewer(s, d);
        else if (entry.isFile()) {
          const sm = fs.statSync(s).mtimeMs;
          const dm = fs.existsSync(d) ? fs.statSync(d).mtimeMs : 0;
          if (!fs.existsSync(d) || sm > dm + 100) fs.copyFileSync(s, d);
        }
      }
    };
    copyMissingOrNewer(legacyWorks, targetWorks);
  }
  return shouldSyncDb;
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

function createVcpAgentDispatcher(
  dependencies = {},
  {
    projectRoot = '',
    toolCallRecordStore = null,
    proactiveDeliverer = null,
    consumeManagedShareReceipt = null,
    clock = Date.now
  } = {}
) {
  return async ({ agentId, prompt }) => {
    const agentAssistant = dependencies?.pluginManager?.getServiceModule?.('AgentAssistant');
    if (!agentAssistant || typeof agentAssistant.processToolCall !== 'function') {
      return { status: 'failed', delivered: false, error: 'agent_assistant_unavailable' };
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
    if (result && typeof result === 'object' && result.status === 'error') {
      return { status: 'failed', delivered: false, error: String(result.error || result.message || 'dispatch_error') };
    }
    const text = typeof result === 'string' ? result : String(result?.result || result?.message || '');
    if (QUIET_SKIP_RE.test(text)) {
      return { status: 'skipped', delivered: false };
    }

    // 1. Same-turn verified receipt produced via AgentSoul(command="share") — zero double-send!
    const managedReceipt = typeof consumeManagedShareReceipt === 'function'
      ? consumeManagedShareReceipt(agentId, startedAt - 1000)
      : null;
    if (managedReceipt) {
      return {
        status: managedReceipt.status || (managedReceipt.delivered ? 'sent' : 'failed'),
        delivered: Boolean(managedReceipt.delivered),
        topicId: managedReceipt.topicId || null,
        recordId: managedReceipt.recordId || null,
        error: managedReceipt.error || null
      };
    }

    // 2. Structured CreateTopic intent block -> single managed execution
    const block = extractCreateTopicBlock(text);
    if (block && typeof proactiveDeliverer === 'function') {
      return proactiveDeliverer({
        agentId,
        topicName: block.topicName,
        initialMessage: block.initialMessage
      });
    }

    // 3. Verify direct TopicSponsor(CreateTopic) record if toolCallRecordStore is enabled
    const recStore = toolCallRecordStore || loadToolCallRecordStore(projectRoot);
    const toolQuery = queryRecentToolCalls(recStore, {
      agentId,
      sinceMs: startedAt - 2000,
      untilMs: endNow + 1000
    });
    if (toolQuery.available) {
      for (const rec of toolQuery.records) {
        const chk = verifyCreateTopicRecord(rec, agentId);
        if (chk.verified) {
          return {
            status: 'sent',
            delivered: true,
            topicId: chk.topicId,
            recordId: chk.recordId || null
          };
        }
      }
      return { status: 'skipped', delivered: false };
    }

    // D09 / R22: Never blindly treat missing receipt / unavailable record store as delivered.
    return { status: 'skipped', delivered: false, error: 'no_verified_create_topic_receipt' };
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
      driftInterval: Math.max(0, Math.round(toNum(pickCfg(cfg, 'DRIFT_CHECK_TURNS'), 20))),
      reflectNudgeTurns: Math.max(0, Math.round(toNum(pickCfg(cfg, 'REFLECT_NUDGE_TURNS'), 8))),
      reflectEnabled: toBool(pickCfg(cfg, 'REFLECT_ENABLED'), false),
      mentionCooldownHours: Math.max(0, toNum(pickCfg(cfg, 'MENTION_COOLDOWN_HOURS'), 4)),
      proactiveEnabled: toBool(pickCfg(cfg, 'PROACTIVE_ENABLED'), false),
      leisureEnabled: toBool(pickCfg(cfg, 'LEISURE_ENABLED'), false),
      detailedRecallDiagnostics: toBool(pickCfg(cfg, 'RECALL_DIAGNOSTICS_DETAIL'), false)
    };

    const worksRoot = options.worksDir || (dbPath !== ':memory:' ? path.join(path.dirname(dbPath), 'works') : null);
    store = openSoulDb(dbPath, {
      clock,
      allowedArtifactRoots: worksRoot ? [worksRoot] : []
    });

    const projectRoot = options.projectRoot || path.resolve(__dirname, '..', '..');
    const managedShareReceipts = new Map();
    const recordManagedShareReceipt = (agentId, receipt) => {
      if (!agentId || !receipt) return;
      const list = managedShareReceipts.get(agentId) || [];
      list.push(receipt);
      if (list.length > 10) list.splice(0, list.length - 10);
      managedShareReceipts.set(agentId, list);
    };
    const consumeManagedShareReceipt = (agentId, sinceMs = 0) => {
      const list = managedShareReceipts.get(agentId);
      if (!list || list.length === 0) return null;
      const idx = list.findIndex((r) => (r?.at || 0) >= sinceMs);
      if (idx === -1) return null;
      const [picked] = list.splice(idx, 1);
      return picked;
    };
    const proactiveDeliverer = options.proactiveDeliverer || (
      dependencies?.pluginManager
        ? ({ agentId, topicName, initialMessage }) => executeManagedCreateTopic({
            pluginManager: dependencies.pluginManager,
            toolCallRecordStore: options.toolCallRecordStore || null,
            projectRoot,
            agentId,
            topicName,
            initialMessage,
            clock
          })
        : null
    );

    memoryBridge = createMemoryBridge(dependencies?.contextBridge || null, options.memoryBridgeOptions);
    scheduler = createScheduler({
      store,
      clock,
      rng: options.rng,
      onProactiveSent: (payload) => eventHooks?.onProactiveSent?.(payload),
      dispatcher: options.dispatcher || (
        dependencies?.pluginManager
          ? createVcpAgentDispatcher(dependencies, {
              projectRoot,
              toolCallRecordStore: options.toolCallRecordStore || null,
              proactiveDeliverer,
              consumeManagedShareReceipt,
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
      isExternalBusy: (agentId) => Boolean(leisure?.getStatus?.(null)?.runningAgents?.includes(agentId)),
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
      isExternalBusy: (agentId) => Boolean(reflector?.getStatus?.(agentId)?.running),
      consumeManagedShareReceipt,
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
    return { status: 'initialized', version: '1.0.0' };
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
      const requestId = `req_${now}_${++reqSeq}`;
      const diagCollector = { stages: Object.create(null) };
      const ragContext = paused ? null : extractRecalledDiaryContext(identity.systemText);

      const pills = identity.isRealUserDirect && !paused
        ? store.listPendingPills(agentId).filter((p) => !inFlightPills.has(p.id))
        : [];
      const claimedPillIds = pills.map((p) => p.id);
      for (const pid of claimedPillIds) inFlightPills.add(pid);
      try {
        const affects = paused ? [] : store.listAffects(agentId, { includeResolved: true });
        const cooldownMs = runtimeConfig.mentionCooldownHours * 3600000;
        const threads = paused ? [] : store.listThreads(agentId, {
          statuses: ['open'],
          now,
          respectCooldown: cooldownMs > 0,
          cooldownMs
        });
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
            ? await memoryBridge.detectSemanticDiaryConflicts(identity.systemText, inactiveFacts, closedThreads, { queryText: searchQuery, activeFacts: facts })
            : memoryBridge.detectStaleDiaryConflicts(identity.systemText, inactiveFacts, closedThreads, { activeFacts: facts });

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

        const injected = injectContext(messages, rendered.text, requestConfig?.signal, { targetAgentName: agentId });
        if (!injected.injected) {
          if (injected.reason === 'invalid_context') {
            recordSkip({ agentId, reason: 'invalid_context', scene, detail: identity.identitySource });
            console.warn(`[TimeGrain] skipped: invalid_context (${agentId}, scene=${scene})`);
          } else if (runtimeConfig.debug) {
            console.log(`[TimeGrain] skipped: ${injected.reason} (${agentId})`);
          }
          return messages;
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
          ragCollaboration: ragContext ? {
            hasExplicitRagBlocks: ragContext.hasExplicitRagBlocks,
            ragBlockCount: ragContext.ragBlockCount,
            ragTopicGroups: Array.from(ragContext.ragTopicGroups || [])
          } : { hasExplicitRagBlocks: false, ragBlockCount: 0, ragTopicGroups: [] },
          stages: diagCollector.stages,
          candidateCount: factDiag.candidateCount,
          renderedFactCount: factDiag.renderedFactCount,
          coveredFactCount: factDiag.coveredFactCount,
          groupedCount: factDiag.groupedCount,
          conflictCount: staleConflicts.length,
          usedChars: rendered.usedChars,
          budget: runtimeConfig.budget,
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
            store.recordThreadMentions(rendered.mentionedThreadIds, now);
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
    return toolHandler.processToolCall(args, directContext);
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
    initialized = false;
  }

  function getRecallDiagnostics(agentId, { limit = 10 } = {}) {
    if (!agentId) return [];
    const list = recentRecallDiagnostics.get(agentId) || [];
    const safeLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 10)));
    return list.slice(-safeLimit).reverse();
  }

  async function diagnoseRecall(agentId, { queryText = '', scene = '', systemText = '', allowSemanticSystemConflict = true } = {}) {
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
    const ragContext = paused ? null : extractRecalledDiaryContext(systemText);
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

    const staleConflicts = paused || !systemText
      ? []
      : (allowSemanticSystemConflict && memoryBridge?.hasSemanticBridge)
        ? await memoryBridge.detectSemanticDiaryConflicts(systemText, inactiveFacts, closedThreads, { queryText: cleanQuery, activeFacts: facts })
        : (memoryBridge ? memoryBridge.detectStaleDiaryConflicts(systemText, inactiveFacts, closedThreads, { activeFacts: facts }) : []);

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
      ragCollaboration: ragContext ? {
        hasExplicitRagBlocks: ragContext.hasExplicitRagBlocks,
        ragBlockCount: ragContext.ragBlockCount,
        ragTopicGroups: Array.from(ragContext.ragTopicGroups || [])
      } : { hasExplicitRagBlocks: false, ragBlockCount: 0, ragTopicGroups: [] },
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
      version: '1.0.0',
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
      const latestLeisure = store.listLeisureLogs(focusId, 1)[0] || null;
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
          daysDiff: m.daysDiff
        })),
        latestLeisure,
        latestWork
      };
    }

    return {
      status: 'success',
      version: '1.0.0',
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
