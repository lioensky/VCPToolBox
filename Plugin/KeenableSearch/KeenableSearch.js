'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_API_BASE_URL = 'https://api.keenable.ai';
const KEYLESS_URL = `${DEFAULT_API_BASE_URL}/v1/search/public`;
const KEYED_URL = `${DEFAULT_API_BASE_URL}/v1/search`;
const TITLE = 'VCPToolBox';
const DEFAULT_DIRECT_TIMEOUT_MS = 25000;
const DEFAULT_PROXY_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 350;
const KEY_ROTATION_STATUSES = new Set([401, 402, 403, 429]);

const KEENABLE_CONFIG_KEYS = [
    'KeenableKey',
    'KeenableMaxResults',
    'KEENABLE_PROXY',
    'KEENABLE_HTTPS_PROXY',
    'KEENABLE_HTTP_PROXY',
    'KEENABLE_USE_SYSTEM_PROXY',
    'KEENABLE_FALLBACK_PUBLIC',
    'KEENABLE_API_BASE_URL',
    'KEENABLE_TIMEOUT_MS',
    'KEENABLE_PROXY_TIMEOUT_MS',
    'KEENABLE_MAX_RETRIES',
];

function logWarn(msg) {
    try {
        process.stderr.write(`[KeenableSearch] ${new Date().toISOString()} ${msg}\n`);
    } catch (_) {
        // 忽略 stderr 写入异常，避免干扰 stdout JSON 协议
    }
}

function clampResults(value, fallback) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(20, Math.max(1, n));
}

function parseBoundedIntEnv(rawValue, fallback, min, max) {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
        return fallback;
    }
    const parsed = Number.parseInt(String(rawValue).trim(), 10);
    if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return fallback;
    if (parsed < min) return min;
    if (parsed > max) return max;
    return parsed;
}

function parseBoolEnv(rawValue, fallback = false) {
    if (typeof rawValue === 'boolean') return rawValue;
    if (rawValue === undefined || rawValue === null) return fallback;
    const normalized = String(rawValue).trim().toLowerCase();
    if (!normalized) return fallback;
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') return false;
    return fallback;
}

function parseApiKeys(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') return [];
    const seen = new Set();
    const keys = [];
    for (const part of rawKey.split(',')) {
        const trimmed = part.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            keys.push(trimmed);
        }
    }
    return keys;
}

function shuffleKeys(keys) {
    const copy = [...keys];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function sanitizeErrorText(text, keys = []) {
    let safe = String(text == null ? '' : text);
    for (const key of keys) {
        if (key && key.length >= 6) {
            safe = safe.split(key).join('[REDACTED]');
        }
    }
    safe = safe.replace(/keen_[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
    safe = safe.replace(/\/\/([^/\s:@]+):([^/\s@]+)@/g, '//[REDACTED]@');
    return safe;
}

function parseEnvFileSafe(filePath) {
    if (!filePath) return {};
    try {
        if (!fs.existsSync(filePath)) return {};
        const dotenv = require('dotenv');
        return dotenv.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
        logWarn(`读取配置文件失败 (${path.basename(filePath)}): ${err.message}`);
        return {};
    }
}

function loadEffectiveEnv(baseEnv = process.env, options = {}) {
    const pluginEnvPath = options.pluginEnvPath ?? path.join(__dirname, 'config.env');
    const rootEnvPath = options.rootEnvPath ?? path.resolve(__dirname, '..', '..', 'config.env');
    const pluginEnv = parseEnvFileSafe(pluginEnvPath);
    const rootEnv = parseEnvFileSafe(rootEnvPath);

    const effective = { ...baseEnv };
    for (const key of KEENABLE_CONFIG_KEYS) {
        const baseVal = baseEnv[key];
        if (baseVal !== undefined && baseVal !== null && String(baseVal).trim() !== '') {
            effective[key] = String(baseVal);
            continue;
        }
        const pluginVal = pluginEnv[key];
        if (pluginVal !== undefined && pluginVal !== null && String(pluginVal).trim() !== '') {
            effective[key] = String(pluginVal);
            continue;
        }
        const rootVal = rootEnv[key];
        if (rootVal !== undefined && rootVal !== null && String(rootVal).trim() !== '') {
            effective[key] = String(rootVal);
        }
    }
    return effective;
}

function resolveBaseUrl(env = {}) {
    const raw = String(env?.KEENABLE_API_BASE_URL || '').trim();
    if (!raw) return DEFAULT_API_BASE_URL;
    let parsed;
    try {
        parsed = new URL(raw);
    } catch (_) {
        throw new Error('KEENABLE_API_BASE_URL 不是有效的 HTTP(S) URL。');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('KEENABLE_API_BASE_URL 仅支持 http:// 或 https:// 协议。');
    }
    return raw.replace(/\/+$/, '');
}

function resolveProxyUrl(env = {}) {
    const explicit = String(
        env?.KEENABLE_PROXY || env?.KEENABLE_HTTPS_PROXY || env?.KEENABLE_HTTP_PROXY || ''
    ).trim();
    if (explicit) return explicit;
    if (parseBoolEnv(env?.KEENABLE_USE_SYSTEM_PROXY, false)) {
        const sys = String(
            env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || ''
        ).trim();
        if (sys) return sys;
    }
    return '';
}

function createProxyDispatcher(proxyUrl) {
    if (!proxyUrl) return null;
    try {
        const parsed = new URL(proxyUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            logWarn(`代理地址协议不受支持 (${parsed.protocol})，已自动降级直连`);
            return null;
        }
        const { ProxyAgent } = require('undici');
        return new ProxyAgent({ uri: proxyUrl, allowH2: false });
    } catch (err) {
        logWarn(`创建 ProxyAgent 失败 (${sanitizeErrorText(err.message)})，已自动降级直连`);
        return null;
    }
}

function buildRequestBody(request, env = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
        throw new Error('输入必须是 JSON 对象。');
    }
    const query = typeof request.query === 'string' ? request.query.trim() : '';
    if (!query) throw new Error('缺少必需参数: query。');

    const defaultMax = clampResults(env?.KeenableMaxResults, 8);
    const body = { query, max_results: clampResults(request.max_results, defaultMax) };

    if (typeof request.site === 'string' && request.site.trim()) {
        body.site = request.site.trim();
    }
    if (request.published_after !== undefined) {
        if (typeof request.published_after !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(request.published_after)) {
            throw new Error('published_after 必须是 YYYY-MM-DD 格式。');
        }
        body.published_after = request.published_after;
    }
    return body;
}

function buildEndpointTarget(apiKey, baseUrl = DEFAULT_API_BASE_URL) {
    const cleanKey = String(apiKey || '').trim();
    const headers = { 'Content-Type': 'application/json' };
    if (cleanKey) {
        headers['X-API-Key'] = cleanKey;
        return { url: `${baseUrl}/v1/search`, headers };
    }
    headers['X-Keenable-Title'] = TITLE;
    return { url: `${baseUrl}/v1/search/public`, headers };
}

function buildRequest(request, env = {}) {
    const body = buildRequestBody(request, env);
    const baseUrl = resolveBaseUrl(env);
    const keys = parseApiKeys(env?.KeenableKey);
    const { url, headers } = buildEndpointTarget(keys[0] || '', baseUrl);
    return { url, body, headers };
}

function formatResults(data, query) {
    const results = Array.isArray(data?.results) ? data.results.filter(r => r && typeof r.url === 'string') : [];
    if (results.length === 0) return `## Keenable 搜索结果\n\n**查询**: ${query}\n\n未找到相关结果。`;
    const lines = results.map((r, i) => {
        const title = String(r.title || r.url).replace(/[\r\n]+/g, ' ');
        const snippet = String(r.snippet || r.description || '').trim();
        return `${i + 1}. **[${title}](${r.url})**${snippet ? `\n   ${snippet.replace(/\r?\n/g, '\n   ')}` : ''}`;
    });
    return `## Keenable 搜索结果\n\n**查询**: ${query}\n\n${lines.join('\n\n')}`;
}

function extractApiErrorDetail(payload, rawText = '') {
    if (payload && typeof payload === 'object') {
        const code = typeof payload.code === 'string' ? payload.code.trim() : '';
        const msg = typeof payload.message === 'string'
            ? payload.message.trim()
            : (typeof payload.error === 'string' ? payload.error.trim() : '');
        if (code && msg && msg !== code) return `[${code}] ${msg}`;
        if (msg) return msg;
        if (code) return `[${code}]`;
    }
    const compact = String(rawText || '').replace(/\s+/g, ' ').trim();
    return compact ? compact.slice(0, 200) : '';
}

function describeStatus(status, detail = '') {
    const cleanDetail = String(detail || '').trim();
    const suffix = cleanDetail ? `：${cleanDetail}` : '';
    if (status === 401 || status === 403) {
        return `Keenable API 认证失败（HTTP ${status}）${suffix}，请检查 KeenableKey。`;
    }
    if (status === 402) {
        return `Keenable API 配额不足或需付费（HTTP ${status}）${suffix}，请检查 KeenableKey 额度。`;
    }
    if (status === 429) {
        return `Keenable API 请求过于频繁（HTTP 429）${suffix}，请稍后重试或配置 KeenableKey。`;
    }
    return `Keenable API 请求失败（HTTP ${status}）${suffix}。`;
}

function createKeenableError(message, meta = {}) {
    const err = new Error(message);
    err.kind = meta.kind || 'unknown';
    err.httpStatus = meta.httpStatus || null;
    err.retryable = Boolean(meta.retryable);
    err.switchKey = Boolean(meta.switchKey);
    err.fallbackDirect = Boolean(meta.fallbackDirect);
    return err;
}

async function readResponsePayload(response) {
    if (typeof response.text === 'function') {
        const rawText = await response.text();
        if (!rawText || !rawText.trim()) {
            return { rawText: '', data: null, parseError: new SyntaxError('Empty response body') };
        }
        try {
            return { rawText, data: JSON.parse(rawText), parseError: null };
        } catch (parseError) {
            return { rawText, data: null, parseError };
        }
    }
    if (typeof response.json === 'function') {
        try {
            const data = await response.json();
            return { rawText: '', data, parseError: null };
        } catch (parseError) {
            return { rawText: '', data: null, parseError };
        }
    }
    return { rawText: '', data: null, parseError: new TypeError('Unsupported fetch response object') };
}

function formatNetworkFailure(error, { viaProxy, timeoutMs, keys }) {
    const isAbort = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    if (isAbort) {
        const sec = Math.max(1, Math.round(timeoutMs / 1000));
        return viaProxy
            ? `代理请求超时（${sec}s）`
            : `Keenable 搜索请求超时（${sec}s）。`;
    }
    const causeCode = error?.cause?.code || error?.code || '';
    const causeMsg = error?.cause?.message || error?.message || String(error);
    const codeTag = causeCode ? ` [${causeCode}]` : '';
    const safeDetail = sanitizeErrorText(causeMsg, keys).replace(/\s+/g, ' ').trim();
    const detailPart = safeDetail && safeDetail !== 'fetch failed' ? `：${safeDetail}` : '';
    if (viaProxy) {
        return `代理连接失败${codeTag}${detailPart}`;
    }
    return `无法连接 Keenable API${codeTag}${detailPart}，请检查网络或配置 KEENABLE_PROXY。`;
}

async function fetchKeenableOnce({ url, headers, body, dispatcher, timeoutMs, fetchImpl, keys }) {
    const viaProxy = Boolean(dispatcher);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const fetchOptions = {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
    };
    if (dispatcher) {
        fetchOptions.dispatcher = dispatcher;
    }

    let response;
    try {
        response = await fetchImpl(url, fetchOptions);
    } catch (error) {
        clearTimeout(timer);
        throw createKeenableError(
            formatNetworkFailure(error, { viaProxy, timeoutMs, keys }),
            {
                kind: (error?.name === 'AbortError' || error?.name === 'TimeoutError') ? 'timeout' : 'network',
                retryable: true,
                fallbackDirect: viaProxy,
            }
        );
    }

    let payloadResult;
    try {
        payloadResult = await readResponsePayload(response);
    } catch (error) {
        clearTimeout(timer);
        throw createKeenableError(
            formatNetworkFailure(error, { viaProxy, timeoutMs, keys }),
            {
                kind: 'stream_aborted',
                httpStatus: response.status,
                retryable: true,
                fallbackDirect: viaProxy,
            }
        );
    } finally {
        clearTimeout(timer);
    }

    if (!response.ok) {
        const rawDetail = extractApiErrorDetail(payloadResult.data, payloadResult.rawText);
        const safeDetail = sanitizeErrorText(rawDetail, keys);
        const retryable = response.status === 429 || response.status >= 500;
        const switchKey = KEY_ROTATION_STATUSES.has(response.status);
        throw createKeenableError(describeStatus(response.status, safeDetail), {
            kind: 'http',
            httpStatus: response.status,
            retryable,
            switchKey,
            fallbackDirect: viaProxy && response.status >= 500,
        });
    }

    if (payloadResult.parseError || !payloadResult.data || typeof payloadResult.data !== 'object') {
        throw createKeenableError(
            `Keenable API 返回了无效或截断的 JSON 响应（HTTP ${response.status}）。`,
            {
                kind: 'truncated_body',
                httpStatus: response.status,
                retryable: true,
                fallbackDirect: viaProxy,
            }
        );
    }

    return payloadResult.data;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function executeSearchWithResilience(body, runtime) {
    const {
        baseUrl,
        keys,
        fallbackPublic,
        dispatcher,
        directTimeoutMs,
        proxyTimeoutMs,
        maxRetries,
        retryBaseDelayMs,
        fetchImpl,
        shouldShuffleKeys,
    } = runtime;

    const orderedKeys = shouldShuffleKeys ? shuffleKeys(keys) : [...keys];
    const targets = orderedKeys.length > 0
        ? [
            ...orderedKeys.map(apiKey => ({ mode: 'keyed', apiKey })),
            ...(fallbackPublic ? [{ mode: 'public', apiKey: '' }] : []),
        ]
        : [{ mode: 'public', apiKey: '' }];

    let targetIndex = 0;
    let useProxy = Boolean(dispatcher);
    let proxyFailureNote = '';
    let primaryKeyFailureNote = '';
    let transientRetriesUsed = 0;
    let lastError = null;

    const hardLoopCap = targets.length * (Math.max(0, maxRetries) + 2) + 4;

    for (let step = 0; step < hardLoopCap; step++) {
        const currentTarget = targets[targetIndex];
        const { url, headers } = buildEndpointTarget(currentTarget.apiKey, baseUrl);
        const activeDispatcher = useProxy ? dispatcher : null;
        const timeoutMs = useProxy ? proxyTimeoutMs : directTimeoutMs;

        try {
            return await fetchKeenableOnce({
                url,
                headers,
                body,
                dispatcher: activeDispatcher,
                timeoutMs,
                fetchImpl,
                keys: orderedKeys,
            });
        } catch (err) {
            lastError = err;

            if (useProxy && err.fallbackDirect) {
                proxyFailureNote = sanitizeErrorText(err.message, orderedKeys);
                logWarn(`${proxyFailureNote}，自动回退直连重试...`);
                useProxy = false;
                continue;
            }

            if (err.switchKey && targetIndex + 1 < targets.length) {
                const nextTarget = targets[targetIndex + 1];
                if (currentTarget.mode === 'keyed' && nextTarget.mode === 'public') {
                    primaryKeyFailureNote = sanitizeErrorText(err.message, orderedKeys);
                    logWarn(`所有 KeenableKey 不可用 (${primaryKeyFailureNote})，自动降级至免 Key 公共接口保底...`);
                } else {
                    logWarn(`当前 KeenableKey 返回 HTTP ${err.httpStatus}，轮换备用 Key (${targetIndex + 2}/${orderedKeys.length})...`);
                }
                targetIndex += 1;
                transientRetriesUsed = 0;
                if (retryBaseDelayMs > 0) {
                    await sleep(Math.min(retryBaseDelayMs, 250));
                }
                continue;
            }

            if (transientRetriesUsed < maxRetries && err.retryable) {
                const jitter = retryBaseDelayMs > 0 ? Math.floor(Math.random() * Math.min(120, retryBaseDelayMs)) : 0;
                const backoff = retryBaseDelayMs > 0 ? retryBaseDelayMs * Math.pow(2, transientRetriesUsed) + jitter : 0;
                transientRetriesUsed += 1;
                logWarn(`第 ${transientRetriesUsed} 次瞬时故障重试 (${sanitizeErrorText(err.message, orderedKeys)})...`);
                if (backoff > 0) await sleep(backoff);
                continue;
            }

            break;
        }
    }

    let finalMessage = sanitizeErrorText(lastError?.message || 'KeenableSearch 执行失败。', orderedKeys);
    if (primaryKeyFailureNote && finalMessage !== primaryKeyFailureNote) {
        finalMessage = `${primaryKeyFailureNote}（回退免 Key 公共接口亦失败：${finalMessage}）`;
    }
    if (proxyFailureNote && !finalMessage.includes(proxyFailureNote)) {
        finalMessage = `${proxyFailureNote}；回退直连仍失败：${finalMessage}`;
    }
    throw createKeenableError(finalMessage, {
        kind: lastError?.kind,
        httpStatus: lastError?.httpStatus,
    });
}

async function main(request, options = {}) {
    const {
        env = process.env,
        fetchImpl = globalThis.fetch,
        dispatcher: injectedDispatcher,
        createDispatcher = createProxyDispatcher,
        retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
        shuffle = true,
    } = options;

    const keys = parseApiKeys(env?.KeenableKey);
    let createdDispatcher = null;

    try {
        const body = buildRequestBody(request, env);
        const baseUrl = resolveBaseUrl(env);
        const proxyUrl = resolveProxyUrl(env);

        if (injectedDispatcher === undefined && proxyUrl) {
            createdDispatcher = createDispatcher(proxyUrl);
        }
        const dispatcher = injectedDispatcher !== undefined ? injectedDispatcher : createdDispatcher;

        const directTimeoutMs = parseBoundedIntEnv(
            env?.KEENABLE_TIMEOUT_MS,
            DEFAULT_DIRECT_TIMEOUT_MS,
            1000,
            55000
        );
        const proxyTimeoutMs = parseBoundedIntEnv(
            env?.KEENABLE_PROXY_TIMEOUT_MS,
            DEFAULT_PROXY_TIMEOUT_MS,
            1000,
            45000
        );
        const maxRetries = parseBoundedIntEnv(
            env?.KEENABLE_MAX_RETRIES,
            DEFAULT_MAX_RETRIES,
            0,
            5
        );
        const fallbackPublic = parseBoolEnv(env?.KEENABLE_FALLBACK_PUBLIC, false);

        const data = await executeSearchWithResilience(body, {
            baseUrl,
            keys,
            fallbackPublic,
            dispatcher,
            directTimeoutMs,
            proxyTimeoutMs,
            maxRetries,
            retryBaseDelayMs,
            fetchImpl,
            shouldShuffleKeys: Boolean(shuffle),
        });

        return {
            status: 'success',
            result: { content: [{ type: 'text', text: formatResults(data, body.query) }] },
        };
    } catch (error) {
        const safeMsg = sanitizeErrorText(error?.message || 'KeenableSearch 执行失败。', keys);
        return { status: 'error', error: safeMsg };
    } finally {
        if (createdDispatcher && typeof createdDispatcher.close === 'function') {
            await createdDispatcher.close().catch(() => {});
        }
    }
}

if (require.main === module) {
    const effectiveEnv = loadEffectiveEnv(process.env);
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', async () => {
        let parsedInput;
        try {
            parsedInput = JSON.parse(input);
        } catch (_) {
            process.stdout.write(`${JSON.stringify({
                status: 'error',
                error: '无法解析来自主服务的输入参数，请提供有效 JSON。',
            })}\n`);
            return;
        }
        const result = await main(parsedInput, { env: effectiveEnv });
        process.stdout.write(`${JSON.stringify(result)}\n`);
    });
}

module.exports = {
    main,
    buildRequest,
    formatResults,
    KEYLESS_URL,
    KEYED_URL,
    DEFAULT_API_BASE_URL,
    DEFAULT_DIRECT_TIMEOUT_MS,
    DEFAULT_PROXY_TIMEOUT_MS,
    DEFAULT_MAX_RETRIES,
    KEENABLE_CONFIG_KEYS,
    parseApiKeys,
    sanitizeErrorText,
    loadEffectiveEnv,
    resolveBaseUrl,
    resolveProxyUrl,
    createProxyDispatcher,
    describeStatus,
};
