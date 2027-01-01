'use strict';


const path = require('node:path');
const { createHmac, randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { scanDotenv } = require('./dotenvPatch');
const { CORE_FIELDS, readConfig, readLocalTrust, migrateLocalTrust, verifyAdminAsync, containsVaultCredentials, resolveLocalTrustDirectory, readOrCreateTcrAssetKey } = require('./localTrustVault');
const { referencesVaultDirectory } = require('./protectedToolArgs');
const { containsProtectedCredentials } = require('./toolResultPrivacyGuard');

const reserved = new Set(CORE_FIELDS.map(key => key.toLowerCase()));
let vault;
let vaultDirectory;
let tcrAssetKey;

function trustPaths(root) {
    const configPath = path.join(root, 'config.env');
    const selectors = scanDotenv(readConfig(configPath)).entries.filter(({ key }) => key.toUpperCase() === 'VCP_LOCAL_TRUST_DIR');
    if (selectors.length > 1) throw new Error('Duplicate VCP_LOCAL_TRUST_DIR in config.env');
    const vaultDir = selectors.length ? selectors[0].value : process.env.VCP_LOCAL_TRUST_DIR;
    return { vaultDir, configPath };
}

function bootstrapTrust(root) {
    if (vault) throw new Error('Local trust runtime already initialized');
    const paths = trustPaths(root);
    const trusted = migrateLocalTrust(paths);
    loadOrdinaryEnv(paths.configPath);
    vaultDirectory = resolveLocalTrustDirectory(paths);
    vault = trusted;
}

function loadTrustForMaintenance(root) {
    if (vault) return;
    const paths = trustPaths(root);
    const trusted = readLocalTrust(paths);
    loadOrdinaryEnv(paths.configPath);
    vaultDirectory = resolveLocalTrustDirectory(paths);
    vault = trusted;
}

function loadOrdinaryEnv(configPath) {
    // No core values are loaded even during maintenance.
    for (const { key, value } of scanDotenv(readConfig(configPath)).entries) {
        if (reserved.has(key.toLowerCase())) throw new Error('Legacy core setting appeared after migration');
        if (/^(?:HUMAN_TOOL_|VCP_LOCAL_TRUST_)/i.test(key)) continue;
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (!Object.hasOwn(process.env, key)) process.env[key] = value;
    }
}

function upstream() { return Object.freeze({ apiUrl: vault?.API_URL, apiKey: vault?.API_Key }); }
function apiKey() { return vault?.Key; }
function websocketKey() { return vault?.VCP_Key; }
const ADMIN_CHECK_LIMIT = 4;
const ADMIN_CHECK_CACHE_MS = 30_000;
const adminCheckKey = randomBytes(32);
const pendingAdminChecks = new Map();
let lastVerifiedAdmin;
async function checkAdmin(username, password) {
    // null means the verifier is unavailable, not that the credentials failed.
    if (!vault) return null;
    if (username !== vault.AdminUsername || typeof password !== 'string' || Buffer.byteLength(password) > 4096) return false;

    // The vault has one administrator. Keep only a process-keyed fingerprint,
    // never the plaintext credential, and never cache failed verifications.
    const fingerprint = createHmac('sha256', adminCheckKey).update(password, 'utf16le').digest('hex');
    if (lastVerifiedAdmin && performance.now() >= lastVerifiedAdmin.expiresAt) lastVerifiedAdmin = undefined;
    if (lastVerifiedAdmin?.fingerprint === fingerprint) return true;

    const existing = pendingAdminChecks.get(fingerprint);
    if (existing) return existing;
    if (pendingAdminChecks.size >= ADMIN_CHECK_LIMIT) return null;

    const pending = verifyAdminAsync(vault, username, password);
    pendingAdminChecks.set(fingerprint, pending);
    try {
        const verified = await pending;
        if (verified) lastVerifiedAdmin = { fingerprint, expiresAt: performance.now() + ADMIN_CHECK_CACHE_MS };
        return verified;
    } finally {
        pendingAdminChecks.delete(fingerprint);
    }
}

function initTcrAssetKey(root) {
    const dir = vaultDirectory || (root ? resolveLocalTrustDirectory(trustPaths(root)) : null);
    if (!dir) throw new Error('Local trust directory is not initialized for TCR asset key');
    tcrAssetKey = readOrCreateTcrAssetKey(dir);
    return { initialized: true };
}

function getTcrAssetKey() { return tcrAssetKey || null; }

function humanToolConfig() { return vault?.humanTool; }
function containsVaultMarker(value) {
    if (containsVaultCredentials(vault, value)) return true;
    if (tcrAssetKey && containsProtectedCredentials(value, [tcrAssetKey], { includeEncodings: true })) return true;
    return false;
}
function shellInputReferencesVaultDirectory(toolName, input) {
    return referencesVaultDirectory(toolName, input, vaultDirectory);
}

module.exports = { trustPaths, bootstrapTrust, loadTrustForMaintenance, initTcrAssetKey, getTcrAssetKey, upstream, apiKey, websocketKey, checkAdmin, humanToolConfig, containsVaultMarker, shellInputReferencesVaultDirectory };
