'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const coreAffect = require('./core/affect');
const { injectContext, findSlots } = require('./core/inject');
const { resolveRequestIdentity, cleanName } = require('./core/identity');
const { detectScene, renderSoulContext } = require('./core/context');
const { openSoulDb } = require('./store/db');
const { createSoulToolHandler } = require('./services/soul-tool');
const { createMemoryBridge } = require('./services/memory-bridge');
const { createScheduler } = require('./services/scheduler');
const { createEventHooks } = require('./services/event-hooks');
const { createReflector } = require('./services/reflector');
const { createLeisureEngine, loadToolCallRecordStore, queryRecentToolCalls } = require('./services/leisure');
const { runMetabolism, applyMetabolismProposal } = require('./services/metabolism');
const createAgentSoulV8Router = require('./routes/admin');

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

function createVcpAgentDispatcher(dependencies = {}, { projectRoot = '', toolCallRecordStore = null, clock = Date.now } = {}) {
  return async ({ agentId, prompt }) => {
    const agentAssistant = dependencies?.pluginManager?.getServiceModule?.('AgentAssistant');
    if (!agentAssistant || typeof agentAssistant.processToolCall !== 'function') {
      return false;
    }
    const startedAt = clock();
    const fullPrompt = `${prompt}\n\n（若真有想说的话，请用你平时的方式调用 TopicSponsor 联系主人；若此刻没什么可说的，安静回复 [[QuietSkip]] 即可，不必勉强发送。）`;
    const result = await agentAssistant.processToolCall({
      agent_name: agentId,
      prompt: fullPrompt,
      maid: 'AgentSoul',
      temporary_contact: 'true'
    });
    const endNow = clock();
    if (result && typeof result === 'object' && result.status === 'error') {
      return false;
    }
    const text = typeof result === 'string' ? result : String(result?.result || result?.message || '');
    if (QUIET_SKIP_RE.test(text)) {
      return false;
    }
    const recStore = toolCallRecordStore || loadToolCallRecordStore(projectRoot);
    const toolQuery = queryRecentToolCalls(recStore, {
      agentId,
      sinceMs: startedAt - 2000,
      untilMs: endNow + 1000
    });
    if (toolQuery.available) {
      return toolQuery.tools.some((t) => /^(?:TopicSponsor|AgentMessage)$/i.test(t));
    }
    return true;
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
      maid: 'AgentSoul',
      temporary_contact: 'true'
    });
  };
}

function createAgentSoulPlugin(options = {}) {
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
  const inFlightPills = new Set();
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;

  function recordSkip({ agentId = null, reason, scene = null, detail = null }) {
    recentSkips.push({ at: clock(), agentId, reason, scene, detail });
    if (recentSkips.length > 20) recentSkips.splice(0, recentSkips.length - 20);
  }

  async function initialize(initialConfig = {}, dependencies = {}) {
    if (initialized) await shutdown();
    hostDependencies = dependencies || {};

    const fileConfig = loadEnvFile(path.join(__dirname, 'config.env'));
    const cfg = { ...fileConfig, ...initialConfig };
    const debug = toBool(cfg.AGENTSOUL_DEBUG, false);
    const dbPath = options.dbPath || cfg.AGENTSOUL_DB_PATH || path.join(__dirname, 'data', 'agentsoul.sqlite');
    const enabledAgents = parseList(cfg.AGENTSOUL_ENABLED_AGENTS);

    runtimeConfig = {
      debug,
      dbPath,
      enabledAgents,
      budget: Math.max(100, Math.min(4096, Math.round(toNum(cfg.AGENTSOUL_CONTEXT_BUDGET, 1100)))),
      driftInterval: Math.max(0, Math.round(toNum(cfg.AGENTSOUL_DRIFT_CHECK_TURNS, 20))),
      reflectNudgeTurns: Math.max(0, Math.round(toNum(cfg.AGENTSOUL_REFLECT_NUDGE_TURNS, 8))),
      reflectEnabled: toBool(cfg.AGENTSOUL_REFLECT_ENABLED, false),
      mentionCooldownHours: Math.max(0, toNum(cfg.AGENTSOUL_MENTION_COOLDOWN_HOURS, 4)),
      proactiveEnabled: toBool(cfg.AGENTSOUL_PROACTIVE_ENABLED, false),
      leisureEnabled: toBool(cfg.AGENTSOUL_LEISURE_ENABLED, false)
    };

    store = openSoulDb(dbPath, { clock });

    const projectRoot = options.projectRoot || path.resolve(__dirname, '..', '..');
    memoryBridge = createMemoryBridge(dependencies?.contextBridge || null);
    scheduler = createScheduler({
      store,
      clock,
      rng: options.rng,
      dispatcher: options.dispatcher || (
        dependencies?.pluginManager
          ? createVcpAgentDispatcher(dependencies, {
              projectRoot,
              toolCallRecordStore: options.toolCallRecordStore || null,
              clock
            })
          : null
      ),
      config: {
        enabled: runtimeConfig.proactiveEnabled,
        quietStart: cfg.AGENTSOUL_QUIET_START || '23:00',
        quietEnd: cfg.AGENTSOUL_QUIET_END || '08:30',
        maxDailyGlobal: toNum(cfg.AGENTSOUL_DAILY_GLOBAL_LIMIT, 3),
        maxPerTick: Math.max(1, Math.round(toNum(cfg.AGENTSOUL_PROACTIVE_MAX_PER_TICK, 1))),
        agentCooldownHours: toNum(cfg.AGENTSOUL_AGENT_COOLDOWN_HOURS, 6),
        sparkProbability: toNum(cfg.AGENTSOUL_SPARK_PROBABILITY, 0.25),
        tickIntervalMs: toNum(cfg.AGENTSOUL_TICK_MINUTES, 30) * 60000,
        targetAgents: enabledAgents
      }
    });
    eventHooks = createEventHooks({ store, scheduler, clock, rng: options.rng });
    const defaultDailyNoteRoot = fs.existsSync(path.join(projectRoot, 'dailynote'))
      ? path.join(projectRoot, 'dailynote')
      : path.join(projectRoot, 'DailyNote');
    const worksRoot = options.worksDir || (dbPath !== ':memory:' ? path.join(path.dirname(dbPath), 'works') : null);
    reflector = createReflector({
      store,
      clock,
      projectRoot,
      oneRingDir: options.oneRingDir || null,
      dailyNoteRoot: options.dailyNoteRoot || defaultDailyNoteRoot,
      agentDir: options.agentDir || null,
      llmCaller: options.reflectorLlmCaller || null,
      isExternalBusy: (agentId) => Boolean(leisure?.getStatus?.(null)?.runningAgents?.includes(agentId)),
      config: {
        enabled: runtimeConfig.reflectEnabled,
        model: cfg.AGENTSOUL_REFLECT_MODEL || '',
        apiUrl: cfg.AGENTSOUL_REFLECT_API_URL || '',
        apiKey: cfg.AGENTSOUL_REFLECT_API_KEY || '',
        idleMinutes: toNum(cfg.AGENTSOUL_REFLECT_IDLE_MINUTES, 15),
        cooldownMinutes: toNum(cfg.AGENTSOUL_REFLECT_COOLDOWN_MINUTES, 30),
        checkMinutes: toNum(cfg.AGENTSOUL_REFLECT_CHECK_MINUTES, 5),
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
      clock,
      rng: options.rng,
      config: {
        enabled: runtimeConfig.leisureEnabled,
        floorEnabled: toBool(cfg.AGENTSOUL_LEISURE_FLOOR_ENABLED, true),
        floorHours: toNum(cfg.AGENTSOUL_LEISURE_FLOOR_HOURS, 48),
        wakeCooldownHours: toNum(cfg.AGENTSOUL_LEISURE_COOLDOWN_HOURS, 24),
        maxDailyGlobal: toNum(cfg.AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT, 2),
        busyChatMinutes: toNum(cfg.AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES, 15),
        quietStart: cfg.AGENTSOUL_QUIET_START || '23:00',
        quietEnd: cfg.AGENTSOUL_QUIET_END || '08:30',
        tickMinutes: toNum(cfg.AGENTSOUL_LEISURE_TICK_MINUTES, 30),
        shareEnabled: toBool(cfg.AGENTSOUL_LEISURE_SHARE_ENABLED, false),
        targetAgents: enabledAgents
      }
    });
    toolHandler = createSoulToolHandler({ store, scheduler, eventHooks, reflector, leisure, worksRoot, clock });

    if (runtimeConfig.proactiveEnabled) {
      scheduler.start();
    }
    if (runtimeConfig.reflectEnabled) {
      reflector.start();
    }
    leisure.syncLifecycle();

    initialized = true;
    console.log(
      `[AgentSoulV8] Initialized. db=${dbPath}, agents=${enabledAgents.length ? enabledAgents.join(',') : 'all'}, contextBridge=${memoryBridge.hasContextBridge}, proactive=${runtimeConfig.proactiveEnabled}`
    );
    return { status: 'initialized', version: '8.0.0' };
  }

  async function processMessages(messages, requestConfig = {}) {
    if (!initialized || !store) return messages;
    try {
      const identity = resolveRequestIdentity(messages, requestConfig);
      if (!identity.agentName) {
        if (findSlots(messages).length > 0) {
          recordSkip({ agentId: null, reason: 'identity_missing', scene: null, detail: 'slot_present' });
          console.warn('[AgentSoulV8] skipped: identity_missing (AgentSoul slot present in system prompt)');
        }
        return messages;
      }
      if (runtimeConfig.enabledAgents.length > 0 && !runtimeConfig.enabledAgents.includes(identity.agentName)) {
        if (findSlots(messages).length > 0) {
          recordSkip({ agentId: identity.agentName, reason: 'agent_not_enabled', scene: null, detail: identity.identitySource });
          console.warn(`[AgentSoulV8] skipped: agent_not_enabled (${identity.agentName}, source=${identity.identitySource})`);
        } else if (runtimeConfig.debug) {
          console.log(`[AgentSoulV8] skipped: agent_not_enabled (${identity.agentName})`);
        }
        return messages;
      }

      const now = clock();
      const agentId = identity.agentName;
      const meta = store.ensureMeta(agentId, now);
      const effectiveUserText = identity.unwrappedUserText || identity.lastUserText;
      const scene = detectScene(effectiveUserText);
      const paused = meta.paused === 1;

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
        const inactiveFacts = paused ? [] : store.listInactiveFacts(agentId);
        const closedThreads = paused ? [] : store.listThreads(agentId, {
          statuses: ['resolved', 'no_follow_up'],
          now
        });
        const staleConflicts = paused
          ? []
          : memoryBridge.hasSemanticBridge
            ? await memoryBridge.detectSemanticDiaryConflicts(identity.systemText, inactiveFacts, closedThreads)
            : memoryBridge.detectStaleDiaryConflicts(identity.systemText, inactiveFacts, closedThreads);
        const experiences = paused ? [] : store.listExperiences(agentId, { statuses: ['active', 'trial'] });
        const interests = paused ? [] : store.listInterests(agentId, { statuses: ['active'] });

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
          needDriftCheck,
          needReflectNudge,
          paused,
          now,
          budget: runtimeConfig.budget,
          queryText: effectiveUserText,
          scoreItems: memoryBridge ? memoryBridge.scoreItemsForTurn : null
        });

        const injected = injectContext(messages, rendered.text, requestConfig?.signal, { targetAgentName: agentId });
        if (!injected.injected) {
          if (injected.reason === 'invalid_context') {
            recordSkip({ agentId, reason: 'invalid_context', scene, detail: identity.identitySource });
            console.warn(`[AgentSoulV8] skipped: invalid_context (${agentId}, scene=${scene})`);
          } else if (runtimeConfig.debug) {
            console.log(`[AgentSoulV8] skipped: ${injected.reason} (${agentId})`);
          }
          return messages;
        }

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

        if (identity.isRealUserDirect) {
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
          console.log(`[AgentSoulV8] Injected ${agentId} (${scene}, source=${identity.identitySource}, ${rendered.usedChars} chars, pills=${rendered.consumedPillIds.length})`);
        }
        return injected.messages;
      } finally {
        for (const pid of claimedPillIds) inFlightPills.delete(pid);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || requestConfig?.signal?.aborted) throw err;
      recordSkip({ agentId: null, reason: 'error', scene: null, detail: String(err?.message || err).slice(0, 120) });
      console.warn('[AgentSoulV8] processMessages skipped on error:', err.message);
      return messages;
    }
  }

  async function processToolCall(args = {}, directContext = {}) {
    if (!initialized || !toolHandler) {
      return { status: 'error', error: 'AgentSoulV8 尚未初始化' };
    }
    const callerAgent = cleanName(directContext?.agentName) || cleanName(directContext?.maid) || cleanName(args?.agentName) || cleanName(args?.maid);
    if (runtimeConfig.enabledAgents.length > 0 && callerAgent && !runtimeConfig.enabledAgents.includes(callerAgent)) {
      recordSkip({ agentId: callerAgent, reason: 'tool_agent_not_enabled', scene: null, detail: String(args?.command || 'inspect') });
      return { status: 'error', error: `成员「${callerAgent}」尚未启用 AgentSoul` };
    }
    reflector?.notifyActivity?.(callerAgent || null);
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
    initialized = false;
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
      budget: runtimeConfig.budget || 1100
    });
    return {
      text: rendered.text,
      scene: rendered.scene,
      charCount: Array.from(rendered.text).length,
      affectCount: rendered.affectCount,
      pillCount: rendered.consumedPillIds.length
    };
  }

  function updateRuntimeConfig(patch = {}) {
    if (patch.AGENTSOUL_ENABLED_AGENTS !== undefined) {
      const next = parseList(patch.AGENTSOUL_ENABLED_AGENTS);
      runtimeConfig.enabledAgents = next;
      if (scheduler?.config) scheduler.config.targetAgents = next;
      if (reflector?.config) reflector.config.targetAgents = next;
      if (leisure) leisure.updateConfig({ targetAgents: next });
    }
    if (patch.AGENTSOUL_CONTEXT_BUDGET !== undefined) {
      runtimeConfig.budget = Math.max(100, Math.min(4096, Math.round(toNum(patch.AGENTSOUL_CONTEXT_BUDGET, runtimeConfig.budget || 1100))));
    }
    if (patch.AGENTSOUL_DRIFT_CHECK_TURNS !== undefined) {
      runtimeConfig.driftInterval = Math.max(0, Math.round(toNum(patch.AGENTSOUL_DRIFT_CHECK_TURNS, 20)));
    }
    if (patch.AGENTSOUL_REFLECT_NUDGE_TURNS !== undefined) {
      runtimeConfig.reflectNudgeTurns = Math.max(0, Math.round(toNum(patch.AGENTSOUL_REFLECT_NUDGE_TURNS, 8)));
    }
    if (patch.AGENTSOUL_MENTION_COOLDOWN_HOURS !== undefined) {
      runtimeConfig.mentionCooldownHours = Math.max(0, toNum(patch.AGENTSOUL_MENTION_COOLDOWN_HOURS, 4));
    }
    if (patch.AGENTSOUL_PROACTIVE_ENABLED !== undefined) {
      runtimeConfig.proactiveEnabled = toBool(patch.AGENTSOUL_PROACTIVE_ENABLED, false);
      if (scheduler?.config) {
        scheduler.config.enabled = runtimeConfig.proactiveEnabled;
        if (runtimeConfig.proactiveEnabled) scheduler.start();
        else scheduler.stop();
      }
    }
    if (patch.AGENTSOUL_QUIET_START !== undefined && scheduler?.config) {
      scheduler.config.quietStart = String(patch.AGENTSOUL_QUIET_START);
    }
    if (patch.AGENTSOUL_QUIET_END !== undefined && scheduler?.config) {
      scheduler.config.quietEnd = String(patch.AGENTSOUL_QUIET_END);
    }
    if (patch.AGENTSOUL_DAILY_GLOBAL_LIMIT !== undefined && scheduler?.config) {
      scheduler.config.maxDailyGlobal = Math.max(0, toNum(patch.AGENTSOUL_DAILY_GLOBAL_LIMIT, 3));
    }
    if (patch.AGENTSOUL_LEISURE_ENABLED !== undefined) {
      runtimeConfig.leisureEnabled = toBool(patch.AGENTSOUL_LEISURE_ENABLED, false);
    }
    if (leisure) {
      const leisurePatch = {};
      if (patch.AGENTSOUL_LEISURE_ENABLED !== undefined) leisurePatch.enabled = runtimeConfig.leisureEnabled;
      if (patch.AGENTSOUL_LEISURE_FLOOR_ENABLED !== undefined) leisurePatch.floorEnabled = toBool(patch.AGENTSOUL_LEISURE_FLOOR_ENABLED, true);
      if (patch.AGENTSOUL_LEISURE_FLOOR_HOURS !== undefined) leisurePatch.floorHours = toNum(patch.AGENTSOUL_LEISURE_FLOOR_HOURS, 48);
      if (patch.AGENTSOUL_LEISURE_COOLDOWN_HOURS !== undefined) leisurePatch.wakeCooldownHours = toNum(patch.AGENTSOUL_LEISURE_COOLDOWN_HOURS, 24);
      if (patch.AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT !== undefined) leisurePatch.maxDailyGlobal = toNum(patch.AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT, 2);
      if (patch.AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES !== undefined) leisurePatch.busyChatMinutes = toNum(patch.AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES, 15);
      if (patch.AGENTSOUL_LEISURE_TICK_MINUTES !== undefined) leisurePatch.tickMinutes = toNum(patch.AGENTSOUL_LEISURE_TICK_MINUTES, 30);
      if (patch.AGENTSOUL_LEISURE_SHARE_ENABLED !== undefined) leisurePatch.shareEnabled = toBool(patch.AGENTSOUL_LEISURE_SHARE_ENABLED, false);
      if (patch.AGENTSOUL_QUIET_START !== undefined) leisurePatch.quietStart = String(patch.AGENTSOUL_QUIET_START);
      if (patch.AGENTSOUL_QUIET_END !== undefined) leisurePatch.quietEnd = String(patch.AGENTSOUL_QUIET_END);
      if (Object.keys(leisurePatch).length > 0) leisure.updateConfig(leisurePatch);
    }
    if (patch.AGENTSOUL_REFLECT_MODEL !== undefined && reflector?.config) {
      reflector.config.model = String(patch.AGENTSOUL_REFLECT_MODEL || '').trim();
    }
    if (patch.AGENTSOUL_REFLECT_ENABLED !== undefined) {
      runtimeConfig.reflectEnabled = toBool(patch.AGENTSOUL_REFLECT_ENABLED, false);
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
      version: '8.0.0',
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
    const names = Array.isArray(runtimeConfig.enabledAgents) && runtimeConfig.enabledAgents.length > 0
      ? runtimeConfig.enabledAgents
      : store.listAgents();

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
      version: '8.0.0',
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
      app.get('/v1/agentsoul/status', (req, res) => {
        if (!verifyBearerApiKey(req, options.apiKey)) {
          return res.status(401).json({ status: 'error', error: 'Unauthorized' });
        }
        if (!initialized || !store) {
          return res.status(503).json({ status: 'error', error: 'AgentSoul not initialized' });
        }
        try {
          const agentParam = typeof req.query?.agent === 'string' ? req.query.agent.trim() : '';
          return res.status(200).json(buildClientStatusPayload(agentParam));
        } catch (err) {
          return res.status(500).json({ status: 'error', error: err.message || 'Status query failed' });
        }
      });
    }
    if (adminApiRouter && typeof adminApiRouter.use === 'function' && !adminApiRouter.__agentSoulV8Mounted) {
      Object.defineProperty(adminApiRouter, '__agentSoulV8Mounted', {
        value: true,
        enumerable: false,
        configurable: true
      });
      const resolvedProjectRoot = projectBasePath || options.projectRoot || path.resolve(__dirname, '..', '..');
      adminApiRouter.use('/', createAgentSoulV8Router({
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

const defaultInstance = createAgentSoulPlugin();

module.exports = {
  ...defaultInstance,
  createAgentSoulPlugin
};
