'use strict';

const { streamResponseBytes } = require('./planHttp');
const { createPlanEventStream } = require('./planEventStream');
const {
    PlanProtocolError,
    createTextCollector
} = require('./planProtocol');

function usageOf(usage) {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
        return null;
    }
    const result = {};
    for (const key of ['input_tokens', 'output_tokens', 'total_tokens']) {
        const value = usage[key];
        if (Number.isSafeInteger(value) && value >= 0) {
            result[key] = value;
        }
    }
    const cached = usage.input_tokens_details?.cached_tokens;
    const cacheWrite = usage.input_tokens_details?.cache_write_tokens;
    const inputDetails = {};
    if (Number.isSafeInteger(cached) && cached >= 0) {
        inputDetails.cached_tokens = cached;
    }
    if (Number.isSafeInteger(cacheWrite) && cacheWrite >= 0) {
        inputDetails.cache_write_tokens = cacheWrite;
    }
    if (Object.keys(inputDetails).length) {
        result.input_tokens_details = Object.freeze(inputDetails);
    }
    const reasoning = usage.output_tokens_details?.reasoning_tokens;
    if (Number.isSafeInteger(reasoning) && reasoning >= 0) {
        result.output_tokens_details = Object.freeze({ reasoning_tokens: reasoning });
    }
    return Object.keys(result).length ? Object.freeze(result) : null;
}

const MAX_REASONING_CHARS = 4 * 1024 * 1024;

// Reasoning items can accompany an assistant message. Raw chain-of-thought
// text is never forwarded; when explicitly enabled, only public reasoning
// summaries are streamed separately as reasoning_content.
const reasoningEvents = new Set([
    'response.reasoning_summary_part.added',
    'response.reasoning_summary_part.done',
    'response.reasoning_summary_text.delta',
    'response.reasoning_summary_text.done',
    'response.reasoning_text.delta',
    'response.reasoning_text.done'
]);

function extractSummaryFallback(output) {
    if (!Array.isArray(output)) return '';
    const parts = [];
    for (const item of output) {
        if (item?.type !== 'reasoning' || !Array.isArray(item.summary)) continue;
        for (const entry of item.summary) {
            if (entry?.type === 'summary_text' && typeof entry.text === 'string' && entry.text.length) {
                parts.push(entry.text);
            }
        }
    }
    return parts.join('\n\n');
}

function createInferenceCollector({ collectReasoning = false } = {}) {
    const text = createTextCollector();
    const pending = [];
    const pendingReasoning = [];
    const reasoningPieces = [];
    let reasoningLength = 0;
    let hasSummaryPart = false;
    let currentPartHasDelta = false;
    let terminal = false;
    let usage = null;
    let events = 0;

    function reject(code) {
        throw new PlanProtocolError(code);
    }

    function pushReasoningChunk(chunk) {
        if (typeof chunk !== 'string' || !chunk.length) return;
        if (reasoningLength + chunk.length > MAX_REASONING_CHARS) return;
        reasoningLength += chunk.length;
        pendingReasoning.push(chunk);
        reasoningPieces.push(chunk);
    }

    function push(event) {
        if (terminal) reject('PLAN_EVENT_AFTER_TERMINAL');
        if (++events > 100000) reject('PLAN_EVENT_LIMIT');
        if (!event || typeof event !== 'object' ||
            Array.isArray(event) || typeof event.type !== 'string') {
            reject('INVALID_PLAN_EVENT');
        }

        if (reasoningEvents.has(event.type)) {
            if (collectReasoning) {
                if (event.type === 'response.reasoning_summary_part.added') {
                    if (hasSummaryPart && reasoningPieces.length &&
                        !reasoningPieces[reasoningPieces.length - 1].endsWith('\n')) {
                        pushReasoningChunk('\n\n');
                    }
                    currentPartHasDelta = false;
                } else if (event.type === 'response.reasoning_summary_text.delta') {
                    if (typeof event.delta === 'string' && event.delta.length) {
                        hasSummaryPart = true;
                        currentPartHasDelta = true;
                        pushReasoningChunk(event.delta);
                    }
                } else if (event.type === 'response.reasoning_summary_text.done') {
                    if (!currentPartHasDelta && typeof event.text === 'string' && event.text.length) {
                        hasSummaryPart = true;
                        currentPartHasDelta = true;
                        pushReasoningChunk(event.text);
                    }
                }
            }
            return;
        }

        if ((event.type === 'response.output_item.added' ||
            event.type === 'response.output_item.done') &&
            event.item?.type === 'reasoning') {
            return;
        }

        if (event.type === 'response.completed') {
            const response = event.response;
            if (!response || !Array.isArray(response.output)) {
                reject('INVALID_PLAN_COMPLETION');
            }
            if (collectReasoning && !reasoningPieces.length) {
                const fallback = extractSummaryFallback(response.output);
                if (fallback) pushReasoningChunk(fallback);
            }
            const output = response.output.filter(item =>
                item?.type !== 'reasoning'
            );
            text.push({
                type: 'response.completed',
                response: {
                    id: response.id,
                    status: response.status,
                    error: response.error,
                    incomplete_details: response.incomplete_details,
                    output
                }
            });
            usage = usageOf(response.usage);
            terminal = true;
            return;
        }

        // Unknown output items, native tool calls and failed or incomplete
        // responses are handled by the strict text protocol collector.
        const appended = text.push(event);
        if (event.type === 'response.output_text.delta' && appended) {
            pending.push(appended);
        }
    }

    function drain() {
        if (!pending.length) return '';
        const value = pending.join('');
        pending.length = 0;
        return value;
    }

    function drainReasoning() {
        if (!pendingReasoning.length) return '';
        const value = pendingReasoning.join('');
        pendingReasoning.length = 0;
        return value;
    }

    function finish() {
        if (!terminal) reject('PLAN_MISSING_COMPLETION');
        const result = text.finish();
        if (result.completed !== true || typeof result.text !== 'string' ||
            !result.text.length || !result.text.isWellFormed()) {
            reject('INVALID_PLAN_COMPLETION');
        }
        const reasoningText = reasoningPieces.join('');
        const reasoning = reasoningText.length > 0 && reasoningText.isWellFormed()
            ? reasoningText : null;
        return Object.freeze({
            text: result.text,
            reasoning,
            completed: true,
            usage
        });
    }

    function abort() {
        pending.length = 0;
        pendingReasoning.length = 0;
        reasoningPieces.length = 0;
        usage = null;
        text.abort();
    }

    return Object.freeze({ push, drain, drainReasoning, finish, abort });
}

// Internal API only. The session owner supplies a valid authorized session.
// This module does not expose a URL, proxy route or account selection API.
async function* streamPlanText(accessToken, request, signal, options) {
    if (!(signal instanceof AbortSignal)) {
        throw new PlanProtocolError('PLAN_INVALID_SIGNAL');
    }
    signal.throwIfAborted();

    const collector = createInferenceCollector({
        collectReasoning: Boolean(request?.reasoning?.summary)
    });
    const parser = createPlanEventStream({ collector });
    let complete = false;

    try {
        const upstream = streamResponseBytes(accessToken, request, signal, options);
        for await (const bytes of upstream) {
            signal.throwIfAborted();
            options?.onBytes?.();
            parser.push(bytes);
            // The terminal frame is in. Release the HTTP connection instead
            // of waiting for a proxy or server to close it.
            if (parser.completed) break;
            const reasoningDelta = collector.drainReasoning();
            if (reasoningDelta) {
                yield Object.freeze({ type: 'reasoning', text: reasoningDelta });
            }
            const delta = collector.drain();
            if (delta) {
                yield Object.freeze({ type: 'delta', text: delta });
            }
        }

        signal.throwIfAborted();
        const result = parser.finish();
        const reasoningTail = collector.drainReasoning();
        if (reasoningTail) {
            yield Object.freeze({ type: 'reasoning', text: reasoningTail });
        }
        const tail = collector.drain();
        if (tail) {
            yield Object.freeze({ type: 'delta', text: tail });
        }
        signal.throwIfAborted();
        complete = true;
        yield Object.freeze({
            type: 'completed',
            text: result.text,
            reasoning: result.reasoning,
            usage: result.usage
        });
    } finally {
        if (!complete) parser.abort();
    }
}

async function collectPlanText(accessToken, request, signal, options) {
    let result = null;
    for await (const event of streamPlanText(accessToken, request, signal, options)) {
        if (event.type === 'completed') result = event;
    }
    signal.throwIfAborted();
    if (!result) throw new PlanProtocolError('PLAN_MISSING_COMPLETION');
    return result;
}

module.exports = Object.freeze({ streamPlanText, collectPlanText });