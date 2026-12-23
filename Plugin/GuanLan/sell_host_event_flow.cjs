'use strict';

const { performance } = require('node:perf_hooks');
const { createHostSearch } = require('./sell_host_search.cjs');

const PRIMARY = 'YouSearch';
const SECONDARY = 'VSearch';
const BACKUP = 'TavilySearch';

function createHostEventFlow(pluginManager, inspect) {
    if (typeof inspect !== 'function') throw new TypeError('Event inspector required.');
    const search = createHostSearch(pluginManager);

    // deadline is the event budget supplied by the full check, not a new
    // four-minute budget. The caller reserves time for final snapshot checks.
    return async function collect({
        symbol, company, sector = null, deadline, primaryMs, secondaryMs, backupReserveMs,
        requestIp = null, signal,
    }) {
        const attempts = [];
        const result = (reason) => ({ status: 'unverified', reason, attempts });
        const secMs = secondaryMs === undefined ? primaryMs : secondaryMs;
        if (![deadline, primaryMs, secMs, backupReserveMs].every(Number.isFinite)
            || primaryMs <= 0 || secMs <= 0 || backupReserveMs <= 0) {
            return result('invalid_event_budget');
        }

        async function attempt(provider, until) {
            if (signal?.aborted || performance.now() >= until) return { status: 'not_started' };
            const record = { provider, status: 'unavailable' };
            attempts.push(record);
            let timer;
            let onAbort;
            try {
                const reply = await search(provider, { symbol, company, sector, deadline: until, signal, requestIp });
                record.status = reply.status;
                if (reply.status !== 'ok') return { status: reply.status };
                if (signal?.aborted || performance.now() >= until) {
                    record.status = 'timeout';
                    return { status: 'timeout' };
                }

                // Inspect only the returned text envelope. Production
                // inspection must be local and bounded; it must not fetch URLs.
                const inspected = await Promise.race([
                    Promise.resolve().then(() => inspect(provider, reply.reply, { deadline: until, signal })),
                    new Promise(resolve => {
                        onAbort = () => resolve({ status: 'timeout' });
                        timer = setTimeout(onAbort, Math.max(0, Math.ceil(until - performance.now())));
                        signal?.addEventListener('abort', onAbort, { once: true });
                        if (signal?.aborted) onAbort();
                    }),
                ]);
                if (signal?.aborted || performance.now() >= until || inspected?.status === 'timeout') {
                    record.status = 'timeout';
                    return { status: 'timeout' };
                }
                if (inspected?.status === 'no_relevant_leads') {
                    record.status = 'no_relevant_leads';
                    return { status: 'no_relevant_leads', provider };
                }
                if (inspected?.status === 'leads' && Array.isArray(inspected.leads)
                    && inspected.leads.length > 0
                    && inspected.leads.every(lead => lead && lead.verification === 'unverified_search_lead')) {
                    record.status = 'leads';
                    return { status: 'leads', provider, leads: inspected.leads.slice(0, 5) };
                }
                record.status = 'unverified_leads';
                return { status: 'unverified_leads' };
            } catch {
                record.status = 'error';
                return { status: 'error' };
            } finally {
                clearTimeout(timer);
                if (onAbort) signal?.removeEventListener('abort', onAbort);
            }
        }

        const primaryEnd = Math.min(performance.now() + primaryMs, deadline - backupReserveMs);
        let outcome = await attempt(PRIMARY, primaryEnd);
        if (outcome.status !== 'leads' && outcome.status !== 'no_relevant_leads'
            && !signal?.aborted && performance.now() < deadline) {
            const secondaryEnd = Math.min(performance.now() + secMs, deadline - backupReserveMs);
            if (secondaryEnd > performance.now()) {
                outcome = await attempt(SECONDARY, secondaryEnd);
            }
        }
        if (outcome.status !== 'leads' && outcome.status !== 'no_relevant_leads'
            && !signal?.aborted && performance.now() < deadline) {
            outcome = await attempt(BACKUP, deadline);
        }
        if (signal?.aborted || performance.now() >= deadline) return result('event_deadline_exhausted');
        if (outcome.status === 'leads') {
            return { ...outcome, attempts, scope: 'research_leads_not_trade_signals' };
        }
        if (outcome.status === 'no_relevant_leads') {
            return { ...outcome, attempts, scope: 'no_relevant_leads_in_this_search_only' };
        }
        return result(outcome.status);
    };
}

module.exports = { createHostEventFlow };