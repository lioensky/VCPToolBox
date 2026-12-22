'use strict';

const { performance } = require('node:perf_hooks');
const { parseModelId, ProviderError } = require('./providerRegistry');

/**
 * Host-local catalog consistency tracking.
 *
 * A scope is an opaque host-owned object, stable for an authorized
 * application/account generation. It must not be reconstructed from
 * client request fields. Visibility is never an authorization grant.
 *
 * Only verified extension contributions are provided to commit().
 * An upstream model's owned_by or provider field is never evidence
 * that it belongs to an extension.
 */
function createCatalogSelection({
    ttlMs = 300000,
    clock = () => performance.now()
} = {}) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 3600000) {
        throw new RangeError('Invalid catalog snapshot lifetime.');
    }
    if (typeof clock !== 'function') {
        throw new TypeError('A monotonic clock is required.');
    }

    const scopes = new WeakMap();
    const tickets = new WeakMap();
    const generations = new WeakMap();
    const naturalExpiryErrors = new WeakSet();

    function generation(scope) {
        if (!validObject(scope)) return null;
        let value = generations.get(scope);
        if (!value) {
            value = Object.freeze(Object.create(null));
            generations.set(scope, value);
        }
        return value;
    }

    function isNaturalExpiry(error) {
        return naturalExpiryErrors.has(error);
    }

    function validObject(value) {
        return value !== null && typeof value === 'object' &&
            !Array.isArray(value);
    }

    function now() {
        const value = clock();
        if (!Number.isFinite(value)) {
            throw new ProviderError(
                'PROVIDER_CATALOG_UNAVAILABLE',
                'The local catalog clock is unavailable.'
            );
        }
        return value;
    }

    function beginRefresh(scope) {
        if (!validObject(scope)) {
            throw new TypeError('A host-owned catalog scope is required.');
        }
        generation(scope);
        const ticket = Object.freeze({});
        const state = { ticket, snapshot: null };
        scopes.set(scope, state);
        tickets.set(ticket, { scope, state });
        return ticket;
    }

    function commit(ticket, { extensionIds, conflicts } = {}) {
        const pending = validObject(ticket) ? tickets.get(ticket) : null;
        if (!pending) return false;

        tickets.delete(ticket);
        const { scope, state } = pending;
        if (scopes.get(scope) !== state || state.ticket !== ticket) {
            return false;
        }

        if (!Array.isArray(extensionIds) || !Array.isArray(conflicts) ||
            extensionIds.length > 10000 || conflicts.length > 10000) {
            throw new TypeError('Invalid catalog selection snapshot.');
        }

        const permittedIds = new Set();
        const conflictingIds = new Set();

        for (const id of extensionIds) {
            if (!parseModelId(id)) {
                throw new TypeError('Expected a projected extension ID.');
            }
            permittedIds.add(id);
        }

        for (const id of conflicts) {
            if (!parseModelId(id)) {
                throw new TypeError('Expected an extension conflict ID.');
            }
            conflictingIds.add(id);
            permittedIds.delete(id);
        }

        const issuedAt = now();
        if (scopes.get(scope) !== state) return false;

        state.snapshot = {
            permittedIds,
            conflictingIds,
            issuedAt,
            expiresAt: issuedAt + ttlMs
        };
        return true;
    }

    function invalidate(scope) {
        if (!validObject(scope)) return false;
        // Rotate the binding generation even if natural expiry has already
        // removed the snapshot and a new discovery has not committed yet.
        generations.delete(scope);
        const state = scopes.get(scope);
        if (!state) return false;
        tickets.delete(state.ticket);
        return scopes.delete(scope);
    }

    function check(scope, model) {
        const selected = parseModelId(model);
        if (!selected) return null;

        const state = validObject(scope) ? scopes.get(scope) : null;
        const snapshot = state?.snapshot;
        if (!snapshot) {
            throw new ProviderError(
                'PROVIDER_CATALOG_UNAVAILABLE',
                'Refresh the application model catalog before use.'
            );
        }

        let current;
        try {
            current = now();
        } catch (error) {
            if (scopes.get(scope) === state) invalidate(scope);
            throw error;
        }

        if (current < snapshot.issuedAt || scopes.get(scope) !== state) {
            if (scopes.get(scope) === state) invalidate(scope);
            throw new ProviderError(
                'PROVIDER_CATALOG_EXPIRED',
                'The catalog clock or state changed unexpectedly.'
            );
        }

        if (current >= snapshot.expiresAt) {
            // Expiry is not revocation. Preserve the binding generation but
            // consume the stale snapshot and distinguish this exact error.
            tickets.delete(state.ticket);
            scopes.delete(scope);
            const error = new ProviderError(
                'PROVIDER_CATALOG_EXPIRED',
                'The application model catalog has expired.'
            );
            naturalExpiryErrors.add(error);
            throw error;
        }

        if (snapshot.conflictingIds.has(selected.publicId)) {
            throw new ProviderError(
                'PROVIDER_MODEL_CONFLICT',
                'The model source is ambiguous.'
            );
        }

        if (!snapshot.permittedIds.has(selected.publicId)) {
            throw new ProviderError(
                'PROVIDER_MODEL_UNAVAILABLE',
                'The selected model is absent from the extension catalog.'
            );
        }

        // This return value only classifies an unambiguous selection.
        // The host still must authorize the actual inference request.
        return selected;
    }

    return Object.freeze({
        beginRefresh,
        commit,
        invalidate,
        check,
        generation,
        isNaturalExpiry
    });
}

module.exports = Object.freeze({ createCatalogSelection });