'use strict';

const { performance } = require('node:perf_hooks');
const { mergeModelCatalog } = require('./modelCatalog');

const EMPTY = Object.freeze([]);

function unchanged(catalog) {
    return Object.freeze({
        catalog,
        addedCount: 0,
        extensionIds: EMPTY,
        conflicts: EMPTY,
        diagnostics: EMPTY
    });
}

function safeDiagnostic(providerId, code) {
    return Object.freeze({ providerId, code });
}

/**
 * Internal application catalog coordinator.
 *
 * The host supplies an authorization scope independently of the HTTP
 * request body. No account identifiers, raw errors, credentials or model
 * input are included in diagnostics.
 *
 * This module has no HTTP routes and no process-global account state.
 */
function createCatalogCoordinator({
    registry,
    authorizeCatalog,
    canPublishProvider,
    timeoutMs = 2000
} = {}) {
    if (!registry ||
        typeof registry.registeredIds !== 'function' ||
        typeof registry.listModels !== 'function' ||
        typeof registry.validateCatalog !== 'function' ||
        typeof registry.isCatalogCurrent !== 'function') {
        throw new TypeError('A provider registry is required.');
    }

    if (typeof authorizeCatalog !== 'function') {
        throw new TypeError('A trusted catalog authorization policy is required.');
    }

    if (typeof canPublishProvider !== 'function') {
        throw new TypeError('A synchronous provider publication policy is required.');
    }

    if (!Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 || timeoutMs > 30000) {
        throw new RangeError('Invalid catalog timeout.');
    }

    async function loadOne(providerId, hostContext, signal, deadline, snapshot = null) {
        const remainingMs = deadline - performance.now();
        if (remainingMs <= 0) {
            return { diagnostic: safeDiagnostic(providerId, 'CATALOG_TIMEOUT') };
        }
        const controller = new AbortController();
        const combined = signal
            ? AbortSignal.any([signal, controller.signal])
            : controller.signal;

        let timer;
        let onAbort;

        try {
            combined.throwIfAborted();

            const interrupted = new Promise((_, reject) => {
                onAbort = () => reject(combined.reason);
                combined.addEventListener('abort', onAbort, { once: true });
                timer = setTimeout(() => controller.abort(), Math.ceil(remainingMs));
            });

            const work = Promise.resolve().then(async () => {
                combined.throwIfAborted();
                if (snapshot !== null) {
                    const accepted = await registry.validateCatalog(
                        providerId, snapshot.models, hostContext, combined
                    );
                    combined.throwIfAborted();
                    if (accepted !== true) {
                        throw new Error('Catalog validation failed');
                    }
                    return snapshot;
                }
                const models = await registry.listModels(
                    providerId, hostContext, combined
                );
                combined.throwIfAborted();
                return { providerId, models };
            });

            const contribution = await Promise.race([work, interrupted]);
            combined.throwIfAborted();
            if (performance.now() >= deadline) {
                controller.abort();
                return { diagnostic: safeDiagnostic(providerId, 'CATALOG_TIMEOUT') };
            }
            return { contribution };
        } catch (error) {
            if (signal?.aborted) signal.throwIfAborted();

            const code = controller.signal.aborted
                ? 'CATALOG_TIMEOUT'
                : error?.code === 'PROVIDER_ACCESS_DENIED'
                    ? 'CATALOG_ACCESS_DENIED'
                    : error?.code === 'PROVIDER_CHANGED'
                        ? 'CATALOG_PROVIDER_CHANGED'
                        : 'CATALOG_UNAVAILABLE';

            return { diagnostic: safeDiagnostic(providerId, code) };
        } finally {
            clearTimeout(timer);
            if (onAbort) combined.removeEventListener('abort', onAbort);
        }
    }

    async function extend(baseCatalog, { hostContext, signal } = {}) {
        signal?.throwIfAborted();

        const ids = registry.registeredIds();
        if (ids.length === 0 || hostContext == null) {
            return unchanged(baseCatalog);
        }

        // This policy must be a synchronous host-owned capability check.
        // Neither a model name nor a user-supplied flag grants access.
        let allowed;
        try {
            allowed = authorizeCatalog(hostContext);
        } catch {
            return unchanged(baseCatalog);
        }

        if (allowed !== true) return unchanged(baseCatalog);

        const startedAt = performance.now();
        const deadline = startedAt + timeoutMs;
        const discoveryDeadline = startedAt + timeoutMs * 0.75;
        // Each provider completes both stages independently. A slow
        // discovery must not consume another provider's validation window.
        // All branches share the same absolute deadline; Promise.all keeps
        // the registration order, not the completion order.
        const results = await Promise.all(ids.map(async providerId => {
            const result = await loadOne(
                providerId, hostContext, signal, discoveryDeadline
            );
            signal?.throwIfAborted();
            if (result.diagnostic) return result;

            return loadOne(
                providerId,
                hostContext,
                signal,
                deadline,
                result.contribution
            );
        }));

        signal?.throwIfAborted();

        // Revalidate after asynchronous discovery, before publishing results.
        try {
            if (authorizeCatalog(hostContext) !== true) {
                return unchanged(baseCatalog);
            }
        } catch {
            return unchanged(baseCatalog);
        }

        const contributions = [];
        const diagnostics = [];

        for (const result of results) {
            if (result.diagnostic) {
                diagnostics.push(result.diagnostic);
                continue;
            }

            const contribution = result.contribution;
            if (!registry.isCatalogCurrent(
                contribution.providerId, contribution.models, hostContext
            )) {
                diagnostics.push(safeDiagnostic(
                    contribution.providerId, 'CATALOG_PROVIDER_CHANGED'
                ));
                continue;
            }
            // No await between the final local policy check and merging.
            // Never accept a Promise or a truthy substitute as permission.
            let permitted = false;
            try {
                permitted = canPublishProvider(
                    hostContext, contribution.providerId
                ) === true;
            } catch {
                permitted = false;
            }
            if (!permitted) {
                diagnostics.push(safeDiagnostic(
                    contribution.providerId, 'CATALOG_ACCESS_DENIED'
                ));
                continue;
            }
            contributions.push(contribution);
        }

        signal?.throwIfAborted();
        const merged = mergeModelCatalog(baseCatalog, contributions);

        return Object.freeze({
            catalog: merged.catalog,
            addedCount: merged.addedCount,
            extensionIds: merged.extensionIds,
            conflicts: merged.conflicts,
            diagnostics: Object.freeze([
                ...diagnostics, ...merged.diagnostics
            ])
        });
    }

    return Object.freeze({ extend });
}

module.exports = { createCatalogCoordinator };