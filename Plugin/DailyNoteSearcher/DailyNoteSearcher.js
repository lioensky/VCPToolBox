const crypto = require('crypto');
const fs = require('fs').promises;
const fsSync = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

let serviceProcess = null;
let serviceReadyPromise = null;
let serviceShutdownPromise = null;
let serviceGeneration = 0;
let cachedEnvFileMtimeMs = -1;
let cachedEnvFileConfig = {};
let initialPluginConfig = {};

let serviceConfig = {
    host: '127.0.0.1',
    port: 38765,
    timeout: 60000,
    shutdownTimeout: 5000,
    executablePath: null,
    debug: false
};

const BUSINESS_ENV_KEYS = [
    'DAILY_NOTE_ROOT',
    'IGNORED_FOLDERS',
    'ALLOWED_EXTENSIONS',
    'MAX_RESULTS',
    'RETURN_MODE',
    'RETURN_FORMAT',
    'WINDOW_CHARS',
    'CONTEXT_CHARS',
    'DEFAULT_FOLDERS',
    'TARGET_FOLDERS',
    'MAX_TOKENS'
];

function parseDotEnvContent(rawText) {
    const result = {};
    if (typeof rawText !== 'string') return result;
    for (const rawLine of rawText.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIndex = line.indexOf('=');
        if (eqIndex <= 0) continue;
        const key = line.slice(0, eqIndex).trim();
        let val = line.slice(eqIndex + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        result[key] = val;
    }
    return result;
}

function getEffectiveBusinessConfig() {
    const envFilePath = path.join(__dirname, 'config.env');
    try {
        const stat = fsSync.statSync(envFilePath);
        if (stat.mtimeMs !== cachedEnvFileMtimeMs) {
            const content = fsSync.readFileSync(envFilePath, 'utf8');
            cachedEnvFileConfig = parseDotEnvContent(content);
            cachedEnvFileMtimeMs = stat.mtimeMs;
        }
    } catch (_) {
        cachedEnvFileConfig = {};
        cachedEnvFileMtimeMs = -1;
    }

    const effective = {};
    for (const key of BUSINESS_ENV_KEYS) {
        if (cachedEnvFileConfig[key] !== undefined) {
            effective[key] = String(cachedEnvFileConfig[key]);
        } else if (initialPluginConfig[key] !== undefined) {
            effective[key] = String(initialPluginConfig[key]);
        } else if (process.env[key] !== undefined) {
            effective[key] = String(process.env[key]);
        }
    }
    return effective;
}

const ENV_BIN_KEY = 'DAILY_NOTE_SEARCHER_BIN';

function getPlatformTarget() {
    const targets = {
        'win32:x64': { triples: ['x86_64-pc-windows-msvc'], extension: '.exe' },
        'win32:arm64': { triples: ['aarch64-pc-windows-msvc'], extension: '.exe' },
        'linux:x64': { triples: ['x86_64-unknown-linux-gnu', 'x86_64-unknown-linux-musl'], extension: '' },
        'linux:arm64': { triples: ['aarch64-unknown-linux-gnu', 'aarch64-unknown-linux-musl'], extension: '' },
        'darwin:x64': { triples: ['x86_64-apple-darwin'], extension: '' },
        'darwin:arm64': { triples: ['aarch64-apple-darwin'], extension: '' }
    };
    return targets[`${process.platform}:${process.arch}`] || null;
}

function getExecutableCandidates() {
    const target = getPlatformTarget();
    if (!target) return [];

    const pluginDir = __dirname;
    const binaryName = `DailyNoteSearcher${target.extension}`;
    return [
        ...target.triples.map(triple => path.join(pluginDir, `DailyNoteSearcher-${triple}${target.extension}`)),
        path.join(pluginDir, binaryName),
        ...target.triples.map(triple => path.join(pluginDir, 'src', 'target', triple, 'release', binaryName)),
        path.join(pluginDir, 'src', 'target', 'release', binaryName),
        ...target.triples.map(triple => path.join(pluginDir, 'src', 'target', triple, 'debug', binaryName)),
        path.join(pluginDir, 'src', 'target', 'debug', binaryName)
    ];
}

async function findExecutable() {
    const envPath = String(process.env[ENV_BIN_KEY] || '').trim();
    const accessMode = process.platform === 'win32' ? fsSync.constants.F_OK : fsSync.constants.X_OK;
    if (envPath) {
        try {
            await fs.access(envPath, accessMode);
            return envPath;
        } catch (_) {
            throw new Error(
                `${ENV_BIN_KEY} is set to "${envPath}", but the file was not found or is not executable.`
            );
        }
    }

    const target = getPlatformTarget();
    if (!target) {
        throw new Error(`DailyNoteSearcher does not support platform ${process.platform}/${process.arch}`);
    }

    const candidates = getExecutableCandidates();
    for (const candidate of candidates) {
        try {
            await fs.access(candidate, accessMode);
            return candidate;
        } catch (_) {
            // Try the next platform-compatible artifact.
        }
    }
    throw new Error(
        `DailyNoteSearcher executable for ${process.platform}/${process.arch} (${target.triples.join(' / ')}) was not found or is not executable. ` +
        `Run "npm run build:daily-note-searcher" locally or provide one of: ${candidates.join(', ')}`
    );
}

async function postJson(payload, timeoutMs = serviceConfig.timeout, requestPath = '/search') {
    const body = JSON.stringify(payload || {});
    const requestOptions = {
        hostname: serviceConfig.host,
        port: serviceConfig.port,
        path: requestPath,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
        }
    };

    const isTransientError = (err) => {
        if (!err) return false;
        const msg = String(err.message || err.code || '');
        return msg.includes('ECONNRESET') ||
            msg.includes('socket hang up') ||
            msg.includes('10035') ||
            msg.includes('ECONNREFUSED') ||
            msg.includes('EPIPE');
    };

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await new Promise((resolve, reject) => {
                const req = http.request(requestOptions, (res) => {
                    let data = '';
                    res.setEncoding('utf8');
                    res.on('data', chunk => {
                        data += chunk;
                        if (data.length > 128 * 1024 * 1024) {
                            req.destroy(new Error('DailyNoteSearcher HTTP response exceeded 128MB'));
                        }
                    });
                    res.on('end', () => {
                        try {
                            const parsed = JSON.parse(data || '{}');
                            resolve(parsed);
                        } catch (error) {
                            reject(new Error(`DailyNoteSearcher returned invalid JSON: ${error.message}; body=${data.slice(0, 300)}`));
                        }
                    });
                });

                req.on('timeout', () => {
                    req.destroy(new Error(`DailyNoteSearcher HTTP request timed out after ${timeoutMs}ms`));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
        } catch (error) {
            if (attempt < maxAttempts && isTransientError(error)) {
                await delay(attempt * 60);
                continue;
            }
            throw error;
        }
    }
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForProcessExit(child, timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve(true);
    }

    return new Promise(resolve => {
        let settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.removeListener('exit', onExit);
            resolve(value);
        };
        const onExit = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        child.once('exit', onExit);
    });
}

function forceKillProcess(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
        });
        killer.on('error', error => {
            console.warn(`[DailyNoteSearcher Service] taskkill failed: ${error.message}`);
            try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
        });
        return;
    }

    try {
        child.kill('SIGKILL');
    } catch (_) {
        // The process exited between the state check and kill.
    }
}

async function waitForServiceReady(child, instanceId, deadlineMs = 8000) {
    const startedAt = Date.now();
    let lastError = null;

    while (Date.now() - startedAt < deadlineMs) {
        if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`DailyNoteSearcher process ${child.pid} exited before becoming ready`);
        }

        try {
            const result = await postJson({}, 1000, '/health');
            if (
                result?.status === 'success' &&
                result.instance_id === instanceId &&
                Number(result.pid) === child.pid
            ) {
                return;
            }
            if (result?.status === 'success') {
                lastError = new Error(
                    `port ${serviceConfig.port} belongs to another DailyNoteSearcher instance ` +
                    `(pid=${result.pid || 'unknown'}, instance=${result.instance_id || 'unknown'})`
                );
            }
        } catch (error) {
            lastError = error;
        }
        await delay(150);
    }

    throw new Error(`DailyNoteSearcher HTTP service did not become ready: ${lastError?.message || 'timeout'}`);
}

async function ensureServiceStarted() {
    if (serviceShutdownPromise) {
        await serviceShutdownPromise;
    }
    if (serviceProcess && serviceProcess.exitCode === null && serviceProcess.signalCode === null) {
        if (serviceReadyPromise) await serviceReadyPromise;
        return;
    }
    if (serviceReadyPromise) return serviceReadyPromise;

    const generation = ++serviceGeneration;
    serviceReadyPromise = (async () => {
        serviceConfig.executablePath = serviceConfig.executablePath || await findExecutable();
        const instanceId = crypto.randomBytes(16).toString('hex');
        const shutdownToken = crypto.randomBytes(32).toString('hex');
        const env = {
            ...process.env,
            DAILY_NOTE_SEARCHER_HOST: serviceConfig.host,
            DAILY_NOTE_SEARCHER_PORT: String(serviceConfig.port),
            DAILY_NOTE_SEARCHER_INSTANCE_ID: instanceId,
            DAILY_NOTE_SEARCHER_SHUTDOWN_TOKEN: shutdownToken
        };

        const child = spawn(serviceConfig.executablePath, ['--serve'], {
            cwd: path.resolve(__dirname, '..', '..'),
            env,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        child.__dailyNoteSearcherInstanceId = instanceId;
        child.__dailyNoteSearcherShutdownToken = shutdownToken;
        serviceProcess = child;

        child.stdout.on('data', chunk => {
            if (serviceConfig.debug) {
                console.log(`[DailyNoteSearcher Service stdout] ${chunk.toString('utf8').trim()}`);
            }
        });
        child.stderr.on('data', chunk => {
            const text = chunk.toString('utf8').trim();
            if (text) console.log(`[DailyNoteSearcher Service] ${text}`);
        });
        child.on('exit', (code, signal) => {
            const expected = generation !== serviceGeneration || serviceShutdownPromise !== null;
            const log = expected ? console.log : console.warn;
            log(`[DailyNoteSearcher Service] exited with code=${code}, signal=${signal}, pid=${child.pid}`);
            if (serviceProcess === child) serviceProcess = null;
        });
        child.on('error', error => {
            console.error('[DailyNoteSearcher Service] failed to start:', error.message);
            if (serviceProcess === child) serviceProcess = null;
        });

        try {
            await waitForServiceReady(child, instanceId);
        } catch (error) {
            forceKillProcess(child);
            await waitForProcessExit(child, 2000);
            if (serviceProcess === child) serviceProcess = null;
            throw error;
        }
    })();

    try {
        await serviceReadyPromise;
    } finally {
        if (generation === serviceGeneration) serviceReadyPromise = null;
    }
}

async function initialize(config = {}) {
    initialPluginConfig = { ...(config || {}) };
    serviceConfig.host = String(config.DAILY_NOTE_SEARCHER_HOST || process.env.DAILY_NOTE_SEARCHER_HOST || '127.0.0.1');
    serviceConfig.port = parseInt(config.DAILY_NOTE_SEARCHER_PORT || process.env.DAILY_NOTE_SEARCHER_PORT || '38765', 10) || 38765;
    serviceConfig.timeout = parseInt(config.DAILY_NOTE_SEARCHER_TIMEOUT || process.env.DAILY_NOTE_SEARCHER_TIMEOUT || '60000', 10) || 60000;
    serviceConfig.shutdownTimeout = parseInt(
        config.DAILY_NOTE_SEARCHER_SHUTDOWN_TIMEOUT ||
        process.env.DAILY_NOTE_SEARCHER_SHUTDOWN_TIMEOUT ||
        '5000',
        10
    ) || 5000;
    serviceConfig.debug = String(config.DebugMode || process.env.DebugMode || 'false').toLowerCase() === 'true';

    await ensureServiceStarted();
    console.log(`[DailyNoteSearcher Service] Initialized on http://${serviceConfig.host}:${serviceConfig.port}`);
}

function isWildcardAllFolder(value) {
    if (typeof value !== 'string') return false;
    const norm = value.trim().replace(/^\[|\]$/g, '').trim().toLowerCase();
    return norm === '*' || norm === 'all' || norm === '全部';
}

function isWindowModeName(modeStr) {
    if (typeof modeStr !== 'string') return false;
    const m = modeStr.trim().toLowerCase();
    return m === 'window' || m === 'snippet' || m === 'chars' || m === 'context' || m === 'context_chars';
}

function buildRequestPayloadWithEnvDefaults(args = {}) {
    const envCfg = getEffectiveBusinessConfig();
    const payload = { ...(args || {}) };
    const isBm25 = String(payload.mode || '').trim().toLowerCase() === 'bm25';

    payload.caller = 'ai_tool';
    payload.include_notes = false;

    if (payload.root_path === undefined && envCfg.DAILY_NOTE_ROOT) {
        payload.root_path = envCfg.DAILY_NOTE_ROOT;
    }
    if (payload.ignored_folders === undefined) {
        payload.ignored_folders = envCfg.IGNORED_FOLDERS !== undefined
            ? envCfg.IGNORED_FOLDERS
            : 'VectorStore,DebugLog,已整理';
    }
    if (payload.allowed_extensions === undefined && envCfg.ALLOWED_EXTENSIONS) {
        payload.allowed_extensions = envCfg.ALLOWED_EXTENSIONS;
    }

    if (typeof payload.folder === 'string' && payload.folder.trim() === '') {
        delete payload.folder;
    }
    if (isWildcardAllFolder(payload.folder)) {
        payload.folder = '*';
        delete payload.default_folders;
    } else if (payload.folder === undefined && payload.folders === undefined) {
        const envFolders = envCfg.DEFAULT_FOLDERS ?? envCfg.TARGET_FOLDERS;
        if (envFolders !== undefined && String(envFolders).trim() !== '' && !isWildcardAllFolder(String(envFolders))) {
            payload.default_folders = String(envFolders).trim();
        }
    }

    if (payload.max_tokens === undefined && payload.token_budget === undefined && envCfg.MAX_TOKENS !== undefined && envCfg.MAX_TOKENS !== '') {
        payload.max_tokens = envCfg.MAX_TOKENS;
    }

    if (!isBm25) {
        if (payload.max_results === undefined && payload.limit === undefined && envCfg.MAX_RESULTS !== undefined && envCfg.MAX_RESULTS !== '') {
            payload.max_results = envCfg.MAX_RESULTS;
        }
        if (payload.return_mode === undefined && payload.return_format === undefined) {
            const envMode = envCfg.RETURN_MODE || envCfg.RETURN_FORMAT;
            if (envMode && String(envMode).trim() !== '') {
                payload.return_mode = String(envMode).trim();
            }
        }
        const effectiveMode = payload.return_mode ?? payload.return_format;
        if (payload.window_chars === undefined && payload.context_chars === undefined && isWindowModeName(effectiveMode)) {
            const envWin = envCfg.WINDOW_CHARS || envCfg.CONTEXT_CHARS;
            if (envWin !== undefined && envWin !== '') payload.window_chars = envWin;
        }
        if (payload.folder_stats === undefined) {
            const hasFolderScope = Boolean(
                (typeof payload.folder === 'string' && payload.folder.trim() !== '' && payload.folder.trim() !== '*') ||
                (Array.isArray(payload.folders) && payload.folders.length > 0) ||
                (typeof payload.default_folders === 'string' && payload.default_folders.trim() !== '')
            );
            payload.folder_stats = hasFolderScope;
        }
    }

    return payload;
}

async function processToolCall(args) {
    await ensureServiceStarted();
    const payload = buildRequestPayloadWithEnvDefaults(args);
    const response = await postJson(payload);
    if (response && response.status === 'success' && response.result && typeof response.result === 'object') {
        delete response.result.notes;
    }
    return response;
}

async function shutdown() {
    if (serviceShutdownPromise) return serviceShutdownPromise;

    const child = serviceProcess;
    ++serviceGeneration;
    serviceReadyPromise = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        if (serviceProcess === child) serviceProcess = null;
        return;
    }

    serviceShutdownPromise = (async () => {
        try {
            try {
                const response = await postJson({
                    token: child.__dailyNoteSearcherShutdownToken,
                    instance_id: child.__dailyNoteSearcherInstanceId
                }, Math.min(serviceConfig.shutdownTimeout, 2000), '/shutdown');
                if (response?.status !== 'success') {
                    throw new Error(response?.error || 'shutdown endpoint rejected the request');
                }
            } catch (error) {
                console.warn(`[DailyNoteSearcher Service] Graceful shutdown request failed: ${error.message}`);
                try { child.kill('SIGTERM'); } catch (_) { /* already gone */ }
            }

            if (!await waitForProcessExit(child, serviceConfig.shutdownTimeout)) {
                console.warn(`[DailyNoteSearcher Service] PID ${child.pid} did not exit gracefully; forcing process-tree termination.`);
                forceKillProcess(child);
                await waitForProcessExit(child, 2000);
            }
        } finally {
            try { child.stdin?.destroy(); } catch (_) { /* already closed */ }
            if (serviceProcess === child) serviceProcess = null;
            console.log(`[DailyNoteSearcher Service] Shutdown complete for pid=${child.pid}.`);
        }
    })();

    try {
        await serviceShutdownPromise;
    } finally {
        serviceShutdownPromise = null;
    }
}

function getServiceEndpoint() {
    return `http://${serviceConfig.host}:${serviceConfig.port}/search`;
}

module.exports = {
    initialize,
    processToolCall,
    shutdown,
    getServiceEndpoint,
    ensureServiceStarted,
    postJson,
    buildRequestPayloadWithEnvDefaults,
    parseDotEnvContent,
    getExecutableCandidates,
    findExecutable
};