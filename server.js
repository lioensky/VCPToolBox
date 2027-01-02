// server.js
const trust = require('./modules/trustRuntime');
const { acceptsCallbackToken } = require('./modules/pluginCallbackCredential');
const { createLocalHumanTool } = require('./modules/localHumanTool');
const { getSharedWorkflowEngine } = require('./modules/workflowEngine');
const { once } = require('node:events');
trust.bootstrapTrust(__dirname);
trust.initTcrAssetKey();
const { isTcrAssetRequestPath, createSignedAssetRouter } = require('./modules/tcrAssetRoutes');
const express = require('express');
const { PAYLOAD_LIMIT_BYTES } = require('./modules/payloadLimits');
const schedule = require('node-schedule');
const lunarCalendar = require('chinese-lunar-calendar');
const dayjs = require('dayjs');
const timezone = require('dayjs/plugin/timezone');
const utc = require('dayjs/plugin/utc');
dayjs.extend(utc);
dayjs.extend(timezone);

const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai';
const fs = require('fs').promises; // fs.promises for async operations
const path = require('path');
const { taskPath, writeJson, createCallbackHandler } = require('./modules/asyncResultStore');
const { Writable } = require('stream');
const fsSync = require('fs'); // Renamed to fsSync for clarity with fs.promises

// 🌟 核心修复：彻底解放 Node.js 默认的全局连接池限制，防止底层网络排队导致 AdminPanel 死锁
const http = require('http');
const https = require('https');
http.globalAgent.maxSockets = 10000;
https.globalAgent.maxSockets = 10000;

// 初始化日志记录器
const logger = require('./modules/logger.js');
logger.initializeServerLogger();
logger.overrideConsole();

// Agent 目录路径初始化（同步，在模块加载时解析）
let AGENT_DIR;

function resolveAgentDir() {
    const configPath = process.env.AGENT_DIR_PATH;

    if (!configPath || typeof configPath !== 'string' || configPath.trim() === '') {
        return path.join(__dirname, 'Agent');
    }

    const normalizedPath = path.normalize(configPath.trim());
    const absolutePath = path.isAbsolute(normalizedPath)
        ? normalizedPath
        : path.resolve(__dirname, normalizedPath);

    return absolutePath;
}

AGENT_DIR = resolveAgentDir();

// 确保目录存在（异步，在服务器启动时调用）
async function ensureAgentDirectory() {
    try {
        await fs.mkdir(AGENT_DIR, { recursive: true });
        console.log(`[Server] Agent directory: ${AGENT_DIR}`);
    } catch (error) {
        if (error.code !== 'EEXIST') {
            console.error(`[Server] Failed to create Agent directory: ${AGENT_DIR}`);

            if (error.code === 'EACCES' || error.code === 'EPERM') {
                console.error('[Server] Error: Permission denied');
            } else if (error.code === 'ENOENT') {
                console.error('[Server] Error: Parent directory does not exist');
            } else if (error.code === 'ENOSPC') {
                console.error('[Server] Error: No space left on device');
            } else if (error.code === 'ENAMETOOLONG') {
                console.error('[Server] Error: Path is too long');
            }

            process.exit(1);
        }
    }
}

// TVStxt 目录路径初始化
let TVS_DIR;

function resolveTvsDir() {
    const configPath = process.env.TVSTXT_DIR_PATH;

    if (!configPath || typeof configPath !== 'string' || configPath.trim() === '') {
        return path.join(__dirname, 'TVStxt');
    }

    const normalizedPath = path.normalize(configPath.trim());
    const absolutePath = path.isAbsolute(normalizedPath)
        ? normalizedPath
        : path.resolve(__dirname, normalizedPath);

    return absolutePath;
}

TVS_DIR = resolveTvsDir();

// 确保 TVStxt 目录存在
async function ensureTvsDirectory() {
    try {
        await fs.mkdir(TVS_DIR, { recursive: true });
        console.log(`[Server] TVStxt directory: ${TVS_DIR}`);
    } catch (error) {
        if (error.code !== 'EEXIST') {
            console.error(`[Server] Failed to create TVStxt directory: ${TVS_DIR}`);
        }
    }
}

const crypto = require('crypto');
const agentManager = require('./modules/agentManager.js'); // 新增：Agent管理器
const tvsManager = require('./modules/tvsManager.js'); // 新增：TVS管理器
const toolboxManager = require('./modules/toolboxManager.js');
const dynamicToolRegistry = require('./modules/dynamicToolRegistry.js');
const messageProcessor = require('./modules/messageProcessor.js');
const knowledgeBaseManager = require('./KnowledgeBaseManager.js'); // 新增：引入统一知识库管理器
const tdbKnowledgeManager = require('./modules/nativeColdKnowledge');
const pluginManager = require('./Plugin.js');
const sarPromptManager = require('./modules/sarPromptManager.js');
const taskScheduler = require('./routes/taskScheduler.js');
const webSocketServer = require('./WebSocketServer.js'); // 新增 WebSocketServer 引入
const FileFetcherServer = require('./FileFetcherServer.js'); // 引入新的 FileFetcherServer 模块
const vcpInfoHandler = require('./vcpInfoHandler.js'); // 引入新的 VCP 信息处理器
const toolCallRecordStore = require('./modules/toolCallRecordStore.js'); // 工具调用记录独立 SQLite 存储
const basicAuth = require('basic-auth');
const cors = require('cors'); // 引入 cors 模块

const BLACKLIST_FILE = path.join(__dirname, 'ip_blacklist.json');

let ipBlacklist = [];


const loginAttempts = new Map();
const tempBlocks = new Map();
const noCredentialAccess = new Map(); // 无凭据访问计数（防DDoS探测）
const MAX_LOGIN_ATTEMPTS = 5; // 15分钟内最多尝试5次（错误凭据）
const MAX_NO_CREDENTIAL_REQUESTS = 100; // 15分钟内无凭据访问上限（防DDoS探测）
const LOGIN_ATTEMPT_WINDOW = 15 * 60 * 1000; // 15分钟的窗口
const TEMP_BLOCK_DURATION = 30 * 60 * 1000; // 封禁30分钟（错误凭据触发）
const NO_CREDENTIAL_BLOCK_DURATION = 15 * 60 * 1000; // 封禁15分钟（无凭据DDoS触发）

const ChatCompletionHandler = require('./modules/chatCompletionHandler.js');


const activeRequests = new Map(); // 新增：用于存储活动中的请求，以便中止

const SERVER_LIFECYCLE = Object.freeze({
    STARTING: 'STARTING',
    RUNNING: 'RUNNING',
    DRAINING: 'DRAINING',
    SHUTTING_DOWN: 'SHUTTING_DOWN',
    EXITING: 'EXITING'
});

let serverLifecycleState = SERVER_LIFECYCLE.STARTING;
const bootResources = new Set();
let shutdownPromise = null;
let shutdownStartedAt = null;
let shutdownReason = null;
let lastShutdownExitCode = 0;
let forceShutdownTimer = null;
const trackedSockets = new Set();
const activeHttpRequests = new Set();

function getServerLifecycleStatus() {
    return {
        state: serverLifecycleState,
        reason: shutdownReason,
        startedAt: shutdownStartedAt,
        uptimeMsInState: shutdownStartedAt ? Date.now() - shutdownStartedAt : 0,
        activeRequestCount: activeRequests.size
    };
}

function isServerDraining() {
    return serverLifecycleState !== SERVER_LIFECYCLE.RUNNING;
}

function buildDrainingResponse(req) {
    const lifecycleStatus = getServerLifecycleStatus();
    const isStreamRequest = req?.body?.stream === true;
    const message = '服务正在重启/关闭中，暂时不再接受新的请求。';

    if (isStreamRequest) {
        return {
            type: 'stream',
            status: 200,
            headers: {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive'
            },
            body: {
                id: `chatcmpl-draining-${Date.now()}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: req?.body?.model || 'unknown',
                choices: [{
                    index: 0,
                    delta: { content: message },
                    finish_reason: 'stop'
                }],
                lifecycle: lifecycleStatus
            }
        };
    }

    return {
        type: 'json',
        status: 503,
        body: {
            error: 'Service Unavailable',
            message,
            lifecycle: lifecycleStatus
        }
    };
}

function sendDrainingResponse(req, res) {
    const payload = buildDrainingResponse(req);

    if (payload.type === 'stream') {
        if (!res.headersSent) {
            res.status(payload.status);
            Object.entries(payload.headers).forEach(([key, value]) => res.setHeader(key, value));
        }
        res.write(`data: ${JSON.stringify(payload.body)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
    }

    if (!res.headersSent) {
        res.status(payload.status).json(payload.body);
    } else if (!res.writableEnded) {
        res.end();
    }
}

function destroyIdleSockets() {
    let destroyedCount = 0;
    for (const socket of trackedSockets) {
        try {
            const hasActiveRequest = activeHttpRequests.has(socket);
            if (!hasActiveRequest && !socket.destroyed) {
                socket.destroy();
                destroyedCount++;
            }
        } catch (error) {
            console.error('[Server] Failed to destroy idle socket:', error.message);
        }
    }
    console.log(`[Server] Destroyed ${destroyedCount} idle socket(s).`);
}

// Keep this listener until process exit, including storage teardown.
async function bindMainPort(app, port, stopping) {
    const listener = http.createServer(app);
    for (let attempt = 0; ; attempt++) {
        try {
            await new Promise((resolve, reject) => {
                const failed = err => { listener.off('listening', ready); reject(err); };
                const ready = () => { listener.off('error', failed); resolve(); };
                listener.once('error', failed).once('listening', ready);
                listener.listen(port);
            });
            return listener;
        } catch (err) {
            if (err.code !== 'EADDRINUSE' || attempt >= 4 || stopping()) throw err;
            await new Promise(resolve => setTimeout(resolve, 250));
            if (stopping()) throw err;
        }
    }
}

async function waitForActiveRequestsToDrain(timeoutMs = 30000) {
    const start = Date.now();

    while (activeRequests.size > 0 && (Date.now() - start) < timeoutMs) {
        console.log(`[Shutdown] Waiting for ${activeRequests.size} active request(s) to finish...`);
        await new Promise(resolve => setTimeout(resolve, 500));
    }

    return activeRequests.size === 0;
}

async function abortAllActiveRequests(reason = '服务器正在关闭') {
    console.log(`[Shutdown] Aborting ${activeRequests.size} active request(s)...`);

    for (const [id, context] of activeRequests.entries()) {
        try {
            if (!context.aborted) {
                context.aborted = true;
            }

            if (context.abortController && !context.abortController.signal.aborted) {
                context.abortController.abort();
            }

            if (context.res && !context.res.writableEnded && !context.res.destroyed) {
                const isStreamRequest = context.req?.body?.stream === true;

                if (!context.res.headersSent) {
                    if (isStreamRequest) {
                        context.res.status(200);
                        context.res.setHeader('Content-Type', 'text/event-stream');
                        context.res.setHeader('Cache-Control', 'no-cache');
                        context.res.setHeader('Connection', 'keep-alive');

                        const shutdownChunk = {
                            id: `chatcmpl-shutdown-${Date.now()}`,
                            object: 'chat.completion.chunk',
                            created: Math.floor(Date.now() / 1000),
                            model: context.req?.body?.model || 'unknown',
                            choices: [{
                                index: 0,
                                delta: { content: reason },
                                finish_reason: 'stop'
                            }]
                        };

                        context.res.write(`data: ${JSON.stringify(shutdownChunk)}\n\n`);
                        context.res.write('data: [DONE]\n\n');
                        context.res.end();
                    } else {
                        context.res.status(503).json({
                            error: 'Service Unavailable',
                            message: reason
                        });
                    }
                } else if (String(context.res.getHeader('Content-Type') || '').includes('text/event-stream')) {
                    context.res.write('data: [DONE]\n\n');
                    context.res.end();
                } else {
                    context.res.end();
                }
            }
        } catch (error) {
            console.error(`[Shutdown] Failed to abort active request ${id}:`, error.message);
            try {
                if (context.res && !context.res.destroyed) {
                    context.res.destroy();
                }
            } catch (destroyError) {
                console.error(`[Shutdown] Failed to destroy response for request ${id}:`, destroyError.message);
            }
        }
    }
}

// 活跃请求（流式与非流式多轮工具循环共用）超时配置：
// ActiveRequestIdleTimeoutMs：无推进空闲超时（默认 30 分钟；上游流输出或工具循环推进时自动续期）
// ActiveRequestMaxLifetimeMs：单请求跨所有循环轮次的总寿命硬上限（默认 120 分钟；防止异常循环无限驻留）
const ACTIVE_REQUEST_IDLE_TIMEOUT_MS = Math.max(
    60 * 1000,
    parseInt(process.env.ActiveRequestIdleTimeoutMs, 10) || 30 * 60 * 1000
);
const ACTIVE_REQUEST_MAX_LIFETIME_MS = Math.max(
    ACTIVE_REQUEST_IDLE_TIMEOUT_MS,
    parseInt(process.env.ActiveRequestMaxLifetimeMs, 10) || 120 * 60 * 1000
);

// 定时清理 activeRequests 防止内存泄漏，同时兼顾长耗时多轮工具活跃续期与总寿命硬上限
setInterval(() => {
    const now = Date.now();
    for (const [id, context] of activeRequests.entries()) {
        const createdAt = context.timestamp || now;
        const lastActivityAt = context.lastActivityAt || createdAt;
        const totalElapsedMs = now - createdAt;
        const idleElapsedMs = now - lastActivityAt;
        const isMaxLifetimeExceeded = totalElapsedMs > ACTIVE_REQUEST_MAX_LIFETIME_MS;
        const isIdleTimedOut = idleElapsedMs > ACTIVE_REQUEST_IDLE_TIMEOUT_MS;

        if (isMaxLifetimeExceeded || isIdleTimedOut) {
            const reason = isMaxLifetimeExceeded
                ? `request_max_lifetime_timeout (${Math.round(totalElapsedMs / 60000)}min > ${Math.round(ACTIVE_REQUEST_MAX_LIFETIME_MS / 60000)}min)`
                : `request_idle_timeout (idle ${Math.round(idleElapsedMs / 60000)}min > ${Math.round(ACTIVE_REQUEST_IDLE_TIMEOUT_MS / 60000)}min)`;
            console.log(`[Request Cleanup] Aborting and removing timed-out request: ${id} [${reason}]`);
            context.aborted = true;
            context.abortReason = reason;
            if (context.abortController && !context.abortController.signal.aborted) {
                context.abortController.abort();
            }
            if (context.res && !context.res.writableEnded && !context.res.destroyed) {
                try {
                    if (context.res.headersSent && String(context.res.getHeader('Content-Type') || '').includes('text/event-stream')) {
                        const timeoutNotice = isMaxLifetimeExceeded
                            ? `\n\n> [!WARNING]\n> **请求总时长已达硬上限 (${Math.round(ACTIVE_REQUEST_MAX_LIFETIME_MS / 60000)} 分钟)，流已安全中止**。\n`
                            : `\n\n> [!WARNING]\n> **请求连续空闲超过 ${Math.round(ACTIVE_REQUEST_IDLE_TIMEOUT_MS / 60000)} 分钟无推进，流已安全中止**。\n`;
                        context.res.write(`data: ${JSON.stringify({
                            id: `chatcmpl-VCP-request-timeout-${now}`,
                            object: 'chat.completion.chunk',
                            created: Math.floor(now / 1000),
                            model: context.req?.body?.model || 'unknown',
                            choices: [{ index: 0, delta: { content: timeoutNotice }, finish_reason: 'stop' }]
                        })}\n\n`);
                        context.res.write('data: [DONE]\n\n');
                        context.res.end();
                    } else if (!context.res.headersSent) {
                        context.res.status(504).json({
                            error: 'Gateway Timeout',
                            message: `Request timed out: ${reason}`
                        });
                    }
                } catch {
                    try { context.res.destroy(); } catch { /* ignore */ }
                }
            }
            activeRequests.delete(id);
        }
    }
}, 60 * 1000); // 每分钟检查一次


const DEBUG_MODE = (process.env.DebugMode || "False").toLowerCase() === "true";
const CHAT_LOG_ENABLED = (process.env.CHAT_LOG_ENABLED || "false").toLowerCase() === "true";
// 只控制已通过现有 IP 映射识别的 VChat 节点的常规 POST 追踪日志，不影响鉴权与安全日志。
const LOG_VCHAT_POST_IP_ENABLED = (process.env.LOG_VCHAT_POST_IP_ENABLED || "true").trim().toLowerCase() !== "false";
const VCPToolCode = (process.env.VCPToolCode || "false").toLowerCase() === "true"; // 新增：读取VCP工具调用验证码开关
const SHOW_VCP_OUTPUT = (process.env.ShowVCP || "False").toLowerCase() === "true"; // 读取 ShowVCP 环境变量
const REASONING_TO_CONTENT_ENABLED = (process.env.ReasoningToContentEnabled || "false").toLowerCase() === "true";
const REASONING_TO_CONTENT_TAG = String(process.env.ReasoningToContentTag || "think").trim().toLowerCase() === "thinking"
    ? "thinking"
    : "think";
const REASONING_TO_CONTENT_MODELS = String(process.env.ReasoningToContentModel || "")
    .split(',')
    .map(model => model.trim().toLowerCase())
    .filter(Boolean);
const RAG_MEMO_REFRESH = (process.env.RAGMemoRefresh || "false").toLowerCase() === "true"; // 新增：传递RAG日记刷新开关
const ENABLE_ROLE_DIVIDER = (process.env.EnableRoleDivider || "false").toLowerCase() === "true"; // 新增：角色分割开关
const ENABLE_ROLE_DIVIDER_IN_LOOP = (process.env.EnableRoleDividerInLoop || "false").toLowerCase() === "true"; // 新增：循环栈角色分割开关
const ROLE_DIVIDER_SYSTEM = (process.env.RoleDividerSystem || "true").toLowerCase() === "true"; // 新增：System角色分割开关
const ROLE_DIVIDER_ASSISTANT = (process.env.RoleDividerAssistant || "true").toLowerCase() === "true"; // 新增：Assistant角色分割开关
const ROLE_DIVIDER_USER = (process.env.RoleDividerUser || "true").toLowerCase() === "true"; // 新增：User角色分割开关
const ROLE_DIVIDER_SCAN_SYSTEM = (process.env.RoleDividerScanSystem || "true").toLowerCase() === "true"; // 新增：System角色扫描开关
const ROLE_DIVIDER_SCAN_ASSISTANT = (process.env.RoleDividerScanAssistant || "true").toLowerCase() === "true"; // 新增：Assistant角色扫描开关
const ROLE_DIVIDER_SCAN_USER = (process.env.RoleDividerScanUser || "true").toLowerCase() === "true"; // 新增：User角色扫描开关
const ROLE_DIVIDER_REMOVE_DISABLED_TAGS = (process.env.RoleDividerRemoveDisabledTags || "true").toLowerCase() === "true"; // 新增：禁用标签清除开关

let ROLE_DIVIDER_IGNORE_LIST = [];
try {
    ROLE_DIVIDER_IGNORE_LIST = JSON.parse(process.env.RoleDividerIgnoreList || "[]");
} catch (e) {
    console.error("Failed to parse RoleDividerIgnoreList:", e);
}

// 新增：国产A类模型推理功能配置
let CHINA_MODEL_1 = [];
try {
    CHINA_MODEL_1 = (process.env.ChinaModel1 || "").split(',').map(m => m.trim()).filter(m => m !== "");
} catch (e) {
    console.error("Failed to parse ChinaModel1:", e);
}
const CHINA_MODEL_1_COT = (process.env.ChinaModel1Cot || "false").toLowerCase() === "true";

// 多模态配置 JSON 真相源（multimodal-config.json）：优先级高于 config.env，支持热更新
// 在初始化阶段先确保文件存在并加载内存配置；运行时由 chatCompletionHandler / image-processor 直接调用 store。
const multiModalConfigStore = require('./modules/multiModalConfigStore.js');
try {
    multiModalConfigStore.init();
    console.log('[Server] multimodal-config.json 配置真相源已加载，路径：', multiModalConfigStore.CONFIG_PATH);
} catch (multiModalInitErr) {
    console.error('[Server] 初始化 multimodal-config.json 失败：', multiModalInitErr);
}

// 纯文本模型强制翻译多模态：tag 列表，命中即无视 {{TransBase64}}/{{TransBase64+}} 占位符
// 用于配合模型动态路由（VCPModelAuto/SemanticModelRouter），避免把 base64 多模态传给纯文本模型
// 仅作为启动快照保留；运行时 chatCompletionHandler 会从 multiModalConfigStore 拉取最新值
let MULTIMODAL_FORCE_TRANSLATE_MODELS = [];
try {
    const storeTags = multiModalConfigStore.getForceTranslateModels();
    if (Array.isArray(storeTags) && storeTags.length > 0) {
        MULTIMODAL_FORCE_TRANSLATE_MODELS = storeTags;
    } else {
        MULTIMODAL_FORCE_TRANSLATE_MODELS = (process.env.MultiModalForceTranslateModels || "")
            .split(',')
            .map(tag => tag.trim().toLowerCase())
            .filter(tag => tag !== "");
    }
    if (MULTIMODAL_FORCE_TRANSLATE_MODELS.length > 0) {
        console.log(`[Server] MultiModalForceTranslateModels 启动快照已加载 ${MULTIMODAL_FORCE_TRANSLATE_MODELS.length} 个 tag: [${MULTIMODAL_FORCE_TRANSLATE_MODELS.join(', ')}]`);
    }
} catch (e) {
    console.error("Failed to parse MultiModalForceTranslateModels:", e);
}

// 新增：模型重定向功能
const ModelRedirectHandler = require('./modelRedirectHandler.js');
const modelRedirectHandler = new ModelRedirectHandler();

// 语义任务智能模型路由器
const SemanticModelRouter = require('./modules/semanticModelRouter.js');
const semanticModelRouter = new SemanticModelRouter();

// ensureDebugLogDir is now ensureDebugLogDirSync and called by initializeServerLogger
// writeDebugLog remains for specific debug purposes, it uses fs.promises.
// 优化：Debug 日志按天归档到 archive/YYYY-MM-DD/Debug/ 目录
async function writeDebugLog(filenamePrefix, data) {
    if (DEBUG_MODE) {
        const DEBUG_LOG_DIR = path.join(__dirname, 'DebugLog');
        const now = dayjs().tz(DEFAULT_TIMEZONE);
        const dateStr = now.format('YYYY-MM-DD');
        const timestamp = now.format('HHmmss_SSS');

        // 归档目录：DebugLog/archive/YYYY-MM-DD/Debug/
        const archiveDir = path.join(DEBUG_LOG_DIR, 'archive', dateStr, 'Debug');

        try {
            await fs.mkdir(archiveDir, { recursive: true });
        } catch (error) {
            console.error(`创建 Debug 归档目录失败: ${archiveDir}`, error);
        }

        const filename = `${filenamePrefix}-${timestamp}.txt`;
        const filePath = path.join(archiveDir, filename);
        try {
            await fs.writeFile(filePath, JSON.stringify(data, null, 2));
            console.log(`[DebugLog] 已记录日志: archive/${dateStr}/Debug/${filename}`);
        } catch (error) {
            console.error(`写入调试日志失败: ${filePath}`, error);
        }
    }
}

// ChatLog：在 DebugLog/chat/YYYY-MM-DD/ 下记录每次 chat 的请求体与响应（仅当 CHAT_LOG_ENABLED 时有效）
let writeChatLog;
if (CHAT_LOG_ENABLED) {
    const crypto = require('crypto');
    writeChatLog = function (requestBody, logs) {
        const now = dayjs().tz(DEFAULT_TIMEZONE);
        const dateStr = now.format('YYYY-MM-DD');
        const timeStr = now.format('HHmmss_SSS');
        const id = (requestBody && (requestBody.requestId || requestBody.messageId)) || 'no-id';
        const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
        const shortRandom = crypto.randomBytes(2).toString('hex');
        const filename = `chat-${safeId}-${timeStr}-${shortRandom}.json`;
        const chatDir = path.join(__dirname, 'DebugLog', 'chat', dateStr);
        const filePath = path.join(chatDir, filename);
        const payload = logs;
        fs.mkdir(chatDir, { recursive: true })
            .then(() => fs.writeFile(filePath, JSON.stringify(payload, null, 2)))
            .catch(e => console.error('[ChatLog] 写入失败:', e));
    };
} else {
    writeChatLog = undefined;
}

// 新增：加载IP黑名单
async function loadBlacklist() {
    try {
        await fs.access(BLACKLIST_FILE);
        const data = await fs.readFile(BLACKLIST_FILE, 'utf8');
        ipBlacklist = JSON.parse(data);
        console.log(`[Security] IP黑名单加载成功，共 ${ipBlacklist.length} 个条目。`);
    } catch (error) {
        if (error.code === 'ENOENT') {
            console.log('[Security] 未找到IP黑名单文件，将创建一个新的。');
            await saveBlacklist(); // 创建一个空的黑名单文件
        } else {
            console.error('[Security] 加载IP黑名单失败:', error);
        }
    }
}

// 新增：保存IP黑名单
async function saveBlacklist() {
    try {
        await fs.writeFile(BLACKLIST_FILE, JSON.stringify(ipBlacklist, null, 2));
    } catch (error) {
        console.error('[Security] 保存IP黑名单失败:', error);
    }
}

const detectors = [];
for (const key in process.env) {
    if (/^Detector\d+$/.test(key)) {
        const index = key.substring(8);
        const outputKey = `Detector_Output${index}`;
        if (process.env[outputKey] !== undefined) {
            detectors.push({ detector: process.env[key], output: process.env[outputKey] });
        }
    }
}
if (detectors.length > 0) console.log(`共加载了 ${detectors.length} 条系统提示词转换规则。`);
else console.log('未加载任何系统提示词转换规则。');

const superDetectors = [];
for (const key in process.env) {
    if (/^SuperDetector\d+$/.test(key)) {
        const index = key.substring(13);
        const outputKey = `SuperDetector_Output${index}`;
        if (process.env[outputKey] !== undefined) {
            superDetectors.push({ detector: process.env[key], output: process.env[outputKey] });
        }
    }
}
if (superDetectors.length > 0) console.log(`共加载了 ${superDetectors.length} 条全局上下文转换规则。`);
else console.log('未加载任何全局上下文转换规则。');


const app = express();
function lifecycleGate(req, res, next) {
    if (serverLifecycleState === SERVER_LIFECYCLE.RUNNING ||
        (serverLifecycleState === SERVER_LIFECYCLE.DRAINING && bootResources.has('ready'))) return next();
    res.set({ 'Retry-After': '3', Connection: 'close' });
    return res.status(503).json({ status: serverLifecycleState });
}
app.use(lifecycleGate);
app.set('trust proxy', true); // 新增：信任代理，以便正确解析 X-Forwarded-For 头，解决本地IP识别为127.0.0.1的问题
const globalCors = cors({ origin: '*' });
app.use((req, res, next) => {
    if (isTcrAssetRequestPath(req.path)) return next();
    return globalCors(req, res, next);
}); // 启用 CORS，允许所有来源的跨域请求，方便本地文件调试（资产双轨路由严禁放行 CORS）

// 在路由决策之前解析请求体，以便 req.body 可用
app.use(express.json({ limit: PAYLOAD_LIMIT_BYTES }));
app.use(express.urlencoded({ limit: PAYLOAD_LIMIT_BYTES, extended: true }));
app.use(express.text({ limit: PAYLOAD_LIMIT_BYTES, type: 'text/plain' }));

// 新增：IP追踪中间件
app.use((req, res, next) => {
    if (req.method === 'POST') {
        let clientIp = req.ip;
        // 标准化IPv6映射的IPv4地址 (e.g., from '::ffff:127.0.0.1' to '127.0.0.1')
        if (clientIp && clientIp.substr(0, 7) === "::ffff:") {
            clientIp = clientIp.substr(7);
        }

        const serverName = webSocketServer.findServerByIp(clientIp);
        const suppressVchatPostIpLog = !LOG_VCHAT_POST_IP_ENABLED
            && serverName === 'VCPChat-Desktop-Client-Distributed-Server';

        if (!suppressVchatPostIpLog) {
            console.log(`[IP Tracker] Received POST request from IP: ${clientIp}`);
            if (serverName) {
                console.log(`[IP Tracker] SUCCESS: Post request is from known Distributed Server: '${serverName}' (IP: ${clientIp})`);
            }
        }
    }
    next();
});


// 新增：IP黑名单中间件
app.use((req, res, next) => {
    let clientIp = req.ip;
    if (clientIp && clientIp.substr(0, 7) === "::ffff:") {
        clientIp = clientIp.substr(7);
    }

    if (clientIp && ipBlacklist.includes(clientIp)) {
        console.warn(`[Security] 已阻止来自黑名单IP ${clientIp} 的请求。`);
        return res.status(403).json({ error: 'Forbidden: Your IP address has been blocked due to suspicious activity.' });
    }
    next();
});

app.use((req, res, next) => {
    if (isServerDraining()) {
        const allowDuringShutdownPaths = new Set([
            '/admin_api/server/restart',
            '/admin_api/server/lifecycle',
            '/v1/interrupt'
        ]);
        const allowDuringShutdown =
            allowDuringShutdownPaths.has(req.path) ||
            req.path.startsWith('/plugin-callback/');

        if (!allowDuringShutdown) {
            console.warn(`[Server] Rejecting new request during ${serverLifecycleState}: ${req.method} ${req.path}`);
            return sendDrainingResponse(req, res);
        }
    }
    next();
});

// 引入并使用特殊模型路由
const specialModelRouter = require('./routes/specialModelRouter');
// Mounted after general API authentication below.

const port = process.env.PORT;
const { apiKey, apiUrl } = trust.upstream();
const serverKey = trust.apiKey();

const cachedEmojiLists = new Map();
pluginManager.cachedEmojiLists = cachedEmojiLists;

// The mount chooses the security domain; request spelling never chooses the credential.
const publicPanelAssets = new Set(['/login.html', '/VCPLogo2.png', '/favicon.ico', '/style.css', '/woff.css', '/font.woff2']);
const dashboardPaths = ['/system-monitor', '/newapi-monitor', '/server-log', '/user-auth-code', '/weather'];
function adminAuth(domain) {
    const isApi = domain === 'api';
    return async (req, res, next) => {
        if (!isApi && (req.method === 'GET' || req.method === 'HEAD') && publicPanelAssets.has(req.path)) return next();
        const pathname = req.path.toLowerCase();
        const isReadOnlyPath = isApi && dashboardPaths.some(p => pathname === p || pathname.startsWith(p + '/'));

        let clientIp = req.ip;
        if (clientIp && clientIp.substr(0, 7) === "::ffff:") {
            clientIp = clientIp.substr(7);
        }

        // 2. 检查IP是否被临时封禁（仅对非只读接口生效）
        const blockInfo = tempBlocks.get(clientIp);
        if (blockInfo && Date.now() < blockInfo.expires && !isReadOnlyPath) {
            console.warn(`[AdminAuth] Blocked login attempt from IP: ${clientIp}. Block expires at ${new Date(blockInfo.expires).toLocaleString()}.`);
            const timeLeft = Math.ceil((blockInfo.expires - Date.now()) / 1000 / 60);
            res.setHeader('Retry-After', Math.ceil((blockInfo.expires - Date.now()) / 1000)); // In seconds
            return res.status(429).json({
                error: 'Too Many Requests',
                message: `由于登录失败次数过多，您的IP已被暂时封禁。请在 ${timeLeft} 分钟后重试。`
            });
        }

        // 3. 尝试获取凭据（优先 Header，其次 Cookie）
        let credentials = basicAuth(req);

        // 如果 Header 中没有凭据，尝试从 Cookie 中读取
        if (!credentials && req.headers.cookie) {
            const cookies = req.headers.cookie.split(';').reduce((acc, cookie) => {
                const [key, value] = cookie.trim().split('=');
                acc[key] = value;
                return acc;
            }, {});

            if (cookies.admin_auth) {
                try {
                    // Cookie 存储的是 "Basic xxxx" 格式
                    const authValue = decodeURIComponent(cookies.admin_auth);
                    if (authValue.startsWith('Basic ')) {
                        const base64Credentials = authValue.substring(6);
                        const decodedCredentials = Buffer.from(base64Credentials, 'base64').toString('utf8');
                        const separator = decodedCredentials.indexOf(':');
                        const name = separator > 0 ? decodedCredentials.slice(0, separator) : '';
                        const pass = separator > 0 ? decodedCredentials.slice(separator + 1) : '';
                        if (name && pass) {
                            credentials = { name, pass };
                        }
                    }
                } catch (e) {
                    console.warn('[AdminAuth] Failed to parse auth cookie:', e.message);
                }
            }
        }

        // 4. 验证服务繁忙不代表密码错误，不参与封禁计数。
        const adminVerified = credentials ? await trust.checkAdmin(credentials.name, credentials.pass) : false;
        if (adminVerified === null) {
            return res.setHeader('Retry-After', '1').status(503).json({ error: 'Admin credential verification unavailable. Retry shortly.' });
        }
        if (adminVerified !== true) {
            // 认证失败，处理登录尝试计数
            // 🌟 关键修复：只有当用户主动提供了凭据（但凭据错误）时才计入失败次数
            // 当 credentials 为 null 时（如 cookie 过期、用户登出后面板后台轮询），
            // 不计入失败次数，避免面板挂着时 cookie 过期导致立即封禁 IP
            const isActiveLoginAttempt = !!credentials;
            if (clientIp && !isReadOnlyPath && isActiveLoginAttempt) {
                const now = Date.now();
                let attemptInfo = loginAttempts.get(clientIp) || { count: 0, firstAttempt: now };

                // 如果时间窗口已过，则重置计数
                if (now - attemptInfo.firstAttempt > LOGIN_ATTEMPT_WINDOW) {
                    attemptInfo = { count: 0, firstAttempt: now };
                }

                attemptInfo.count++;
                console.log(`[AdminAuth] Failed login attempt from IP: ${clientIp}. Count: ${attemptInfo.count}/${MAX_LOGIN_ATTEMPTS}`);

                if (attemptInfo.count >= MAX_LOGIN_ATTEMPTS) {
                    console.warn(`[AdminAuth] IP ${clientIp} has been temporarily blocked for ${TEMP_BLOCK_DURATION / 60000} minutes due to excessive failed login attempts.`);
                    tempBlocks.set(clientIp, { expires: now + TEMP_BLOCK_DURATION });
                    loginAttempts.delete(clientIp); // 封禁后清除尝试记录
                } else {
                    loginAttempts.set(clientIp, attemptInfo);
                }
            }
            // 🌟 防DDoS：无凭据访问独立计数，阈值更宽松（不影响正常 cookie 过期场景）
            else if (clientIp && !isReadOnlyPath) {
                const now = Date.now();
                let accessInfo = noCredentialAccess.get(clientIp) || { count: 0, firstAccess: now };

                if (now - accessInfo.firstAccess > LOGIN_ATTEMPT_WINDOW) {
                    accessInfo = { count: 0, firstAccess: now };
                }

                accessInfo.count++;

                if (accessInfo.count >= MAX_NO_CREDENTIAL_REQUESTS) {
                    console.warn(`[AdminAuth] IP ${clientIp} blocked for ${NO_CREDENTIAL_BLOCK_DURATION / 60000} min — excessive unauthenticated requests (${accessInfo.count}/${MAX_NO_CREDENTIAL_REQUESTS}).`);
                    tempBlocks.set(clientIp, { expires: now + NO_CREDENTIAL_BLOCK_DURATION });
                    noCredentialAccess.delete(clientIp);
                } else {
                    noCredentialAccess.set(clientIp, accessInfo);
                    if (accessInfo.count % 10 === 0) {
                        console.log(`[AdminAuth] Unauthenticated access from IP: ${clientIp}. Count: ${accessInfo.count}/${MAX_NO_CREDENTIAL_REQUESTS}`);
                    }
                }
            }

            // ========== 修改：根据请求类型决定响应方式 ==========
            // API 请求或验证端点：返回 401 JSON
            if (isApi || (req.headers.accept && req.headers.accept.includes('application/json'))) {
                // 不设置 WWW-Authenticate 头，避免触发浏览器弹窗
                return res.status(401).json({ error: 'Unauthorized' });
            }
            return res.redirect('/AdminPanel/login.html');
        }

        // 4. 认证成功
        if (clientIp) {
            loginAttempts.delete(clientIp); // 成功后清除尝试记录
        }
        if (isApi) res.locals.vcpAdminName = credentials.name;
        return next();
    };
}
const adminRoot = express.Router();
app.use('/admin_api', adminAuth('api'), adminRoot, (_req, res) => res.sendStatus(404));

// 🌟 AdminPanel 独立进程解耦：主进程不再直接提供 AdminPanel 页面
// 访问主端口的 /AdminPanel 会被重定向到 PORT+1 的独立后台进程
const ADMIN_PORT = parseInt(port) + 1;
app.use('/AdminPanel', adminAuth('panel'), (req, res) => {
    // 构建重定向 URL，保留原始路径和查询参数
    const host = req.hostname;
    const protocol = req.protocol;
    const originalPath = req.originalUrl;
    res.redirect(302, `${protocol}://${host}:${ADMIN_PORT}${originalPath}`);
});


// Image server logic is now handled by the ImageServer plugin.

app.use('/tcr-assets', createSignedAssetRouter({
    store: toolCallRecordStore,
    getHmacKey: () => trust.getTcrAssetKey()
}));


{
    const { createHash } = require('node:crypto');
    const tuning = require('./modules/memoryThreadConfig').start(__dirname);
    const { policy, concurrency, archiveDir } = tuning.get();
    const cacheNamespace = tuning.get;
    const service = require('./modules/memoryThreadBackend').createMemoryThreadBackend({
        kbm: knowledgeBaseManager, tuning,
        getRagPlugin: () => pluginManager.messagePreprocessors.get('RAGDiaryPlugin'),
        getJevClient: () => require('./modules/jevClient'),
        policy,
        concurrency
    });
        require('./modules/lightMemoInvestigation').bindInvestigation(service);
    require('./routes/memoryThreads').mountMemoryThreads(adminRoot, {
        base: '/memory/threads',
        service,
        listDiaries: () => knowledgeBaseManager.listDistinctDiaries(),
        authorize: (_req, res) => {
            const name = res.locals.vcpAdminName;
            return name ? { owner: `admin:${createHash('sha256').update(name).digest('hex')}` } : null;
        },
        archive: require('./modules/memoryThreadArchive').createMemoryThreadArchive(archiveDir),
        cacheNamespace
    });
}

// The scoped read credential terminates at the existing public search route.
require('./routes/memorySearch').mountMemorySearch(app, {
    grants: process.env.MEMORY_READ_GRANTS,
    ranking: process.env.MEMORY_SEARCH_RANKING,
    serverKey,
    getBridge: () => pluginManager.messagePreprocessors.get('RAGDiaryPlugin')?.getContextBridge()
});

// General API authentication (Bearer token) - This was the original one, now adminAuth handles its paths
app.use((req, res, next) => {
    const imageServicePathRegex = /^\/pw=[^/]+\/images\//;
    if (imageServicePathRegex.test(req.path)) {
        return next();
    }

    // Add a similar check for the FileServer plugin path
    const fileServicePathRegex = /^\/pw=[^/]+\/files\//;
    if (fileServicePathRegex.test(req.path)) {
        return next();
    }

    // Scoped callback credentials are not valid for any other API route.
    if (acceptsCallbackToken(req)) return next();

    const authHeader = req.headers.authorization;
    if (!serverKey || !authHeader || authHeader !== `Bearer ${serverKey}`) {
        return res.status(401).json({ error: 'Unauthorized (Bearer token required)' });
    }
    next();
});

// Model allowlists are routing policy, not authentication.
app.use(specialModelRouter);

// This function is no longer needed as the EmojiListGenerator plugin handles generation.
// async function updateAndLoadAgentEmojiList(agentName, dirPath, filePath) { ... }



// Optional third-party model extension. Native providers do not depend on it.
function resolveVmpModelExtension() {
    try {
        const service = pluginManager.getServiceModule("VMP");
        const extension = service?.getModelExtension?.();
        if (!extension || typeof extension.extendCatalog !== "function" ||
            typeof extension.bindExtension !== "function") return null;
        return extension;
    } catch { return null; }
}

app.get('/v1/models', async (req, res) => {
    const { default: fetch } = await import('node-fetch');
    const appendSemanticRouterModels = (modelsData) => {
        const virtualModels = semanticModelRouter.getVirtualModels();
        if (!virtualModels.length) return modelsData;

        if (!modelsData || typeof modelsData !== 'object') {
            modelsData = { object: 'list', data: [] };
        }
        if (!Array.isArray(modelsData.data)) {
            modelsData.data = [];
        }

        const existingIds = new Set(modelsData.data.map(model => model && model.id).filter(Boolean));
        for (const virtualModel of virtualModels) {
            if (!existingIds.has(virtualModel.id)) {
                modelsData.data.push(virtualModel);
                existingIds.add(virtualModel.id);
            }
        }
        return modelsData;
    };

    try {
        const modelsApiUrl = `${apiUrl}/v1/models`;
        const apiResponse = await fetch(modelsApiUrl, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                ...(req.headers['user-agent'] && { 'User-Agent': req.headers['user-agent'] }),
                'Accept': req.headers['accept'] || 'application/json',
            },
        });

        if (apiResponse.ok) {
            const responseText = await apiResponse.text();
            try {
                let modelsData = JSON.parse(responseText);

                // 新增：如果启用了模型重定向，需要处理模型列表响应
                if (modelRedirectHandler.isEnabled()) {
                    if (modelsData.data && Array.isArray(modelsData.data)) {
                        modelsData.data = modelsData.data.map(model => {
                            if (model.id) {
                                const publicModelName = modelRedirectHandler.redirectModelForClient(model.id);
                                if (publicModelName !== model.id) {
                                    if (DEBUG_MODE) {
                                        console.log(`[ModelRedirect] 模型列表重定向: ${model.id} -> ${publicModelName}`);
                                    }
                                    return { ...model, id: publicModelName };
                                }
                            }
                            return model;
                        });
                    }
                }

                modelsData = appendSemanticRouterModels(modelsData);

                // Only append to a successful, complete native catalog.
                // Never route the native upstream request through an extension.
                let vmpExtended = false;
                const extension = resolveVmpModelExtension();
                if (extension && apiResponse.status === 200 &&
                    !apiResponse.redirected && Array.isArray(modelsData?.data) &&
                    modelsData.has_more !== true && !modelsData.next &&
                    !apiResponse.headers.get("link") && !res.destroyed) {
                    const controller = new AbortController();
                    const cancel = () => controller.abort();
                    req.once("aborted", cancel);
                    res.once("close", cancel);
                    try {
                        const extended = await extension.extendCatalog(
                            modelsData, req, controller.signal
                        );
                        if (controller.signal.aborted || res.destroyed) return;
                        if (extended !== modelsData && Array.isArray(extended?.data) &&
                            extended.data.length > modelsData.data.length &&
                            modelsData.data.every((item, i) => extended.data[i] === item) &&
                            resolveVmpModelExtension() === extension) {
                            modelsData = extended;
                            vmpExtended = true;
                        }
                    } catch {
                        if (controller.signal.aborted || res.destroyed) return;
                        // Provider errors leave the original directory available.
                    } finally {
                        req.removeListener("aborted", cancel);
                        res.removeListener("close", cancel);
                    }
                }

                // 设置响应头
                res.status(apiResponse.status);
                apiResponse.headers.forEach((value, name) => {
                    if (!['content-encoding', 'transfer-encoding', 'connection', 'content-length', 'keep-alive'].includes(name.toLowerCase())) {
                        res.setHeader(name, value);
                    }
                });

                // 发送修改后的响应
                if (vmpExtended) {
                    res.setHeader("Cache-Control", "private, no-store");
                    res.removeHeader("ETag");
                    res.removeHeader("Last-Modified");
                }
                res.json(modelsData);
                return;
            } catch (parseError) {
                console.warn('[Models] 解析模型列表响应失败，返回语义路由虚拟模型列表:', parseError.message);
                const fallbackModelsData = appendSemanticRouterModels({ object: 'list', data: [] });
                if (fallbackModelsData.data.length > 0) {
                    return res.status(200).json(fallbackModelsData);
                }
                // 如果解析失败且没有虚拟模型，回退到错误响应
            }
        }

        // 上游模型列表不可用时，仍返回语义路由虚拟模型，避免前端无法选择 VCPModelAuto。
        const fallbackModelsData = appendSemanticRouterModels({ object: 'list', data: [] });
        if (fallbackModelsData.data.length > 0) {
            return res.status(200).json(fallbackModelsData);
        }

        res.status(apiResponse.status);
        const errorText = await apiResponse.text();
        res.type('text/plain').send(errorText);

    } catch (error) {
        console.error('转发 /v1/models 请求时出错:', error.message, error.stack);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Internal Server Error', details: error.message });
        } else if (!res.writableEnded) {
            console.error('[STREAM ERROR] Headers already sent. Cannot send JSON error. Ending stream if not already ended.');
            res.end();
        }
    }
});
// 新增：标准化任务创建API端点
const VCP_TIMED_CONTACTS_DIR = path.join(__dirname, 'VCPTimedContacts');

// 辅助函数：将 Date 对象格式化为包含时区偏移的本地时间字符串 (e.g., 2025-06-29T15:00:00+08:00)
function formatToLocalDateTimeWithOffset(date) {
    // 使用 dayjs 在配置的时区中解析 Date 对象，并格式化为 ISO 8601 扩展格式
    // 'YYYY-MM-DDTHH:mm:ssZ' 格式会包含时区偏移
    return dayjs(date).tz(DEFAULT_TIMEZONE).format('YYYY-MM-DDTHH:mm:ssZ');
}

app.post('/v1/schedule_task', async (req, res) => {
    // 这是一个内部端点，由插件调用以创建定时任务。
    // 它依赖于全局的 Bearer token 认证。
    const { schedule_time, task_id, tool_call } = req.body;

    if (!schedule_time || !task_id || !tool_call || !tool_call.tool_name || !tool_call.arguments) {
        return res.status(400).json({ status: "error", error: "请求无效，缺少 'schedule_time', 'task_id', 或有效的 'tool_call' 对象。" });
    }

    const targetDate = new Date(schedule_time);
    if (isNaN(targetDate.getTime())) {
        return res.status(400).json({ status: "error", error: "无效的 'schedule_time' 时间格式。" });
    }
    if (targetDate.getTime() <= Date.now()) {
        return res.status(400).json({ status: "error", error: "schedule_time 不能是过去的时间。" });
    }

    try {
        // 确保目录存在
        await fs.mkdir(VCP_TIMED_CONTACTS_DIR, { recursive: true });

        const taskFilePath = taskPath(VCP_TIMED_CONTACTS_DIR, task_id);

        const scheduledTimeWithOffset = formatToLocalDateTimeWithOffset(targetDate);

        const taskData = {
            taskId: task_id,
            scheduledLocalTime: scheduledTimeWithOffset, // 使用带时区偏移的本地时间格式
            tool_call: tool_call, // 存储完整的 VCP Tool Call
            requestor: `Plugin: ${tool_call.tool_name}`,
        };

        await writeJson(VCP_TIMED_CONTACTS_DIR, taskFilePath, taskData);
        if (DEBUG_MODE) console.log(`[Server] 已通过API创建新的定时任务文件: ${taskFilePath}`);

        // 返回成功的响应，插件可以基于此生成最终的用户回执
        res.status(200).json({
            status: "success",
            message: "任务已成功调度。",
            details: {
                taskId: task_id,
                scheduledTime: scheduledTimeWithOffset
            }
        });

    } catch (error) {
        console.error(`[Server] 通过API创建定时任务文件时出错:`, error);
        res.status(error.code === 'UNSAFE_PATH' ? 400 : 500).json({ status: "error", error: error.code === 'UNSAFE_PATH' ? "无效的 task_id 或任务文件路径。" : "在服务器上保存定时任务时发生内部错误。" });
    }
});

// 新增：生命周期状态查询路由
adminRoot.get('/server/lifecycle', (req, res) => {
    res.status(200).json({
        status: 'success',
        lifecycle: getServerLifecycleStatus(),
        shutdownExitCode: lastShutdownExitCode
    });
});

// 新增：紧急停止路由
app.post('/v1/interrupt', (req, res) => {
    const id = req.body.requestId || req.body.messageId; // 兼容 requestId 和 messageId
    if (!id) {
        return res.status(400).json({ error: 'requestId or messageId is required.' });
    }

    const context = activeRequests.get(id);
    if (Object.prototype.hasOwnProperty.call(req.body, 'action')) {
        const { action } = req.body;
        if (!['prepare_handoff', 'cancel_handoff'].includes(action)) {
            return res.status(400).json({ success: false, code: 'INVALID_ACTION' });
        }
        if (!context || context.res?.writableEnded || context.res?.destroyed) {
            return res.status(404).json({ success: false, code: 'REQUEST_NOT_FOUND' });
        }
        if (context.aborted || context.abortController?.signal.aborted || !context.handoffGate) {
            return res.status(409).json({ success: false, code: 'REQUEST_STOPPED' });
        }
        const receipt = context.handoffGate.control(req.body);
        if (receipt.success && !receipt.duplicate && action === 'prepare_handoff') {
            console.log(`[Handoff] READY received: requestId=${id}, handoffId=${req.body.handoffId}, revision=${req.body.revision}. 已登记预约，当前工具继续执行。`);
        }
        return res.status(receipt.success ? 200 : 409).json(receipt);
    }
    if (context) {
        console.log(`[Interrupt] Received stop signal for ID: ${id}`);

        // 修复 Bug #1, #2, #3: 先设置中止标志，再触发 abort，最后才尝试写入
        // 1. 设置中止标志，防止 chatCompletionHandler 继续写入
        if (!context.aborted) {
            context.aborted = true; // 标记为已中止
            context.abortReason = 'explicit_interrupt';

            // 2. 立即触发 abort 信号（中断正在进行的 fetch 请求）
            if (context.abortController && !context.abortController.signal.aborted) {
                context.abortController.abort();
                console.log(`[Interrupt] AbortController.abort() called for ID: ${id}`);
            }

            // 3. 等待一小段时间让 abort 传播（避免竞态条件）
            setImmediate(() => {
                // 4. 现在安全地尝试关闭响应流（如果还未关闭）
                if (context.res && !context.res.writableEnded && !context.res.destroyed) {
                    try {
                        // 检查响应头是否已发送，决定如何关闭
                        if (!context.res.headersSent) {
                            // 修复竞态条件Bug: 根据原始请求的stream属性判断响应类型
                            const isStreamRequest = context.req?.body?.stream === true;

                            if (isStreamRequest) {
                                // 流式请求：发送SSE格式的中止信号
                                console.log(`[Interrupt] Sending SSE abort signal for stream request ${id}`);
                                context.res.status(200);
                                context.res.setHeader('Content-Type', 'text/event-stream');
                                context.res.setHeader('Cache-Control', 'no-cache');
                                context.res.setHeader('Connection', 'keep-alive');

                                const abortChunk = {
                                    id: `chatcmpl-interrupt-${Date.now()}`,
                                    object: 'chat.completion.chunk',
                                    created: Math.floor(Date.now() / 1000),
                                    model: context.req?.body?.model || 'unknown',
                                    choices: [{
                                        index: 0,
                                        delta: { content: '请求已被用户中止' },
                                        finish_reason: 'stop'
                                    }]
                                };
                                context.res.write(`data: ${JSON.stringify(abortChunk)}\n\n`);
                                context.res.write('data: [DONE]\n\n');
                                context.res.end();
                            } else {
                                // 非流式请求：发送标准JSON响应
                                console.log(`[Interrupt] Sending JSON abort response for non-stream request ${id}`);
                                context.res.status(200).json({
                                    choices: [{
                                        index: 0,
                                        message: { role: 'assistant', content: '请求已被用户中止' },
                                        finish_reason: 'stop'
                                    }]
                                });
                            }
                        } else if (context.res.getHeader('Content-Type')?.includes('text/event-stream')) {
                            // 是流式响应，发送 [DONE] 信号并关闭
                            context.res.write('data: [DONE]\n\n');
                            context.res.end();
                            console.log(`[Interrupt] Sent [DONE] signal and closed stream for ID: ${id}`);
                        } else {
                            // 其他情况，直接结束响应
                            context.res.end();
                            console.log(`[Interrupt] Ended response for ID: ${id}`);
                        }
                    } catch (e) {
                        console.error(`[Interrupt] Error closing response for ${id}:`, e.message);
                        // 即使写入失败也不要崩溃，只记录错误
                        // 尝试强制关闭连接以防止挂起
                        try {
                            if (context.res && !context.res.destroyed) {
                                context.res.destroy();
                                console.log(`[Interrupt] Forcefully destroyed response for ${id}`);
                            }
                        } catch (destroyError) {
                            console.error(`[Interrupt] Error destroying response for ${id}:`, destroyError.message);
                        }
                    }
                } else {
                    console.log(`[Interrupt] Response for ${id} already closed or destroyed.`);
                }
            });
        } else {
            console.log(`[Interrupt] Request ${id} already aborted, skipping duplicate abort.`);
        }

        // 最后从 activeRequests 中移除，防止内存泄漏
        setTimeout(() => {
            if (activeRequests.get(id) === context) {
                activeRequests.delete(id);
                console.log(`[Interrupt] Cleaned up request ${id} from activeRequests`);
            }
        }, 1000); // 延迟1秒删除，确保所有异步操作完成

        // 向中断请求的发起者返回成功响应（同时携带 success 布尔值与 status 字段兼容单聊/群聊调用方）
        res.status(200).json({ success: true, status: 'success', message: `Interrupt signal sent for request ${id}.` });
    } else {
        console.log(`[Interrupt] Received stop signal for non-existent or completed ID: ${id}`);
        res.status(404).json({ success: false, status: 'error', code: 'REQUEST_NOT_FOUND', message: `Request ${id} not found or already completed.` });
    }
});



const chatCompletionHandler = new ChatCompletionHandler({
    resolveVmpModelExtension,
    apiUrl,
    apiKey,
    modelRedirectHandler,
    pluginManager,
    activeRequests,
    writeDebugLog,
    writeChatLog,
    webSocketServer,
    DEBUG_MODE,
    SHOW_VCP_OUTPUT,
    reasoningToContentEnabled: REASONING_TO_CONTENT_ENABLED,
    reasoningToContentTag: REASONING_TO_CONTENT_TAG,
    reasoningToContentModels: REASONING_TO_CONTENT_MODELS,
    VCPToolCode, // 新增：传递VCP工具调用验证码开关
    RAGMemoRefresh: RAG_MEMO_REFRESH,
    ragRefreshTools: require('./modules/ragRefreshPolicy').parseRagRefreshToolList(process.env.RAGMemoRefreshToolList),
    enableRoleDivider: ENABLE_ROLE_DIVIDER, // 新增：传递角色分割开关
    enableRoleDividerInLoop: ENABLE_ROLE_DIVIDER_IN_LOOP, // 新增：传递循环栈角色分割开关
    roleDividerIgnoreList: ROLE_DIVIDER_IGNORE_LIST, // 新增：传递角色分割忽略列表
    roleDividerSwitches: {
        system: ROLE_DIVIDER_SYSTEM,
        assistant: ROLE_DIVIDER_ASSISTANT,
        user: ROLE_DIVIDER_USER
    },
    roleDividerScanSwitches: {
        system: ROLE_DIVIDER_SCAN_SYSTEM,
        assistant: ROLE_DIVIDER_SCAN_ASSISTANT,
        user: ROLE_DIVIDER_SCAN_USER
    },
    roleDividerRemoveDisabledTags: ROLE_DIVIDER_REMOVE_DISABLED_TAGS,
    maxVCPLoopStream: parseInt(process.env.MaxVCPLoopStream),
    maxVCPLoopNonStream: parseInt(process.env.MaxVCPLoopNonStream),
    apiRetries: parseInt(process.env.ApiRetries) || 3, // 新增：API重试次数
    apiRetryDelay: parseInt(process.env.ApiRetryDelay) || 1000, // 新增：API重试延迟
    apiConnectionTimeoutMs: parseInt(process.env.ApiConnectionTimeoutMs) || 900000, // 单次上游连接/首包超时，默认15分钟
    cachedEmojiLists,
    detectors,
    superDetectors,
    chinaModel1: CHINA_MODEL_1,
    chinaModel1Cot: CHINA_MODEL_1_COT,
    semanticModelRouter,
    multiModalForceTranslateModels: MULTIMODAL_FORCE_TRANSLATE_MODELS // 纯文本模型 tag 命中后强制翻译多模态
});

// Route for standard chat completions. VCP info is shown based on the .env config.
app.post('/v1/chat/completions', async (req, res) => {
    try {
        await chatCompletionHandler.handle(req, res, false);
    } catch (e) {
        console.error(`[FATAL] Uncaught exception from chatCompletionHandler for ${req.path}:`, e);
        if (!res.headersSent) {
            res.status(500).json({ error: "A fatal internal error occurred." });
        } else if (!res.writableEnded) {
            res.end();
        }
    }
});

// Route to force VCP info to be shown, regardless of the .env config.
app.post('/v1/chatvcp/completions', async (req, res) => {
    try {
        await chatCompletionHandler.handle(req, res, true);
    } catch (e) {
        console.error(`[FATAL] Uncaught exception from chatCompletionHandler for ${req.path}:`, e);
        if (!res.headersSent) {
            res.status(500).json({ error: "A fatal internal error occurred." });
        } else if (!res.writableEnded) {
            res.end();
        }
    }
});

// 协议桥接路由：支持 OpenAI Responses API、Anthropic Messages、Gemini GenerateContent
// 将这些协议格式的请求转换为标准 messages 数组后内部转发到 /v1/chat/completions
const protocolBridge = require('./routes/protocolBridge');
app.use(protocolBridge);

// HumanTool is not mounted on the main HTTP application.


// --- Admin API Router (Moved to routes/adminPanelRoutes.js) ---

// Define dailyNoteRootPath here as it's needed by the adminPanelRoutes module
// and was previously defined within the moved block.
const dailyNoteRootPath = process.env.KNOWLEDGEBASE_ROOT_PATH || path.join(__dirname, 'dailynote');
const knowledgeRootPath = process.env.TDB_KNOWLEDGE_ROOT_PATH
    ? (path.isAbsolute(process.env.TDB_KNOWLEDGE_ROOT_PATH)
        ? process.env.TDB_KNOWLEDGE_ROOT_PATH
        : path.resolve(__dirname, process.env.TDB_KNOWLEDGE_ROOT_PATH))
    : path.join(__dirname, 'knowledge');

// Import and use the admin panel routes, passing the getter for currentServerLogPath
const adminPanelRoutes = require('./routes/adminPanelRoutes')(
    DEBUG_MODE,
    dailyNoteRootPath,
    pluginManager,
    knowledgeRootPath,
    logger.getServerLogPath, // Pass the getter function
    knowledgeBaseManager, // Pass the knowledgeBaseManager instance
    AGENT_DIR, // Pass the Agent directory path
    cachedEmojiLists,
    TVS_DIR, // Pass the TVStxt directory path
    (code = 1) => {
        console.log(`[Server] Restart triggered from admin API (exit code: ${code}).`);
        gracefulShutdown(code, 'admin_restart').catch(err => {
            console.error('[Server] Fatal error during graceful restart:', err);
            process.exit(code);
        });
    },
    semanticModelRouter,
    modelRedirectHandler,
    apiUrl,
    apiKey,
    tdbKnowledgeManager
);

// 新增：引入 VCP 论坛 API 路由
const forumApiRoutes = require('./routes/forumApi');

// --- End Admin API Router ---

// 新增：异步插件回调路由
const VCP_ASYNC_RESULTS_DIR = path.join(__dirname, 'VCPAsyncResults');

app.post('/plugin-callback/:pluginName/:taskId', createCallbackHandler({
    root: VCP_ASYNC_RESULTS_DIR,
    pluginManager,
    broadcast: (message, target) => webSocketServer.broadcast(message, target),
    debug: DEBUG_MODE
}));


async function initialize() {
    console.log('开始初始化工具调用记录存储...');
    bootResources.add('records');
    toolCallRecordStore.initialize();
    console.log('工具调用记录存储初始化完成。');

    console.log('开始初始化向量数据库...');
    bootResources.add('kb');
    await knowledgeBaseManager.initialize(); // 在加载插件之前启动，确保服务就绪
    if (shutdownPromise) return;
    console.log('向量数据库初始化完成。');

    try {
        bootResources.add('tdb');
        await tdbKnowledgeManager.initialize();
    } catch (error) {
        console.warn('[VexusCold] Cold knowledge unavailable:', error.message);
    }

    if (shutdownPromise) return;
    pluginManager.setProjectBasePath(__dirname);
    pluginManager.setVectorDBManager(knowledgeBaseManager); // 注入 knowledgeBaseManager
    if (tdbKnowledgeManager.initialized || tdbKnowledgeManager.migrationTask) {
        pluginManager.setTdbKnowledgeManager(tdbKnowledgeManager);
    }
    bootResources.add('plugins');
    await dynamicToolRegistry.initialize({
        pluginManager,
        projectBasePath: __dirname,
        debugMode: DEBUG_MODE
    });

    if (shutdownPromise) return;
    console.log('开始加载插件...');
    await pluginManager.loadPlugins();
    if (shutdownPromise) return;
    console.log('插件加载完成。');

    console.log('开始初始化服务类插件...');
    // --- 关键顺序调整 ---
    // 必须先将 WebSocketServer 实例注入到 PluginManager，
    // 这样在 initializeServices 内部才能正确地为 VCPLog 等插件注入广播函数。
    pluginManager.setWebSocketServer(webSocketServer);

    await pluginManager.initializeServices(app, adminPanelRoutes, __dirname);
    if (shutdownPromise) return;
    // Register children only on the authenticated parent (including late plugin routes).
    adminRoot.use(adminPanelRoutes);
    adminRoot.use('/forum', forumApiRoutes);
    console.log('服务类插件初始化完成，管理面板 API 路由和 VCP 论坛 API 路由已挂载。');

    // --- 新增：通用依赖注入 ---
    // 在所有服务都初始化完毕后，再执行依赖注入，确保 VCPLog 等服务已准备就绪。
    try {
        const dependencies = {
            knowledgeBaseManager,
            tdbKnowledgeManager,
            vcpLogFunctions: pluginManager.getVCPLogFunctions()
        };
        if (DEBUG_MODE) console.log('[Server] Injecting dependencies into plugins...');

        // 注入到消息预处理器
        for (const [name, module] of pluginManager.messagePreprocessors) {
            if (typeof module.setDependencies === 'function') {
                module.setDependencies(dependencies);
                if (DEBUG_MODE) console.log(`  - Injected dependencies into message preprocessor: ${name}.`);
            }
        }
        // 注入到服务模块 (排除VCPLog自身)
        for (const [name, serviceData] of pluginManager.serviceModules) {
            if (name !== 'VCPLog' && typeof serviceData.module.setDependencies === 'function') {
                serviceData.module.setDependencies(dependencies);
                if (DEBUG_MODE) console.log(`  - Injected dependencies into service: ${name}.`);
            }
        }
    } catch (e) {
        console.error('[Server] An error occurred during dependency injection:', e);
    }
    // --- 依赖注入结束 ---

    console.log('开始初始化静态插件...');
    await pluginManager.initializeStaticPlugins();
    if (shutdownPromise) return;
    console.log('静态插件初始化完成。'); // Keep
    await pluginManager.prewarmPythonPlugins(); // 新增：预热Python插件以解决冷启动问题
    // EmojiListGenerator (static plugin) is automatically executed as part of the initializeStaticPlugins call above.
    // Its script (`emoji-list-generator.js`) will run and generate/update the .txt files
    // in its `generated_lists` directory. No need to call it separately here.

    if (shutdownPromise) return;
    if (DEBUG_MODE) console.log('开始从插件目录加载表情包列表到缓存 (由EmojiListGenerator插件生成)...');
    const emojiListSourceDir = path.join(__dirname, 'Plugin', 'EmojiListGenerator', 'generated_lists');
    cachedEmojiLists.clear();

    try {
        const listFiles = await fs.readdir(emojiListSourceDir);
        const txtFiles = listFiles.filter(file => file.toLowerCase().endsWith('.txt'));

        if (txtFiles.length === 0) {
            if (DEBUG_MODE) console.warn(`[initialize] Warning: No .txt files found in emoji list source directory: ${emojiListSourceDir}`);
        } else {
            if (DEBUG_MODE) console.log(`[initialize] Found ${txtFiles.length} emoji list files in ${emojiListSourceDir}. Loading...`);
            await Promise.all(txtFiles.map(async (fileName) => {
                const emojiName = fileName.replace(/\.txt$/i, '');
                const filePath = path.join(emojiListSourceDir, fileName);
                try {
                    const listContent = await fs.readFile(filePath, 'utf-8');
                    cachedEmojiLists.set(emojiName, listContent);
                } catch (readError) {
                    console.error(`[initialize] Error reading emoji list file ${filePath}:`, readError.message); // Keep as error
                    cachedEmojiLists.set(emojiName, `[加载 ${emojiName} 列表失败: ${readError.code}]`);
                }
            }));
            if (DEBUG_MODE) console.log('[initialize] All available emoji lists loaded into cache.');
        }
    } catch (error) {
        if (error.code === 'ENOENT') {
            console.error(`[initialize] Error: Emoji list source directory not found: ${emojiListSourceDir}. Make sure the EmojiListGenerator plugin ran successfully.`); // Keep as error
        } else {
            console.error(`[initialize] Error reading emoji list source directory ${emojiListSourceDir}:`, error.message); // Keep as error
        }
    }
    if (DEBUG_MODE) console.log('表情包列表缓存加载完成。');

    // 所有插件运行时、服务路由和静态任务就绪后再启动清单监听，
    // 避免启动阶段的文件写入触发多余重载。
    if (shutdownPromise) return;
    pluginManager.startPluginWatcher();
}

// Store the server instance globally so it can be accessed by gracefulShutdown
let server;
let humanServer;

async function hostWorkflowLoopbackLlmClient({ model, systemPrompt, prompt, temperature = 0.3, signal }) {
    const autoDefault = semanticModelRouter?.config?.presets?.default?.defaultModel;
    const canUseSemanticAuto = Boolean(
        semanticModelRouter?.config?.enabled &&
        autoDefault &&
        autoDefault !== '请填写默认模型ID'
    );
    const targetModel = (!model || model === 'auto' || model === 'auto-fast')
        ? (canUseSemanticAuto
            ? (semanticModelRouter.config.autoModelName || 'VCPModelAuto')
            : (process.env.DEFAULT_MODEL || process.env.JEV_MODEL || process.env.TagModel || 'gemini-2.5-flash'))
        : model;

    // Prepend [[VCPToolUse=Forbidden]] so local /v1/chat/completions expands all {{VCP*}} static/dynamic
    // placeholders, ModelRedirect aliases, and upstream API_URL channels without triggering nested tool loops.
    const guardedSystemPrompt = systemPrompt && String(systemPrompt).trim()
        ? `[[VCPToolUse=Forbidden]]\n${String(systemPrompt)}`
        : '[[VCPToolUse=Forbidden]]';

    const messages = [
        { role: 'system', content: guardedSystemPrompt },
        { role: 'user', content: String(prompt ?? '') }
    ];

    const localChatUrl = `http://127.0.0.1:${port}/v1/chat/completions`;
    const res = await fetch(localChatUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${serverKey}`
        },
        body: JSON.stringify({
            model: targetModel,
            messages,
            temperature,
            stream: false
        }),
        signal
    });
    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`Host LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }
    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? '';
    return String(content);
}

async function startHumanListener() {
    const sharedWorkflowEngine = getSharedWorkflowEngine({
        pluginManager,
        recordStore: toolCallRecordStore,
        llmClient: hostWorkflowLoopbackLlmClient
    });
    const settings = trust.humanToolConfig();
    if (!settings) {
        console.log('[Server] HumanTool not listening: no valid credential and tool allowlist.');
        return;
    }
    const humanPort = process.env.HUMAN_TOOL_PORT ? Number(process.env.HUMAN_TOOL_PORT) : Number(port) + 2;
    if (!Number.isInteger(humanPort) || humanPort < 1 || humanPort > 65535) throw new Error('Invalid HUMAN_TOOL_PORT');
    const keyPath = process.env.HUMAN_TOOL_TLS_KEY_PATH;
    const certPath = process.env.HUMAN_TOOL_TLS_CERT_PATH;
    let tls;
    if (keyPath || certPath) {
        if (!keyPath || !certPath || !path.isAbsolute(keyPath) || !path.isAbsolute(certPath)) throw new Error('HumanTool TLS requires absolute paths');
        tls = { key: await fs.readFile(keyPath), cert: await fs.readFile(certPath) };
    }
    const listener = createLocalHumanTool({
        ...settings,
        tls,
        pluginManager,
        recordStore: toolCallRecordStore,
        workflowEngine: sharedWorkflowEngine,
        dispatch(name, args, remoteAddress = null, source = 'human/tool', executionOptions = {}) {
            if (isServerDraining()) throw new Error('HumanTool action unavailable');
            return pluginManager.processToolCall(name, args, remoteAddress, source || 'human/tool', executionOptions);
        }
    });
    const protocol = tls ? 'HTTPS' : 'HTTP';
    if (!listener) {
        console.log(`[Server] HumanTool not listening: ${protocol} tool allowlist is empty.`);
        return;
    }
    listener.server.listen({ port: humanPort });
    await once(listener.server, 'listening');
    humanServer = listener.server;
    console.log(`[Server] Independent HumanTool listener ready. ${protocol} port ${humanPort} (all interfaces).`);
}

async function startServer() {
    server = await bindMainPort(app, port, () => Boolean(shutdownPromise));
    server.on('connection', (socket) => {
        trackedSockets.add(socket);

        socket.on('close', () => {
            trackedSockets.delete(socket);
            activeHttpRequests.delete(socket);
        });
    });

    server.on('request', (req, res) => {
        if (req.socket) {
            activeHttpRequests.add(req.socket);
            res.on('finish', () => {
                activeHttpRequests.delete(req.socket);
            });
            res.on('close', () => {
                activeHttpRequests.delete(req.socket);
            });
        }
    });

    if (shutdownPromise) return;
    await loadBlacklist(); // 新增：在服务器启动时加载IP黑名单

    // 确保 Agent 目录存在
    if (shutdownPromise) return;
    await ensureAgentDirectory();
    // 确保 TVStxt 目录存在
    if (shutdownPromise) return;
    await ensureTvsDirectory();

    // 新增：加载模型重定向配置
    console.log('正在加载模型重定向配置...');
    modelRedirectHandler.setDebugMode(DEBUG_MODE);
    if (shutdownPromise) return;
    await modelRedirectHandler.loadModelRedirectConfig(path.join(__dirname, 'ModelRedirect.json'));
    console.log('模型重定向配置加载完成。');

    console.log('正在加载语义模型路由配置...');
    if (shutdownPromise) return;
    await semanticModelRouter.initialize(path.join(__dirname, 'SemanticModelRouter.json'), DEBUG_MODE);
    console.log('语义模型路由配置加载完成。');

    // 新增：初始化Agent管理器
    console.log('正在初始化Agent管理器...');
    agentManager.setAgentDir(AGENT_DIR);
    if (shutdownPromise) return;
    await agentManager.initialize(DEBUG_MODE);
    console.log('Agent管理器初始化完成。');

    console.log('正在初始化TVS管理器...');
    tvsManager.setTvsDir(TVS_DIR);
    tvsManager.initialize(DEBUG_MODE);
    console.log('TVS管理器初始化完成。');

    console.log('正在初始化Toolbox管理器...');
    toolboxManager.setTvsDir(TVS_DIR);
    if (shutdownPromise) return;
    await toolboxManager.initialize(DEBUG_MODE);
    console.log('Toolbox管理器初始化完成。');

    console.log('正在初始化SarPrompt管理器...');
    if (shutdownPromise) return;
    await sarPromptManager.initialize(DEBUG_MODE);
    console.log('SarPrompt管理器初始化完成。');

    // 主端口已绑定，全部服务就绪前由 lifecycleGate 拦截业务。
    if (shutdownPromise) return;
    await initialize(); // This loads plugins and initializes services

    // 🌟 核心网络优化：100% 确保首请求的 node-fetch ESM 模块热启动，消除冷启动导致的延迟和上游挂断风险
    console.log('[Server] 正在预热 node-fetch ESM 模块...');
    if (shutdownPromise) return;
    await import('node-fetch');
    console.log('[Server] node-fetch 模块预热完毕，准备处理请求。');

    if (shutdownPromise) return;
    try {
        await startHumanListener();
    } catch (error) {
        const code = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'INVALID_CONFIGURATION';
        console.warn(`[Server] HumanTool listener disabled (${code}); main service will continue.`);
    }
    if (shutdownPromise) return;
    // Initialize the new WebSocketServer
    if (DEBUG_MODE) console.log('[Server] Initializing WebSocketServer...');
    const vcpKeyValue = trust.websocketKey();
    const distributedMusicPlaylistSyncEnabled = (process.env.DISTRIBUTED_MUSIC_PLAYLIST_SYNC_ENABLED || 'false').toLowerCase() === 'true';
    const webSocketHeartbeatEnabled = (process.env.WEBSOCKET_HEARTBEAT_ENABLED || 'false').toLowerCase() === 'true';
    bootResources.add('ws');
    webSocketServer.initialize(server, {
        debugMode: DEBUG_MODE,
        vcpKey: vcpKeyValue,
        distributedMusicPlaylistSyncEnabled,
        heartbeatEnabled: webSocketHeartbeatEnabled
    });

    // --- 注入依赖 ---
    webSocketServer.setPluginManager(pluginManager);

    // 初始化 FileFetcherServer
    FileFetcherServer.initialize(webSocketServer);

    // 初始化通用任务调度器。启动时会立即补跑过期任务，必须等 WebSocket 服务就绪，
    // 否则执行结果的通知既发不出去，也进不了离线补发缓存。
    bootResources.add('scheduler');
    taskScheduler.initialize(pluginManager, webSocketServer, DEBUG_MODE);

    if (DEBUG_MODE) console.log('[Server] WebSocketServer, PluginManager, and FileFetcherServer have been interconnected.');
    bootResources.add('ready');
    serverLifecycleState = SERVER_LIFECYCLE.RUNNING;
    console.log('中间层服务器正在监听端口 %s', port);
    if (process.connected && process.env.pm_id !== undefined) process.send?.('ready', () => {});
}

const bootPromise = startServer();
bootPromise.catch(err => {
    if (shutdownPromise) return;
    console.error('[Server] Failed to start server:', err);
    if (!server) process.exit(err.code === 'EADDRINUSE' ? 78 : 1);
    else void gracefulShutdown(1, 'startup_failure');
});


async function gracefulShutdown(exitCode = 0, reason = 'signal') {
    if (shutdownPromise) {
        console.log(`[Server] gracefulShutdown already in progress. Reusing existing shutdown promise. Current state: ${serverLifecycleState}`);
        return shutdownPromise;
    }

    lastShutdownExitCode = exitCode;
    shutdownReason = reason;
    shutdownStartedAt = Date.now();
    serverLifecycleState = SERVER_LIFECYCLE.DRAINING;

    console.log(`[Server] Initiating graceful shutdown. reason=${reason}, exitCode=${exitCode}`);
    console.log(`[Server][ShutdownTrace] Phase 0/10 - shutdown requested. activeRequests=${activeRequests.size}`);

    forceShutdownTimer = setTimeout(() => {
        console.error('[Server] Graceful shutdown timed out. Forcing process exit.');
        serverLifecycleState = SERVER_LIFECYCLE.EXITING;
        process.exit(1);
    }, 60000);
    forceShutdownTimer.unref();

    shutdownPromise = (async () => {
        try {
            await bootPromise.catch(() => {});
            if (typeof getSharedWorkflowEngine === 'function') {
                getSharedWorkflowEngine().shutdown().catch(() => {});
            }
            humanServer?.close();
            humanServer?.closeAllConnections();
            if (bootResources.has('ws') && typeof webSocketServer.beginDrain === 'function') {
                console.log(`[Server][ShutdownTrace] Phase 1/10 - begin WebSocket drain`);
                console.log('[Server] Draining WebSocket upgrade handling...');
                await webSocketServer.beginDrain();
                console.log(`[Server][ShutdownTrace] Phase 1/10 - WebSocket drain ready`);
            } else {
                console.log(`[Server][ShutdownTrace] Phase 1/10 - WebSocket drain skipped`);
            }

            // Retain the listener while existing requests drain.
            destroyIdleSockets();
            const deadline = Date.now() + 5000;
            while (activeHttpRequests.size && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            console.log(`[Server][ShutdownTrace] Phase 3/10 - waiting active requests to drain (initial=${activeRequests.size})`);
            const drainedNaturally = await waitForActiveRequestsToDrain(30000);
            console.log(`[Server][ShutdownTrace] Phase 3/10 - drain wait result=${drainedNaturally}, remaining=${activeRequests.size}`);

            if (!drainedNaturally) {
                console.warn(`[Server] Active requests did not drain within timeout. Remaining: ${activeRequests.size}`);
                console.log(`[Server][ShutdownTrace] Phase 4/10 - aborting remaining active requests`);
                await abortAllActiveRequests('服务正在重启，当前请求已被服务器安全中止。');
                const drainedAfterAbort = await waitForActiveRequestsToDrain(5000);
                console.log(`[Server][ShutdownTrace] Phase 4/10 - abort complete. drainedAfterAbort=${drainedAfterAbort}, remaining=${activeRequests.size}`);
            } else {
                console.log(`[Server][ShutdownTrace] Phase 4/10 - abort skipped, no remaining active requests`);
            }

            if (activeHttpRequests.size > 0) {
                console.warn(`[Server] Destroying ${activeHttpRequests.size} remaining active HTTP socket(s) after drain phase.`);
                for (const socket of activeHttpRequests) {
                    try {
                        if (!socket.destroyed) socket.destroy();
                    } catch (err) {
                        console.error('[Server] Failed to destroy remaining socket:', err.message);
                    }
                }
                activeHttpRequests.clear();
            }
            destroyIdleSockets();

            serverLifecycleState = SERVER_LIFECYCLE.SHUTTING_DOWN;
            console.log(`[Server][ShutdownTrace] Phase 5/10 - lifecycle switched to SHUTTING_DOWN`);

            if (bootResources.has('scheduler')) {
                console.log(`[Server][ShutdownTrace] Phase 6/10 - taskScheduler.shutdown start`);
                taskScheduler.shutdown();
                console.log(`[Server][ShutdownTrace] Phase 6/10 - taskScheduler.shutdown done`);
            } else {
                console.log(`[Server][ShutdownTrace] Phase 6/10 - taskScheduler shutdown skipped`);
            }

            if (bootResources.has('ws')) {
                console.log(`[Server][ShutdownTrace] Phase 7/10 - webSocketServer.shutdown start`);
                console.log('[Server] Shutting down WebSocketServer...');
                await Promise.resolve(webSocketServer.shutdown());
                console.log(`[Server][ShutdownTrace] Phase 7/10 - webSocketServer.shutdown done`);
            } else {
                console.log(`[Server][ShutdownTrace] Phase 7/10 - WebSocketServer shutdown skipped`);
            }

            if (bootResources.has('plugins')) {
                console.log(`[Server][ShutdownTrace] Phase 8/10 - pluginManager.shutdownAllPlugins start`);
                let pluginShutdownTimer = null;
                await Promise.race([
                    pluginManager.shutdownAllPlugins(),
                    new Promise((resolve) => {
                        pluginShutdownTimer = setTimeout(() => {
                            console.warn('[Server] pluginManager.shutdownAllPlugins timed out after 10000ms; continuing to Phase 9.');
                            resolve();
                        }, 10000);
                        if (typeof pluginShutdownTimer.unref === 'function') pluginShutdownTimer.unref();
                    })
                ]).finally(() => {
                    if (pluginShutdownTimer) clearTimeout(pluginShutdownTimer);
                });
                console.log(`[Server][ShutdownTrace] Phase 8/10 - pluginManager.shutdownAllPlugins done`);
            } else {
                console.log(`[Server][ShutdownTrace] Phase 8/10 - pluginManager shutdown skipped`);
            }

            if (bootResources.has('records')) {
                console.log(`[Server][ShutdownTrace] Phase 8/10 - toolCallRecordStore.shutdown start`);
                toolCallRecordStore.shutdown();
                console.log(`[Server][ShutdownTrace] Phase 8/10 - toolCallRecordStore.shutdown done`);
            }


            if (bootResources.has('tdb')) await tdbKnowledgeManager.shutdown();
            if (bootResources.has('kb')) {
                console.log(`[Server][ShutdownTrace] Phase 9/10 - knowledgeBaseManager.shutdown start`);
                await knowledgeBaseManager.shutdown();
                console.log(`[Server][ShutdownTrace] Phase 9/10 - knowledgeBaseManager.shutdown done`);
            } else {
                console.log(`[Server][ShutdownTrace] Phase 9/10 - knowledgeBaseManager shutdown skipped`);
            }

            const serverLogWriteStream = logger.getLogWriteStream();
            if (serverLogWriteStream) {
                logger.originalConsoleLog('[Server][ShutdownTrace] Phase 10/10 - closing server log file stream');
                logger.originalConsoleLog('[Server] Closing server log file stream...');
                const logClosePromise = new Promise((resolve) => {
                    serverLogWriteStream.end(`[${dayjs().tz(DEFAULT_TIMEZONE).format('YYYY-MM-DD HH:mm:ss Z')}] Server gracefully shut down. reason=${reason}\n`, () => {
                        logger.originalConsoleLog('[Server] Server log stream closed.');
                        logger.originalConsoleLog('[Server][ShutdownTrace] Phase 10/10 - server log file stream closed');
                        resolve();
                    });
                });
                await logClosePromise;
            } else {
                console.log(`[Server][ShutdownTrace] Phase 10/10 - log stream close skipped`);
            }
        } catch (error) {
            console.error('[Server] Shutdown failed:', error);
            exitCode = 1;
        } finally {
            if (forceShutdownTimer) {
                clearTimeout(forceShutdownTimer);
                forceShutdownTimer = null;
            }
            serverLifecycleState = SERVER_LIFECYCLE.EXITING;
        }

        console.log(`[Server][ShutdownTrace] Final - process.exit(${exitCode})`);
        process.exit(exitCode);
    })();

    return shutdownPromise;
}

process.on('SIGINT', () => gracefulShutdown(0, 'SIGINT'));
process.on('SIGTERM', () => gracefulShutdown(0, 'SIGTERM'));
process.on('message', message => {
    if (message === 'shutdown') void gracefulShutdown(0, 'pm2_shutdown');
});

// 新增：捕获未处理的异常，防止服务器崩溃
process.on('uncaughtException', (error) => {
    console.error('[CRITICAL] Uncaught Exception detected:', error.message);
    console.error('[CRITICAL] Stack trace:', error.stack);

    // 记录到日志文件
    const serverLogWriteStream = logger.getLogWriteStream();
    if (serverLogWriteStream && !serverLogWriteStream.destroyed) {
        try {
            serverLogWriteStream.write(
                `[${dayjs().tz(DEFAULT_TIMEZONE).format('YYYY-MM-DD HH:mm:ss Z')}] [CRITICAL] Uncaught Exception: ${error.message}\n${error.stack}\n`
            );
        } catch (e) {
            console.error('[CRITICAL] Failed to write exception to log:', e.message);
        }
    }

    // 不要立即退出，让服务器继续运行
    console.log('[CRITICAL] Server will continue running despite the exception.');
});

// 新增：捕获未处理的 Promise 拒绝
process.on('unhandledRejection', (reason, promise) => {
    console.error('[WARNING] Unhandled Promise Rejection at:', promise);
    console.error('[WARNING] Reason:', reason);

    // 记录到日志文件
    const serverLogWriteStream = logger.getLogWriteStream();
    if (serverLogWriteStream && !serverLogWriteStream.destroyed) {
        try {
            serverLogWriteStream.write(
                `[${dayjs().tz(DEFAULT_TIMEZONE).format('YYYY-MM-DD HH:mm:ss Z')}] [WARNING] Unhandled Promise Rejection: ${reason}\n`
            );
        } catch (e) {
            console.error('[WARNING] Failed to write rejection to log:', e.message);
        }
    }
});

// Ensure log stream is flushed on uncaught exceptions or synchronous exit, though less reliable
process.on('exit', (code) => {
    logger.originalConsoleLog(`[Server] Exiting with code ${code}.`);
    const serverLogWriteStream = logger.getLogWriteStream();
    const currentServerLogPath = logger.getServerLogPath();
    if (serverLogWriteStream && !serverLogWriteStream.destroyed) {
        try {
            fsSync.appendFileSync(currentServerLogPath, `[${dayjs().tz(DEFAULT_TIMEZONE).format('YYYY-MM-DD HH:mm:ss Z')}] Server exited with code ${code}.\n`);
            serverLogWriteStream.end();
        } catch (e) {
            logger.originalConsoleError('[Server] Error during final log write on exit:', e.message);
        }
    }
});
