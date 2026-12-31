'use strict';

/**
 * VCP Model Provider Extension — internal registry prototype.
 *
 * This module has no automatic registration, network access or credential
 * dependencies. The host owns provider selection and authorization policy.
 * Provider IDs and service names must come from trusted host configuration.
 */

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SERVICE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const PREFIX = 'vmp/';
// The only parenthesised suffix a model name may carry; the extension parses it.
const VERBOSITY_SUFFIX = /-verbosity\((?:low|medium|high)\)/g;
const REASONING_LEVEL = /^[a-z][a-z0-9_-]{0,31}$/;
const CONTRACT_VERSION = 1;

class ProviderError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ProviderError';
        this.code = code;
    }
}

function fail(code, message) {
    throw new ProviderError(code, message);
}

function parseModelId(value) {
    if (typeof value !== 'string') {
        fail('INVALID_MODEL_ID', 'Model ID must be a string.');
    }

    // An ordinary model is not a request to use an extension.
    if (!value.trim().toLowerCase().startsWith(PREFIX)) return null;

    // Malformed reserved IDs must never fall through to ordinary providers.
    const parts = value.split('/');
    if (
        parts.length !== 3 ||
        parts[0] !== 'vmp' ||
        !PROVIDER_ID.test(parts[1]) ||
        parts[2].length > 128 ||
        !MODEL_ID.test(parts[2].replace(VERBOSITY_SUFFIX, ''))
    ) {
        fail('INVALID_EXTENSION_MODEL', 'Invalid extension model ID.');
    }

    return Object.freeze({
        providerId: parts[1],
        modelId: parts[2],
        publicId: value
    });
}

// Reasoning levels are a public capability hint (e.g. for a manual picker),
// not provider metadata. Only short lowercase tokens pass; anything else is
// dropped rather than forwarded.
function projectReasoningLevels(value) {
    if (!Array.isArray(value)) return null;
    const levels = [...new Set(value.filter(level =>
        typeof level === 'string' && REASONING_LEVEL.test(level)))].slice(0, 16);
    return levels.length ? Object.freeze(levels) : null;
}

function releaseUnusedResponse(response) {
    try {
        const body = response?.body;
        if (typeof body?.destroy === 'function') {
            body.destroy();
        } else if (typeof body?.cancel === 'function') {
            Promise.resolve(body.cancel()).catch(() => {});
        }
    } catch {
        // Best effort only; never replace the original cancellation.
    }
}

async function boundedOperation(work, parentSignal, timeoutMs, code) {
    parentSignal?.throwIfAborted();
    const controller = new AbortController();
    const signal = parentSignal
        ? AbortSignal.any([parentSignal, controller.signal])
        : controller.signal;
    let timer;
    let onAbort;

    try {
        const interrupted = new Promise((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => {
                controller.abort(new ProviderError(
                    code, 'Provider operation timed out.'
                ));
            }, timeoutMs);
        });

        const pending = Promise.resolve().then(async () => {
            signal.throwIfAborted();
            const value = await work(signal);
            if (signal.aborted) {
                releaseUnusedResponse(value);
                signal.throwIfAborted();
            }
            return value;
        });

        const result = await Promise.race([pending, interrupted]);
        if (signal.aborted) {
            releaseUnusedResponse(result);
            signal.throwIfAborted();
        }
        return result;
    } catch (error) {
        if (signal.aborted) throw signal.reason;
        throw error;
    } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
    }
}

function guardResponseBody(response, parentSignal, timeoutMs) {
    let started = false;

    async function read(method) {
        if (started) {
            throw new ProviderError(
                'PROVIDER_BODY_CONSUMED', 'Provider body already consumed.'
            );
        }
        started = true;
        try {
            return await boundedOperation(
                async signal => {
                    signal.throwIfAborted();
                    return response[method]();
                },
                parentSignal, timeoutMs, 'PROVIDER_BODY_TIMEOUT'
            );
        } catch (error) {
            releaseUnusedResponse(response);
            throw error;
        }
    }

    return Object.freeze({
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        headers: response.headers,
        body: response.body,
        text: () => read('text'),
        arrayBuffer: () => read('arrayBuffer'),
        json: async () => JSON.parse(await read('text'))
    });
}

function createProviderRegistry({
    getServiceModule,
    authorize,
    bindingTimeoutMs = 15000,
    responseTimeoutMs = 900000,
    bodyTimeoutMs = 900000
} = {}) {
    for (const value of [bindingTimeoutMs, responseTimeoutMs, bodyTimeoutMs]) {
        if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
            throw new RangeError('Invalid provider timeout.');
        }
    }
    if (typeof getServiceModule !== 'function') {
        throw new TypeError('getServiceModule must be supplied by the host.');
    }
    if (typeof authorize !== 'function') {
        throw new TypeError('A host authorization policy is required.');
    }

    const registrations = new Map();
    // Catalog provenance is internal and tied to the exact projected array.
    // It cannot be reconstructed from an ID or serialized into a response.
    const catalogSnapshots = new WeakMap();

    function register({ providerId, serviceName } = {}) {
        if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId)) {
            fail('INVALID_PROVIDER_ID', 'Invalid provider ID.');
        }
        if (typeof serviceName !== 'string' || !SERVICE_NAME.test(serviceName)) {
            fail('INVALID_SERVICE_NAME', 'Invalid service name.');
        }
        if (registrations.has(providerId)) {
            fail('DUPLICATE_PROVIDER', 'Provider ID is already registered.');
        }

        const registration = Object.freeze({ providerId, serviceName });
        registrations.set(providerId, registration);

        // A disposer from an old registration cannot remove a later instance.
        return function unregister() {
            if (registrations.get(providerId) !== registration) return false;
            return registrations.delete(providerId);
        };
    }

    function getRegistration(providerId) {
        const registration = registrations.get(providerId);
        if (!registration) {
            fail('PROVIDER_NOT_REGISTERED', 'Selected provider is unavailable.');
        }
        return registration;
    }

    function resolveService(registration) {
        const service = getServiceModule(registration.serviceName);
        if (!service) {
            fail('PROVIDER_UNAVAILABLE', 'Provider service is not loaded.');
        }

        const adapter = service.modelProvider;
        if (
            !adapter ||
            adapter.version !== CONTRACT_VERSION ||
            typeof adapter.isReady !== 'function' ||
            typeof adapter.listModels !== 'function' ||
            typeof adapter.generate !== 'function'
        ) {
            fail('INVALID_PROVIDER_CONTRACT', 'Provider contract is incompatible.');
        }
        return adapter;
    }

    async function admit(registration, purpose, modelId, hostContext, signal) {
        signal?.throwIfAborted();
        const allowed = await authorize({
            providerId: registration.providerId,
            purpose,
            modelId,
            hostContext,
            signal
        });
        signal?.throwIfAborted();
        if (allowed !== true) {
            fail('PROVIDER_ACCESS_DENIED', 'Provider use was not authorized.');
        }
    }

    function ensureCurrent(registration, adapter) {
        if (
            registrations.get(registration.providerId) !== registration ||
            resolveService(registration) !== adapter
        ) {
            fail('PROVIDER_CHANGED', 'Provider registration changed.');
        }
    }

    async function open(providerId, purpose, modelId, hostContext, signal) {
        const registration = getRegistration(providerId);
        await admit(registration, purpose, modelId, hostContext, signal);
        const adapter = resolveService(registration);
        ensureCurrent(registration, adapter);

        const ready = await adapter.isReady({ signal });
        signal?.throwIfAborted();
        ensureCurrent(registration, adapter);
        if (ready !== true) {
            fail('PROVIDER_NOT_READY', 'Provider is not ready.');
        }
        return { registration, adapter };
    }

    async function listModels(providerId, hostContext, signal) {
        const { registration, adapter } = await open(
            providerId, 'catalog', null, hostContext, signal
        );

        const models = await adapter.listModels({ signal });
        signal?.throwIfAborted();
        ensureCurrent(registration, adapter);

        if (!Array.isArray(models) || models.length > 1000) {
            fail('INVALID_PROVIDER_CATALOG', 'Invalid provider catalog.');
        }

        const seen = new Set();
        const result = [];
        for (const entry of models) {
            if (!entry || typeof entry.id !== 'string' || entry.id.length > 128 ||
                !MODEL_ID.test(entry.id.replace(VERBOSITY_SUFFIX, ''))) {
                fail('INVALID_PROVIDER_MODEL', 'Invalid provider model entry.');
            }
            if (seen.has(entry.id)) continue;
            seen.add(entry.id);

            // Return a safe projection, never arbitrary provider metadata.
            const reasoningLevels = projectReasoningLevels(entry.reasoningLevels);
            result.push(Object.freeze({
                id: `${PREFIX}${providerId}/${entry.id}`,
                object: 'model',
                owned_by: `vmp-${providerId}`,
                ...(reasoningLevels ? { reasoning_levels: reasoningLevels } : {})
            }));
        }
        const projected = Object.freeze(result);
        catalogSnapshots.set(projected, Object.freeze({
            registration, adapter, hostContext
        }));
        return projected;
    }

    function isCatalogCurrent(providerId, models, hostContext) {
        const snapshot = catalogSnapshots.get(models);
        if (!snapshot ||
            snapshot.hostContext !== hostContext ||
            snapshot.registration.providerId !== providerId) {
            return false;
        }
        try {
            ensureCurrent(snapshot.registration, snapshot.adapter);
            return true;
        } catch {
            return false;
        }
    }

    async function validateCatalog(providerId, models, hostContext, signal) {
        signal?.throwIfAborted();
        if (!isCatalogCurrent(providerId, models, hostContext)) {
            fail('PROVIDER_CHANGED', 'Provider catalog is no longer current.');
        }

        const { registration, adapter } = catalogSnapshots.get(models);
        const ready = await adapter.isReady({ signal });
        signal?.throwIfAborted();
        ensureCurrent(registration, adapter);

        if (ready !== true) {
            fail('PROVIDER_NOT_READY', 'Provider is no longer ready.');
        }

        await admit(registration, 'catalog', null, hostContext, signal);
        signal?.throwIfAborted();
        ensureCurrent(registration, adapter);
        return true;
    }

    function registeredIds() {
        return Object.freeze([...registrations.keys()]);
    }

    /**
     * Bind once per host request. Ordinary channels retain their exact
     * original fetch implementation; extension channels receive neither
     * ordinary upstream credentials nor ordinary retry/fallback policy.
     *
     * hostContext must be created by the trusted host, never from raw
     * client fields or model-generated text.
     */
    async function bindRequest({
        model,
        hostContext,
        ordinaryFetch,
        signal,
        beforeGenerate,
        onProgress
    } = {}) {
        if (typeof ordinaryFetch !== 'function') {
            throw new TypeError('The original host transport is required.');
        }
        signal?.throwIfAborted();
        const selected = parseModelId(model);
        if (!selected) return ordinaryFetch;

        const { providerId, modelId, publicId } = selected;
        if (beforeGenerate !== undefined &&
            typeof beforeGenerate !== 'function') {
            fail('PROVIDER_ACCESS_DENIED', 'Invalid host admission policy.');
        }
        const { registration, adapter } = await boundedOperation(
            async bindingSignal => {
                const binding = await open(
                    providerId, 'inference', modelId, hostContext, bindingSignal
                );

                const catalog = await listModels(
                    providerId, hostContext, bindingSignal
                );
                bindingSignal.throwIfAborted();
                ensureCurrent(binding.registration, binding.adapter);

                if (!catalog.some(entry => entry.id === publicId)) {
                    fail('PROVIDER_MODEL_UNAVAILABLE',
                        'The selected model is unavailable from this provider.');
                }
                return binding;
            },
            signal, bindingTimeoutMs, 'PROVIDER_BIND_TIMEOUT'
        );

        // One private lifetime per successful extension binding.
        // Never derive this identity from a client-supplied request ID.
        signal?.throwIfAborted();
        const lifetime = new AbortController();
        const requestScope = Object.freeze(Object.create(null));
        const lifecycle = Object.freeze({
            scope: requestScope,
            signal: lifetime.signal,
            // Optional host liveness hook: the adapter calls it when provider bytes arrive.
            onProgress() {
                if (typeof onProgress !== 'function' || lifetime.signal.aborted) return;
                try { onProgress(); } catch { /* Liveness reporting must not fail the request. */ }
            }
        });

        function releaseProviderRequest() {
            if (lifetime.signal.aborted) return false;
            signal?.removeEventListener('abort', releaseProviderRequest);
            lifetime.abort();
            return true;
        }

        signal?.addEventListener('abort', releaseProviderRequest, { once: true });
        if (signal?.aborted) releaseProviderRequest();

        async function boundProviderFetch(_url, options = {}) {
            if (lifetime.signal.aborted) {
                signal?.throwIfAborted();
                fail('PROVIDER_REQUEST_CLOSED',
                    'The provider request has already ended.');
            }
            const signals = [signal, options?.signal, lifetime.signal].filter(Boolean);
            const activeSignal = signals.length > 1
                ? AbortSignal.any(signals)
                : signals[0];

            activeSignal?.throwIfAborted();
            ensureCurrent(registration, adapter);

            if (!options || typeof options.body !== 'string') {
                fail('INVALID_PROVIDER_REQUEST',
                    'A serialized model request is required.');
            }

            let body;
            try {
                body = JSON.parse(options.body);
            } catch {
                fail('INVALID_PROVIDER_REQUEST',
                    'The serialized model request is invalid.');
            }

            if (!body || typeof body !== 'object' || Array.isArray(body) ||
                !Array.isArray(body.messages)) {
                fail('INVALID_PROVIDER_REQUEST',
                    'The model request must contain a message array.');
            }

            if (body.model !== publicId) {
                fail('PROVIDER_MODEL_CHANGED',
                    'A continuation cannot change its bound model.');
            }

            // Never spread a raw request, original headers, URL, API key,
            // retry configuration or private host metadata into an adapter.
            const request = {
                model: modelId,
                messages: body.messages,
                stream: body.stream === true,
                signal: activeSignal
            };

            // Preserve explicitly supported protocol fields. Provider-specific
            // acceptance, conversion and validation remain adapter duties.
            const protocolFields = [
                'tools', 'tool_choice', 'parallel_tool_calls',
                'temperature', 'top_p', 'top_k', 'max_tokens',
                'max_completion_tokens', 'reasoning_effort',
                'response_format', 'stop', 'verbosity'
            ];

            for (const key of protocolFields) {
                if (Object.hasOwn(body, key)) request[key] = body[key];
            }

            // One bounded attempt. This deadline ends when response headers
            // are returned; stream inactivity remains a handler concern.
            const response = await boundedOperation(async attemptSignal => {
                ensureCurrent(registration, adapter);
                const ready = await adapter.isReady({ signal: attemptSignal });
                attemptSignal.throwIfAborted();
                ensureCurrent(registration, adapter);
                if (ready !== true) {
                    fail('PROVIDER_NOT_READY', 'Provider is not ready.');
                }

                await admit(
                    registration, 'inference', modelId, hostContext, attemptSignal
                );
                attemptSignal.throwIfAborted();
                ensureCurrent(registration, adapter);

                // The host checks its own application context and source
                // immediately before every generation, including tool turns.
                // A Promise, truthy substitute or exception cannot grant access.
                if (beforeGenerate !== undefined) {
                    let decision;
                    try {
                        decision = beforeGenerate();
                    } catch (error) {
                        if (error instanceof ProviderError) throw error;
                        fail('PROVIDER_ACCESS_DENIED',
                            'Host admission could not be confirmed.');
                    }
                    if (decision !== true) {
                        if (decision && typeof decision.then === 'function') {
                            Promise.resolve(decision).catch(() => {});
                        }
                        fail('PROVIDER_ACCESS_DENIED',
                            'Host admission was not confirmed.');
                    }
                    attemptSignal.throwIfAborted();
                    ensureCurrent(registration, adapter);
                }

                const result = await adapter.generate({
                    ...request,
                    signal: attemptSignal
                }, lifecycle);

                if (!attemptSignal.aborted) {
                    try {
                        ensureCurrent(registration, adapter);
                    } catch (error) {
                        releaseUnusedResponse(result);
                        throw error;
                    }
                }
                return result;
            }, activeSignal, responseTimeoutMs, 'PROVIDER_RESPONSE_TIMEOUT');

            if (!response || typeof response.status !== 'number' ||
                !Number.isInteger(response.status) ||
                response.status < 100 || response.status > 599 ||
                typeof response.ok !== 'boolean' ||
                response.ok !== (response.status >= 200 && response.status < 300) ||
                typeof response.headers?.get !== 'function' ||
                typeof response.headers?.forEach !== 'function' ||
                typeof response.text !== 'function' ||
                ((!request.stream || !response.ok) &&
                    typeof response.arrayBuffer !== 'function') ||
                (request.stream && response.ok && (
                    typeof response.body?.on !== 'function' ||
                    typeof response.body?.destroy !== 'function' ||
                    !response.headers.get('content-type')?.includes('text/event-stream')
                ))) {
                releaseUnusedResponse(response);
                fail('INVALID_PROVIDER_RESPONSE',
                    'Provider returned an incompatible response.');
            }

            // Keep the stream available for the existing stream handler.
            // Non-stream and error body reads have their own bounded wait.
            return guardResponseBody(response, activeSignal, bodyTimeoutMs);
        }

        Object.defineProperty(boundProviderFetch, 'releaseProviderRequest', {
            value: releaseProviderRequest,
            enumerable: false,
            writable: false,
            configurable: false
        });
        return boundProviderFetch;
    }

    return Object.freeze({
        register,
        registeredIds,
        listModels,
        validateCatalog,
        isCatalogCurrent,
        bindRequest
    });
}

module.exports = {
    CONTRACT_VERSION,
    ProviderError,
    parseModelId,
    projectReasoningLevels,
    createProviderRegistry
};