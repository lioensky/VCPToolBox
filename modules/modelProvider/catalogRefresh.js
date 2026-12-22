'use strict';

const { ProviderError } = require('./providerRegistry');

function unavailable() {
    return new ProviderError(
        'PROVIDER_CATALOG_UNAVAILABLE',
        'The application catalog could not be refreshed.'
    );
}

function validIdentity(value) {
    return value !== null && typeof value === 'object' &&
        !Array.isArray(value) && typeof value.then !== 'function';
}

/**
 * One catalog-only operation per host-owned scope and context.
 * Callers must independently check authorization and the resulting snapshot.
 * The injected operation must honor its shared AbortSignal before committing.
 * This coordinator never grants inference access.
 */
function createCatalogRefresh({ refresh, timeoutMs = 5000 } = {}) {
    if (typeof refresh !== 'function') {
        throw new TypeError('A catalog-only refresh operation is required.');
    }
    if (!Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 || timeoutMs > 60000) {
        throw new RangeError('Invalid catalog refresh deadline.');
    }

    const pending = new WeakMap();

    function detach(entry) {
        if (pending.get(entry.scope) === entry) {
            pending.delete(entry.scope);
        }
        clearTimeout(entry.timer);
    }

    function finish(entry, error = null) {
        if (entry.done) return;
        entry.done = true;
        detach(entry);
        const waiters = [...entry.waiters];
        entry.waiters.clear();
        for (const waiter of waiters) {
            waiter.cleanup();
            if (error) waiter.reject(error);
            else waiter.resolve();
        }
    }

    function stop(entry) {
        if (entry.done) return;
        finish(entry, unavailable());
        entry.controller.abort();
    }

    function start(scope, hostContext, generation) {
        const entry = {
            scope,
            hostContext,
            generation,
            controller: new AbortController(),
            waiters: new Set(),
            done: false,
            timer: null
        };
        pending.set(scope, entry);
        entry.timer = setTimeout(() => stop(entry), timeoutMs);

        // Install the pending entry before calling the host, including
        // when the host throws synchronously or re-enters the coordinator.
        Promise.resolve().then(async () => {
            if (entry.done) return;
            const signal = entry.controller.signal;
            signal.throwIfAborted();
            await refresh({ scope, hostContext, signal });
            signal.throwIfAborted();
        }).then(
            () => finish(entry),
            () => finish(entry, unavailable())
        );

        return entry;
    }

    async function request({
        scope, hostContext, signal, generation = null, joinOnly = false
    } = {}) {
        signal?.throwIfAborted();
        if (!validIdentity(scope) || !validIdentity(hostContext) ||
            (generation !== null && !validIdentity(generation)) ||
            typeof joinOnly !== 'boolean') {
            throw unavailable();
        }

        let entry = pending.get(scope);
        if (entry && (entry.hostContext !== hostContext ||
            entry.generation !== generation)) {
            // Authorization generations are not interchangeable.
            throw unavailable();
        }
        if (!entry && joinOnly) throw unavailable();
        if (!entry) entry = start(scope, hostContext, generation);

        return new Promise((resolve, reject) => {
            const waiter = {
                resolve,
                reject,
                cleanup: () => signal?.removeEventListener('abort', cancel)
            };

            function cancel() {
                if (!entry.waiters.delete(waiter)) return;
                waiter.cleanup();
                reject(signal.reason ?? unavailable());
                if (entry.waiters.size === 0) stop(entry);
            }

            entry.waiters.add(waiter);
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) cancel();
        });
    }

    function invalidate(scope) {
        if (!validIdentity(scope)) return false;
        const entry = pending.get(scope);
        if (!entry) return false;
        stop(entry);
        return true;
    }

    return Object.freeze({ request, invalidate });
}

module.exports = Object.freeze({ createCatalogRefresh });