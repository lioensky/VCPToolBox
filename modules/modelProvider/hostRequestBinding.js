'use strict';

const { ProviderError } = require('./providerRegistry');
const { createSafeProviderTransport } = require('./providerTransport');

function fail(code, message) {
    throw new ProviderError(code, message);
}

function validIdentity(value) {
    return value !== null && typeof value === 'object' &&
        !Array.isArray(value) && typeof value.then !== 'function';
}

/**
 * Bind one explicitly selected provider request.
 *
 * The caller parses the model before replay/redirect processing.
 * Ordinary requests must bypass this function entirely.
 * The host owns all admission callbacks; no request body field grants access.
 *
 * Ownership of the release function is transferred only on success.
 */
async function bindHostProviderRequest({
    config,
    req,
    requestedModel,
    extensionSelection,
    agentDelegation,
    occurrence,
    semanticModelRouter,
    modelRedirectHandler,
    ordinaryFetch,
    signal,
    throwIfRequestAborted
}) {
    const registry = config.providerRegistry;
    const resolveContext = config.resolveProviderHostContext;

    if (!extensionSelection ||
        extensionSelection.publicId !== requestedModel ||
        !registry || typeof registry.bindRequest !== 'function' ||
        typeof resolveContext !== 'function' ||
        typeof throwIfRequestAborted !== 'function' ||
        typeof signal?.throwIfAborted !== 'function' ||
        typeof ordinaryFetch !== 'function' ||
        agentDelegation || occurrence) {
        fail('PROVIDER_ACCESS_DENIED',
            'No authorized application context is available.');
    }

    throwIfRequestAborted();
    signal.throwIfAborted();

    const hostContext = resolveContext(req);
    if (!validIdentity(hostContext)) {
        fail('PROVIDER_ACCESS_DENIED',
            'The application context is not authorized.');
    }

    function routingAllowed() {
        return !semanticModelRouter?.isRoutingModel?.(requestedModel) &&
            (!modelRedirectHandler?.redirectModelForBackend ||
                modelRedirectHandler.redirectModelForBackend(
                    requestedModel
                ) === requestedModel) &&
            config.allowProviderSelection?.(
                hostContext, requestedModel
            ) === true;
    }

    if (!routingAllowed()) {
        fail('PROVIDER_SELECTION_DENIED',
            'The selected model is not allowed for this application.');
    }

    const selection = config.catalogSelection;
    const resolveScope = config.resolveCatalogScope ?? (context => context);

    if (!selection ||
        typeof selection.check !== 'function' ||
        typeof selection.generation !== 'function' ||
        typeof selection.isNaturalExpiry !== 'function' ||
        typeof resolveScope !== 'function') {
        fail('PROVIDER_CATALOG_UNAVAILABLE',
            'The application catalog is not configured.');
    }

    const scope = resolveScope(hostContext);
    if (!validIdentity(scope)) {
        fail('PROVIDER_ACCESS_DENIED',
            'The catalog scope is not authorized.');
    }

    const generation = selection.generation(scope);
    if (!validIdentity(generation)) {
        fail('PROVIDER_ACCESS_DENIED',
            'The catalog generation is unavailable.');
    }

    function verifyHost() {
        throwIfRequestAborted();
        signal.throwIfAborted();
        if (resolveContext(req) !== hostContext ||
            resolveScope(hostContext) !== scope ||
            !routingAllowed()) {
            fail('PROVIDER_SELECTION_DENIED',
                'The application selection is no longer authorized.');
        }
        if (selection.generation(scope) !== generation) {
            fail('PROVIDER_CATALOG_UNAVAILABLE',
                'The original catalog binding is no longer valid.');
        }
    }

    function checkCatalog() {
        const confirmed = selection.check(scope, requestedModel);
        if (confirmed?.publicId !== extensionSelection.publicId) {
            fail('PROVIDER_CATALOG_UNAVAILABLE',
                'The extension model source could not be confirmed.');
        }
    }

    async function ensureCatalog(activeSignal, initial) {
        activeSignal.throwIfAborted();
        verifyHost();
        try {
            checkCatalog();
            return;
        } catch (error) {
            if (!(error instanceof ProviderError)) throw error;

            const refresh = config.catalogRefresh;
            const expired = selection.isNaturalExpiry(error);
            const missing = error.code === 'PROVIDER_CATALOG_UNAVAILABLE';

            if ((!expired && !missing) ||
                typeof refresh?.request !== 'function') {
                throw error;
            }

            // First admission may discover an absent catalog. Once bound,
            // only natural expiry may initiate discovery. An absent catalog
            // during a continuation may join matching work but not start it.
            verifyHost();
            try {
                await refresh.request({
                    hostContext,
                    scope,
                    signal: activeSignal,
                    generation,
                    joinOnly: !initial && !expired
                });
            } catch {
                activeSignal.throwIfAborted();
                throwIfRequestAborted();
                fail('PROVIDER_CATALOG_UNAVAILABLE',
                    'The application catalog could not be refreshed.');
            }

            activeSignal.throwIfAborted();
            verifyHost();
            checkCatalog();
        }
    }

    await ensureCatalog(signal, true);
    verifyHost();
    checkCatalog();

    let bound = null;
    let released = false;

    function release() {
        if (released) return false;
        released = true;
        if (bound && bound !== ordinaryFetch &&
            typeof bound.releaseProviderRequest === 'function') {
            bound.releaseProviderRequest();
        }
        return true;
    }

    try {
        bound = await registry.bindRequest({
            model: requestedModel,
            hostContext,
            ordinaryFetch,
            signal,
            beforeGenerate: () => {
                if (released) {
                    fail('PROVIDER_REQUEST_CLOSED',
                        'The provider request has already ended.');
                }
                verifyHost();
                checkCatalog();
                return true;
            }
        });

        verifyHost();
        checkCatalog();

        if (bound === ordinaryFetch || typeof bound !== 'function' ||
            typeof bound.releaseProviderRequest !== 'function') {
            fail('PROVIDER_BINDING_FAILED',
                'Explicit provider selection did not bind.');
        }

        async function prepareSend(url, options, retryOptions) {
            if (released) {
                fail('PROVIDER_REQUEST_CLOSED',
                    'The provider request has already ended.');
            }

            const sendSignal = options?.signal && options.signal !== signal
                ? AbortSignal.any([signal, options.signal])
                : signal;

            await ensureCatalog(sendSignal, false);
            sendSignal.throwIfAborted();

            if (released) {
                fail('PROVIDER_REQUEST_CLOSED',
                    'The provider request has already ended.');
            }

            // Recheck after the asynchronous boundary. The registry also
            // performs a synchronous check directly before generation.
            verifyHost();
            checkCatalog();
            return bound(url, options, retryOptions);
        }

        const transport = createSafeProviderTransport(prepareSend, signal);
        return Object.freeze({ transport, release });
    } catch (error) {
        try {
            release();
        } catch {
            // Cleanup diagnostics must not replace the admission failure.
        }
        throw error;
    }
}

module.exports = Object.freeze({ bindHostProviderRequest });