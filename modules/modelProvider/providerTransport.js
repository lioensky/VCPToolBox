'use strict';

const { ProviderError } = require('./providerRegistry');
const {
    projectProviderError,
    projectProviderHttpError
} = require('./providerErrors');

function discardBody(response) {
    try {
        const body = response?.body;
        if (typeof body?.destroy === 'function') {
            body.destroy();
        } else if (typeof body?.cancel === 'function') {
            Promise.resolve(body.cancel()).catch(() => {});
        }
    } catch {
        // Resource cleanup must not surface provider-specific diagnostics.
    }
}

function safeFailure(error) {
    const projected = projectProviderError(
        error instanceof ProviderError ? error.code : undefined
    );
    return new ProviderError(projected.code, projected.message);
}

function createSafeProviderTransport(boundTransport, requestSignal) {
    if (typeof boundTransport !== 'function') {
        throw new TypeError('A bound provider transport is required.');
    }

    return async function safeProviderTransport(url, options, retryOptions) {
        let response;
        const signal = options?.signal;

        try {
            requestSignal?.throwIfAborted();
            signal?.throwIfAborted();

            response = await boundTransport(url, options, retryOptions);

            requestSignal?.throwIfAborted();
            signal?.throwIfAborted();

            if (!response || response.ok !== true || response.status !== 200) {
                const projected = projectProviderHttpError(response?.status);
                discardBody(response);
                response = null;
                throw new ProviderError(projected.code, projected.message);
            }

            const contentType = response.headers?.get('content-type') || '';
            const safeHeaders = new Headers();
            if (/^text\/event-stream(?:\s*;|$)/i.test(contentType)) {
                safeHeaders.set('Content-Type', 'text/event-stream; charset=utf-8');
            } else if (/^application\/json(?:\s*;|$)/i.test(contentType)) {
                safeHeaders.set('Content-Type', 'application/json; charset=utf-8');
            } else {
                throw new ProviderError(
                    'INVALID_PROVIDER_RESPONSE',
                    'Provider returned an unsupported response type.'
                );
            }

            safeHeaders.set('Cache-Control', 'private, no-store');

            const accepted = response;
            response = null;

            async function read(method) {
                try {
                    requestSignal?.throwIfAborted();
                    signal?.throwIfAborted();
                    const content = await accepted[method]();
                    requestSignal?.throwIfAborted();
                    signal?.throwIfAborted();
                    return content;
                } catch (error) {
                    if (requestSignal?.aborted) requestSignal.throwIfAborted();
                    if (signal?.aborted) signal.throwIfAborted();
                    throw safeFailure(error);
                }
            }

            return Object.freeze({
                status: 200,
                statusText: 'OK',
                ok: true,
                headers: safeHeaders,
                body: accepted.body,
                text: () => read('text'),
                arrayBuffer: () => read('arrayBuffer'),
                json: async () => {
                    const text = await read('text');
                    try {
                        return JSON.parse(text);
                    } catch {
                        throw new ProviderError(
                            'INVALID_PROVIDER_RESPONSE',
                            'Invalid provider JSON.'
                        );
                    }
                }
            });
        } catch (error) {
            if (response) discardBody(response);
            if (requestSignal?.aborted) requestSignal.throwIfAborted();
            if (signal?.aborted) signal.throwIfAborted();
            throw safeFailure(error);
        }
    };
}

module.exports = { createSafeProviderTransport };