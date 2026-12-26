'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { validClientId } = require('./planLogin');

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PROFILES = 32;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ENVELOPE_MAGIC = Buffer.from('VMP1');

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function check(condition) {
    if (!condition) throw failure('PLAN_STORAGE_INVALID');
}

function validOpaque(value, maximum) {
    return typeof value === 'string' &&
        value.length > 0 && value.length <= maximum &&
        !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

function validate(state) {
    check(state && typeof state === 'object' && !Array.isArray(state));
    check(state.version === 1 &&
        typeof state.hostId === 'string' &&
        state.hostId.startsWith('urn:uuid:') &&
        UUID.test(state.hostId.slice(9)));
    check(Array.isArray(state.profiles) && state.profiles.length <= MAX_PROFILES);

    const ids = new Set();
    const clients = new Set();
    for (const profile of state.profiles) {
        check(profile && typeof profile === 'object' && !Array.isArray(profile));
        check(typeof profile.id === 'string' && UUID.test(profile.id) &&
            !ids.has(profile.id));
        check(validClientId(profile.clientId) && !clients.has(profile.clientId));
        check(validOpaque(profile.subject, 512));
        check(profile.email === null || validOpaque(profile.email, 320));
        check(profile.planWelcomeAcknowledged === undefined ||
            typeof profile.planWelcomeAcknowledged === 'boolean');
        ids.add(profile.id);
        clients.add(profile.clientId);

        const session = profile.session;
        if (session === null) continue;

        check(session && typeof session === 'object' && !Array.isArray(session));
        check(session.clientId === profile.clientId &&
            session.subject === profile.subject &&
            typeof session.activationId === 'string' && UUID.test(session.activationId));
        for (const field of ['accessToken', 'refreshToken', 'idToken']) {
            check(validOpaque(session[field], 65536) && !/\s/u.test(session[field]));
        }
        check(Array.isArray(session.scopes) && session.scopes.length <= 64 &&
            session.scopes.every(scope => validOpaque(scope, 160)));
        check(Number.isSafeInteger(session.savedAt) && session.savedAt >= 0 &&
            Number.isSafeInteger(session.expiresAt) &&
            session.expiresAt > session.savedAt);
    }
    check(state.activeId === null ||
        (ids.has(state.activeId) &&
            state.profiles.some(p => p.id === state.activeId && p.session !== null)));
    return state;
}

function newState() {
    return {
        version: 1,
        hostId: 'urn:uuid:' + crypto.randomUUID(),
        profiles: [],
        activeId: null
    };
}

// Zero-dependency AES-256-GCM local codec backed by a per-user key file in
// the private storage directory. Never depends on native C++ addons.
function createLocalAesCodec(directory) {
    const keyFile = path.join(path.resolve(directory), '.master.key');
    let cachedKey = null;

    function loadOrCreateKey() {
        if (cachedKey) return cachedKey;
        fs.mkdirSync(path.resolve(directory), { recursive: true, mode: 0o700 });
        if (fs.existsSync(keyFile)) {
            const raw = fs.readFileSync(keyFile);
            if (raw.length !== 32) throw failure('PLAN_STORAGE_UNREADABLE');
            cachedKey = raw;
            return cachedKey;
        }
        const key = crypto.randomBytes(32);
        try {
            fs.writeFileSync(keyFile, key, { mode: 0o600, flag: 'wx' });
            cachedKey = key;
            return cachedKey;
        } catch (error) {
            if (error?.code === 'EEXIST') {
                const raw = fs.readFileSync(keyFile);
                if (raw.length !== 32) throw failure('PLAN_STORAGE_UNREADABLE');
                cachedKey = raw;
                return cachedKey;
            }
            throw error;
        }
    }

    return Object.freeze({
        protect(plain) {
            const key = loadOrCreateKey();
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
            const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
            const tag = cipher.getAuthTag();
            return Buffer.concat([ENVELOPE_MAGIC, iv, tag, encrypted]);
        },
        unprotect(payload) {
            const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
            if (buf.length <= ENVELOPE_MAGIC.length + 12 + 16 ||
                !buf.subarray(0, 4).equals(ENVELOPE_MAGIC)) {
                throw failure('PLAN_STORAGE_UNREADABLE');
            }
            const key = loadOrCreateKey();
            const iv = buf.subarray(4, 16);
            const tag = buf.subarray(16, 32);
            const ciphertext = buf.subarray(32);
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
            decipher.setAuthTag(tag);
            return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        }
    });
}

// Atomic encrypted file store using Node built-ins only.
// No experimental node:sqlite or native C++ addons required.
function createPlanStore({ directory, codec } = {}) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
        throw failure('PLAN_STORAGE_CONFIGURATION');
    }
    const root = path.resolve(directory);
    const activeCodec = codec ?? createLocalAesCodec(root);
    if (typeof activeCodec?.protect !== 'function' ||
        typeof activeCodec?.unprotect !== 'function') {
        throw failure('PLAN_STORAGE_CONFIGURATION');
    }

    const filename = path.join(root, 'accounts.vmp.enc');
    const lockFile = path.join(root, 'accounts.vmp.lock');
    let closed = false;
    let queue = Promise.resolve();
    let closePromise = null;
    let dirVerified = false;
    let cachedSnapshot = null;

    function ensureDirectory(force = false) {
        if (!force && dirVerified) return;
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const info = fs.lstatSync(root);
        if (!info.isDirectory() || info.isSymbolicLink()) {
            dirVerified = false;
            throw failure('PLAN_STORAGE_DIRECTORY');
        }
        dirVerified = true;
    }

    function decode(payload) {
        if (!(payload instanceof Uint8Array) ||
            !payload.byteLength || payload.byteLength > MAX_BYTES * 2) {
            throw failure('PLAN_STORAGE_INVALID');
        }
        let plain;
        try {
            plain = activeCodec.unprotect(Buffer.from(payload));
            if (!Buffer.isBuffer(plain) || !plain.length ||
                plain.length > MAX_BYTES) throw failure('PLAN_STORAGE_INVALID');
            const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
            return validate(JSON.parse(text));
        } catch {
            throw failure('PLAN_STORAGE_UNREADABLE');
        } finally {
            if (Buffer.isBuffer(plain)) plain.fill(0);
        }
    }

    function persist(state) {
        let plain;
        let protectedBytes;
        const tmp = filename + '.' + crypto.randomUUID() + '.tmp';
        try {
            ensureDirectory(true);
            validate(state);
            plain = Buffer.from(JSON.stringify(state), 'utf8');
            if (plain.length > MAX_BYTES) throw failure('PLAN_STORAGE_LIMIT');
            protectedBytes = activeCodec.protect(plain);
            if (!Buffer.isBuffer(protectedBytes) || !protectedBytes.length ||
                protectedBytes.length > MAX_BYTES * 2 ||
                protectedBytes.equals(plain)) {
                throw failure('PLAN_STORAGE_PROTECTION_FAILED');
            }
            fs.writeFileSync(tmp, protectedBytes, { mode: 0o600 });
            fs.renameSync(tmp, filename);
            try {
                const info = fs.lstatSync(filename);
                cachedSnapshot = info.isFile() && !info.isSymbolicLink()
                    ? { mtimeMs: info.mtimeMs, size: info.size, stateJson: plain.toString('utf8') }
                    : null;
            } catch {
                cachedSnapshot = null;
            }
        } catch {
            cachedSnapshot = null;
            try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
            throw failure('PLAN_STORAGE_WRITE_FAILED');
        } finally {
            if (Buffer.isBuffer(plain)) plain.fill(0);
            if (Buffer.isBuffer(protectedBytes)) protectedBytes.fill(0);
        }
    }

    function readExisting() {
        ensureDirectory();
        const info = fs.lstatSync(filename, { throwIfNoEntry: false });
        if (!info) {
            cachedSnapshot = null;
            return null;
        }
        if (!info.isFile() || info.isSymbolicLink()) {
            cachedSnapshot = null;
            throw failure('PLAN_STORAGE_FILE');
        }
        if (cachedSnapshot &&
            cachedSnapshot.mtimeMs === info.mtimeMs &&
            cachedSnapshot.size === info.size) {
            return JSON.parse(cachedSnapshot.stateJson);
        }
        try {
            const decoded = decode(fs.readFileSync(filename));
            cachedSnapshot = {
                mtimeMs: info.mtimeMs,
                size: info.size,
                stateJson: JSON.stringify(decoded)
            };
            return decoded;
        } catch (error) {
            cachedSnapshot = null;
            throw error;
        }
    }

    async function acquireFileLock(signal) {
        const started = performance.now();
        let delayMs = 5;
        while (true) {
            signal?.throwIfAborted();
            ensureDirectory();
            try {
                const fd = fs.openSync(lockFile, 'wx', 0o600);
                fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
                fs.closeSync(fd);
                return () => {
                    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
                };
            } catch (error) {
                if (error?.code !== 'EEXIST') throw failure('PLAN_STORAGE_BUSY');
                try {
                    const raw = fs.readFileSync(lockFile, 'utf8');
                    const parsed = JSON.parse(raw);
                    if (Number.isFinite(parsed?.at) && Date.now() - parsed.at > 30000) {
                        fs.unlinkSync(lockFile);
                        continue;
                    }
                } catch {
                    try {
                        const info = fs.lstatSync(lockFile, { throwIfNoEntry: false });
                        if (info && Date.now() - info.mtimeMs > 30000 && Math.abs(Date.now() - info.mtimeMs) < 3600000) {
                            fs.unlinkSync(lockFile);
                            continue;
                        }
                    } catch { /* ignore */ }
                }
                if (performance.now() - started >= 5000) {
                    throw failure('PLAN_STORAGE_BUSY');
                }
                await new Promise(resolve => setTimeout(resolve, delayMs));
                delayMs = Math.min(40, delayMs * 2);
            }
        }
    }

    function transaction(work, signal) {
        if (closed || typeof work !== 'function' ||
            (signal !== undefined && !(signal instanceof AbortSignal))) {
            return Promise.reject(failure('PLAN_STORAGE_UNAVAILABLE'));
        }

        const execution = queue.then(async () => {
            if (closed) throw failure('PLAN_STORAGE_CLOSED');
            signal?.throwIfAborted();

            const releaseLock = await acquireFileLock(signal);
            try {
                if (closed) throw failure('PLAN_STORAGE_CLOSED');
                signal?.throwIfAborted();

                const existing = readExisting();
                const state = existing ?? newState();
                const before = existing ? JSON.stringify(state) : null;
                signal?.throwIfAborted();

                const result = await work(state);
                validate(state);
                if (before === null || JSON.stringify(state) !== before) {
                    persist(state);
                }
                return result;
            } finally {
                releaseLock();
            }
        });
        queue = execution.then(() => undefined, () => undefined);
        return execution;
    }

    function close() {
        if (closePromise) return closePromise;
        closed = true;
        closePromise = queue.then(() => {
            cachedSnapshot = null;
            dirVerified = false;
        });
        return closePromise;
    }

    return Object.freeze({ transaction, close });
}

function resolveDefaultStoreDirectory() {
    if (process.platform === 'win32' && process.env.LOCALAPPDATA &&
        path.isAbsolute(process.env.LOCALAPPDATA)) {
        return path.join(process.env.LOCALAPPDATA, 'VCPToolBox', 'VMPChatGPT');
    }
    return path.join(os.homedir(), '.vcptoolbox', 'vmp-chatgpt');
}

function createDefaultPlanStore({ directory = resolveDefaultStoreDirectory(), codec = null } = {}) {
    return createPlanStore({ directory, codec });
}

module.exports = Object.freeze({
    createPlanStore,
    createDefaultPlanStore,
    createWindowsPlanStore: createDefaultPlanStore,
    createLocalAesCodec
});
