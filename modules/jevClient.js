'use strict';

const http = require('http');
const https = require('https');
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');

const PROVIDER_DEFAULTS = Object.freeze({
    typesafe: Object.freeze({
        url: 'https://api.typesafe.ai/v1/systemone',
        model: 'jev-latest'
    }),
    openrouter: Object.freeze({
        url: 'https://openrouter.ai/api/alpha/decisions',
        model: '~typesafe/jev-latest'
    })
});

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504, 529]);
const QUESTION_TYPES = new Set(['noul', 'choice', 'score']);

function isDecisionModel(model) {
    return /^gemini-decision(?:-|$)/i.test(model.split('/').pop());
}

function parsePositiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.min(parsed, max);
}

function parseNonNegativeInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(parsed, max);
}

function parseBoolean(value, fallback = true) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const str = String(value).trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(str)) return true;
    if (['false', '0', 'no', 'off'].includes(str)) return false;
    return fallback;
}



function parseApiKeys(value) {
    const seen = new Set();
    return String(value || '')
        .split(/[,，|]/)
        .map(key => key.trim())
        .filter(key => {
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

class JevClientError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'JevClientError';
        this.code = options.code || 'JEV_REQUEST_FAILED';
        this.status = options.status ?? null;
        this.retryable = options.retryable === true;
        this.provider = options.provider || null;
        this.cause = options.cause;
    }
}

class JevClient {
    constructor(options = {}) {
        this.options = { ...options };
        this.proxyAgents = new Map();
        this.directAgents = new Map();
        this.apiKeyCursor = 0;
    }

    _resolveConfig(overrides = {}) {
        const provider = String(
            overrides.provider
            || this.options.provider
            || process.env.JEV_PROVIDER
            || 'typesafe'
        ).trim().toLowerCase();
        const defaults = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.typesafe;
        const apiKeys = parseApiKeys(
            overrides.apiKey
            || this.options.apiKey
            || process.env.JEV_API_KEY
            || ''
        );
        const model = String(
            overrides.model
            || this.options.model
            || process.env.JEV_MODEL
            || defaults.model
        ).trim();
        const decision = isDecisionModel(model);
        const url = String(decision
            ? (overrides.url ?? this.options.url ?? process.env.JEV_API_URL ?? '')
            : (overrides.url || this.options.url || process.env.JEV_API_URL || defaults.url)
        ).trim();
        const timeoutMs = parsePositiveInteger(
            overrides.timeoutMs
            ?? this.options.timeoutMs
            ?? process.env.JEV_TIMEOUT_MS,
            30000,
            300000
        );
        const maxRetries = parseNonNegativeInteger(
            overrides.maxRetries
            ?? this.options.maxRetries
            ?? process.env.JEV_MAX_RETRIES,
            2,
            10
        );
        const retryBaseDelayMs = parsePositiveInteger(
            overrides.retryBaseDelayMs
            ?? this.options.retryBaseDelayMs
            ?? process.env.JEV_RETRY_BASE_DELAY_MS,
            500,
            30000
        );

        const proxyUrl = String(
            overrides.proxyUrl
            || this.options.proxyUrl
            || process.env.JEV_PROXY_URL
            || ''
        ).trim();
        const keepAlive = parseBoolean(
            overrides.keepAlive
            ?? this.options.keepAlive
            ?? process.env.JEV_KEEPALIVE,
            true
        );
        const keepAliveMsecs = parsePositiveInteger(
            overrides.keepAliveMsecs
            ?? this.options.keepAliveMsecs
            ?? process.env.JEV_KEEPALIVE_MSECS,
            10000,
            60000
        );
        const maxSockets = parsePositiveInteger(
            overrides.maxSockets
            ?? this.options.maxSockets
            ?? process.env.JEV_MAX_SOCKETS,
            10,
            100
        );
        const maxFreeSockets = parsePositiveInteger(
            overrides.maxFreeSockets
            ?? this.options.maxFreeSockets
            ?? process.env.JEV_MAX_FREE_SOCKETS,
            5,
            50
        );
        const socketTimeoutMs = parsePositiveInteger(
            overrides.socketTimeoutMs
            ?? this.options.socketTimeoutMs
            ?? process.env.JEV_SOCKET_TIMEOUT_MS,
            60000,
            300000
        );

        return {
            provider,
            url,
            apiKeys,
            model,
            decision,
            timeoutMs,
            maxRetries,
            retryBaseDelayMs,
            proxyUrl,
            keepAlive,
            keepAliveMsecs,
            maxSockets,
            maxFreeSockets,
            socketTimeoutMs,
            referer: String(
                overrides.referer
                || this.options.referer
                || process.env.JEV_HTTP_REFERER
                || ''
            ).trim(),
            title: String(
                overrides.title
                || this.options.title
                || process.env.JEV_APP_TITLE
                || 'VCPToolBox'
            ).trim()
        };
    }

    _takeNextApiKey(apiKeys) {
        if (!Array.isArray(apiKeys) || apiKeys.length === 0) return '';
        const index = this.apiKeyCursor % apiKeys.length;
        this.apiKeyCursor = (index + 1) % apiKeys.length;
        return apiKeys[index];
    }

    _validateState(state) {
        if (state === undefined || state === null) {
            throw new JevClientError('Jev state 不能为空。', {
                code: 'JEV_INVALID_STATE'
            });
        }
        if (
            typeof state !== 'string'
            && typeof state !== 'object'
        ) {
            throw new JevClientError('Jev state 必须是字符串、对象或数组。', {
                code: 'JEV_INVALID_STATE'
            });
        }
    }

    _validateQuestions(questions) {
        if (
            !questions
            || typeof questions !== 'object'
            || Array.isArray(questions)
            || Object.keys(questions).length === 0
        ) {
            throw new JevClientError('Jev questions 必须是非空对象。', {
                code: 'JEV_INVALID_QUESTIONS'
            });
        }

        for (const [key, question] of Object.entries(questions)) {
            if (
                !question
                || typeof question !== 'object'
                || Array.isArray(question)
            ) {
                throw new JevClientError(`Jev 问题 "${key}" 必须是对象。`, {
                    code: 'JEV_INVALID_QUESTION'
                });
            }

            const type = String(question.type || '').toLowerCase();
            if (!QUESTION_TYPES.has(type)) {
                throw new JevClientError(
                    `Jev 问题 "${key}" 的 type 必须是 noul、choice 或 score。`,
                    { code: 'JEV_INVALID_QUESTION_TYPE' }
                );
            }
            if (
                typeof question.instructions !== 'string'
                || !question.instructions.trim()
            ) {
                throw new JevClientError(
                    `Jev 问题 "${key}" 缺少非空 instructions。`,
                    { code: 'JEV_INVALID_INSTRUCTIONS' }
                );
            }

            if (type === 'choice') {
                const criteria = question.criteria;
                const optionCount = criteria
                    && typeof criteria === 'object'
                    && !Array.isArray(criteria)
                    ? Object.keys(criteria).length
                    : 0;
                if (optionCount < 2 || optionCount > 255) {
                    throw new JevClientError(
                        `Jev Choice 问题 "${key}" 必须包含 2~255 个 criteria 选项。`,
                        { code: 'JEV_INVALID_CHOICE_CRITERIA' }
                    );
                }
            }

            if (
                type === 'score'
                && (
                    !Array.isArray(question.criteria)
                    || question.criteria.length < 2
                )
            ) {
                throw new JevClientError(
                    `Jev Score 问题 "${key}" 至少需要 2 个有序 criteria 等级。`,
                    { code: 'JEV_INVALID_SCORE_CRITERIA' }
                );
            }
        }
    }

    _getDirectAgent(protocol, keepAliveOptions = {}) {
        const isHttps = protocol === 'https:';
        const keepAlive = keepAliveOptions.keepAlive !== false;
        const cacheKey = `${isHttps ? 'https' : 'http'}|keepAlive=${keepAlive}`;
        if (this.directAgents.has(cacheKey)) {
            return this.directAgents.get(cacheKey);
        }

        const agentOptions = keepAlive
            ? {
                keepAlive: true,
                keepAliveMsecs: keepAliveOptions.keepAliveMsecs || 10000,
                maxSockets: keepAliveOptions.maxSockets || 10,
                maxFreeSockets: keepAliveOptions.maxFreeSockets || 5,
                timeout: keepAliveOptions.socketTimeoutMs || 60000
            }
            : { keepAlive: false };

        const AgentClass = isHttps ? https.Agent : http.Agent;
        const agent = new AgentClass(agentOptions);
        this.directAgents.set(cacheKey, agent);
        return agent;
    }

    _getProxyAgent(proxyUrl, keepAliveOptions = {}) {
        if (!proxyUrl) return null;
        const keepAlive = keepAliveOptions.keepAlive !== false;
        const cacheKey = `${proxyUrl}|keepAlive=${keepAlive}`;
        if (this.proxyAgents.has(cacheKey)) {
            return this.proxyAgents.get(cacheKey);
        }

        let parsedProxyUrl;
        try {
            parsedProxyUrl = new URL(proxyUrl);
        } catch (error) {
            throw new JevClientError(
                'JEV_PROXY_URL 不是有效 URL，请使用例如 http://127.0.0.1:7890。',
                {
                    code: 'JEV_INVALID_PROXY_URL',
                    cause: error
                }
            );
        }
        if (!['http:', 'https:'].includes(parsedProxyUrl.protocol)) {
            throw new JevClientError(
                'JEV_PROXY_URL 仅支持 http:// 或 https:// 代理。',
                { code: 'JEV_UNSUPPORTED_PROXY_PROTOCOL' }
            );
        }

        try {
            const agentOptions = keepAlive
                ? {
                    keepAlive: true,
                    keepAliveMsecs: keepAliveOptions.keepAliveMsecs || 10000,
                    maxSockets: keepAliveOptions.maxSockets || 10,
                    maxFreeSockets: keepAliveOptions.maxFreeSockets || 5,
                    timeout: keepAliveOptions.socketTimeoutMs || 60000
                }
                : { keepAlive: false };
            const agent = new HttpsProxyAgent(proxyUrl, agentOptions);
            this.proxyAgents.set(cacheKey, agent);
            return agent;
        } catch (error) {
            throw new JevClientError(
                `无法创建 Jev HTTPS 代理 Agent: ${error.message}`,
                {
                    code: 'JEV_PROXY_AGENT_ERROR',
                    cause: error
                }
            );
        }
    }

    _contextHeaders(state, questions, config, body) {
        // cl100k is a local estimate, not the provider's tokenizer contract.
        // Lazy loading avoids TextChunker's dotenv side effects.
        if (!this.contextEncoding) {
            this.contextEncoding = require('@dqbd/tiktoken').get_encoding('cl100k_base');
        }
        const count = value => this.contextEncoding.encode(JSON.stringify(value), [], []).length;
        const cap = ['rag_memory_rerank', 'lightmemo_memory_rerank'].includes(state?.task) ? 256000 : 240000;
        if (config.decision) {
            if (count(body) > cap) {
                throw new JevClientError(`Decision 上下文估算超过 ${cap} tokens，已取消请求。`, {
                    code: 'JEV_CONTEXT_TOO_LARGE',
                    provider: config.provider
                });
            }
            return {};
        }
        const total = count({ state, questions });
        const largest = Math.max(...Object.entries(questions).map(([key, question]) =>
            count({ state, questions: { [key]: question } })
        ));
        if (total > cap || largest > cap) {
            throw new JevClientError(`Jev 上下文估算超过 ${cap} tokens，已取消请求。`, {
                code: 'JEV_CONTEXT_TOO_LARGE',
                provider: config.provider
            });
        }
        if (largest <= 32000 && total <= 64000) return {};
        if (config.provider !== 'typesafe') {
            throw new JevClientError('当前 Jev provider 未声明支持 TypeSafe 实验长上下文。', {
                code: 'JEV_LONG_CONTEXT_UNSUPPORTED',
                provider: config.provider
            });
        }
        return { 'TypeSafe-Danger-Zone-Long-Context': 'true' };
    }

    _buildHeaders(config, extraHeaders = {}) {
        const headers = {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json'
        };
        if (!config.decision && config.provider === 'openrouter') {
            if (config.referer) headers['HTTP-Referer'] = config.referer;
            if (config.title) headers['X-OpenRouter-Title'] = config.title;
        }
        return { ...headers, ...extraHeaders };
    }

    _createRequestError(error, config) {
        const status = error?.response?.status ?? null;
        const responseData = error?.response?.data;
        const responseSummary = typeof responseData === 'string'
            ? responseData.substring(0, 1000)
            : responseData
                ? JSON.stringify(responseData).substring(0, 1000)
                : '';
        const retryable = RETRYABLE_STATUS_CODES.has(status)
            || error?.code === 'ECONNABORTED'
            || error?.code === 'ETIMEDOUT'
            || (!error?.response && !!error?.request);

        let message = `Jev 请求失败`;
        if (status) message += ` (HTTP ${status})`;
        if (responseSummary) message += `: ${responseSummary}`;
        else if (error?.message) message += `: ${error.message}`;

        return new JevClientError(message, {
            code: status ? `JEV_HTTP_${status}` : 'JEV_NETWORK_ERROR',
            status,
            retryable,
            provider: config.provider,
            cause: error
        });
    }

    isConfigured(overrides = {}) {
        const config = this._resolveConfig(overrides);
        return Boolean(config.url && config.apiKeys.length > 0 && config.model);
    }

    getStatus(overrides = {}) {
        const config = this._resolveConfig(overrides);
        return Object.freeze({
            configured: Boolean(config.url && config.apiKeys.length > 0 && config.model),
            provider: config.provider,
            url: config.url,
            model: config.model,
            apiKeyCount: config.apiKeys.length,
            timeoutMs: config.timeoutMs,
            maxRetries: config.maxRetries,
            keepAlive: config.keepAlive,
            proxyEnabled: Boolean(config.proxyUrl)
        });
    }

    destroy() {
        if (this.contextEncoding) {
            this.contextEncoding.free();
            this.contextEncoding = null;
        }
        for (const agent of this.directAgents.values()) {
            if (typeof agent?.destroy === 'function') {
                agent.destroy();
            }
        }
        this.directAgents.clear();
        for (const agent of this.proxyAgents.values()) {
            if (typeof agent?.destroy === 'function') {
                agent.destroy();
            }
        }
        this.proxyAgents.clear();
    }

    async _prepareImage(raw) {
        if (typeof raw !== 'string' || raw.length > 4194304) throw new Error('Invalid or oversized Jev image');
        const base64 = raw.replace(/^data:image\/(?:png|jpe?g);base64,/i, '');
        const bytes = Buffer.from(base64, 'base64');
        if (!bytes.length || bytes.toString('base64') !== base64) throw new Error('Invalid Jev image Base64');
        const image = require('sharp')(bytes, { limitInputPixels: 32000000, failOn: 'warning' });
        const meta = await image.metadata();
        const png = meta.format === 'png';
        if (png) {
            for (let offset = 8; offset + 12 <= bytes.length; offset += bytes.readUInt32BE(offset) + 12) {
                const type = bytes.toString('latin1', offset + 4, offset + 8);
                if (type === 'IDAT') break;
                if (type === 'acTL') throw new Error('Jev requires a static PNG');
            }
        }
        if ((!png && meta.format !== 'jpeg') || (meta.pages || 1) > 1) {
            throw new Error('Jev requires a static PNG or JPEG');
        }
        image.rotate().resize(1568, 1568, { fit: 'inside', withoutEnlargement: true });
        const data = await (png ? image.png() : image.jpeg({ quality: 92, progressive: false })).toBuffer();
        if (data.length > 3145728) throw new Error('Oversized Jev image');
        return { type: 'image', format: meta.format, data_base64: data.toString('base64') };
    }

    // options.screenImage: one shared PNG/JPEG (Base64), referenced via state.photo on Jev.
    async decide(state, questions, options = {}) {
        this._validateState(state);
        this._validateQuestions(questions);

        const config = this._resolveConfig(options);
        if (!config.url || config.apiKeys.length === 0 || !config.model) {
            throw new JevClientError(
                config.decision
                    ? 'Gemini Decision 尚未配置，请设置 JEV_API_KEY 和完整的 JEV_API_URL。'
                    : 'Jev 尚未配置，请设置 JEV_API_KEY，并按需设置 JEV_PROVIDER、JEV_API_URL 与 JEV_MODEL。',
                {
                    code: 'JEV_NOT_CONFIGURED',
                    provider: config.provider
                }
            );
        }

        const image = options.screenImage == null ? null : await this._prepareImage(options.screenImage);
        let assets;
        if (image && !config.decision) {
            const id = `img_${require('node:crypto').randomUUID()}`;
            assets = { [id]: image };
            const context = state && typeof state === 'object' && !Array.isArray(state) ? state : { context: state };
            let field = 'photo';
            while (Object.hasOwn(context, field)) field = '_' + field;
            state = { ...context, [field]: id };
        }
        // 每次调用只领取一个 Key；该调用的全部重试沿用同一 Key，
        // 避免一次逻辑请求占用多个轮询槽位。
        const requestConfig = {
            ...config,
            apiKey: this._takeNextApiKey(config.apiKeys)
        };
        const body = config.decision
            ? { model: config.model, input: typeof state === 'string' ? state : JSON.stringify(state), questions }
            : { model: config.model, state, questions };
        const headers = this._buildHeaders(requestConfig, {
            ...options.headers,
            ...this._contextHeaders(state, questions, requestConfig, body),
            ...(assets ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {})
        });
        // Only attach binary payloads after text tokenization, once per logical request.
        if (assets) body.assets = assets;
        if (image && config.decision) {
            body.input = [
                { type: 'text', text: body.input },
                { type: 'image', mime_type: `image/${image.format}`, data: image.data_base64 }
            ];
        }
        const keepAliveOptions = {
            keepAlive: requestConfig.keepAlive,
            keepAliveMsecs: requestConfig.keepAliveMsecs,
            maxSockets: requestConfig.maxSockets,
            maxFreeSockets: requestConfig.maxFreeSockets,
            socketTimeoutMs: requestConfig.socketTimeoutMs
        };
        const proxyAgent = this._getProxyAgent(requestConfig.proxyUrl, keepAliveOptions);
        const agentOptions = proxyAgent
            ? {
                httpsAgent: proxyAgent,
                httpAgent: proxyAgent,
                // 禁止 Axios 再读取环境代理或执行二次代理解析。
                proxy: false
            }
            : {
                httpsAgent: this._getDirectAgent('https:', keepAliveOptions),
                httpAgent: this._getDirectAgent('http:', keepAliveOptions)
            };
        let lastError = null;

        for (let attempt = 0; attempt <= requestConfig.maxRetries; attempt++) {
            try {
                if (attempt && options.canRetry && !options.canRetry()) throw lastError;
                const response = await axios.post(requestConfig.url, body, {
                    headers,
                    timeout: requestConfig.timeoutMs,
                    maxRedirects: 0,
                    signal: options.signal,
                    ...agentOptions
                });
                if (
                    !response.data
                    || typeof response.data !== 'object'
                    || !response.data.answers
                    || typeof response.data.answers !== 'object'
                ) {
                    throw new JevClientError('Jev 返回了无效响应：缺少 answers 对象。', {
                        code: 'JEV_INVALID_RESPONSE',
                        provider: requestConfig.provider
                    });
                }
                return response.data;
            } catch (error) {
                lastError = error instanceof JevClientError
                    ? error
                    : this._createRequestError(error, requestConfig);
                if (
                    !lastError.retryable
                    || attempt >= requestConfig.maxRetries
                    || (options.canRetry && !options.canRetry())
                    || options.signal?.aborted
                ) {
                    throw lastError;
                }

                const retryAfterSeconds = Number.parseFloat(
                    error?.response?.headers?.['retry-after']
                );
                const retryDelayMs = Number.isFinite(retryAfterSeconds)
                    ? Math.max(0, retryAfterSeconds * 1000)
                    : requestConfig.retryBaseDelayMs * (2 ** attempt);
                await require('node:timers/promises').setTimeout(retryDelayMs, undefined, {signal:options.signal});
            }
        }

        throw lastError || new JevClientError('Jev 请求失败。', {
            provider: requestConfig.provider
        });
    }
}

const jevClient = new JevClient();

module.exports = jevClient;
module.exports.JevClient = JevClient;
module.exports.JevClientError = JevClientError;