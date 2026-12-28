'use strict';

// Offline protocol prototype. No I/O, environment lookup, account state,
// authentication, plugin manifest or provider transport.

const MODEL_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_MODELS = 1000;
const MAX_EVENT_COUNT = 100000;
const MAX_TEXT_CHARS = 4 * 1024 * 1024;

class PlanProtocolError extends Error {
    constructor(code) {
        super(code);
        this.name = 'PlanProtocolError';
        this.code = code;
    }
}

function fail(code) {
    throw new PlanProtocolError(code);
}

function projectCatalog(payload) {
    if (!Array.isArray(payload?.models) ||
        payload.models.length > MAX_MODELS) {
        fail('INVALID_PLAN_CATALOG');
    }

    const result = [];
    const seen = new Set();
    for (const row of payload.models) {
        if (row?.visibility !== 'list') continue;
        const slug = row.slug;
        if (typeof slug !== 'string' || !MODEL_SLUG.test(slug)) {
            fail('INVALID_PLAN_MODEL');
        }
        if (seen.has(slug)) fail('DUPLICATE_PLAN_MODEL');
        seen.add(slug);

        const label = row.display_name;
        const displayName = typeof label === 'string' &&
            label.trim().length > 0 && label.length <= 160 &&
            !/\p{Cc}/u.test(label)
            ? label.trim() : slug;

        result.push(Object.freeze({ id: slug, displayName }));
    }
    return Object.freeze(result);
}

// Recovery classification is deliberately independent from HTTP status.
// No provider message, diagnostic object or arbitrary param is returned.
const RECOVERY = new Map([
    ['subscription_sharing_user_not_eligible',
        ['PLAN_NOT_ELIGIBLE', 'stop']],
    ['subscription_sharing_usage_limit_exceeded',
        ['PLAN_USAGE_LIMIT', 'manage-usage']],
    ['subscription_sharing_usage_unavailable',
        ['PLAN_USAGE_UNAVAILABLE', 'retry-later']],
    ['subscription_sharing_unsupported_capability',
        ['PLAN_UNSUPPORTED_CAPABILITY', 'review-input']],
    ['subscription_sharing_route_not_supported',
        ['PLAN_ROUTE_UNSUPPORTED', 'review-integration']],
    ['subscription_sharing_invalid_user',
        ['PLAN_IDENTITY_UNCONFIRMED', 'review-authorization']],
    ['chatpass_v2_scope_not_authorized',
        ['PLAN_PERMISSION_DENIED', 'review-authorization']],
    ['chatpass_v2_invalid_authorization_context',
        ['PLAN_PERMISSION_DENIED', 'review-authorization']],
    ['subscription_sharing_user_unavailable',
        ['PLAN_USER_UNAVAILABLE', 'retry-later']]
]);

function classifyPlanFailure({ status, code } = {}) {
    const known = typeof code === 'string' ? RECOVERY.get(code) : null;
    const fallback = new Map([
        [400, ['PLAN_REQUEST_REJECTED', 'review-input']],
        [401, ['PLAN_AUTH_UNCONFIRMED', 'review-authorization']],
        [403, ['PLAN_ACCESS_DENIED', 'review-integration']],
        [429, ['PLAN_RATE_OR_USAGE_LIMIT', 'manage-usage']],
        [503, ['PLAN_TEMPORARILY_UNAVAILABLE', 'retry-later']]
    ]);
    const [category, action] = known ?? fallback.get(status) ??
        ['PLAN_UPSTREAM_FAILURE', 'stop'];

    return Object.freeze({
        category,
        action,
        status: Number.isInteger(status) && status >= 100 && status <= 599
            ? status : null,
        automatedRetry: false,
        billingFallback: false
    });
}

// Separates consecutive assistant messages (e.g. commentary, then the final
// answer) in both the streamed text and the completed text.
const MESSAGE_SEPARATOR = '\n\n';

/**
 * Text-only collector for already parsed, synthetic Responses events.
 * No partial text is released as a completed assistant turn.
 * The caller must invoke finish() after the event stream terminates.
 * push() returns the text a delta event appended, separator included.
 */
function createTextCollector() {
    let state = 'open';
    let eventCount = 0;
    let textLength = 0;
    let responseId = null;
    let textItem;
    const pieces = [];

    function reject(code) {
        state = 'failed';
        pieces.length = 0;
        fail(code);
    }

    function push(event) {
        if (state !== 'open') reject('PLAN_EVENT_AFTER_TERMINAL');
        if (++eventCount > MAX_EVENT_COUNT) reject('PLAN_EVENT_LIMIT');
        if (!event || typeof event !== 'object' ||
            Array.isArray(event) || typeof event.type !== 'string') {
            reject('INVALID_PLAN_EVENT');
        }

        const response = event.response;
        if (response?.id !== undefined) {
            if (typeof response.id !== 'string' ||
                !response.id || response.id.length > 256) {
                reject('INVALID_PLAN_RESPONSE_ID');
            }
            if (responseId !== null && responseId !== response.id) {
                reject('PLAN_RESPONSE_CHANGED');
            }
            responseId = response.id;
        }

        switch (event.type) {
        case 'response.created':
        case 'response.in_progress':
            return;

        case 'response.output_text.delta': {
            if (typeof event.delta !== 'string') {
                reject('INVALID_PLAN_TEXT_DELTA');
            }
            if (!event.delta.length) return '';
            let appended = event.delta;
            const item = event.item_id ?? event.output_index;
            if (item !== undefined) {
                if (textItem !== undefined && textItem !== item && pieces.length) {
                    appended = MESSAGE_SEPARATOR + appended;
                }
                textItem = item;
            }
            textLength += appended.length;
            if (textLength > MAX_TEXT_CHARS) reject('PLAN_TEXT_LIMIT');
            pieces.push(appended);
            return appended;
        }

        case 'response.output_text.done':
            if (typeof event.text === 'string' && event.text.length && !pieces.length) {
                pieces.push(event.text);
            }
            return;

        case 'response.output_item.added':
        case 'response.output_item.done':
            if (event.item?.type === 'function_call') {
                reject('PLAN_UNSUPPORTED_OUTPUT');
            }
            return;

        case 'response.content_part.added':
        case 'response.content_part.done':
            return;

        case 'response.failed':
        case 'error': {
            const code = event.type === 'response.failed'
                ? response?.error?.code
                : event.code ?? event.error?.code;
            reject(classifyPlanFailure({ code }).category);
            return;
        }

        case 'response.incomplete':
            reject('PLAN_INCOMPLETE');
            return;

        case 'response.completed': {
            if (!response || response.status !== 'completed' ||
                response.error != null || response.incomplete_details != null ||
                !Array.isArray(response.output)) {
                reject('INVALID_PLAN_COMPLETION');
            }
            const completedParts = [];
            for (const item of response.output) {
                if (item?.type === 'function_call') {
                    reject('PLAN_UNSUPPORTED_OUTPUT');
                }
                if (item?.type !== 'message' || item.role !== 'assistant') continue;
                if (Array.isArray(item.content)) {
                    const hasText = item.content.some(part =>
                        part?.type === 'output_text' && typeof part.text === 'string' && part.text.length);
                    if (hasText && completedParts.some(part => part.length)) {
                        completedParts.push(MESSAGE_SEPARATOR);
                    }
                    for (const part of item.content) {
                        if (part?.type === 'output_text' && typeof part.text === 'string') {
                            completedParts.push(part.text);
                        }
                    }
                }
            }
            const streamedText = pieces.join('');
            const completedText = completedParts.join('');
            if (!completedText.length && !streamedText.length) {
                reject('PLAN_TEXT_MISMATCH');
            }
            if (completedText.length > 0) {
                if (!streamedText.length) {
                    pieces.push(completedText);
                } else if (completedText === streamedText) {
                    // Exact match.
                } else if (completedText.startsWith(streamedText)) {
                    pieces.push(completedText.slice(streamedText.length));
                } else {
                    reject('PLAN_TEXT_MISMATCH');
                }
            }
            state = 'completed';
            return;
        }

        default:
            // Safely ignore unknown/auxiliary Responses SSE events (e.g. annotations, keepalives).
            return;
        }
    }

    function finish() {
        if (state !== 'completed') reject('PLAN_MISSING_COMPLETION');
        state = 'consumed';
        const text = pieces.join('');
        pieces.length = 0;
        return Object.freeze({ text, completed: true });
    }

    function abort() {
        if (state === 'consumed') return;
        state = 'failed';
        pieces.length = 0;
    }

    return Object.freeze({ push, finish, abort });
}

module.exports = Object.freeze({
    PlanProtocolError,
    projectCatalog,
    classifyPlanFailure,
    createTextCollector
});
