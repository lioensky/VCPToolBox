'use strict';

const {
    createProviderManager, REASONING_LEVELS, VERBOSITY_LEVELS, MODEL_ID, PRESET_ID, presetName
} = require('./providerManager');
const {
    createProviderRegistry, parseModelId, ProviderError
} = require('../../../modules/modelProvider/providerRegistry');
const { createCatalogCoordinator } =
    require('../../../modules/modelProvider/catalogCoordinator');
const { createCatalogSelection } =
    require('../../../modules/modelProvider/catalogSelection');
const { bindHostProviderRequest } =
    require('../../../modules/modelProvider/hostRequestBinding');
const { projectProviderError } =
    require('../../../modules/modelProvider/providerErrors');

const LOCAL_CONTEXT = Object.freeze({ mode: 'local-personal' });
const LOCAL_SCOPE = Object.freeze({ scope: 'local-personal' });
const REASONING_SUFFIX_PATTERN = /^(.+?)(?:-(?:none|minimal|low|medium|high|xhigh|max)(?:-fast)?|-fast)$/;
const SUFFIX_TOKEN = /-(?:verbosity\((low|medium|high)\)|([a-z]+))(?=-|$)/y;

// Split the suffixes after a base model name. Any order, each kind at most
// once: -<level> (one the model accepts), -fast (priority tier offered) and
// -verbosity(low|medium|high) (provider declares support). Returns null when
// the rest does not parse completely.
function parseModelSuffix(rest, capability) {
    const out = { effort: null, fast: false, verbosity: null };
    SUFFIX_TOKEN.lastIndex = 0;
    while (SUFFIX_TOKEN.lastIndex < rest.length) {
        const match = SUFFIX_TOKEN.exec(rest);
        if (!match) return null;
        const [, verbosity, word] = match;
        if (verbosity) {
            if (out.verbosity || !capability.verbosity) return null;
            out.verbosity = verbosity;
        } else if (word === 'fast') {
            if (out.fast || !capability.fast) return null;
            out.fast = true;
        } else if (capability.levels.includes(word)) {
            if (out.effort) return null;
            out.effort = word;
        } else {
            return null;
        }
    }
    return out;
}

function fail(code) {
    throw Object.assign(new Error(code), { code });
}

// Which parameters a catalog row accepts, as parseModelSuffix expects them.
function capabilityOf(item) {
    return {
        levels: Array.isArray(item?.reasoningLevels)
            ? REASONING_LEVELS.filter(level => item.reasoningLevels.includes(level)) : [],
        fast: item?.fast === true,
        verbosity: item?.verbosity === true
    };
}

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
    let degradedProviders = new Set();
    let lastMissingModelRetryAt = 0;
    let revision = 0;
    let catalogRevision = 0;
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

    function invalidateCatalog() {
        catalogRevision++;
        selection = createCatalogSelection();
        refreshes = new WeakMap();
        degradedProviders = new Set();
    }

    function invalidate() {
        revision++;
        invalidateCatalog();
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
        onCatalogInvalidated: (_id, _gen, meta) => {
            if (meta?.catalogOnly) invalidateCatalog();
            else invalidate();
        }
    });

    const coordinator = createCatalogCoordinator({
        registry: manager.registry,
        authorizeCatalog: context => checked('authorizeCatalog', context),
        canPublishProvider: (context, id) =>
            checked('canPublishProvider', context, id),
        timeoutMs: 25000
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

    function mergeExtensionItems(base, extensionItems) {
        if (!Array.isArray(base?.data) || !Array.isArray(extensionItems) || extensionItems.length === 0) {
            return base;
        }
        const existing = new Set(base.data.map(item => item?.id).filter(id => typeof id === 'string'));
        const toAdd = extensionItems.filter(item => typeof item?.id === 'string' && !existing.has(item.id));
        if (toAdd.length === 0) return base;
        return { ...base, data: [...base.data, ...toAdd] };
    }

    function awaitDiscovery(promise, signal) {
        if (!signal) return promise;
        if (signal.aborted) return Promise.reject(signal.reason);
        return new Promise((resolve, reject) => {
            const onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            promise.then(
                value => { signal.removeEventListener('abort', onAbort); resolve(value); },
                error => { signal.removeEventListener('abort', onAbort); reject(error); }
            );
        });
    }

    async function refreshScopeCatalog(base, context, scope, activeSignal) {
        const owner = selection;
        const epoch = revision;
        let entry = refreshes.get(scope);
        if (!entry || entry.owner !== owner || entry.epoch !== epoch) {
            const discoverySignal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(25000)]);
            const promise = (async () => {
                const emptyBase = { object: 'list', data: [] };
                const result = await coordinator.extend(emptyBase, {
                    hostContext: context, signal: discoverySignal
                });
                discoverySignal.throwIfAborted();
                if (closed || selection !== owner || epoch !== revision ||
                    !checked('authorizeCatalog', context)) {
                    return null;
                }

                const filtered = filterHiddenExtensionModels(
                    emptyBase, result.catalog, result.extensionIds
                );
                const failedIds = new Set(
                    (result.diagnostics || [])
                        .map(diag => diag?.providerId)
                        .filter(id => typeof id === 'string')
                );
                if (filtered.extensionIds.length === 0 && failedIds.size > 0) {
                    degradedProviders = failedIds;
                    return null;
                }
                const ticket = owner.beginRefresh(scope);
                if (!owner.commit(ticket, {
                    extensionIds: filtered.extensionIds,
                    conflicts: result.conflicts
                })) return null;
                degradedProviders = failedIds;
                const extensionItems = Array.isArray(filtered.catalog?.data)
                    ? filtered.catalog.data : [];
                return { extensionItems, extensionIds: filtered.extensionIds, conflicts: result.conflicts };
            })().finally(() => {
                if (refreshes.get(scope) === entry) refreshes.delete(scope);
            });
            entry = { owner, epoch, promise };
            refreshes.set(scope, entry);
        }

        const discovered = await awaitDiscovery(entry.promise, activeSignal);
        activeSignal.throwIfAborted();
        if (!discovered || closed || selection !== owner || epoch !== revision ||
            !checked('authorizeCatalog', context)) return base;
        return mergeExtensionItems(base, discovered.extensionItems);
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

    // Map a free-order suffix name onto the listed form <base>[-<level>][-fast]
    // plus a verbosity value. Listed names and plain catalog ids stay as they are.
    function canonicalSelection(selected) {
        const { providerId, modelId } = selected;
        if (!modelId.includes('-')) return null;
        let items;
        try {
            items = manager.management(providerId).models?.()?.models;
        } catch {
            return null;
        }
        if (!Array.isArray(items) || items.some(item => item?.id === modelId)) return null;
        // A visible preset is listed under its own name.
        if (manager.findPreset(providerId, modelId)?.visible) return null;
        const bases = items
            .filter(item => typeof item?.id === 'string' && modelId.startsWith(item.id + '-'))
            .sort((a, b) => b.id.length - a.id.length);
        for (const item of bases) {
            const parsed = parseModelSuffix(modelId.slice(item.id.length), capabilityOf(item));
            if (!parsed) continue;
            const listed = item.id + (parsed.effort ? '-' + parsed.effort : '') + (parsed.fast ? '-fast' : '');
            if (listed === modelId && !parsed.verbosity) return null;
            return Object.freeze({
                selected: parseModelId('vmp/' + providerId + '/' + listed),
                verbosity: parsed.verbosity
            });
        }
        return null;
    }

    function friendlyBindingError(error, selected, fullModel) {
        if (!(error instanceof ProviderError)) return error;
        const providerId = selected.providerId;
        const modelId = selected.modelId;
        let providerStatus = null;
        let catalogView = null;
        try {
            const api = manager.management(providerId);
            providerStatus = api.status?.() ?? null;
            catalogView = api.models?.() ?? null;
        } catch {
            // Provider may be disabled or not expose management details.
        }

        let message = null;
        switch (error.code) {
        case 'PROVIDER_NOT_REGISTERED':
            message = `供应商「${providerId}」未启用或未注册，请在 VMP 模型供应商管理中开启。`;
            break;
        case 'PROVIDER_NOT_READY':
        case 'PROVIDER_AUTH_REQUIRED':
            if (providerStatus?.phase === 'reauth-required') {
                message = `供应商「${providerId}」授权已失效，请在 VMP 模型供应商管理中重新登录。`;
            } else if (providerStatus?.phase === 'plan-disabled') {
                message = `供应商「${providerId}」尚未授权套餐使用，请在 VMP 模型供应商管理中重新授权。`;
            } else if (providerStatus?.phase === 'disconnected') {
                message = `供应商「${providerId}」尚未登录账号，请在 VMP 模型供应商管理中先完成登录。`;
            } else {
                message = `供应商「${providerId}」暂未就绪，请稍后重试或检查 VMP 状态。`;
            }
            break;
        case 'PROVIDER_MODEL_UNAVAILABLE': {
            if (manager.isModelHidden(providerId, modelId)) {
                message = `模型「${fullModel}」已在 VMP 中隐藏，请先在 VMP 模型供应商管理中打开显示开关。`;
                break;
            }
            if (manager.findPreset(providerId, modelId)?.visible === false) {
                message = `预设「${fullModel}」已在 VMP 中隐藏，请先在 VMP 模型供应商管理中打开该预设的显示开关。`;
                break;
            }
            const suffixMatch = REASONING_SUFFIX_PATTERN.exec(modelId);
            if (suffixMatch) {
                const baseId = suffixMatch[1];
                const hasBase = Array.isArray(catalogView?.models) &&
                    catalogView.models.some(item => item?.id === baseId);
                if (hasBase && !manager.isReasoningExpanded(providerId, baseId)) {
                    message = `模型「${fullModel}」的推理档位后缀尚未展开，请在 VMP 模型供应商管理中为「${baseId}」开启「展开后缀」或添加预设。`;
                    break;
                }
            }
            if (catalogView && catalogView.available === false) {
                message = `供应商「${providerId}」的模型目录尚未同步完成，请稍后几秒重试或在 VMP 中点击「刷新模型」。`;
            } else {
                message = `模型「${fullModel}」不在当前可用目录中，请确认模型 ID 是否正确，或在 VMP 中点击「刷新模型」。`;
            }
            break;
        }
        case 'PROVIDER_BIND_TIMEOUT':
        case 'PROVIDER_RESPONSE_TIMEOUT':
            message = `连接供应商「${providerId}」准备超时，可能是网络或代理响应较慢，请稍后重试。`;
            break;
        case 'PROVIDER_CATALOG_UNAVAILABLE':
        case 'PROVIDER_CATALOG_EXPIRED':
            message = `供应商「${providerId}」的模型目录暂时不可用，请稍后重试或在 VMP 中点击「刷新模型」。`;
            break;
        default: {
            const projected = projectProviderError(error.code);
            message = projected.code === 'PROVIDER_UPSTREAM_FAILURE' && error.message
                ? error.message : projected.message;
            break;
        }
        }
        return new ProviderError(error.code, message);
    }

    async function bindExtensionInner({
        req, model, signal, semanticModelRouter, modelRedirectHandler,
        agentDelegation = false, occurrence = false, onProgress
    } = {}, retried = false) {
        const requested = parseModelId(model);
        if (!requested) return null;
        const canonical = canonicalSelection(requested);
        const selected = canonical?.selected ?? requested;
        const boundModel = selected.publicId;
        const verbosity = canonical?.verbosity ?? null;
        if (closed || !activeApplication || !(signal instanceof AbortSignal)) {
            throw new ProviderError('PROVIDER_ACCESS_DENIED',
                `扩展供应商「${selected.providerId}」当前不可用。`);
        }

        const active = AbortSignal.any([signal, shutdown.signal]);
        const mode = manager.toolMode(selected.providerId);
        if (!mode) {
            throw friendlyBindingError(
                new ProviderError('PROVIDER_NOT_REGISTERED', 'The extension provider is disabled.'),
                selected, model
            );
        }
        if (manager.isModelHidden(selected.providerId, selected.modelId)) {
            throw friendlyBindingError(
                new ProviderError('PROVIDER_MODEL_UNAVAILABLE', 'The selected extension model is hidden in VMP.'),
                selected, model
            );
        }

        const epoch = revision;
        const snapshot = selection;
        const stable = () => !closed && epoch === revision && !active.aborted;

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

        let binding;
        try {
            binding = await bindHostProviderRequest({
                config, req,
                requestedModel: boundModel,
                extensionSelection: selected,
                agentDelegation, occurrence,
                semanticModelRouter, modelRedirectHandler,
                signal: active,
                onProgress,
                throwIfRequestAborted: () => active.throwIfAborted(),
                ordinaryFetch: async () => {
                    throw new ProviderError('PROVIDER_BINDING_FAILED',
                        '不允许回退至普通计费渠道。');
                }
            });
        } catch (error) {
            const healable = error?.code === 'PROVIDER_MODEL_UNAVAILABLE' ||
                error?.code === 'PROVIDER_CATALOG_UNAVAILABLE' ||
                degradedProviders.has(selected.providerId);
            if (!retried && !active.aborted && healable &&
                !manager.isModelHidden(selected.providerId, selected.modelId) &&
                Date.now() - lastMissingModelRetryAt >= 15000) {
                lastMissingModelRetryAt = Date.now();
                try {
                    const api = manager.management(selected.providerId);
                    if (typeof api?.refreshModels === 'function') {
                        await api.refreshModels();
                    }
                } catch {
                    // Best effort self-heal; fall through to retry/friendly error.
                }
                if (!closed && !active.aborted) {
                    invalidateCatalog();
                    return bindExtensionInner({
                        req, model, signal, semanticModelRouter, modelRedirectHandler,
                        agentDelegation, occurrence, onProgress
                    }, true);
                }
            }
            if (error instanceof ProviderError) {
                throw friendlyBindingError(error, selected, model);
            }
            throw error;
        }
        if (!stable()) {
            binding.release();
            throw friendlyBindingError(
                new ProviderError('PROVIDER_CHANGED', 'Provider state changed during binding.'),
                selected, model
            );
        }

        // The host serializes the name the client asked for; send the listed
        // name instead, with the verbosity taken from the suffix.
        function rewriteBody(body) {
            if (typeof body !== 'string') return body;
            let parsed;
            try {
                parsed = JSON.parse(body);
            } catch {
                return body;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
                parsed.model !== model) return body;
            parsed.model = boundModel;
            if (verbosity) parsed.verbosity = verbosity;
            return JSON.stringify(parsed);
        }

        return Object.freeze({
            toolMode: mode,
            release: binding.release,
            async transport(_url, options) {
                if (!stable()) {
                    throw friendlyBindingError(
                        new ProviderError('PROVIDER_CHANGED', 'The original provider is no longer available.'),
                        selected, model
                    );
                }
                const startedAt = Date.now();
                try {
                    const response = await binding.transport(null, {
                        body: boundModel === model && !verbosity
                            ? options?.body : rewriteBody(options?.body),
                        signal: options?.signal
                    });
                    const isStream = response?.headers?.get?.('content-type')?.includes('text/event-stream') &&
                        typeof response?.body?.once === 'function';
                    if (isStream) {
                        let settled = false;
                        const settle = ok => {
                            if (settled) return;
                            settled = true;
                            manager.recordUsage(selected.providerId, {
                                ok,
                                latencyMs: Date.now() - startedAt
                            });
                        };
                        response.body.once('end', () => settle(true));
                        response.body.once('error', () => settle(false));
                        response.body.once('close', () => settle(false));
                    } else {
                        manager.recordUsage(selected.providerId, {
                            ok: true,
                            latencyMs: Date.now() - startedAt
                        });
                    }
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

    function bindExtension(options = {}) {
        return bindExtensionInner(options, false);
    }

    // Add or edit a preset. Parameters are checked against the current catalog;
    // the listed name may not clash with a base model, a suffix name or another
    // preset. With an id, only the given fields change.
    function savePreset(providerId, input = {}) {
        const all = manager.presets(providerId);
        let prev = null;
        if (input.id !== undefined) {
            if (typeof input.id !== 'string' || !PRESET_ID.test(input.id)) fail('VMP_PRESET_NOT_FOUND');
            prev = all.find(item => item.id === input.id);
            if (!prev) fail('VMP_PRESET_NOT_FOUND');
        }
        const draft = { name: '', effort: null, verbosity: null, fast: false, visible: true, ...prev };
        for (const key of ['model', 'name', 'effort', 'verbosity', 'fast', 'visible']) {
            if (Object.hasOwn(input, key)) draft[key] = input[key];
        }
        if (typeof draft.name === 'string') draft.name = draft.name.trim();
        if (draft.effort === '') draft.effort = null;
        if (draft.verbosity === '') draft.verbosity = null;
        if (typeof draft.name !== 'string' || (draft.name && !MODEL_ID.test(draft.name))) {
            fail('VMP_PRESET_NAME_INVALID');
        }
        if (typeof draft.fast !== 'boolean' || typeof draft.visible !== 'boolean') fail('VMP_PRESET_INVALID');

        const view = manager.management(providerId).models?.();
        if (view?.available !== true || !Array.isArray(view.models)) {
            throw new ProviderError('PROVIDER_CATALOG_UNAVAILABLE');
        }
        const rows = view.models.filter(row => typeof row?.id === 'string' && MODEL_ID.test(row.id));
        const row = rows.find(item => item.id === draft.model);
        if (!row) fail('VMP_PRESET_INVALID');
        const capability = capabilityOf(row);
        if ((draft.effort !== null && !capability.levels.includes(draft.effort)) ||
            (draft.verbosity !== null && (!capability.verbosity || !VERBOSITY_LEVELS.includes(draft.verbosity))) ||
            (draft.fast && !capability.fast)) fail('VMP_PRESET_INVALID');
        if (!draft.name && !draft.effort && !draft.fast && !draft.verbosity) fail('VMP_PRESET_EMPTY');

        const name = presetName(draft);
        if (name.length > 128) fail('VMP_PRESET_NAME_INVALID');
        if (rows.some(item => item.id === name) ||
            all.some(item => item.id !== draft.id && presetName(item) === name)) fail('VMP_PRESET_NAME_TAKEN');
        // A custom name may not read as a suffix name of any model, or it would
        // take over that hand-typed suffix.
        if (draft.name && rows.some(item => name.startsWith(item.id + '-') &&
            parseModelSuffix(name.slice(item.id.length), capabilityOf(item)))) fail('VMP_PRESET_NAME_TAKEN');
        return manager.savePreset(providerId, draft);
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
            setModelReasoning: manager.setModelReasoning,
            getDefaultFast: manager.getDefaultFast,
            setModelFastDefault: manager.setModelFastDefault,
            getDefaultVerbosity: manager.getDefaultVerbosity,
            setModelVerbosityDefault: manager.setModelVerbosityDefault,
            presets: manager.presets,
            savePreset,
            removePreset: manager.removePreset,
            getShowReasoningSummary: manager.getShowReasoningSummary,
            setShowReasoningSummary: manager.setShowReasoningSummary,
            recordUsage: manager.recordUsage,
            getStats: manager.getStats,
            invalidate,
            invalidateCatalog,
            status: () => Object.freeze({
                closed,
                revision,
                catalogRevision,
                applicationConfigured: activeApplication !== null && !closed
            })
        }),
        close
    });
}

module.exports = Object.freeze({ createVmpRuntime, createLocalPersonalApplication });
