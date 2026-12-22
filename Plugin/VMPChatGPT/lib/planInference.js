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

// Reasoning items can accompany an assistant message. They are never
// forwarded as answer text, persisted, or replayed as user instructions.
const reasoningEvents = new Set([
    'response.reasoning_summary_part.added',
    'response.reasoning_summary_part.done',
    'response.reasoning_summary_text.delta',
    'response.reasoning_summary_text.done',
    'response.reasoning_text.delta',
    'response.reasoning_text.done'
]);

function createInferenceCollector() {
    const text = createTextCollector();
    const pending = [];
    let terminal = false;
    let usage = null;
    let events = 0;

    function reject(code) {
        throw new PlanProtocolError(code);
    }

    function push(event) {
        if (terminal) reject('PLAN_EVENT_AFTER_TERMINAL');
        if (++events > 100000) reject('PLAN_EVENT_LIMIT');
        if (!event || typeof event !== 'object' ||
            Array.isArray(event) || typeof event.type !== 'string') {
            reject('INVALID_PLAN_EVENT');
        }

        if (reasoningEvents.has(event.type)) return;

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
        text.push(event);
        if (event.type === 'response.output_text.delta' && event.delta) {
            pending.push(event.delta);
        }
    }

    function drain() {
        if (!pending.length) return '';
        const value = pending.join('');
        pending.length = 0;
        return value;
    }

    function finish() {
        if (!terminal) reject('PLAN_MISSING_COMPLETION');
        const result = text.finish();
        if (result.completed !== true || typeof result.text !== 'string' ||
            !result.text.length || !result.text.isWellFormed()) {
            reject('INVALID_PLAN_COMPLETION');
        }
        return Object.freeze({
            text: result.text,
            completed: true,
            usage
        });
    }

    function abort() {
        pending.length = 0;
        usage = null;
        text.abort();
    }

    return Object.freeze({ push, drain, finish, abort });
}

// Internal API only. The session owner supplies a valid authorized session.
// This module does not expose a URL, proxy route or account selection API.
async function* streamPlanText(accessToken, request, signal, options) {
    if (!(signal instanceof AbortSignal)) {
        throw new PlanProtocolError('PLAN_INVALID_SIGNAL');
    }
    signal.throwIfAborted();

    const collector = createInferenceCollector();
    const parser = createPlanEventStream({ collector });
    let complete = false;

    try {
        const upstream = streamResponseBytes(accessToken, request, signal, options);
        for await (const bytes of upstream) {
            signal.throwIfAborted();
            parser.push(bytes);
            const delta = collector.drain();
            if (delta) {
                yield Object.freeze({ type: 'delta', text: delta });
            }
        }

        signal.throwIfAborted();
        const result = parser.finish();
        const tail = collector.drain();
        if (tail) {
            yield Object.freeze({ type: 'delta', text: tail });
        }
        signal.throwIfAborted();
        complete = true;
        yield Object.freeze({
            type: 'completed',
            text: result.text,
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