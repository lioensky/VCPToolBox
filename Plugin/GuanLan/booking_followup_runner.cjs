'use strict';

const { performance } = require('node:perf_hooks');

const WORK_KINDS = new Set([
    'initial_exit_plan_review', 'increased_position_review',
    'remaining_position_review', 'sale_evaluation', 'closed_position_review', 'daily_position_review',
]);

function validIntent(intent) {
    return intent && intent.domain === 'real'
        && WORK_KINDS.has(intent.work_kind)
        && typeof intent.event_id === 'string' && intent.event_id.length > 0
        && typeof intent.position_id === 'string' && intent.position_id.length > 0;
}

// Deployment-only dependencies. An evaluator must honor the abort signal.
// "completed" applies to the work kind, not to an order or plan publication.
function createFollowupRunner({ worker, evaluate, maxClaims = 4, seedClosing = false }) {
    if (typeof worker !== 'function' || typeof evaluate !== 'function'
        || !Number.isSafeInteger(maxClaims) || maxClaims < 1 || maxClaims > 16) {
        throw new TypeError('Invalid booking follow-up runner configuration.');
    }

    let running = false;
    let stopped = false;
    let controller;
    let nextSeedAt = 0;
    let seededTradeDate;

    async function drain() {
        if (stopped || running) return { status: stopped ? 'stopped' : 'busy' };
        running = true;
        controller = new AbortController();
        const signal = controller.signal;
        const results = [];
        let closingSeed;
        try {
            if (seedClosing && performance.now() >= nextSeedAt) {
                const stamp = new Date();
                const china = new Date(stamp.getTime() + 8 * 60 * 60 * 1000);
                const day = china.toISOString().slice(0, 10);
                if (china.getUTCDay() >= 1 && china.getUTCDay() <= 5
                    && china.getUTCHours() >= 15 && seededTradeDate !== day) {
                    nextSeedAt = performance.now() + 300000;
                    try {
                        closingSeed = await worker({ op: 'seed_close' }, { signal });
                        if (closingSeed?.status === 'ok' && closingSeed.trade_date === day
                            && Array.isArray(closingSeed.items)
                            && closingSeed.items.every(row =>
                                ['queued', 'already_queued'].includes(row.status))) {
                            seededTradeDate = day;
                        }
                    } catch {
                        closingSeed = { status: 'unavailable', reason: 'closing_seed_unconfirmed' };
                    }
                }
            }
            if (signal.aborted) return { status: 'stopped' };
            const pending = await worker({ op: 'discover' }, { signal });
            if (pending?.status !== 'ok' || !Array.isArray(pending.items)) {
                return { status: 'unavailable', reason: 'followup_discovery_failed' };
            }
            let claims = 0;
            for (const intent of pending.items) {
                if (signal.aborted || claims >= maxClaims) break;
                if (!validIntent(intent)) continue;
                const report = { event_id: intent.event_id, work_kind: intent.work_kind };
                try {
                    const reply = await worker({ op: 'claim', intent }, { signal });
                    const token = reply?.state?.lease_token;
                    if (reply?.status !== 'leased' || typeof token !== 'string'
                        || token.length !== 32 || !reply.basis) {
                        results.push({ ...report, status: reply?.status || 'unavailable',
                            reason: reply?.reason || 'followup_not_claimed' });
                        continue;
                    }
                    claims += 1;
                    let decision;
                    try {
                        decision = await evaluate(intent, reply.basis, { signal });
                    } catch {
                        decision = { outcome: 'needs_review', reason: 'followup_evaluator_failed' };
                    }
                    // Leave the lease intact on shutdown; discovery can recover it.
                    if (signal.aborted) break;
                    const request = { op: 'finish', intent, lease_token: token };
                    if (['completed', 'evidence_ready'].includes(decision?.outcome)
                        && decision.evidence && typeof decision.evidence === 'object'
                        && !Array.isArray(decision.evidence)) {
                        request.outcome = decision.outcome;
                        request.evidence = decision.evidence;
                    } else {
                        request.outcome = 'needs_review';
                        request.reason = typeof decision?.reason === 'string' && decision.reason.trim()
                            ? decision.reason.slice(0, 256) : 'followup_evaluation_incomplete';
                    }
                    const saved = await worker(request, { signal });
                    results.push({ ...report, status: saved?.status || 'unavailable',
                        ...(saved?.reason ? { reason: saved.reason } : {}) });
                } catch {
                    if (signal.aborted) break;
                    // A transport failure is not proof of a failed write.
                    results.push({ ...report, status: 'unknown',
                        reason: 'followup_worker_result_unconfirmed' });
                }
            }
            return { status: signal.aborted ? 'stopped' : 'ok', results,
                has_more: Boolean(pending.has_more || claims >= maxClaims),
                ...(closingSeed ? { closing_seed: closingSeed } : {}) };
        } catch {
            return { status: signal.aborted ? 'stopped' : 'unavailable',
                reason: 'followup_worker_unavailable', results };
        } finally {
            running = false;
            controller = undefined;
        }
    }

    function stop() {
        stopped = true;
        controller?.abort();
    }

    return { drain, stop };
}

module.exports = { createFollowupRunner };