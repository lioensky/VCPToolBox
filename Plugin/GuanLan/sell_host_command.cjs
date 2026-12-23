'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createPythonWorker, createBookingFollowupWorker } = require('./sell_host_python_worker.cjs');
const { createFollowupRunner } = require('./booking_followup_runner.cjs');
const { createFollowupScheduler } = require('./followup_scheduler.cjs');
const { createFollowupEvidence } = require('./booking_followup_evidence.cjs');
const { createCheckPipe } = require('./sell_host_check_pipe.cjs');
const { createHostEventFlow } = require('./sell_host_event_flow.cjs');
const { createEvidenceInspector } = require('./sell_host_evidence_inspector.cjs');
const { withEventCache } = require('./sell_host_event_cache.cjs');

const PARAMS = new Set(['domain', 'fast', 'force_refresh']);
const invalid = () => ({ status: 'error', reason: 'invalid_sell_check_parameters' });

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

    function kick() {
        scheduler?.kick();
    }

    async function processToolCall(args, context = {}) {
        const started = performance.now();
        if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid();
        const command = args.action || args.command;
        if (command !== 'sell_check') {
            const reply = await runPython(args, context);
            if ((command === 'import_fill' && reply?.booking_status === 'booked')
                || (command === 'position_add' && reply?.status === 'added')
                || (command === 'position_increase' && reply?.status === 'increased')
                || (command === 'position_close'
                    && ['partial_closed', 'closed'].includes(reply?.status))) kick();
            return reply;
        }
        if (checkEnabled !== true) {
            return { status: 'unavailable', reason: 'sell_check_not_enabled' };
        }
        const options = readOptions(args);
        if (!options) return invalid();
        return check(options, {
            deadline: started + (options.fast ? 15000 : 240000),
            signal: context.signal,
            requestIp: context.requestIp,
        });
    }

    processToolCall.stop = () => scheduler?.stop();
    // Startup discovery and bounded idle polling recover missed committed events.
    scheduler?.start();
    return processToolCall;
}

module.exports = { createHostCommand, withIdleDiscoverCache };
