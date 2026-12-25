'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createPythonWorker, createBookingFollowupWorker, createCatalystWakeupWorker, createPulseWorker, createRoutineWorker } = require('./sell_host_python_worker.cjs');
const { createFollowupRunner } = require('./booking_followup_runner.cjs');
const { createFollowupScheduler } = require('./followup_scheduler.cjs');
const { createFollowupEvidence } = require('./booking_followup_evidence.cjs');
const { createCheckPipe } = require('./sell_host_check_pipe.cjs');
const { createHostEventFlow } = require('./sell_host_event_flow.cjs');
const { createEvidenceInspector } = require('./sell_host_evidence_inspector.cjs');
const { withEventCache } = require('./sell_host_event_cache.cjs');

const PARAMS = new Set(['domain', 'fast', 'force_refresh']);
const invalid = () => ({
    status: 'error',
    reason: 'invalid_sell_check_parameters',
    code: 'invalid_sell_check_parameters',
    error: 'invalid_sell_check_parameters',
    message: 'sell_check 参数不合法',
    result: { reason: 'invalid_sell_check_parameters' },
});

function readOptions(args) {
    if (typeof args.symbol !== 'string' || !/^[0-9]{6}$/.test(args.symbol)) return null;
    let params = args.params === undefined ? {} : args.params;
    if (typeof params === 'string') {
        if (params.length > 2048) return null;
        try {
            params = JSON.parse(params);
        } catch {
            return null;
        }
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)
        || Object.keys(params).some(key => !PARAMS.has(key))) return null;
    const domain = Object.hasOwn(params, 'domain') ? params.domain : 'real';
    const fast = Object.hasOwn(params, 'fast') ? params.fast : false;
    const forceRefresh = Object.hasOwn(params, 'force_refresh') ? params.force_refresh : false;
    if (!['real', 'paper'].includes(domain) || typeof fast !== 'boolean'
        || typeof forceRefresh !== 'boolean' || (fast && forceRefresh)) return null;
    return { symbol: args.symbol, domain, fast, forceRefresh };
}

const WATCHED_FOLLOWUP_FILES = [
    'real_lifecycle.jsonl',
    'real_close_review_work.json',
    'real_booking_followup_state.json',
    'positions.json',
    'trades.json',
    'account.json',
    'real_exit_plans.jsonl',
    '.real-ledger-recovery.json',
];

function chinaRetrySlot(ms) {
    const china = new Date(ms + 8 * 3600000);
    const day = china.toISOString().slice(0, 10);
    const mins = china.getUTCHours() * 60 + china.getUTCMinutes();
    let slot = 0;
    if (mins >= 1200) slot = 4;
    else if (mins >= 1050) slot = 3;
    else if (mins >= 935) slot = 2;
    else if (mins >= 900) slot = 1;
    return `${day}:${slot}`;
}

function withIdleDiscoverCache(root, rawWorker, { now = Date.now } = {}) {
    let lastMutationAt = now();
    let cachedEmptySig = null;

    function readSignature() {
        const parts = WATCHED_FOLLOWUP_FILES.map(name => {
            try {
                const st = fs.statSync(path.join(root, name));
                return `${st.size}:${Math.trunc(st.mtimeMs)}`;
            } catch {
                return '-';
            }
        });
        return `${parts.join('|')}@${chinaRetrySlot(now())}`;
    }

    return async function cachedWorker(request, options) {
        if (request?.op !== 'discover') {
            cachedEmptySig = null;
            lastMutationAt = now();
            return rawWorker(request, options);
        }
        const sig = readSignature();
        const ts = now();
        if (cachedEmptySig === sig && (ts - lastMutationAt) > 310000) {
            return { status: 'ok', items: [], has_more: false };
        }
        const res = await rawWorker(request, options);
        const afterSig = readSignature();
        if (res?.status === 'ok' && Array.isArray(res.items) && res.items.length === 0 && !res.has_more) {
            if ((now() - lastMutationAt) > 310000 && afterSig === sig) {
                cachedEmptySig = afterSig;
            }
        } else {
            cachedEmptySig = null;
            lastMutationAt = now();
        }
        return res;
    };
}

// Deployment inputs only; background follow-up is opt-in.
function createHostCommand({
    root, python, environment = {}, pluginManager,
    checkEnabled = false, searchEnabled = false, followupEnabled = false,
    catalystWakeupEnabled = false, catalystCheckTime = '19:30',
    catalystStartupDelayMs = 20000, agentName = '观澜',
    pulseEnabled = false, pulseOptions = {},
    studioConfig = null,
    wrapCollector = withEventCache,
}) {
    const runPython = createPythonWorker({ root, python, environment });
    const inspect = createEvidenceInspector({ root, python });
    const flow = checkEnabled === true && searchEnabled === true
        ? createHostEventFlow(pluginManager, inspect) : null;

    const fetchEvents = options => flow
        ? flow({ ...options, primaryMs: 120000, secondaryMs: 60000, backupReserveMs: 30000 })
        : { status: 'unverified', reason: 'host_search_not_enabled' };
    const collect = flow && typeof wrapCollector === 'function'
        ? wrapCollector(fetchEvents) : fetchEvents;
    const check = createCheckPipe({ root, python, environment, collect });
    const followups = followupEnabled === true && checkEnabled === true
        ? createFollowupRunner({
            worker: withIdleDiscoverCache(root, createBookingFollowupWorker({
                root, python, environment: Object.fromEntries(
                    ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'TUSHARE_TOKEN']
                        .filter(key => typeof environment[key] === 'string')
                        .map(key => [key, environment[key]])),
            })),
            evaluate: createFollowupEvidence({ check, checkEnabled }),
            maxClaims: 2, seedClosing: true,
        })
        : null;
    const scheduler = followups ? createFollowupScheduler({
        drain: () => followups.drain(),
        stopRunner: () => followups.stop(),
    }) : null;
    const pulseMod = (pulseEnabled === true || catalystWakeupEnabled === true) ? require('./pulse_engine.cjs') : null;
    const wakeupGate = pulseMod ? pulseMod.createWakeupGate() : null;
    const catalystScheduler = (catalystWakeupEnabled === true
        && typeof pluginManager?.processToolCall === 'function')
        ? require('./catalyst_scheduler.cjs').createCatalystScheduler({
            root,
            worker: createCatalystWakeupWorker({
                root, python, environment: Object.fromEntries(
                    ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATH']
                        .filter(key => typeof environment[key] === 'string')
                        .map(key => [key, environment[key]])),
            }),
            dispatchWakeup: args => pluginManager.processToolCall('AgentAssistant', args, null, 'guanlan-catalyst-wakeup'),
            wakeupGate,
            agentName,
            checkTime: catalystCheckTime,
            startupDelayMs: catalystStartupDelayMs,
        })
        : null;
    const pulseEngine = (pulseEnabled === true
        && typeof pluginManager?.processToolCall === 'function')
        ? pulseMod.createPulseEngine({
            root,
            worker: createPulseWorker({
                root, python, environment: Object.fromEntries(
                    ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'TUSHARE_TOKEN']
                        .filter(key => typeof environment[key] === 'string')
                        .map(key => [key, environment[key]])),
            }),
            fetchQuotes: pulseOptions.fetchQuotes || require('./ui_routes.cjs').fetchSinaQuotesDirect,
            dispatchWakeup: args => pluginManager.processToolCall('AgentAssistant', args, null, 'guanlan-pulse-wakeup'),
            sendChannel: (tool, args) => pluginManager.processToolCall(tool, args, null, 'guanlan-pulse-hard-stop'),
            wakeupGate,
            agentName,
            ...pulseOptions,
        })
        : null;
    const routineScheduler = typeof pluginManager?.processToolCall === 'function'
        ? require('./routine_scheduler.cjs').createRoutineScheduler({
            root,
            worker: createRoutineWorker({
                root, python, environment: Object.fromEntries(
                    ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'TUSHARE_TOKEN']
                        .filter(key => typeof environment[key] === 'string')
                        .map(key => [key, environment[key]])),
            }),
            dispatchWakeup: args => pluginManager.processToolCall('AgentAssistant', args, null, 'guanlan-routine-scheduler'),
            getCatalystStatus: () => catalystScheduler?.getStatus?.() || null,
            runCatalystNow: catalystScheduler ? () => catalystScheduler.runNow() : null,
            config: studioConfig || undefined,
        })
        : null;

    function kick() {
        scheduler?.kick();
    }

    async function processToolCall(args, context = {}) {
        const started = performance.now();
        if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid();
        const command = args.action || args.command;
        if (command === 'pulse_status') {
            if (pulseEngine) return { status: 'ok', ...pulseEngine.getStatus() };
            return runPython(args, context);
        }
        if (command !== 'sell_check') {
            const symStr = typeof args.symbol === 'string' && /^[0-9]{6}$/.test(args.symbol.trim()) ? args.symbol.trim() : '';
            try { routineScheduler?.recordToolStep?.({ command, symbol: symStr, phase: 'start' }); } catch { /* non-fatal */ }
            let reply;
            try {
                reply = await runPython(args, context);
            } catch (err) {
                try { routineScheduler?.recordToolStep?.({ command, symbol: symStr, phase: 'end', ok: false, durationMs: performance.now() - started }); } catch { /* non-fatal */ }
                throw err;
            }
            const okReply = !reply || !['error', 'rejected', 'unavailable'].includes(reply.status);
            try { routineScheduler?.recordToolStep?.({ command, symbol: symStr, phase: 'end', ok: okReply, durationMs: performance.now() - started }); } catch { /* non-fatal */ }
            const mutatedReal = (command === 'import_fill' && reply?.booking_status === 'booked')
                || (command === 'position_add' && reply?.status === 'added')
                || (command === 'position_increase' && reply?.status === 'increased')
                || (command === 'position_close'
                    && ['partial_closed', 'closed'].includes(reply?.status));
            if (mutatedReal) kick();
            if (mutatedReal || ['sell_plan_confirm', 'booking_followup_plan_confirm', 'judgment_record',
                'paper_buy', 'paper_sell', 'paper_update', 'paper_todo'].includes(command)) {
                pulseEngine?.invalidateTargets();
            }
            return reply;
        }
        if (checkEnabled !== true) {
            return { status: 'unavailable', reason: 'sell_check_not_enabled' };
        }
        const options = readOptions(args);
        if (!options) return invalid();
        try { routineScheduler?.recordToolStep?.({ command: 'sell_check', symbol: options.symbol, phase: 'start' }); } catch { /* non-fatal */ }
        const scRes = await check(options, {
            deadline: started + (options.fast ? 15000 : 240000),
            signal: context.signal,
            requestIp: context.requestIp,
        });
        try { routineScheduler?.recordToolStep?.({ command: 'sell_check', symbol: options.symbol, phase: 'end', ok: scRes?.status !== 'error', durationMs: performance.now() - started }); } catch { /* non-fatal */ }
        return scRes;
    }

    processToolCall.getPulseStatus = () => pulseEngine ? pulseEngine.getStatus() : { enabled: false, mode: 'disabled' };
    processToolCall.getPulseQuotes = symbols => pulseEngine ? pulseEngine.getQuotesSnapshot(symbols) : null;
    processToolCall.getRoutineStatus = () => routineScheduler ? routineScheduler.getStatus() : null;
    processToolCall.runRoutineNow = (jobId, opts) => routineScheduler
        ? routineScheduler.runJobNow(jobId, opts)
        : Promise.resolve({ status: 'unavailable', reason: 'routine_scheduler_not_initialized' });
    processToolCall.applyStudioConfig = cfg => {
        if (!cfg || typeof cfg !== 'object') return;
        pulseEngine?.updateConfig?.({
            agentName: cfg.agent_name,
            enabled: cfg.pulse_enabled,
            calmSeconds: cfg.pulse_calm_seconds,
            fastSeconds: cfg.pulse_fast_seconds,
            bufferPct: cfg.pulse_buffer_pct,
            fastEnterPct: cfg.pulse_fast_enter_pct,
            hardStopPushEnabled: cfg.pulse_hard_stop_push_enabled,
            promptTemplate: cfg.pulse_prompt_template,
        });
        catalystScheduler?.updateConfig?.({
            agentName: cfg.agent_name,
            enabled: cfg.catalyst_wakeup_enabled,
            checkTime: cfg.catalyst_check_time,
            promptTemplate: cfg.catalyst_prompt_template,
        });
        routineScheduler?.updateConfig?.(cfg);
    };
    processToolCall.invalidatePulseTargets = () => pulseEngine?.invalidateTargets?.();
    processToolCall.stop = () => {
        scheduler?.stop();
        catalystScheduler?.stop();
        pulseEngine?.stop();
        routineScheduler?.stop();
    };
    // Startup discovery and bounded idle polling recover missed committed events.
    scheduler?.start();
    catalystScheduler?.start();
    pulseEngine?.start();
    routineScheduler?.start();
    return processToolCall;
}

module.exports = { createHostCommand, withIdleDiscoverCache };
