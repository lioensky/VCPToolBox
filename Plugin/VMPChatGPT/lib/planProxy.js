'use strict';

const { execFile, execFileSync } = require('node:child_process');

let cachedProxyUrl = null;
let cachedAt = 0;
let cachedAgentUrl = null;
let cachedAgent = null;
let pendingProbe = null;
const PROXY_CACHE_TTL_MS = 60000;

function normalizeProxyUrl(raw) {
    if (typeof raw !== 'string') return null;
    let value = raw.trim();
    if (!value) return null;
    // Windows ProxyServer can be "http=127.0.0.1:7890;https=127.0.0.1:7890"
    if (value.includes('=')) {
        const map = new Map();
        for (const part of value.split(';')) {
            const idx = part.indexOf('=');
            if (idx > 0) {
                map.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim());
            }
        }
        value = map.get('https') || map.get('http') || '';
        if (!value) return null;
    }
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
        value = 'http://' + value;
    }
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed.href;
    } catch {
        return null;
    }
}

function parseWindowsProxyOutput(out) {
    if (typeof out !== 'string' || !out) return null;
    const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
    if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) return null;
    const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
    if (!serverMatch) return null;
    return normalizeProxyUrl(serverMatch[1]);
}

function readWindowsSystemProxy() {
    if (process.platform !== 'win32') return null;
    try {
        const out = execFileSync('reg.exe', [
            'query',
            'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
        ], { encoding: 'utf8', timeout: 2000, windowsHide: true });
        return parseWindowsProxyOutput(out);
    } catch {
        return null;
    }
}

function readWindowsSystemProxyAsync() {
    if (process.platform !== 'win32') return Promise.resolve(null);
    return new Promise(resolve => {
        try {
            execFile('reg.exe', [
                'query',
                'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
            ], { encoding: 'utf8', timeout: 2000, windowsHide: true }, (err, stdout) => {
                if (err) {
                    resolve(null);
                    return;
                }
                resolve(parseWindowsProxyOutput(stdout));
            });
        } catch {
            resolve(null);
        }
    });
}

function envProxyUrl() {
    const raw = process.env.VMP_PROXY_URL ||
        process.env.HTTPS_PROXY || process.env.https_proxy ||
        process.env.HTTP_PROXY || process.env.http_proxy;
    return raw ? normalizeProxyUrl(raw) : undefined;
}

function resolveProxyUrl() {
    const env = envProxyUrl();
    if (env !== undefined) return env;

    const now = Date.now();
    if (cachedAt > 0 && now - cachedAt < PROXY_CACHE_TTL_MS) {
        return cachedProxyUrl;
    }
    cachedProxyUrl = readWindowsSystemProxy();
    cachedAt = now;
    return cachedProxyUrl;
}

async function resolveProxyUrlAsync() {
    const env = envProxyUrl();
    if (env !== undefined) return env;

    const now = Date.now();
    if (cachedAt > 0 && now - cachedAt < PROXY_CACHE_TTL_MS) {
        return cachedProxyUrl;
    }
    if (!pendingProbe) {
        pendingProbe = readWindowsSystemProxyAsync()
            .then(url => {
                cachedProxyUrl = url;
                cachedAt = Date.now();
                return url;
            })
            .finally(() => {
                pendingProbe = null;
            });
    }
    return pendingProbe;
}

function closeCachedAgent() {
    const old = cachedAgent;
    cachedAgent = null;
    cachedAgentUrl = null;
    if (old && typeof old.close === 'function') {
        Promise.resolve(old.close()).catch(() => {});
    }
}

async function resolveProxyDispatcherAsync() {
    const proxyUrl = await resolveProxyUrlAsync();
    if (!proxyUrl) {
        if (cachedAgent) closeCachedAgent();
        return undefined;
    }
    if (cachedAgent && cachedAgentUrl === proxyUrl) {
        return cachedAgent;
    }
    if (cachedAgent) closeCachedAgent();
    try {
        const { ProxyAgent } = require('undici');
        cachedAgent = new ProxyAgent(proxyUrl);
        cachedAgentUrl = proxyUrl;
        return cachedAgent;
    } catch {
        return undefined;
    }
}

// Proxy-aware fetch wrapper: automatically honors env proxy or Windows system
// proxy (e.g. Clash/v2rayN 127.0.0.1:7890) while falling back cleanly to direct.
async function vmpFetch(url, init = {}) {
    const dispatcher = await resolveProxyDispatcherAsync();
    if (dispatcher && !init.dispatcher) {
        return fetch(url, { ...init, dispatcher });
    }
    return fetch(url, init);
}

module.exports = Object.freeze({
    vmpFetch,
    resolveProxyUrl,
    resolveProxyUrlAsync,
    normalizeProxyUrl,
    closeCachedAgent
});
