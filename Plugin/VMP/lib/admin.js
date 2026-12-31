'use strict';

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const PROFILE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const VERBOSITY_LEVELS = ['low', 'medium', 'high'];
const { PRESET_ID, presetName } = require('./providerManager');
const operations = new Set([
    'enable', 'disable', 'connect', 'activate', 'cancelSignIn', 'disconnect',
    'refreshModels', 'resumeAfterUsageReview', 'acknowledgePlanUse',
    'toggleModel', 'setModelReasoning', 'setReasoningSummary', 'testInference',
    'savePreset', 'removePreset'
]);
const phases = new Set([
    'initializing', 'disconnected', 'signing-in', 'connected',
    'plan-disabled', 'usage-paused', 'reauth-required', 'account-changed', 'closed'
]);
const errors = new Set([
    'VMP_INVALID_REQUEST', 'VMP_CLOSED', 'VMP_PROVIDER_BUSY',
    'VMP_PROVIDER_NOT_ENABLED', 'VMP_PROVIDER_NOT_INSTALLED',
    'VMP_PROVIDER_CONFLICT', 'VMP_PROVIDER_CHANGED',
    'VMP_PROVIDER_INITIALIZATION_FAILED', 'VMP_PROVIDER_CLEANUP_FAILED',
    'VMP_STATE_WRITE_FAILED',
    'VMP_PRESET_INVALID', 'VMP_PRESET_NAME_INVALID', 'VMP_PRESET_NAME_TAKEN',
    'VMP_PRESET_EMPTY', 'VMP_PRESET_NOT_FOUND',
    'VMP_ACTION_UNAVAILABLE', 'INVALID_PROVIDER_CONTRACT',
    'PROVIDER_NOT_READY', 'PROVIDER_CHANGED', 'PROVIDER_CATALOG_UNAVAILABLE',
    'PROVIDER_AUTH_REQUIRED', 'PROVIDER_ACCESS_DENIED', 'PROVIDER_RATE_LIMITED',
    'PROVIDER_USAGE_UNAVAILABLE', 'PROVIDER_QUOTA_EXCEEDED',
    'PROVIDER_UNSUPPORTED_CAPABILITY', 'PROVIDER_CONTEXT_BUDGET_EXCEEDED',
    'PROVIDER_RESPONSE_TIMEOUT', 'PROVIDER_UNAVAILABLE',
    'PLAN_ACCOUNT_BUSY', 'PLAN_ACCOUNT_CHANGED', 'PLAN_ACCOUNT_NOT_READY',
    'PLAN_STORAGE_PLATFORM_UNSUPPORTED', 'PLAN_STORAGE_PROTECTION_UNAVAILABLE',
    'PLAN_STORAGE_UNAVAILABLE', 'PLAN_STORAGE_UNREADABLE', 'PLAN_STORAGE_BUSY',
    'PLAN_STORAGE_DIRECTORY', 'PLAN_STORAGE_WRITE_FAILED', 'PLAN_STORAGE_COMMIT_FAILED',
    'PLAN_LOGIN_DECLINED', 'PLAN_LOGIN_CANCELLED', 'PLAN_LOGIN_TIMEOUT',
    'PLAN_LOGIN_LISTENER_FAILED', 'PLAN_LOGIN_BROWSER_FAILED',
    'PLAN_LOGIN_INVALID_CALLBACK', 'PLAN_LOGIN_GRANT_REJECTED',
    'PLAN_LOGIN_EXCHANGE_FAILED', 'PLAN_LOGIN_REJECTED',
    'PLAN_INVALID_CLIENT', 'PLAN_LOGIN_CONFIGURATION', 'PLAN_IDENTITY_UNCONFIRMED',
    'PLAN_INVALID_REGISTRATION',
    'PLAN_OAUTH_NETWORK', 'PLAN_OAUTH_TIMEOUT', 'PLAN_OIDC_DISCOVERY_FAILED',
    'PLAN_REGISTRATION_LIMIT', 'PLAN_REAUTH_REQUIRED', 'PLAN_USAGE_LIMIT',
    'PLAN_USAGE_UNAVAILABLE', 'PLAN_REFRESH_TIME_UNCONFIRMED'
]);

function fail(code) {
    throw Object.assign(new Error(code), { code });
}

function errorCode(error) {
    return errors.has(error?.code) ? error.code : 'VMP_OPERATION_FAILED';
}

function label(value, fallback, limit = 160) {
    return typeof value === 'string' && value.length > 0 && value.length <= limit &&
        !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ? value : fallback;
}

function safeUsageUrl(value) {
    if (typeof value !== 'string' || value.length > 300) return null;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password &&
            !url.search && !url.hash && !url.port ? url.href : null;
    } catch { return null; }
}

function positive(value) {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function choices(values, allowed) {
    if (!Array.isArray(values)) return null;
    return [...new Set(values.filter(value => allowed.includes(value)))];
}

function publicModel(row, hiddenSet, reasoningDefaults, expandedSet, fastSet, verbosityDefaults) {
    if (typeof row?.id !== 'string' || !MODEL.test(row.id)) return null;
    const levels = choices(row.reasoningLevels, REASONING_LEVELS);
    const savedEffort = reasoningDefaults && Object.hasOwn(reasoningDefaults, row.id)
        ? reasoningDefaults[row.id] : null;
    const reasoningEffort = typeof savedEffort === 'string' &&
        REASONING_LEVELS.includes(savedEffort) &&
        (!Array.isArray(levels) || levels.includes(savedEffort))
        ? savedEffort : null;
    return {
        id: row.id,
        displayName: label(row.displayName, row.id),
        visible: !(hiddenSet && hiddenSet.has(row.id)),
        contextWindow: positive(row.contextWindow),
        inputModalities: choices(row.inputModalities, ['text', 'image', 'file', 'audio', 'video']),
        supportedInput: choices(row.supportedInput, ['text', 'image', 'file', 'audio', 'video']),
        reasoningLevels: levels,
        reasoningEffort,
        fast: row.fast === true,
        expandReasoningVariants: Boolean(expandedSet && expandedSet.has(row.id)),
        // The fast default only applies when the catalog offers the priority tier.
        fastDefault: row.fast === true && Boolean(fastSet && fastSet.has(row.id)),
        // Verbosity is offered only when the provider declares support; null means not sent.
        verbosityLevels: row.verbosity === true ? [...VERBOSITY_LEVELS] : null,
        verbosity: row.verbosity === true && VERBOSITY_LEVELS.includes(verbosityDefaults?.[row.id])
            ? verbosityDefaults[row.id] : null
    };
}

function publicAccount(row) {
    if (typeof row?.id !== 'string' || !PROFILE.test(row.id)) return null;
    // Only accept an already masked account label; never expose raw identity.
    const email = typeof row.email === 'string' &&
        /^[^@\s]\*{3}@[^@\s]{1,255}$/u.test(row.email) ? row.email : null;
    return {
        id: row.id, label: label(row.label, '账号', 80), email,
        active: row.active === true, signedIn: row.signedIn === true
    };
}

function providerView(management, entry, operation) {
    const hiddenSet = new Set(Array.isArray(entry.hiddenModels) ? entry.hiddenModels : []);
    const expandedSet = new Set(Array.isArray(entry.expandedReasoningModels) ? entry.expandedReasoningModels : []);
    const fastSet = new Set(Array.isArray(entry.fastDefaults) ? entry.fastDefaults : []);
    const reasoningDefaults = entry.reasoningDefaults && typeof entry.reasoningDefaults === 'object'
        ? entry.reasoningDefaults : {};
    const verbosityDefaults = entry.verbosityDefaults && typeof entry.verbosityDefaults === 'object'
        ? entry.verbosityDefaults : {};
    const row = {
        providerId: entry.providerId,
        displayName: label(entry.displayName, entry.providerId, 120),
        version: label(entry.version, null, 64),
        enabled: entry.enabled === true,
        omitSampling: entry.omitSampling !== false,
        showReasoningSummary: entry.showReasoningSummary !== false,
        phase: entry.phase,
        error: entry.error ? errorCode({ code: entry.error }) : null,
        operation: operation ?? null,
        connection: null,
        models: null,
        // chatName is the full name shown in the model list.
        presets: Array.isArray(entry.presets) ? entry.presets.map(item => ({
            ...item, chatName: 'vmp/' + entry.providerId + '/' + presetName(item)
        })) : [],
        stats: entry.stats ?? null,
        actions: []
    };
    if (entry.phase === 'conflict' || entry.phase === 'disabling' ||
        entry.phase === 'enabling') return row;
    if (!row.enabled) {
        row.actions.push('enable');
        return row;
    }

    row.actions.push('disable');
    try {
        const api = management.provider(entry.providerId);
        const state = api.status();
        if (!state || typeof state !== 'object' || typeof state.then === 'function') {
            fail('INVALID_PROVIDER_CONTRACT');
        }
        const accounts = Array.isArray(state.accounts)
            ? state.accounts.slice(0, 32).map(publicAccount).filter(Boolean) : [];
        row.connection = {
            phase: phases.has(state.phase) ? state.phase : 'unknown',
            ready: state.ready === true,
            signedIn: state.signedIn === true,
            planEnabled: state.planEnabled === true,
            signInLabel: label(state.signInLabel, null, 60),
            usageUrl: safeUsageUrl(state.usageUrl),
            welcomePending: state.welcomePending === true && state.planEnabled === true,
            welcomeTitle: label(state.welcomeTitle, null, 100),
            welcomeMessage: label(state.welcomeMessage, null, 500),
            accounts,
            omitSampling: state.omitSampling === true,
            showReasoningSummary: entry.showReasoningSummary !== false,
            omittedParameters: choices(state.omittedParameters,
                ['temperature', 'top_p', 'top_k', 'max_tokens', 'max_completion_tokens']),
            lastError: state.lastError ? errorCode({ code: state.lastError }) : null
        };
        for (const action of ['connect', 'activate', 'cancelSignIn', 'disconnect',
            'refreshModels', 'resumeAfterUsageReview', 'acknowledgePlanUse', 'testInference']) {
            if (typeof api[action] === 'function') row.actions.push(action);
        }
        row.actions.push('toggleModel', 'setModelReasoning', 'setReasoningSummary', 'savePreset', 'removePreset');
        if (typeof api.models === 'function') {
            const catalog = api.models();
            if (catalog?.available === true && Array.isArray(catalog.models) &&
                catalog.models.length <= 1000) {
                row.models = {
                    updatedAt: positive(catalog.updatedAt),
                    items: catalog.models.map(item =>
                        publicModel(item, hiddenSet, reasoningDefaults, expandedSet, fastSet, verbosityDefaults)).filter(Boolean)
                };
            }
        }
    } catch (error) {
        row.error = errorCode(error);
    }
    return row;
}

function parseCommand(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !Object.hasOwn(body, 'action') || !operations.has(body.action)) {
        fail('VMP_INVALID_REQUEST');
    }
    const action = body.action;
    const allowed = action === 'connect' ? ['action', 'profileId', 'requestConsent'] :
        action === 'acknowledgePlanUse' || action === 'activate' ? ['action', 'profileId'] :
        action === 'enable' ? ['action', 'omitSampling', 'showReasoningSummary'] :
        action === 'toggleModel' ? ['action', 'modelId', 'visible'] :
        action === 'setModelReasoning' ? ['action', 'modelId', 'reasoningEffort', 'expandVariants', 'fast', 'verbosity'] :
        action === 'setReasoningSummary' ? ['action', 'enabled'] :
        action === 'savePreset' ? ['action', 'presetId', 'model', 'name', 'effort', 'verbosity', 'fast', 'visible'] :
        action === 'removePreset' ? ['action', 'presetId'] :
        action === 'testInference' ? ['action', 'model'] : ['action'];
    if (Object.keys(body).some(key => !allowed.includes(key))) fail('VMP_INVALID_REQUEST');
    const options = {};
    if (action === 'toggleModel') {
        if (typeof body.modelId !== 'string' || !MODEL.test(body.modelId) ||
            typeof body.visible !== 'boolean') fail('VMP_INVALID_REQUEST');
        options.modelId = body.modelId;
        options.visible = body.visible;
    }
    if (action === 'setModelReasoning') {
        if (typeof body.modelId !== 'string' || !MODEL.test(body.modelId)) {
            fail('VMP_INVALID_REQUEST');
        }
        const hasEffort = Object.hasOwn(body, 'reasoningEffort');
        const hasExpand = Object.hasOwn(body, 'expandVariants');
        const hasFast = Object.hasOwn(body, 'fast');
        const hasVerbosity = Object.hasOwn(body, 'verbosity');
        if (!hasEffort && !hasExpand && !hasFast && !hasVerbosity) fail('VMP_INVALID_REQUEST');
        options.modelId = body.modelId;
        if (hasEffort) {
            const effort = body.reasoningEffort;
            if (effort !== null && effort !== '' &&
                (typeof effort !== 'string' || !REASONING_LEVELS.includes(effort))) {
                fail('VMP_INVALID_REQUEST');
            }
            options.reasoningEffort = effort === '' ? null : effort;
        }
        if (hasExpand) {
            if (typeof body.expandVariants !== 'boolean') fail('VMP_INVALID_REQUEST');
            options.expandVariants = body.expandVariants;
        }
        if (hasFast) {
            if (typeof body.fast !== 'boolean') fail('VMP_INVALID_REQUEST');
            options.fast = body.fast;
        }
        // An empty string or null clears the verbosity default.
        if (hasVerbosity) {
            const value = body.verbosity;
            if (value !== null && value !== '' && !VERBOSITY_LEVELS.includes(value)) fail('VMP_INVALID_REQUEST');
            options.verbosity = value === '' ? null : value;
        }
    }
    if (action === 'testInference' && Object.hasOwn(body, 'model')) {
        if (body.model !== null && body.model !== '' &&
            (typeof body.model !== 'string' || !MODEL.test(body.model))) {
            fail('VMP_INVALID_REQUEST');
        }
        if (body.model) options.model = body.model;
    }
    if (action === 'acknowledgePlanUse' || action === 'activate') {
        if (!Object.hasOwn(body, 'profileId') || typeof body.profileId !== 'string' ||
            !PROFILE.test(body.profileId)) fail('VMP_INVALID_REQUEST');
        options.profileId = body.profileId;
    }
    if (action === 'connect') {
        if (Object.hasOwn(body, 'profileId')) {
            if (body.profileId !== null &&
                (typeof body.profileId !== 'string' || !PROFILE.test(body.profileId))) {
                fail('VMP_INVALID_REQUEST');
            }
            options.profileId = body.profileId;
        }
        if (Object.hasOwn(body, 'requestConsent')) {
            if (typeof body.requestConsent !== 'boolean') fail('VMP_INVALID_REQUEST');
            options.requestConsent = body.requestConsent;
        }
    }
    // Only types are checked here; name characters and clashes are checked by
    // the runtime against the catalog and reported as VMP_PRESET_* codes.
    if (action === 'savePreset' || action === 'removePreset') {
        if (Object.hasOwn(body, 'presetId')) {
            if (typeof body.presetId !== 'string' || !PRESET_ID.test(body.presetId)) fail('VMP_INVALID_REQUEST');
            options.id = body.presetId;
        } else if (action === 'removePreset') {
            fail('VMP_INVALID_REQUEST');
        }
    }
    if (action === 'savePreset') {
        if (!Object.hasOwn(body, 'presetId') && !Object.hasOwn(body, 'model')) fail('VMP_INVALID_REQUEST');
        if (Object.hasOwn(body, 'model')) {
            if (typeof body.model !== 'string' || !MODEL.test(body.model)) fail('VMP_INVALID_REQUEST');
            options.model = body.model;
        }
        if (Object.hasOwn(body, 'name')) {
            if (typeof body.name !== 'string' || body.name.length > 200) fail('VMP_INVALID_REQUEST');
            options.name = body.name;
        }
        for (const [key, allowed] of [['effort', REASONING_LEVELS], ['verbosity', VERBOSITY_LEVELS]]) {
            if (!Object.hasOwn(body, key)) continue;
            const value = body[key];
            if (value !== null && value !== '' && !allowed.includes(value)) fail('VMP_INVALID_REQUEST');
            options[key] = value === '' ? null : value;
        }
        for (const key of ['fast', 'visible']) {
            if (!Object.hasOwn(body, key)) continue;
            if (typeof body[key] !== 'boolean') fail('VMP_INVALID_REQUEST');
            options[key] = body[key];
        }
    }
    if (action === 'setReasoningSummary') {
        if (typeof body.enabled !== 'boolean') fail('VMP_INVALID_REQUEST');
        options.enabled = body.enabled;
    }
    if (action === 'enable' && Object.hasOwn(body, 'omitSampling')) {
        if (typeof body.omitSampling !== 'boolean') fail('VMP_INVALID_REQUEST');
        options.omitSampling = body.omitSampling;
    }
    if (action === 'enable' && Object.hasOwn(body, 'showReasoningSummary')) {
        if (typeof body.showReasoningSummary !== 'boolean') fail('VMP_INVALID_REQUEST');
        options.showReasoningSummary = body.showReasoningSummary;
    }
    return { action, options: Object.freeze(options) };
}

function createAdminService(management) {
    const jobs = new Map();
    let closed = false;
    let sequence = 0;

    function list() {
        if (closed) fail('VMP_CLOSED');
        const state = management.status();
        const entries = management.list();
        return {
            applicationConfigured: state.applicationConfigured === true,
            providers: entries.map(entry =>
                providerView(management, entry, jobs.get(entry.providerId)?.view))
        };
    }

    function start(id, body) {
        if (closed) fail('VMP_CLOSED');
        if (typeof id !== 'string' || !ID.test(id)) fail('VMP_INVALID_REQUEST');
        const { action, options } = parseCommand(body);
        const entry = management.list().find(item => item.providerId === id);
        if (!entry) fail('VMP_PROVIDER_NOT_INSTALLED');
        if (entry.phase === 'conflict') fail('VMP_PROVIDER_CONFLICT');

        const previous = jobs.get(id);
        if (action === 'cancelSignIn') {
            if (previous?.view.pending !== true || previous.view.action !== 'connect' ||
                management.provider(id).cancelSignIn?.() !== true) fail('VMP_ACTION_UNAVAILABLE');
            return previous.view;
        }
        if (previous?.view.pending) fail('VMP_PROVIDER_BUSY');
        const api = (action === 'enable' || action === 'disable' ||
            action === 'toggleModel' || action === 'setModelReasoning' ||
            action === 'setReasoningSummary' || action === 'savePreset' || action === 'removePreset')
            ? null : management.provider(id);
        if (api && typeof api[action] !== 'function') fail('VMP_ACTION_UNAVAILABLE');
        if (action === 'enable' && entry.enabled) fail('VMP_PROVIDER_BUSY');
        if (action === 'disable' && !entry.enabled) fail('VMP_PROVIDER_NOT_ENABLED');

        const serial = ++sequence;
        const job = { view: Object.freeze({ serial, action, pending: true }) };
        jobs.set(id, job);
        const finish = (ok, extra) => {
            if (closed || jobs.get(id) !== job) return;
            job.view = Object.freeze({ serial, action, pending: false, ok, ...extra });
        };
        Promise.resolve().then(async () => {
            if (closed) fail('VMP_CLOSED');
            let result;
            switch (action) {
            case 'enable':
                await management.enable(id, options);
                break;
            case 'disable':
                await management.disable(id);
                break;
            case 'connect':
                await api.connect(options);
                break;
            case 'activate':
                await api.activate(options);
                break;
            case 'disconnect':
                result = await api.disconnect();
                break;
            case 'acknowledgePlanUse':
                await api.acknowledgePlanUse(options);
                break;
            case 'refreshModels':
                await api.refreshModels();
                (management.invalidateCatalog ?? management.invalidate)?.();
                break;
            case 'resumeAfterUsageReview':
                if (api.resumeAfterUsageReview() !== true) fail('VMP_ACTION_UNAVAILABLE');
                (management.invalidateCatalog ?? management.invalidate)?.();
                break;
            case 'toggleModel':
                management.setModelVisibility(id, options.modelId, options.visible);
                break;
            case 'setModelReasoning':
                if (typeof management.setModelReasoning === 'function') {
                    management.setModelReasoning(id, options.modelId, {
                        hasEffort: Object.hasOwn(options, 'reasoningEffort'),
                        reasoningEffort: options.reasoningEffort,
                        hasExpand: Object.hasOwn(options, 'expandVariants'),
                        expandVariants: options.expandVariants,
                        hasFast: Object.hasOwn(options, 'fast'),
                        fast: options.fast,
                        hasVerbosity: Object.hasOwn(options, 'verbosity'),
                        verbosity: options.verbosity
                    });
                } else {
                    if (Object.hasOwn(options, 'reasoningEffort')) {
                        management.setModelReasoningEffort(id, options.modelId, options.reasoningEffort);
                    }
                    if (Object.hasOwn(options, 'expandVariants')) {
                        management.setModelReasoningExpanded(id, options.modelId, options.expandVariants);
                    }
                }
                break;
            case 'setReasoningSummary':
                management.setShowReasoningSummary(id, options.enabled);
                break;
            case 'savePreset':
                result = management.savePreset(id, options);
                break;
            case 'removePreset':
                management.removePreset(id, options.id);
                break;
            case 'testInference': {
                const targetModel = options.model ?? api.models?.()?.models?.[0]?.id;
                const defaultEffort = targetModel
                    ? management.getDefaultReasoningEffort?.(id, targetModel) : null;
                const testOpts = { ...options };
                if (defaultEffort) testOpts.reasoningEffort = defaultEffort;
                result = await api.testInference(testOpts);
                management.recordUsage?.(id, {
                    ok: true,
                    latencyMs: result?.latencyMs ?? null,
                    usage: result?.usage ?? null
                });
                break;
            }
            default:
                fail('VMP_INVALID_REQUEST');
            }
            finish(true, action === 'disconnect' ? {
                remoteRevocationConfirmed: result?.remoteRevocationConfirmed === true
            } : action === 'testInference' ? {
                testResult: result ?? null
            } : action === 'savePreset' ? {
                presetId: result?.id ?? null
            } : {});
        }).catch(error => finish(false, { error: errorCode(error) }));
        return job.view;
    }

    function close() {
        closed = true;
        jobs.clear();
    }
    return Object.freeze({ list, start, close });
}

function mountAdminRoutes(router, resolveAdmin) {
    function handle(write) {
        return (req, res) => {
            res.set('Cache-Control', 'private, no-store');
            try {
                const api = resolveAdmin();
                if (!api) return res.status(503).json({ error: 'VMP_CLOSED' });
                if (!write) return res.json(api.list());
                // Admin API is already protected by VCPToolBox admin authentication.
                if (!req.is('application/json') || req.get('X-VMP-Admin') !== '1') {
                    return res.status(403).json({ error: 'VMP_ADMIN_ORIGIN_REQUIRED' });
                }
                const job = api.start(req.params.providerId, req.body);
                return res.status(202).json({ operation: job });
            } catch (error) {
                const code = errorCode(error);
                const status = code === 'VMP_INVALID_REQUEST' ? 400 :
                    code === 'VMP_PROVIDER_NOT_INSTALLED' ? 404 :
                    code === 'VMP_OPERATION_FAILED' ? 500 : 409;
                return res.status(status).json({ error: code });
            }
        };
    }
    router.get('/vmp/providers', handle(false));
    router.post('/vmp/providers/:providerId/actions', handle(true));
}

module.exports = Object.freeze({ createAdminService, mountAdminRoutes });