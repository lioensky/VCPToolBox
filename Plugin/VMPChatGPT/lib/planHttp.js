'use strict';

const { vmpFetch } = require('./planProxy');

// Internal transport for the connected application's authorized plan session.
// No configurable endpoint, caller-provided HTTP headers or billing fallback.
const MODELS_URL = 'https://api.openai.com/v1/models';
const RESPONSES_URL = 'https://api.openai.com/v1/responses';

const CATALOG_BYTES = 2 * 1024 * 1024;
const REQUEST_BYTES = 48 * 1024 * 1024; // 图片以 base64 随历史一起发。
const STREAM_BYTES = 32 * 1024 * 1024;
const ERROR_BYTES = 64 * 1024;

let promptCacheKeySupported = true;
const unsupportedReasoningSummaryModels = new Set();

function isPromptCacheKeySupported() {
    return promptCacheKeySupported;
}

function resetPromptCacheKeySupport() {
    promptCacheKeySupported = true;
    unsupportedReasoningSummaryModels.clear();
}

class PlanHttpError extends Error {
    constructor(code, status = null) {
        super(code);
        this.name = 'PlanHttpError';
        this.code = code;
        this.status = status;
    }
}

function fail(code, status) {
    throw new PlanHttpError(code, status);
}

function operation(parent, timeoutMs) {
    if (!(parent instanceof AbortSignal)) fail('PLAN_INVALID_SIGNAL');
    parent.throwIfAborted();
    const controller = new AbortController();
    const signal = AbortSignal.any([parent, controller.signal]);
    let timer;
    let timedOut = false;

    function reset() {
        clearTimeout(timer);
        if (signal.aborted) return;
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
        timer.unref?.();
    }

    function close() {
        clearTimeout(timer);
        controller.abort();
    }

    function translate(error) {
        if (parent.aborted) parent.throwIfAborted();
        if (timedOut) return new PlanHttpError('PLAN_TIMEOUT');
        if (error instanceof PlanHttpError) return error;
        return new PlanHttpError('PLAN_TRANSPORT_FAILED');
    }

    reset();
    return { signal, reset, close, translate };
}

async function* readBytes(response, limit, op) {
    const body = response?.body;
    if (!body || typeof body.getReader !== 'function') {
        fail('PLAN_INVALID_RESPONSE');
    }

    const reader = body.getReader();
    let total = 0;
    let ended = false;
    try {
        while (true) {
            op.signal.throwIfAborted();
            const { done, value } = await reader.read();
            op.signal.throwIfAborted();
            if (done) {
                ended = true;
                break;
            }
            if (!(value instanceof Uint8Array)) fail('PLAN_INVALID_RESPONSE');
            if (!value.byteLength) continue;
            total += value.byteLength;
            if (total > limit) fail('PLAN_RESPONSE_TOO_LARGE');
            op.reset();
            yield value;
        }
    } finally {
        if (!ended) {
            try {
                Promise.resolve(reader.cancel()).catch(() => {});
            } catch { /* Preserve the original error. */ }
        }
        try { reader.releaseLock(); } catch { /* Already released. */ }
    }
}

async function readJson(response, limit, op) {
    const chunks = [];
    for await (const chunk of readBytes(response, limit, op)) {
        chunks.push(Buffer.from(chunk));
    }
    try {
        const bytes = Buffer.concat(chunks);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return JSON.parse(text);
    } catch {
        fail('PLAN_INVALID_RESPONSE');
    }
}

async function checkResponse(response, op) {
    if (response.status === 200 && response.ok === true) return;
    const status = response.status;
    let code = null;
    let param = null;
    let message = null;
    try {
        const payload = await readJson(response, ERROR_BYTES, op);
        code = payload?.error?.code ?? null;
        param = payload?.error?.param ?? null;
        message = payload?.error?.message ?? null;
    } catch {
        op.signal.throwIfAborted();
    }

    // Never expose the body, credentials, account identifiers or raw SDK errors.
    if (code === 'subscription_sharing_usage_limit_exceeded') {
        fail('PLAN_USAGE_LIMIT', status);
    }
    if (code === 'subscription_sharing_usage_unavailable') {
        fail('PLAN_USAGE_UNAVAILABLE', status);
    }
    if (status === 400) {
        const rejectedPck = param === 'prompt_cache_key' ||
            ((code === 'unknown_parameter' || code === 'invalid_request_error' || code === 'unsupported_parameter') &&
                typeof message === 'string' && message.includes('prompt_cache_key'));
        if (rejectedPck) {
            fail('PLAN_PROMPT_CACHE_KEY_UNSUPPORTED', status);
        }
        const rejectedSummary = param === 'reasoning.summary' || param === 'reasoning' ||
            ((code === 'unknown_parameter' || code === 'invalid_request_error' ||
                code === 'unsupported_parameter' || code === 'unsupported_value') &&
                typeof message === 'string' && /\breasoning\.summary\b|\bsummary\b/i.test(message));
        if (rejectedSummary) {
            fail('PLAN_REASONING_SUMMARY_UNSUPPORTED', status);
        }
        console.warn(`[VMPChatGPT][http] status=400 code=${code ?? 'none'} param=${param ?? 'none'}`);
        fail('PLAN_REQUEST_REJECTED', status);
    }
    if (status === 401) fail('PLAN_REAUTH_REQUIRED', status);
    if (status === 403) fail('PLAN_ACCESS_DENIED', status);
    if (status === 429) fail('PLAN_RATE_LIMITED', status);
    if (status >= 500) fail('PLAN_SERVICE_UNAVAILABLE', status);
    fail('PLAN_REQUEST_REJECTED', status);
}

function headers(accessToken, accept, sessionId = null) {
    if (typeof accessToken !== 'string' || !accessToken ||
        accessToken.length > 32768 || /[\s\p{Cc}]/u.test(accessToken)) {
        fail('PLAN_SESSION_UNAVAILABLE');
    }
    const result = {
        Authorization: `Bearer ${accessToken}`,
        Accept: accept,
        'Cache-Control': 'no-store'
    };
    if (typeof sessionId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(sessionId)) {
        result.session_id = sessionId;
    }
    return result;
}

// Only the private session owner supplies the selected account's access token.
// The returned payload is consumed by the provider's catalog projection.
async function getModelCatalog(accessToken, signal) {
    const op = operation(signal, 15000);
    try {
        const response = await vmpFetch(MODELS_URL, {
            method: 'GET',
            headers: headers(accessToken, 'application/json'),
            redirect: 'error',
            cache: 'no-store',
            signal: op.signal
        });
        await checkResponse(response, op);
        const payload = await readJson(response, CATALOG_BYTES, op);
        op.signal.throwIfAborted();
        if (Array.isArray(payload?.models)) return payload;
        if (Array.isArray(payload?.data)) {
            return {
                models: payload.data
                    .filter(item => typeof item?.id === 'string' && item.id)
                    .map(item => ({
                        slug: item.id,
                        display_name: item.display_name || item.id,
                        visibility: 'list',
                        context_window: item.context_window ?? null,
                        max_context_window: item.max_context_window ?? null,
                        input_modalities: item.input_modalities ?? null,
                        service_tiers: item.service_tiers ?? null,
                        support_verbosity: item.support_verbosity ?? null,
                        supported_reasoning_levels: item.supported_reasoning_levels ?? null
                    }))
            };
        }
        fail('PLAN_INVALID_CATALOG');
    } catch (error) {
        throw op.translate(error);
    } finally {
        op.close();
    }
}

// Only accept the provider's projected request. OpenAI plan usage over HTTP
// requires streaming even when VCP requests a non-streaming final answer.
function serializeRequest(request, { promptCacheKey = null, includeReasoningSummary = true } = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        typeof request.model !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(request.model) ||
        !Array.isArray(request.input) || !request.input.length ||
        request.input.length > 10000) fail('PLAN_INVALID_REQUEST');

    const allowed = new Set(['model', 'input', 'instructions', 'reasoning', 'service_tier', 'text', 'store', 'stream']);
    if (Object.keys(request).some(key => !allowed.has(key)) ||
        (request.store !== undefined && request.store !== false) ||
        (request.stream !== undefined && request.stream !== true)) {
        fail('PLAN_UNSUPPORTED_PARAMETER');
    }

    const body = {
        model: request.model,
        input: request.input,
        store: false,
        stream: true
    };

    if (request.service_tier !== undefined) {
        if (request.service_tier !== 'priority') fail('PLAN_UNSUPPORTED_PARAMETER');
        body.service_tier = 'priority';
    }

    // text carries only verbosity.
    if (request.text !== undefined) {
        const text = request.text;
        if (!text || typeof text !== 'object' || Array.isArray(text) ||
            Object.keys(text).length !== 1 || !['low', 'medium', 'high'].includes(text.verbosity)) {
            fail('PLAN_UNSUPPORTED_PARAMETER');
        }
        body.text = { verbosity: text.verbosity };
    }

    if (typeof promptCacheKey === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(promptCacheKey)) {
        body.prompt_cache_key = promptCacheKey;
    }

    if (request.instructions !== undefined) {
        if (typeof request.instructions !== 'string' ||
            !request.instructions.isWellFormed()) fail('PLAN_INVALID_REQUEST');
        if (request.instructions.length) body.instructions = request.instructions;
    }

    if (request.reasoning !== undefined) {
        const reasoning = request.reasoning;
        if (!reasoning || typeof reasoning !== 'object' || Array.isArray(reasoning)) {
            fail('PLAN_UNSUPPORTED_PARAMETER');
        }
        const keys = Object.keys(reasoning);
        if (!keys.length || keys.some(k => k !== 'effort' && k !== 'summary')) {
            fail('PLAN_UNSUPPORTED_PARAMETER');
        }
        const outReasoning = {};
        if (Object.hasOwn(reasoning, 'effort')) {
            if (typeof reasoning.effort !== 'string' ||
                !/^[a-z][a-z0-9_-]{0,31}$/.test(reasoning.effort)) {
                fail('PLAN_UNSUPPORTED_PARAMETER');
            }
            outReasoning.effort = reasoning.effort;
        }
        if (Object.hasOwn(reasoning, 'summary')) {
            if (reasoning.summary !== 'auto') {
                fail('PLAN_UNSUPPORTED_PARAMETER');
            }
            if (includeReasoningSummary) {
                outReasoning.summary = 'auto';
            }
        }
        if (Object.keys(outReasoning).length) {
            body.reasoning = outReasoning;
        }
    }

    let serialized;
    try {
        serialized = JSON.stringify(body);
    } catch {
        fail('PLAN_INVALID_REQUEST');
    }
    if (Buffer.byteLength(serialized, 'utf8') > REQUEST_BYTES) {
        fail('PLAN_REQUEST_TOO_LARGE');
    }
    return serialized;
}

// This iterator yields bytes, not a successful completion. The Responses
// collector must independently require response.completed and reject a
// failed, incomplete or prematurely terminated response.
async function* streamResponseBytes(accessToken, request, signal, options = {}) {
    const sid = options?.sessionId ?? null;
    let usePck = Boolean(sid && promptCacheKeySupported);
    let useSummary = Boolean(request?.reasoning?.summary && !unsupportedReasoningSummaryModels.has(request.model));
    const reqHeaders = {
        ...headers(accessToken, 'text/event-stream', sid),
        'Content-Type': 'application/json'
    };
    const op = operation(signal, 185000);
    try {
        let response;
        for (let attempt = 0; attempt < 3; attempt++) {
            response = await vmpFetch(RESPONSES_URL, {
                method: 'POST',
                headers: reqHeaders,
                body: serializeRequest(request, {
                    promptCacheKey: usePck ? sid : null,
                    includeReasoningSummary: useSummary
                }),
                redirect: 'error',
                cache: 'no-store',
                signal: op.signal
            });
            try {
                await checkResponse(response, op);
                break;
            } catch (error) {
                if (usePck && error instanceof PlanHttpError && error.code === 'PLAN_PROMPT_CACHE_KEY_UNSUPPORTED') {
                    promptCacheKeySupported = false;
                    usePck = false;
                    console.log('[VMPChatGPT][cache] prompt_cache_key rejected by upstream (400), falling back to session_id header only');
                    continue;
                }
                if (useSummary && error instanceof PlanHttpError && error.code === 'PLAN_REASONING_SUMMARY_UNSUPPORTED') {
                    unsupportedReasoningSummaryModels.add(request.model);
                    useSummary = false;
                    console.log(`[VMPChatGPT][reasoning] reasoning.summary rejected by upstream (400) for model=${request.model}, falling back without summary`);
                    continue;
                }
                throw error;
            }
        }
        const type = response.headers.get('content-type');
        if (type && type.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
            fail('PLAN_UNEXPECTED_CONTENT_TYPE');
        }
        let received = false;
        for await (const chunk of readBytes(response, STREAM_BYTES, op)) {
            received = true;
            yield chunk;
        }
        op.signal.throwIfAborted();
        if (!received) fail('PLAN_EMPTY_STREAM');
    } catch (error) {
        const translated = op.translate(error);
        const cause = error?.cause?.code || error?.code || error?.name || 'unknown';
        console.warn(
            `[VMPChatGPT][err] model=${request?.model ?? '?'} code=${translated?.code ?? 'UNKNOWN'} status=${translated?.status ?? 'none'} cause=${cause}`
        );
        throw translated;
    } finally {
        op.close();
    }
}

module.exports = Object.freeze({
    PlanHttpError,
    getModelCatalog,
    streamResponseBytes,
    isPromptCacheKeySupported,
    resetPromptCacheKeySupport
});