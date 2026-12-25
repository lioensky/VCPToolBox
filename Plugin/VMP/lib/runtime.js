'use strict';

const { createProviderManager } = require('./providerManager');
const {
    createProviderRegistry, parseModelId, ProviderError
} = require('../../../modules/modelProvider/providerRegistry');
const { createCatalogCoordinator } =
    require('../../../modules/modelProvider/catalogCoordinator');
const { createCatalogSelection } =
    require('../../../modules/modelProvider/catalogSelection');
const { bindHostProviderRequest } =
    require('../../../modules/modelProvider/hostRequestBinding');

const LOCAL_CONTEXT = Object.freeze({ mode: 'local-personal' });
const LOCAL_SCOPE = Object.freeze({ scope: 'local-personal' });

// Default local-personal application policy: allows explicitly selected
// vmp/<provider>/<model> requests on this machine without modifying VCPChat.
// Ordinary New API channels remain completely untouched and never fall back.
function createLocalPersonalApplication() {
    return Object.freeze({
        resolveContext: () => LOCAL_CONTEXT,
        resolveScope: () => LOCAL_SCOPE,
        authorize: async () => true,
        authorizeCatalog: () => true,
        canPublishProvider: () => true,
        allowSelection: () => true
    });
}

function createVmpRuntime({
    pluginManager,
    application = createLocalPersonalApplication(),
    stateFile
} = {}) {
    let closed = false;
    let selection = createCatalogSelection();
    let refreshes = new WeakMap();
    let revision = 0;
    const shutdown = new AbortController();

    const activeApplication = application === false ? null : application;

    if (activeApplication !== null) {
        for (const key of [
            'resolveContext', 'resolveScope', 'authorize',
            'authorizeCatalog', 'canPublishProvider', 'allowSelection'
        ]) {
            if (typeof activeApplication[key] !== 'function') {
                throw new TypeError('Incomplete VMP application integration.');
            }
        }
    }

    function checked(name, ...args) {
        if (closed || !activeApplication) return false;
        try {
            const value = activeApplication[name](...args);
            if (value && typeof value.then === 'function') {
                Promise.resolve(value).catch(() => {});
            }
            return value === true && !closed;
        } catch {
            return false;
        }
    }

    function resolve(name, value) {
        if (closed || !activeApplication) return null;
        try {
            const result = activeApplication[name](value);
            if (result && typeof result.then === 'function') {
                Promise.resolve(result).catch(() => {});
                return null;
            }
            return result && typeof result === 'object' &&
                !Array.isArray(result) && !closed ? result : null;
        } catch {
            return null;
        }
    }

    function invalidate() {
        revision++;
        selection = createCatalogSelection();
        refreshes = new WeakMap();
    }

    const manager = createProviderManager({
        pluginManager,
        createProviderRegistry,
        ProviderError,
        ...(stateFile !== undefined ? { stateFile } : {}),
        authorize: async input => {
            if (closed || !activeApplication || input.signal?.aborted) return false;
            const accepted = await activeApplication.authorize(input);
            return accepted === true && !closed && !input.signal?.aborted;
        },
        onCatalogInvalidated: invalidate
    });

    const coordinator = createCatalogCoordinator({
        registry: manager.registry,
        authorizeCatalog: context => checked('authorizeCatalog', context),
        canPublishProvider: (context, id) =>
            checked('canPublishProvider', context, id),
        timeoutMs: 15000
    });

    function filterHiddenExtensionModels(base, extended, extensionIds) {
        if (!Array.isArray(extended?.data)) return { catalog: extended, extensionIds };
        const baseLen = Array.isArray(base?.data) ? base.data.length : 0;
        const keptBase = extended.data.slice(0, baseLen);
        const appended = extended.data.slice(baseLen);
        const visibleAppended = [];
        const visibleIds = new Set();

        for (const item of appended) {
            const parsed = parseModelId(item?.id);
            if (parsed && manager.isModelHidden(parsed.providerId, parsed.modelId)) {
                continue;
            }
            visibleAppended.push(item);
            if (typeof item?.id === 'string') visibleIds.add(item.id);
        }

        const filteredIds = [...(extensionIds || [])].filter(id => visibleIds.has(id));
        if (visibleAppended.length === 0) {
            return { catalog: base, extensionIds: filteredIds };
        }
        return {
            catalog: { ...extended, data: [...keptBase, ...visibleAppended] },
            extensionIds: filteredIds
        };
    }

    async function refreshScopeCatalog(base, context, scope, activeSignal) {
        const owner = selection;
        const epoch = revision;
        const attempt = Object.freeze({});
        refreshes.set(scope, attempt);
        try {
            const result = await coordinator.extend(base, {
                hostContext: context, signal: activeSignal
            });
            activeSignal.throwIfAborted();
            if (closed || selection !== owner || epoch !== revision ||
                refreshes.get(scope) !== attempt ||
                !checked('authorizeCatalog', context)) return base;

            const filtered = filterHiddenExtensionModels(
                base, result.catalog, result.extensionIds
            );
            const ticket = owner.beginRefresh(scope);
            if (!owner.commit(ticket, {
                extensionIds: filtered.extensionIds,
                conflicts: result.conflicts
            })) return base;
            return filtered.catalog;
        } finally {
            if (refreshes.get(scope) === attempt) refreshes.delete(scope);
        }
    }

    async function extendCatalog(base, req, signal) {
        if (closed || !activeApplication || !Array.isArray(base?.data)) return base;
        const context = resolve('resolveContext', req);
        if (!context || !checked('authorizeCatalog', context)) return base;
        const scope = resolve('resolveScope', context);
        if (!scope) return base;

        const active = signal instanceof AbortSignal
            ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
        active.throwIfAborted();

        try {
            return await refreshScopeCatalog(base, context, scope, active);
        } catch {
            if (signal?.aborted) signal.throwIfAborted();
            return base;
        }
    }

    async function bindExtension({
        req, model, signal, semanticModelRouter, modelRedirectHandler,
        agentDelegation = false, occurrence = false
    } = {}) {
        const selected = parseModelId(model);
        if (!selected) return null;
        if (closed || !activeApplication || !(signal instanceof AbortSignal)) {
            throw new ProviderError('PROVIDER_ACCESS_DENIED',
                'Extension provider is unavailable.');
        }

        const active = AbortSignal.any([signal, shutdown.signal]);
        const epoch = revision;
        const snapshot = selection;
        const stable = () => !closed && epoch === revision &&
            selection === snapshot && !active.aborted;
        const mode = manager.toolMode(selected.providerId);
        if (!mode) {
            throw new ProviderError('PROVIDER_NOT_REGISTERED',
                'The extension provider is disabled.');
        }
        if (manager.isModelHidden(selected.providerId, selected.modelId)) {
            throw new ProviderError('PROVIDER_MODEL_UNAVAILABLE',
                'The selected extension model is hidden in VMP.');
        }

        const config = Object.freeze({
            providerRegistry: manager.registry,
            catalogSelection: snapshot,
            catalogRefresh: Object.freeze({
                request: async ({ hostContext, scope, signal: refreshSignal }) => {
                    await refreshScopeCatalog(
                        { object: 'list', data: [] },
                        hostContext,
                        scope,
                        refreshSignal
                    );
                }
            }),
            resolveProviderHostContext: request =>
                stable() ? resolve('resolveContext', request) : null,
            resolveCatalogScope: context =>
                stable() ? resolve('resolveScope', context) : null,
            allowProviderSelection: (context, id) =>
                stable() && checked('allowSelection', context, id)
        });

        const binding = await bindHostProviderRequest({
            config, req,
            requestedModel: model,
            extensionSelection: selected,
            agentDelegation, occurrence,
            semanticModelRouter, modelRedirectHandler,
            signal: active,
            throwIfRequestAborted: () => active.throwIfAborted(),
            ordinaryFetch: async () => {
                throw new ProviderError('PROVIDER_BINDING_FAILED',
                    'Billing fallback is not permitted.');
            }
        });
        if (!stable()) {
            binding.release();
            throw new ProviderError('PROVIDER_CHANGED',
                'Provider state changed during binding.');
        }

        return Object.freeze({
            toolMode: mode,
            release: binding.release,
            async transport(_url, options) {
                if (!stable()) {
                    throw new ProviderError('PROVIDER_CHANGED',
                        'The original provider is no longer available.');
                }
                const startedAt = Date.now();
                try {
                    const response = await binding.transport(null, {
                        body: options?.body,
                        signal: options?.signal
                    });
                    manager.recordUsage(selected.providerId, {
                        ok: true,
                        latencyMs: Date.now() - startedAt
                    });
                    return response;
                } catch (error) {
                    manager.recordUsage(selected.providerId, {
                        ok: false,
                        latencyMs: Date.now() - startedAt
                    });
                    throw error;
                }
            }
        });
    }

    async function close() {
        if (!closed) {
            closed = true;
            shutdown.abort();
            invalidate();
        }
        return manager.close();
    }

    return Object.freeze({
        host: Object.freeze({
            extendCatalog, bindExtension
        }),
        management: Object.freeze({
            list: manager.list,
            enable: manager.enable,
            disable: manager.disable,
            restore: manager.restore,
            reconcile: manager.reconcile,
            provider: manager.management,
            setModelVisibility: manager.setModelVisibility,
            getDefaultReasoningEffort: manager.getDefaultReasoningEffort,
            setModelReasoningEffort: manager.setModelReasoningEffort,
            setModelReasoningExpanded: manager.setModelReasoningExpanded,
            getShowReasoningSummary: manager.getShowReasoningSummary,
            setShowReasoningSummary: manager.setShowReasoningSummary,
            recordUsage: manager.recordUsage,
            getStats: manager.getStats,
            invalidate,
            status: () => Object.freeze({
                closed,
                revision,
                applicationConfigured: activeApplication !== null && !closed
            })
        }),
        close
    });
}

module.exports = Object.freeze({ createVmpRuntime, createLocalPersonalApplication });
