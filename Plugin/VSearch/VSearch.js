const fs = require('fs').promises;
const path = require('path');
const axios = require('axios');
const dotenv = require('dotenv');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { tavily } = require('@tavily/core');

// --- 1. 初始化与配置加载 ---
const configPath = path.resolve(__dirname, './config.env');
const tavilyPluginConfigPath = path.resolve(__dirname, '../TavilySearch/config.env');
const rootConfigPath = path.resolve(__dirname, '../../config.env');
const manifestPath = path.resolve(__dirname, './plugin-manifest.json');

let tavilySearchEngine = null;
try {
    tavilySearchEngine = require('../TavilySearch/TavilySearch.js');
} catch {
    tavilySearchEngine = null;
}

dotenv.config({ path: configPath, quiet: true });

const {
    VSearchKey: API_KEY,
    VSearchUrl: API_URL,
    VSearchModel: MODEL,
    GrokModel: GROK_MODEL,
    TavilyModel: TAVILY_MODEL,
    SummaryKey: SUMMARY_KEY,
    SummaryUrl: SUMMARY_URL,
    SummaryModel: SUMMARY_MODEL,
    VSearchMaxToken: MAX_TOKENS,
    MaxConcurrent: MAX_CONCURRENT,
    HTTP_PROXY: PROXY,
    KimiSearchUrl: KIMI_SEARCH_URL,
    KimiSearchKey: KIMI_SEARCH_KEY,
    KimiSearchMaxResults: KIMI_SEARCH_MAX_RESULTS,
    KimiSearchIncludeContent: KIMI_SEARCH_INCLUDE_CONTENT,
} = process.env;

const CONCURRENCY = parseInt(MAX_CONCURRENT, 10) || 5;
const TOKENS = parseInt(MAX_TOKENS, 10) || 50000;
const KIMI_MAX_RESULTS = Math.min(Math.max(parseInt(KIMI_SEARCH_MAX_RESULTS, 10) || 5, 1), 20);
const KIMI_INCLUDE_CONTENT = KIMI_SEARCH_INCLUDE_CONTENT === 'true';
const DEFAULT_PLUGIN_TIMEOUT_MS = 300000;
const MIN_SAFE_REPLY_MARGIN_MS = 5000;
const MAX_SAFE_REPLY_MARGIN_MS = 15000;
const GROK_MAX_RETRIES = 3;
const GROK_BASE_RETRY_DELAY_MS = 1200;

// --- 2. 辅助函数 ---
const log = (message) => {
    // 使用 console.error 以免干扰 stdout 的 JSON 输出
    console.error(`[VSearch] ${new Date().toISOString()}: ${message}`);
};

const sendResponse = (data) => {
    console.log(JSON.stringify(data));
    process.exit(0);
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const getRemainingMs = (deadline) => Math.max(0, deadline - Date.now());

const getSafeReplyMarginMs = (timeoutMs) => {
    return Math.min(MAX_SAFE_REPLY_MARGIN_MS, Math.max(MIN_SAFE_REPLY_MARGIN_MS, Math.floor(timeoutMs * 0.05)));
};

const loadPluginTimeoutMs = async () => {
    try {
        const manifestContent = await fs.readFile(manifestPath, 'utf8');
        const manifest = JSON.parse(manifestContent);
        const timeout = Number(manifest?.communication?.timeout);
        if (Number.isFinite(timeout) && timeout > 0) {
            return timeout;
        }
        log(`manifest 未配置有效 communication.timeout，使用默认 ${DEFAULT_PLUGIN_TIMEOUT_MS}ms`);
    } catch (error) {
        log(`读取 plugin-manifest.json 超时配置失败，使用默认 ${DEFAULT_PLUGIN_TIMEOUT_MS}ms: ${error.message}`);
    }
    return DEFAULT_PLUGIN_TIMEOUT_MS;
};

const createDeadlineContext = async () => {
    const timeoutMs = await loadPluginTimeoutMs();
    const safeMarginMs = getSafeReplyMarginMs(timeoutMs);
    const deadline = Date.now() + Math.max(1000, timeoutMs - safeMarginMs);
    log(`插件硬超时 ${timeoutMs}ms，安全回复余量 ${safeMarginMs}ms，内部截止剩余 ${getRemainingMs(deadline)}ms`);
    return { timeoutMs, safeMarginMs, deadline };
};

const withDeadline = (promise, deadline, onTimeout) => {
    const remaining = getRemainingMs(deadline);
    if (remaining <= 0) {
        return Promise.resolve(onTimeout());
    }
    return Promise.race([
        promise,
        sleep(remaining).then(onTimeout)
    ]);
};

const isGrokRetryableError = (error) => {
    const status = error?.response?.status;
    const message = (error?.message || '').toLowerCase();
    return status === 503 || message.includes('503') || message.includes('empty') || message.includes('空响应');
};

const cleanGrokContent = (content) => content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

const resolveRedirect = async (url, signal) => {
    if (!url || !url.includes('vertexaisearch.cloud.google.com/grounding-api-redirect')) {
        return url;
    }

    let targetUrl = url.trim();
    if (!targetUrl.startsWith('http')) {
        targetUrl = 'https://' + targetUrl;
    }

    try {
        const axiosConfig = {
            maxRedirects: 5,
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
            },
            responseType: 'text',
            signal
        };

        if (PROXY) {
            axiosConfig.httpsAgent = new HttpsProxyAgent(PROXY);
            axiosConfig.proxy = false;
        }

        const response = await axios.get(targetUrl, axiosConfig);

        // 直接取最终 URL，这是 test.js 成功的关键
        const finalUrl = response.request?.res?.responseUrl || targetUrl;
        
        if (finalUrl !== targetUrl && !finalUrl.includes('grounding-api-redirect')) {
            log(`解析成功: ${targetUrl.substring(0, 40)}... -> ${finalUrl}`);
            return finalUrl;
        }

        // 如果 responseUrl 没变，再尝试从 body 里捞一下（作为兜底）
        const body = typeof response.data === 'string' ? response.data : '';
        const metaMatch = body.match(/url=\s*([^"'\s>]+)/i);
        if (metaMatch?.[1]) {
            const resolved = metaMatch[1].replace(/&/g, '&').replace(/["']/g, '');
            if (!resolved.includes('grounding-api-redirect')) {
                return resolved;
            }
        }

        return targetUrl;
    } catch (error) {
        // 报错时也尝试拿一下可能已经跳转的 URL
        const fallbackUrl = error.request?.res?.responseUrl;
        if (fallbackUrl && fallbackUrl !== targetUrl && !fallbackUrl.includes('grounding-api-redirect')) {
            return fallbackUrl;
        }

        log(`解析失败: ${error.message}`);
        return targetUrl;
    }
};

/**
 * Grounding 模式 (Google Search)
 */
const callGroundingMode = async (topic, keyword, showURL = false, deadline, signal) => {
    const now = new Date();
    const currentTime = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

    const systemPrompt = `你是一个专业的语义搜索助手。当前系统时间: ${currentTime}。
你的任务是根据用户提供的【检索目标主题】和具体的【检索关键词】，从互联网获取最相关、最准确的信息。

行动指南：
1. 意图对齐：深入理解【检索目标主题】，确保搜索结果能直接服务于该主题的研究。
2. 深度检索：利用内置的 Google Search grounding 工具获取实时信息。
3. 信息精炼：不要简单堆砌搜索结果。请从网页中提取关键事实、核心数据、专家观点或最新进展。
4. 语言风格：专业、客观、精炼。
${showURL ? '5. 严格溯源：每一条重要信息必须附带来源 URL。如果你使用了引用标记（如 [cite: X]），请确保在回复末尾的 [参考来源] 部分列出这些标记对应的完整 URL。' : '5. 节省Token：除非特别重要，否则不需要在正文中列出 URL 链接。'}`;

    const outputRequirements = showURL
        ? '- 包含 [核心发现]、[关键数据/事实] 和 [参考来源] 三部分。'
        : '- 包含 [核心发现] 和 [关键数据/事实] 两部分。';

    const fullSystemPrompt = `${systemPrompt}\n\n输出要求：\n- 针对该关键词，提供一个结构化的总结。\n${outputRequirements}`;

    const userMessage = `【检索目标主题】：${topic}\n【当前检索关键词】：${keyword}`;

    const payload = {
        model: MODEL,
        messages: [
            { role: 'system', content: fullSystemPrompt },
            { role: 'user', content: userMessage }
        ],
        stream: false,
        max_tokens: TOKENS,
        // NewAPI 的 /v1/chat/completions 兼容层对 Gemini Grounding 的处理更接近
        // OpenAI-compatible tool 外壳：保留原先可识别的 function/googleSearch 声明，
        // 但显式关闭 function_calling_config，避免 tool_choice: "auto" 触发
        // "Function calling config is set without function_declarations."
        tools: [{
            type: "function",
            function: {
                name: "googleSearch",
                description: "从谷歌搜索引擎获取实时信息。",
                parameters: { type: "object", properties: { query: { type: "string" } } }
            }
        }],
        tool_config: {
            function_calling_config: {
                mode: "NONE"
            }
        }
    };

    try {
        const remaining = deadline ? getRemainingMs(deadline) : 180000;
        if (remaining <= 0) {
            return `[搜索超时] 关键词: ${keyword}。已到达插件安全截止时间，跳过该关键词。`;
        }

        log(`[Grounding] 正在搜索关键词: "${keyword}"，剩余安全时间 ${remaining}ms...`);
        const response = await axios.post(API_URL, payload, {
            headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            timeout: Math.min(180000, remaining),
            signal,
            proxy: false  // 禁用代理，代理仅用于 URL 重定向解析
        });
        let content = response.data.choices[0].message.content;

        // 尝试解析并替换 Vertex 代理 URL
        try {
            const metadata = response.data.choices[0].message?.grounding_metadata || response.data.choices[0]?.grounding_metadata;

            // 1. 提取正文中所有可能的 Vertex 重定向 URL (包括没有协议头的)
            // 修复：[a-zA-Z0-9_=-] 中的 _=- 会被解释为无效范围，改为 [\w\-=]+
            const vertexUrlRegex = /(?:https?:\/\/)?vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[\w\-=]+/g;
            const foundUrls = content.match(vertexUrlRegex) || [];

            // 2. 提取 grounding_metadata 中的 URL
            const metadataUrls = (metadata && metadata.grounding_chunks)
                ? metadata.grounding_chunks.filter(chunk => chunk.web).map(chunk => chunk.web.uri)
                : [];

            // 合并并去重
            const allVertexUrls = [...new Set([...foundUrls, ...metadataUrls])];
            const urlMap = new Map();

            // 并发解析所有发现的 URL
            if (allVertexUrls.length > 0) {
                await Promise.all(allVertexUrls.map(async (vUrl) => {
                    const realUrl = await resolveRedirect(vUrl, signal);
                    if (realUrl !== vUrl) {
                        urlMap.set(vUrl, realUrl);
                    }
                }));

                // 3. 替换正文中的所有匹配项
                for (const [original, resolved] of urlMap.entries()) {
                    content = content.split(original).join(resolved);
                }
            }

            // 4. 构建引证来源列表 (仅在要求 showURL 时使用 metadata)
            if (showURL && metadata && metadata.grounding_chunks) {
                const citations = metadata.grounding_chunks
                    .map((chunk, index) => {
                        if (chunk.web) {
                            const realUrl = urlMap.get(chunk.web.uri) || chunk.web.uri;
                            return `[cite: ${index + 1}] ${chunk.web.title}: ${realUrl}`;
                        }
                        return null;
                    })
                    .filter(c => c !== null);

                if (citations.length > 0) {
                    content += `\n\n**API 自动引证来源 (已解析真实URL):**\n${citations.join('\n')}`;
                }
            }
        } catch (metaError) {
            log(`解析引证元数据/重定向URL时出错: ${metaError.message}`);
        }

        return content;
    } catch (error) {
        const statusCode = error.response?.status || 'N/A';
        let errorDetail = error.message;
        if (error.response?.data) {
            // 兼容流式/对象/字符串等多种响应格式，尽量把 API 返回的真实错误体打出来
            try {
                if (typeof error.response.data === 'string') {
                    errorDetail = error.response.data.substring(0, 1000);
                } else if (Buffer.isBuffer(error.response.data)) {
                    errorDetail = error.response.data.toString('utf8').substring(0, 1000);
                } else {
                    errorDetail = JSON.stringify(error.response.data).substring(0, 1000);
                }
            } catch (e) {
                errorDetail = `${error.message} (响应体序列化失败: ${e.message})`;
            }
        }
        log(`关键词 "${keyword}" 搜索失败 (HTTP ${statusCode}): ${errorDetail}`);
        return `[搜索失败] 关键词: ${keyword}。错误原因: HTTP ${statusCode} - ${errorDetail}`;
    }
};

// --- 3. 主逻辑 ---
/**
 * Grok 模式 (内置搜索，需流式返回)
 */
/**
 * Grok 模式 (内置搜索，单次请求处理所有关键词)
 */
const callGrokOnce = async (topic, keywordList, deadline, attempt) => {
    const systemPrompt = `你是一个具备实时联网搜索能力的顶级 AI 助手。
你的任务是针对用户提供的【检索目标主题】和一系列【检索关键词】，利用你的内置搜索能力获取最新信息并进行深度总结。
请针对每个关键词进行搜索，并最终产出一份结构化、全景式的研究报告。`;

    const userMessage = `【检索目标主题】：${topic}
【检索关键词列表】：
${keywordList.map((kw, i) => `${i + 1}. ${kw}`).join('\n')}

请针对上述关键词执行联网搜索，并结合研究主题给出深度总结。`;

    const payload = {
        model: GROK_MODEL || "grok-4.20-beta",
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage }
        ],
        stream: true,
        max_tokens: TOKENS
    };

    const remaining = getRemainingMs(deadline);
    if (remaining <= 0) {
        throw new Error('Grok 请求启动前已到达插件安全截止时间');
    }

    const controller = new AbortController();
    let deadlineTimer = null;

    try {
        log(`[Grok] 第 ${attempt} 次尝试执行全量搜索 (关键词数量: ${keywordList.length})，剩余安全时间 ${remaining}ms...`);
        const response = await axios.post(API_URL, payload, {
            headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            responseType: 'stream',
            timeout: remaining,
            signal: controller.signal,
            proxy: false  // 禁用代理，代理仅用于 URL 重定向解析
        });

        return await new Promise((resolve, reject) => {
            let fullContent = '';
            let settled = false;

            const finish = (content, truncated = false) => {
                if (settled) return;
                settled = true;
                if (deadlineTimer) clearTimeout(deadlineTimer);
                try {
                    response.data.destroy();
                } catch (e) { }
                const cleanedContent = cleanGrokContent(content);
                if (truncated) {
                    const suffix = cleanedContent
                        ? '\n\n[提示] 已到达插件安全截止时间，Grok 流式输出已截断，以上为已收到内容。'
                        : '[提示] 已到达插件安全截止时间，但 Grok 尚未返回有效正文。';
                    resolve(`${cleanedContent}${suffix}`);
                    return;
                }
                resolve(cleanedContent);
            };

            const fail = (err) => {
                if (settled) return;
                settled = true;
                if (deadlineTimer) clearTimeout(deadlineTimer);
                reject(err);
            };

            deadlineTimer = setTimeout(() => {
                log(`[Grok] 到达安全截止时间，截断流式输出并返回已收到内容`);
                controller.abort();
                finish(fullContent, true);
            }, Math.max(1, getRemainingMs(deadline)));

            response.data.on('data', chunk => {
                const lines = chunk.toString().split('\n').filter(line => line.trim() !== '');
                for (const line of lines) {
                    if (line.startsWith('data: ')) {
                        const dataStr = line.slice(6);
                        if (dataStr === '[DONE]') continue;
                        try {
                            const json = JSON.parse(dataStr);
                            const content = json.choices[0]?.delta?.content || '';
                            fullContent += content;
                        } catch (e) { }
                    }
                }
            });

            response.data.on('end', () => finish(fullContent, false));
            response.data.on('error', err => {
                if (settled && (err.code === 'ERR_CANCELED' || err.message === 'canceled')) return;
                fail(err);
            });
        });
    } catch (error) {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        controller.abort();
        throw error;
    }
};

const callGrokMode = async (topic, keywordList, deadline) => {
    let lastError = null;

    for (let attempt = 1; attempt <= GROK_MAX_RETRIES; attempt++) {
        try {
            const result = await callGrokOnce(topic, keywordList, deadline, attempt);
            if (result && result.trim()) {
                return result;
            }

            lastError = new Error('Grok 空响应');
            if (attempt >= GROK_MAX_RETRIES) break;
        } catch (error) {
            lastError = error;
            if (!isGrokRetryableError(error) || attempt >= GROK_MAX_RETRIES) {
                break;
            }
        }

        const delayMs = Math.min(GROK_BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1), 10000);
        const remaining = getRemainingMs(deadline);
        if (remaining <= delayMs + 1000) {
            log(`[Grok] 剩余安全时间不足以继续退避重试，停止重试`);
            break;
        }

        log(`[Grok] 检测到可重试错误/空响应，${delayMs}ms 后进行第 ${attempt + 1} 次尝试。原因: ${lastError.message}`);
        await sleep(delayMs);
    }

    const message = lastError?.response?.status
        ? `HTTP ${lastError.response.status}: ${lastError.message}`
        : (lastError?.message || '未知错误');
    log(`[Grok] 全量搜索失败: ${message}`);
    return `[Grok 搜索失败] 错误原因: ${message}`;
};

/**
 * 从逗号分隔的 key 列表中随机选取一个
 */
const pickRandomKey = (keyStr) => {
    if (!keyStr) return null;
    if (keyStr.includes(',')) {
        const keys = keyStr.split(',').map(k => k.trim()).filter(k => k);
        return keys.length > 0 ? keys[Math.floor(Math.random() * keys.length)] : null;
    }
    return keyStr.trim();
};

const TAVILY_SHARED_CONFIG_KEYS = [
    'TAVILY_PROXY',
    'TAVILY_HTTPS_PROXY',
    'TAVILY_HTTP_PROXY',
    'TAVILY_USE_SYSTEM_PROXY',
    'TAVILY_API_BASE_URL',
    'TAVILY_TIMEOUT_MS',
    'TAVILY_PROXY_TIMEOUT_MS',
    'TAVILY_MAX_RETRIES',
];

const isPlaceholderTavilyKey = (val) => {
    const trimmed = String(val || '').trim();
    if (!trimmed) return true;
    return trimmed === 'tvly-YourTavilyKeyHere' || /^YOUR_TAVILY_KEY/i.test(trimmed);
};

const readEnvFileAsync = async (filePath) => {
    if (!filePath) return {};
    try {
        const content = await fs.readFile(filePath, 'utf8');
        return dotenv.parse(content);
    } catch (e) {
        if (e.code !== 'ENOENT') {
            log(`读取配置文件失败 (${filePath}): ${e.message}`);
        }
        return {};
    }
};

/**
 * 解析 Tavily 模式生效配置：
 * TavilyKey 优先级（非空且非占位符）：
 *   1. VSearch 插件目录 Plugin/VSearch/config.env
 *   2. TavilySearch 插件目录 Plugin/TavilySearch/config.env
 *   3. 后端根目录 VCPToolBox/config.env
 *   4. process.env.TavilyKey（无磁盘文件兜底）
 * 其余 TAVILY_* 代理与容错参数同步按上述三层目录合并。
 */
const resolveTavilyRuntimeConfig = async (options = {}) => {
    const vPath = options.vsearchConfigPath ?? configPath;
    const tPath = options.tavilyPluginConfigPath ?? tavilyPluginConfigPath;
    const rPath = options.rootConfigPath ?? rootConfigPath;
    const baseEnv = options.env ?? process.env;

    const [vEnv, tEnv, rEnv] = await Promise.all([
        readEnvFileAsync(vPath),
        readEnvFileAsync(tPath),
        readEnvFileAsync(rPath),
    ]);

    let tavilyKey = '';
    let keySource = 'none';
    const candidates = [
        ['VSearch/config.env', vEnv.TavilyKey],
        ['TavilySearch/config.env', tEnv.TavilyKey],
        ['root/config.env', rEnv.TavilyKey],
        ['process.env', baseEnv.TavilyKey],
    ];
    for (const [source, val] of candidates) {
        if (!isPlaceholderTavilyKey(val)) {
            tavilyKey = String(val).trim();
            keySource = source;
            break;
        }
    }

    const mergedEnv = { ...baseEnv, TavilyKey: tavilyKey };
    for (const key of TAVILY_SHARED_CONFIG_KEYS) {
        const picks = [vEnv[key], tEnv[key], rEnv[key], baseEnv[key]];
        for (const val of picks) {
            if (val !== undefined && val !== null && String(val).trim() !== '') {
                mergedEnv[key] = String(val).trim();
                break;
            }
        }
    }

    return { tavilyKey, keySource, env: mergedEnv };
};

/**
 * 执行单次 Tavily 搜索（优先复用 TavilySearch 韧性引擎：原生 fetch + 代理回退直连 + 断流重试 + 多 Key 洗牌轮换）
 */
const callTavilySearch = async (query, tavilyKeyStr, tavilyConfigEnv = {}, runtimeOverrides = {}) => {
    const keys = tavilySearchEngine?.parseApiKeys
        ? tavilySearchEngine.parseApiKeys(tavilyKeyStr)
        : (tavilyKeyStr ? String(tavilyKeyStr).split(',').map(k => k.trim()).filter(Boolean) : []);

    if (keys.length === 0) {
        throw new Error('TavilyKey 未配置，请在 Plugin/VSearch/config.env、Plugin/TavilySearch/config.env 或根目录 config.env 中设置 TavilyKey。');
    }

    let response;
    if (tavilySearchEngine && typeof tavilySearchEngine.searchSingleQueryWithResilience === 'function') {
        const baseUrl = (tavilyConfigEnv.TAVILY_API_BASE_URL || tavilySearchEngine.DEFAULT_API_BASE_URL || 'https://api.tavily.com').replace(/\/+$/, '');
        const endpoint = `${baseUrl}/search`;
        const proxyUrl = tavilySearchEngine.resolveProxyUrl ? tavilySearchEngine.resolveProxyUrl(tavilyConfigEnv) : '';
        const createdDispatcher = runtimeOverrides.dispatcher !== undefined
            ? null
            : (tavilySearchEngine.createProxyDispatcher ? tavilySearchEngine.createProxyDispatcher(proxyUrl) : null);
        const dispatcher = runtimeOverrides.dispatcher !== undefined ? runtimeOverrides.dispatcher : createdDispatcher;

        const directTimeoutMs = runtimeOverrides.directTimeoutMs
            ?? (tavilySearchEngine.parseBoundedIntEnv
                ? tavilySearchEngine.parseBoundedIntEnv(tavilyConfigEnv.TAVILY_TIMEOUT_MS, 45000, 1000, 170000)
                : 45000);
        const proxyTimeoutMs = runtimeOverrides.proxyTimeoutMs
            ?? (tavilySearchEngine.parseBoundedIntEnv
                ? tavilySearchEngine.parseBoundedIntEnv(tavilyConfigEnv.TAVILY_PROXY_TIMEOUT_MS, 20000, 1000, 120000)
                : 20000);
        const maxRetries = runtimeOverrides.maxRetries
            ?? (tavilySearchEngine.parseBoundedIntEnv
                ? tavilySearchEngine.parseBoundedIntEnv(tavilyConfigEnv.TAVILY_MAX_RETRIES, 2, 0, 5)
                : 2);

        try {
            response = await tavilySearchEngine.searchSingleQueryWithResilience(
                query,
                {
                    search_depth: 'advanced',
                    topic: 'general',
                    max_results: 10,
                    include_images: false,
                    include_image_descriptions: false,
                },
                {
                    endpoint,
                    keys,
                    dispatcher,
                    directTimeoutMs,
                    proxyTimeoutMs,
                    maxRetries,
                    retryBaseDelayMs: runtimeOverrides.retryBaseDelayMs ?? tavilySearchEngine.DEFAULT_RETRY_BASE_DELAY_MS ?? 400,
                    fetchImpl: runtimeOverrides.fetchImpl || fetch,
                }
            );
        } finally {
            if (createdDispatcher && typeof createdDispatcher.close === 'function') {
                await createdDispatcher.close().catch(() => {});
            }
        }
    } else {
        const apiKey = pickRandomKey(tavilyKeyStr);
        const tvly = tavily({ apiKey });
        response = await tvly.search(query, {
            search_depth: 'advanced',
            topic: 'general',
            max_results: 10,
            include_answer: false,
            include_images: false,
        });
    }

    // 转换为 Markdown 格式
    let markdown = '';
    if (response.results && response.results.length > 0) {
        response.results.forEach((item, index) => {
            markdown += `${index + 1}. **[${item.title}](${item.url})**\n`;
            if (item.content) {
                markdown += `   ${item.content}\n\n`;
            }
        });
    } else {
        markdown = '未找到相关搜索结果。\n';
    }
    return markdown;
};

/**
 * Tavily 模式 (并发搜索 + 单次整体总结)
 */
const callTavilyMode = async (topic, keywordList, tavilyKeyStr, tavilyConfigEnv = {}) => {
    // === 阶段1: 并发搜索 ===
    let combinedResults = '';
    const keysForSanitize = tavilySearchEngine?.parseApiKeys ? tavilySearchEngine.parseApiKeys(tavilyKeyStr) : [];
    try {
        log(`[Tavily] 阶段1/2: 正在并发获取 ${keywordList.length} 个关键词的搜索结果 (Tavily API)...`);

        const searchPromises = keywordList.map(async (kw) => {
            try {
                const result = await callTavilySearch(kw, tavilyKeyStr, tavilyConfigEnv);
                log(`[Tavily] 关键词 "${kw}" 搜索成功`);
                return `### 关键词: ${kw}\n${result}`;
            } catch (e) {
                const safeErr = tavilySearchEngine?.sanitizeErrorText
                    ? tavilySearchEngine.sanitizeErrorText(e.message, keysForSanitize)
                    : e.message;
                log(`[Tavily] 关键词 "${kw}" 搜索失败: ${safeErr}`);
                return `### 关键词: ${kw}\n[搜索失败]: ${safeErr}\n`;
            }
        });

        const allSearchResults = await Promise.all(searchPromises);
        combinedResults = allSearchResults.join('\n---\n');
        log(`[Tavily] 阶段1/2 完成: 搜索结果总长度 ${combinedResults.length} 字符`);
    } catch (searchError) {
        log(`[Tavily] 阶段1 搜索整体失败: ${searchError.message}`);
        return `[Tavily 搜索阶段失败] 错误原因: ${searchError.message}`;
    }

    // === 阶段2: 模型总结 ===
    const summaryKey = SUMMARY_KEY || API_KEY;
    const summaryUrl = SUMMARY_URL || API_URL;
    const summaryModel = SUMMARY_MODEL || TAVILY_MODEL || "claude-sonnet-4-6";

    if (!summaryKey || !summaryUrl) {
        log(`[Tavily] 未配置总结用 LLM API（SummaryKey/SummaryUrl 或 VSearchKey/VSearchUrl），跳过总结阶段，直接返回原始结果`);
        return combinedResults;
    }

    try {
        log(`[Tavily] 阶段2/2: 正在使用 ${summaryModel} 通过 ${summaryUrl} 进行全量总结...`);
        const summaryPayload = {
            model: summaryModel,
            messages: [
                {
                    role: 'system',
                    content: `你是一个顶级信息整合专家。你会收到一份关于多个关键词的原始搜索结果汇总。\n你的任务是结合【研究主题：${topic}】，将这些零散的信息提炼成一份高质量、结构化、具有深度洞察的研究报告。\n请保留重要的 URL 链接，并确保报告逻辑严密。`
                },
                { role: 'user', content: `原始搜索结果汇总如下：\n\n${combinedResults}` }
            ],
            max_tokens: TOKENS
        };

        const summaryAxiosConfig = {
            headers: { 'Authorization': `Bearer ${summaryKey}`, 'Content-Type': 'application/json' },
            timeout: 180000,
            proxy: false  // 显式禁用代理，避免环境变量残留干扰
        };

        const summaryResponse = await axios.post(summaryUrl, summaryPayload, summaryAxiosConfig);

        log(`[Tavily] 阶段2/2 完成: 总结成功`);
        return summaryResponse.data.choices[0].message.content;
    } catch (summaryError) {
        const statusCode = summaryError.response?.status || 'N/A';
        const errorDetail = summaryError.response?.data ? JSON.stringify(summaryError.response.data).substring(0, 500) : summaryError.message;
        log(`[Tavily] 阶段2 总结失败 (HTTP ${statusCode}): ${errorDetail}`);

        // 总结失败时，回退返回原始搜索结果而不是完全失败
        return `[总结阶段失败 (HTTP ${statusCode}): ${summaryError.message}]\n\n**以下为原始搜索结果（未经整合）：**\n\n${combinedResults}`;
    }
};

/**
 * 单次调用 Kimi Search API
 */
const callKimiSearch = async (query, apiKey, baseUrl, maxResults, includeContent) => {
    const url = baseUrl.endsWith('/search') ? baseUrl : `${baseUrl.replace(/\/$/, '')}/search`;
    try {
        log(`[KimiSearch] 正在搜索: "${query}"...`);
        const response = await axios.post(url, {
            text_query: query,
            limit: maxResults,
            enable_page_crawling: includeContent,
            timeout_seconds: 30
        }, {
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'X-Msh-Tool-Call-Id': `vsearch-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
            },
            timeout: 180000,
            proxy: false
        });

        const results = response.data.search_results || [];
        if (results.length === 0) {
            return '未找到相关搜索结果。\n';
        }

        let markdown = '';
        results.forEach((item, index) => {
            markdown += `${index + 1}. **${item.title}**\n`;
            markdown += `   URL: ${item.url}\n`;
            if (item.date) markdown += `   Date: ${item.date}\n`;
            if (item.site_name) markdown += `   Source: ${item.site_name}\n`;
            markdown += `   Summary: ${item.snippet}\n`;
            if (item.content) {
                markdown += `\n   ${item.content}\n`;
            }
            markdown += '\n';
        });
        return markdown;
    } catch (error) {
        const status = error.response?.status || 'N/A';
        log(`[KimiSearch] 搜索失败 (HTTP ${status}): ${error.message}`);
        return `[搜索失败] 错误原因: ${error.message}`;
    }
};

/**
 * KimiSearch 模式 (并发搜索 + 可选 LLM 总结)
 */
const callKimiSearchMode = async (topic, keywordList, apiKey, baseUrl, maxResults, includeContent) => {
    // === 阶段1: 并发搜索 ===
    let combinedResults = '';
    try {
        log(`[KimiSearch] 阶段1/2: 正在并发获取 ${keywordList.length} 个关键词的搜索结果...`);
        const searchPromises = keywordList.map(async (kw) => {
            const result = await callKimiSearch(kw, apiKey, baseUrl, maxResults, includeContent);
            log(`[KimiSearch] 关键词 "${kw}" 搜索完成`);
            return `### 关键词: ${kw}\n${result}`;
        });
        const allSearchResults = await Promise.all(searchPromises);
        combinedResults = allSearchResults.join('\n---\n');
        log(`[KimiSearch] 阶段1/2 完成: 搜索结果总长度 ${combinedResults.length} 字符`);
    } catch (searchError) {
        log(`[KimiSearch] 阶段1 搜索整体失败: ${searchError.message}`);
        return `[KimiSearch 搜索阶段失败] 错误原因: ${searchError.message}`;
    }

    // === 阶段2: 模型总结 (如果配置了 LLM API) ===
    const summaryKey = SUMMARY_KEY || API_KEY;
    const summaryUrl = SUMMARY_URL || API_URL;
    const summaryModel = SUMMARY_MODEL || MODEL || "claude-sonnet-4-6";

    if (!summaryKey || !summaryUrl) {
        log(`[KimiSearch] 未配置总结用 LLM API（SummaryKey/SummaryUrl 或 VSearchKey/VSearchUrl），跳过总结阶段，直接返回原始结果`);
        return combinedResults;
    }

    try {
        log(`[KimiSearch] 阶段2/2: 正在使用 ${summaryModel} 通过 ${summaryUrl} 进行全量总结...`);
        const summaryPayload = {
            model: summaryModel,
            messages: [
                {
                    role: 'system',
                    content: `你是一个顶级信息整合专家。你会收到一份关于多个关键词的原始搜索结果汇总。\n你的任务是结合【研究主题：${topic}】，将这些零散的信息提炼成一份高质量、结构化、具有深度洞察的研究报告。\n请保留重要的 URL 链接，并确保报告逻辑严密。`
                },
                { role: 'user', content: `原始搜索结果汇总如下：\n\n${combinedResults}` }
            ],
            max_tokens: TOKENS
        };

        const summaryResponse = await axios.post(summaryUrl, summaryPayload, {
            headers: { 'Authorization': `Bearer ${summaryKey}`, 'Content-Type': 'application/json' },
            timeout: 300000,
            proxy: false
        });

        log(`[KimiSearch] 阶段2/2 完成: 总结成功`);
        return summaryResponse.data.choices[0].message.content;
    } catch (summaryError) {
        const statusCode = summaryError.response?.status || 'N/A';
        const errorDetail = summaryError.response?.data ? JSON.stringify(summaryError.response.data).substring(0, 500) : summaryError.message;
        log(`[KimiSearch] 阶段2 总结失败 (HTTP ${statusCode}): ${errorDetail}`);
        return `[总结阶段失败 (HTTP ${statusCode}): ${summaryError.message}]\n\n**以下为原始搜索结果（未经整合）：**\n\n${combinedResults}`;
    }
};

async function main(request) {
    const { SearchTopic: explicitTopic, Keywords, ShowURL,
        SearchMode: requestedMode = process.env.SearchMode || 'kimisearch' } = request;
    const showURL = ShowURL === true || ShowURL === 'true';

    const hasExplicitTopic = typeof explicitTopic === 'string' && !!explicitTopic.trim();
    const query = hasExplicitTopic ? '' : Object.entries(request).find(([key, value]) =>
        key.toLowerCase() === 'query' && typeof value === 'string' && value.trim()
    )?.[1].trim();
    const SearchTopic = hasExplicitTopic ? explicitTopic : query;
    const SearchMode = query ? 'grounding' : requestedMode;
    if (!SearchTopic) {
        return sendResponse({ status: "error", error: "缺少必需参数: 请提供非空 SearchTopic 或 query。" });
    }

    // query 简写保留整条搜索内容；仅旧入口接受关键词分支。
    const keywordList = query ? [query] : typeof Keywords === 'string'
        ? Keywords.split(/[,\n，]/).map(k => k.trim()).filter(k => k.length > 0)
        : [];
    if (keywordList.length === 0) {
        keywordList.push(SearchTopic.trim());
        log(`未提供有效 Keywords，使用 SearchTopic 作为唯一搜索词`);
    }

    const { deadline } = await createDeadlineContext();
    log(`启动 VSearch [模式: ${SearchMode}]。主题: "${SearchTopic}"，关键词数量: ${keywordList.length}`);

    // AI 友好型返回：将报告文本包裹进 content 数组的 type:'text' 元素，规避 JSON 转义地狱
    const buildAiFriendlyResult = (reportText) => ({
        content: [
            { type: 'text', text: reportText }
        ]
    });

    if (SearchMode === 'grok') {
        // Grok 模式：单次请求处理所有关键词，安全截止前截断流式输出，并对 503/空响应做指数退避重试
        const result = await callGrokMode(SearchTopic, keywordList, deadline);
        const reportText = `## VSearch 检索报告 [模式: Grok]\n\n**研究主题**: ${SearchTopic}\n\n${result}`;
        return sendResponse({ status: "success", result: buildAiFriendlyResult(reportText) });
    }

    if (SearchMode === 'tavily') {
        // Tavily 模式：按 VSearch/config.env > TavilySearch/config.env > 后端根目录 config.env 解析配置
        const tavilyCfg = await resolveTavilyRuntimeConfig();
        if (!tavilyCfg.tavilyKey) {
            return sendResponse({
                status: "error",
                error: "Tavily 模式未找到有效 TavilyKey，请在 Plugin/VSearch/config.env、Plugin/TavilySearch/config.env 或后端根目录 config.env 中配置 TavilyKey。"
            });
        }
        log(`[Tavily] 已从 ${tavilyCfg.keySource} 加载 TavilyKey`);
        const result = await callTavilyMode(SearchTopic, keywordList, tavilyCfg.tavilyKey, tavilyCfg.env);
        const reportText = `## VSearch 检索报告 [模式: Tavily]\n\n**研究主题**: ${SearchTopic}\n\n${result}`;
        return sendResponse({ status: "success", result: buildAiFriendlyResult(reportText) });
    }

    if (SearchMode === 'kimisearch') {
        // KimiSearch 模式：调用 Kimi Search API
        if (!KIMI_SEARCH_KEY) {
            return sendResponse({ status: "error", error: "KimiSearch 模式需要在 config.env 中配置 KimiSearchKey。" });
        }
        if (!KIMI_SEARCH_URL) {
            return sendResponse({ status: "error", error: "KimiSearch 模式需要在 config.env 中配置 KimiSearchUrl。" });
        }
        const result = await callKimiSearchMode(SearchTopic, keywordList, KIMI_SEARCH_KEY, KIMI_SEARCH_URL, KIMI_MAX_RESULTS, KIMI_INCLUDE_CONTENT);
        const reportText = `## VSearch 检索报告 [模式: KimiSearch]\n\n**研究主题**: ${SearchTopic}\n\n${result}`;
        return sendResponse({ status: "success", result: buildAiFriendlyResult(reportText) });
    }

    // Grounding 模式：并发分批执行；到达安全截止时间时，抛弃未返回搜索，直接返回已完成结果
    let allResults = [];
    let timedOut = false;
    for (let i = 0; i < keywordList.length; i += CONCURRENCY) {
        if (getRemainingMs(deadline) <= 0) {
            timedOut = true;
            log(`[Grounding] 到达安全截止时间，停止启动后续批次`);
            break;
        }

        const chunk = keywordList.slice(i, i + CONCURRENCY);
        const settledResults = [];
        const controllers = chunk.map(() => new AbortController());

        const promises = chunk.map((kw, idx) => callGroundingMode(SearchTopic, kw, showURL, deadline, controllers[idx].signal)
            .then(result => {
                settledResults[idx] = { keyword: kw, result };
            })
            .catch(error => {
                settledResults[idx] = { keyword: kw, result: `[搜索失败] 关键词: ${kw}。错误原因: ${error.message}` };
            }));

        await withDeadline(
            Promise.allSettled(promises),
            deadline,
            () => {
                timedOut = true;
                controllers.forEach(controller => controller.abort());
                log(`[Grounding] 当前批次到达安全截止时间，抛弃未完成搜索并返回已完成结果`);
                return null;
            }
        );

        settledResults.forEach(item => {
            if (item) {
                allResults.push(`### 关键词: ${item.keyword}\n${item.result}\n\n---\n\n`);
            }
        });

        if (timedOut) break;
    }

    const timeoutNotice = timedOut
        ? `\n\n> [提示] 已到达插件安全截止时间，未完成的 Grounding 搜索已被抛弃；以下为截止前已完成的结果。\n\n`
        : '\n\n';
    const finalOutput = `## VSearch 检索报告 [模式: Grounding]\n\n**研究主题**: ${SearchTopic}${timeoutNotice}${allResults.join('') || '[提示] 安全截止前没有搜索任务完成。'}`;
    sendResponse({ status: "success", result: buildAiFriendlyResult(finalOutput) });
}

// 插件入口 (stdio)
if (require.main === module) {
    let inputData = '';
    process.stdin.on('data', chunk => { inputData += chunk; });
    process.stdin.on('end', () => {
        try {
            if (!inputData) {
                throw new Error("未从 stdin 接收到任何数据。");
            }
            const request = JSON.parse(inputData);
            main(request);
        } catch (e) {
            log(`解析输入JSON时出错: ${e.message}`);
            sendResponse({ status: "error", error: "无法解析来自主服务的输入参数。" });
        }
    });
}

module.exports = {
    pickRandomKey,
    isPlaceholderTavilyKey,
    resolveTavilyRuntimeConfig,
    callTavilySearch,
    callTavilyMode,
};