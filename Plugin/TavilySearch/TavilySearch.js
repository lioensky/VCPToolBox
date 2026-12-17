#!/usr/bin/env node
'use strict';

/**
 * TavilySearch - VCP 同步网络搜索插件（加固版）
 *
 * 设计要点：
 * 1. 使用 Node.js 原生 fetch 直调 Tavily REST API (/search)，避免 @tavily/core + axios 在
 *    流中断时将半成品 response ({ status: 200, data: undefined }) 误格式化为 "200 Error: undefined"。
 * 2. 代理策略与 DeepWikiVCP 对齐：默认直连，不隐式继承系统 HTTP_PROXY/HTTPS_PROXY；
 *    仅当显式配置 TAVILY_PROXY / TAVILY_HTTPS_PROXY / TAVILY_HTTP_PROXY（或 TAVILY_USE_SYSTEM_PROXY=true）
 *    时才启用代理，且代理遭遇网络/超时/断流故障时自动平稳回退直连。
 * 3. 瞬时网络异常、HTTP 429/5xx、2xx 响应体截断/非 JSON 自动指数退避重试；
 *    多 Key 场景下随机负载均衡，并在单 Key 鉴权/限流失败时自动轮换下一把 Key。
 * 4. 所有错误文案严格脱敏，确保 TavilyKey 不会泄漏到日志或模型上下文中。
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const stdin = process.stdin;

const DEFAULT_API_BASE_URL = 'https://api.tavily.com';
const DEFAULT_DIRECT_TIMEOUT_MS = 45000;
const DEFAULT_PROXY_TIMEOUT_MS = 20000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 400;

const TAVILY_CONFIG_KEYS = [
    'TavilyKey',
    'TAVILY_PROXY',
    'TAVILY_HTTPS_PROXY',
    'TAVILY_HTTP_PROXY',
    'TAVILY_USE_SYSTEM_PROXY',
    'TAVILY_API_BASE_URL',
    'TAVILY_TIMEOUT_MS',
    'TAVILY_PROXY_TIMEOUT_MS',
    'TAVILY_MAX_RETRIES',
];

const VALID_COUNTRIES = new Set([
    'afghanistan', 'albania', 'algeria', 'andorra', 'angola', 'argentina', 'armenia', 'australia', 'austria',
    'azerbaijan', 'bahamas', 'bahrain', 'bangladesh', 'barbados', 'belarus', 'belgium', 'belize', 'benin',
    'bhutan', 'bolivia', 'bosnia and herzegovina', 'botswana', 'brazil', 'brunei', 'bulgaria', 'burkina faso',
    'burundi', 'cambodia', 'cameroon', 'canada', 'cape verde', 'central african republic', 'chad', 'chile',
    'china', 'colombia', 'comoros', 'congo', 'costa rica', 'croatia', 'cuba', 'cyprus', 'czech republic',
    'denmark', 'djibouti', 'dominican republic', 'ecuador', 'egypt', 'el salvador', 'equatorial guinea', 'eritrea',
    'estonia', 'ethiopia', 'fiji', 'finland', 'france', 'gabon', 'gambia', 'georgia', 'germany', 'ghana', 'greece',
    'guatemala', 'guinea', 'haiti', 'honduras', 'hungary', 'iceland', 'india', 'indonesia', 'iran', 'iraq',
    'ireland', 'israel', 'italy', 'jamaica', 'japan', 'jordan', 'kazakhstan', 'kenya', 'kuwait', 'kyrgyzstan',
    'latvia', 'lebanon', 'lesotho', 'liberia', 'libya', 'liechtenstein', 'lithuania', 'luxembourg', 'madagascar',
    'malawi', 'malaysia', 'maldives', 'mali', 'malta', 'mauritania', 'mauritius', 'mexico', 'moldova', 'monaco',
    'mongolia', 'montenegro', 'morocco', 'mozambique', 'myanmar', 'namibia', 'nepal', 'netherlands', 'new zealand',
    'nicaragua', 'niger', 'nigeria', 'north korea', 'north macedonia', 'norway', 'oman', 'pakistan', 'panama',
    'papua new guinea', 'paraguay', 'peru', 'philippines', 'poland', 'portugal', 'qatar', 'romania', 'russia',
    'rwanda', 'saudi arabia', 'senegal', 'serbia', 'singapore', 'slovakia', 'slovenia', 'somalia', 'south africa',
    'south korea', 'south sudan', 'spain', 'sri lanka', 'sudan', 'sweden', 'switzerland', 'syria', 'taiwan',
    'tajikistan', 'tanzania', 'thailand', 'togo', 'trinidad and tobago', 'tunisia', 'turkey', 'turkmenistan',
    'uganda', 'ukraine', 'united arab emirates', 'united kingdom', 'united states', 'uruguay', 'uzbekistan',
    'venezuela', 'vietnam', 'yemen', 'zambia', 'zimbabwe',
]);

const VALID_TIME_RANGES = new Set(['day', 'week', 'month', 'year', 'd', 'w', 'm', 'y']);
const KEY_ROTATION_STATUSES = new Set([401, 403, 429, 432, 433]);

const logWarn = (msg) => {
    try {
        process.stderr.write(`[TavilySearch] ${new Date().toISOString()} ${msg}\n`);
    } catch {
        // 忽略 stderr 写入失败，避免中断主流程
    }
};

/**
 * 将 Tavily 搜索结果格式化为 Markdown
 */
function formatTavilyResults(response) {
    let md = '';
    if (response && response.answer) {
        md += `### 直接回答\n${response.answer}\n\n`;
    }
    if (response && Array.isArray(response.results) && response.results.length > 0) {
        md += `### 搜索结果\n`;
        response.results.forEach((item, index) => {
            md += `${index + 1}. **[${item.title}](${item.url})**\n`;
            const body = item.content || item.raw_content;
            if (body) {
                md += `   ${body}\n\n`;
            }
        });
    } else {
        md += `未找到相关搜索结果。\n`;
    }
    return md;
}

/**
 * 解析逗号分隔的 TavilyKey，去重并保留有效值
 */
function parseApiKeys(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') {
        return [];
    }
    const seen = new Set();
    const result = [];
    for (const part of rawKey.split(',')) {
        const trimmed = part.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            result.push(trimmed);
        }
    }
    return result;
}

/**
 * Fisher-Yates 洗牌，用于多 Key 均匀分摊请求
 */
function shuffleKeys(keys) {
    const copy = [...keys];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

/**
 * 脱敏错误消息，避免任何 TavilyKey 泄漏
 */
function sanitizeErrorText(text, keys = []) {
    let safe = String(text == null ? '' : text);
    for (const key of keys) {
        if (key && key.length >= 6) {
            safe = safe.split(key).join('[REDACTED]');
        }
    }
    return safe.replace(/tvly-[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
}

/**
 * 安全读取单个 .env 文件，缺失时返回空对象，解析失败仅写 stderr 告警
 */
function parseEnvFileSafe(filePath) {
    if (!filePath) return {};
    try {
        if (!fs.existsSync(filePath)) return {};
        const raw = fs.readFileSync(filePath, 'utf8');
        return dotenv.parse(raw);
    } catch (e) {
        logWarn(`读取配置文件失败 (${path.basename(filePath)}): ${e.message}`);
        return {};
    }
}

/**
 * 合并 Tavily 插件生效环境变量：
 * 优先级（仅对非空值生效）：
 *   1. 调用方 / PluginManager 显式注入的 baseEnv（如 process.env）
 *   2. 插件目录 Plugin/TavilySearch/config.env（插件级专属覆盖）
 *   3. 后端根目录 VCPToolBox/config.env（全局兼容回退，如根目录 TavilyKey）
 */
function loadEffectiveEnv(baseEnv = process.env, options = {}) {
    const pluginEnvPath = options.pluginEnvPath ?? path.join(__dirname, 'config.env');
    const rootEnvPath = options.rootEnvPath ?? path.resolve(__dirname, '..', '..', 'config.env');
    const pluginEnv = parseEnvFileSafe(pluginEnvPath);
    const rootEnv = parseEnvFileSafe(rootEnvPath);

    const effective = { ...baseEnv };
    for (const key of TAVILY_CONFIG_KEYS) {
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

/**
 * 解析带上下界保护的整数环境变量（支持 0 作为合法下界）
 */
function parseBoundedIntEnv(rawValue, fallback, min, max) {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
        return fallback;
    }
    const parsed = Number.parseInt(String(rawValue).trim(), 10);
    if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
        return fallback;
    }
    if (parsed < min) return min;
    if (parsed > max) return max;
    return parsed;
}

/**
 * 解析显式代理配置：默认不继承系统 HTTP_PROXY/HTTPS_PROXY，防止代理节点抖动导致断流
 */
function resolveProxyUrl(env = process.env) {
    const explicit = (env.TAVILY_PROXY || env.TAVILY_HTTPS_PROXY || env.TAVILY_HTTP_PROXY || '').trim();
    if (explicit) {
        return explicit;
    }
    if (String(env.TAVILY_USE_SYSTEM_PROXY || '').trim().toLowerCase() === 'true') {
        const sys = (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '').trim();
        if (sys) {
            return sys;
        }
    }
    return '';
}

/**
 * 创建 undici ProxyAgent（禁用 H2 提高对代理兼容性）
 */
function createProxyDispatcher(proxyUrl) {
    if (!proxyUrl) return null;
    try {
        const { ProxyAgent } = require('undici');
        return new ProxyAgent({ uri: proxyUrl, allowH2: false });
    } catch (e) {
        logWarn(`创建 ProxyAgent 失败 (${e.message})，自动降级直连`);
        return null;
    }
}

/**
 * 按 Tavily REST API 规范构建请求体（保持与原插件完全一致的参数语义）
 */
function buildSearchPayload(query, data = {}) {
    const topic = data.topic || 'general';
    const searchDepth = data.search_depth || 'basic';
    let maxResults = data.max_results ?? 10;
    const includeRawContent = data.include_raw_content;
    const country = typeof data.country === 'string' ? data.country.trim().toLowerCase() : '';
    const startDate = typeof data.start_date === 'string' ? data.start_date.trim() : '';
    const endDate = typeof data.end_date === 'string' ? data.end_date.trim() : '';
    const timeRange = typeof data.time_range === 'string' ? data.time_range.trim() : '';

    const parsedMax = parseInt(maxResults, 10);
    if (Number.isNaN(parsedMax) || parsedMax < 1 || parsedMax > 100) {
        maxResults = 10;
    } else {
        maxResults = parsedMax;
    }

    const includeImages = data.include_images !== false;
    const includeImageDescriptions = data.include_image_descriptions !== undefined
        ? Boolean(data.include_image_descriptions)
        : includeImages;

    const payload = {
        query,
        search_depth: searchDepth,
        topic,
        max_results: maxResults,
        include_answer: false,
        include_images: includeImages,
        include_image_descriptions: includeImageDescriptions,
    };

    if (includeRawContent === 'text' || includeRawContent === 'markdown') {
        payload.include_raw_content = includeRawContent;
    }

    if (country && VALID_COUNTRIES.has(country)) {
        payload.country = country;
    }

    // Tavily API 禁止同时传递 start_date/end_date 与 time_range/days；
    // 原生 REST 载荷天然不会注入旧版 SDK 的隐式 days: 3 默认值。
    if (startDate || endDate) {
        if (startDate) payload.start_date = startDate;
        if (endDate) payload.end_date = endDate;
    } else if (timeRange && VALID_TIME_RANGES.has(timeRange)) {
        payload.time_range = timeRange;
    }

    return payload;
}

/**
 * 构造带结构化诊断元数据的错误对象
 */
function createTavilyError(message, meta = {}) {
    const err = new Error(message);
    err.kind = meta.kind || 'unknown';
    err.httpStatus = meta.httpStatus || null;
    err.retryable = Boolean(meta.retryable);
    err.switchKey = Boolean(meta.switchKey);
    err.fallbackDirect = Boolean(meta.fallbackDirect);
    return err;
}

/**
 * 判断错误是否属于可重试的瞬时故障
 */
function isRetryableError(err) {
    if (!err) return false;
    if (typeof err.retryable === 'boolean') return err.retryable;
    const msg = String(err.message || err).toLowerCase();
    return (
        msg.includes('timeout') ||
        msg.includes('aborted') ||
        msg.includes('socket hang up') ||
        msg.includes('econnreset') ||
        msg.includes('econnrefused') ||
        msg.includes('etimedout') ||
        msg.includes('enotfound') ||
        msg.includes('fetch failed') ||
        msg.includes('terminated')
    );
}

/**
 * 执行单次 Tavily REST API POST /search 请求
 */
async function fetchTavilyOnce({ endpoint, apiKey, payload, dispatcher, timeoutMs, fetchImpl = fetch }) {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), timeoutMs);

    const fetchOptions = {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
            'X-Client-Source': 'vcp-tavily-search',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
    };
    if (dispatcher) {
        fetchOptions.dispatcher = dispatcher;
    }

    let res;
    try {
        res = await fetchImpl(endpoint, fetchOptions);
    } catch (err) {
        clearTimeout(tid);
        if (err && err.name === 'AbortError') {
            throw createTavilyError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, {
                kind: 'timeout',
                retryable: true,
                fallbackDirect: Boolean(dispatcher),
            });
        }
        const causeCode = err?.cause?.code ? `[${err.cause.code}] ` : '';
        const causeMsg = err?.cause?.message && err.cause.message !== err.message ? `: ${err.cause.message}` : '';
        throw createTavilyError(`Network error ${causeCode}${err?.message || String(err)}${causeMsg}`.trim(), {
            kind: 'network',
            retryable: true,
            fallbackDirect: Boolean(dispatcher),
        });
    }

    let rawText = '';
    try {
        rawText = await res.text();
    } catch (err) {
        clearTimeout(tid);
        if (err && err.name === 'AbortError') {
            throw createTavilyError(`Response body timed out after ${Math.round(timeoutMs / 1000)}s (HTTP ${res.status})`, {
                kind: 'timeout',
                httpStatus: res.status,
                retryable: true,
                fallbackDirect: Boolean(dispatcher),
            });
        }
        const causeCode = err?.cause?.code ? `[${err.cause.code}] ` : '';
        throw createTavilyError(
            `Response stream aborted after HTTP ${res.status} ${causeCode}${err?.message || String(err)}`.trim(),
            {
                kind: 'stream_aborted',
                httpStatus: res.status,
                retryable: true,
                fallbackDirect: Boolean(dispatcher),
            }
        );
    } finally {
        clearTimeout(tid);
    }

    if (!res.ok) {
        let detailMsg = '';
        try {
            const parsed = JSON.parse(rawText);
            detailMsg = parsed?.detail?.error || (typeof parsed?.detail === 'string' ? parsed.detail : '') || parsed?.error?.message || parsed?.error || parsed?.message || '';
        } catch {
            // 非 JSON 错误体直接截取片段
        }
        const snippet = detailMsg || rawText.replace(/\s+/g, ' ').trim().slice(0, 300) || res.statusText || 'Empty error body';
        const isServerOrRate = res.status === 429 || res.status >= 500;
        const shouldSwitchKey = KEY_ROTATION_STATUSES.has(res.status);
        throw createTavilyError(`HTTP ${res.status}: ${snippet}`, {
            kind: 'http',
            httpStatus: res.status,
            retryable: isServerOrRate,
            switchKey: shouldSwitchKey,
            fallbackDirect: Boolean(dispatcher) && res.status >= 500,
        });
    }

    if (!rawText || !rawText.trim()) {
        throw createTavilyError(`HTTP ${res.status} returned empty response body (stream truncated)`, {
            kind: 'truncated_body',
            httpStatus: res.status,
            retryable: true,
            fallbackDirect: Boolean(dispatcher),
        });
    }

    try {
        const parsed = JSON.parse(rawText);
        if (!parsed || typeof parsed !== 'object') {
            throw new SyntaxError('Parsed JSON is not an object');
        }
        return parsed;
    } catch (parseErr) {
        const preview = rawText.replace(/\s+/g, ' ').trim().slice(0, 160);
        throw createTavilyError(
            `HTTP ${res.status} returned invalid/truncated JSON (bytes=${rawText.length}, err=${parseErr.message}, preview="${preview}")`,
            {
                kind: 'truncated_body',
                httpStatus: res.status,
                retryable: true,
                fallbackDirect: Boolean(dispatcher),
            }
        );
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 对单个子查询执行带「代理回退直连 + 指数退避重试 + 多 Key 轮换」的韧性请求
 */
async function searchSingleQueryWithResilience(subQuery, data, runtime) {
    const {
        endpoint,
        keys,
        dispatcher = null,
        directTimeoutMs = DEFAULT_DIRECT_TIMEOUT_MS,
        proxyTimeoutMs = DEFAULT_PROXY_TIMEOUT_MS,
        maxRetries = DEFAULT_MAX_RETRIES,
        retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
        fetchImpl = fetch,
    } = runtime;

    const payload = buildSearchPayload(subQuery, data);
    const orderedKeys = shuffleKeys(keys);
    let keyIndex = 0;
    let useProxy = Boolean(dispatcher);
    let proxyFailureNote = '';

    const maxRetryBudget = Math.max(0, maxRetries);
    let transientRetriesUsed = 0;
    let lastError = null;
    // 安全上限防止异常注入无限循环（最多覆盖：1次首试 + 1次代理降级 + 全部备用Key轮换 + 重试预算）
    const hardLoopCap = orderedKeys.length + maxRetryBudget + 4;

    for (let step = 0; step < hardLoopCap; step++) {
        const currentKey = orderedKeys[keyIndex];
        const activeDispatcher = useProxy ? dispatcher : null;
        const timeoutMs = useProxy ? proxyTimeoutMs : directTimeoutMs;

        try {
            return await fetchTavilyOnce({
                endpoint,
                apiKey: currentKey,
                payload,
                dispatcher: activeDispatcher,
                timeoutMs,
                fetchImpl,
            });
        } catch (err) {
            lastError = err;

            // 1. 代理路径遇到网络/超时/流中断/5xx，立刻降级为直连重试（不消耗直连重试预算）
            if (useProxy && err.fallbackDirect) {
                proxyFailureNote = sanitizeErrorText(err.message, orderedKeys);
                logWarn(`代理通道异常 (${proxyFailureNote})，回退直连重试...`);
                useProxy = false;
                continue;
            }

            // 2. 单 Key 鉴权/限流/配额异常且还有未尝试的备用 Key 时，轮换下一把 Key（不消耗瞬时重试预算）
            if (err.switchKey && keyIndex + 1 < orderedKeys.length) {
                keyIndex += 1;
                logWarn(`当前 Key 遭遇 HTTP ${err.httpStatus}，切换备用 Key (${keyIndex + 1}/${orderedKeys.length}) 重试...`);
                const jitter = Math.floor(Math.random() * 120);
                await sleep(Math.min(retryBaseDelayMs, 300) + jitter);
                continue;
            }

            // 3. 普通可重试瞬时错误（含最后一把 Key 遭遇 429 或直连遭遇断流/5xx）：指数退避 + 抖动
            if (transientRetriesUsed < maxRetryBudget && isRetryableError(err)) {
                const backoff = retryBaseDelayMs * Math.pow(2, transientRetriesUsed) + Math.floor(Math.random() * 180);
                transientRetriesUsed += 1;
                logWarn(`第 ${transientRetriesUsed} 次重试 (${sanitizeErrorText(err.message, orderedKeys)})，${backoff}ms 后执行...`);
                await sleep(backoff);
                continue;
            }

            break;
        }
    }

    const safeMsg = sanitizeErrorText(lastError?.message || 'Unknown error', orderedKeys);
    if (proxyFailureNote && !safeMsg.includes('Proxy:')) {
        throw createTavilyError(`Proxy failed (${proxyFailureNote}); Direct retry failed: ${safeMsg}`, {
            kind: lastError?.kind,
            httpStatus: lastError?.httpStatus,
        });
    }
    throw createTavilyError(safeMsg, {
        kind: lastError?.kind,
        httpStatus: lastError?.httpStatus,
    });
}

/**
 * 完整执行 TavilySearch 插件核心逻辑（支持单查询与 `|` 分隔并发多查询）
 */
async function executeTavilySearch(data, env = process.env, runtimeOverrides = {}) {
    const query = data?.query;
    if (!query || typeof query !== 'string') {
        throw new Error('Missing required argument: query');
    }

    const keys = parseApiKeys(env.TavilyKey);
    if (keys.length === 0) {
        if (!env.TavilyKey) {
            throw new Error('TavilyKey environment variable not set.');
        }
        throw new Error('TavilyKey environment variable is empty or contains only commas.');
    }

    const subQueries = query.split('|').map((q) => q.trim()).filter((q) => q.length > 0);
    if (subQueries.length === 0) {
        throw new Error("No valid search query after splitting by '|'");
    }

    const baseUrl = (env.TAVILY_API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    const endpoint = `${baseUrl}/search`;
    const proxyUrl = resolveProxyUrl(env);
    const createdDispatcher = runtimeOverrides.dispatcher !== undefined
        ? null
        : createProxyDispatcher(proxyUrl);
    const dispatcher = runtimeOverrides.dispatcher !== undefined
        ? runtimeOverrides.dispatcher
        : createdDispatcher;

    const directTimeoutMs = runtimeOverrides.directTimeoutMs
        ?? parseBoundedIntEnv(env.TAVILY_TIMEOUT_MS, DEFAULT_DIRECT_TIMEOUT_MS, 1000, 170000);
    const proxyTimeoutMs = runtimeOverrides.proxyTimeoutMs
        ?? parseBoundedIntEnv(env.TAVILY_PROXY_TIMEOUT_MS, DEFAULT_PROXY_TIMEOUT_MS, 1000, 120000);
    const maxRetries = runtimeOverrides.maxRetries
        ?? parseBoundedIntEnv(env.TAVILY_MAX_RETRIES, DEFAULT_MAX_RETRIES, 0, 5);

    const runtime = {
        endpoint,
        keys,
        dispatcher,
        directTimeoutMs,
        proxyTimeoutMs,
        maxRetries,
        retryBaseDelayMs: runtimeOverrides.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
        fetchImpl: runtimeOverrides.fetchImpl || fetch,
    };

    try {
        if (subQueries.length > 1) {
            const settledResults = await Promise.allSettled(
                subQueries.map(async (subQuery) => {
                    const response = await searchSingleQueryWithResilience(subQuery, data, runtime);
                    return { subQuery, response };
                })
            );

            let markdownResult = '';
            const failedResults = [];
            let hasAnySuccess = false;

            settledResults.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                    hasAnySuccess = true;
                    const { subQuery, response } = result.value;
                    markdownResult += `## 🔍 查询: ${subQuery}\n\n`;
                    markdownResult += formatTavilyResults(response);
                    markdownResult += '\n\n---\n\n';
                } else {
                    failedResults.push({
                        subQuery: subQueries[index],
                        error: sanitizeErrorText(result.reason?.message || '未知错误', keys),
                    });
                }
            });

            if (failedResults.length > 0) {
                markdownResult += `## ⚠️ 以下查询失败\n\n`;
                for (const fail of failedResults) {
                    markdownResult += `### 查询: ${fail.subQuery}\n`;
                    markdownResult += `错误: ${fail.error}\n\n`;
                }
            }

            if (!hasAnySuccess && failedResults.length > 0) {
                throw new Error(`All searches failed. First error: ${failedResults[0].error}`);
            }

            return markdownResult;
        }

        const response = await searchSingleQueryWithResilience(subQueries[0], data, runtime);
        return formatTavilyResults(response);
    } finally {
        if (createdDispatcher && typeof createdDispatcher.close === 'function') {
            await createdDispatcher.close().catch(() => {});
        }
    }
}

async function main() {
    let inputData = '';
    stdin.setEncoding('utf8');

    stdin.on('data', function (chunk) {
        inputData += chunk;
    });

    stdin.on('end', async function () {
        let output = {};
        const effectiveEnv = loadEffectiveEnv(process.env);

        try {
            if (!inputData.trim()) {
                throw new Error('No input data received from stdin.');
            }

            const data = JSON.parse(inputData);
            const markdown = await executeTavilySearch(data, effectiveEnv);
            output = { status: 'success', result: markdown };
        } catch (e) {
            const keys = parseApiKeys(effectiveEnv.TavilyKey || process.env.TavilyKey);
            let errorMessage;
            if (e instanceof SyntaxError) {
                errorMessage = 'Invalid JSON input.';
            } else if (e instanceof Error) {
                errorMessage = sanitizeErrorText(e.message, keys);
            } else {
                errorMessage = 'An unknown error occurred.';
            }
            output = { status: 'error', error: `Tavily Search Error: ${errorMessage}` };
        }

        process.stdout.write(JSON.stringify(output, null, 2));
    });
}

if (require.main === module) {
    main().catch((error) => {
        const effectiveEnv = loadEffectiveEnv(process.env);
        const keys = parseApiKeys(effectiveEnv.TavilyKey || process.env.TavilyKey);
        const safeErr = sanitizeErrorText(error?.message || error, keys);
        process.stdout.write(JSON.stringify({ status: 'error', error: `Unhandled Plugin Error: ${safeErr}` }));
        process.exit(1);
    });
}

module.exports = {
    DEFAULT_API_BASE_URL,
    DEFAULT_DIRECT_TIMEOUT_MS,
    DEFAULT_PROXY_TIMEOUT_MS,
    DEFAULT_MAX_RETRIES,
    DEFAULT_RETRY_BASE_DELAY_MS,
    TAVILY_CONFIG_KEYS,
    formatTavilyResults,
    parseApiKeys,
    shuffleKeys,
    sanitizeErrorText,
    parseEnvFileSafe,
    loadEffectiveEnv,
    parseBoundedIntEnv,
    resolveProxyUrl,
    createProxyDispatcher,
    buildSearchPayload,
    isRetryableError,
    fetchTavilyOnce,
    searchSingleQueryWithResilience,
    executeTavilySearch,
};