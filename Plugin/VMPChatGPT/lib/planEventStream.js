'use strict';

const { TextDecoder } = require('node:util');
const {
    PlanProtocolError,
    createTextCollector
} = require('./planProtocol');

const MAX_LINE_CHARS = 8 * 1024 * 1024;
const MAX_EVENT_CHARS = 12 * 1024 * 1024;
const MAX_STREAM_BYTES = 64 * 1024 * 1024;

function createPlanEventStream({ collector = createTextCollector() } = {}) {
    if (!collector || typeof collector.push !== 'function' ||
        typeof collector.finish !== 'function' ||
        typeof collector.abort !== 'function') {
        throw new TypeError('A synchronous event collector is required.');
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });

    let state = 'open';
    let pendingCR = false;
    let line = '';
    let eventName = '';
    let data = [];
    let eventChars = 0;
    let totalBytes = 0;
    let transportDone = false;
    let completed = false;

    function clear() {
        line = '';
        eventName = '';
        data = [];
        eventChars = 0;
        pendingCR = false;
    }

    function abort() {
        state = 'failed';
        clear();
        collector.abort();
    }

    function reject(code) {
        abort();
        throw new PlanProtocolError(code);
    }

    function dispatch() {
        const name = eventName;
        const fields = data;
        eventName = '';
        data = [];
        eventChars = 0;
        if (fields.length === 0) return;

        const payload = fields.join('\n');
        if (transportDone) reject('PLAN_DATA_AFTER_DONE');

        if (payload === '[DONE]') {
            if (!completed) reject('PLAN_MISSING_COMPLETION');
            if (name && name !== 'message') {
                reject('PLAN_EVENT_NAME_MISMATCH');
            }
            transportDone = true;
            return;
        }

        let event;
        try {
            event = JSON.parse(payload);
        } catch {
            reject('INVALID_PLAN_EVENT_JSON');
        }

        if (name && name !== 'message' && name !== event?.type) {
            reject('PLAN_EVENT_NAME_MISMATCH');
        }

        try {
            collector.push(event);
        } catch (error) {
            abort();
            if (error instanceof PlanProtocolError) throw error;
            throw new PlanProtocolError('INVALID_PLAN_EVENT');
        }

        if (event.type === 'response.completed') completed = true;
    }

    function consumeLine() {
        const current = line;
        line = '';
        if (current.length === 0) {
            dispatch();
            return;
        }
        if (current.startsWith(':')) return;

        const colon = current.indexOf(':');
        const field = colon < 0 ? current : current.slice(0, colon);
        let value = colon < 0 ? '' : current.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);

        if (field === 'event') {
            if (value.length > 256) reject('PLAN_EVENT_NAME_LIMIT');
            eventName = value;
        } else if (field === 'data') {
            eventChars += value.length + 1;
            if (eventChars > MAX_EVENT_CHARS || data.length >= 65536) {
                reject('PLAN_EVENT_SIZE_LIMIT');
            }
            data.push(value);
        }
        // id, retry and unknown fields do not initiate reconnection.
    }

    function consumeText(text) {
        let start = 0;
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            if (pendingCR) {
                pendingCR = false;
                if (ch === 10) {
                    start = i + 1;
                    continue;
                }
            }
            if (ch !== 10 && ch !== 13) continue;

            line += text.slice(start, i);
            if (line.length > MAX_LINE_CHARS) reject('PLAN_LINE_LIMIT');
            consumeLine();
            pendingCR = ch === 13;
            start = i + 1;
        }
        line += text.slice(start);
        if (line.length > MAX_LINE_CHARS) reject('PLAN_LINE_LIMIT');
    }

    function push(bytes) {
        if (state !== 'open') reject('PLAN_STREAM_NOT_OPEN');
        if (!(bytes instanceof Uint8Array)) reject('INVALID_PLAN_STREAM_CHUNK');
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_STREAM_BYTES) reject('PLAN_STREAM_SIZE_LIMIT');

        let text;
        try {
            text = decoder.decode(bytes, { stream: true });
        } catch {
            reject('INVALID_PLAN_UTF8');
        }
        consumeText(text);
    }

    // After response.completed only an optional [DONE] frame may follow.
    // A connection that closes partway through that frame is not a failure.
    function partialDoneAfterCompletion() {
        if (!completed || transportDone) return false;
        if (eventName !== '' && eventName !== 'message') return false;
        if (data.length === 0) {
            return eventName === '' &&
                ('data: [DONE]'.startsWith(line) || 'data:[DONE]'.startsWith(line));
        }
        return data.length === 1 && data[0] === '[DONE]' && line === '';
    }

    function finish() {
        if (state !== 'open') reject('PLAN_STREAM_NOT_OPEN');
        let tail;
        try {
            tail = decoder.decode();
        } catch {
            reject('INVALID_PLAN_UTF8');
        }
        consumeText(tail);

        // The SSE algorithm discards an event without a final blank line.
        // A protocol-specific guard additionally rejects unfinished trailing
        // payload after completion rather than accepting ambiguous output.
        if ((line.length !== 0 || data.length !== 0 || eventName !== '') &&
            !partialDoneAfterCompletion()) {
            reject('PLAN_UNFINISHED_EVENT');
        }

        try {
            const result = collector.finish();
            state = 'consumed';
            clear();
            return result;
        } catch (error) {
            abort();
            if (error instanceof PlanProtocolError) throw error;
            throw new PlanProtocolError('INVALID_PLAN_COMPLETION');
        }
    }

    return Object.freeze({
        push, finish, abort,
        // True once response.completed has been accepted.
        get completed() { return completed; }
    });
}

module.exports = Object.freeze({ createPlanEventStream });
