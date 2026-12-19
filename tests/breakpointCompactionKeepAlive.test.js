'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'modules', 'chatCompletionHandler.js'), 'utf8');
const start = source.indexOf('let compactionTimer = null;');
const end = source.indexOf('let finalizeResponseCacheRecorder', start);
assert.ok(start > 0 && end > start);

function setup(stream = true) {
    const res = new EventEmitter();
    const controller = new AbortController();
    const headers = new Map();
    const writes = [];
    const timers = new Set();
    res.status = code => { res.statusCode = code; return res; };
    res.setHeader = (key, value) => {
        assert.ok(!res.headersSent);
        headers.set(key.toLowerCase(), value);
    };
    res.flushHeaders = () => { res.headersSent = true; };
    res.write = value => { writes.push(value); return true; };
    const sandbox = {
        res, abortController: controller, isOriginalRequestStreaming: stream,
        setInterval(fn, ms) {
            assert.equal(ms, 10000);
            const timer = { fn, unref() {} };
            timers.add(timer);
            return timer;
        },
        clearInterval(timer) { timers.delete(timer); },
    };
    vm.runInNewContext(source.slice(start, end) +
        '\nthis.begin = startCompactionKeepAlive; this.stop = stopCompactionKeepAlive;', sandbox);
    return { res, headers, controller, writes, timers, begin: sandbox.begin, stop: sandbox.stop,
        tick: () => { for (const timer of timers) timer.fn(); } };
}

test('blocking compaction sends immediate SSE headers and comment-only keepalives beyond 500 seconds', () => {
    const t = setup();
    t.begin();
    t.begin();
    assert.equal(t.res.statusCode, 200);
    assert.equal(t.res.headersSent, true);
    assert.equal(t.headers.get('content-type'), 'text/event-stream');
    assert.equal(t.timers.size, 1);
    assert.equal(t.writes.length, 1);
    for (let i = 0; i < 90; i++) t.tick();
    assert.equal(t.writes.length, 91);
    assert.ok(t.writes.every(value => value === ': vcp-compaction-keepalive\n\n'));
    t.stop();
    t.stop();
    t.tick();
    assert.equal(t.writes.length, 91);
    assert.equal(t.timers.size, 0);
    assert.equal(t.res.listenerCount('close'), 0);
    assert.equal(t.res.listenerCount('finish'), 0);
    assert.equal(getEventListeners(t.controller.signal, 'abort').length, 0);
});

test('non-stream and unavailable responses do not start a heartbeat', () => {
    for (const state of ['nonstream', 'destroyed', 'writableEnded', 'headersSent', 'aborted']) {
        const t = setup(state !== 'nonstream');
        if (state === 'aborted') t.controller.abort();
        else if (state !== 'nonstream') t.res[state] = true;
        t.begin();
        assert.equal(t.timers.size, 0);
        assert.equal(t.writes.length, 0);
    }
});

test('abort, close, finish and write failures immediately release the heartbeat', () => {
    for (const state of ['abort', 'close', 'finish', 'writeError']) {
        const t = setup();
        t.begin();
        if (state === 'abort') t.controller.abort();
        else if (state === 'writeError') {
            t.res.write = () => { throw new Error('closed'); };
            t.tick();
        } else t.res.emit(state);
        assert.equal(t.timers.size, 0);
        assert.equal(getEventListeners(t.controller.signal, 'abort').length, 0);
        assert.equal(t.res.listenerCount('close'), 0);
        assert.equal(t.res.listenerCount('finish'), 0);
        t.tick();
        assert.equal(t.writes.length, 1);
    }
});

test('heartbeat respects downstream backpressure', () => {
    const t = setup();
    t.begin();
    t.res.writableNeedDrain = true;
    t.tick();
    assert.equal(t.writes.length, 1);
    t.res.writableNeedDrain = false;
    t.tick();
    assert.equal(t.writes.length, 2);
    t.stop();
});
