'use strict';

// GL-SCHEDULER V2: Unified built-in + custom routine scheduler inside GuanLan host.
// Covers 6 built-in routines (5 fixed schedules + catalyst silent homework status bridge)
// plus up to 20 user custom routines, true VCPAsyncResults lifecycle tracking
// (`running_async -> completed / timeout_or_failed`), and live Chinese step footprints.
const fs = require('node:fs');
const path = require('node:path');
const {
    BUILTIN_ROUTINE_META,
    readStudioConfig,
    renderRoutinePrompt,
    renderCustomRoutinePrompt,
    formatCustomScheduleText,
    formatStockDisplay,
} = require('./studio_store.cjs');

const STATE_FILE = 'routine_schedule_state.json';
const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const HHMM_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const BUILTIN_SCHED_IDS = new Set(['patrol_v4', 'funnel_preheat', 'daily_report', 'blind_eval', 'monthly_review']);
const ASYNC_TIMEOUT_CEILING_MS = 35 * 60 * 1000;

const COMMAND_CN_LABELS = Object.freeze({
    self_check: '版本与时钟自检',
    daily_brief: '生成盘后账本估值简报',
    daily_pack: '拉取大盘广度与双轨候选事实包',
    market_check: '检查大盘日频天气',
    market_temperature: '测算市场温度',
    sector_rotation: '计算申万行业轮动',
    index_realtime: '读取盘中实时指数',
    scan_anomalies: '扫描盘中实时异动',
    update_trailing_stops: '巡检并上移持仓吊灯止损',
    daily_reconcile: '核对资金三角与流水账目',
    audit_queue: '巡检审计待办队列',
    booking_followup_review_list: '读取待办收盘复核清单',
    booking_followup_review_read: '提取单仓收盘复核证据',
    booking_followup_review_submit: '提交持仓收盘复核结论',
    booking_followup_plan_confirm: '确认生效正式退出计划',
    sell_check: '执行单仓卖出深度体检',
    sell_plan_confirm: '同步正式退出计划（单向棘轮）',
    funnel_daily: '生成趋势终池与左侧双轨池',
    pool_show: '核验当日候选池产物',
    batch_screen: '执行全池批量量化筛查',
    oversold_screen: '执行左侧双轨专项筛查',
    full_analysis: '执行个股全面深度分析',
    capital_flow: '核查近五日资金流向',
    exemption_check: '核验弱市三证明豁免',
    position_size: '测算含费仓位上限',
    judgment_list: '查询结构化判断账本',
    judgment_preflight: '预检结构化投研判断',
    judgment_record: '登记结构化投研判断',
    review_submit: '归档已平仓交易复盘',
    settle_results: '结算到期历史判断',
    blind_eval: '执行独立盲评台账操作',
    growth_archive: '更新成长档案自评与经验池',
    catalyst_review: '更新持仓催化核查台账',
    exit_lifecycle: '评估持仓生命周期与续持五要素',
    exit_evaluate: '执行六路径主动退出诊断',
    exit_quality: '更新卖出质量影子校准',
    paper_portfolio: '核对模拟盘持仓与对账',
    paper_buy: '执行模拟盘建仓',
    paper_sell: '执行模拟盘卖出',
    paper_update: '维护模拟盘保护线',
    paper_todo: '更新模拟盘结构化待办',
    paper_sample_weekly: '读取周度随机采样提案',
    calibration_report: '生成判断校准统计报告',
    swap_compare: '测算换股与持现净优势',
    pulse_status: '读取后台脉冲状态',
});

const STATUS_CN_MAP = Object.freeze({
    idle: '待命中',
    disabled: '已停用',
    running: '正在执行',
    running_async: '正在执行',
    delegated: '正在执行',
    completed: '已完成',
    ok: '已完成',
    skipped_holiday: '今日免跑',
    skipped_no_samples: '今日免跑',
    skipped_empty: '今日免跑',
    migrated: '已交接',
    failed: '超时/失败',
    timeout_or_failed: '超时/失败',
    error: '超时/失败',
});

function statusLabelCn(code) {
    return STATUS_CN_MAP[code] || String(code || '待命中');
}

function chinaNowParts(nowMs) {
    const d = new Date(nowMs + CHINA_OFFSET_MS);
    const isoDate = d.toISOString().slice(0, 10);
    const ym = isoDate.slice(0, 7);
    const dayOfMonth = d.getUTCDate();
    const dow = d.getUTCDay(); // 0=Sun..6=Sat
    const isoDow = dow === 0 ? 7 : dow; // 1=Mon..7=Sun
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    const mins = hour * 60 + minute;
    const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const prevMonthDt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
    const prevMonth = prevMonthDt.toISOString().slice(0, 7);
    return { isoDate, ym, dayOfMonth, dow, isoDow, hour, minute, mins, hhmm, prevMonth, iso: d.toISOString().slice(0, 19) + '+08:00' };
}

function hhmmToMins(str, fallbackMins) {
    const m = HHMM_RE.exec(String(str || '').trim());
    if (!m) return fallbackMins;
    return Number(m[1]) * 60 + Number(m[2]);
}

function readStateRegular(filePath) {
    try {
        if (!fs.existsSync(filePath)) return { version: 1, completed_slots: {}, jobs: {}, recent_runs: [] };
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error('routine_state_not_regular_file');
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { version: 1, completed_slots: {}, jobs: {}, recent_runs: [] };
        }
        return {
            version: 1,
            completed_slots: parsed.completed_slots && typeof parsed.completed_slots === 'object' ? parsed.completed_slots : {},
            jobs: parsed.jobs && typeof parsed.jobs === 'object' ? parsed.jobs : {},
            recent_runs: Array.isArray(parsed.recent_runs) ? parsed.recent_runs.slice(0, 30) : [],
        };
    } catch (err) {
        if (err && err.message === 'routine_state_not_regular_file') throw err;
        return { version: 1, completed_slots: {}, jobs: {}, recent_runs: [] };
    }
}

function writeStateAtomic(filePath, state, nowMs) {
    if (fs.existsSync(filePath)) {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error('refusing_to_overwrite_non_regular_state');
        }
    }
    const cutoffMs = nowMs - 45 * 86400 * 1000;
    const pruned = {};
    for (const [k, v] of Object.entries(state.completed_slots || {})) {
        const ts = Date.parse(v?.at || '');
        if (!Number.isFinite(ts) || ts >= cutoffMs) pruned[k] = v;
    }
    const payload = {
        version: 1,
        updated_at: new Date(nowMs + CHINA_OFFSET_MS).toISOString().slice(0, 19) + '+08:00',
        completed_slots: pruned,
        jobs: state.jobs || {},
        recent_runs: Array.isArray(state.recent_runs) ? state.recent_runs.slice(0, 30) : [],
    };
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
}

function extractDelegationId(reply) {
    const raw = typeof reply === 'string'
        ? reply
        : (typeof reply?.result === 'string' ? reply.result : JSON.stringify(reply || ''));
    const m = /aa-delegation-\d+-[A-Za-z0-9-]+/.exec(raw);
    return m ? m[0] : null;
}

function resolveJobLabel(jobId, cfg = {}) {
    if (BUILTIN_ROUTINE_META[jobId]) return BUILTIN_ROUTINE_META[jobId].label;
    const custom = Array.isArray(cfg?.custom_routines) ? cfg.custom_routines.find(r => r && r.id === jobId) : null;
    return custom ? custom.name : String(jobId || '');
}

function computeNextRunText(jobDef, nowMs) {
    const p = chinaNowParts(nowMs);
    const fmtDay = (offset) => {
        if (offset === 0) return '今天';
        if (offset === 1) return '明天';
        const d = new Date(nowMs + CHINA_OFFSET_MS + offset * 86400000);
        const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getUTCDay()];
        return offset <= 7 ? wk : `${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
    };
    if (jobDef.schedule_mode === 'monthly') {
        const targetDay = Number(jobDef.day_of_month || 1);
        const tMins = hhmmToMins(jobDef.time, 20 * 60);
        if (p.dayOfMonth === targetDay && p.mins < tMins) return `今天 ${jobDef.time}`;
        const nextDt = new Date(Date.UTC(Number(p.isoDate.slice(0, 4)), Number(p.isoDate.slice(5, 7)) - 1 + (p.dayOfMonth > targetDay || (p.dayOfMonth === targetDay && p.mins >= tMins) ? 1 : 0), targetDay));
        return `${nextDt.getUTCMonth() + 1}月${nextDt.getUTCDate()}日 ${jobDef.time}`;
    }
    if (jobDef.schedule_mode === 'daily') {
        const tMins = hhmmToMins(jobDef.time, 19 * 60 + 30);
        return `${p.mins < tMins ? '今天' : '明天'} ${jobDef.time}`;
    }
    if (jobDef.schedule_mode === 'multi_weekday') {
        const slots = Array.isArray(jobDef.times) ? [...jobDef.times].sort() : ['09:35'];
        for (let off = 0; off <= 7; off += 1) {
            const d = new Date(nowMs + CHINA_OFFSET_MS + off * 86400000);
            const dw = d.getUTCDay();
            if (dw === 0 || dw === 6) continue;
            for (const s of slots) {
                if (off === 0 && p.mins >= hhmmToMins(s, 0)) continue;
                return `${fmtDay(off)} ${s}`;
            }
        }
        return slots[0] || '';
    }
    if (jobDef.schedule_mode === 'weekly') {
        const wds = new Set(Array.isArray(jobDef.weekdays) ? jobDef.weekdays : [1, 2, 3, 4, 5]);
        const tMins = hhmmToMins(jobDef.time, 9 * 60 + 15);
        for (let off = 0; off <= 7; off += 1) {
            const d = new Date(nowMs + CHINA_OFFSET_MS + off * 86400000);
            const isoDw = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
            if (!wds.has(isoDw)) continue;
            if (off === 0 && p.mins >= tMins) continue;
            return `${fmtDay(off)} ${jobDef.time}`;
        }
    }
    // weekday / trading_day
    const tMins = hhmmToMins(jobDef.time, 20 * 60 + 45);
    for (let off = 0; off <= 7; off += 1) {
        const d = new Date(nowMs + CHINA_OFFSET_MS + off * 86400000);
        const dw = d.getUTCDay();
        if (dw === 0 || dw === 6) continue;
        if (off === 0 && p.mins >= tMins) continue;
        return `${fmtDay(off)} ${jobDef.time}`;
    }
    return jobDef.time || '';
}

function buildRoutineStatusSnapshot(root, cfg, state = null, runningJobs = new Set(), {
    nowMs = Date.now(),
    catalystStatus = null,
    activeTracks = null,
    recentToolSteps = [],
} = {}) {
    let st = state;
    if (!st) {
        try { st = readStateRegular(path.join(root, STATE_FILE)); }
        catch { st = { completed_slots: {}, jobs: {}, recent_runs: [] }; }
    }
    const patrolTimes = Array.isArray(cfg.patrol_v4_times) ? cfg.patrol_v4_times : ['09:35', '10:30', '13:30', '14:45'];
    const customList = Array.isArray(cfg.custom_routines) ? cfg.custom_routines : [];

    const decorateJob = ({
        id, label, builtin, hasPrompt, promptCustomized,
        selfEnabled, groupEnabled, scheduleText, modeTag, modeLabel, schedDef, overrideRun = null,
    }) => {
        const enabled = Boolean(groupEnabled && selfEnabled);
        const lastRun = overrideRun || st.jobs?.[id] || null;
        const track = activeTracks instanceof Map ? activeTracks.get(id) : null;
        const isAsyncRunning = lastRun && (lastRun.status === 'running_async' || lastRun.status === 'delegated');
        const isRunning = runningJobs.has(id) || Boolean(track) || Boolean(isAsyncRunning);

        let statusCode = 'idle';
        if (!enabled) statusCode = 'disabled';
        else if (isRunning) statusCode = 'running';
        else if (lastRun?.status) statusCode = lastRun.status;

        const startedMs = track?.startedMs
            ?? (isAsyncRunning && lastRun?.started_ms ? Number(lastRun.started_ms) : null)
            ?? (isAsyncRunning && lastRun?.at ? Date.parse(lastRun.at) : null);
        const elapsedSeconds = isRunning && Number.isFinite(startedMs)
            ? Math.max(0, Math.round((nowMs - startedMs) / 1000))
            : 0;
        const steps = isRunning
            ? (track?.steps || lastRun?.steps || [])
            : (Array.isArray(lastRun?.steps) ? lastRun.steps : []);

        return {
            id,
            label,
            builtin: Boolean(builtin),
            has_prompt: Boolean(hasPrompt),
            prompt_customized: Boolean(promptCustomized),
            enabled,
            self_enabled: Boolean(selfEnabled),
            schedule_text: scheduleText,
            mode_tag: modeTag,
            mode_label: modeLabel,
            running: isRunning,
            status_code: statusCode,
            status_label_cn: statusLabelCn(statusCode),
            elapsed_seconds: elapsedSeconds,
            next_run_text: enabled ? computeNextRunText(schedDef, nowMs) : '已停用',
            current_step: isRunning ? (track?.currentStep || (isAsyncRunning ? '后台异步任务执行中，等待工具调用回执…' : '正在初始化…')) : null,
            steps: steps.slice(-25),
            last_run: lastRun ? {
                ...lastRun,
                job_label: label,
                status_label_cn: statusLabelCn(lastRun.status),
            } : null,
        };
    };

    const catRunning = Boolean(catalystStatus?.running);
    const catLast = catalystStatus?.last_run || st.jobs?.catalyst || null;
    const catSet = new Set(runningJobs);
    if (catRunning) catSet.add('catalyst');

    const jobs = [
        decorateJob({
            id: 'patrol_v4',
            label: BUILTIN_ROUTINE_META.patrol_v4.label,
            builtin: true,
            hasPrompt: true,
            promptCustomized: Boolean(String(cfg.patrol_v4_prompt_template || '').trim()),
            selfEnabled: cfg.patrol_v4_enabled,
            groupEnabled: cfg.routines_enabled,
            scheduleText: `工作日 ${patrolTimes.join(' / ')}`,
            modeTag: BUILTIN_ROUTINE_META.patrol_v4.mode_tag,
            modeLabel: BUILTIN_ROUTINE_META.patrol_v4.mode_label,
            schedDef: { schedule_mode: 'multi_weekday', times: patrolTimes },
        }),
        {
            ...decorateJob({
                id: 'catalyst',
                label: BUILTIN_ROUTINE_META.catalyst.label,
                builtin: true,
                hasPrompt: true,
                promptCustomized: String(cfg.catalyst_prompt_preset || '') === 'custom',
                selfEnabled: cfg.catalyst_wakeup_enabled,
                groupEnabled: true,
                scheduleText: `每天 ${cfg.catalyst_check_time || '19:30'}（含周末）`,
                modeTag: BUILTIN_ROUTINE_META.catalyst.mode_tag,
                modeLabel: BUILTIN_ROUTINE_META.catalyst.mode_label,
                schedDef: { schedule_mode: 'daily', time: cfg.catalyst_check_time || '19:30' },
                overrideRun: catLast,
            }),
            running: catRunning || Boolean(activeTracks?.has?.('catalyst')),
            elapsed_seconds: catRunning ? Number(catalystStatus?.elapsed_seconds || 0) : 0,
            status_code: !cfg.catalyst_wakeup_enabled ? 'disabled' : (catRunning ? 'running' : (catLast?.status || 'idle')),
            status_label_cn: statusLabelCn(!cfg.catalyst_wakeup_enabled ? 'disabled' : (catRunning ? 'running' : (catLast?.status || 'idle'))),
        },
        decorateJob({
            id: 'funnel_preheat',
            label: BUILTIN_ROUTINE_META.funnel_preheat.label,
            builtin: true,
            hasPrompt: false,
            promptCustomized: false,
            selfEnabled: cfg.funnel_preheat_enabled,
            groupEnabled: cfg.routines_enabled,
            scheduleText: `工作日 ${cfg.funnel_preheat_time || '20:45'}`,
            modeTag: BUILTIN_ROUTINE_META.funnel_preheat.mode_tag,
            modeLabel: BUILTIN_ROUTINE_META.funnel_preheat.mode_label,
            schedDef: { schedule_mode: 'trading_day', time: cfg.funnel_preheat_time || '20:45' },
        }),
        decorateJob({
            id: 'daily_report',
            label: BUILTIN_ROUTINE_META.daily_report.label,
            builtin: true,
            hasPrompt: true,
            promptCustomized: Boolean(String(cfg.daily_report_prompt_template || '').trim()),
            selfEnabled: cfg.daily_report_enabled,
            groupEnabled: cfg.routines_enabled,
            scheduleText: `工作日 ${cfg.daily_report_time || '21:05'}`,
            modeTag: BUILTIN_ROUTINE_META.daily_report.mode_tag,
            modeLabel: BUILTIN_ROUTINE_META.daily_report.mode_label,
            schedDef: { schedule_mode: 'trading_day', time: cfg.daily_report_time || '21:05' },
        }),
        decorateJob({
            id: 'blind_eval',
            label: BUILTIN_ROUTINE_META.blind_eval.label,
            builtin: true,
            hasPrompt: true,
            promptCustomized: Boolean(String(cfg.blind_eval_prompt_template || '').trim()),
            selfEnabled: cfg.blind_eval_enabled,
            groupEnabled: cfg.routines_enabled,
            scheduleText: `工作日 ${cfg.blind_eval_time || '21:30'}`,
            modeTag: BUILTIN_ROUTINE_META.blind_eval.mode_tag,
            modeLabel: BUILTIN_ROUTINE_META.blind_eval.mode_label,
            schedDef: { schedule_mode: 'trading_day', time: cfg.blind_eval_time || '21:30' },
        }),
        decorateJob({
            id: 'monthly_review',
            label: BUILTIN_ROUTINE_META.monthly_review.label,
            builtin: true,
            hasPrompt: true,
            promptCustomized: Boolean(String(cfg.monthly_review_prompt_template || '').trim()),
            selfEnabled: cfg.monthly_review_enabled,
            groupEnabled: cfg.routines_enabled,
            scheduleText: `每月 ${cfg.monthly_review_day || 1} 日 ${cfg.monthly_review_time || '20:00'}（休市不跳）`,
            modeTag: BUILTIN_ROUTINE_META.monthly_review.mode_tag,
            modeLabel: BUILTIN_ROUTINE_META.monthly_review.mode_label,
            schedDef: { schedule_mode: 'monthly', day_of_month: cfg.monthly_review_day || 1, time: cfg.monthly_review_time || '20:00' },
        }),
    ];

    for (const cr of customList) {
        jobs.push({
            ...decorateJob({
                id: cr.id,
                label: cr.name,
                builtin: false,
                hasPrompt: true,
                promptCustomized: true,
                selfEnabled: cr.enabled,
                groupEnabled: cfg.routines_enabled,
                scheduleText: formatCustomScheduleText(cr),
                modeTag: cr.execution_mode,
                modeLabel: cr.execution_mode === 'async_delegation' ? '长程深度任务' : '轻量快扫',
                schedDef: cr,
            }),
            raw_custom: cr,
        });
    }

    const recentRuns = (Array.isArray(st.recent_runs) ? st.recent_runs : []).slice(0, 15).map(r => ({
        ...r,
        job_label: r.job_label || resolveJobLabel(r.job_id, cfg),
        status_label_cn: statusLabelCn(r.status),
    }));

    return {
        routines_enabled: Boolean(cfg.routines_enabled),
        agent_name: cfg.agent_name || '观澜',
        has_running: jobs.some(j => j.running),
        jobs,
        recent_runs: recentRuns,
        recent_tool_steps: Array.isArray(recentToolSteps) ? recentToolSteps.slice(0, 20) : [],
    };
}

function createRoutineScheduler({
    root,
    worker,
    dispatchWakeup,
    config = null,
    getCatalystStatus = null,
    runCatalystNow = null,
    asyncResultsDir = null,
    now = Date.now,
    schedule = setTimeout,
    cancel = clearTimeout,
    tickMs = 20000,
    startupDelayMs = 15000,
    onError = () => {},
} = {}) {
    if (!root || typeof worker !== 'function' || typeof dispatchWakeup !== 'function') {
        throw new TypeError('Invalid routine scheduler dependencies.');
    }
    const statePath = path.join(root, STATE_FILE);
    const effAsyncDir = asyncResultsDir || path.resolve(root, '..', '..', 'VCPAsyncResults');
    let curCfg = config && typeof config === 'object' ? { ...config } : readStudioConfig(root);
    let started = false;
    let stopped = false;
    let ticking = false;
    let timer = null;
    const runningJobs = new Set();
    const activeTracks = new Map(); // jobId -> { startedMs, currentStep, steps: [], delegationId }
    const recentToolSteps = [];

    function loadStateSafe() {
        return readStateRegular(statePath);
    }

    function recordRun(jobId, slotKey, status, summary, nowMs, {
        markCompleted = true, delegationId = null, durationSeconds = null, steps = null, startedAt = null, startedMs = null,
    } = {}) {
        const parts = chinaNowParts(nowMs);
        const st = loadStateSafe();
        const entry = {
            at: startedAt || parts.iso,
            updated_at: parts.iso,
            job_id: jobId,
            job_label: resolveJobLabel(jobId, curCfg),
            slot_key: slotKey,
            status,
            summary: String(summary || '').slice(0, 240),
            ...(delegationId ? { delegation_id: delegationId } : {}),
            ...(durationSeconds != null ? { duration_seconds: durationSeconds } : {}),
            ...(startedMs != null ? { started_ms: startedMs } : {}),
            ...(Array.isArray(steps) && steps.length ? { steps: steps.slice(-25) } : {}),
        };
        st.jobs[jobId] = entry;
        // Replace existing in-flight recent_run for same delegationId instead of duplicating
        const prevRuns = Array.isArray(st.recent_runs) ? st.recent_runs : [];
        const filtered = delegationId ? prevRuns.filter(r => r.delegation_id !== delegationId) : prevRuns;
        st.recent_runs = [entry, ...filtered].slice(0, 30);
        if (markCompleted && slotKey) {
            st.completed_slots[slotKey] = { at: parts.iso, status };
        }
        writeStateAtomic(statePath, st, nowMs);
        return entry;
    }

    function startTrack(jobId, nowMs, currentStep = '正在启动…', delegationId = null) {
        activeTracks.set(jobId, { startedMs: nowMs, currentStep, steps: [], delegationId });
    }

    function appendTrackStep(jobId, text, ok, nowMs) {
        const tr = activeTracks.get(jobId);
        if (!tr) return;
        const p = chinaNowParts(nowMs);
        tr.steps.push({ at: p.iso.slice(11, 19), text: String(text || '').slice(0, 120), ok: Boolean(ok) });
        if (tr.steps.length > 25) tr.steps.shift();
    }

    function recordToolStep({ command, symbol = '', phase = 'start', ok = true, durationMs = null } = {}) {
        const cmd = String(command || '').trim();
        if (!cmd || cmd === 'pulse_status') return;
        const nowMs = now();
        const p = chinaNowParts(nowMs);
        const label = COMMAND_CN_LABELS[cmd] || `调用 ${cmd}`;
        const symDisp = symbol ? formatStockDisplay(root, symbol) : '';
        const text = symDisp ? `${label} · ${symDisp}` : label;

        if (phase === 'end') {
            recentToolSteps.unshift({
                at: p.iso.slice(11, 19),
                command: cmd,
                text,
                ok: Boolean(ok),
                duration_ms: durationMs != null ? Math.round(durationMs) : null,
            });
            if (recentToolSteps.length > 20) recentToolSteps.pop();
        }

        const catRunning = Boolean(getCatalystStatus?.()?.running);
        const targetIds = new Set(activeTracks.keys());
        if (catRunning) targetIds.add('catalyst');

        for (const jid of targetIds) {
            if (!activeTracks.has(jid) && jid === 'catalyst') {
                startTrack('catalyst', nowMs, text);
            }
            const tr = activeTracks.get(jid);
            if (!tr) continue;
            if (phase === 'start') {
                tr.currentStep = text;
            } else {
                appendTrackStep(jid, text, ok, nowMs);
                tr.currentStep = `刚完成：${text}`;
            }
        }
    }

    function reconcileAsyncDelegations(nowMs) {
        let st;
        try { st = loadStateSafe(); } catch { return; }
        let changed = false;
        const jobs = st.jobs || {};
        for (const [jobId, info] of Object.entries(jobs)) {
            if (!info || !info.delegation_id) continue;
            if (info.status !== 'running_async' && info.status !== 'delegated') continue;
            const tr = activeTracks.get(jobId);
            const resultFile = path.join(effAsyncDir, `AgentAssistant-${info.delegation_id}.json`);
            const startedMs = Number(info.started_ms || Date.parse(info.at || '') || nowMs);
            const elapsedSec = Math.max(0, Math.round((nowMs - startedMs) / 1000));
            const label = resolveJobLabel(jobId, curCfg);

            if (fs.existsSync(resultFile)) {
                try {
                    const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
                    const steps = tr?.steps || info.steps || [];
                    const parts = chinaNowParts(nowMs);
                    const ok = String(res?.status || '') === 'Succeed';
                    const nextStatus = ok ? 'completed' : 'timeout_or_failed';
                    const msgPreview = String(res?.message || '').replace(/\s+/g, ' ').trim();
                    const isTimeout = /超时|timeout/i.test(msgPreview);
                    const summary = ok
                        ? `${label} 已完成（耗时 ${Math.max(1, Math.round(elapsedSec / 60))} 分钟，执行 ${steps.length} 步工具调用）`
                        : `${label} ${isTimeout ? '通信超时' : '执行失败'}（前 ${steps.length} 步已落盘，耗时 ${Math.max(1, Math.round(elapsedSec / 60))} 分钟）`;
                    const updated = {
                        ...info,
                        status: nextStatus,
                        updated_at: parts.iso,
                        finished_at: parts.iso,
                        duration_seconds: elapsedSec,
                        summary: summary.slice(0, 240),
                        steps: steps.slice(-25),
                    };
                    st.jobs[jobId] = updated;
                    const idx = st.recent_runs.findIndex(r => r.delegation_id === info.delegation_id);
                    if (idx >= 0) st.recent_runs[idx] = updated;
                    else st.recent_runs.unshift(updated);
                    activeTracks.delete(jobId);
                    changed = true;
                    continue;
                } catch { /* still flushing */ }
            }
            if ((nowMs - startedMs) >= ASYNC_TIMEOUT_CEILING_MS) {
                const steps = tr?.steps || info.steps || [];
                const parts = chinaNowParts(nowMs);
                const updated = {
                    ...info,
                    status: 'timeout_or_failed',
                    updated_at: parts.iso,
                    finished_at: parts.iso,
                    duration_seconds: elapsedSec,
                    summary: `${label} 超过 35 分钟未收到终态回执（已记录 ${steps.length} 步工具调用）`,
                    steps: steps.slice(-25),
                };
                st.jobs[jobId] = updated;
                const idx = st.recent_runs.findIndex(r => r.delegation_id === info.delegation_id);
                if (idx >= 0) st.recent_runs[idx] = updated;
                activeTracks.delete(jobId);
                changed = true;
            }
        }
        if (changed) {
            try { writeStateAtomic(statePath, st, nowMs); } catch { /* ignore */ }
        }
    }

    function findCustomRoutine(jobId) {
        const list = Array.isArray(curCfg.custom_routines) ? curCfg.custom_routines : [];
        return list.find(r => r && r.id === jobId) || null;
    }

    async function executeJob(jobId, { slotKey = null, slotLabel = '', manual = false } = {}) {
        if (jobId === 'catalyst') {
            if (typeof runCatalystNow !== 'function') {
                return { status: 'unavailable', reason: 'catalyst_scheduler_not_wired' };
            }
            const nowMs = now();
            startTrack('catalyst', nowMs, '检查今日到期催化与待自评错题…');
            try {
                await runCatalystNow();
                const cs = getCatalystStatus?.() || {};
                const steps = activeTracks.get('catalyst')?.steps || [];
                const last = cs.last_run || { status: 'completed', summary: '晚间静默内务执行完成', duration_seconds: Math.round((now() - nowMs) / 1000) };
                const entry = recordRun('catalyst', slotKey, last.status, last.summary, now(), {
                    markCompleted: false, durationSeconds: last.duration_seconds, steps,
                });
                return { status: 'ok', entry };
            } finally {
                activeTracks.delete('catalyst');
            }
        }

        const customJob = !BUILTIN_SCHED_IDS.has(jobId) ? findCustomRoutine(jobId) : null;
        if (!BUILTIN_SCHED_IDS.has(jobId) && !customJob) {
            return { status: 'rejected', reason: 'unknown_routine_job' };
        }
        if (runningJobs.has(jobId)) return { status: 'rejected', reason: 'job_already_running' };
        const nowMs = now();
        const parts = chinaNowParts(nowMs);
        runningJobs.add(jobId);
        let keepTrackForAsync = false;
        try {
            if (jobId === 'funnel_preheat') {
                startTrack(jobId, nowMs, '检查交易日历并执行纯 Python 漏斗预热…');
                const res = await worker({ op: 'run_funnel_preheat', date: parts.isoDate, force: manual });
                const st = res?.status || 'error';
                const summary = res?.summary || `漏斗预热 ${st}`;
                appendTrackStep(jobId, summary, st !== 'error' && st !== 'failed', now());
                const entry = recordRun(jobId, slotKey, st, summary, now(), {
                    markCompleted: Boolean(slotKey),
                    durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                    steps: activeTracks.get(jobId)?.steps || [],
                });
                return { status: 'ok', entry, detail: res };
            }

            if (jobId === 'blind_eval') {
                startTrack(jobId, nowMs, '预检并封存今日盲评样本包…');
                const prep = await worker({ op: 'prepare_blind_eval', date: parts.isoDate, force: manual });
                if (prep?.status === 'skipped_holiday') {
                    appendTrackStep(jobId, prep.summary || '非交易日跳过', true, now());
                    const entry = recordRun(jobId, slotKey, 'skipped_holiday', prep.summary || '非交易日跳过', now(), {
                        markCompleted: Boolean(slotKey),
                        durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                        steps: activeTracks.get(jobId)?.steps || [],
                    });
                    return { status: 'ok', entry, detail: prep };
                }
                const activeCount = Number(prep?.active_count || 0);
                if (prep?.status !== 'ok' || activeCount <= 0) {
                    const st = prep?.status === 'ok' ? 'skipped_no_samples' : (prep?.status || 'error');
                    const msg = prep?.summary || `盲评预检 ${st}`;
                    appendTrackStep(jobId, msg, prep?.status === 'ok', now());
                    const entry = recordRun(jobId, slotKey, st, msg, now(), {
                        markCompleted: Boolean(slotKey && prep?.status === 'ok'),
                        durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                        steps: activeTracks.get(jobId)?.steps || [],
                    });
                    return { status: prep?.status === 'ok' ? 'ok' : 'error', entry, detail: prep };
                }
                appendTrackStep(jobId, `已准备 ${activeCount} 只脱敏盲包，唤醒干净隔离会话`, true, now());
                const prompt = renderRoutinePrompt(root, 'blind_eval', curCfg, { target_date: parts.isoDate }, { redactSecrets: false });
                const reply = await dispatchWakeup({
                    maid: 'GuanLan内置日程',
                    agent_name: curCfg.agent_name || '观澜',
                    temporary_contact: 'true',
                    prompt,
                });
                const entry = recordRun(
                    jobId, slotKey, 'completed',
                    `${parts.isoDate} 已唤醒干净隔离会话评判 ${activeCount} 只盲包`,
                    now(), {
                        markCompleted: Boolean(slotKey),
                        durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                        steps: activeTracks.get(jobId)?.steps || [],
                    },
                );
                return { status: 'ok', entry, reply };
            }

            if (jobId === 'monthly_review') {
                const targetMonth = parts.prevMonth;
                startTrack(jobId, nowMs, `派发 ${targetMonth} 月度进化复盘…`);
                const prompt = renderRoutinePrompt(root, 'monthly_review', curCfg, {
                    target_date: parts.isoDate,
                    target_month: targetMonth,
                }, { redactSecrets: false });
                const reply = await dispatchWakeup({
                    maid: 'GuanLan内置日程',
                    agent_name: curCfg.agent_name || '观澜',
                    temporary_contact: 'true',
                    task_delegation: 'true',
                    prompt,
                });
                const delId = extractDelegationId(reply);
                if (delId) {
                    keepTrackForAsync = true;
                    const tr = activeTracks.get(jobId);
                    if (tr) { tr.delegationId = delId; tr.currentStep = `后台异步执行中（委托号 ${delId.slice(-8)}）…`; }
                }
                const entry = recordRun(
                    jobId, slotKey, delId ? 'running_async' : 'completed',
                    delId ? `正在后台执行 ${targetMonth} 月度进化复盘` : `已完成 ${targetMonth} 月度进化复盘`,
                    nowMs, {
                        markCompleted: Boolean(slotKey),
                        delegationId: delId,
                        startedAt: parts.iso,
                        startedMs: nowMs,
                        steps: activeTracks.get(jobId)?.steps || [],
                    },
                );
                return { status: 'ok', entry, reply };
            }

            // Custom routine execution
            if (customJob) {
                startTrack(jobId, nowMs, `准备执行「${customJob.name}」…`);
                if (!manual && customJob.schedule_mode === 'trading_day') {
                    const cal = await worker({ op: 'check_trading_day', date: parts.isoDate });
                    if (cal?.verified && !cal?.is_trading_day) {
                        const msg = `${parts.isoDate} 非交易日（${cal.source}），0-Token 跳过`;
                        appendTrackStep(jobId, msg, true, now());
                        const entry = recordRun(jobId, slotKey, 'skipped_holiday', msg, now(), {
                            markCompleted: Boolean(slotKey),
                            durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                            steps: activeTracks.get(jobId)?.steps || [],
                        });
                        return { status: 'ok', entry, detail: cal };
                    }
                }
                const prompt = renderCustomRoutinePrompt(root, customJob, curCfg, { target_date: parts.isoDate }, { redactSecrets: false });
                const isAsync = customJob.execution_mode === 'async_delegation';
                const payload = {
                    maid: 'GuanLan自定义日程',
                    agent_name: curCfg.agent_name || '观澜',
                    temporary_contact: 'true',
                    ...(isAsync ? { task_delegation: 'true' } : {}),
                    prompt,
                };
                const reply = await dispatchWakeup(payload);
                const delId = isAsync ? extractDelegationId(reply) : null;
                if (delId) {
                    keepTrackForAsync = true;
                    const tr = activeTracks.get(jobId);
                    if (tr) { tr.delegationId = delId; tr.currentStep = `后台异步执行中（委托号 ${delId.slice(-8)}）…`; }
                }
                const entry = recordRun(
                    jobId, slotKey, delId ? 'running_async' : 'completed',
                    delId ? `正在后台执行「${customJob.name}」` : `${parts.isoDate} 「${customJob.name}」已执行完毕`,
                    delId ? nowMs : now(),
                    {
                        markCompleted: Boolean(slotKey),
                        delegationId: delId,
                        startedAt: parts.iso,
                        startedMs: nowMs,
                        durationSeconds: delId ? null : Math.max(0, Math.round((now() - nowMs) / 1000)),
                        steps: activeTracks.get(jobId)?.steps || [],
                    },
                );
                return { status: 'ok', entry, reply };
            }

            // patrol_v4 & daily_report check trading day unless manual forced
            startTrack(jobId, nowMs, '核验 A 股交易日历…');
            if (!manual) {
                const cal = await worker({ op: 'check_trading_day', date: parts.isoDate });
                if (cal?.verified && !cal?.is_trading_day) {
                    const msg = `${parts.isoDate} 非交易日（${cal.source}），0-Token 跳过`;
                    appendTrackStep(jobId, msg, true, now());
                    const entry = recordRun(jobId, slotKey, 'skipped_holiday', msg, now(), {
                        markCompleted: Boolean(slotKey),
                        durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                        steps: activeTracks.get(jobId)?.steps || [],
                    });
                    return { status: 'ok', entry, detail: cal };
                }
            }

            if (jobId === 'patrol_v4') {
                const effLabel = slotLabel || parts.hhmm;
                const prompt = renderRoutinePrompt(root, 'patrol_v4', curCfg, {
                    target_date: parts.isoDate,
                    slot_label: effLabel,
                }, { redactSecrets: false });
                appendTrackStep(jobId, `唤醒 ${curCfg.agent_name || '观澜'} 坐镇 ${effLabel} 班次`, true, now());
                const reply = await dispatchWakeup({
                    maid: 'GuanLan内置日程',
                    agent_name: curCfg.agent_name || '观澜',
                    temporary_contact: 'true',
                    prompt,
                });
                const entry = recordRun(
                    jobId, slotKey, 'completed',
                    `${parts.isoDate} ${effLabel} 班次坐镇已完成`,
                    now(), {
                        markCompleted: Boolean(slotKey),
                        durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                        steps: activeTracks.get(jobId)?.steps || [],
                    },
                );
                return { status: 'ok', entry, reply };
            }

            // daily_report
            const prompt = renderRoutinePrompt(root, 'daily_report', curCfg, {
                target_date: parts.isoDate,
            }, { redactSecrets: false });
            const reply = await dispatchWakeup({
                maid: 'GuanLan内置日程',
                agent_name: curCfg.agent_name || '观澜',
                temporary_contact: 'true',
                task_delegation: 'true',
                prompt,
            });
            const delId = extractDelegationId(reply);
            if (delId) {
                keepTrackForAsync = true;
                const tr = activeTracks.get(jobId);
                if (tr) { tr.delegationId = delId; tr.currentStep = `后台异步执行中（委托号 ${delId.slice(-8)}）…`; }
            }
            const entry = recordRun(
                jobId, slotKey, delId ? 'running_async' : 'completed',
                delId ? `${parts.isoDate} 盘后四栏日报正在后台执行` : `${parts.isoDate} 盘后四栏日报已完成`,
                nowMs, {
                    markCompleted: Boolean(slotKey),
                    delegationId: delId,
                    startedAt: parts.iso,
                    startedMs: nowMs,
                    steps: activeTracks.get(jobId)?.steps || [],
                },
            );
            return { status: 'ok', entry, reply };
        } catch (err) {
            try { onError(err); } catch { /* ignore */ }
            const msg = String(err?.message || err || 'routine_failed').slice(0, 180);
            try {
                const entry = recordRun(jobId, slotKey, 'failed', msg, now(), {
                    markCompleted: false,
                    durationSeconds: Math.max(0, Math.round((now() - nowMs) / 1000)),
                    steps: activeTracks.get(jobId)?.steps || [],
                });
                return { status: 'error', reason: msg, entry };
            } catch {
                return { status: 'error', reason: msg };
            }
        } finally {
            runningJobs.delete(jobId);
            if (!keepTrackForAsync) activeTracks.delete(jobId);
        }
    }

    async function runTick() {
        if (stopped || ticking) return;
        ticking = true;
        try {
            const nowMs = now();
            reconcileAsyncDelegations(nowMs);
            if (!curCfg.routines_enabled) return;
            const parts = chinaNowParts(nowMs);
            const st = loadStateSafe();
            const done = st.completed_slots || {};
            const isWeekday = parts.dow >= 1 && parts.dow <= 5;

            if (isWeekday && curCfg.patrol_v4_enabled) {
                const slots = Array.isArray(curCfg.patrol_v4_times) ? curCfg.patrol_v4_times : [];
                for (const hhmm of slots) {
                    const sm = hhmmToMins(hhmm, -1);
                    if (sm < 0) continue;
                    const key = `patrol_v4:${parts.isoDate}:${hhmm}`;
                    if (!done[key] && parts.mins >= sm && parts.mins <= sm + 15) {
                        await executeJob('patrol_v4', { slotKey: key, slotLabel: hhmm });
                    }
                }
            }

            if (isWeekday && curCfg.funnel_preheat_enabled) {
                const sm = hhmmToMins(curCfg.funnel_preheat_time, 20 * 60 + 45);
                const key = `funnel_preheat:${parts.isoDate}`;
                if (!done[key] && parts.mins >= sm && parts.mins <= sm + 18) {
                    await executeJob('funnel_preheat', { slotKey: key });
                }
            }

            if (isWeekday && curCfg.daily_report_enabled) {
                const sm = hhmmToMins(curCfg.daily_report_time, 21 * 60 + 5);
                const key = `daily_report:${parts.isoDate}`;
                if (!done[key] && parts.mins >= sm && parts.mins <= sm + 90) {
                    await executeJob('daily_report', { slotKey: key });
                }
            }

            if (isWeekday && curCfg.blind_eval_enabled) {
                const sm = hhmmToMins(curCfg.blind_eval_time, 21 * 60 + 30);
                const key = `blind_eval:${parts.isoDate}`;
                if (!done[key] && parts.mins >= sm && parts.mins <= sm + 90) {
                    await executeJob('blind_eval', { slotKey: key });
                }
            }

            if (curCfg.monthly_review_enabled && parts.dayOfMonth === Number(curCfg.monthly_review_day || 1)) {
                const sm = hhmmToMins(curCfg.monthly_review_time, 20 * 60);
                const key = `monthly_review:${parts.ym}`;
                if (!done[key] && parts.mins >= sm) {
                    await executeJob('monthly_review', { slotKey: key });
                }
            }

            // Custom user routines
            const customList = Array.isArray(curCfg.custom_routines) ? curCfg.custom_routines : [];
            for (const cr of customList) {
                if (!cr || !cr.enabled) continue;
                let dayMatch = false;
                if (cr.schedule_mode === 'daily') dayMatch = true;
                else if (cr.schedule_mode === 'trading_day') dayMatch = isWeekday;
                else if (cr.schedule_mode === 'weekly') dayMatch = Array.isArray(cr.weekdays) && cr.weekdays.includes(parts.isoDow);
                else if (cr.schedule_mode === 'monthly') dayMatch = parts.dayOfMonth === Number(cr.day_of_month || 1);
                if (!dayMatch) continue;
                const sm = hhmmToMins(cr.time, -1);
                if (sm < 0) continue;
                const key = `${cr.id}:${parts.isoDate}:${cr.time}`;
                const windowEnd = cr.schedule_mode === 'monthly' ? 24 * 60 : sm + 30;
                if (!done[key] && parts.mins >= sm && parts.mins <= windowEnd) {
                    await executeJob(cr.id, { slotKey: key });
                }
            }
        } catch (err) {
            try { onError(err); } catch { /* ignore */ }
        } finally {
            ticking = false;
        }
    }

    function arm(delayMs) {
        if (stopped || !started) return;
        if (timer !== null) cancel(timer);
        timer = schedule(async () => {
            if (stopped) return;
            timer = null;
            await runTick();
            if (!stopped && started) arm(tickMs);
        }, Math.max(100, delayMs));
        timer?.unref?.();
    }

    return {
        start() {
            if (started || stopped) return;
            started = true;
            arm(startupDelayMs);
        },
        stop() {
            if (stopped) return;
            stopped = true;
            if (timer !== null) cancel(timer);
            timer = null;
        },
        runTick,
        reconcileAsyncDelegations,
        recordToolStep,
        async runJobNow(jobId, opts = {}) {
            return executeJob(jobId, { slotKey: null, slotLabel: opts.slotLabel || '', manual: true });
        },
        updateConfig(nextCfg) {
            if (nextCfg && typeof nextCfg === 'object') {
                curCfg = { ...curCfg, ...nextCfg };
            }
        },
        getStatus() {
            const nowMs = now();
            reconcileAsyncDelegations(nowMs);
            return buildRoutineStatusSnapshot(root, curCfg, null, runningJobs, {
                nowMs,
                catalystStatus: typeof getCatalystStatus === 'function' ? getCatalystStatus() : null,
                activeTracks,
                recentToolSteps,
            });
        },
    };
}

module.exports = {
    STATE_FILE,
    COMMAND_CN_LABELS,
    STATUS_CN_MAP,
    statusLabelCn,
    chinaNowParts,
    buildRoutineStatusSnapshot,
    createRoutineScheduler,
};
