'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { parseEnabledAgentsSpec, serializeEnabledAgentsSpec } = require('../core/agent-scope');

const AGENTSOUL_SLOT_RE = /(?:\{\{(?:TimeGrain|AgentSoul)(?:::\s*[^\}\r\n]+)?\}\}|\[\[(?:TimeGrain|AgentSoul)::\s*[^\]\r\n]+\]\])/;
const SYSTEM_HELPER_AGENT_RE = /^(?:Dream.+|MemoMaster)$/i;
const OFFICIAL_PRESET_AGENTS = new Set([
  'Aemeath', 'DeepSeekOfficial', 'Hornet', 'Kerr',
  'Metis', 'ThemeMaidCoco', 'Weiming', 'ExampleMaid'
]);

const EDITABLE_CONFIG_KEYS = new Set([
  'TIMEGRAIN_ENABLED_AGENTS',
  'TIMEGRAIN_CONTEXT_BUDGET',
  'TIMEGRAIN_DRIFT_CHECK_TURNS',
  'TIMEGRAIN_MENTION_COOLDOWN_HOURS',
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
    const workDrawerMod = require(path.join(pluginRoot, 'store', 'work-drawer'));
    return { coreAffect, coreContext, dbMod, metabolismMod, reflectorMod, leisureMod, schedulerMod, workDrawerMod };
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

    return res.json({
      status: 'success',
      version: '1.0.0',
      live,
      contextBudget: inspectData?.config?.budget || getConfiguredBudget(),
      globalProactiveToday: store.countGlobalProactiveToday(now),
      maxGlobalDailyProactive: scheduler ? scheduler.config.maxDailyGlobal : proactiveStatus.maxDailyGlobal,
      proactiveEnabled: Boolean(scheduler?.config?.enabled),
      proactiveStatus,
      reflector: reflector ? reflector.getStatus(null) : { enabled: false, model: '未配置', running: false },
      leisure: leisureStatus,
      recentSkips: inspectData?.recentSkips || [],
      familyPulse: store.listFamilyPulse(null, now, 10),
      agents
    });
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
      leisureLogs: store.listLeisureLogs(agentId, 20),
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
      milestones: store.listMilestones(agentId),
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
    const systemText = String(body.systemText || '').replace(/\0/g, '').slice(0, 8000);
    const { store, plugin } = resolveRuntime();

    if (plugin?.diagnoseRecall) {
      const diag = await plugin.diagnoseRecall(agentId, {
        queryText,
        scene,
        systemText,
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
    const ragContext = paused ? null : cogMod.extractRecalledDiaryContext(systemText);
    const bridge = memMod.createMemoryBridge(null);
    const staleConflicts = paused || !systemText ? [] : bridge.detectStaleDiaryConflicts(systemText, inactiveFacts, closedThreads, { activeFacts: facts });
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
        hasExplicitRagBlocks: ragContext?.hasExplicitRagBlocks || false,
        ragBlockCount: ragContext?.ragBlockCount || 0,
        ragTopicGroups: ragContext ? Array.from(ragContext.ragTopicGroups || []) : []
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
      status: req.body?.status === 'active' ? 'active' : 'trial'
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
  return router;
}

createTimeGrainRouter.createTimeGrainRouter = createTimeGrainRouter;
createTimeGrainRouter.createAgentSoulV8Router = createTimeGrainRouter;
module.exports = createTimeGrainRouter;
