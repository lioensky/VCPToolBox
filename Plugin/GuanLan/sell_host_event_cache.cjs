'use strict';

const { performance } = require('node:perf_hooks');

const TTL_MS = 20 * 60 * 1000;
const MAX_ENTRIES = 128;
const SCOPE = 'public-company-events-v1';

function withEventCache(fetch, { clock = () => performance.now(), wall = Date.now } = {}) {
    const entries = new Map();
    return async function collect(options) {
        const { symbol, company, forceRefresh, deadline, signal } = options;
        const unavailable = { status: 'unverified', reason: 'event_deadline_exhausted' };
        if (signal?.aborted || !Number.isFinite(deadline) || clock() >= deadline) {
            return unavailable;
        }
        const key = JSON.stringify([SCOPE, symbol, typeof company === 'string' ? company.trim() : null]);
        const previous = entries.get(key);
        if (!forceRefresh && previous) {
            const age = clock() - previous.completedAt;
            if (age >= 0 && age < TTL_MS) {
                return { ...structuredClone(previous.result), cache: 'hit',
                    cache_age_seconds: Math.floor(age / 1000),
                    fetched_at_epoch: previous.fetchedAt };
            }
            entries.delete(key);
        }

        const startedAt = clock();
        const result = await fetch(options);
        const completedAt = clock();
        if (signal?.aborted || completedAt >= deadline) return unavailable;
        const fetchedAt = wall() / 1000;
        // Only copy fields the internal pipe accepts as unverified leads.
        if (result?.status === 'leads' && ['YouSearch', 'VSearch', 'TavilySearch'].includes(result.provider)
            && Array.isArray(result.leads) && result.leads.length >= 1 && result.leads.length <= 5
            && result.leads.every(lead => lead?.verification === 'unverified_search_lead'
                && typeof lead.title === 'string' && lead.title.length <= 180
                && typeof lead.url === 'string' && lead.url.length <= 2048
                && (lead.snippet == null || (typeof lead.snippet === 'string' && lead.snippet.length <= 450)))) {
            const cached = {
                status: 'leads', provider: result.provider,
                leads: result.leads.map(lead => ({
                    title: lead.title, url: lead.url, snippet: lead.snippet ?? null,
                    provider: result.provider, verification: 'unverified_search_lead',
                })),
            };
            // A slow older request must not overwrite a newer cached result.
            if (!(entries.get(key)?.startedAt > startedAt)) {
                entries.delete(key);
                entries.set(key, { result: cached, startedAt, completedAt, fetchedAt });
                if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
            }
        }
        return { ...result, cache: 'miss', fetched_at_epoch: fetchedAt };
    };
}

module.exports = { withEventCache };