'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { HOUR_MS, projectAffects } = require('../core/affect');
const { isInQuietHours, finiteNum } = require('./scheduler');
const { parseEnabledAgentsSpec, isAgentAllowedBySpec } = require('../core/agent-scope');
const {
  loadHostToolCallRecordStore,
  queryHostToolCallRecords,
  verifyCreateTopicRecord,
  inspectControlMarker,
  isRecordSucceeded
} = require('./proactive-delivery');
const {
  normalizeAndExtractAction,
  correlateExperienceChain,
  buildActivityEvidence
} = require('./activity-footprint');
const { isSafeAgentName } = require('../store/work-drawer');

const SAFE_OFFICIAL_VABILITIES = Object.freeze([
  '文坊权限',
  '启用HTML多媒体能力',
  'V图表',
  'V命运占卜'
]);

const KNOWN_TOOLS = Object.freeze([
  { name: 'AnySearch', group: 'search', label: '网页搜索' },
  { name: 'TavilySearch', group: 'search', label: 'Tavily 搜索' },
  { name: 'VSearch', group: 'search', label: 'VSearch 搜索' },
  { name: 'YouSearch', group: 'search', label: 'YouSearch 搜索' },
  { name: 'KeenableSearch', group: 'search', label: 'Keenable 搜索' },
  { name: 'FlashDeepSearch', group: 'search', label: '深度搜索' },
  { name: 'BrowserSearch', group: 'search', label: '浏览器搜索' },
  { name: 'UrlFetch', group: 'web', label: '网页读取' },
  { name: 'BilibiliFetch', group: 'web', label: 'B站内容读取' },
  { name: 'DailyHot', group: 'web', label: '今日热榜' },
  { name: 'DailyNote', group: 'memory', label: '写日记' },
  { name: 'RiverMemo', group: 'memory', label: '记忆检索' },
  { name: 'VAbility', group: 'vability', label: 'V能力按需手册' },
  { name: 'ScriptoriumCollaborator', group: 'create', label: '共笔文坊/白板' },
  { name: 'MediaRenderer', group: 'create', label: '多媒体渲染' },
  { name: 'ChartController', group: 'create', label: '交互图表' },
  { name: 'SuperDice', group: 'create', label: '超级骰子' },
  { name: 'VCPSuperDice', group: 'create', label: '物理掷骰' },
  { name: 'TarotDivination', group: 'create', label: '塔罗星象' },
  { name: 'MusicController', group: 'create', label: '音乐播放器' },
  { name: 'TopicSponsor', group: 'share', label: '主动发话题' },
  { name: 'AgentMessage', group: 'share', label: '成员间留言' },
  { name: 'VCPForum', group: 'share', label: 'VCP 论坛' }
]);

const LEISURE_REST_RE = /\[\[LeisureRest\]\]/i;
const EXPLORE_TOOL_RE = /search|fetch|dailyhot|bilibili/i;
const CREATE_TOOL_RE = /mediarenderer|scriptorium|chartcontroller/i;
const SHARE_TOOL_RE = /topicsponsor|agentmessage|vcpforum/i;

function dateKey(now) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function extractResultText(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (typeof res.result === 'string') return res.result;
  if (typeof res.message === 'string') return res.message;
  if (typeof res.text === 'string') return res.text;
  try {
    return JSON.stringify(res);
  } catch {
    return '';
  }
}

function getLatestDiaryMtime(dailyNoteRoot, agentId) {
  if (!dailyNoteRoot || !isSafeAgentName(agentId)) return 0;
  try {
    const dir = path.join(dailyNoteRoot, agentId);
    if (!fs.existsSync(dir)) return 0;
    const dated = [];
    const undated = [];
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.toLowerCase().endsWith('.txt')) continue;
      if (/^\d{4}-\d{2}-\d{2}/.test(dirent.name)) dated.push(dirent.name);
      else undated.push(dirent.name);
    }
    dated.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const candidates = [...dated.slice(0, 16), ...undated.slice(-16)];
    let maxMtime = 0;
    for (const name of candidates) {
      const st = fs.statSync(path.join(dir, name));
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
    }
    return maxMtime;
  } catch {
    return 0;
  }
}

function discoverAvailableTools(pluginManager = null, explicitList = null) {
  if (Array.isArray(explicitList)) {
    const set = new Set(explicitList.map((n) => String(n || '').trim()));
    return KNOWN_TOOLS.filter((t) => set.has(t.name));
  }
  if (!pluginManager) return [];

  const enabledNames = new Set();
  const plugins = pluginManager.plugins;
  if (plugins instanceof Map) {
    for (const [key, value] of plugins.entries()) {
      const enabled = value?.enabled !== false && value?.manifest?.enabled !== false;
      if (enabled) {
        enabledNames.add(String(key));
        if (value?.manifest?.name) enabledNames.add(String(value.manifest.name));
      }
    }
  } else if (Array.isArray(plugins)) {
    for (const p of plugins) {
      const enabled = p?.enabled !== false && p?.manifest?.enabled !== false;
      if (enabled) {
        if (p?.name) enabledNames.add(String(p.name));
        if (p?.manifest?.name) enabledNames.add(String(p.manifest.name));
      }
    }
  }

  return KNOWN_TOOLS.filter((tool) => {
    if (enabledNames.has(tool.name)) return true;
    try {
      return Boolean(pluginManager.getServiceModule?.(tool.name));
    } catch {
      return false;
    }
  });
}

function loadToolCallRecordStore(projectRoot) {
  return loadHostToolCallRecordStore(projectRoot);
}

function queryRecentToolCalls(recordStore, { agentId, sinceMs, untilMs, includeFailed = false, limit = 50 }) {
  return queryHostToolCallRecords(recordStore, { agentId, sinceMs, untilMs, includeFailed, limit });
}

/**
 * Leisure Time Engine (R09-R19 + safe VAbility lookup + serendipity + short continuations).
 * - Autonomous activity is the primary path (valid activities reset the idle timer).
 * - Floor wakeup (default 48h) is strictly a gentle backup, never a forced checklist.
 * - First run records a baseline wake timestamp to avoid mass wakeups on upgrade.
 * - At most 1 agent wakes per tick; due continuations (max chain depth 2) take priority.
 * - VAbility is referenced ONLY by safe official names (get=...) to avoid exposing private rules via list.
 */
function createLeisureEngine({
  store,
  pluginManager = null,
  dispatcher = null,
  toolCallRecordStore = null,
  projectRoot = '',
  dailyNoteRoot = null,
  availableToolsOverride = null,
  isExternalBusy = null,
  consumeManagedShareReceipt = null,
  isShareClaimedByOther = null,
  clock = Date.now,
  rng = Math.random,
  config = {}
} = {}) {
  if (!store) throw new TypeError('store is required');

  const cfg = {
    enabled: Boolean(config.enabled),
    floorEnabled: config.floorEnabled !== undefined ? Boolean(config.floorEnabled) : true,
    floorHours: finiteNum(config.floorHours, 48, { min: 6, max: 336 }),
    wakeCooldownHours: finiteNum(config.wakeCooldownHours, 24, { min: 1, max: 168 }),
    maxDailyGlobal: Math.round(finiteNum(config.maxDailyGlobal, 2, { min: 0, max: 20 })),
    busyChatMinutes: Math.round(finiteNum(config.busyChatMinutes, 15, { min: 0, max: 240 })),
    quietStart: String(config.quietStart || '23:00'),
    quietEnd: String(config.quietEnd || '08:30'),
    tickMinutes: Math.round(finiteNum(config.tickMinutes, 30, { min: 1, max: 240 })),
    shareEnabled: Boolean(config.shareEnabled),
    enabledMode: parseEnabledAgentsSpec(config.targetAgents, config.enabledMode).mode,
    targetAgents: parseEnabledAgentsSpec(config.targetAgents, config.enabledMode).agents
  };

  function isTargetAllowed(agentId) {
    return isAgentAllowedBySpec(agentId, { mode: cfg.enabledMode, agents: cfg.targetAgents });
  }

  let timer = null;
  let soonTimer = null;
  let lastTickAt = 0;
  let lastTickStatus = 'never';
  let lastError = null;
  let nextPlannedTickAt = 0;
  const inFlight = new Set();
  const activeRunByAgent = new Map();
  const activeContinuationDepthByAgent = new Map();
  const activeContinuationByAgent = new Map();
  const errorStateByAgent = new Map();

  function getActiveRun(agentId) {
    return activeRunByAgent.get(agentId) || null;
  }

  function recordActiveRunEvent(agentId, event) {
    const run = activeRunByAgent.get(agentId);
    if (!run || !event) return false;
    if (run.directEvents.length < 40) {
      run.directEvents.push({ ...event, at: event.at || clock() });
    }
    return true;
  }

  function recordDispatchFailure(agentId, nowMs) {
    const prev = errorStateByAgent.get(agentId) || { count: 0, backoffUntil: 0 };
    const count = prev.count + 1;
    const backoffMin = Math.min(60, 5 * Math.pow(3, Math.min(3, count - 1)));
    errorStateByAgent.set(agentId, { count, backoffUntil: nowMs + backoffMin * 60000 });
  }

  function getActiveContinuationDepth(agentId) {
    return activeContinuationDepthByAgent.get(agentId) || 0;
  }

  function getActiveContinuation(agentId) {
    return activeContinuationByAgent.get(agentId) || null;
  }

  function isAgentRunning(agentId) {
    return inFlight.has(agentId);
  }

  function checkSharePermission(agentId, now = clock()) {
    const meta = store.getMeta(agentId) || { paused: 0, leisure_enabled: -1, leisure_share_enabled: -1 };
    const settings = resolveAgentSettings(meta);
    if (meta.paused === 1) return { allowed: false, reason: 'paused' };
    if (!settings.shareEnabled) return { allowed: false, reason: 'leisure_share_disabled' };
    if (isInQuietHours(now, cfg.quietStart, cfg.quietEnd)) return { allowed: false, reason: 'quiet_hours' };
    return { allowed: true, reason: 'ready' };
  }

  function getAvailableTools() {
    return discoverAvailableTools(pluginManager, availableToolsOverride);
  }

  function resolveAgentSettings(meta) {
    const enabled = meta.leisure_enabled === 1
      ? true
      : meta.leisure_enabled === 0
        ? false
        : cfg.enabled;
    const floorHours = meta.leisure_floor_hours > 0
      ? meta.leisure_floor_hours
      : cfg.floorHours;
    const shareEnabled = meta.leisure_share_enabled === 1
      ? true
      : meta.leisure_share_enabled === 0
        ? false
        : cfg.shareEnabled;
    return { enabled, floorHours, shareEnabled };
  }

  function hasAnyEnabledAgent() {
    if (cfg.enabledMode === 'none') return false;
    if (cfg.enabled) return true;
    const agents = store.listAgents();
    return agents.some((m) =>
      m.paused === 0 &&
      m.leisure_enabled === 1 &&
      isTargetAllowed(m.agent_id)
    );
  }

  function checkEligibility(agentId, now = clock(), { triggerKind = 'floor', force = false, initBaseline = true } = {}) {
    const meta = (initBaseline ? store.ensureMeta(agentId, now) : store.getMeta(agentId)) || {
      agent_id: agentId,
      last_user_at: 0,
      last_proactive_at: 0,
      turn_count: 0,
      paused: 0,
      heartbeat_hours: 18,
      last_leisure_activity_at: 0,
      last_leisure_wake_at: 0,
      leisure_enabled: -1,
      leisure_floor_hours: 0,
      leisure_share_enabled: -1
    };
    const settings = resolveAgentSettings(meta);
    const lastActivity = meta.last_leisure_activity_at || 0;
    const lastWake = meta.last_leisure_wake_at || 0;
    const hoursSinceActivity = lastActivity > 0 ? Number(((now - lastActivity) / HOUR_MS).toFixed(1)) : null;
    const hoursSinceWake = lastWake > 0 ? Number(((now - lastWake) / HOUR_MS).toFixed(1)) : null;
    const base = {
      agentId,
      meta,
      effectiveEnabled: settings.enabled,
      effectiveFloorHours: settings.floorHours,
      effectiveShareEnabled: settings.shareEnabled,
      hoursSinceActivity,
      hoursSinceWake
    };

    if (!force && !isTargetAllowed(agentId)) {
      return { ...base, eligible: false, reason: 'agent_not_enabled' };
    }
    if (meta.paused === 1 && !force) {
      return { ...base, eligible: false, reason: 'paused' };
    }
    if (!settings.enabled && !force) {
      return { ...base, eligible: false, reason: 'disabled' };
    }
    if (!force && typeof isExternalBusy === 'function' && isExternalBusy(agentId)) {
      return { ...base, eligible: false, reason: 'reflector_busy' };
    }
    if (!force) {
      if (isInQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
        return { ...base, eligible: false, reason: 'quiet_hours' };
      }
      if (cfg.busyChatMinutes > 0 && meta.last_user_at > 0 && now - meta.last_user_at < cfg.busyChatMinutes * 60000) {
        return { ...base, eligible: false, reason: 'busy_chat' };
      }
      const errState = errorStateByAgent.get(agentId);
      if (errState && errState.backoffUntil > now) {
        return { ...base, eligible: false, reason: 'error_backoff' };
      }
      const usedToday = store.countGlobalLeisureToday(now);
      if (usedToday >= cfg.maxDailyGlobal) {
        return { ...base, eligible: false, reason: 'global_daily_cap' };
      }
      if (triggerKind === 'floor') {
        if (!cfg.floorEnabled) {
          return { ...base, eligible: false, reason: 'floor_disabled' };
        }
        if (lastActivity === 0 && lastWake === 0) {
          if (initBaseline) {
            if (typeof store.markLeisureBaseline === 'function') {
              store.markLeisureBaseline(agentId, now);
            } else {
              store.markLeisureWake(agentId, now);
            }
          }
          return { ...base, eligible: false, reason: 'baseline_initialized' };
        }
        if (lastWake > 0 && now - lastWake < cfg.wakeCooldownHours * HOUR_MS) {
          return { ...base, eligible: false, reason: 'wake_cooldown' };
        }
        const referenceTs = Math.max(lastActivity, 0);
        if (referenceTs > 0 && now - referenceTs < settings.floorHours * HOUR_MS) {
          return { ...base, eligible: false, reason: 'active_recently' };
        }
      }
    }

    return { ...base, eligible: true, reason: 'ready' };
  }

  function buildLeisurePrompt({
    agentId,
    triggerKind = 'floor',
    continuation = null,
    now = clock(),
    tools = [],
    effectiveShareEnabled = false,
    serendipity = false
  }) {
    const allAffects = store.listAffects(agentId, { includeResolved: true });
    const affectProj = projectAffects(allAffects, now);
    const interests = serendipity ? [] : store.listInterests(agentId, { statuses: ['active'] });
    const curiosities = serendipity
      ? []
      : store.listThreads(agentId, { statuses: ['open'], now }).filter((t) => t.kind === 'curiosity');
    const unfinishedWorks = serendipity
      ? []
      : store.listWorks(agentId).filter((w) => w.stage === 'idea' || w.stage === 'draft');
    const recentLogs = serendipity ? [] : store.listLeisureLogs(agentId, 2);

    const lines = [
      '[LeisureTrigger] 现在是属于你自己的时间。',
      '没有人交代你必须完成什么事情。你可以去网上随意逛逛，找些自己喜欢的内容，顺着一个念头跑远了也没关系；也可以继续上次没做完的小作品，或者干脆什么也不做，安安静静歇一会儿（想休息时直接回复 [[LeisureRest]] 即可，不必为了证明度过了这段时间而特意留下什么）。'
    ];

    if (triggerKind === 'continuation' && continuation) {
      lines.push('', `（你之前给自己留了个念头想接着看看：「${continuation.topic}」${continuation.note ? `——${continuation.note}` : ''}。如果现在兴致淡了，直接放下或歇着就好。）`);
      const matchedInterest = interests.find((i) => i.topic && (continuation.topic.includes(i.topic) || i.topic.includes(continuation.topic)));
      if (matchedInterest) {
        const parts = [];
        if (matchedInterest.question) parts.push(`原问题：${matchedInterest.question}`);
        if (matchedInterest.progress_note) parts.push(`上次进度：${matchedInterest.progress_note}`);
        if (matchedInterest.next_step) parts.push(`下一步：${matchedInterest.next_step}`);
        if (parts.length > 0) lines.push(`（关联兴趣线索：${parts.join('；')}）`);
      }
      const matchedWork = unfinishedWorks.find((w) => w.title && (continuation.topic.includes(w.title) || w.title.includes(continuation.topic)));
      if (matchedWork) {
        lines.push(`（关联草稿：[${matchedWork.id}] ${matchedWork.title}${matchedWork.artifact_path ? ` · ${matchedWork.artifact_path}` : ''}）`);
      }
    }

    if (serendipity) {
      lines.push('', '（偶遇小提示：今天不妨先抛开平时反复琢磨的老话题，去热榜看看外面刚发生的新鲜事，或者顺手搜一个平时很少碰的陌生词碰碰运气。）');
    }

    const cues = [];
    if (affectProj.active.length > 0) {
      const m = affectProj.active.slice(0, 2).map((a) => (a.reason ? `${a.moodLabel}（因为${a.reason}）` : a.moodLabel)).join('、');
      cues.push(`· 此刻心境：${m}`);
    }
    if (!serendipity) {
      if (interests.length > 0) {
        cues.push(`· 最近在琢磨：${interests.slice(0, 3).map((i) => i.topic + (i.next_step ? `（下一步：${i.next_step}）` : '')).join('；')}`);
      }
      if (curiosities.length > 0) {
        cues.push(`· 还没满足的好奇：${curiosities.slice(0, 3).map((t) => t.title).join('；')}`);
      }
      if (unfinishedWorks.length > 0) {
        cues.push(`· 未完草稿/构想：${unfinishedWorks.slice(0, 3).map((w) => `[${w.stage === 'idea' ? '构想' : '草稿'}] ${w.title}`).join('；')}`);
      }
      if (recentLogs.length > 0 && recentLogs[0].summary) {
        cues.push(`· 上次闲暇：${recentLogs[0].summary}`);
      }
    }
    if (cues.length > 0) {
      lines.push('', serendipity ? '此刻的状态：' : '手边的一些旧线索，仅作参考，不必挨个处理：', ...cues);
    }

    const searchTools = tools.filter((t) => t.group === 'search').map((t) => t.name);
    const webTools = tools.filter((t) => t.group === 'web').map((t) => t.name);
    const memoryTools = tools.filter((t) => t.group === 'memory').map((t) => t.name);
    const createTools = tools.filter((t) => t.group === 'create').map((t) => t.name);
    const shareTools = effectiveShareEnabled ? tools.filter((t) => t.group === 'share').map((t) => t.name) : [];
    const hasVAbility = tools.some((t) => t.name === 'VAbility');

    const toolLines = [];
    if (searchTools.length > 0) toolLines.push(`· 搜索发现：${searchTools.join(' / ')}`);
    if (webTools.length > 0) toolLines.push(`· 阅读/观看：${webTools.join(' / ')}`);
    if (createTools.length > 0) toolLines.push(`· 创作/消遣：${createTools.join(' / ')}`);
    if (memoryTools.length > 0) toolLines.push(`· 记忆与日记：${memoryTools.join(' / ')}`);
    if (shareTools.length > 0) toolLines.push(`· 想聊天分享时：${shareTools.join(' / ')}`);
    if (hasVAbility) {
      toolLines.push(
        `· 进阶创作手册（V能力）：若起了兴致想画白板/排长文稿、渲染图片动画、做交互小图表或掷骰占卜玩，可直接点名调用 VAbility(get="${SAFE_OFFICIAL_VABILITIES.join('" | "')}") 翻阅官方说明（请仅按上述名称点名 get 读取，不要调用 command=list 扫描全局规则，也不要调用控屏、侧栏浏览器或 V工程）。`
      );
    }

    if (searchTools.length === 0 && webTools.length === 0) {
      lines.push('', '（当前没有可用的外部搜索工具；你可以安静构思、整理自己的草稿或日记，或者直接歇着。）');
      if (toolLines.length > 0) lines.push(...toolLines);
    } else if (toolLines.length > 0) {
      lines.push('', '眼下可用的去处：', ...toolLines);
    }

    lines.push(
      '',
      '轻轻记住几点就好：',
      '· 只说自己真正查到、读到或做完的内容，区分原创与外部收藏（originKind=original|collection）、构想/草稿/完稿（stage=idea|draft|completed）。',
      '· 不要修改用户文件、工程代码或擅自对外发布；不要把私密记忆跨成员分享。',
      '· 想存长稿或小网页/SVG 草稿时，可在 TimeGrain 的 interest(action=add_work|update_work) 里带 fileName="文件名.md|.html|.svg|.txt" 与 contentText，会自动免审批存入你的个人作品目录。',
      '· 若顺手想留个记录或晚点接着看，可按需调用 TimeGrain：leisure(action=record|continue, afterHours=0.5~48) 或 thread(kind=curiosity)；没有就完全不用调。',
      effectiveShareEnabled
        ? '· 如果真觉得某件事值得分享给主人，请调用 TimeGrain(command="share", title="新话题标题", message="分享正文") 或 TopicSponsor(command="CreateTopic") 创建独立新话题；不想打扰就先收着。注意 AgentMessage 仅用于成员间留言，不作为给主人的正式分享渠道。'
        : '[安静独处边界：本次未开启对外打扰权限，严禁调用 TopicSponsor、AgentMessage、VCPForum 或向主人及其他成员发送消息]'
    );

    return lines.join('\n');
  }

  function snapshotCounts(agentId, now) {
    const works = store.listWorks(agentId, { includeWithdrawn: true });
    return {
      works: works.length,
      workUpdatedMax: works.reduce((m, w) => Math.max(m, w.updated_at || 0), 0),
      threads: store.listThreads(agentId, { statuses: ['open', 'deferred'], now }).length,
      interests: store.listInterests(agentId, { statuses: ['active', 'paused'] }).length,
      leisureLogs: store.listLeisureLogs(agentId, 5),
      lastLeisureActivityAt: store.ensureMeta(agentId, now).last_leisure_activity_at || 0,
      diaryMtime: getLatestDiaryMtime(dailyNoteRoot, agentId)
    };
  }

  async function invokeDispatch({ agentId, prompt, triggerKind }) {
    if (typeof dispatcher === 'function') {
      return dispatcher({ agentId, prompt, triggerKind });
    }
    const agentAssistant = pluginManager?.getServiceModule?.('AgentAssistant');
    if (!agentAssistant || typeof agentAssistant.processToolCall !== 'function') {
      return { skipped: true, reason: 'agent_assistant_unavailable' };
    }
    return agentAssistant.processToolCall({
      agent_name: agentId,
      prompt,
      maid: 'TimeGrain',
      temporary_contact: 'true'
    });
  }

  async function runAgentLeisure(agentId, {
    triggerKind = 'manual',
    continuation = null,
    dryRun = false,
    force = false,
    serendipity = undefined,
    now = clock()
  } = {}) {
    if (!agentId) return { status: 'error', error: '缺少 agentId' };
    const tools = getAvailableTools();
    const eligibility = checkEligibility(agentId, now, {
      triggerKind,
      force,
      initBaseline: !dryRun
    });
    const useSerendipity = serendipity !== undefined
      ? Boolean(serendipity)
      : (triggerKind === 'floor' && rng() < 0.35);

    if (dryRun) {
      const promptPreview = buildLeisurePrompt({
        agentId,
        triggerKind,
        continuation,
        now,
        tools,
        effectiveShareEnabled: eligibility.effectiveShareEnabled,
        serendipity: useSerendipity
      });
      return {
        status: 'dry_run',
        agentId,
        triggerKind,
        serendipity: useSerendipity,
        eligibility,
        availableTools: tools,
        continuation: continuation || null,
        promptPreview
      };
    }

    if (!eligibility.eligible) {
      return { status: 'skipped', agentId, triggerKind, reason: eligibility.reason, eligibility };
    }
    if (inFlight.has(agentId)) {
      return { status: 'skipped', agentId, triggerKind, reason: 'in_flight' };
    }

    inFlight.add(agentId);
    if (triggerKind === 'continuation' && continuation) {
      const cDepth = Number(continuation.chain_depth) || 1;
      activeContinuationDepthByAgent.set(agentId, cDepth);
      activeContinuationByAgent.set(agentId, {
        id: continuation.id || null,
        topic: continuation.topic || '',
        chainDepth: cDepth
      });
    }
    const startedAt = now;
    const activityId = `lsr_${crypto.randomBytes(6).toString('hex')}`;
    activeRunByAgent.set(agentId, {
      activityId,
      triggerKind,
      startedAt,
      directEvents: []
    });
    const before = snapshotCounts(agentId, now);
    const prompt = buildLeisurePrompt({
      agentId,
      triggerKind,
      continuation,
      now,
      tools,
      effectiveShareEnabled: eligibility.effectiveShareEnabled,
      serendipity: useSerendipity
    });

    // Separate wake time from valid activity so rest/failure never loops tightly.
    store.markLeisureWake(agentId, now);

    try {
      const rawResult = await invokeDispatch({ agentId, prompt, triggerKind, activityId });
      const endNow = clock();
      const text = extractResultText(rawResult);
      const restMarker = inspectControlMarker(text, 'LeisureRest');
      const explicitRest = restMarker.explicit;
      const quotedRestMarker = restMarker.quotedOnly;

      if (rawResult && typeof rawResult === 'object' && (rawResult.status === 'error' || rawResult.skipped)) {
        const reason = rawResult.error || rawResult.reason || 'dispatch_failed';
        recordDispatchFailure(agentId, endNow);
        const log = store.recordLeisureRun({
          id: activityId,
          agentId,
          triggerKind,
          mode: 'rest',
          summary: `未能唤醒：${reason}`,
          evidence: {
            reason,
            serendipity: useSerendipity,
            activityEvidenceVersion: 1,
            activityId,
            sourceKind: triggerKind,
            outcome: 'error',
            settlementReason: 'error',
            recordSource: 'unavailable',
            coverage: 'unavailable',
            actions: [],
            outcomes: []
          },
          status: 'error',
          error: reason,
          now: endNow
        });
        return { status: 'error', agentId, triggerKind, error: reason, log };
      }

      const after = snapshotCounts(agentId, endNow);
      const afterMeta = store.getMeta(agentId) || {};
      const concurrentUserTurn = (afterMeta.last_user_at || 0) >= startedAt && (afterMeta.last_user_at || 0) <= endNow;

      const recStore = toolCallRecordStore || loadToolCallRecordStore(projectRoot);
      let toolQuery = queryHostToolCallRecords(recStore, {
        agentId,
        sinceMs: startedAt - 2000,
        untilMs: endNow + 1000,
        includeFailed: true,
        limit: 100
      });
      let allRecords = [...(toolQuery.records || [])];
      let queryTruncated = Boolean(toolQuery.truncated);
      // Bounded pagination (max 300 records per run) so heavy sessions don't silently drop actions.
      let pageOffset = 100;
      while (toolQuery.available && toolQuery.truncated && pageOffset < 300) {
        const nextPage = queryHostToolCallRecords(recStore, {
          agentId,
          sinceMs: startedAt - 2000,
          untilMs: endNow + 1000,
          includeFailed: true,
          limit: 100,
          offset: pageOffset
        });
        if (!nextPage.available || nextPage.records.length === 0) break;
        allRecords.push(...nextPage.records);
        queryTruncated = Boolean(nextPage.truncated);
        pageOffset += 100;
      }

      const succeededRecords = allRecords.filter((r) => isRecordSucceeded(r));
      const succeededTools = Array.from(new Set(succeededRecords.map((r) => String(r?.toolName || r?.tool_name || '').trim()).filter(Boolean)));
      const recordSourceStatus = toolQuery.sourceStatus || (toolQuery.available ? 'available' : 'disabled');

      const newWorks = Math.max(0, after.works - before.works);
      const updatedWork = after.workUpdatedMax > before.workUpdatedMax;
      const newThreads = Math.max(0, after.threads - before.threads);
      const newInterests = Math.max(0, after.interests - before.interests);
      const diaryChanged = after.diaryMtime > before.diaryMtime;
      const beforeLogIds = new Set(before.leisureLogs.map((l) => l.id));
      const toolRecordedLogs = after.leisureLogs.filter((l) => !beforeLogIds.has(l.id));
      const explicitValidLog = toolRecordedLogs.find((l) => ['explored', 'created', 'shared', 'ok'].includes(l.status));

      const searchToolUsed = succeededTools.some((t) => EXPLORE_TOOL_RE.test(t));
      const createToolUsed = succeededTools.some((t) => CREATE_TOOL_RE.test(t));
      const managedReceipt = typeof consumeManagedShareReceipt === 'function'
        ? consumeManagedShareReceipt(agentId, { ownerKind: 'leisure', ownerId: activityId, sinceMs: startedAt - 1000 })
        : null;
      const verifiedDirectTopics = succeededRecords
        .map((r) => verifyCreateTopicRecord(r, agentId))
        .filter((chk) => {
          if (!chk.verified) return false;
          if (typeof isShareClaimedByOther === 'function' && isShareClaimedByOther(chk, 'leisure', activityId)) {
            return false;
          }
          return true;
        });
      const directBoundTopic = verifiedDirectTopics.find((chk) =>
        (managedReceipt?.recordId && chk.recordId === managedReceipt.recordId) ||
        (managedReceipt?.topicId && chk.topicId === managedReceipt.topicId) ||
        Boolean(chk.runId && chk.runId === activityId)
      ) || null;
      const candidateTopic = !directBoundTopic && verifiedDirectTopics.length > 0 ? verifiedDirectTopics[0] : null;
      const anyShareAttempted = allRecords.some((r) => {
        const tn = String(r?.toolName || r?.tool_name || '');
        if (!SHARE_TOOL_RE.test(tn)) return false;
        if (tn.toLowerCase() === 'topicsponsor' && typeof isShareClaimedByOther === 'function' && isShareClaimedByOther({ recordId: r?.id }, 'leisure', activityId)) {
          return false;
        }
        return true;
      });
      const unauthorizedShareAttempt = anyShareAttempted && !eligibility.effectiveShareEnabled;
      const allowedShareUsed = Boolean(
        eligibility.effectiveShareEnabled && (
          (managedReceipt && managedReceipt.status === 'sent') ||
          directBoundTopic
        )
      );
      const verifiedTopicId = managedReceipt?.topicId || directBoundTopic?.topicId || null;

      // Normalize every tool call record into safe ActionViews & build correlated experience chain.
      const runCtx = activeRunByAgent.get(agentId) || { directEvents: [] };
      const normalizedActions = allRecords
        .map((r) => {
          const tn = String(r?.toolName || r?.tool_name || '').toLowerCase();
          const claimedByOther = (tn === 'topicsponsor' || tn === 'timegrain')
            && typeof isShareClaimedByOther === 'function'
            && isShareClaimedByOther({ recordId: r?.id }, 'leisure', activityId);
          if (claimedByOther && tn === 'topicsponsor') return null;
          const hasDirectMarker = !claimedByOther && Boolean(
            (managedReceipt?.recordId && r?.id === managedReceipt.recordId) ||
            (directBoundTopic?.recordId && r?.id === directBoundTopic.recordId) ||
            (tn === 'timegrain' && r?.sourceNode === 'TimeGrain')
          );
          return normalizeAndExtractAction(r, {
            expectedAgentId: agentId,
            association: hasDirectMarker ? 'direct' : 'window_candidate'
          });
        })
        .filter(Boolean);

      const chain = correlateExperienceChain({
        actions: normalizedActions,
        directEvents: runCtx.directEvents,
        managedReceipt: eligibility.effectiveShareEnabled ? managedReceipt : null,
        diaryChangedFallback: diaryChanged,
        concurrentUserTurn,
        agentId
      });

      const hasDiaryReceipt = chain.outcomes.some((o) => o.kind === 'diary' && o.verified);
      const hasObservablePrimaryAction = chain.actions.some((a) => !a.isAuxiliary && a.executionStatus === 'success');

      const hasValidActivity =
        newWorks > 0 ||
        updatedWork ||
        newThreads > 0 ||
        newInterests > 0 ||
        diaryChanged ||
        hasDiaryReceipt ||
        Boolean(explicitValidLog) ||
        searchToolUsed ||
        createToolUsed ||
        allowedShareUsed ||
        after.lastLeisureActivityAt > before.lastLeisureActivityAt;

      let mode = 'rest';
      let status = 'rest';
      let settlementReason = 'no_detected_activity';
      let summary = '本次唤醒未检出活动（未收到明确休息指令）';

      if (explicitRest && !hasValidActivity) {
        mode = 'rest';
        status = 'rest';
        settlementReason = hasObservablePrimaryAction ? 'rest_after_activity' : 'explicit_rest';
        summary = hasObservablePrimaryAction ? '进行了一些消遣或操作后休息' : '明确选择安静休息';
      } else if (!hasValidActivity) {
        mode = 'rest';
        status = 'rest';
        if (hasObservablePrimaryAction) {
          settlementReason = 'rest_after_activity';
          summary = '进行了一些消遣或操作后休息';
        } else if (!toolQuery.available) {
          settlementReason = 'evidence_unavailable';
          summary = '未检出本地变更（宿主调用记录源未启用或异常）';
        } else {
          settlementReason = 'no_detected_activity';
          summary = quotedRestMarker ? '本次唤醒未检出活动（正文中仅引用休息标记）' : '本次唤醒未检出活动（未收到明确休息指令）';
        }
      } else if (newWorks > 0 || updatedWork || createToolUsed) {
        mode = 'create';
        status = 'created';
        settlementReason = explicitRest ? 'rest_after_activity' : 'completed';
        summary = explicitValidLog?.summary || (createToolUsed ? '完成了一次小创作' : `推进了作品/草稿（新增 ${newWorks} 项）`);
      } else if (explicitValidLog) {
        mode = explicitValidLog.mode || 'explore';
        status = explicitValidLog.status === 'shared' ? 'shared' : explicitValidLog.status === 'created' ? 'created' : 'explored';
        settlementReason = explicitRest ? 'rest_after_activity' : 'completed';
        summary = explicitValidLog.summary || '完成了一次自主探索';
      } else if (diaryChanged || hasDiaryReceipt || searchToolUsed || newThreads > 0 || newInterests > 0) {
        mode = 'explore';
        status = 'explored';
        settlementReason = explicitRest ? 'rest_after_activity' : 'completed';
        summary = searchToolUsed
          ? `自主探索（调用 ${succeededTools.filter((t) => EXPLORE_TOOL_RE.test(t)).join(' / ')}）`
          : (hasDiaryReceipt || diaryChanged)
            ? '写下了一段新的日记'
            : `记下了新的好奇或兴趣（新增 ${newThreads + newInterests} 项）`;
      } else if (allowedShareUsed) {
        mode = 'share';
        status = 'shared';
        settlementReason = explicitRest ? 'rest_after_activity' : 'completed';
        summary = '主动创建新话题发起了一次分享';
      }

      const activityEvidence = buildActivityEvidence({
        activityId,
        sourceKind: triggerKind,
        outcome: status,
        settlementReason,
        recordSourceStatus,
        truncated: queryTruncated,
        concurrentUserTurn,
        chain,
        fallbackSummary: summary
      });
      // Use deterministic human-readable headline when real actions/outcomes were extracted (D15 / A98).
      if (chain.actions.some((a) => !a.isAuxiliary) || chain.outcomes.some((o) => o.verified)) {
        summary = activityEvidence.headline;
      }

      if (status !== 'rest') {
        store.markLeisureActivity(agentId, endNow);
      }

      // Only record proactive_log if direct-bound TopicSponsor(CreateTopic) was used without managed TimeGrain(share).
      if (allowedShareUsed && !managedReceipt && directBoundTopic) {
        const res = store.reserveProactive({
          agentId,
          kind: 'leisure_share',
          dedupKey: `leisure_share:${agentId}:${dateKey(endNow)}:${activityId}`,
          summary,
          now: endNow
        });
        if (res.reserved) {
          store.finishProactive(res.entry.id, 'sent', endNow, {
            topicId: verifiedTopicId,
            recordId: directBoundTopic.recordId || null,
            sentAt: directBoundTopic.startedAtMs || endNow,
            reason: 'verified_direct_record'
          });
        }
      }

      if (continuation && continuation.id) {
        store.completeContinuation(agentId, continuation.id, endNow);
      }

      const log = store.recordLeisureRun({
        id: activityId,
        agentId,
        triggerKind,
        mode,
        summary,
        toolUsed: succeededTools.join(', '),
        evidence: {
          ...activityEvidence,
          newWorks,
          updatedWork,
          newThreads,
          newInterests,
          diaryChanged,
          explicitRest,
          quotedRestMarker,
          serendipity: useSerendipity,
          createToolUsed,
          unauthorizedShareAttempt,
          verifiedTopicId,
          candidateTopicId: candidateTopic?.topicId || null,
          candidateRecordId: candidateTopic?.recordId || null,
          toolCallRecordVerified: toolQuery.available || Boolean(managedReceipt),
          toolNames: succeededTools,
          continuationId: continuation?.id || null
        },
        status,
        now: endNow
      });

      errorStateByAgent.delete(agentId);
      return { status, mode, agentId, triggerKind, summary, log, evidence: JSON.parse(log.evidence_json) };
    } catch (err) {
      const endNow = clock();
      recordDispatchFailure(agentId, endNow);
      lastError = { at: endNow, message: String(err?.message || err).slice(0, 200) };
      const log = store.recordLeisureRun({
        id: activityId,
        agentId,
        triggerKind,
        mode: 'rest',
        summary: '闲暇活动执行出错',
        status: 'error',
        error: String(err?.message || err).slice(0, 300),
        now: endNow
      });
      return { status: 'error', agentId, triggerKind, error: err?.message || String(err), log };
    } finally {
      activeRunByAgent.delete(agentId);
      activeContinuationDepthByAgent.delete(agentId);
      activeContinuationByAgent.delete(agentId);
      inFlight.delete(agentId);
    }
  }

  async function evaluateTick(now = clock(), { dryRun = false } = {}) {
    if (!dryRun) {
      lastTickAt = now;
      nextPlannedTickAt = timer ? now + cfg.tickMinutes * 60000 : 0;
    }
    try {
      if (!hasAnyEnabledAgent() && !dryRun) {
        lastTickStatus = 'disabled';
        return { status: 'disabled', actions: [] };
      }
      if (!dryRun && typeof store.expireStaleContinuations === 'function') {
        store.expireStaleContinuations(now);
      }
      if (isInQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
        if (!dryRun) lastTickStatus = 'quiet_hours';
        return { status: 'quiet_hours', actions: [] };
      }
      if (store.countGlobalLeisureToday(now) >= cfg.maxDailyGlobal) {
        if (!dryRun) lastTickStatus = 'global_daily_cap';
        return { status: 'global_daily_cap', actions: [] };
      }

      // Priority 1: due continuations (at most 1 agent per tick)
      const dueContinuations = store.listPendingContinuations(null, { dueBefore: now });
      for (const cont of dueContinuations) {
        const check = checkEligibility(cont.agent_id, now, { triggerKind: 'continuation', initBaseline: false });
        if (!check.eligible) continue;
        const result = await runAgentLeisure(cont.agent_id, {
          triggerKind: 'continuation',
          continuation: cont,
          dryRun,
          now
        });
        if (!dryRun) {
          lastTickStatus = result.status === 'error' ? 'error' : 'dispatched';
          if (hasAnyEnabledAgent()) refreshSoonTimer(clock());
        }
        return { status: 'ok', picked: cont.agent_id, triggerKind: 'continuation', actions: [result] };
      }

      // Priority 2: floor wakeup candidates (longest idle first, at most 1 per tick)
      if (!cfg.floorEnabled) {
        if (!dryRun) lastTickStatus = 'floor_disabled';
        return { status: 'idle', reason: 'floor_disabled', actions: [] };
      }

      const candidates = store.listAgents()
        .filter((m) => m.paused === 0 && isTargetAllowed(m.agent_id))
        .map((m) => ({
          meta: m,
          check: checkEligibility(m.agent_id, now, { triggerKind: 'floor', initBaseline: !dryRun }),
          sortKey: Math.max(m.last_leisure_activity_at || 0, m.last_leisure_wake_at || 0)
        }))
        .filter((item) => item.check.eligible)
        .sort((a, b) => a.sortKey - b.sortKey);

      if (candidates.length === 0) {
        if (!dryRun) lastTickStatus = 'idle';
        return { status: 'idle', reason: 'no_eligible_agent', actions: [] };
      }

      const picked = candidates[0];
      const result = await runAgentLeisure(picked.meta.agent_id, {
        triggerKind: 'floor',
        dryRun,
        now
      });
      if (!dryRun) {
        lastTickStatus = result.status === 'error' ? 'error' : 'dispatched';
        if (hasAnyEnabledAgent()) refreshSoonTimer(clock());
      }
      return { status: 'ok', picked: picked.meta.agent_id, triggerKind: 'floor', actions: [result] };
    } catch (err) {
      const msg = String(err?.message || err || 'leisure_tick_error').slice(0, 200);
      if (!dryRun) {
        lastTickStatus = 'error';
        lastError = { at: now, message: msg };
      }
      return { status: 'error', error: msg, actions: [] };
    }
  }

  let lastSoonTimerDelayMs = 0;

  function refreshSoonTimer(now = clock()) {
    if (soonTimer) {
      clearTimeout(soonTimer);
      soonTimer = null;
    }
    lastSoonTimerDelayMs = 0;
    if (!hasAnyEnabledAgent()) return false;
    const allPending = store.listPendingContinuations(null);
    if (!allPending.length) return false;
    const backoffMs = Math.min(cfg.tickMinutes * 60000, 5 * 60 * 1000);
    let bestDelayMs = Infinity;
    for (const cont of allPending) {
      if (!cont || !cont.due_at) continue;
      const rawDelay = cont.due_at - now;
      if (rawDelay > 60 * 60000) continue;
      const check = checkEligibility(cont.agent_id, now, { triggerKind: 'continuation', initBaseline: false });
      // Statically ineligible agents must not arm a recurring soonTimer loop.
      if (!check.eligible && ['paused', 'disabled', 'agent_not_enabled', 'global_daily_cap'].includes(check.reason)) {
        continue;
      }
      if (!check.eligible && check.reason === 'error_backoff') {
        const waitErrMs = Math.max(backoffMs, (errorStateByAgent.get(cont.agent_id)?.backoffUntil || 0) - now + 200);
        if (waitErrMs > 60 * 60000) continue;
        if (waitErrMs < bestDelayMs) bestDelayMs = waitErrMs;
        continue;
      }
      const candidateDelay = rawDelay <= 0
        ? (check.eligible ? 1000 : backoffMs)
        : Math.max(1000, rawDelay + 200);
      if (candidateDelay < bestDelayMs) {
        bestDelayMs = candidateDelay;
      }
    }
    if (!Number.isFinite(bestDelayMs)) return false;
    const delayMs = bestDelayMs;
    lastSoonTimerDelayMs = delayMs;
    soonTimer = setTimeout(() => {
      soonTimer = null;
      evaluateTick(clock(), { dryRun: false }).catch((err) => {
        lastTickStatus = 'error';
        lastError = { at: clock(), message: String(err?.message || err || 'soon_timer_error').slice(0, 200) };
      });
    }, delayMs);
    if (typeof soonTimer.unref === 'function') soonTimer.unref();
    return true;
  }

  function notifyContinuationScheduled() {
    return refreshSoonTimer(clock());
  }

  function start() {
    if (!hasAnyEnabledAgent() || timer) return false;
    nextPlannedTickAt = clock() + cfg.tickMinutes * 60000;
    timer = setInterval(() => {
      evaluateTick(clock(), { dryRun: false }).catch((err) => {
        lastTickStatus = 'error';
        lastError = { at: clock(), message: String(err?.message || err || 'timer_error').slice(0, 200) };
      });
    }, cfg.tickMinutes * 60000);
    if (typeof timer.unref === 'function') timer.unref();
    refreshSoonTimer(clock());
    return true;
  }

  function stop() {
    if (soonTimer) {
      clearTimeout(soonTimer);
      soonTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    nextPlannedTickAt = 0;
  }

  function syncLifecycle() {
    if (hasAnyEnabledAgent()) {
      if (!timer) start();
      else refreshSoonTimer(clock());
      return true;
    }
    stop();
    return false;
  }

  function updateConfig(patch = {}) {
    if (patch.enabled !== undefined) cfg.enabled = Boolean(patch.enabled);
    if (patch.floorEnabled !== undefined) cfg.floorEnabled = Boolean(patch.floorEnabled);
    if (patch.floorHours !== undefined) cfg.floorHours = finiteNum(patch.floorHours, 48, { min: 6, max: 336 });
    if (patch.wakeCooldownHours !== undefined) cfg.wakeCooldownHours = finiteNum(patch.wakeCooldownHours, 24, { min: 1, max: 168 });
    if (patch.maxDailyGlobal !== undefined) cfg.maxDailyGlobal = Math.round(finiteNum(patch.maxDailyGlobal, 2, { min: 0, max: 20 }));
    if (patch.busyChatMinutes !== undefined) cfg.busyChatMinutes = Math.round(finiteNum(patch.busyChatMinutes, 15, { min: 0, max: 240 }));
    if (patch.quietStart !== undefined) cfg.quietStart = String(patch.quietStart || '23:00');
    if (patch.quietEnd !== undefined) cfg.quietEnd = String(patch.quietEnd || '08:30');
    if (patch.tickMinutes !== undefined) cfg.tickMinutes = Math.round(finiteNum(patch.tickMinutes, 30, { min: 1, max: 240 }));
    if (patch.shareEnabled !== undefined) cfg.shareEnabled = Boolean(patch.shareEnabled);
    if (patch.targetAgents !== undefined || patch.enabledMode !== undefined) {
      const spec = parseEnabledAgentsSpec(
        patch.targetAgents !== undefined ? patch.targetAgents : cfg.targetAgents,
        patch.enabledMode !== undefined ? patch.enabledMode : cfg.enabledMode
      );
      cfg.enabledMode = spec.mode;
      cfg.targetAgents = spec.agents;
    }

    stop();
    if (hasAnyEnabledAgent()) start();
    return { ...cfg };
  }

  function getStatus(agentId = null, now = clock()) {
    const tools = getAvailableTools();
    const base = {
      enabled: cfg.enabled,
      anyEnabled: hasAnyEnabledAgent(),
      timerRunning: Boolean(timer),
      floorEnabled: cfg.floorEnabled,
      floorHours: cfg.floorHours,
      wakeCooldownHours: cfg.wakeCooldownHours,
      maxDailyGlobal: cfg.maxDailyGlobal,
      usedToday: store.countGlobalLeisureToday(now),
      busyChatMinutes: cfg.busyChatMinutes,
      quietStart: cfg.quietStart,
      quietEnd: cfg.quietEnd,
      tickMinutes: cfg.tickMinutes,
      shareEnabled: cfg.shareEnabled,
      lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      lastTickStatus,
      lastError,
      nextPlannedTickAt: nextPlannedTickAt ? new Date(nextPlannedTickAt).toISOString() : null,
      lastSoonTimerDelayMs,
      availableTools: tools,
      runningAgents: Array.from(inFlight)
    };
    if (!agentId) return base;
    const meta = store.getMeta(agentId) || {
      agent_id: agentId,
      last_user_at: 0,
      last_proactive_at: 0,
      turn_count: 0,
      paused: 0,
      heartbeat_hours: 18,
      last_leisure_activity_at: 0,
      last_leisure_wake_at: 0,
      leisure_enabled: -1,
      leisure_floor_hours: 0,
      leisure_share_enabled: -1
    };
    const settings = resolveAgentSettings(meta);
    const pendingContinuations = store.listPendingContinuations(agentId);
    const eligibility = checkEligibility(agentId, now, { triggerKind: 'floor', initBaseline: false });
    const wakeSummary = typeof store.getLeisureWakeSummary === 'function'
      ? store.getLeisureWakeSummary(agentId)
      : { lastActualWakeAt: 0, baselineInitializedAt: meta.last_leisure_wake_at || 0, wakeTimestampKind: 'legacy_baseline_or_unverified' };

    let earliestEligibleAt = null;
    if (eligibility.eligible) {
      earliestEligibleAt = now;
    } else if (pendingContinuations.length > 0 && pendingContinuations[0].due_at > now) {
      earliestEligibleAt = pendingContinuations[0].due_at;
    } else if (settings.enabled && cfg.floorEnabled) {
      const activityReadyAt = (meta.last_leisure_activity_at || 0) > 0
        ? meta.last_leisure_activity_at + settings.floorHours * HOUR_MS
        : now;
      const wakeReadyAt = (meta.last_leisure_wake_at || 0) > 0
        ? meta.last_leisure_wake_at + cfg.wakeCooldownHours * HOUR_MS
        : now;
      earliestEligibleAt = Math.max(now, activityReadyAt, wakeReadyAt);
    }

    return {
      ...base,
      agent: {
        agentId,
        leisureEnabledOverride: meta.leisure_enabled ?? -1,
        leisureFloorHoursOverride: meta.leisure_floor_hours ?? 0,
        leisureShareEnabledOverride: meta.leisure_share_enabled ?? -1,
        effectiveEnabled: settings.enabled,
        effectiveFloorHours: settings.floorHours,
        effectiveShareEnabled: settings.shareEnabled,
        waitingReason: eligibility.reason,
        earliestEligibleAt: earliestEligibleAt ? new Date(earliestEligibleAt).toISOString() : null,
        wakeTimestampKind: wakeSummary.wakeTimestampKind,
        lastActualWakeAt: wakeSummary.lastActualWakeAt ? new Date(wakeSummary.lastActualWakeAt).toISOString() : null,
        baselineInitializedAt: wakeSummary.baselineInitializedAt ? new Date(wakeSummary.baselineInitializedAt).toISOString() : null,
        lastLeisureActivityAt: meta.last_leisure_activity_at ? new Date(meta.last_leisure_activity_at).toISOString() : null,
        lastLeisureWakeAt: meta.last_leisure_wake_at ? new Date(meta.last_leisure_wake_at).toISOString() : null,
        pendingContinuation: pendingContinuations[0] || null,
        pendingContinuations
      }
    };
  }

  return {
    config: cfg,
    getAvailableTools,
    checkEligibility,
    checkSharePermission,
    isAgentRunning,
    getActiveRun,
    recordActiveRunEvent,
    getActiveContinuationDepth,
    getActiveContinuation,
    buildLeisurePrompt,
    runAgentLeisure,
    evaluateTick,
    notifyContinuationScheduled,
    start,
    stop,
    syncLifecycle,
    updateConfig,
    getStatus
  };
}

module.exports = {
  SAFE_OFFICIAL_VABILITIES,
  KNOWN_TOOLS,
  discoverAvailableTools,
  loadToolCallRecordStore,
  queryRecentToolCalls,
  createLeisureEngine
};
