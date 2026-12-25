'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { unpackPythonReply } = require('./sell_host_stdio_reply.cjs');

const DEFAULT_TIMEOUT_MS = 300000;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_STDERR_LOG_BYTES = 256 * 1024;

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

function recordStderrFailure(root, logName, header, stderrText) {
    if (!stderrText) return;
    try {
        const logDir = path.join(root, 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        const logPath = path.join(logDir, logName);
        try {
            const st = fs.statSync(logPath);
            if (st.size > MAX_STDERR_LOG_BYTES) {
                fs.writeFileSync(logPath, fs.readFileSync(logPath).subarray(-65536));
            }
        } catch { /* log file does not exist yet */ }
        fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${header}\n${stderrText}\n---\n`, 'utf8');
    } catch { /* diagnostic logging must never mask worker error */ }
}

// root, python and environment are deployment inputs, never tool arguments.
function createPythonWorker(options) {
    return createWorker(options, 'main.py');
}

function createBookingFollowupWorker(options) {
    return createWorker({ ...options, timeoutMs: 15000 }, 'booking_followup_worker.py');
}

function createCatalystWakeupWorker(options) {
    return createWorker({ ...options, timeoutMs: 45000 }, 'catalyst_wakeup_worker.py');
}

function createPulseWorker(options) {
    return createWorker({ ...options, timeoutMs: 15000 }, 'pulse_worker.py');
}

function createRoutineWorker(options) {
    return createWorker({ ...options, timeoutMs: 180000 }, 'routine_worker.py');
}

function createWorker({ root, python, environment = {}, timeoutMs = DEFAULT_TIMEOUT_MS }, entryName) {
    if (!path.isAbsolute(root) || !path.isAbsolute(python)
        || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1
        || timeoutMs > DEFAULT_TIMEOUT_MS) {
        throw new TypeError('Invalid GuanLan Python worker configuration.');
    }
    const entry = path.join(root, entryName);
    const env = { ...environment, PYTHONIOENCODING: 'utf-8' };

    return function runPython(args, { signal } = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
            return Promise.reject(new TypeError('GuanLan arguments must be an object.'));
        }
        if (signal?.aborted) {
            return Promise.reject(new Error('GuanLan Python worker was cancelled before startup.'));
        }
        const input = Object.keys(args).length ? JSON.stringify(args) : '';
        return new Promise((resolve, reject) => {
            const child = spawn(python, ['-B', entry], {
                cwd: root, env, shell: false, windowsHide: true,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            const chunks = [];
            const stderrBuf = createStderrBuffer();
            let bytes = 0;
            let stopped = null;
            let settled = false;

            const stop = reason => {
                if (settled || stopped) return;
                stopped = new Error(reason);
                child.kill();
            };
            const abort = () => stop('GuanLan Python worker was cancelled.');
            const timer = setTimeout(
                () => stop('GuanLan Python worker timed out.'), timeoutMs,
            );
            const finish = (error, result) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                if (error) reject(error);
                else resolve(result);
            };

            child.once('error', () => {
                finish(stopped || new Error('GuanLan Python worker could not start or stop.'));
            });
            child.stdout.on('data', chunk => {
                if (stopped || settled) return;
                bytes += chunk.length;
                if (bytes > MAX_STDOUT_BYTES) {
                    stop('GuanLan Python worker output exceeded its limit.');
                    return;
                }
                chunks.push(chunk);
            });
            child.stdout.on('error', () => stop('GuanLan Python worker output could not be read.'));
            child.stderr.on('data', chunk => {
                if (!settled) stderrBuf.push(chunk);
            });
            child.stderr.on('error', () => {});
            // A worker can exit before consuming stdin. The final envelope,
            // not an EPIPE alone, determines whether the reply is usable.
            child.stdin.on('error', () => {});
            child.once('close', (code, terminationSignal) => {
                if (stopped || terminationSignal) {
                    const stderrText = stderrBuf.text();
                    if (stderrText) {
                        recordStderrFailure(
                            root, 'python_worker_stderr.log',
                            `${entryName} ${stopped ? stopped.message : `terminated (${terminationSignal})`}`,
                            stderrText,
                        );
                    }
                    finish(stopped || new Error('GuanLan Python worker was terminated.'));
                    return;
                }
                let reply;
                try {
                    reply = JSON.parse(Buffer.concat(chunks).toString('utf8').trim());
                } catch {
                    const stderrText = stderrBuf.text();
                    if (stderrText) {
                        recordStderrFailure(
                            root, 'python_worker_stderr.log',
                            `${entryName} invalid JSON (exit ${code})`,
                            stderrText,
                        );
                    }
                    const excerpt = stderrText
                        ? ` | stderr: ${stderrText.replace(/\s+/g, ' ').slice(-240)}`
                        : '';
                    finish(new Error(`GuanLan Python worker returned invalid JSON (exit ${code}).${excerpt}`));
                    return;
                }
                try {
                    // Like the stdio bridge, interpret a valid envelope even
                    // when its status differs from the process exit code.
                    finish(null, unpackPythonReply(reply));
                } catch (error) {
                    finish(error);
                }
            });
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) abort();
            if (!stopped) child.stdin.end(input, 'utf8');
        });
    };
}

module.exports = { createPythonWorker, createBookingFollowupWorker, createCatalystWakeupWorker, createPulseWorker, createRoutineWorker };