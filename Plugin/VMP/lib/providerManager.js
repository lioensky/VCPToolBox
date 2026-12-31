'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SERVICE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const REASONING_LEVELS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const FAST_SUFFIX = '-fast';
const REASONING_LEVEL_SET = new Set(REASONING_LEVELS);
// Response verbosity, sent as Responses text.verbosity.
const VERBOSITY_LEVELS = Object.freeze(['low', 'medium', 'high']);
const VERBOSITY_LEVEL_SET = new Set(VERBOSITY_LEVELS);

function fail(code) {
    throw Object.assign(new Error(code), { code });
}

// A preset is a base model plus fixed parameters, listed under its own name.
// Without a custom name it uses the suffix form, e.g. gpt-x-high-fast.
const PRESET_ID = /^p[a-f0-9]{8,32}$/;
function presetName(preset) {
    if (preset.name) return preset.name;
    return preset.model + (preset.effort ? '-' + preset.effort : '') + (preset.fast ? FAST_SUFFIX : '') +
        (preset.verbosity ? `-verbosity(${preset.verbosity})` : '');
}

function cleanPreset(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !PRESET_ID.test(raw.id) ||
        typeof raw.model !== 'string' || !MODEL_ID.test(raw.model)) return null;
    return {
        id: raw.id,
        model: raw.model,
        name: typeof raw.name === 'string' && MODEL_ID.test(raw.name) ? raw.name : '',
        effort: REASONING_LEVEL_SET.has(raw.effort) ? raw.effort : null,
        verbosity: VERBOSITY_LEVEL_SET.has(raw.verbosity) ? raw.verbosity : null,
        fast: raw.fast === true,
        visible: raw.visible !== false
    };
}

function cleanPresets(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const preset = cleanPreset(raw);
        if (!preset || seen.has(preset.id)) continue;
        seen.add(preset.id);
        out.push(preset);
    }
    return out;
}

function defaultStateFile() {
    if (process.platform === 'win32' && process.env.LOCALAPPDATA &&
        path.isAbsolute(process.env.LOCALAPPDATA)) {
        return path.join(process.env.LOCALAPPDATA, 'VCPToolBox', 'VMP', 'state.json');
    }
    return path.join(os.homedir(), '.vcptoolbox', 'vmp', 'state.json');
}

function loadPersistedState(stateFile) {
    if (!stateFile) return { providers: {} };
    try {
        if (!fs.existsSync(stateFile)) return { providers: {} };
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            !parsed.providers || typeof parsed.providers !== 'object' ||
            Array.isArray(parsed.providers)) {
            return { providers: {} };
        }
        return { providers: parsed.providers };
    } catch {
        return { providers: {} };
    }
}

function savePersistedState(stateFile, data, { throwOnError = false } = {}) {
    if (!stateFile) return;
    const tmp = stateFile + '.' + crypto.randomUUID() + '.tmp';
    try {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmp, stateFile);
    } catch {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        if (throwOnError) fail('VMP_STATE_WRITE_FAILED');
    }
}

function describe(name, row) {
    const manifest = row?.manifest;
    const service = row?.module;
    const declaration = manifest?.vmpProvider;
    if (!manifest || !service || !declaration ||
        name === 'VMP' || !SERVICE_NAME.test(name) ||
        manifest.name !== name || manifest.isDistributed === true ||
        manifest.pluginType !== 'service' ||
        manifest.communication?.protocol !== 'direct' ||
        declaration.version !== 1 ||
        typeof declaration.providerId !== 'string' ||
        !PROVIDER_ID.test(declaration.providerId)) return null;

    const descriptor = service.descriptor;
    if (!descriptor || !Object.isFrozen(descriptor) ||
        descriptor.version !== 1 ||
        descriptor.providerId !== declaration.providerId ||
        descriptor.serviceName !== name ||
        typeof service.attachVmp !== 'function' ||
        !['text-only', 'explicit-native'].includes(descriptor.toolMode)) {
        return null;
    }
    const label = descriptor.displayName;
    return Object.freeze({
        providerId: declaration.providerId,
        serviceName: name,
        displayName: typeof label === 'string' && label.trim() &&
            label.length <= 120 && !/\p{Cc}/u.test(label) ? label.trim() : name,
        version: typeof manifest.version === 'string'
            ? manifest.version.slice(0, 64) : null,
        toolMode: descriptor.toolMode
    });
}

function createProviderManager({
    pluginManager, createProviderRegistry, ProviderError, authorize,
    onCatalogInvalidated, stateFile = defaultStateFile()
} = {}) {
    if (!(pluginManager?.serviceModules instanceof Map) ||
        typeof pluginManager.getServiceModule !== 'function' ||
        typeof createProviderRegistry !== 'function' ||
        typeof ProviderError !== 'function' ||
        typeof authorize !== 'function' ||
        typeof onCatalogInvalidated !== 'function') {
        fail('VMP_INVALID_DEPENDENCIES');
    }

    const persisted = loadPersistedState(stateFile);
    const records = new Map();
    const attachedServices = new Map();
    const wrappedAdapters = new WeakMap();
    const failures = new Map();
    const statsByProvider = new Map();
    let closed = false;
    let shutdownPromise = null;
    let generation = 0;

    function providerConfig(id) {
        if (!persisted.providers[id] || typeof persisted.providers[id] !== 'object') {
            persisted.providers[id] = {
                enabled: false,
                omitSampling: true,
                hiddenModels: [],
                reasoningDefaults: {},
                expandedReasoningModels: [],
                fastDefaults: [],
                verbosityDefaults: {},
                presets: []
            };
        }
        const entry = persisted.providers[id];
        if (!Array.isArray(entry.hiddenModels)) entry.hiddenModels = [];
        if (typeof entry.omitSampling !== 'boolean') entry.omitSampling = true;
        if (entry.showReasoningSummary !== undefined && typeof entry.showReasoningSummary !== 'boolean') {
            delete entry.showReasoningSummary;
        }
        if (!entry.reasoningDefaults || typeof entry.reasoningDefaults !== 'object' || Array.isArray(entry.reasoningDefaults)) {
            entry.reasoningDefaults = {};
        } else {
            for (const [k, v] of Object.entries(entry.reasoningDefaults)) {
                if (!MODEL_ID.test(k) || typeof v !== 'string' || !REASONING_LEVEL_SET.has(v)) {
                    delete entry.reasoningDefaults[k];
                }
            }
        }
        if (!Array.isArray(entry.expandedReasoningModels)) {
            entry.expandedReasoningModels = [];
        } else {
            entry.expandedReasoningModels = [...new Set(entry.expandedReasoningModels.filter(m => typeof m === 'string' && MODEL_ID.test(m)))];
        }
        entry.fastDefaults = Array.isArray(entry.fastDefaults)
            ? [...new Set(entry.fastDefaults.filter(m => typeof m === 'string' && MODEL_ID.test(m)))] : [];
        if (!entry.verbosityDefaults || typeof entry.verbosityDefaults !== 'object' || Array.isArray(entry.verbosityDefaults)) {
            entry.verbosityDefaults = {};
        } else {
            for (const [k, v] of Object.entries(entry.verbosityDefaults)) {
                if (!MODEL_ID.test(k) || !VERBOSITY_LEVEL_SET.has(v)) delete entry.verbosityDefaults[k];
            }
        }
        entry.presets = cleanPresets(entry.presets);
        return entry;
    }

    function flushState(opts) {
        savePersistedState(stateFile, persisted, opts);
    }

    function ensureStats(id) {
        let s = statsByProvider.get(id);
        if (!s) {
            s = {
                requests: 0,
                succeeded: 0,
                failed: 0,
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                cachedTokens: 0,
                reasoningTokens: 0,
                lastLatencyMs: null
            };
            statsByProvider.set(id, s);
        }
        return s;
    }

    function recordUsage(id, { ok = true, latencyMs = null, usage = null, countRequest = true } = {}) {
        if (!PROVIDER_ID.test(id)) return;
        const s = ensureStats(id);
        if (countRequest !== false) {
            s.requests += 1;
            if (ok) s.succeeded += 1;
            else s.failed += 1;
        }
        if (Number.isFinite(latencyMs) && latencyMs >= 0) {
            s.lastLatencyMs = Math.round(latencyMs);
        }
        if (usage && typeof usage === 'object') {
            if (Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens > 0) {
                s.promptTokens += usage.prompt_tokens;
            }
            if (Number.isSafeInteger(usage.completion_tokens) && usage.completion_tokens > 0) {
                s.completionTokens += usage.completion_tokens;
            }
            if (Number.isSafeInteger(usage.total_tokens) && usage.total_tokens > 0) {
                s.totalTokens += usage.total_tokens;
            }
            const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens;
            if (Number.isSafeInteger(cached) && cached > 0) {
                s.cachedTokens += cached;
            }
            const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens;
            if (Number.isSafeInteger(reasoning) && reasoning > 0) {
                s.reasoningTokens += reasoning;
            }
        }
    }

    function getStats(id) {
        const s = statsByProvider.get(id);
        return Object.freeze(s ? { ...s } : {
            requests: 0, succeeded: 0, failed: 0,
            promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cachedTokens: 0, reasoningTokens: 0,
            lastLatencyMs: null
        });
    }

    function getShowReasoningSummary(id, fallback = true) {
        const raw = persisted.providers[id]?.showReasoningSummary;
        return typeof raw === 'boolean' ? raw : Boolean(fallback);
    }

    function setShowReasoningSummary(id, enabled) {
        assertId(id);
        if (typeof enabled !== 'boolean') {
            fail('VMP_INVALID_REQUEST');
        }
        const cfg = providerConfig(id);
        const hadPrev = Object.hasOwn(cfg, 'showReasoningSummary');
        const prev = cfg.showReasoningSummary;
        if (hadPrev && prev === enabled) {
            return Object.freeze({ showReasoningSummary: enabled });
        }
        cfg.showReasoningSummary = enabled;
        try {
            flushState({ throwOnError: true });
        } catch (error) {
            if (hadPrev) cfg.showReasoningSummary = prev;
            else delete cfg.showReasoningSummary;
            throw error;
        }
        return Object.freeze({ showReasoningSummary: enabled });
    }

    function hiddenModels(id) {
        const entry = persisted.providers[id];
        return new Set(Array.isArray(entry?.hiddenModels) ? entry.hiddenModels : []);
    }

    function getReasoningDefaults(id) {
        const entry = persisted.providers[id];
        const raw = entry?.reasoningDefaults;
        const clean = {};
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [k, v] of Object.entries(raw)) {
                if (MODEL_ID.test(k) && typeof v === 'string' && REASONING_LEVEL_SET.has(v)) {
                    clean[k] = v;
                }
            }
        }
        return Object.freeze(clean);
    }

    function getDefaultReasoningEffort(id, modelId) {
        if (typeof modelId !== 'string' || !MODEL_ID.test(modelId)) return null;
        const raw = persisted.providers[id]?.reasoningDefaults?.[modelId];
        return typeof raw === 'string' && REASONING_LEVEL_SET.has(raw) ? raw : null;
    }

    function setModelReasoningEffort(id, modelId, effort) {
        return setModelReasoning(id, modelId, {
            hasEffort: true, reasoningEffort: effort
        });
    }

    function expandedReasoningModels(id) {
        const entry = persisted.providers[id];
        const raw = Array.isArray(entry?.expandedReasoningModels) ? entry.expandedReasoningModels : [];
        return new Set(raw.filter(m => typeof m === 'string' && MODEL_ID.test(m)));
    }

    function isReasoningExpanded(id, modelId) {
        return expandedReasoningModels(id).has(modelId);
    }

    function setModelReasoningExpanded(id, modelId, expanded) {
        return setModelReasoning(id, modelId, {
            hasExpand: true, expandVariants: expanded
        });
    }

    // Fast default: a plain base model name gets service_tier: priority like its -fast variant.
    function fastDefaults(id) {
        const entry = persisted.providers[id];
        const raw = Array.isArray(entry?.fastDefaults) ? entry.fastDefaults : [];
        return new Set(raw.filter(m => typeof m === 'string' && MODEL_ID.test(m)));
    }

    function getDefaultFast(id, modelId) {
        return typeof modelId === 'string' && fastDefaults(id).has(modelId);
    }

    function setModelFastDefault(id, modelId, fast) {
        return setModelReasoning(id, modelId, { hasFast: true, fast });
    }

    // Verbosity default: used when the name has no -verbosity(...) suffix; unset means not sent.
    function getVerbosityDefaults(id) {
        const raw = persisted.providers[id]?.verbosityDefaults;
        const clean = {};
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [k, v] of Object.entries(raw)) {
                if (MODEL_ID.test(k) && VERBOSITY_LEVEL_SET.has(v)) clean[k] = v;
            }
        }
        return Object.freeze(clean);
    }

    function getDefaultVerbosity(id, modelId) {
        if (typeof modelId !== 'string' || !MODEL_ID.test(modelId)) return null;
        const raw = persisted.providers[id]?.verbosityDefaults?.[modelId];
        return VERBOSITY_LEVEL_SET.has(raw) ? raw : null;
    }

    function setModelVerbosityDefault(id, modelId, verbosity) {
        return setModelReasoning(id, modelId, { hasVerbosity: true, verbosity });
    }

    // Presets are stored here; catalog checks (levels, fast, name clashes) live in the runtime.
    function presets(id) {
        return Object.freeze(cleanPresets(persisted.providers[id]?.presets).map(Object.freeze));
    }

    function savePreset(id, preset) {
        assertId(id);
        const clean = cleanPreset({ ...preset, id: preset?.id || 'p' + crypto.randomBytes(6).toString('hex') });
        if (!clean || (preset.name && clean.name !== preset.name)) fail('VMP_PRESET_INVALID');
        const cfg = providerConfig(id);
        const prev = cfg.presets.map(item => ({ ...item }));
        const index = cfg.presets.findIndex(item => item.id === clean.id);
        if (preset.id && index < 0) fail('VMP_PRESET_NOT_FOUND');
        if (index >= 0) cfg.presets[index] = clean;
        else cfg.presets.push(clean);
        try {
            flushState({ throwOnError: true });
        } catch (error) {
            cfg.presets = prev;
            throw error;
        }
        invalidate(id, { catalogOnly: true });
        return Object.freeze({ ...clean });
    }

    function removePreset(id, presetId) {
        assertId(id);
        const cfg = providerConfig(id);
        const prev = cfg.presets;
        const next = prev.filter(item => item.id !== presetId);
        if (next.length === prev.length) fail('VMP_PRESET_NOT_FOUND');
        cfg.presets = next;
        try {
            flushState({ throwOnError: true });
        } catch (error) {
            cfg.presets = prev;
            throw error;
        }
        invalidate(id, { catalogOnly: true });
        return Object.freeze({ presetId });
    }

    // The preset stored under this name, shown or not.
    function findPreset(id, name) {
        return presets(id).find(item => presetName(item) === name) ?? null;
    }

    function setModelReasoning(id, modelId, {
        hasEffort = false, reasoningEffort = null,
        hasExpand = false, expandVariants = false,
        hasFast = false, fast = false,
        hasVerbosity = false, verbosity = null
    } = {}) {
        assertId(id);
        if (typeof modelId !== 'string' || !MODEL_ID.test(modelId)) {
            fail('VMP_INVALID_REQUEST');
        }
        let normalized = null;
        if (hasEffort) {
            normalized = reasoningEffort === null || reasoningEffort === '' ? null : reasoningEffort;
            if (normalized !== null && (typeof normalized !== 'string' || !REASONING_LEVEL_SET.has(normalized))) {
                fail('VMP_INVALID_REQUEST');
            }
        }
        if ((hasExpand && typeof expandVariants !== 'boolean') ||
            (hasFast && typeof fast !== 'boolean')) {
            fail('VMP_INVALID_REQUEST');
        }
        const nextVerbosity = hasVerbosity && (verbosity === null || verbosity === '') ? null : verbosity;
        if (hasVerbosity && nextVerbosity !== null && !VERBOSITY_LEVEL_SET.has(nextVerbosity)) {
            fail('VMP_INVALID_REQUEST');
        }
        const cfg = providerConfig(id);
        const hadPrevEffort = Object.hasOwn(cfg.reasoningDefaults, modelId);
        const prevEffort = cfg.reasoningDefaults[modelId];
        const prevExpanded = [...cfg.expandedReasoningModels];
        const prevFast = [...cfg.fastDefaults];
        const hadPrevVerbosity = Object.hasOwn(cfg.verbosityDefaults, modelId);
        const prevVerbosity = cfg.verbosityDefaults[modelId];
        let changed = false;

        if (hasEffort) {
            const currentEffort = hadPrevEffort ? prevEffort : null;
            if (currentEffort !== normalized) {
                if (normalized === null) delete cfg.reasoningDefaults[modelId];
                else cfg.reasoningDefaults[modelId] = normalized;
                changed = true;
            }
        }
        if (hasExpand) {
            const set = new Set(prevExpanded);
            const hasNow = set.has(modelId);
            if (hasNow !== expandVariants) {
                if (expandVariants) set.add(modelId);
                else set.delete(modelId);
                cfg.expandedReasoningModels = [...set];
                changed = true;
            }
        }
        if (hasFast && new Set(prevFast).has(modelId) !== fast) {
            const set = new Set(prevFast);
            if (fast) set.add(modelId);
            else set.delete(modelId);
            cfg.fastDefaults = [...set];
            changed = true;
        }
        if (hasVerbosity && (hadPrevVerbosity ? prevVerbosity : null) !== nextVerbosity) {
            if (nextVerbosity === null) delete cfg.verbosityDefaults[modelId];
            else cfg.verbosityDefaults[modelId] = nextVerbosity;
            changed = true;
        }
        if (changed) {
            try {
                flushState({ throwOnError: true });
            } catch (error) {
                if (hadPrevEffort) cfg.reasoningDefaults[modelId] = prevEffort;
                else delete cfg.reasoningDefaults[modelId];
                cfg.expandedReasoningModels = prevExpanded;
                cfg.fastDefaults = prevFast;
                if (hadPrevVerbosity) cfg.verbosityDefaults[modelId] = prevVerbosity;
                else delete cfg.verbosityDefaults[modelId];
                throw error;
            }
            invalidate(id, { catalogOnly: true });
        }
        return Object.freeze({
            modelId,
            ...(hasEffort ? { reasoningEffort: normalized } : {}),
            ...(hasExpand ? { expanded: expandVariants } : {}),
            ...(hasFast ? { fast } : {}),
            ...(hasVerbosity ? { verbosity: nextVerbosity } : {})
        });
    }

    function isModelHidden(id, modelId) {
        const hidden = hiddenModels(id);
        if (hidden.has(modelId)) return true;
        if (typeof modelId === 'string') {
            // A preset follows its base model.
            const preset = findPreset(id, modelId);
            if (preset && hidden.has(preset.model)) return true;
            const expanded = expandedReasoningModels(id);
            // A -fast variant follows its base model, with or without a level.
            if (modelId.endsWith(FAST_SUFFIX)) {
                modelId = modelId.slice(0, -FAST_SUFFIX.length);
                if (expanded.has(modelId) && hidden.has(modelId)) return true;
            }
            for (const level of REASONING_LEVELS) {
                const suffix = `-${level}`;
                if (modelId.endsWith(suffix)) {
                    const base = modelId.slice(0, -suffix.length);
                    if (expanded.has(base) && hidden.has(base)) return true;
                }
            }
        }
        return false;
    }

    function getModelReasoningLevels(record) {
        const map = new Map();
        try {
            const view = record.instance?.management?.models?.();
            const items = Array.isArray(view?.models) ? view.models : [];
            for (const item of items) {
                if (typeof item?.id !== 'string' || !Array.isArray(item.reasoningLevels)) continue;
                const filtered = [...new Set(item.reasoningLevels.filter(v =>
                    typeof v === 'string' && REASONING_LEVEL_SET.has(v)))];
                if (filtered.length) map.set(item.id, filtered);
            }
        } catch {
            // Best effort only; missing catalog details simply skip defaults/variants.
        }
        return map;
    }

    // Models whose account catalog offers the priority (fast) service tier.
    function getFastModels(record) {
        try {
            const view = record.instance?.management?.models?.();
            const items = Array.isArray(view?.models) ? view.models : [];
            return new Set(items
                .filter(item => typeof item?.id === 'string' && item.fast === true)
                .map(item => item.id));
        } catch {
            return new Set();
        }
    }

    // Models whose provider accepts a response verbosity.
    function getVerbosityModels(record) {
        try {
            const view = record.instance?.management?.models?.();
            const items = Array.isArray(view?.models) ? view.models : [];
            return new Set(items
                .filter(item => typeof item?.id === 'string' && item.verbosity === true)
                .map(item => item.id));
        } catch {
            return new Set();
        }
    }

    function wrapServiceForRegistry(record) {
        const instance = record?.instance;
        const inner = instance?.modelProvider;
        if (!inner || typeof inner !== 'object') return instance;
        if (wrappedAdapters.has(inner)) return wrappedAdapters.get(inner);

        const providerId = record.descriptor.providerId;
        const variantMap = new Map();

        const wrappedAdapter = Object.freeze({
            version: inner.version,
            isReady: opts => inner.isReady(opts),
            async listModels(opts) {
                const baseModels = await inner.listModels(opts);
                if (!Array.isArray(baseModels)) return baseModels;
                const levelsByModel = getModelReasoningLevels(record);
                const fastModels = getFastModels(record);
                const verbosityModels = getVerbosityModels(record);
                const hidden = hiddenModels(providerId);
                variantMap.clear();
                const seen = new Set(baseModels.map(m => m?.id).filter(id => typeof id === 'string'));
                let variantBudget = Math.max(0, 1000 - baseModels.length);
                const expanded = [];
                for (const entry of baseModels) {
                    const id = entry?.id;
                    const levels = typeof id === 'string' ? levelsByModel.get(id) : null;
                    // Clients may offer a manual picker; the levels are the
                    // ones this model accepts as reasoning_effort.
                    expanded.push(levels?.length ? Object.freeze({ ...entry, reasoningLevels: levels }) : entry);
                    if (variantBudget <= 0 || typeof id !== 'string' || hidden.has(id) || !isReasoningExpanded(providerId, id)) {
                        continue;
                    }
                    if (!levels?.length) continue;
                    // -fast (default level) and -<level>-fast only when the
                    // account catalog offers the priority tier for this model.
                    const variants = levels.map(level => ({ level, fast: false }));
                    if (fastModels.has(id)) {
                        variants.push({ level: null, fast: true },
                            ...levels.map(level => ({ level, fast: true })));
                    }
                    for (const { level, fast } of variants) {
                        const variantId = `${id}${level ? `-${level}` : ''}${fast ? FAST_SUFFIX : ''}`;
                        if (!MODEL_ID.test(variantId) || seen.has(variantId) || variantBudget <= 0) {
                            continue;
                        }
                        seen.add(variantId);
                        variantBudget--;
                        variantMap.set(variantId, Object.freeze({ baseId: id, effort: level, fast }));
                        const label = [level, fast ? 'fast' : null].filter(Boolean).join(', ');
                        expanded.push(Object.freeze({
                            id: variantId,
                            displayName: `${entry.displayName || id} (${label})`,
                            reasoningLevels: levels
                        }));
                    }
                }
                // Visible presets of visible base models. A preset the catalog no
                // longer supports (level, fast or verbosity gone) is skipped.
                const bases = new Map(baseModels.filter(m => typeof m?.id === 'string').map(m => [m.id, m]));
                for (const preset of presets(providerId)) {
                    const entry = bases.get(preset.model);
                    if (!entry || !preset.visible || hidden.has(preset.model) || variantBudget <= 0) continue;
                    const levels = levelsByModel.get(preset.model) || [];
                    if ((preset.effort && !levels.includes(preset.effort)) ||
                        (preset.fast && !fastModels.has(preset.model)) ||
                        (preset.verbosity && !verbosityModels.has(preset.model))) continue;
                    const name = presetName(preset);
                    if (name.length > 128 || seen.has(name)) continue;
                    seen.add(name);
                    variantBudget--;
                    // An unnamed preset behaves exactly like the same suffix typed by
                    // hand: with a level set, the base name's fast default does not apply.
                    variantMap.set(name, Object.freeze({
                        baseId: preset.model, effort: preset.effort, fast: preset.fast,
                        verbosity: preset.verbosity, presetId: preset.id,
                        inheritFast: !preset.fast && (Boolean(preset.name) || !preset.effort)
                    }));
                    expanded.push(Object.freeze({
                        id: name,
                        displayName: preset.name || `${entry.displayName || preset.model} (${
                            [preset.effort, preset.fast ? 'fast' : null,
                                preset.verbosity ? `verbosity ${preset.verbosity}` : null].filter(Boolean).join(', ')})`
                    }));
                }
                return Object.freeze(expanded);
            },
            generate(request, lifecycle) {
                const reqModel = request?.model;
                const variant = typeof reqModel === 'string' ? variantMap.get(reqModel) : null;
                let baseModel = reqModel;
                let effort = request?.reasoning_effort;
                if (variant) {
                    baseModel = variant.baseId;
                    if (effort === undefined && variant.effort) effort = variant.effort;
                }
                // A plain -fast variant keeps the base model's default level.
                if (effort === undefined && typeof baseModel === 'string' && !variant?.effort) {
                    const defaultEffort = getDefaultReasoningEffort(providerId, baseModel);
                    if (defaultEffort) {
                        const levels = getModelReasoningLevels(record).get(baseModel);
                        if (levels?.includes(defaultEffort)) effort = defaultEffort;
                    }
                }
                let fallbackSummary = true;
                try {
                    const st = record.instance?.management?.status?.();
                    if (typeof st?.defaultShowReasoningSummary === 'boolean') {
                        fallbackSummary = st.defaultShowReasoningSummary;
                    }
                } catch {
                    // Best effort fallback.
                }
                // The fast default applies to the plain base name only; variants keep their own suffix.
                const fast = variant?.fast === true || ((!variant || variant.inheritFast) &&
                    typeof baseModel === 'string' &&
                    getDefaultFast(providerId, baseModel) && getFastModels(record).has(baseModel));
                // Verbosity goes only to models that declare support; the panel default fills it in.
                let verbosity = request?.verbosity;
                if (typeof baseModel !== 'string' || !getVerbosityModels(record).has(baseModel)) {
                    verbosity = undefined;
                } else if (verbosity === undefined) {
                    verbosity = variant?.verbosity || getDefaultVerbosity(providerId, baseModel) || undefined;
                }
                const showSummary = getShowReasoningSummary(providerId, fallbackSummary);
                const nextLifecycle = lifecycle && typeof lifecycle === 'object'
                    ? Object.freeze({
                        ...lifecycle,
                        reasoningSummary: typeof lifecycle.reasoningSummary === 'boolean'
                            ? lifecycle.reasoningSummary : showSummary,
                        onUsage(usage) {
                            recordUsage(providerId, { usage, countRequest: false });
                            if (typeof lifecycle.onUsage === 'function') {
                                lifecycle.onUsage(usage);
                            }
                        }
                    })
                    : lifecycle;
                if (baseModel !== reqModel || effort !== request?.reasoning_effort || fast ||
                    verbosity !== request?.verbosity) {
                    const forwarded = { ...request, model: baseModel };
                    if (effort !== undefined) forwarded.reasoning_effort = effort;
                    if (fast) forwarded.service_tier = 'priority';
                    if (verbosity !== undefined) forwarded.verbosity = verbosity;
                    else delete forwarded.verbosity;
                    return inner.generate(forwarded, nextLifecycle);
                }
                return inner.generate(request, nextLifecycle);
            }
        });

        const wrappedService = Object.freeze({ modelProvider: wrappedAdapter });
        wrappedAdapters.set(inner, wrappedService);
        return wrappedService;
    }

    function setModelVisibility(id, modelId, visible) {
        assertId(id);
        if (typeof modelId !== 'string' || !MODEL_ID.test(modelId) ||
            typeof visible !== 'boolean') {
            fail('VMP_INVALID_REQUEST');
        }
        const cfg = providerConfig(id);
        const prev = [...cfg.hiddenModels];
        const set = new Set(prev);
        const shouldHide = !visible;
        if (set.has(modelId) === shouldHide) {
            return Object.freeze({ modelId, visible });
        }
        if (visible) set.delete(modelId);
        else set.add(modelId);
        cfg.hiddenModels = [...set];
        try {
            flushState({ throwOnError: true });
        } catch (error) {
            cfg.hiddenModels = prev;
            throw error;
        }
        invalidate(id, { catalogOnly: true });
        return Object.freeze({ modelId, visible });
    }

    function discover() {
        const available = new Map();
        const conflicts = new Set();
        for (const [name, row] of pluginManager.serviceModules) {
            try {
                if (typeof name !== 'string' || !row?.manifest?.vmpProvider) continue;
                const descriptor = describe(name, row);
                if (!descriptor) continue;
                const id = descriptor.providerId;
                if (available.has(id)) {
                    conflicts.add(id);
                    continue;
                }
                available.set(id, { descriptor, service: row.module });
            } catch {
                // A broken optional provider must not prevent other discovery.
            }
        }
        for (const id of conflicts) available.delete(id);
        return { available, conflicts };
    }

    function current(record) {
        if (!record || closed || record.retired ||
            records.get(record.descriptor.providerId) !== record) return false;
        try {
            const name = record.descriptor.serviceName;
            const row = pluginManager.serviceModules.get(name);
            return row?.module === record.service &&
                pluginManager.getServiceModule(name) === record.service &&
                describe(name, row)?.providerId === record.descriptor.providerId &&
                !closed && !record.retired;
        } catch {
            return false;
        }
    }

    function invalidate(id, meta = null) {
        generation++;
        try {
            const result = onCatalogInvalidated(id, generation, meta);
            if (result && typeof result.then === 'function') {
                Promise.resolve(result).catch(() => {});
            }
        } catch {
            // The generation remains invalid even if notification fails.
        }
    }

    const registry = createProviderRegistry({
        bindingTimeoutMs: 30000,
        getServiceModule(name) {
            const record = attachedServices.get(name);
            return current(record) && record.phase === 'enabled'
                ? wrapServiceForRegistry(record) : null;
        },
        async authorize(input) {
            const record = records.get(input.providerId);
            if (!current(record) || record.phase !== 'enabled') return false;
            try {
                const granted = await authorize(input);
                return granted === true && current(record) &&
                    record.phase === 'enabled' && !input.signal?.aborted;
            } catch {
                return false;
            }
        }
    });

    function assertId(id) {
        if (typeof id !== 'string' || !PROVIDER_ID.test(id)) {
            fail('VMP_INVALID_PROVIDER');
        }
    }

    function retire(record) {
        if (record.retired) return;
        record.retired = true;
        record.phase = 'disabling';
        const name = record.descriptor.serviceName;
        if (attachedServices.get(name) === record) attachedServices.delete(name);
        try { record.unregister?.(); } catch { /* Already unavailable. */ }
        record.unregister = null;
        invalidate(record.descriptor.providerId);
    }

    function dispose(record) {
        if (record.disposal) return record.disposal;
        retire(record);
        record.disposal = Promise.resolve().then(async () => {
            try {
                if (record.pending) {
                    try { await record.pending; } catch { /* Initialization already failed. */ }
                }
                if (record.instance) await record.instance.detach();
            } finally {
                record.instance = null;
                const id = record.descriptor.providerId;
                if (records.get(id) === record) records.delete(id);
            }
        });
        return record.disposal;
    }

    async function enable(id, { omitSampling, showReasoningSummary, persist = true } = {}) {
        assertId(id);
        if (closed) fail('VMP_CLOSED');
        const cfg = providerConfig(id);
        const resolvedOmit = typeof omitSampling === 'boolean'
            ? omitSampling : cfg.omitSampling;
        const resolvedSummary = typeof showReasoningSummary === 'boolean'
            ? showReasoningSummary : cfg.showReasoningSummary;
        const { available, conflicts } = discover();
        if (conflicts.has(id)) fail('VMP_PROVIDER_CONFLICT');
        const discovered = available.get(id);
        if (!discovered) fail('VMP_PROVIDER_NOT_INSTALLED');

        const previous = records.get(id);
        if (previous) {
            if (current(previous) && previous.phase === 'enabled' &&
                previous.omitSampling === resolvedOmit) return;
            fail('VMP_PROVIDER_BUSY');
        }

        const { descriptor, service } = discovered;
        const record = {
            descriptor, service, omitSampling: resolvedOmit,
            phase: 'enabling', retired: false,
            pending: null, instance: null, unregister: null, disposal: null
        };
        records.set(id, record);
        failures.delete(id);

        record.pending = Promise.resolve().then(async () => {
            if (!current(record)) fail('VMP_PROVIDER_CHANGED');
            const instance = await service.attachVmp({
                version: 1,
                ProviderError,
                omitSampling: resolvedOmit,
                onChange() {
                    if (current(record)) invalidate(id);
                }
            });
            if (!instance || typeof instance.detach !== 'function') {
                fail('INVALID_PROVIDER_CONTRACT');
            }
            record.instance = instance;
            if (!current(record)) fail('VMP_PROVIDER_CHANGED');
            if (instance.descriptor?.providerId !== id ||
                instance.descriptor?.serviceName !== descriptor.serviceName ||
                typeof instance.management?.status !== 'function') {
                fail('INVALID_PROVIDER_CONTRACT');
            }

            const latest = discover();
            if (latest.conflicts.has(id) ||
                latest.available.get(id)?.service !== service) {
                fail('VMP_PROVIDER_CHANGED');
            }

            record.unregister = registry.register({
                providerId: id,
                serviceName: descriptor.serviceName
            });
            attachedServices.set(descriptor.serviceName, record);
            record.phase = 'enabled';
        });

        try {
            await record.pending;
            if (!current(record)) fail('VMP_PROVIDER_CHANGED');
            if (persist) {
                cfg.enabled = true;
                cfg.omitSampling = resolvedOmit;
                if (typeof resolvedSummary === 'boolean') {
                    cfg.showReasoningSummary = resolvedSummary;
                }
                flushState();
            }
            invalidate(id);
        } catch (error) {
            const safe = new Set([
                'PLAN_STORAGE_PLATFORM_UNSUPPORTED',
                'PLAN_STORAGE_PROTECTION_UNAVAILABLE',
                'PLAN_STORAGE_DIRECTORY',
                'PLAN_STORAGE_BUSY',
                'PLAN_STORAGE_UNREADABLE',
                'PLAN_STORAGE_UNAVAILABLE',
                'INVALID_PROVIDER_CONTRACT',
                'VMP_PROVIDER_CHANGED'
            ]);
            const code = safe.has(error?.code)
                ? error.code : 'VMP_PROVIDER_INITIALIZATION_FAILED';
            if (!closed && !record.retired) failures.set(id, code);
            await dispose(record).catch(() => {});
            fail(code);
        } finally {
            record.pending = null;
        }
    }

    async function disable(id, { persist = true } = {}) {
        assertId(id);
        const record = records.get(id);
        failures.delete(id);
        if (persist) {
            const cfg = providerConfig(id);
            cfg.enabled = false;
            flushState();
        }
        if (!record) return false;
        await dispose(record);
        return true;
    }

    async function restore() {
        if (closed) return;
        const { available } = discover();
        for (const [id] of available) {
            const cfg = persisted.providers[id];
            if (cfg?.enabled === true && !records.has(id)) {
                await enable(id, {
                    omitSampling: typeof cfg.omitSampling === 'boolean' ? cfg.omitSampling : true,
                    persist: false
                }).catch(() => {});
            }
        }
    }

    function management(id) {
        assertId(id);
        const record = records.get(id);
        if (!current(record) || record.phase !== 'enabled' ||
            !record.instance?.management) fail('VMP_PROVIDER_NOT_ENABLED');
        return record.instance.management;
    }

    function toolMode(id) {
        const record = records.get(id);
        return current(record) && record.phase === 'enabled'
            ? record.descriptor.toolMode : null;
    }

    function list() {
        if (closed) return Object.freeze([]);
        const { available, conflicts } = discover();
        const result = [];
        for (const [id, entry] of available) {
            const record = records.get(id);
            const enabled = current(record) && record.phase === 'enabled';
            const cfg = persisted.providers[id];
            let fallbackSummary = true;
            if (enabled) {
                try {
                    const st = record.instance?.management?.status?.();
                    if (typeof st?.defaultShowReasoningSummary === 'boolean') {
                        fallbackSummary = st.defaultShowReasoningSummary;
                    }
                } catch {
                    // Best effort fallback.
                }
            }
            result.push(Object.freeze({
                ...entry.descriptor,
                enabled,
                omitSampling: record?.omitSampling ?? (typeof cfg?.omitSampling === 'boolean' ? cfg.omitSampling : true),
                showReasoningSummary: getShowReasoningSummary(id, fallbackSummary),
                phase: record?.retired ? 'disabling' :
                    enabled ? 'enabled' :
                    record?.phase === 'enabling' ? 'enabling' :
                    failures.has(id) ? 'failed' : 'disabled',
                error: failures.get(id) ?? null,
                hiddenModels: [...hiddenModels(id)],
                reasoningDefaults: getReasoningDefaults(id),
                expandedReasoningModels: [...expandedReasoningModels(id)],
                fastDefaults: [...fastDefaults(id)],
                verbosityDefaults: getVerbosityDefaults(id),
                presets: presets(id),
                stats: getStats(id)
            }));
        }
        for (const id of conflicts) {
            result.push(Object.freeze({
                providerId: id, displayName: id,
                enabled: false, phase: 'conflict',
                error: 'VMP_PROVIDER_CONFLICT',
                hiddenModels: [],
                reasoningDefaults: Object.freeze({}),
                expandedReasoningModels: [],
                fastDefaults: [],
                verbosityDefaults: Object.freeze({}),
                presets: Object.freeze([]),
                stats: getStats(id)
            }));
        }
        return Object.freeze(result);
    }

    async function reconcile() {
        if (closed) return;
        const { available, conflicts } = discover();
        const removals = [];
        for (const [id, record] of records) {
            if (conflicts.has(id) || available.get(id)?.service !== record.service ||
                !current(record)) removals.push(dispose(record));
        }
        const results = await Promise.allSettled(removals);
        if (results.some(item => item.status === 'rejected')) {
            fail('VMP_PROVIDER_CLEANUP_FAILED');
        }
    }

    function close() {
        if (shutdownPromise) return shutdownPromise;
        closed = true;
        shutdownPromise = Promise.allSettled(
            [...records.values()].map(dispose)
        ).then(results => {
            failures.clear();
            if (results.some(item => item.status === 'rejected')) {
                fail('VMP_PROVIDER_CLEANUP_FAILED');
            }
        });
        return shutdownPromise;
    }

    return Object.freeze({
        registry,
        list, enable, disable, restore, reconcile, management, toolMode,
        hiddenModels, isModelHidden, setModelVisibility,
        getReasoningDefaults, getDefaultReasoningEffort, setModelReasoningEffort,
        expandedReasoningModels, isReasoningExpanded, setModelReasoningExpanded,
        setModelReasoning,
        getDefaultFast, setModelFastDefault,
        getDefaultVerbosity, setModelVerbosityDefault,
        presets, savePreset, removePreset, findPreset,
        getShowReasoningSummary, setShowReasoningSummary,
        recordUsage, getStats,
        close,
        generation: () => generation
    });
}

module.exports = Object.freeze({
    createProviderManager, REASONING_LEVELS, VERBOSITY_LEVELS, MODEL_ID, PRESET_ID, presetName
});
