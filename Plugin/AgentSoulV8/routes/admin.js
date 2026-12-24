'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const AGENTSOUL_SLOT_RE = /(?:\{\{AgentSoul(?:::\s*[^\}\r\n]+)?\}\}|\[\[AgentSoul::\s*[^\]\r\n]+\]\])/;
const SYSTEM_HELPER_AGENT_RE = /^(?:Dream.+|MemoMaster)$/i;
const OFFICIAL_PRESET_AGENTS = new Set([
  'Aemeath', 'DeepSeekOfficial', 'Hornet', 'Kerr',
  'Metis', 'ThemeMaidCoco', 'Weiming', 'ExampleMaid'
]);

const EDITABLE_CONFIG_KEYS = new Set([
  'AGENTSOUL_ENABLED_AGENTS',
  'AGENTSOUL_CONTEXT_BUDGET',
  'AGENTSOUL_DRIFT_CHECK_TURNS',
  'AGENTSOUL_MENTION_COOLDOWN_HOURS',
  'AGENTSOUL_PROACTIVE_ENABLED',
  'AGENTSOUL_QUIET_START',
  'AGENTSOUL_QUIET_END',
  'AGENTSOUL_DAILY_GLOBAL_LIMIT',
  'AGENTSOUL_REFLECT_ENABLED',
  'AGENTSOUL_REFLECT_MODEL',
  'AGENTSOUL_REFLECT_NUDGE_TURNS',
  'AGENTSOUL_LEISURE_ENABLED',
  'AGENTSOUL_LEISURE_FLOOR_ENABLED',
  'AGENTSOUL_LEISURE_FLOOR_HOURS',
  'AGENTSOUL_LEISURE_COOLDOWN_HOURS',
  'AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT',
  'AGENTSOUL_LEISURE_BUSY_CHAT_MINUTES',
  'AGENTSOUL_LEISURE_TICK_MINUTES',
  'AGENTSOUL_LEISURE_SHARE_ENABLED'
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
    /^[ \t]*(?:\{\{AgentSoul(?:::\s*[^\}\r\n]+)?\}\}|\[\[AgentSoul::\s*[^\]\r\n]+\]\])[ \t]*\r?\n?/gm,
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

function listCandidateAgents(agentDir, enabledList, dbAgentsSet, extraDirs = {}) {
  const enabledSet = new Set(enabledList);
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
        isEnabled: enabledSet.size === 0 ? hasSlot : enabledSet.has(name),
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

function createAgentSoulV8Router(options = {}) {
  const router = express.Router();
  const pluginRoot = options.pluginRoot || path.resolve(__dirname, '..');
  const projectRoot = options.projectRoot || path.resolve(pluginRoot, '..', '..');
  const defaultDbPath = path.join(pluginRoot, 'data', 'agentsoul.sqlite');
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
    const workDrawerMod = require(path.join(pluginRoot, 'store', 'work-drawer'));
    return { coreAffect, coreContext, dbMod, metabolismMod, reflectorMod, leisureMod, workDrawerMod };
  }

  function resolveRuntime() {
    const active = (options.pluginInstance?.getStore?.() ? options.pluginInstance : null)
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
    const n = Number(env.AGENTSOUL_CONTEXT_BUDGET);
    return Number.isFinite(n) && n >= 100 ? Math.min(4096, Math.round(n)) : 1100;
  }

  function decodeAgent(req) {
    return decodeURIComponent(String(req.params.name || '').trim());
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

  router.get('/agent-soul-v8/overview', safeHandler(async (_req, res) => {
    const { store, live, plugin } = resolveRuntime();
    const { coreAffect, leisureMod } = loadDeps();
    const now = Date.now();
    const env = readEnvMap(configEnvPath);
    const enabledList = parseList(env.AGENTSOUL_ENABLED_AGENTS);
    const scannedSlots = scanAgentSlots(agentDir);
    const slottedAgents = scannedSlots
      .filter((e) => e.hasSlot)
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    let names;
    if (enabledList.length > 0) {
      names = enabledList;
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
            enabled: String(env.AGENTSOUL_LEISURE_ENABLED || 'false').toLowerCase() === 'true',
            floorEnabled: String(env.AGENTSOUL_LEISURE_FLOOR_ENABLED || 'true').toLowerCase() !== 'false',
            floorHours: Number(env.AGENTSOUL_LEISURE_FLOOR_HOURS) || 48,
            maxDailyGlobal: Number(env.AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT) || 2,
            targetAgents: parseList(env.AGENTSOUL_ENABLED_AGENTS)
          }
        }).getStatus(null, now);

    return res.json({
      status: 'success',
      version: '8.0.0',
      live,
      contextBudget: inspectData?.config?.budget || getConfiguredBudget(),
      globalProactiveToday: store.countGlobalProactiveToday(now),
      maxGlobalDailyProactive: scheduler ? scheduler.config.maxDailyGlobal : 3,
      proactiveEnabled: Boolean(scheduler?.config?.enabled),
      reflector: reflector ? reflector.getStatus(null) : { enabled: false, model: '未配置', running: false },
      leisure: leisureStatus,
      recentSkips: inspectData?.recentSkips || [],
      familyPulse: store.listFamilyPulse(null, now, 10),
      agents
    });
  }));

  router.get('/agent-soul-v8/agent/:name', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, live, plugin } = resolveRuntime();
    const { coreAffect, reflectorMod, leisureMod } = loadDeps();
    const now = Date.now();
    const meta = store.getMeta(agentId) || defaultReadOnlyMeta(agentId);
    const allAffects = store.listAffects(agentId, { includeResolved: true });
    const affectProj = coreAffect.projectAffects(allAffects, now);
    const liveReflector = plugin?.getReflector?.();
    const reflectorStatus = liveReflector
      ? liveReflector.getStatus(agentId)
      : reflectorMod.createReflector({ store, config: { enabled: false } }).getStatus(agentId);
    const liveLeisure = plugin?.getLeisure?.();
    const env = readEnvMap(configEnvPath);
    const leisureStatus = liveLeisure
      ? liveLeisure.getStatus(agentId, now)
      : leisureMod.createLeisureEngine({
          store,
          pluginManager: options.pluginManager || null,
          config: {
            enabled: String(env.AGENTSOUL_LEISURE_ENABLED || 'false').toLowerCase() === 'true',
            floorEnabled: String(env.AGENTSOUL_LEISURE_FLOOR_ENABLED || 'true').toLowerCase() !== 'false',
            floorHours: Number(env.AGENTSOUL_LEISURE_FLOOR_HOURS) || 48,
            wakeCooldownHours: Number(env.AGENTSOUL_LEISURE_COOLDOWN_HOURS) || 24,
            maxDailyGlobal: Number(env.AGENTSOUL_LEISURE_DAILY_GLOBAL_LIMIT) || 2,
            shareEnabled: String(env.AGENTSOUL_LEISURE_SHARE_ENABLED || 'false').toLowerCase() === 'true'
          }
        }).getStatus(agentId, now);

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
      facts: store.listFacts(agentId, { includeInactive: true, now }),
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

  router.get('/agent-soul-v8/context/:name', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const scene = req.query.scene === 'technical' ? 'technical' : 'casual';
    const { store, plugin } = resolveRuntime();
    if (plugin?.renderPreview) {
      const budget = plugin.inspect?.()?.config?.budget || getConfiguredBudget();
      return res.json({ status: 'success', budget, ...plugin.renderPreview(agentId, scene) });
    }
    const { coreContext } = loadDeps();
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
      budget
    });
    return res.json({
      status: 'success',
      text: rendered.text,
      scene: rendered.scene,
      charCount: Array.from(rendered.text).length,
      budget
    });
  }));

  // Candidates & Onboarding
  router.get('/agent-soul-v8/candidates', safeHandler(async (_req, res) => {
    const { store } = resolveRuntime();
    const env = readEnvMap(configEnvPath);
    const enabledList = parseList(env.AGENTSOUL_ENABLED_AGENTS);
    const dbAgentsSet = new Set(store.listAgents().map((a) => a.agent_id));
    const candidates = listCandidateAgents(agentDir, enabledList, dbAgentsSet, { dailyNoteRoot, oneRingDataDir });
    return res.json({ status: 'success', enabledAgents: enabledList, candidates });
  }));

  router.post('/agent-soul-v8/onboard', safeHandler(async (req, res) => {
    const rawName = String(req.body?.agentName || '').trim();
    if (!rawName || /[\\/\r\n\0]/.test(rawName)) {
      return res.status(400).json({ status: 'error', error: '成员名不合法' });
    }
    const insertSlot = req.body?.insertSlot !== false;
    const { store, plugin } = resolveRuntime();
    const agentFile = path.join(agentDir, `${rawName}.txt`);
    if (!fs.existsSync(agentFile)) {
      return res.status(404).json({ status: 'error', error: `未找到成员人设文件：${rawName}.txt` });
    }

    let slotInserted = false;
    if (insertSlot) {
      const content = fs.readFileSync(agentFile, 'utf8');
      if (!AGENTSOUL_SLOT_RE.test(content)) {
        const suffix = content.endsWith('\n') ? '' : '\n';
        fs.writeFileSync(agentFile, `${content}${suffix}\n{{AgentSoul::${rawName}}}\n`, 'utf8');
        slotInserted = true;
        invalidateAgentSlotCache(agentDir);
      }
    }

    const env = readEnvMap(configEnvPath);
    const enabledList = parseList(env.AGENTSOUL_ENABLED_AGENTS);
    let enabledUpdated = false;
    if (enabledList.length > 0 && !enabledList.includes(rawName)) {
      enabledList.push(rawName);
      updateEnvFile(configEnvPath, { AGENTSOUL_ENABLED_AGENTS: enabledList.join(',') });
      enabledUpdated = true;
      plugin?.updateRuntimeConfig?.({ AGENTSOUL_ENABLED_AGENTS: enabledList.join(',') });
    } else if (enabledList.length === 0) {
      enabledUpdated = false;
    }

    store.ensureMeta(rawName);
    return res.json({
      status: 'success',
      agentName: rawName,
      slotInserted,
      enabledUpdated,
      enabledAgents: enabledList
    });
  }));

  router.post('/agent-soul-v8/offboard', safeHandler(async (req, res) => {
    const rawName = String(req.body?.agentName || '').trim();
    if (!rawName || /[\\/\r\n\0]/.test(rawName)) {
      return res.status(400).json({ status: 'error', error: '成员名不合法' });
    }
    const removeSlot = req.body?.removeSlot !== false;
    const { plugin } = resolveRuntime();
    const agentFile = path.join(agentDir, `${rawName}.txt`);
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
    const enabledList = parseList(env.AGENTSOUL_ENABLED_AGENTS);
    let enabledUpdated = false;
    let nextList = enabledList;
    if (enabledList.includes(rawName)) {
      nextList = enabledList.filter((x) => x !== rawName);
      updateEnvFile(configEnvPath, { AGENTSOUL_ENABLED_AGENTS: nextList.join(',') });
      enabledUpdated = true;
      plugin?.updateRuntimeConfig?.({ AGENTSOUL_ENABLED_AGENTS: nextList.join(',') });
    }

    return res.json({
      status: 'success',
      agentName: rawName,
      slotRemoved,
      enabledUpdated,
      enabledAgents: nextList
    });
  }));

  // Global Config (safe config.env read/write + live reload)
  router.get('/agent-soul-v8/config', safeHandler(async (_req, res) => {
    const env = readEnvMap(configEnvPath);
    const filtered = {};
    for (const key of EDITABLE_CONFIG_KEYS) {
      filtered[key] = env[key] !== undefined ? env[key] : '';
    }
    return res.json({ status: 'success', config: filtered });
  }));

  router.post('/agent-soul-v8/config', safeHandler(async (req, res) => {
    const incoming = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body || {};
    const sanitized = {};
    for (const [k, v] of Object.entries(incoming)) {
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
      filtered[key] = updatedEnv[key] !== undefined ? updatedEnv[key] : '';
    }
    return res.json({ status: 'success', config: filtered, liveApplied: Boolean(liveConfig) });
  }));

  // Leisure endpoints
  router.post('/agent-soul-v8/agent/:name/leisure/run', safeHandler(async (req, res) => {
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

  router.delete('/agent-soul-v8/agent/:name/leisure/continuation/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const id = req.params.id === 'all' ? null : req.params.id;
    const cancelled = store.cancelLeisureContinuation(agentId, id);
    return res.json({ status: 'success', cancelled });
  }));

  // Affects
  router.post('/agent-soul-v8/agent/:name/affect', safeHandler(async (req, res) => {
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

  router.patch('/agent-soul-v8/agent/:name/affect/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const mode = req.body?.action === 'reappraise' ? 'reappraised' : 'resolved';
    const row = store.resolveAffect(agentId, req.params.id, { mode });
    if (!row) return res.status(404).json({ status: 'error', error: '情绪记录不存在' });
    return res.json({ status: 'success', affect: row });
  }));

  // Facts (owner UI defaults to userConfirmed = true)
  router.post('/agent-soul-v8/agent/:name/fact', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const result = store.setFact({
      agentId,
      category: req.body?.category || 'fact',
      key: req.body?.key,
      value: req.body?.value,
      scope: req.body?.scope || 'global',
      source: 'admin_panel',
      isProtected: Boolean(req.body?.protected),
      userConfirmed: true
    });
    return res.json({ status: 'success', ...result });
  }));

  router.delete('/agent-soul-v8/agent/:name/fact/:id', safeHandler(async (req, res) => {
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
  router.post('/agent-soul-v8/agent/:name/thread', safeHandler(async (req, res) => {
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

  router.patch('/agent-soul-v8/agent/:name/thread/:id', safeHandler(async (req, res) => {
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

  router.delete('/agent-soul-v8/agent/:name/thread/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteRecord(agentId, 'threads', req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Pills
  router.post('/agent-soul-v8/agent/:name/pill', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.addPill(agentId, req.body?.text, 'user');
    return res.json({ status: 'success', pill: row });
  }));

  router.delete('/agent-soul-v8/agent/:name/pill/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteRecord(agentId, 'pills', req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Experiences
  router.post('/agent-soul-v8/agent/:name/experience', safeHandler(async (req, res) => {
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

  router.patch('/agent-soul-v8/agent/:name/experience/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const action = req.body?.action;
    const row = action === 'retire'
      ? store.retireExperience(agentId, req.params.id, req.body?.note || '管理端撤回')
      : store.promoteExperience(agentId, req.params.id, req.body?.note || '管理端升格');
    if (!row) return res.status(404).json({ status: 'error', error: '经验不存在' });
    return res.json({ status: 'success', experience: row });
  }));

  router.delete('/agent-soul-v8/agent/:name/experience/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteRecord(agentId, 'experiences', req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Interests & Works
  router.post('/agent-soul-v8/agent/:name/interest', safeHandler(async (req, res) => {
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

  router.patch('/agent-soul-v8/agent/:name/interest/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const result = store.updateInterest(agentId, req.params.id, req.body || {});
    if (!result) return res.status(404).json({ status: 'error', error: '兴趣不存在' });
    return res.json({ status: 'success', ...result });
  }));

  router.post('/agent-soul-v8/agent/:name/work', safeHandler(async (req, res) => {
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
      verified = true;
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

  router.patch('/agent-soul-v8/agent/:name/work/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store, plugin } = resolveRuntime();
    const { workDrawerMod } = loadDeps();
    const worksRoot = plugin?.getWorksRoot?.() || options.worksDir || path.join(pluginRoot, 'data', 'works');
    const updates = { ...(req.body || {}) };
    if (updates.fileName) {
      const saved = workDrawerMod.writeWorkDrawerFile({
        worksRoot,
        agentId,
        fileName: updates.fileName,
        content: updates.contentText || ''
      });
      updates.artifactPath = saved.fullPath;
      updates.verified = true;
    }
    const row = store.updateWork(agentId, req.params.id, updates);
    if (!row) return res.status(404).json({ status: 'error', error: '作品不存在' });
    return res.json({ status: 'success', work: row });
  }));

  router.get('/agent-soul-v8/agent/:name/work/:id/content', safeHandler(async (req, res) => {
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

  router.delete('/agent-soul-v8/agent/:name/work/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const row = store.withdrawWork(agentId, req.params.id);
    if (!row) return res.status(404).json({ status: 'error', error: '作品不存在' });
    return res.json({ status: 'success', work: row });
  }));

  // Milestones
  router.post('/agent-soul-v8/agent/:name/milestone', safeHandler(async (req, res) => {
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

  router.delete('/agent-soul-v8/agent/:name/milestone/:id', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const ok = store.deleteMilestone(agentId, req.params.id);
    return res.json({ status: ok ? 'success' : 'error', deleted: ok });
  }));

  // Metabolism
  router.post('/agent-soul-v8/agent/:name/metabolism/run', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const { metabolismMod } = loadDeps();
    const report = metabolismMod.runMetabolism(store, agentId, {
      autoApplyLowRisk: req.body?.autoApply !== false
    });
    return res.json({ status: 'success', ...report });
  }));

  router.post('/agent-soul-v8/agent/:name/metabolism/:id/:decision', safeHandler(async (req, res) => {
    const agentId = decodeAgent(req);
    const { store } = resolveRuntime();
    const { metabolismMod } = loadDeps();
    const result = metabolismMod.applyMetabolismProposal(store, agentId, req.params.id, req.params.decision);
    return res.json({ status: result.status === 'not_found' ? 'error' : 'success', ...result });
  }));

  // Reflector (idle & diary memory consolidation)
  router.post('/agent-soul-v8/agent/:name/reflect', safeHandler(async (req, res) => {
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
  router.patch('/agent-soul-v8/agent/:name/settings', safeHandler(async (req, res) => {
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

  return router;
}

module.exports = createAgentSoulV8Router;
