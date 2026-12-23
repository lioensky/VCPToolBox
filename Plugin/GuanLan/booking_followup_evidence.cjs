'use strict';

const { performance } = require('node:perf_hooks');

const ACTIVE = new Set([
    'initial_exit_plan_review', 'increased_position_review', 'remaining_position_review', 'daily_position_review',
]);
const needsReview = reason => ({ outcome: 'needs_review', reason });
const ready = evidence => ({ outcome: 'evidence_ready', evidence });

function createFollowupEvidence({ check, checkEnabled = false }) {
    if (typeof check !== 'function') throw new TypeError('Sell-check adapter required.');
    return async function collect(intent, basis, { signal } = {}) {
        if (signal?.aborted) return needsReview('followup_cancelled');
        const event = basis?.event;
        if (!event || event.event_id !== intent.event_id
            || event.position_id !== intent.position_id || event.domain !== intent.domain
            || typeof event.symbol !== 'string' || !/^[0-9]{6}$/.test(event.symbol)) {
            return needsReview('followup_event_basis_unverified');
        }

        if (intent.work_kind === 'sale_evaluation') {
            const fill = basis.execution;
            if (!fill || fill.action !== 'sell' || fill.event_id !== intent.event_id
                || fill.position_id !== intent.position_id) {
                return needsReview('sale_execution_unverified');
            }
            return ready({ kind: 'sale_evidence', event, execution: fill,
                plan_at_execution: basis.plan_at_execution,
                scope: 'historical_execution_and_plan_evidence_not_final_review' });
        }
        if (intent.work_kind === 'closed_position_review') {
            if (basis.position?.status !== 'closed'
                || basis.position.position_id !== intent.position_id
                || !Array.isArray(basis.executions) || !basis.executions.length) {
                return needsReview('closed_cycle_evidence_unverified');
            }
            return ready({ kind: 'closed_cycle_evidence', event, position: basis.position,
                executions: basis.executions, scope: 'evidence_not_final_review' });
        }
        if (!ACTIVE.has(intent.work_kind) || basis.position?.status !== 'active'
            || basis.position.position_id !== intent.position_id) {
            return needsReview('active_position_basis_unverified');
        }
        if (checkEnabled !== true) return needsReview('sell_check_not_enabled');
        const daily = intent.work_kind === 'daily_position_review';
        if (daily && (typeof event.trade_date !== 'string'
            || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(event.trade_date))) {
            return needsReview('daily_review_date_unverified');
        }
        const result = await check({
            symbol: event.symbol, domain: intent.domain, fast: false, forceRefresh: false,
            ...(daily ? { requireClose: true } : {}),
        }, { deadline: performance.now() + 240000, signal });
        if (signal?.aborted) return needsReview('followup_cancelled');
        if (result?.status !== 'ok' || result.symbol !== event.symbol
            || result.domain !== intent.domain
            || result.strategy_signal?.position_id !== intent.position_id) {
            return needsReview('sell_check_evidence_unavailable_or_position_changed');
        }
        if (daily) {
            const close = result.closing_evidence;
            const quote = close?.quote;
            if (close?.status !== 'ok' || quote?.kind !== 'official_close'
                || quote.trade_date !== event.trade_date
                || !Number.isFinite(quote.price) || quote.price <= 0) {
                return needsReview('target_day_official_close_unverified');
            }
        }
        const expected = basis.exit_plan;
        const actual = result.exit_plan;
        if (!expected || !actual || expected.status !== actual.status
            || (expected.status === 'ok' && expected.plan?.version !== actual.plan?.version)) {
            return needsReview('sell_check_plan_basis_changed');
        }
        return ready({ kind: 'sell_check_evidence', event, sell_check: result,
            scope: 'evidence_not_price_proposal_or_approval' });
    };
}

module.exports = { createFollowupEvidence };