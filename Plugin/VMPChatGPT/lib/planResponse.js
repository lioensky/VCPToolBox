'use strict';

const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { PlanProtocolError } = require('./planProtocol');
const { createToolTailGuard } = require('./planToolTail');

// The host's generic stream handler ends a stream that delivers no chunk for
// 90 s by default. A long reasoning phase can stay silent for longer.
const KEEPALIVE_MS = 30000;
const KEEPALIVE = Buffer.from(': vmp-keepalive\n\n', 'utf8');

const ERROR_CODES = new Map([
    // subscription_sharing_usage_limit_exceeded is a short-lived limit while several
    // requests share one subscription; it clears within minutes, the quota is not used up.
    ['PLAN_USAGE_LIMIT', 'PROVIDER_RATE_LIMITED'],
    ['PLAN_USAGE_UNAVAILABLE', 'PROVIDER_USAGE_UNAVAILABLE'],
    ['PLAN_RATE_LIMITED', 'PROVIDER_RATE_LIMITED'],
    ['PLAN_RATE_OR_USAGE_LIMIT', 'PROVIDER_RATE_LIMITED'],
    ['PLAN_REAUTH_REQUIRED', 'PROVIDER_AUTH_REQUIRED'],
    ['PLAN_AUTH_UNCONFIRMED', 'PROVIDER_AUTH_REQUIRED'],
    ['PLAN_NOT_ELIGIBLE', 'PROVIDER_ACCESS_DENIED'],
    ['PLAN_PERMISSION_DENIED', 'PROVIDER_ACCESS_DENIED'],
    ['PLAN_ACCESS_DENIED', 'PROVIDER_ACCESS_DENIED'],
    ['PLAN_SESSION_UNAVAILABLE', 'PROVIDER_NOT_READY'],
    ['PLAN_UNSUPPORTED_PARAMETER', 'PROVIDER_UNSUPPORTED_CAPABILITY'],
    ['PLAN_UNSUPPORTED_CAPABILITY', 'PROVIDER_UNSUPPORTED_CAPABILITY'],
    ['PLAN_REQUEST_TOO_LARGE', 'PROVIDER_CONTEXT_BUDGET_EXCEEDED'],
    ['PLAN_REQUEST_REJECTED', 'PROVIDER_REQUEST_REJECTED'],
    ['PLAN_INVALID_REQUEST', 'INVALID_PROVIDER_REQUEST'],
    ['PLAN_TIMEOUT', 'PROVIDER_RESPONSE_TIMEOUT'],
    ['PLAN_SERVICE_UNAVAILABLE', 'PROVIDER_UNAVAILABLE']
]);

function publicFailure(error) {
    const code = ERROR_CODES.get(error?.code) ?? 'PROVIDER_UPSTREAM_FAILURE';
    return Object.assign(new Error(code), { code });
}

function projectUsage(usage) {
    if (!usage) return null;
    const result = {};
    for (const [source, target] of [
        ['input_tokens', 'prompt_tokens'],
        ['output_tokens', 'completion_tokens'],
        ['total_tokens', 'total_tokens']
    ]) {
        const value = usage[source];
        if (Number.isSafeInteger(value) && value >= 0) result[target] = value;
    }
    const cached = usage.input_tokens_details?.cached_tokens;
    if (Number.isSafeInteger(cached) && cached >= 0) {
        result.prompt_tokens_details = { cached_tokens: cached };
    }
    const reasoning = usage.output_tokens_details?.reasoning_tokens;
    if (Number.isSafeInteger(reasoning) && reasoning >= 0) {
        result.completion_tokens_details = { reasoning_tokens: reasoning };
    }
    return Object.keys(result).length ? result : null;
}

function completedResponse(identity, result) {
    if (result?.type !== 'completed' ||
        typeof result.text !== 'string' || !result.text.length ||
        !result.text.isWellFormed()) {
        throw new PlanProtocolError('INVALID_PLAN_COMPLETION');
    }
    const usage = projectUsage(result.usage);
    const hasReasoning = typeof result.reasoning === 'string' &&
        result.reasoning.length > 0 && result.reasoning.isWellFormed();
    const message = {
        role: 'assistant',
        content: result.text,
        ...(hasReasoning ? { reasoning_content: result.reasoning } : {})
    };
    return {
        ...identity,
        object: 'chat.completion',
        choices: [{
            index: 0,
            message,
            finish_reason: 'stop'
        }],
        ...(usage ? { usage } : {})
    };
}

function encodeChunk(identity, delta, finishReason = null, usage = null) {
    const payload = {
        ...identity,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(usage ? { usage } : {})
    };
    return Buffer.from('data: ' + JSON.stringify(payload) + '\n\n', 'utf8');
}

function logToolTail(identity, chars) {
    console.warn(`[VMPChatGPT][tool-tail] model=${identity.model} stopped after ${chars} chars of blank or repeated output following a complete tool block`);
}

// No end marker may precede an independently confirmed upstream completion,
// except when the output after a complete tool block has degenerated: that
// response is closed at the tool block without a terminal frame or usage.
// Text fragments remain provisional until that point.
async function* encodeEvents(identity, events, signal) {
    const findToolTail = createToolTailGuard();
    let stopped = false;
    let terminal = null;
    let sentRole = false;
    let sentText = false;
    let sentContent = '';
    for await (const event of events) {
        signal.throwIfAborted();
        if (terminal !== null) {
            throw new PlanProtocolError('PLAN_EVENT_AFTER_TERMINAL');
        }
        if (event?.type === 'reasoning') {
            if (typeof event.text !== 'string') {
                throw new PlanProtocolError('INVALID_PLAN_EVENT');
            }
            if (!event.text.length) continue;
            const delta = sentRole
                ? { reasoning_content: event.text }
                : { role: 'assistant', reasoning_content: event.text };
            sentRole = true;
            yield encodeChunk(identity, delta);
        } else if (event?.type === 'delta') {
            if (typeof event.text !== 'string') {
                throw new PlanProtocolError('INVALID_PLAN_TEXT_DELTA');
            }
            let text = event.text;
            if (!text.length) continue;
            const received = sentContent + text;
            const toolEnd = findToolTail(received);
            if (toolEnd >= 0) {
                logToolTail(identity, received.length - toolEnd);
                stopped = true;
                // Text already sent cannot be taken back; send only what is
                // still missing from the tool block.
                text = received.slice(sentContent.length, toolEnd);
            }
            if (text) {
                const delta = sentRole
                    ? { content: text }
                    : { role: 'assistant', content: text };
                sentRole = true;
                sentText = true;
                sentContent += text;
                yield encodeChunk(identity, delta);
            }
            // Leaving the loop closes the upstream request.
            if (stopped) break;
        } else if (event?.type === 'completed') {
            terminal = completedResponse(identity, event);
        } else {
            throw new PlanProtocolError('INVALID_PLAN_EVENT');
        }
    }
    signal.throwIfAborted();
    if (stopped) {
        yield encodeChunk(identity, {}, 'stop');
        yield Buffer.from('data: [DONE]\n\n', 'utf8');
        return;
    }
    if (!terminal) {
        throw new PlanProtocolError('PLAN_MISSING_COMPLETION');
    }
    const finalText = terminal.choices?.[0]?.message?.content ?? '';
    if (!sentText) {
        if (typeof finalText === 'string' && finalText.length) {
            const delta = sentRole
                ? { content: finalText }
                : { role: 'assistant', content: finalText };
            sentRole = true;
            sentText = true;
            sentContent = finalText;
            yield encodeChunk(identity, delta);
        }
    } else if (finalText !== sentContent) {
        if (finalText.startsWith(sentContent)) {
            const tail = finalText.slice(sentContent.length);
            sentContent = finalText;
            yield encodeChunk(identity, { content: tail });
        } else {
            throw new PlanProtocolError('PLAN_TEXT_MISMATCH');
        }
    }
    if (!sentText) {
        throw new PlanProtocolError('PLAN_MISSING_COMPLETION');
    }
    yield encodeChunk(identity, {}, 'stop', terminal.usage ?? null);
    signal.throwIfAborted();
    yield Buffer.from('data: [DONE]\n\n', 'utf8');
}

// Pull-based adapter. Stop the upstream fetch immediately on destruction,
// including when iterator.next() is still waiting for a network event.
function createBody(iterator, first, controller, signal) {
    let buffered = first;
    let reading = false;
    let ended = false;
    const body = new Readable({
        highWaterMark: 64 * 1024,
        read() {
            if (reading || ended || this.destroyed) return;
            reading = true;
            const next = buffered;
            buffered = null;
            Promise.resolve().then(() => {
                signal.throwIfAborted();
                return next ?? iterator.next();
            }).then(item => {
                reading = false;
                if (this.destroyed) return;
                signal.throwIfAborted();
                if (item.done) {
                    ended = true;
                    clearInterval(keepalive);
                    this.push(null);
                    return;
                }
                this.push(item.value);
            }).catch(error => {
                reading = false;
                if (this.destroyed) return;
                // The public code alone cannot tell a dropped connection from a stall or a protocol error.
                if (!signal.aborted) {
                    console.warn(`[VMPChatGPT][stream-err] code=${error?.code ?? error?.name ?? 'UNKNOWN'} cause=${error?.cause?.code ?? error?.cause?.message ?? error?.message ?? 'none'}`);
                }
                this.destroy(publicFailure(error));
            });
        },
        destroy(error, done) {
            clearInterval(keepalive);
            signal.removeEventListener('abort', cancel);
            buffered = null;
            controller.abort();
            if (!ended) {
                try {
                    Promise.resolve(iterator.return?.()).catch(() => {});
                } catch { /* Do not replace the original failure. */ }
            }
            done(error);
        }
    });

    // While the next upstream event is pending, send the host an SSE comment.
    // It carries no content and does not renew the upstream idle timer.
    const keepalive = setInterval(() => {
        if (reading && !ended && !body.destroyed) body.push(KEEPALIVE);
    }, KEEPALIVE_MS);
    keepalive.unref?.();

    function cancel() {
        if (!body.destroyed && !ended) {
            body.destroy(Object.assign(new Error('PROVIDER_REQUEST_CLOSED'), {
                code: 'PROVIDER_REQUEST_CLOSED'
            }));
        }
    }

    // Cancellation can happen before the host attaches its stream listeners.
    body.on('error', () => {});
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    return body;
}

function createCompatJsonResponse(payload) {
    const text = JSON.stringify(payload);
    const bytes = Buffer.from(text, 'utf8');
    const headers = new Headers({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store'
    });
    return Object.freeze({
        status: 200,
        statusText: 'OK',
        ok: true,
        headers,
        body: Readable.from([bytes]),
        async text() { return text; },
        async json() { return JSON.parse(text); },
        async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
    });
}

function createCompatStreamResponse(body) {
    const headers = new Headers({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store'
    });
    async function readAll() {
        const chunks = [];
        for await (const chunk of body) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
    }
    return Object.freeze({
        status: 200,
        statusText: 'OK',
        ok: true,
        headers,
        body,
        async text() { return (await readAll()).toString('utf8'); },
        async json() { return JSON.parse((await readAll()).toString('utf8')); },
        async arrayBuffer() {
            const buf = await readAll();
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
    });
}

// openText is supplied by the private provider session. No endpoint, token,
// original HTTP headers or unrelated credentials enter this adapter.
async function createVcpPlanResponse({ model, stream, signal, openText } = {}) {
    if (typeof model !== 'string' || !model ||
        typeof stream !== 'boolean' || !(signal instanceof AbortSignal) ||
        typeof openText !== 'function') {
        throw publicFailure({ code: 'PLAN_INVALID_REQUEST' });
    }

    signal.throwIfAborted();
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    const identity = Object.freeze({
        id: 'chatcmpl-vmp-' + randomUUID(),
        model,
        created: Math.floor(Date.now() / 1000)
    });
    let transferred = false;
    let iterator;
    let body;

    try {
        active.throwIfAborted();
        const events = openText(active);
        if (typeof events?.[Symbol.asyncIterator] !== 'function') {
            throw new PlanProtocolError('INVALID_PLAN_STREAM');
        }

        if (!stream) {
            const findToolTail = createToolTailGuard();
            let terminal = null;
            let text = '';
            let reasoning = '';
            for await (const event of events) {
                active.throwIfAborted();
                if (terminal !== null) {
                    throw new PlanProtocolError('PLAN_EVENT_AFTER_TERMINAL');
                }
                if (event?.type === 'completed') {
                    terminal = completedResponse(identity, event);
                } else if (
                    (event?.type !== 'delta' && event?.type !== 'reasoning') ||
                    typeof event.text !== 'string'
                ) {
                    throw new PlanProtocolError('INVALID_PLAN_EVENT');
                } else if (event.type === 'reasoning') {
                    reasoning += event.text;
                } else {
                    text += event.text;
                    const toolEnd = findToolTail(text);
                    if (toolEnd >= 0) {
                        logToolTail(identity, text.length - toolEnd);
                        terminal = completedResponse(identity, {
                            type: 'completed', text: text.slice(0, toolEnd), reasoning
                        });
                        break;
                    }
                }
            }
            active.throwIfAborted();
            if (!terminal) throw new PlanProtocolError('PLAN_MISSING_COMPLETION');
            transferred = true;
            return createCompatJsonResponse(terminal);
        }

        iterator = encodeEvents(identity, events, active);
        // Detect immediate upstream failure before handing a successful
        // response to the existing VCP stream handler.
        const first = await iterator.next();
        active.throwIfAborted();
        if (first.done) throw new PlanProtocolError('PLAN_EMPTY_STREAM');

        body = createBody(iterator, first, controller, active);
        const response = createCompatStreamResponse(body);
        active.throwIfAborted();
        transferred = true;
        return response;
    } catch (error) {
        if (signal.aborted) signal.throwIfAborted();
        throw publicFailure(error);
    } finally {
        if (!transferred) {
            controller.abort();
            body?.destroy();
            if (iterator) {
                try {
                    Promise.resolve(iterator.return()).catch(() => {});
                } catch { /* Already closed. */ }
            }
        }
    }
}

module.exports = Object.freeze({ createVcpPlanResponse, publicFailure, projectUsage });