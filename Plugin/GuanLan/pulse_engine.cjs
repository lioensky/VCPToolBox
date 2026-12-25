'use strict';

// GuanLan Pulse: adaptive backend-only quote monitor, ~2% buffer zone wakeup,
// step-lock deduplication, single-lane task basket, and deterministic hard-stop fast path.
// Zero auto-trading: real execution belongs to 翔, paper execution belongs to 观澜.
const fs = require('node:fs');
const path = require('node:path');
const { resolveStockName, formatStockDisplay } = require('./studio_store.cjs');

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const ERROR_BACKOFF_MS = Object.freeze([30000, 60000, 120000, 300000]);
const WATCHED_LEDGER_FILES = Object.freeze([
    'positions.json',
    'trades.json',
    'real_exit_plans.jsonl',
    'judgments.jsonl',
    'paper_positions.json',
    'paper_next_day_todos.json',
    'pulse_custom_rules.json',
    'studio_config.json',
]);
const LOCK_FILE = 'pulse_step_locks.json';
const HEARTBEAT_REL = path.join('logs', 'pulse_heartbeat.json');
const MAX_QUOTE_AGE_MS = 180000;
const PULSE_QUOTE_FRESH_MS = 65000;
const ROLLING_WINDOW_MS = 5 * 60 * 1000;
const BENCHMARK_PROBES = Object.freeze(['sh000001', 'sh000300']);
const HOLIDAY_CHECK_COOLDOWN_MS = 10 * 60 * 1000;

function chinaParts(nowMs) {
    const d = new Date(nowMs + CHINA_OFFSET_MS);
    const day = d.getUTCDay(); // 0=Sun..6=Sat
    const isoDate = d.toISOString().slice(0, 10);
    const seconds = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
    return { day, isoDate, seconds, hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

function isPollingWindow(nowMs) {
    const { day, seconds } = chinaParts(nowMs);
    if (day === 0 || day === 6) return false;
    const amStart = 9 * 3600 + 25 * 60;
    const amEnd = 11 * 3600 + 31 * 60;
    const pmStart = 12 * 3600 + 59 * 60;
    const pmEnd = 15 * 3600 + 2 * 60;
    return (seconds >= amStart && seconds <= amEnd) || (seconds >= pmStart && seconds <= pmEnd);
}

function isContinuousWindow(nowMs) {
    const { day, seconds } = chinaParts(nowMs);
    if (day === 0 || day === 6) return false;
    const amStart = 9 * 3600 + 30 * 60;
    const amEnd = 11 * 3600 + 30 * 60 + 30;
    const pmStart = 13 * 3600;
    const pmEnd = 15 * 3600 + 30;
    return (seconds >= amStart && seconds <= amEnd) || (seconds >= pmStart && seconds <= pmEnd);
}

function nextSessionDelayMs(nowMs, holidayClosedDate = null) {
    const parts = chinaParts(nowMs);
    const base = new Date(nowMs + CHINA_OFFSET_MS);
    const setTarget = (dayOffset, h, m) => {
        const t = new Date(base.getTime());
        t.setUTCDate(t.getUTCDate() + dayOffset);
        t.setUTCHours(h, m, 0, 0);
        return t;
    };

    const isHolidayToday = holidayClosedDate === parts.isoDate;
    if (!isHolidayToday && parts.day >= 1 && parts.day <= 5) {
        if (parts.seconds < 9 * 3600 + 25 * 60) {
            return Math.max(1000, setTarget(0, 9, 25).getTime() - base.getTime());
        }
        if (parts.seconds > 11 * 3600 + 31 * 60 && parts.seconds < 12 * 3600 + 59 * 60) {
            return Math.max(1000, setTarget(0, 12, 59).getTime() - base.getTime());
        }
    }
    let offset = 1;
    while (offset <= 7) {
        const cand = setTarget(offset, 9, 25);
        const dow = cand.getUTCDay();
        if (dow >= 1 && dow <= 5) {
            return Math.max(1000, cand.getTime() - base.getTime());
        }
        offset += 1;
    }
    return 3600 * 1000;
}

function parseQuoteEpochMs(timestamp) {
    if (typeof timestamp !== 'string' || !timestamp.trim()) return { date: null, epochMs: null };
    const s = timestamp.trim();
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(s);
    if (!m) return { date: null, epochMs: null };
    const epochMs = Date.parse(`${m[1]}T${m[2]}+08:00`);
    return Number.isFinite(epochMs) ? { date: m[1], epochMs } : { date: m[1], epochMs: null };
}

function finitePos(val) {
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
}

function atomicWriteJson(filePath, data) {
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmp, filePath);
    } catch { /* non-fatal diagnostic/lock write */ }
}

function createWakeupGate() {
    let busy = false;
    const waiters = [];
    async function runExclusive(fn) {
        while (busy) {
            await new Promise(resolve => waiters.push(resolve));
        }
        busy = true;
        try {
            return await fn();
        } finally {
            busy = false;
            const next = waiters.shift();
            if (next) next();
        }
    }
    return {
        isBusy: () => busy,
        runExclusive,
    };
}

function buildPulseWakeupPrompt(events, chinaTimeLabel, agentName = 'Agent') {
    const lines = [
        `【内部静默提醒｜GuanLan Pulse 盘中异动预研｜${chinaTimeLabel}】`,
        '这是后台脉冲引擎的内部工作提醒，不是用户交易指令。',
        '纪律：',
        '- 实盘备战区/目标/结构/买点仅做内部预研（核公告、资金流、大盘强弱、计划口径）；若无必要变更请静默留档，严禁为了“响应”硬发骚扰通知；只有真正触及正式计划线位或需要用户决策时才按授权渠道提醒。',
        `- 模拟盘 \`GL-JCL\` 及结构化待办由${agentName || 'Agent'}亲自复核并执行（如需买卖/调参，请使用原 \`suggested_request_id\` 串行调用 \`paper_buy\`/\`paper_sell\`/\`paper_update\`，成交后调用 \`paper_todo(action="mark")\` 销账）。`,
        `- 持仓退出闭环：凡涉及实盘/模拟盘持仓触及目标、结构位、止损或急跌分诊（尤其附有 \`exit_event_id\` 时），复核后请调用 \`exit_lifecycle(action="assess")\` 落账结论（包括 \`hold\` 续持或 \`needs_evidence\` 待补证），让“不卖的决定”同样留痕。`,
        '',
        '本波合并事件（共 ' + events.length + ' 项）：',
    ];
    events.forEach((ev, idx) => {
        const stepTag = ev.step >= 3 ? '恶化/进阶' : (ev.step === 2 ? '真撞线' : '备战区');
        const extra = [];
        if (ev.refPrice != null) extra.push(`参考线=${ev.refPrice}`);
        if (ev.distancePct != null) extra.push(`距线=${ev.distancePct.toFixed(2)}%`);
        if (ev.todoId) extra.push(`todo_id=${ev.todoId}`);
        if (ev.suggestedRequestId) extra.push(`suggested_request_id=${ev.suggestedRequestId}`);
        if (ev.planVersion != null) extra.push(`plan_v=${ev.planVersion}`);
        if (ev.confirmation) extra.push(`conf=${ev.confirmation}`);
        if (ev.conditions) extra.push(`条件=${String(ev.conditions).slice(0, 80)}`);
        if (ev.tPlusOneLocked) extra.push('T+1当日锁定');
        if (ev.exitEventId) extra.push(`exit_event_id=${ev.exitEventId}`);
        lines.push(`${idx + 1}. [${ev.domain}/${stepTag}] ${ev.name || ev.symbol}(${ev.symbol}) · ${ev.summary} · 现价=${ev.price}${extra.length ? ' · ' + extra.join(' · ') : ''}`);
    });
    return lines.join('\n');
}

function createPulseEngine({
    root,
    worker,
    fetchQuotes,
    dispatchWakeup,
    sendChannel = null,
    wakeupGate = createWakeupGate(),
    agentName = '观澜',
    calmSeconds = 60,
    fastSeconds = 25,
    bufferPct = 2.2,
    fastEnterPct = 3.8,
    hardStopPushEnabled = true,
    promptTemplate = null,
    enabled = true,
    microBufferMs = 6000,
    startupDelayMs = 5000,
    persistState = true,
    now = Date.now,
    schedule = setTimeout,
    cancel = clearTimeout,
    onError = () => {},
} = {}) {
    if (typeof worker !== 'function' || typeof fetchQuotes !== 'function' || typeof dispatchWakeup !== 'function') {
        throw new TypeError('Invalid Pulse engine dependencies.');
    }

    let curAgentName = agentName || '观澜';
    let curEnabled = enabled !== false;
    let curHardStopPushEnabled = hardStopPushEnabled === true;
    let curPromptTemplate = typeof promptTemplate === 'string' && promptTemplate.trim() ? promptTemplate : null;
    let calmMs = Math.max(15000, Math.floor(Number(calmSeconds) || 60) * 1000);
    let fastMs = Math.max(10000, Math.floor(Number(fastSeconds) || 25) * 1000);
    let bufPct = Math.max(0.3, Math.min(15, Number(bufferPct) || 2.2));
    let fastPct = Math.max(bufPct, Math.min(20, Number(fastEnterPct) || 3.8));
    const lockPath = path.join(root, LOCK_FILE);
    const heartbeatPath = path.join(root, HEARTBEAT_REL);

    let started = false;
    let stopped = false;
    let ticking = false;
    let timer = null;
    let timerGen = 0;
    let flushTimer = null;
    let flushing = false;
    let errorCount = 0;
    let tickCount = 0;

    let cachedSig = null;
    let targets = null;
    let holidayClosedDate = null;
    let holidayCheckDate = null;
    let holidayCheckAtMs = 0;
    let holidayCheckResult = null;
    let staleQuoteStreak = 0;
    let latestQuotes = {};
    let latestQuotesAtMs = 0;

    const rollingHistory = new Map(); // symbol -> [{ ms, price }]
    const basket = new Map(); // lockKey -> event
    const inflightMap = new Map(); // lockKey -> event (in-flight dispatch, uncommitted)
    let inflightBatch = [];
    let stepLocks = { date: null, entries: {}, pending_basket: [], inflight_batch: [] };

    const status = {
        enabled: curEnabled,
        agent_name: curAgentName,
        mode: curEnabled ? 'sleep' : 'disabled',
        reason: curEnabled ? 'initializing' : 'studio_paused',
        interval_seconds: Math.round(calmMs / 1000),
        calm_seconds: Math.round(calmMs / 1000),
        fast_seconds: Math.round(fastMs / 1000),
        buffer_pct: bufPct,
        fast_enter_pct: fastPct,
        hard_stop_push_enabled: curHardStopPushEnabled,
        last_tick_at: null,
        last_quote_at: null,
        last_quote_count: 0,
        min_key_distance_pct: null,
        nearest_symbol: null,
        error_count: 0,
        last_error: null,
        watched_counts: { real: 0, entry: 0, paper: 0, todos: 0, custom: 0, symbols: 0 },
        recent_wakeups: [],
        recent_hard_stops: [],
    };

    function mergeRecoveredItem(ev) {
        if (!ev || typeof ev !== 'object' || typeof ev.lockKey !== 'string' || !ev.lockKey) return;
        const cur = basket.get(ev.lockKey);
        if (!cur || (Number(ev.step) || 0) >= (Number(cur.step) || 0)) {
            basket.set(ev.lockKey, { ...ev });
        }
    }

    function loadStepLocks(todayIso) {
        if (stepLocks.date === todayIso) return;
        if (persistState) {
            try {
                const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
                if (raw && raw.date === todayIso && raw.entries && typeof raw.entries === 'object') {
                    const recPending = Array.isArray(raw.pending_basket) ? raw.pending_basket : [];
                    const recInflight = Array.isArray(raw.inflight_batch) ? raw.inflight_batch : [];
                    stepLocks = { date: todayIso, entries: { ...raw.entries }, pending_basket: [], inflight_batch: [] };
                    for (const ev of recInflight) mergeRecoveredItem(ev);
                    for (const ev of recPending) mergeRecoveredItem(ev);
                    if (basket.size > 0) {
                        stepLocks.pending_basket = [...basket.values()];
                        if (started) scheduleFlush(0);
                    }
                    return;
                }
            } catch { /* missing or corrupt -> reset cleanly */ }
        }
        stepLocks = { date: todayIso, entries: {}, pending_basket: [], inflight_batch: [] };
    }

    function saveStepLocks(pendingOverride = null, inflightOverride = null) {
        if (!persistState) return;
        const payload = {
            date: stepLocks.date,
            entries: stepLocks.entries,
            pending_basket: pendingOverride !== null ? pendingOverride : [...basket.values()],
            inflight_batch: inflightOverride !== null ? inflightOverride : inflightBatch,
        };
        stepLocks.pending_basket = payload.pending_basket;
        stepLocks.inflight_batch = payload.inflight_batch;
        atomicWriteJson(lockPath, payload);
    }

    function persistHeartbeat() {
        if (!persistState) return;
        atomicWriteJson(heartbeatPath, getStatus());
    }

    function readLedgerSignature(todayIso) {
        const parts = WATCHED_LEDGER_FILES.map(name => {
            try {
                const st = fs.statSync(path.join(root, name));
                return `${st.size}:${Math.trunc(st.mtimeMs)}`;
            } catch {
                return '-';
            }
        });
        return `${todayIso}|${parts.join('|')}`;
    }

    function invalidateTargets() {
        cachedSig = null;
        targets = null;
    }

    async function isVerifiedHolidayClosed(todayIso, nowMs) {
        const ymd = todayIso.replace(/-/g, '');
        try {
            const calPath = path.join(root, 'logs', 'trade_cal_cache.json');
            if (fs.existsSync(calPath)) {
                const raw = JSON.parse(fs.readFileSync(calPath, 'utf8'));
                const rec = raw && typeof raw === 'object' ? raw[ymd] : null;
                if (rec && typeof rec.is_open === 'boolean') {
                    return rec.is_open === false;
                }
            }
        } catch { /* fall through to worker check */ }

        if (holidayCheckDate === todayIso && (nowMs - holidayCheckAtMs) < HOLIDAY_CHECK_COOLDOWN_MS) {
            return holidayCheckResult === true;
        }
        holidayCheckDate = todayIso;
        holidayCheckAtMs = nowMs;
        try {
            const cal = await worker({ op: 'check_trading_day', date: todayIso });
            const verifiedClosed = Boolean(
                cal && cal.status === 'ok' && cal.verified === true && cal.is_trading_day === false
            );
            holidayCheckResult = verifiedClosed;
            return verifiedClosed;
        } catch {
            holidayCheckResult = false;
            return false;
        }
    }

    async function ensureTargets(todayIso) {
        const sig = readLedgerSignature(todayIso);
        if (targets && cachedSig === sig) return targets;
        const reply = await worker({ op: 'load_targets', plan_monitor_enabled: true });
        if (reply && reply.status === 'ok') {
            targets = reply;
            cachedSig = sig;
            status.watched_counts = {
                real: (reply.real_positions || []).length,
                entry: (reply.entry_watch || []).length,
                paper: (reply.paper_positions || []).length,
                todos: (reply.paper_todos || []).length,
                custom: (reply.custom_rules || []).length,
                symbols: (reply.symbols || []).length,
            };
        }
        return targets;
    }

    function latestObservedStep(lockKey) {
        const entryVal = Object.prototype.hasOwnProperty.call(stepLocks.entries, lockKey) ? stepLocks.entries[lockKey] : null;
        const candidates = [entryVal, basket.get(lockKey), inflightMap.get(lockKey)];
        let best = null;
        for (const c of candidates) {
            if (!c) continue;
            if (!best || (Number(c.step) || 0) >= (Number(best.step) || 0)) {
                best = { step: Number(c.step) || 0, lastPrice: c.lastPrice ?? c.price };
            }
        }
        return best;
    }

    function evaluateStep(lockKey, step, price, direction) {
        // direction: 'down' (lower price is worse) or 'up' (higher price advances/exceeds)
        const prev = latestObservedStep(lockKey);
        if (!prev) return { fire: true, step };
        if (step > prev.step) return { fire: true, step };
        if (step < prev.step) return { fire: false, step };
        // Same step: unlock step >= 2 only on >1% adverse deterioration (or >1.2% target pullback)
        if (step >= 2 && finitePos(prev.lastPrice) && finitePos(price)) {
            if (direction === 'down' && (prev.lastPrice - price) / prev.lastPrice > 0.01) {
                return { fire: true, step: prev.step + 1 };
            }
            if (direction === 'up' && (price - prev.lastPrice) / prev.lastPrice > 0.012) {
                return { fire: true, step: prev.step + 1 };
            }
        }
        return { fire: false, step };
    }

    function commitStep(lockKey, step, price, nowIso) {
        stepLocks.entries[lockKey] = { step, lastPrice: price, updatedAt: nowIso };
    }

    function enqueueEvent(ev, nowIso) {
        const existing = basket.get(ev.lockKey);
        if (!existing || ev.step >= existing.step) {
            basket.set(ev.lockKey, { ...ev, enqueuedAt: nowIso });
        }
        // Commit stepLocks.entries ONLY after dispatchWakeup succeeds (EXIT-T18 crash safety).
        saveStepLocks();
        scheduleFlush();
    }

    function scheduleFlush(delayMs = microBufferMs) {
        if (stopped || flushing || flushTimer !== null || basket.size === 0) return;
        flushTimer = schedule(() => {
            flushTimer = null;
            void flushBasket();
        }, Math.max(0, delayMs));
        flushTimer?.unref?.();
    }

    function finalizeReviewedSummary(text) {
        return String(text || '').replace(/（(?:待复核|待尾盘核判|请[^）]*?(?:复核|处置|下单|执行)[^）]*?)）/g, '（已复核）');
    }

    function extractWakeupConclusion(reply) {
        let raw = '';
        if (typeof reply === 'string') {
            raw = reply;
        } else if (reply && typeof reply === 'object') {
            if (Array.isArray(reply.content) && typeof reply.content[0]?.text === 'string') {
                raw = reply.content[0].text;
            } else if (typeof reply.result === 'string') {
                raw = reply.result;
            } else if (typeof reply.text === 'string') {
                raw = reply.text;
            }
        }
        if (!raw) return null;
        const cleaned = raw
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/<<<[\s\S]*?>>>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!cleaned) return null;
        return cleaned.length > 120 ? (cleaned.slice(0, 120) + '…') : cleaned;
    }

    function detectLedgerAssessmentRecorded(reply) {
        const raw = typeof reply === 'string' ? reply : JSON.stringify(reply || '');
        // Require an actual committed assessment_id token (prevents negative prose like "无 assessment_id" fooling status!).
        return /\bexasm\.[0-9a-f]{16}\b/i.test(raw);
    }

    async function flushBasket() {
        if (stopped || flushing || basket.size === 0) return;
        flushing = true;
        try {
            await wakeupGate.runExclusive(async () => {
                if (stopped || basket.size === 0) return;
                const batch = [...basket.values()];
                basket.clear();
                inflightBatch = batch;
                inflightMap.clear();
                for (const ev of batch) inflightMap.set(ev.lockKey, ev);
                saveStepLocks([], inflightBatch);
                const nowMs = now();
                const nowIso = new Date(nowMs).toISOString();
                // Soft-persist step>=2 holding exit events into exit_lifecycle.jsonl (never delays hard-stop fast path).
                for (const ev of batch) {
                    if ((ev.domain === 'real' || ev.domain === 'paper') && Number(ev.step) >= 2) {
                        try {
                            const rec = await worker({ op: 'record_exit_event', event: ev, observed_at: nowIso });
                            if (rec && rec.event_id) ev.exitEventId = rec.event_id;
                        } catch { /* non-fatal; never block wakeup */ }
                    }
                }
                const chinaLabel = new Date(nowMs + CHINA_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
                let relevantLessonsText = '（暂无额外置顶准则）';
                try {
                    const firstSym = batch.find(e => e.symbol && /^[0-9]{6}$/.test(e.symbol))?.symbol || null;
                    const { recallActiveLessonsLocal } = require('./studio_store.cjs');
                    const lsnItems = recallActiveLessonsLocal(root, {
                        symbol: firstSym,
                        scenario: batch.some(e => e.domain === 'entry') ? 'entry' : 'hold_vs_exit',
                        limit: 3,
                    });
                    if (lsnItems.length) {
                        relevantLessonsText = lsnItems.map((l, i) => `${i + 1}. [${l.title}] ${l.rule_summary}`).join('\n');
                    }
                } catch { /* non-fatal */ }
                const eventLines = batch.map((ev, idx) => {
                    const stepTag = ev.step >= 3 ? '恶化/进阶' : (ev.step === 2 ? '真撞线' : '备战区');
                    const extra = [];
                    if (ev.refPrice != null) extra.push(`参考线=${ev.refPrice}`);
                    if (ev.distancePct != null) extra.push(`距线=${Number(ev.distancePct).toFixed(2)}%`);
                    if (ev.todoId) extra.push(`todo_id=${ev.todoId}`);
                    if (ev.suggestedRequestId) extra.push(`suggested_request_id=${ev.suggestedRequestId}`);
                    if (ev.planVersion != null) extra.push(`plan_v=${ev.planVersion}`);
                    if (ev.confirmation) extra.push(`conf=${ev.confirmation}`);
                    if (ev.noteForAgent) extra.push(`交代=${String(ev.noteForAgent).slice(0, 120)}`);
                    if (ev.conditions) extra.push(`条件=${String(ev.conditions).slice(0, 80)}`);
                    if (ev.tPlusOneLocked) extra.push('T+1当日锁定');
                    if (ev.exitEventId) extra.push(`exit_event_id=${ev.exitEventId}`);
                    return `${idx + 1}. [${ev.domain}/${stepTag}] ${ev.name || ev.symbol}(${ev.symbol}) · ${ev.summary} · 现价=${ev.price}${extra.length ? ' · ' + extra.join(' · ') : ''}`;
                }).join('\n');
                let prompt;
                if (curPromptTemplate) {
                    const { renderPromptTemplate } = require('./studio_store.cjs');
                    prompt = renderPromptTemplate(curPromptTemplate, {
                        agent_name: curAgentName,
                        time: chinaLabel,
                        events_count: batch.length,
                        events_list: eventLines,
                        relevant_lessons: relevantLessonsText,
                    }, 'pulse');
                } else {
                    prompt = buildPulseWakeupPrompt(batch, chinaLabel, curAgentName)
                        + (relevantLessonsText !== '（暂无额外置顶准则）' ? `\n\n决策前必看准则：\n${relevantLessonsText}` : '');
                }
                try {
                    const reply = await dispatchWakeup({
                        maid: 'GuanLan脉冲调度台',
                        agent_name: curAgentName,
                        temporary_contact: true,
                        prompt,
                    });
                    const completedIso = new Date(now()).toISOString();
                    for (const ev of batch) {
                        commitStep(ev.lockKey, ev.step, ev.price, completedIso);
                        if (ev.customRuleId) {
                            try {
                                await worker({ op: 'mark_custom_rule_triggered', rule_id: ev.customRuleId });
                                invalidateTargets();
                            } catch { /* non-fatal */ }
                        }
                    }
                    inflightBatch = [];
                    inflightMap.clear();
                    saveStepLocks(null, []);
                    const triggerSummary = batch.slice(0, 3).map(e => {
                        const disp = formatStockDisplay(root, e.symbol, e.name);
                        return `${disp || e.symbol} ${finalizeReviewedSummary(e.summary)}`;
                    }).join('；');
                    const conclusion = extractWakeupConclusion(reply);
                    const ledgerRecorded = detectLedgerAssessmentRecorded(reply);
                    status.recent_wakeups = [
                        {
                            at: nowIso,
                            count: batch.length,
                            status: 'reviewed',
                            transport_status: 'replied',
                            ledger_assessment_status: ledgerRecorded ? 'recorded' : 'transport_only_pending_ledger',
                            summary: triggerSummary,
                            conclusion,
                            ok: true,
                        },
                        ...status.recent_wakeups,
                    ].slice(0, 10);
                } catch (err) {
                    // Do NOT commit stepLocks.entries and do NOT re-push into memory basket (prevents 0ms tight loop).
                    // Persist failed batch in disk pending_basket so restart/recovery never loses it (EXIT-T18).
                    const failedBatch = batch.map(ev => ({ ...ev }));
                    inflightBatch = [];
                    inflightMap.clear();
                    const mergedFail = new Map();
                    for (const ev of [...failedBatch, ...basket.values()]) {
                        const prevF = mergedFail.get(ev.lockKey);
                        if (!prevF || (Number(ev.step) || 0) >= (Number(prevF.step) || 0)) mergedFail.set(ev.lockKey, ev);
                    }
                    saveStepLocks([...mergedFail.values()].slice(-64), []);
                    status.recent_wakeups = [
                        {
                            at: nowIso,
                            count: batch.length,
                            status: 'failed',
                            transport_status: 'failed',
                            ledger_assessment_status: 'not_recorded',
                            summary: `未完成复核（唤醒失败: ${String(err?.message || err).slice(0, 80)}）`,
                            conclusion: null,
                            ok: false,
                        },
                        ...status.recent_wakeups,
                    ].slice(0, 10);
                    try { onError(err); } catch { /* ignore */ }
                }
            });
            persistHeartbeat();
        } finally {
            flushing = false;
            if (!stopped && basket.size > 0) {
                scheduleFlush(0);
            }
        }
    }

    async function runHardStopFastPath(pos, price, quoteTimestamp, quoteSource) {
        if (hardStopPushEnabled !== true || typeof sendChannel !== 'function') return;
        const lockKey = `real_hard_stop_push|${pos.symbol}`;
        const decision = evaluateStep(lockKey, 2, price, 'down');
        if (!decision.fire) return;
        try {
            const res = await worker({
                op: 'reserve_hard_stop',
                symbol: pos.symbol,
                price,
                quote_timestamp: quoteTimestamp,
                quote_source: quoteSource || 'sina_direct',
                plan_monitor_enabled: true,
                channels: ['email', 'wecom'],
            });
            if (!res || res.status !== 'ok' || !res.messages) return;
            const sentSummary = {};
            for (const ch of ['email', 'wecom']) {
                const r = res.reservations?.[ch];
                if (!r || r.status !== 'reserved') {
                    sentSummary[ch] = r?.status || 'skipped';
                    continue;
                }
                let outcome = 'unknown';
                try {
                    if (ch === 'email') {
                        await sendChannel('SmtpMailer', {
                            command: 'SendEmail',
                            subject: res.messages.subject,
                            body: res.messages.email_body,
                            senderName: agentName,
                            priority: 'high',
                        });
                    } else {
                        await sendChannel('WeComBridge', {
                            command: 'PushMessage',
                            agent: agentName,
                            message: res.messages.wecom_message,
                        });
                    }
                    outcome = 'delivered';
                } catch (sendErr) {
                    outcome = /timeout|ETIMEDOUT|ECONNRESET|524/i.test(String(sendErr?.message || '')) ? 'unknown' : 'failed';
                    try { onError(sendErr); } catch { /* ignore */ }
                }
                sentSummary[ch] = outcome;
                await worker({
                    op: 'ack_hard_stop',
                    channel: ch,
                    attempt_id: r.attempt_id,
                    outcome,
                    symbol: pos.symbol,
                    plan_monitor_enabled: true,
                });
            }
            const nowIso = new Date(now()).toISOString();
            commitStep(lockKey, decision.step, price, nowIso);
            saveStepLocks();
            status.recent_hard_stops = [
                {
                    at: nowIso,
                    symbol: pos.symbol,
                    price,
                    stop_loss: pos.stop_loss,
                    channels: sentSummary,
                },
                ...status.recent_hard_stops,
            ].slice(0, 5);
            persistHeartbeat();
        } catch (err) {
            try { onError(err); } catch { /* ignore */ }
        }
    }

    function updateRollingMove(symbol, price, nowMs, name, domain, nowIso) {
        let hist = rollingHistory.get(symbol);
        if (!hist) {
            hist = [];
            rollingHistory.set(symbol, hist);
        }
        hist.push({ ms: nowMs, price });
        while (hist.length && nowMs - hist[0].ms > ROLLING_WINDOW_MS) {
            hist.shift();
        }
        if (hist.length < 2) return;
        const first = hist[0].price;
        if (!finitePos(first)) return;
        const pct = ((price - first) / first) * 100;
        if (pct <= -2.2) {
            const step = pct <= -3.8 ? 2 : 1;
            const lk = `${domain}|${symbol}|sudden_drop`;
            const d = evaluateStep(lk, step, price, 'down');
            if (d.fire) {
                enqueueEvent({
                    lockKey: lk,
                    step: d.step,
                    domain,
                    symbol,
                    name,
                    price,
                    distancePct: pct,
                    summary: `5分钟急跌 ${pct.toFixed(2)}% 内部分诊`,
                }, nowIso);
            }
        } else if (pct >= 2.5) {
            const step = pct >= 4.0 ? 2 : 1;
            const lk = `${domain}|${symbol}|sudden_spike`;
            const d = evaluateStep(lk, step, price, 'up');
            if (d.fire) {
                enqueueEvent({
                    lockKey: lk,
                    step: d.step,
                    domain,
                    symbol,
                    name,
                    price,
                    distancePct: pct,
                    summary: `5分钟急拉 +${pct.toFixed(2)}% 内部分诊`,
                }, nowIso);
            }
        }
    }

    function trackDistance(minState, pct, symbol) {
        if (!Number.isFinite(pct) || pct < 0) return;
        if (minState.pct === null || pct < minState.pct) {
            minState.pct = pct;
            minState.symbol = symbol;
        }
    }

    async function tick() {
        if (stopped || !started || ticking) return;
        ticking = true;
        let nextDelay = calmMs;
        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        const parts = chinaParts(nowMs);
        status.last_tick_at = nowIso;

        try {
            if (!curEnabled) {
                status.enabled = false;
                status.mode = 'disabled';
                status.reason = 'studio_paused';
                status.interval_seconds = 0;
                nextDelay = 15000;
                persistHeartbeat();
                return;
            }
            status.enabled = true;
            if (!isPollingWindow(nowMs) || holidayClosedDate === parts.isoDate) {
                status.mode = 'sleep';
                status.reason = holidayClosedDate === parts.isoDate ? 'holiday_closed' : 'non_trading_hours';
                status.interval_seconds = 0;
                status.min_key_distance_pct = null;
                status.nearest_symbol = null;
                nextDelay = nextSessionDelayMs(nowMs, holidayClosedDate);
                persistHeartbeat();
                return;
            }

            loadStepLocks(parts.isoDate);
            const snap = await ensureTargets(parts.isoDate);
            if (!snap || snap.status !== 'ok') {
                throw new Error(snap?.reason || 'pulse_targets_unavailable');
            }
            const symbols = Array.isArray(snap.symbols) ? snap.symbols : [];
            if (!symbols.length) {
                errorCount = 0;
                status.mode = 'calm';
                status.reason = 'no_watched_symbols';
                status.interval_seconds = Math.round(calmMs / 1000);
                status.last_quote_count = 0;
                status.min_key_distance_pct = null;
                status.nearest_symbol = null;
                nextDelay = calmMs;
                persistHeartbeat();
                return;
            }

            const fetchList = [...new Set([...symbols, ...BENCHMARK_PROBES])];
            const quotes = await fetchQuotes(fetchList);
            if (!quotes || typeof quotes !== 'object') {
                throw new Error('quote_fetch_failed');
            }
            const freshQuotes = {};
            let validWatchedCount = 0;
            let todayWatchedCount = 0;
            let freshWatchedCount = 0;
            let pastWatchedCount = 0;
            for (const sym of symbols) {
                const q = quotes[sym];
                const price = finitePos(q?.price);
                if (!price) continue;
                validWatchedCount += 1;
                freshQuotes[sym] = q;
                const parsed = parseQuoteEpochMs(q.timestamp);
                if (parsed.date === parts.isoDate) {
                    todayWatchedCount += 1;
                    if (parsed.epochMs === null || Math.abs(nowMs - parsed.epochMs) <= MAX_QUOTE_AGE_MS) {
                        freshWatchedCount += 1;
                    }
                } else if (parsed.date && parsed.date < parts.isoDate) {
                    pastWatchedCount += 1;
                }
            }
            let todayIndexCount = 0;
            for (const idxCode of BENCHMARK_PROBES) {
                const iq = quotes[idxCode];
                if (!finitePos(iq?.price)) continue;
                const parsed = parseQuoteEpochMs(iq.timestamp);
                if (parsed.date === parts.isoDate) todayIndexCount += 1;
            }
            if (validWatchedCount === 0) {
                throw new Error('empty_quote_response');
            }

            if (todayWatchedCount > 0) {
                latestQuotes = freshQuotes;
                latestQuotesAtMs = nowMs;
                status.last_quote_at = nowIso;
            }
            status.last_quote_count = validWatchedCount;
            errorCount = 0;
            status.error_count = 0;
            status.last_error = null;

            const inContinuous = isContinuousWindow(nowMs);
            let watchedSuspendedOrStale = false;
            // Distinguish verified holiday vs transient stale quote source vs suspended watched symbols after 09:32 CST.
            if (parts.seconds >= 9 * 3600 + 32 * 60 && todayWatchedCount === 0) {
                if (todayIndexCount > 0) {
                    // Market indices are live today; watched symbols are likely suspended or individually stale.
                    staleQuoteStreak = 0;
                    watchedSuspendedOrStale = true;
                } else if (pastWatchedCount > 0) {
                    const verifiedHoliday = await isVerifiedHolidayClosed(parts.isoDate, nowMs);
                    if (verifiedHoliday) {
                        holidayClosedDate = parts.isoDate;
                        staleQuoteStreak = 0;
                        status.mode = 'sleep';
                        status.reason = 'holiday_closed';
                        status.interval_seconds = 0;
                        nextDelay = nextSessionDelayMs(nowMs, holidayClosedDate);
                        persistHeartbeat();
                        return;
                    }
                    staleQuoteStreak += 1;
                    status.mode = 'degraded';
                    status.reason = 'quote_source_stale';
                    nextDelay = ERROR_BACKOFF_MS[Math.min(staleQuoteStreak - 1, ERROR_BACKOFF_MS.length - 1)];
                    status.interval_seconds = Math.round(nextDelay / 1000);
                    persistHeartbeat();
                    return;
                }
            } else if (todayWatchedCount > 0 && freshWatchedCount === 0 && inContinuous) {
                staleQuoteStreak += 1;
                status.mode = 'degraded';
                status.reason = 'quote_delayed';
                nextDelay = Math.min(calmMs, 30000);
                status.interval_seconds = Math.round(nextDelay / 1000);
                persistHeartbeat();
                return;
            } else {
                staleQuoteStreak = 0;
            }

            const minState = { pct: null, symbol: null };
            const hardStopsToPush = [];

            const usableQuote = sym => {
                const q = freshQuotes[sym];
                if (!q) return null;
                const price = finitePos(q.price);
                if (!price) return null;
                const parsed = parseQuoteEpochMs(q.timestamp);
                if (parsed.date !== parts.isoDate) return null;
                if (parsed.epochMs !== null && Math.abs(nowMs - parsed.epochMs) > MAX_QUOTE_AGE_MS) return null;
                return { price, timestamp: q.timestamp, source: q.source || 'sina_direct' };
            };

            // 1. Real holdings
            for (const pos of snap.real_positions || []) {
                const posName = resolveStockName(root, pos.symbol, pos.name) || pos.symbol;
                const q = usableQuote(pos.symbol);
                if (!q) continue;
                const { price } = q;
                const stop = finitePos(pos.stop_loss);
                const target = finitePos(pos.target);
                const struct = finitePos(pos.structure_price);
                if (stop) {
                    const dist = ((price - stop) / stop) * 100;
                    trackDistance(minState, Math.max(0, dist), pos.symbol);
                    if (inContinuous) {
                        if (price <= stop) {
                            if (pos.confirmation !== 'close') {
                                hardStopsToPush.push({ pos, q });
                            }
                            const lk = `real|${pos.symbol}|hard_stop`;
                            const d = evaluateStep(lk, 2, price, 'down');
                            if (d.fire) {
                                enqueueEvent({
                                    lockKey: lk, step: d.step, domain: 'real',
                                    symbol: pos.symbol, name: posName, price,
                                    refPrice: stop, distancePct: dist,
                                    planVersion: pos.plan_version, confirmation: pos.confirmation,
                                    summary: pos.confirmation === 'close' ? '触及收盘确认硬止损线（待尾盘核判）' : '跌破盘中硬止损线（快通道已启动）',
                                }, nowIso);
                            }
                        } else if (dist <= bufPct) {
                            const lk = `real|${pos.symbol}|hard_stop`;
                            const d = evaluateStep(lk, 1, price, 'down');
                            if (d.fire) {
                                enqueueEvent({
                                    lockKey: lk, step: d.step, domain: 'real',
                                    symbol: pos.symbol, name: posName, price,
                                    refPrice: stop, distancePct: dist,
                                    planVersion: pos.plan_version, confirmation: pos.confirmation,
                                    summary: `逼近硬止损备战区（距止损 ${dist.toFixed(2)}%）`,
                                }, nowIso);
                            }
                        }
                    }
                }
                if (target) {
                    const distToTarget = ((target - price) / target) * 100;
                    trackDistance(minState, Math.max(0, distToTarget), pos.symbol);
                    if (inContinuous) {
                        if (price >= target) {
                            const lk = `real|${pos.symbol}|target`;
                            const d = evaluateStep(lk, 2, price, 'up');
                            if (d.fire) {
                                enqueueEvent({
                                    lockKey: lk, step: d.step, domain: 'real',
                                    symbol: pos.symbol, name: posName, price,
                                    refPrice: target, distancePct: -distToTarget,
                                    planVersion: pos.plan_version, confirmation: pos.confirmation,
                                    summary: '触及计划目标位（待复核）',
                                }, nowIso);
                            }
                        } else if (distToTarget <= bufPct) {
                            const lk = `real|${pos.symbol}|target`;
                            const d = evaluateStep(lk, 1, price, 'up');
                            if (d.fire) {
                                enqueueEvent({
                                    lockKey: lk, step: d.step, domain: 'real',
                                    symbol: pos.symbol, name: posName, price,
                                    refPrice: target, distancePct: distToTarget,
                                    planVersion: pos.plan_version, confirmation: pos.confirmation,
                                    summary: `进入目标位备战区（距目标 ${distToTarget.toFixed(2)}%）`,
                                }, nowIso);
                            }
                        }
                    }
                }
                if (struct) {
                    const distStruct = ((price - struct) / struct) * 100;
                    trackDistance(minState, Math.max(0, distStruct), pos.symbol);
                    if (inContinuous && price <= struct) {
                        const lk = `real|${pos.symbol}|structure`;
                        const d = evaluateStep(lk, 2, price, 'down');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'real',
                                symbol: pos.symbol, name: posName, price,
                                refPrice: struct, distancePct: distStruct,
                                planVersion: pos.plan_version, confirmation: pos.confirmation,
                                summary: '触及计划结构位（待复核）',
                            }, nowIso);
                        }
                    } else if (inContinuous && distStruct > 0 && distStruct <= bufPct) {
                        const lk = `real|${pos.symbol}|structure`;
                        const d = evaluateStep(lk, 1, price, 'down');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'real',
                                symbol: pos.symbol, name: posName, price,
                                refPrice: struct, distancePct: distStruct,
                                planVersion: pos.plan_version, confirmation: pos.confirmation,
                                summary: `逼近结构位备战区（距结构位 ${distStruct.toFixed(2)}%）`,
                            }, nowIso);
                        }
                    }
                }
                if (inContinuous) {
                    updateRollingMove(pos.symbol, price, nowMs, posName, 'real', nowIso);
                }
            }

            // 2. Real structured entry watch
            for (const ent of snap.entry_watch || []) {
                const entName = resolveStockName(root, ent.symbol, ent.name) || ent.symbol;
                const q = usableQuote(ent.symbol);
                if (!q) continue;
                const { price } = q;
                const low = finitePos(ent.entry_low);
                const high = finitePos(ent.entry_high);
                if (!low || !high) continue;
                const dist = price < low ? ((low - price) / low) * 100 : (price > high ? ((price - high) / high) * 100 : 0);
                trackDistance(minState, dist, ent.symbol);
                if (inContinuous) {
                    if (price >= low && price <= high) {
                        const lk = `entry|${ent.symbol}|zone`;
                        const d = evaluateStep(lk, 2, price, 'down');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'entry',
                                symbol: ent.symbol, name: entName, price,
                                refPrice: high, distancePct: 0,
                                conditions: ent.conditions,
                                summary: `进入结构化买点区间 ${low}~${high}`,
                            }, nowIso);
                        }
                    } else if (dist <= bufPct) {
                        const lk = `entry|${ent.symbol}|zone`;
                        const d = evaluateStep(lk, 1, price, 'down');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'entry',
                                symbol: ent.symbol, name: entName, price,
                                refPrice: price > high ? high : low, distancePct: dist,
                                conditions: ent.conditions,
                                summary: `逼近买点备战区（距区间 ${dist.toFixed(2)}%）`,
                            }, nowIso);
                        }
                    }
                }
            }

            // 3. Paper holdings (skip isolated legacy inverted targets like 603868)
            for (const pp of snap.paper_positions || []) {
                const ppName = resolveStockName(root, pp.symbol, pp.name) || pp.symbol;
                const q = usableQuote(pp.symbol);
                if (!q) continue;
                const { price } = q;
                const stop = finitePos(pp.effective_stop);
                const target = pp.target_isolated ? null : finitePos(pp.target);
                if (stop) {
                    const dist = ((price - stop) / stop) * 100;
                    trackDistance(minState, Math.max(0, dist), pp.symbol);
                    if (inContinuous && price <= stop) {
                        const lk = `paper|${pp.symbol}|stop`;
                        const d = evaluateStep(lk, 2, price, 'down');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'paper',
                                symbol: pp.symbol, name: ppName, price,
                                refPrice: stop, distancePct: dist,
                                tPlusOneLocked: Boolean(pp.t_plus_1_locked),
                                summary: pp.t_plus_1_locked ? '模拟盘触止损（T+1当日不可卖，待登记顺延）' : `模拟盘触及止损线（请${agentName || 'Agent'}亲自处置）`,
                            }, nowIso);
                        }
                    } else if (inContinuous && dist > 0 && dist <= bufPct) {
                        const lk = `paper|${pp.symbol}|stop`;
                        const d = evaluateStep(lk, 1, price, 'down');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'paper',
                                symbol: pp.symbol, name: ppName, price,
                                refPrice: stop, distancePct: dist,
                                tPlusOneLocked: Boolean(pp.t_plus_1_locked),
                                summary: `模拟盘逼近止损备战区（距止损 ${dist.toFixed(2)}%）`,
                            }, nowIso);
                        }
                    }
                }
                if (target) {
                    const distT = ((target - price) / target) * 100;
                    trackDistance(minState, Math.max(0, distT), pp.symbol);
                    if (inContinuous && price >= target) {
                        const lk = `paper|${pp.symbol}|target`;
                        const d = evaluateStep(lk, 2, price, 'up');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'paper',
                                symbol: pp.symbol, name: ppName, price,
                                refPrice: target, distancePct: 0,
                                summary: `模拟盘触及目标位（请${agentName || 'Agent'}亲自复核减仓/移线）`,
                            }, nowIso);
                        }
                    } else if (inContinuous && distT > 0 && distT <= bufPct) {
                        const lk = `paper|${pp.symbol}|target`;
                        const d = evaluateStep(lk, 1, price, 'up');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'paper',
                                symbol: pp.symbol, name: ppName, price,
                                refPrice: target, distancePct: distT,
                                summary: `模拟盘逼近目标备战区（距目标 ${distT.toFixed(2)}%）`,
                            }, nowIso);
                        }
                    }
                }
            }

            // 4. Structured paper next-day todos (GL-PULSE-04: wake 观澜, never auto-trade)
            for (const td of snap.paper_todos || []) {
                const q = usableQuote(td.symbol);
                if (!q) continue;
                const { price } = q;
                if (td.kind === 'exp_entry_watch') {
                    const low = finitePos(td.entry_low);
                    const high = finitePos(td.entry_high);
                    if (!low || !high) continue;
                    const dist = price < low ? ((low - price) / low) * 100 : (price > high ? ((price - high) / high) * 100 : 0);
                    trackDistance(minState, dist, td.symbol);
                    if (inContinuous && (dist === 0 || dist <= bufPct)) {
                        const lk = `paper_todo|${td.todo_id}`;
                        const step = dist === 0 ? 2 : 1;
                        const d = evaluateStep(lk, step, price, 'down');
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'paper_todo',
                                symbol: td.symbol, name: td.name, price,
                                refPrice: high, distancePct: dist,
                                todoId: td.todo_id,
                                suggestedRequestId: td.suggested_request_id,
                                conditions: td.conditions,
                                summary: step === 2 ? '模拟待办 exp 候选进入买点区间（请亲自复核下单）' : `模拟待办 exp 候选逼近买点区（距 ${dist.toFixed(2)}%）`,
                            }, nowIso);
                        }
                    }
                } else {
                    const trig = finitePos(td.trigger_price);
                    if (!trig) continue;
                    const dir = td.trigger_direction === 'at_or_above' ? 'up' : 'down';
                    const hit = dir === 'up' ? price >= trig : price <= trig;
                    const dist = dir === 'up' ? ((trig - price) / trig) * 100 : ((price - trig) / trig) * 100;
                    trackDistance(minState, Math.max(0, dist), td.symbol);
                    if (inContinuous && (hit || (dist >= 0 && dist <= bufPct))) {
                        const lk = `paper_todo|${td.todo_id}`;
                        const step = hit ? 2 : 1;
                        const d = evaluateStep(lk, step, price, dir);
                        if (d.fire) {
                            enqueueEvent({
                                lockKey: lk, step: d.step, domain: 'paper_todo',
                                symbol: td.symbol, name: td.name, price,
                                refPrice: trig, distancePct: Math.max(0, dist),
                                todoId: td.todo_id,
                                suggestedRequestId: td.suggested_request_id,
                                conditions: td.conditions,
                                summary: hit ? `模拟待办 ${td.kind} 已触触发价（请亲自执行）` : `模拟待办 ${td.kind} 逼近触发价（距 ${dist.toFixed(2)}%）`,
                            }, nowIso);
                        }
                    }
                }
            }

            // Fire deterministic hard-stop fast path immediately (bypassing basket & AI wait!)
            // 5. Custom wakeup sentinels (GL-STUDIO-03: price/pct/date rules)
            for (const rule of snap.custom_rules || []) {
                const rtype = rule.rule_type;
                const lk = `custom|${rule.rule_id}`;
                let hit = false;
                let obsPrice = null;
                let dist = null;
                let summary = '';
                if (rtype === 'date_followup') {
                    if (rule.trigger_date && parts.isoDate >= rule.trigger_date) {
                        hit = true;
                        obsPrice = 0;
                        dist = 0;
                        summary = `自定义日期回访到期（${rule.trigger_date}）`;
                    }
                } else {
                    const q = usableQuote(rule.symbol);
                    if (!q) continue;
                    obsPrice = q.price;
                    const thr = Number(rule.threshold);
                    if (rtype === 'price_at_or_above' && thr > 0) {
                        hit = obsPrice >= thr;
                        dist = hit ? 0 : Math.max(0, ((thr - obsPrice) / thr) * 100);
                        trackDistance(minState, dist, rule.symbol);
                        summary = hit ? `自定义哨兵触发：现价 ≥ ${thr}` : `逼近自定义哨兵（距 ${thr} 约 ${dist.toFixed(2)}%）`;
                    } else if (rtype === 'price_at_or_below' && thr > 0) {
                        hit = obsPrice <= thr;
                        dist = hit ? 0 : Math.max(0, ((obsPrice - thr) / thr) * 100);
                        trackDistance(minState, dist, rule.symbol);
                        summary = hit ? `自定义哨兵触发：现价 ≤ ${thr}` : `逼近自定义哨兵（距 ${thr} 约 ${dist.toFixed(2)}%）`;
                    } else if (rtype === 'pct_chg_at_or_above' || rtype === 'pct_chg_at_or_below') {
                        const rawQ = freshQuotes[rule.symbol];
                        const pct = typeof rawQ?.pct_chg === 'number' && Number.isFinite(rawQ.pct_chg) ? rawQ.pct_chg : null;
                        if (pct !== null) {
                            hit = rtype === 'pct_chg_at_or_above' ? pct >= thr : pct <= thr;
                            dist = hit ? 0 : Math.abs(pct - thr);
                            summary = `自定义涨跌幅哨兵触发（当前 ${pct.toFixed(2)}% vs 阈值 ${thr}%）`;
                        }
                    }
                }
                if (hit && (inContinuous || rtype === 'date_followup')) {
                    const d = evaluateStep(lk, 2, obsPrice || 1, rtype.includes('above') ? 'up' : 'down');
                    if (d.fire) {
                        if (rule.action_mode === 'log_only') {
                            commitStep(lk, 2, obsPrice || 1, nowIso);
                            status.recent_wakeups = [
                                {
                                    at: nowIso,
                                    count: 1,
                                    status: 'logged_only',
                                    transport_status: 'skipped_log_only',
                                    ledger_assessment_status: 'not_applicable',
                                    summary: `${formatStockDisplay(root, rule.symbol, rule.name) || '日程'} ${summary}${rule.note_for_agent ? ' · ' + rule.note_for_agent : ''}`,
                                    conclusion: '自定义哨兵仅记日志',
                                    ok: true,
                                },
                                ...status.recent_wakeups,
                            ].slice(0, 10);
                            try {
                                await worker({ op: 'mark_custom_rule_triggered', rule_id: rule.rule_id });
                                invalidateTargets();
                            } catch { /* non-fatal */ }
                        } else {
                            enqueueEvent({
                                lockKey: lk,
                                step: d.step,
                                domain: 'custom',
                                symbol: rule.symbol || '000000',
                                name: rule.name || rule.symbol || '自定义哨兵',
                                price: obsPrice || 0,
                                refPrice: rule.threshold,
                                distancePct: dist ?? 0,
                                customRuleId: rule.rule_id,
                                noteForAgent: rule.note_for_agent || '',
                                summary,
                            }, nowIso);
                        }
                    }
                }
            }

            for (const hs of hardStopsToPush) {
                if (curHardStopPushEnabled) {
                    await runHardStopFastPath(hs.pos, hs.q.price, hs.q.timestamp, hs.q.source);
                }
            }

            const prevMode = status.mode;
            const useFast = !watchedSuspendedOrStale && minState.pct !== null && minState.pct <= fastPct;
            status.mode = useFast ? 'fast' : 'calm';
            status.reason = watchedSuspendedOrStale
                ? 'watched_symbols_suspended_or_stale'
                : (useFast ? `near_key_level_${minState.symbol}` : 'watching_calm');
            status.min_key_distance_pct = minState.pct !== null ? Number(minState.pct.toFixed(2)) : null;
            status.nearest_symbol = minState.symbol;
            status.nearest_name = minState.symbol ? (resolveStockName(root, minState.symbol) || minState.symbol) : null;
            nextDelay = useFast ? fastMs : calmMs;
            status.interval_seconds = Math.round(nextDelay / 1000);

            tickCount += 1;
            if (prevMode !== status.mode || tickCount % 5 === 1) {
                persistHeartbeat();
            }
        } catch (err) {
            errorCount += 1;
            status.error_count = errorCount;
            status.last_error = String(err?.message || err).slice(0, 180);
            status.mode = 'error';
            status.reason = 'backoff_retry';
            nextDelay = ERROR_BACKOFF_MS[Math.min(errorCount - 1, ERROR_BACKOFF_MS.length - 1)];
            status.interval_seconds = Math.round(nextDelay / 1000);
            try { onError(err); } catch { /* ignore */ }
            persistHeartbeat();
        } finally {
            ticking = false;
            if (!stopped && started) {
                arm(nextDelay);
            }
        }
    }

    function arm(delayMs) {
        if (stopped || !started) return;
        timerGen += 1;
        if (timer !== null) cancel(timer);
        const gen = timerGen;
        timer = schedule(() => {
            if (stopped || gen !== timerGen) return;
            timer = null;
            void tick();
        }, Math.max(1000, Math.floor(delayMs)));
        timer?.unref?.();
    }

    function getStatus() {
        return {
            ...status,
            step_locks_snapshot: { ...stepLocks.entries },
            dispatcher: {
                agent_busy: wakeupGate.isBusy(),
                basket_size: basket.size,
            },
        };
    }

    function updateConfig(patch = {}) {
        if (!patch || typeof patch !== 'object') return getStatus();
        if (typeof patch.agentName === 'string' && patch.agentName.trim()) {
            curAgentName = patch.agentName.trim().slice(0, 32);
            status.agent_name = curAgentName;
        }
        if (typeof patch.enabled === 'boolean') {
            curEnabled = patch.enabled;
            status.enabled = curEnabled;
            if (!curEnabled) {
                status.mode = 'disabled';
                status.reason = 'studio_paused';
                status.interval_seconds = 0;
            }
        }
        if (patch.calmSeconds !== undefined) {
            calmMs = Math.max(15000, Math.floor(Number(patch.calmSeconds) || 60) * 1000);
            status.calm_seconds = Math.round(calmMs / 1000);
        }
        if (patch.fastSeconds !== undefined) {
            fastMs = Math.max(10000, Math.floor(Number(patch.fastSeconds) || 25) * 1000);
            status.fast_seconds = Math.round(fastMs / 1000);
        }
        if (patch.bufferPct !== undefined) {
            bufPct = Math.max(0.3, Math.min(15, Number(patch.bufferPct) || 2.2));
            status.buffer_pct = bufPct;
        }
        if (patch.fastEnterPct !== undefined) {
            fastPct = Math.max(bufPct, Math.min(20, Number(patch.fastEnterPct) || 3.8));
            status.fast_enter_pct = fastPct;
        }
        if (typeof patch.hardStopPushEnabled === 'boolean') {
            curHardStopPushEnabled = patch.hardStopPushEnabled;
            status.hard_stop_push_enabled = curHardStopPushEnabled;
        }
        if (patch.promptTemplate !== undefined) {
            curPromptTemplate = typeof patch.promptTemplate === 'string' && patch.promptTemplate.trim()
                ? patch.promptTemplate.slice(0, 4000)
                : null;
        }
        invalidateTargets();
        persistHeartbeat();
        return getStatus();
    }

    function getQuotesSnapshot(symbols) {
        if (!latestQuotesAtMs || (now() - latestQuotesAtMs) > PULSE_QUOTE_FRESH_MS) return null;
        if (!Array.isArray(symbols) || !symbols.length) return { ...latestQuotes };
        const out = {};
        for (const sym of symbols) {
            if (!latestQuotes[sym]) return null;
            out[sym] = latestQuotes[sym];
        }
        return out;
    }

    function start() {
        if (started || stopped) return;
        started = true;
        arm(startupDelayMs);
    }

    function stop() {
        if (stopped) return;
        stopped = true;
        timerGen += 1;
        if (timer !== null) cancel(timer);
        timer = null;
        if (flushTimer !== null) cancel(flushTimer);
        flushTimer = null;
    }

    return {
        start,
        stop,
        runTick: tick,
        flushNow: flushBasket,
        invalidateTargets,
        updateConfig,
        getStatus,
        getQuotesSnapshot,
        wakeupGate,
    };
}

module.exports = {
    createPulseEngine,
    createWakeupGate,
    isPollingWindow,
    isContinuousWindow,
    nextSessionDelayMs,
    buildPulseWakeupPrompt,
};
