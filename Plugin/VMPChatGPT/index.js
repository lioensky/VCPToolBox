'use strict';

const { createDefaultPlanStore } = require('./lib/planStore');
const { createPlanAccounts } = require('./lib/planAccounts');
const { createPlanProvider } = require('./lib/planProvider');
const { closeCachedAgent } = require('./lib/planProxy');

const descriptor = Object.freeze({
    version: 1,
    providerId: 'chatgpt-plan',
    serviceName: 'VMPChatGPT',
    displayName: 'VMP ChatGPT 订阅',
    toolMode: 'text-only'
});

let initialized = false;
let attached = null;
let draining = null;
let freezeDynamicInLoop = true;
let defaultShowReasoningSummary = true;

function parseBooleanConfig(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        if (s === 'true' || s === '1') return true;
        if (s === 'false' || s === '0') return false;
    }
    return fallback;
}

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function initialize(config = {}) {
    if (draining || attached) throw failure('PROVIDER_LIFECYCLE_BUSY');
    freezeDynamicInLoop = parseBooleanConfig(
        config?.VMP_FREEZE_DYNAMIC_IN_LOOP ?? process.env.VMP_FREEZE_DYNAMIC_IN_LOOP,
        true
    );
    defaultShowReasoningSummary = parseBooleanConfig(
        config?.VMP_SHOW_REASONING_SUMMARY ?? process.env.VMP_SHOW_REASONING_SUMMARY,
        true
    );
    initialized = true;
}

// Called by the backend VMP owner, never by a generic HTTP or tool route.
// The host owns routing and authorization. No host API keys enter this module.
async function attachVmp({ version, ProviderError, onChange, omitSampling = true } = {}) {
    if (!initialized || attached || draining) throw failure('PROVIDER_NOT_READY');
    if (version !== descriptor.version || typeof ProviderError !== 'function' ||
        typeof onChange !== 'function' || typeof omitSampling !== 'boolean') {
        throw failure('INVALID_PROVIDER_CONTRACT');
    }

    const record = { accounts: null, provider: null, generation: -1, closed: false };
    attached = record;
    const current = () => initialized && !record.closed && attached === record;
    let lastWarmAttemptAt = 0;
    let warmingProvider = null;
    let warmAttempts = 0;

    function warmCatalog(targetProvider, forceThrottle = false) {
        if (!current() || !targetProvider || record.provider !== targetProvider) return;
        const now = Date.now();
        if (warmingProvider === targetProvider) return;
        if (!forceThrottle && (warmAttempts >= 2 || now - lastWarmAttemptAt < 15000)) return;
        lastWarmAttemptAt = now;
        warmAttempts++;
        warmingProvider = targetProvider;
        Promise.resolve()
            .then(() => targetProvider.adapter.listModels({ signal: AbortSignal.timeout(25000) }))
            .then(() => {
                if (!current() || record.provider !== targetProvider) return;
                warmAttempts = 0;
                const st = accounts().status();
                try {
                    Promise.resolve(onChange(Object.freeze({
                        providerId: descriptor.providerId,
                        generation: st.generation,
                        ready: Boolean(st.ready && record.provider),
                        phase: st.phase
                    }))).catch(() => {});
                } catch { /* VMP separately checks adapter identity on every call. */ }
            })
            .catch(() => { /* Quietly stop looping after bounded attempts. */ })
            .finally(() => {
                if (warmingProvider === targetProvider) warmingProvider = null;
            });
    }

    function changed(state) {
        if (!current()) return;
        const rotate = record.generation !== state.generation;
        if (rotate || !state.ready) {
            const old = record.provider;
            record.provider = null;
            record.generation = state.generation;
            warmAttempts = 0;
            old?.owner.close();
        }
        if (state.ready && !record.provider && current()) {
            const connection = record.accounts.connection();
            if (connection) {
                record.provider = createPlanProvider({
                    connection,
                    ProviderError,
                    omitSampling,
                    freezeDynamicInLoop,
                    showReasoningSummary: defaultShowReasoningSummary
                });
                warmAttempts = 0;
                warmCatalog(record.provider, true);
            }
        }
        if (!current()) return;
        // Drop catalog snapshots on every connection transition. UI changes
        // never grant use of an account or select a different billing path.
        try {
            Promise.resolve(onChange(Object.freeze({
                providerId: descriptor.providerId,
                generation: state.generation,
                ready: Boolean(state.ready && record.provider),
                phase: state.phase
            }))).catch(() => {});
        } catch { /* VMP separately checks adapter identity on every call. */ }
    }

    function accounts() {
        if (!current() || !record.accounts) throw failure('PROVIDER_NOT_READY');
        return record.accounts;
    }

    function status() {
        const state = accounts().status();
        const provider = record.provider?.owner.inspect();
        return Object.freeze({
            ...state,
            signInLabel: 'Continue with ChatGPT',
            welcomeTitle: '正在使用你的 ChatGPT 套餐',
            welcomeMessage: '此应用中符合条件的请求将使用你的 ChatGPT 套餐或积分。你可以在 ChatGPT 设置中管理用量和应用访问权限。',
            ready: state.ready && provider?.ready === true,
            modelCount: provider?.modelCount ?? null,
            omittedParameters: provider?.omittedParameters ?? Object.freeze([]),
            omitSampling,
            defaultShowReasoningSummary
        });
    }

    try {
        const store = createDefaultPlanStore();
        record.accounts = createPlanAccounts({ store, onChange: changed });
        await record.accounts.initialize();
        if (!current()) throw failure('PROVIDER_CHANGED');
        return Object.freeze({
            descriptor,
            // Resolve the current adapter, not an adapter retained across sign-ins.
            get modelProvider() {
                return current() ? record.provider?.adapter ?? null : null;
            },
            management: Object.freeze({
                status,
                models() {
                    const state = accounts().status();
                    const view = record.provider?.owner.catalogView() ?? Object.freeze({
                        available: false, updatedAt: null, models: Object.freeze([])
                    });
                    if (state.ready && !state.lastError && record.provider && !view.available) {
                        warmCatalog(record.provider, false);
                    }
                    return view;
                },
                async refreshModels() {
                    accounts();
                    const provider = record.provider;
                    if (!provider) throw failure('PROVIDER_NOT_READY');
                    await provider.adapter.listModels({
                        signal: AbortSignal.timeout(30000),
                        force: true
                    });
                    if (!current() || record.provider !== provider) {
                        throw failure('PROVIDER_CHANGED');
                    }
                    warmAttempts = 0;
                    const view = provider.owner.catalogView();
                    if (!view.available) throw failure('PROVIDER_CATALOG_UNAVAILABLE');
                    return view;
                },
                async testInference({ model, reasoningEffort } = {}) {
                    accounts();
                    const provider = record.provider;
                    if (!provider) throw failure('PROVIDER_NOT_READY');
                    const view = provider.owner.catalogView();
                    const targetModel = typeof model === 'string' && model.trim()
                        ? model.trim()
                        : view.models[0]?.id;
                    if (!targetModel) throw failure('PROVIDER_CATALOG_UNAVAILABLE');
                    const targetMeta = view.models.find(item => item.id === targetModel);
                    const effectiveEffort = typeof reasoningEffort === 'string' &&
                        Array.isArray(targetMeta?.reasoningLevels) &&
                        targetMeta.reasoningLevels.includes(reasoningEffort)
                        ? reasoningEffort : null;
                    const startedAt = Date.now();
                    const controller = new AbortController();
                    const signal = AbortSignal.any([
                        controller.signal,
                        AbortSignal.timeout(45000)
                    ]);
                    const genRequest = {
                        model: targetModel,
                        stream: false,
                        reasoning_summary: false,
                        messages: [{ role: 'user', content: 'Reply with OK only.' }],
                        signal
                    };
                    if (effectiveEffort) genRequest.reasoning_effort = effectiveEffort;
                    const response = await provider.adapter.generate(genRequest, { signal });
                    const data = await response.json();
                    const reply = data?.choices?.[0]?.message?.content ?? '';
                    return Object.freeze({
                        model: targetModel,
                        reasoningEffort: effectiveEffort,
                        latencyMs: Date.now() - startedAt,
                        usage: data?.usage ?? null,
                        preview: String(reply).slice(0, 80)
                    });
                },
                async connect({ profileId = null, requestConsent = false } = {}) {
                    await accounts().connect({ profileId, requestConsent });
                    return status();
                },
                async activate({ profileId } = {}) {
                    await accounts().activate({ profileId });
                    return status();
                },
                acknowledgePlanUse: options => accounts().acknowledgePlanUse(options),
                cancelSignIn: () => accounts().cancelSignIn(),
                disconnect: () => accounts().disconnect(),
                resumeAfterUsageReview: () => accounts().resumeAfterUsageReview()
            }),
            detach: () => detach(record)
        });
    } catch (error) {
        await detach(record).catch(() => {});
        throw failure([
            'PLAN_STORAGE_PLATFORM_UNSUPPORTED', 'PLAN_STORAGE_PROTECTION_UNAVAILABLE',
            'PLAN_STORAGE_DIRECTORY', 'PLAN_STORAGE_BUSY', 'PLAN_STORAGE_UNREADABLE',
            'PLAN_STORAGE_UNAVAILABLE', 'PROVIDER_CHANGED'
        ].includes(error?.code) ? error.code : 'PROVIDER_INITIALIZATION_FAILED');
    }
}

function detach(record) {
    if (!record || attached !== record) return Promise.resolve(false);
    if (draining) return draining;
    record.closed = true;
    draining = Promise.resolve().then(async () => {
        try {
            record.provider?.owner.close();
        } finally {
            record.provider = null;
            await record.accounts?.close();
        }
        return true;
    }).finally(() => {
        record.accounts = null;
        if (attached === record) attached = null;
        draining = null;
    });
    return draining;
}

function shutdown() {
    initialized = false;
    closeCachedAgent();
    return detach(attached);
}

module.exports = Object.freeze({ initialize, shutdown, descriptor, attachVmp });