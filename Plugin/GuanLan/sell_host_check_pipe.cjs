'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const MAX_FRAME = 65536;
const MAX_OUTPUT = 512 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_STDERR_LOG_BYTES = 256 * 1024;
const UNVERIFIED = { status: 'unverified' };

function sanitizeStderr(text) {
    return String(text || '')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
        .replace(/((?:tushare_token|api_?key|token|secret|password|passwd|authorization)\s*[:=]\s*["']?)[^\s"',;}{]{4,}/gi, '$1[REDACTED]')
        .replace(/\b[0-9a-f]{32,64}\b/gi, '[REDACTED_HEX]')
        .trim();
}

function createStderrBuffer(limit = MAX_STDERR_BYTES) {
    const chunks = [];
    let total = 0;
    let truncated = false;
    return {
        push(chunk) {
            if (!chunk || !chunk.length) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (buf.length >= limit) {
                chunks.length = 0;
                chunks.push(buf.subarray(buf.length - limit));
                total = limit;
                truncated = true;
                return;
            }
            chunks.push(buf);
            total += buf.length;
            while (total > limit && chunks.length) {
                const excess = total - limit;
                if (chunks[0].length <= excess) {
                    total -= chunks[0].length;
                    chunks.shift();
                } else {
                    chunks[0] = chunks[0].subarray(excess);
                    total -= excess;
                }
                truncated = true;
            }
        },
        text() {
            if (!chunks.length) return '';
            const cleaned = sanitizeStderr(Buffer.concat(chunks).toString('utf8'));
            if (!cleaned) return '';
            return truncated ? `[stderr truncated to last ${limit}B]\n${cleaned}` : cleaned;
        },
    };
}

function recordStderrFailure(root, header, stderrText) {
    if (!stderrText) return;
    try {
        const logDir = path.join(root, 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        const logPath = path.join(logDir, 'check_pipe_stderr.log');
        try {
            const st = fs.statSync(logPath);
            if (st.size > MAX_STDERR_LOG_BYTES) {
                fs.writeFileSync(logPath, fs.readFileSync(logPath).subarray(-65536));
            }
        } catch { /* log file does not exist yet */ }
        fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${header}\n${stderrText}\n---\n`, 'utf8');
    } catch { /* diagnostic logging must never affect check result */ }
}

function createCheckPipe({ root, python, environment = {}, collect }) {
    if (!path.isAbsolute(root) || !path.isAbsolute(python) || typeof collect !== 'function') {
        throw new TypeError('Invalid sell-check pipe deployment configuration.');
    }
    const entry = path.join(root, 'sell_host_check_worker.py');
    return function check({ symbol, domain, fast, forceRefresh, requireClose = false }, { deadline, signal, requestIp } = {}) {
        if (typeof symbol !== 'string' || !/^[0-9]{6}$/.test(symbol)
            || !['real', 'paper'].includes(domain) || typeof fast !== 'boolean'
            || typeof forceRefresh !== 'boolean' || (fast && forceRefresh)
            || typeof requireClose !== 'boolean' || (fast && requireClose) || !Number.isFinite(deadline)) {
            return Promise.resolve({ status: 'error', reason: 'invalid_sell_check_parameters' });
        }
        const until = Math.min(deadline, performance.now() + (fast ? 15000 : 240000));
        const remaining = Math.floor(until - performance.now());
        if (remaining <= 5000 || signal?.aborted) {
            return Promise.resolve({ status: 'unavailable', reason: 'no_check_budget' });
        }
        return new Promise(resolve => {
            let child;
            try {
                child = spawn(python, ['-B', entry], {
                    cwd: root, env: { ...environment, PYTHONIOENCODING: 'utf-8' },
                    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
                });
            } catch {
                resolve({ status: 'unavailable', reason: 'check_worker_start_failed' });
                return;
            }

            const events = new AbortController();
            const stderrBuf = createStderrBuffer();
            let done = false;
            let requested = false;
            let finalResult;
            let buffer = Buffer.alloc(0);
            let bytes = 0;
            const abort = () => finish('check_cancelled', true);
            const timer = setTimeout(
                () => finish('check_deadline_exhausted', true),
                Math.max(0, Math.ceil(until - performance.now())),
            );

            function finish(reason, terminate = false) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                events.abort();
                if (reason) {
                    const stderrText = stderrBuf.text();
                    if (stderrText) {
                        recordStderrFailure(root, `sell_check(${symbol}/${domain}) ${reason}`, stderrText);
                    }
                }
                child.stdin.destroy();
                if (terminate) child.kill();
                resolve(reason ? { status: 'unavailable', reason } : finalResult);
            }

            function sendEvent(event) {
                if (done || child.stdin.destroyed || child.stdin.writableEnded) return;
                let line;
                try {
                    // ASCII escaping bounds the same bytes on both protocol readers.
                    line = JSON.stringify({ type: 'event_result', event });
                    if (Buffer.byteLength(line, 'utf8') + 1 > MAX_FRAME) throw new Error();
                } catch {
                    line = JSON.stringify({ type: 'event_result', event: UNVERIFIED });
                }
                child.stdin.end(line + '\n', 'utf8');
            }

            function handle(frame) {
                if (!frame || typeof frame !== 'object' || Array.isArray(frame) || finalResult) {
                    finish('invalid_check_worker_frame', true);
                    return;
                }
                if (frame.type === 'sell_result' && frame.result
                    && typeof frame.result === 'object' && !Array.isArray(frame.result)
                    && typeof frame.result.status === 'string') {
                    finalResult = frame.result;
                    events.abort();
                    child.stdin.end();
                    return;
                }
                if (frame.type !== 'event_request' || requested || fast
                    || frame.symbol !== symbol || frame.force_refresh !== forceRefresh
                    || typeof frame.company !== 'string' || frame.company.length > 120
                    || !Number.isSafeInteger(frame.remaining_ms) || frame.remaining_ms <= 0) {
                    finish('invalid_check_worker_frame', true);
                    return;
                }
                requested = true;
                const eventDeadline = Math.min(until - 5000,
                    performance.now() + frame.remaining_ms);
                if (performance.now() >= eventDeadline) {
                    sendEvent(UNVERIFIED);
                    return;
                }
                Promise.resolve().then(() => collect({
                    symbol, company: frame.company, forceRefresh, deadline: eventDeadline,
                    requestIp, signal: events.signal,
                })).then(
                    value => sendEvent(performance.now() < eventDeadline ? value : UNVERIFIED),
                    () => sendEvent(UNVERIFIED),
                );
            }

            child.stdin.on('error', () => {});
            child.stdout.on('error', () => finish('check_worker_output_failed', true));
            child.stderr.on('data', chunk => {
                if (!done) stderrBuf.push(chunk);
            });
            child.stderr.on('error', () => {});
            child.on('error', () => finish('check_worker_process_failed', true));
            child.stdout.on('data', chunk => {
                if (done) return;
                bytes += chunk.length;
                if (bytes > MAX_OUTPUT) {
                    finish('check_worker_output_too_large', true);
                    return;
                }
                buffer = Buffer.concat([buffer, chunk]);
                let end;
                while (!done && (end = buffer.indexOf(10)) !== -1) {
                    const line = buffer.subarray(0, end);
                    buffer = buffer.subarray(end + 1);
                    if (line.length >= MAX_OUTPUT) {
                        finish('invalid_check_worker_frame', true);
                        return;
                    }
                    try {
                        handle(JSON.parse(line.toString('utf8')));
                    } catch {
                        finish('invalid_check_worker_frame', true);
                    }
                }
            });
            child.once('close', code => {
                if (performance.now() >= until) finish('check_deadline_exhausted');
                else if (code !== 0 || !finalResult || buffer.length) finish('check_worker_no_final_reply');
                else finish(null);
            });
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) abort();
            if (!done) {
                child.stdin.write(JSON.stringify({
                    type: 'sell_check', symbol, domain, fast,
                    force_refresh: forceRefresh, remaining_ms: remaining,
                    ...(requireClose ? { require_close: true } : {}),
                }) + '\n', 'utf8');
                if (fast) child.stdin.end();
            }
        });
    };
}

module.exports = { createCheckPipe };