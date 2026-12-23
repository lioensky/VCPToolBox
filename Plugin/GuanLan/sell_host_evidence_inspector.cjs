'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const MAX_INPUT_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const PARSER_BUDGET_MS = 2500;
const ALLOWED_ENV = new Set(['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']);

function createEvidenceInspector({ root, python }) {
    if (!path.isAbsolute(root) || !path.isAbsolute(python)) {
        throw new TypeError('Absolute GuanLan and Python paths required.');
    }
    const entry = path.join(root, 'sell_host_evidence_worker.py');
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => ALLOWED_ENV.has(key.toUpperCase())));

    return async function inspect(provider, reply, { deadline, signal } = {}) {
        const unverified = { status: 'unverified_leads' };
        const timeout = { status: 'timeout' };
        if (provider !== 'YouSearch' && provider !== 'TavilySearch') return unverified;
        if (!Number.isFinite(deadline) || signal?.aborted) return timeout;

        let input;
        try {
            input = JSON.stringify({ provider, reply });
        } catch {
            return unverified;
        }
        if (Buffer.byteLength(input, 'utf8') > MAX_INPUT_BYTES) return unverified;
        const remaining = Math.floor(Math.min(PARSER_BUDGET_MS, deadline - performance.now()));
        if (remaining <= 0) return timeout;

        return new Promise(resolve => {
            let child;
            try {
                child = execFile(python, ['-I', '-B', '-c',
                    'import runpy, sys; from pathlib import Path; '
                    + 'sys.path.insert(0, str(Path(sys.argv[1]).parent)); '
                    + 'runpy.run_path(sys.argv[1], run_name="__main__")', entry], {
                    cwd: root, env, signal, shell: false, windowsHide: true,
                    timeout: remaining, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8',
                }, (error, stdout) => {
                    if (signal?.aborted || performance.now() >= deadline) {
                        resolve(timeout);
                        return;
                    }
                    if (error) {
                        resolve(unverified);
                        return;
                    }
                    try {
                        const result = JSON.parse(stdout);
                        resolve(result && typeof result === 'object' && !Array.isArray(result)
                            && ['leads', 'no_relevant_leads', 'unverified_leads'].includes(result.status)
                            ? result : unverified);
                    } catch {
                        resolve(unverified);
                    }
                });
            } catch {
                resolve(signal?.aborted ? timeout : unverified);
                return;
            }
            child.stdin.on('error', () => {});
            child.stdin.end(input, 'utf8');
        });
    };
}

module.exports = { createEvidenceInspector };