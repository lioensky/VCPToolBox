// AgentAssistant.js (Service Module)
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const { hostedNativeToolFields } = require('../../modules/nativeToolDebug.js');
const { delegationHeaders, delegationLimit, fitDelegationWindow, delegationBudgetReport } = require('../../modules/agentDelegationBudget.js');
const {
    normalizeReasoningTag,
    normalizeReasoningModelFilters,
    shouldConvertReasoningForModel
} = require('../../modules/reasoningContentAdapter.js');
const {
    DEFAULT_HEARTBEAT_DELAY_SECONDS,
    normalizeFlowlockHeartbeatPrompt,
    parseFlowlockDirectives
} = require('./flowlockProtocol.js');
const {
    CLASSIFICATION,
    classifyDelegationError,
    createRoundBudget,
    isChannelMissingError
} = require('./delegationRetryPolicy.js');

// --- State and Config Variables ---
let VCP_SERVER_PORT;
let VCP_SERVER_ACCESS_KEY;
let MAX_HISTORY_ROUNDS;
let CONTEXT_TTL_HOURS;
let DEBUG_MODE;
let VCP_API_TARGET_URL;
let nativeFcFields = {};
let REASONING_TO_CONTENT_ENABLED;
let REASONING_TO_CONTENT_TAG;
let REASONING_TO_CONTENT_MODELS;

// --- Task Delegation Config Variables ---
let DELEGATION_MAX_ROUNDS;
let DELEGATION_TIMEOUT;
let DELEGATION_SYSTEM_PROMPT;
let DELEGATION_HEARTBEAT_PROMPT;

const DEFAULT_PLUGIN_COMMUNICATION_TIMEOUT_MS = 900000; // 15分钟，需与 chat 总线上游长超时默认值保持一致
const AGENTS = {};
const agentContexts = new Map();
const activeSessionLocks = new Set(); // 追踪正在进行中的持久对话 session
const activeDelegations = new Map(); // delegationId -> delegation tracking state
const completedDelegations = []; // 最近完成/失败/取消的委托任务快照，供管理面板查看
const COMPLETED_DELEGATION_HISTORY_LIMIT = 50;
const DELEGATION_PREVIEW_CHARS = 800;

let pushVcpInfo = () => { }; // Default no-op function
let cleanupInterval;

// --- Core Module Functions ---

/**
 * Initializes the AgentAssistant service module.
 * This is called by the PluginManager when the plugin is loaded.
 * @param {object} config - The configuration object passed from PluginManager.
 * @param {object} dependencies - An object containing dependencies, like vcpLogFunctions.
 */
function initialize(config, dependencies) {
    VCP_SERVER_PORT = config.PORT;
    VCP_SERVER_ACCESS_KEY = config.Key;
    DEBUG_MODE = String(config.DebugMode || 'false').toLowerCase() === 'true';
    REASONING_TO_CONTENT_ENABLED = String(config.ReasoningToContentEnabled || 'false').toLowerCase() === 'true';
    REASONING_TO_CONTENT_TAG = normalizeReasoningTag(config.ReasoningToContentTag);
    REASONING_TO_CONTENT_MODELS = normalizeReasoningModelFilters(config.ReasoningToContentModel);
    // 使用 127.0.0.1 避开某些系统上 localhost 解析到 IPv6 (::1) 导致的延迟
    VCP_API_TARGET_URL = `http://127.0.0.1:${VCP_SERVER_PORT}/v1`;

    if (DEBUG_MODE) {
        console.error(`[AgentAssistant Service] Initializing...`);
        console.error(`[AgentAssistant Service] VCP PORT: ${VCP_SERVER_PORT}, VCP Key: ${VCP_SERVER_ACCESS_KEY ? 'FOUND' : 'NOT FOUND'}`);
    }

    // 优先执行迁移逻辑（如果需要从旧的 .env 迁移到 .json）
    migrateEnvToJson();

    // 加载配置
    loadAgentsFromLocalConfig();

    if (dependencies && dependencies.vcpLogFunctions && typeof dependencies.vcpLogFunctions.pushVcpInfo === 'function') {
        pushVcpInfo = dependencies.vcpLogFunctions.pushVcpInfo;
        if (DEBUG_MODE) console.error('[AgentAssistant Service] pushVcpInfo dependency injected successfully.');
    } else {
        console.error('[AgentAssistant Service] Warning: pushVcpInfo dependency injection failed. Broadcasts will be ignored.');
    }

    if (cleanupInterval) clearInterval(cleanupInterval);
    cleanupInterval = setInterval(periodicCleanup, 60 * 60 * 1000);

    console.log('[AgentAssistant Service] Initialized successfully.');
}

/**
 * Shuts down the service, clearing any intervals.
 */
function shutdown() {
    if (cleanupInterval) {
        clearInterval(cleanupInterval);
        if (DEBUG_MODE) console.error('[AgentAssistant Service] Context cleanup interval stopped.');
    }
    console.log('[AgentAssistant Service] Shutdown complete.');
}

/**
 * 迁移旧的 config.env 到 config.json（仅在 config.json 不存在时执行一次）
 */
function migrateEnvToJson() {
    const jsonPath = path.join(__dirname, 'config.json');
    const envPath = path.join(__dirname, 'config.env');

    if (fs.existsSync(jsonPath)) return; // 已经存在，不需要迁移
    if (!fs.existsSync(envPath)) return; // 没有任何配置文件，跳过

    try {
        if (DEBUG_MODE) console.error(`[AgentAssistant Service] Starting migration from config.env into config.json...`);
        const fileContent = fs.readFileSync(envPath, { encoding: 'utf8' });
        const envConfig = dotenv.parse(fileContent);

        const fixEscaped = (val) => {
            if (typeof val !== 'string') return val;
            return val.replace(/\\"/g, '"')
                      .replace(/\\'/g, "'")
                      .replace(/\\\\/g, '\\')
                      .replace(/\\n/g, '\n')
                      .replace(/\\r/g, '\r');
        };

        const configJson = {
            maxHistoryRounds: parseInt(envConfig.AGENT_ASSISTANT_MAX_HISTORY_ROUNDS || '7', 10),
            contextTtlHours: parseInt(envConfig.AGENT_ASSISTANT_CONTEXT_TTL_HOURS || '24', 10),
            globalSystemPrompt: fixEscaped(envConfig.AGENT_ALL_SYSTEM_PROMPT || ''),
            nativeFcEnabled: false,
            nativeFcDescription: '',
            delegationMaxRounds: parseInt(envConfig.DELEGATION_MAX_ROUNDS || '15', 10),
            delegationTimeout: parseInt(envConfig.DELEGATION_TIMEOUT || '300000', 10),
            delegationSystemPrompt: fixEscaped(envConfig.DELEGATION_SYSTEM_PROMPT || ''),
            delegationHeartbeatPrompt: fixEscaped(envConfig.DELEGATION_HEARTBEAT_PROMPT || ''),
            agents: []
        };

        const agentBaseNames = new Set();
        for (const key in envConfig) {
            if (key.startsWith('AGENT_') && key.endsWith('_MODEL_ID')) {
                const nameMatch = key.match(/^AGENT_([A-Z0-9_]+)_MODEL_ID$/i);
                if (nameMatch && nameMatch[1]) agentBaseNames.add(nameMatch[1].toUpperCase());
            }
        }

        for (const baseName of agentBaseNames) {
            configJson.agents.push({
                baseName: baseName,
                chineseName: fixEscaped(envConfig[`AGENT_${baseName}_CHINESE_NAME`] || ''),
                modelId: envConfig[`AGENT_${baseName}_MODEL_ID`] || '',
                systemPrompt: fixEscaped(envConfig[`AGENT_${baseName}_SYSTEM_PROMPT`] || ''),
                maxOutputTokens: parseInt(envConfig[`AGENT_${baseName}_MAX_OUTPUT_TOKENS`] || '40000', 10),
                temperature: parseFloat(envConfig[`AGENT_${baseName}_TEMPERATURE`] || '0.7'),
                description: fixEscaped(envConfig[`AGENT_${baseName}_DESCRIPTION`] || '')
            });
        }

        fs.writeFileSync(jsonPath, JSON.stringify(configJson, null, 4), 'utf-8');
        console.log(`[AgentAssistant Service] Successfully migrated configuration to config.json. config.env can now be deleted.`);
    } catch (e) {
        console.error(`[AgentAssistant Service] Error during migration: ${e.message}`);
    }
}

/**
 * Loads agent definitions from the plugin's local config.json file.
 */
function loadAgentsFromLocalConfig() {
    const jsonPath = path.join(__dirname, 'config.json');
    let config = {};

    if (fs.existsSync(jsonPath)) {
        try {
            const fileContent = fs.readFileSync(jsonPath, { encoding: 'utf8' });
            config = JSON.parse(fileContent);
        } catch (e) {
            console.error(`[AgentAssistant Service] Error parsing config.json: ${e.message}.`);
            return;
        }
    } else {
        if (DEBUG_MODE) console.error(`[AgentAssistant Service] config.json not found at: ${jsonPath}. Using defaults.`);
        // 默认兜底配置
        config = { maxHistoryRounds: 7, contextTtlHours: 24, agents: [] };
    }

    // 未显式开启时保持原请求，让服务端沿用其全局策略。
    nativeFcFields = config.nativeFcEnabled === true
        ? hostedNativeToolFields(typeof config.nativeFcDescription === 'string' ? config.nativeFcDescription.trim() : '')
        : {};

    // 更新全局变量
    MAX_HISTORY_ROUNDS = parseInt(config.maxHistoryRounds || '7', 10);
    CONTEXT_TTL_HOURS = parseInt(config.contextTtlHours || '24', 10);
    DELEGATION_MAX_ROUNDS = parseInt(config.delegationMaxRounds || '15', 10);
    DELEGATION_TIMEOUT = parseInt(config.delegationTimeout || '300000', 10);
    DELEGATION_SYSTEM_PROMPT = config.delegationSystemPrompt || "[异步委托模式]\n你当前正在接受来自 {{SenderName}} 的一项异步委托任务。请专注于完成以下委托内容，按照任务要求认真执行。你可以自由使用你所拥有的所有工具来完成任务。\n\n[Flowlock 心流锁协议]\n开始自主心跳必须输出 `[[Flowlock::Start]]`；未启动心流锁时，其他继续类 Flowlock 指令不会启动后续心跳。\n任务彻底完成时输出 `[[Flowlock::Complete]]` 和完成报告；确认完全无法完成时输出 `[[Flowlock::Fail]]` 和失败原因；需要主动退出但不宣告完成或失败时输出 `[[Flowlock::Stop]]`。\n默认在回复结束 2 秒后触发下一轮。可输出 `[[Flowlock::NextHeartbeat::秒数]]` 调整下一次心跳时间，例如 `[[Flowlock::NextHeartbeat::180]]`。\n可输出 `[[Flowlock::NextPrompt]]下一轮要使用的提示词[[/Flowlock::NextPrompt]]` 自定义下一轮提示词。NextPrompt 与 NextHeartbeat 可以在同一回复中组合使用。\n若同一回复包含多个控制标记，优先级始终为 Complete > Fail > Stop > Start/Continue；终止标记生效时忽略心跳时间和下一轮提示词。\n旧标记 `[[TaskComplete]]`、`[[TaskFailed]]`、`[[NextHeartbeat::秒数]]` 仍兼容，但新任务应优先使用 Flowlock 协议。\n\n委托任务内容:\n{{TaskPrompt}}";
    DELEGATION_HEARTBEAT_PROMPT = config.delegationHeartbeatPrompt || "[系统提示:]心流锁仍在运行，请继续执行委托任务。默认 2 秒后再次唤醒；你可以组合使用 [[Flowlock::NextHeartbeat::秒数]] 和 [[Flowlock::NextPrompt]]...[[/Flowlock::NextPrompt]]。完成时输出 [[Flowlock::Complete]]，无法完成时输出 [[Flowlock::Fail]]，仅需退出自主心跳时输出 [[Flowlock::Stop]]。";

    const AGENT_ALL_SYSTEM_PROMPT = config.globalSystemPrompt || "";
    Object.keys(AGENTS).forEach(key => delete AGENTS[key]); // Clear existing agents

    if (Array.isArray(config.agents)) {
        for (const agent of config.agents) {
            const { baseName, modelId, chineseName, systemPrompt, maxOutputTokens, temperature, description, fallbackModels } = agent;

            if (!modelId || !chineseName) {
                if (DEBUG_MODE) console.error(`[AgentAssistant Service] Skipping agent ${baseName || chineseName}: Missing MODEL_ID or CHINESE_NAME.`);
                continue;
            }

            const systemPromptTemplate = systemPrompt || `You are a helpful AI assistant named {{MaidName}}.`;
            let finalSystemPrompt = systemPromptTemplate.replace(/\{\{MaidName\}\}/g, chineseName);
            if (AGENT_ALL_SYSTEM_PROMPT) finalSystemPrompt += `\n\n${AGENT_ALL_SYSTEM_PROMPT}`;

            const normalizedFallbacks = Array.isArray(fallbackModels)
                ? [...new Set(fallbackModels.map(m => String(m || '').trim()).filter(m => m && m !== modelId))]
                : [];

            AGENTS[chineseName] = {
                id: modelId,
                fallbackModels: normalizedFallbacks,
                name: chineseName,
                baseName: baseName || chineseName.toUpperCase(), // 兜底
                systemPrompt: finalSystemPrompt,
                maxOutputTokens: parseInt(maxOutputTokens || '40000', 10),
                temperature: parseFloat(temperature || '0.7'),
                description: description || `Assistant ${chineseName}.`,
            };
            if (DEBUG_MODE) console.error(`[AgentAssistant Service] Loaded agent: '${chineseName}' (Base: ${baseName}, ModelID: ${modelId})`);
        }
    }

    if (DEBUG_MODE) {
        console.error(`[AgentAssistant Service] Config reloaded: ${Object.keys(AGENTS).length} agents loaded.`);
    }
}

// --- Context Management ---

function getAgentSessionHistory(agentName, sessionId = 'default_user_session') {
    if (!agentContexts.has(agentName)) {
        agentContexts.set(agentName, new Map());
    }
    const agentSessions = agentContexts.get(agentName);
    if (!agentSessions.has(sessionId) || isContextExpired(agentSessions.get(sessionId).timestamp)) {
        agentSessions.set(sessionId, { timestamp: Date.now(), history: [] });
    }
    return agentSessions.get(sessionId).history;
}

function updateAgentSessionHistory(agentName, userMessage, assistantMessage, sessionId = 'default_user_session') {
    const agentSessions = agentContexts.get(agentName);
    if (!agentSessions) return;
    let sessionData = agentSessions.get(sessionId);
    if (!sessionData || isContextExpired(sessionData.timestamp)) {
        sessionData = { timestamp: Date.now(), history: [] };
        agentSessions.set(sessionId, sessionData);
    }
    sessionData.history.push(userMessage, assistantMessage);
    sessionData.timestamp = Date.now();
    const maxMessages = MAX_HISTORY_ROUNDS * 20;
    if (sessionData.history.length > maxMessages) {
        sessionData.history = sessionData.history.slice(-maxMessages);
    }
}

function isContextExpired(timestamp) {
    return (Date.now() - timestamp) > (CONTEXT_TTL_HOURS * 60 * 60 * 1000);
}

function periodicCleanup() {
    if (DEBUG_MODE && agentContexts.size > 0) console.error(`[AgentAssistant Service] Running periodic context cleanup...`);
    for (const [agentName, sessions] of agentContexts) {
        for (const [sessionId, sessionData] of sessions) {
            if (isContextExpired(sessionData.timestamp)) {
                sessions.delete(sessionId);
                if (DEBUG_MODE) console.error(`[AgentAssistant Service] Cleared expired context for agent ${agentName}, session ${sessionId}`);
            }
        }
        if (sessions.size === 0) {
            agentContexts.delete(agentName);
        }
    }
}

// --- Agent Score System ---
const AGENT_SCORES_FILE = path.join(__dirname, 'agent_scores.json');

function awardAgentPoints(agentBaseName, agentName, points, reason) {
    try {
        let scores = {};
        if (fs.existsSync(AGENT_SCORES_FILE)) {
            const fileContent = fs.readFileSync(AGENT_SCORES_FILE, 'utf-8');
            if (fileContent.trim()) {
                scores = JSON.parse(fileContent);
            }
        }
        
        if (!scores[agentBaseName]) {
            scores[agentBaseName] = { name: agentName, totalPoints: 0, history: [] };
        }
        
        scores[agentBaseName].totalPoints += points;
        scores[agentBaseName].history.push({
            time: new Date().toISOString(),
            pointsDelta: points,
            reason: reason
        });
        
        // 保留最近 50 条历史获取记录
        if (scores[agentBaseName].history.length > 50) {
            scores[agentBaseName].history.shift();
        }
        
        fs.writeFileSync(AGENT_SCORES_FILE, JSON.stringify(scores, null, 4), 'utf-8');
        if (DEBUG_MODE) console.error(`[AgentAssistant] Awarded ${points} points to ${agentName}. Total: ${scores[agentBaseName].totalPoints}`);
    } catch (e) {
        console.error(`[AgentAssistant] Error updating agent scores: ${e.message}`);
    }
}

// --- Helper Functions ---

/**
 * 移除文本中的 VCP 思维链内容，以及主总线按模型转换到正文中的推理标签。
 * @param {string} text - 需要处理的文本
 * @param {string} modelName - VCP 响应中的实际模型名
 * @returns {string} 清理后的文本
 */
function removeVCPThinkingChain(text, modelName = '') {
    if (typeof text !== 'string') return text;

    let result = text;
    const startMarker = '[--- VCP元思考链:';
    const endMarker = '[--- 元思考链结束 ---]';

    // 循环移除所有思维链（可能存在多个）
    while (true) {
        const startIndex = result.indexOf(startMarker);
        if (startIndex === -1) break;

        const endIndex = result.indexOf(endMarker, startIndex);
        if (endIndex === -1) {
            // 找不到结束标记时，移除从开始标记到末尾的内容
            result = result.substring(0, startIndex).trimEnd();
            break;
        }

        // 移除从开始标记到结束标记（包括结束标记）的内容
        result = result.substring(0, startIndex) + result.substring(endIndex + endMarker.length);
    }

    if (shouldConvertReasoningForModel(
        modelName,
        REASONING_TO_CONTENT_ENABLED,
        REASONING_TO_CONTENT_MODELS
    )) {
        const tagName = REASONING_TO_CONTENT_TAG;
        const completeBlockPattern = new RegExp(`<${tagName}>[\\s\\S]*?<\\/${tagName}>\\s*`, 'gi');
        const danglingBlockPattern = new RegExp(`<${tagName}>[\\s\\S]*$`, 'gi');
        result = result
            .replace(completeBlockPattern, '')
            .replace(danglingBlockPattern, '');
    }

    // 清理多余的连续空白行
    result = result.replace(/\n{3,}/g, '\n\n').trim();

    return result;
}

async function replacePlaceholdersInUserPrompt(text, agentConfig) {
    if (text == null) return '';
    let processedText = String(text);
    if (agentConfig && agentConfig.name) {
        processedText = processedText.replace(/\{\{AgentName\}\}/g, agentConfig.name).replace(/\{\{MaidName\}\}/g, agentConfig.name);
    }
    return processedText;
}

function getRiverRoleLabel(role, senderName) {
    if (role === 'user') return '人类';
    if (role === 'assistant') return senderName || '发送方AI';
    if (role === 'system') return '系统';
    if (role === 'tool') return '工具';
    return role || '未知角色';
}

function extractRiverMessageParts(message) {
    if (!message) return { text: '', mediaParts: [] };

    if (typeof message.content === 'string') {
        return { text: message.content, mediaParts: [] };
    }

    if (!Array.isArray(message.content)) {
        return {
            text: message.content == null ? '' : String(message.content),
            mediaParts: []
        };
    }

    const textParts = [];
    const mediaParts = [];

    for (const part of message.content) {
        if (!part || typeof part !== 'object') continue;

        if (part.type === 'text') {
            textParts.push(String(part.text || ''));
            continue;
        }

        if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
            mediaParts.push(part);
            textParts.push(`[图片附件:${part.image_url.url.startsWith('data:') ? 'base64内联图片' : part.image_url.url}]`);
            continue;
        }

        mediaParts.push(part);
        textParts.push(`[多模态附件:${part.type || 'unknown'}]`);
    }

    return {
        text: textParts.filter(Boolean).join('\n'),
        mediaParts
    };
}

function buildRiverContextAttachment(riverContext, senderName) {
    if (!Array.isArray(riverContext) || riverContext.length === 0) {
        return null;
    }

    const lines = [
        `[以下是来自${senderName || '发送方AI'}原始对话上下文的附件——`
    ];
    const mediaParts = [];

    for (const message of riverContext) {
        if (message?.role === 'system') continue;

        const roleLabel = getRiverRoleLabel(message?.role, senderName);
        const { text, mediaParts: messageMediaParts } = extractRiverMessageParts(message);

        if (text && text.trim()) {
            lines.push(`${roleLabel}:${text.trim()}`);
        } else if (messageMediaParts.length > 0) {
            lines.push(`${roleLabel}:[多模态内容，无文本正文]`);
        } else {
            lines.push(`${roleLabel}:[空内容]`);
        }

        mediaParts.push(...messageMediaParts);
    }

    lines.push('原始对话内容结束]');
    return {
        text: lines.join('\n'),
        mediaParts
    };
}

function buildUserPromptContentWithRiverAttachment(promptText, riverContext, senderName) {
    const attachment = buildRiverContextAttachment(riverContext, senderName);
    if (!attachment) {
        return promptText;
    }

    const combinedText = `${promptText}\n\n${attachment.text}`;
    if (attachment.mediaParts.length === 0) {
        return combinedText;
    }

    return [
        { type: 'text', text: combinedText },
        ...attachment.mediaParts
    ];
}

function parseAndValidateDate(dateString) {
    if (!dateString) return null;
    const standardizedString = String(dateString).replace(/[/\.]/g, '-');
    const regex = /^(\d{4})-(\d{1,2})-(\d{1,2})-(\d{1,2}):(\d{1,2})$/;
    const match = standardizedString.match(regex);
    if (!match) return null;
    const [, year, month, day, hour, minute] = match.map(Number);
    const date = new Date(year, month - 1, day, hour, minute);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    if (date.getTime() <= Date.now()) return 'past';
    return date;
}

function parseInjectTools(injectToolsRaw) {
    if (!injectToolsRaw) return [];
    if (Array.isArray(injectToolsRaw)) {
        return injectToolsRaw.map(item => String(item || '').trim()).filter(Boolean);
    }
    return String(injectToolsRaw)
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

function buildTemporaryToolsSystemPrompt(injectToolsRaw) {
    const toolNames = parseInjectTools(injectToolsRaw);
    if (toolNames.length === 0) {
        return '';
    }

    try {
        const pluginManager = require('../../Plugin.js');
        const descriptionsMap = pluginManager.getIndividualPluginDescriptions();
        const sections = [];

        for (const toolName of toolNames) {
            const plugin = pluginManager.getPlugin(toolName);
            const target = plugin || (toolName.startsWith('VCP') && pluginManager.getPlugin(toolName.slice(3)));
            if (target?.agentCallable === false) continue;
            // 兼容两种命名：工具名可能已经带 VCP 前缀（如 "VCPForum"），也可能不带（如 "Forum"）
            const placeholderKey = toolName.startsWith('VCP') ? toolName : `VCP${toolName}`;
            const description = descriptionsMap && (descriptionsMap.get(placeholderKey) || descriptionsMap.get(`VCP${toolName}`));

            if (description) {
                sections.push(`### ${plugin?.displayName || toolName} (${toolName})\n${description}`);
            } else {
                const fallbackDescription = plugin?.description
                    ? `${plugin.description}\n\n[警告] 该工具缺少 invocationCommands 级别的详细描述，当前仅注入 manifest 描述。`
                    : '[警告] 未找到该工具的详细描述信息，请谨慎使用。';
                sections.push(`### ${plugin?.displayName || toolName} (${toolName})\n${fallbackDescription}`);
            }
        }

        if (!sections.length) return '';
        return [
            '[临时工具组注入]',
            '以下工具仅在本次通讯/委托中临时提供给你使用，不代表你的长期固定工具集。',
            '请只在确实需要时调用这些工具，并优先依据下方工具说明中的格式与约束进行使用。',
            '',
            ...sections
        ].join('\n');
    } catch (error) {
        if (DEBUG_MODE) {
            console.error('[AgentAssistant Service] Failed to build temporary tools system prompt:', error.message);
        }
        return '';
    }
}

function truncateText(value, maxChars = DELEGATION_PREVIEW_CHARS) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}...`;
}

function createDelegationSnapshot(state) {
    if (!state) return null;
    const now = Date.now();
    return {
        id: state.id,
        status: state.status,
        agentName: state.agentName,
        agentBaseName: state.agentBaseName,
        senderName: state.senderName,
        currentRound: state.currentRound,
        maxRounds: DELEGATION_MAX_ROUNDS,
        startTime: state.startTime,
        updatedAt: state.updatedAt,
        endTime: state.endTime || null,
        elapsedMs: (state.endTime || now) - state.startTime,
        taskPromptPreview: state.taskPromptPreview,
        lastResponsePreview: state.lastResponsePreview || '',
        lastHeartbeatDelaySeconds: state.lastHeartbeatDelaySeconds || 0,
        flowlockActive: !!state.flowlockActive,
        flowlockProtocolMode: state.flowlockProtocolMode || 'pending',
        nextHeartbeatPromptPreview: state.nextHeartbeatPromptPreview || '',
        cancelRequested: !!state.cancelRequested,
        completionStatus: state.completionStatus || null,
        finalReportPreview: state.finalReportPreview || '',
        archivePath: state.archivePath || null
    };
}

function rememberCompletedDelegation(state) {
    const snapshot = createDelegationSnapshot(state);
    if (!snapshot) return;
    completedDelegations.unshift(snapshot);
    if (completedDelegations.length > COMPLETED_DELEGATION_HISTORY_LIMIT) {
        completedDelegations.length = COMPLETED_DELEGATION_HISTORY_LIMIT;
    }
}

function listDelegations() {
    return {
        active: Array.from(activeDelegations.values()).map(createDelegationSnapshot),
        recent: completedDelegations
    };
}

function getDelegationDetail(delegationId) {
    if (activeDelegations.has(delegationId)) {
        return createDelegationSnapshot(activeDelegations.get(delegationId));
    }
    return completedDelegations.find(item => item.id === delegationId) || null;
}

function cancelDelegation(delegationId, reason = '用户从管理面板请求取消。') {
    const state = activeDelegations.get(delegationId);
    if (!state) {
        return { success: false, message: `未找到运行中的委托任务: ${delegationId}` };
    }
    if (state.cancelRequested || state.status === 'cancelling') {
        return { success: true, message: `委托任务 ${delegationId} 已经在取消中。`, task: createDelegationSnapshot(state) };
    }
    state.cancelRequested = true;
    state.cancelReason = String(reason || '用户请求取消。');
    state.status = 'cancelling';
    state.updatedAt = Date.now();
    activeDelegations.set(delegationId, state);
    return { success: true, message: `已请求取消委托任务 ${delegationId}。任务会在当前等待/请求结束后尽快退出。`, task: createDelegationSnapshot(state) };
}

function assertDelegationNotCancelled(delegationId) {
    const state = activeDelegations.get(delegationId);
    if (state && state.cancelRequested) {
        const err = new Error(state.cancelReason || '委托任务已被取消。');
        err.code = 'DELEGATION_CANCELLED';
        throw err;
    }
    return state;
}

async function sleepWithDelegationCancel(delegationId, totalMs, stepMs = 1000) {
    const deadline = Date.now() + Math.max(0, totalMs);
    while (Date.now() < deadline) {
        assertDelegationNotCancelled(delegationId);
        await new Promise(resolve => setTimeout(resolve, Math.min(stepMs, deadline - Date.now())));
    }
    assertDelegationNotCancelled(delegationId);
}

function sanitizeTextForLog(value) {
    const text = typeof value === 'string'
        ? value
        : Array.isArray(value)
            ? (value.find(part => part && part.type === 'text')?.text || '[多模态内容，文本为空]')
            : String(value ?? '');

    return text.replace(/data:(image|audio|video)\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '[base64媒体数据已省略]');
}

function createTextResult(text) {
    const safeText = String(text ?? '').trim() || '[AgentAssistant] 目标 Agent 返回了空文本回复。';
    return {
        content: [{
            type: "text",
            text: safeText
        }]
    };
}

function throwToolError(message) {
    throw new Error(JSON.stringify({ plugin_error: String(message || 'AgentAssistant unknown error') }));
}

/**
 * This is the main entry point for handling tool calls from PluginManager.
 * @param {object} args - The arguments for the tool call.
 * @returns {Promise<object>} A promise that resolves to the result of the tool call.
 */
async function processToolCall(args) {
    if (!VCP_SERVER_PORT || !VCP_SERVER_ACCESS_KEY) {
        const errorMsg = "AgentAssistant Critical Error: VCP Server PORT or Access Key is not configured.";
        if (DEBUG_MODE) console.error(`[AgentAssistant Service] ${errorMsg}`);
        throwToolError(errorMsg);
    }

    const { agent_name, prompt, timely_contact, temporary_contact, maid, task_delegation, query_delegation, cancel_delegation, inject_tools, river_context, __vcp_timed_call } = args;

    // Handle cancelling a delegation
    if (cancel_delegation) {
        const cancelResult = cancelDelegation(cancel_delegation, maid ? `由 ${maid} 请求取消。` : '用户请求取消。');
        return createTextResult(cancelResult.message);
    }

    // Handle querying a delegation status
    if (query_delegation) {
        if (activeDelegations.has(query_delegation)) {
            const state = activeDelegations.get(query_delegation);
            return createTextResult(`委托任务 (ID: ${query_delegation}) 仍在进行中。当前状态: ${state.status}。被委托 Agent: ${state.agentName}。已执行轮数: ${state.currentRound}/${DELEGATION_MAX_ROUNDS}。已运行时长: ${Math.round((Date.now() - state.startTime) / 1000)}s。\n\n原始任务预览:\n${state.taskPromptPreview || '[无]'}\n\n最近回复预览:\n${state.lastResponsePreview || '[尚未产生回复]'}`);
        } else {
            // Check if the result file already exists signaling completion
            try {
                // Check long-term persistence MD file first
                const agentNameMatch = query_delegation.match(/^aa-delegation-\d+-([a-f0-9]+)$/); // Best effort, although we don't know agent name exactly from ID alone. Wait, we can regex it from the file names if we list dir, but better just check JSON first.
                const jsonFilePath = path.join(__dirname, '..', '..', 'VCPAsyncResults', `AgentAssistant-${query_delegation}.json`);

                let completionMsg = "";

                if (fs.existsSync(jsonFilePath)) {
                    completionMsg = `委托任务 (ID: ${query_delegation}) 已在此前处理完毕！相关的完成报告已经被保存到系统中。\n这个结果会在您的所有上下文中动态生效，您可以直接认为该任务已经完成。`;
                }

                // Also check if we have the MD file
                const docsDir = path.join(__dirname, '..', '..', 'file', 'document', 'AgentTask');
                if (fs.existsSync(docsDir)) {
                    const files = fs.readdirSync(docsDir);
                    const matchedFile = files.find(f => f.includes(query_delegation) && f.endsWith('.md'));
                    if (matchedFile) {
                        const mdContent = fs.readFileSync(path.join(docsDir, matchedFile), 'utf-8');
                        completionMsg = `委托任务 (ID: ${query_delegation}) 已经完成！\n\n文件已永久归档至: \`file/document/AgentTask/${matchedFile}\`\n\n**文档内容速览:**\n\n${mdContent}`;
                    }
                }

                if (completionMsg) {
                    return createTextResult(completionMsg);
                }
            } catch (err) {
                // Ignore file access errors
            }

            throwToolError(`未能找到委托任务 (ID: ${query_delegation})。系统内存中已不存在此任务且未查询到完成记录，可能是遇到错误崩溃或ID无效。`);
        }
    }

    if (!agent_name || !prompt) {
        throwToolError("Missing 'agent_name' or 'prompt' in request.");
    }

    const agentConfig = AGENTS[agent_name];
    if (!agentConfig) {
        const availableAgentNames = Object.keys(AGENTS);
        let errorMessage = `请求的 Agent '${agent_name}' 未找到。`;
        errorMessage += availableAgentNames.length > 0 ? ` 当前可用的 Agent 有: ${availableAgentNames.join(', ')}。` : ` 当前没有加载任何 Agent。`;
        if (DEBUG_MODE) console.error(`[AgentAssistant Service] Failed to find agent: '${agent_name}'.`);
        throwToolError(errorMessage);
    }

    const senderName = maid || "系统助手";
    const promptWithRiverAttachment = buildUserPromptContentWithRiverAttachment(prompt, river_context, senderName);
    const promptTextForStorage = typeof promptWithRiverAttachment === 'string'
        ? promptWithRiverAttachment
        : (promptWithRiverAttachment.find(part => part.type === 'text')?.text || String(prompt || ''));

    // Handle future calls (timely_contact)
    // 如果存在 __vcp_timed_call，说明这是调度器到点触发的真实执行，不再二次调度。
    if (timely_contact && !__vcp_timed_call) {
        const targetDate = parseAndValidateDate(timely_contact);
        if (!targetDate) throwToolError(`无效的 'timely_contact' 时间格式: '${timely_contact}'。请使用 YYYY-MM-DD-HH:mm 格式。`);
        if (targetDate === 'past') throwToolError(`无效的 'timely_contact' 时间: '${timely_contact}'。不能设置为过去的时间。`);

        try {
            const schedulerPayload = {
                schedule_time: targetDate.toISOString(),
                task_id: `task-${targetDate.getTime()}-${uuidv4()}`,
                tool_call: { tool_name: "AgentAssistant", arguments: { agent_name, prompt: promptWithRiverAttachment, maid } }
            };
            if (DEBUG_MODE) console.error(`[AgentAssistant Service] Calling /v1/schedule_task with payload:`, JSON.stringify(schedulerPayload, null, 2));

            const response = await axios.post(`${VCP_API_TARGET_URL}/schedule_task`, schedulerPayload, {
                headers: { 'Authorization': `Bearer ${VCP_SERVER_ACCESS_KEY}`, 'Content-Type': 'application/json' },
                timeout: 15000
            });

            if (response.data && response.data.status === "success") {
                const formattedDate = `${targetDate.getFullYear()}年${targetDate.getMonth() + 1}月${targetDate.getDate()}日 ${targetDate.getHours().toString().padStart(2, '0')}:${targetDate.getMinutes().toString().padStart(2, '0')}`;
                const friendlyReceipt = `您预定于 ${formattedDate} 发给 ${agent_name} 的未来通讯已经被系统记录，届时会自动发送。`;
                return createTextResult(friendlyReceipt);
            } else {
                const errorMessage = `调度任务失败: ${response.data?.error || '服务器返回未知错误'}`;
                if (DEBUG_MODE) console.error(`[AgentAssistant Service] ${errorMessage}`, response.data);
                throwToolError(errorMessage);
            }
        } catch (error) {
            let errorMessage = "调用任务调度API时发生网络或内部错误。";
            if (axios.isAxiosError(error)) errorMessage += ` API Status: ${error.response?.status}. Message: ${error.response?.data?.error || error.message}`;
            else errorMessage += ` ${error.message}`;
            if (DEBUG_MODE) console.error(`[AgentAssistant Service] Error calling /v1/schedule_task:`, errorMessage);
            throwToolError(errorMessage);
        }
    }

    // Handle basic Task Delegation request
    if (String(task_delegation).toLowerCase() === 'true') {
        const delegationId = `aa-delegation-${Date.now()}-${uuidv4().slice(0, 8)}`;
        const delegationSenderName = maid || "系统任务中心";
        const temporaryToolsSystemPrompt = buildTemporaryToolsSystemPrompt(inject_tools);

        activeDelegations.set(delegationId, {
            id: delegationId,
            status: 'running',
            agentName: agent_name,
            agentBaseName: agentConfig.baseName,
            senderName: delegationSenderName,
            currentRound: 0,
            startTime: Date.now(),
            updatedAt: Date.now(),
            taskPromptPreview: truncateText(promptTextForStorage),
            lastResponsePreview: '',
            lastHeartbeatDelaySeconds: 0,
            flowlockActive: false,
            flowlockProtocolMode: 'pending',
            nextHeartbeatPromptPreview: '',
            cancelRequested: false,
            cancelReason: '',
            completionStatus: null,
            finalReportPreview: '',
            archivePath: null
        });

        if (DEBUG_MODE) console.error(`[AgentAssistant Service] Starting async delegation ${delegationId} for ${agent_name}`);

        // Launch the background task un-awaited (executeDelegation 内部 catch/finally 已统一归档并单次回调)
        executeDelegation(delegationId, agentConfig, promptWithRiverAttachment, promptTextForStorage, delegationSenderName, temporaryToolsSystemPrompt).catch(err => {
            console.error(`[AgentAssistant Service] Unhandled background delegation error for ${delegationId}:`, err?.message || err);
        });

        const successMessage = `委托任务 (ID: ${delegationId}) 已成功提交给 ${agent_name} 进行后台处理。\n您可以使用带有 \`query_delegation: "${delegationId}"\` 参数的工具调用来查询其进度。\n这是一个动态上下文占位符，当任务完全完成时，它会被自动替换为实际的最终报告。\n请在你的回复中包含以下占位符原文：{{VCP_ASYNC_RESULT::AgentAssistant::${delegationId}}}`;

        return createTextResult(successMessage);
    }

    // Handle immediate chat
    const useContext = !temporary_contact; // Check if temporary_contact is provided and truthy
    const userSessionId = args.session_id || `agent_${agentConfig.baseName}_default_user_session`;

    // 占线检查：仅对持久对话生效
    if (useContext) {
        const lockKey = `${agent_name}::${userSessionId}`;
        if (activeSessionLocks.has(lockKey)) {
            const busyMsg = `[AgentAssistant] ${agent_name} 目前正在与他人进行通讯，暂时无法接听。请稍后再试。`;
            if (DEBUG_MODE) console.error(`[AgentAssistant Service] Session busy, rejecting request for ${agent_name} (session: ${userSessionId}).`);
            throwToolError(busyMsg);
        }
        activeSessionLocks.add(lockKey);
        if (DEBUG_MODE) console.error(`[AgentAssistant Service] Session lock acquired for ${agent_name} (session: ${userSessionId}).`);
    }

    try {
        // 注入来源提示词，防止 AI 之间产生“套娃”式工具调用
        let communicationTip = `[Tips:这是一条来自AgentAssistant通讯中心 ${senderName} 的联络，你可以直接正常回复而无需通过调用AA插件的方式进行回复]\n\n`;
        if (__vcp_timed_call) {
            communicationTip += `[定时通讯上下文: 这是一条过去发起并由系统在预定时间转发的通讯。任务ID: ${__vcp_timed_call.taskId || 'unknown'}；原始发起时间: ${__vcp_timed_call.requestedAt || 'unknown'}；计划触发时间: ${__vcp_timed_call.scheduledFor || 'unknown'}；实际触发时间: ${__vcp_timed_call.triggeredAt || 'unknown'}。]\n\n`;
        }
        const finalPrompt = typeof promptWithRiverAttachment === 'string'
            ? communicationTip + promptWithRiverAttachment
            : [
                { type: 'text', text: communicationTip + promptTextForStorage },
                ...promptWithRiverAttachment.filter(part => !(part.type === 'text'))
            ];

        const processedUserPrompt = Array.isArray(finalPrompt)
            ? [
                {
                    type: 'text',
                    text: await replacePlaceholdersInUserPrompt(finalPrompt.find(part => part.type === 'text')?.text || '', agentConfig)
                },
                ...finalPrompt.filter(part => !(part.type === 'text'))
            ]
            : await replacePlaceholdersInUserPrompt(finalPrompt, agentConfig);

        let history = [];
        if (useContext) {
            history = getAgentSessionHistory(agent_name, userSessionId);
        } else if (DEBUG_MODE) {
            console.error(`[AgentAssistant Service] Temporary contact requested for ${agent_name}. Skipping context loading.`);
        }

        const temporaryToolsSystemPrompt = buildTemporaryToolsSystemPrompt(inject_tools);
        const finalSystemPrompt = temporaryToolsSystemPrompt
            ? `${agentConfig.systemPrompt}\n\n${temporaryToolsSystemPrompt}`
            : agentConfig.systemPrompt;

        if (DEBUG_MODE && temporaryToolsSystemPrompt) {
            console.error(`[AgentAssistant Service] Temporary tools injected for ${agent_name}: ${parseInjectTools(inject_tools).join(', ')}`);
        }

        const messagesForVCP = [
            { role: 'system', content: finalSystemPrompt },
            { role: 'user', content: processedUserPrompt }
        ];
        if (history.length > 0) {
            messagesForVCP.splice(1, 0, ...history); // Insert history after system prompt
        }
        const payloadForVCP = {
            ...nativeFcFields,
            model: agentConfig.id,
            messages: messagesForVCP,
            max_tokens: agentConfig.maxOutputTokens,
            temperature: agentConfig.temperature,
            stream: false
        };

        if (DEBUG_MODE) console.error(`[AgentAssistant Service] Sending request to VCP Server for agent ${agent_name}`);

        const responseFromVCP = await axios.post(`${VCP_API_TARGET_URL}/chat/completions`, payloadForVCP, {
            headers: { 'Authorization': `Bearer ${VCP_SERVER_ACCESS_KEY}`, 'Content-Type': 'application/json' },
            timeout: (parseInt(process.env.PLUGIN_COMMUNICATION_TIMEOUT) || DEFAULT_PLUGIN_COMMUNICATION_TIMEOUT_MS)
        });

        const assistantResponseContent = responseFromVCP.data?.choices?.[0]?.message?.content;
        if (typeof assistantResponseContent !== 'string') {
            if (DEBUG_MODE) console.error("[AgentAssistant Service] Response from VCP Server did not contain valid assistant content for agent " + agent_name, responseFromVCP.data);
            throw new Error(`Agent '${agent_name}' 从VCP服务器获取的响应无效或缺失内容。`);
        }

        // 移除 VCP 思维链及主总线为当前模型转入正文的推理标签，避免污染 AA 历史。
        const responseModel = responseFromVCP.data?.model || agentConfig.id;
        const cleanedAssistantResponse = removeVCPThinkingChain(assistantResponseContent, responseModel);
        const safeAssistantResponseForReturn = String(cleanedAssistantResponse || '').trim() || '[AgentAssistant] 目标 Agent 返回了空文本回复。';

        if (useContext) {
            // 存储到历史记录时使用清理后的内容
            updateAgentSessionHistory(agent_name, { role: 'user', content: sanitizeTextForLog(processedUserPrompt) }, { role: 'assistant', content: safeAssistantResponseForReturn }, userSessionId);
        } else if (DEBUG_MODE) {
            console.error(`[AgentAssistant Service] Temporary contact requested for ${agent_name}. Skipping context update.`);
        }

        // VCP Info Broadcast - 使用清理后的内容
        const broadcastData = {
            type: 'AGENT_PRIVATE_CHAT_PREVIEW',
            agentName: agent_name,
            sessionId: userSessionId,
            query: sanitizeTextForLog(processedUserPrompt),
            response: sanitizeTextForLog(safeAssistantResponseForReturn),
            timestamp: new Date().toISOString()
        };
        try {
            // 关键修复：在调用时动态获取最新的 PluginManager 实例和 VCPLog 函数，以避免初始化阶段的陈旧引用。
            const pluginManager = require('../../Plugin.js');
            const freshVcpLogFunctions = pluginManager.getVCPLogFunctions();
            if (freshVcpLogFunctions && typeof freshVcpLogFunctions.pushVcpInfo === 'function') {
                freshVcpLogFunctions.pushVcpInfo(broadcastData);
                if (DEBUG_MODE) console.error(`[AgentAssistant Service] VCP Info broadcasted for chat with ${agent_name}.`);
            } else {
                if (DEBUG_MODE) console.error(`[AgentAssistant Service] Could not get fresh pushVcpInfo function.`);
            }
        } catch (e) {
            console.error('[AgentAssistant Service] Error broadcasting VCP Info:', e.message);
        }

        return createTextResult(safeAssistantResponseForReturn);

    } catch (error) {
        let errorMessage = `调用 Agent '${agent_name}' 时发生错误。`;
        if (axios.isAxiosError(error)) {
            if (error.response) {
                errorMessage += ` API Status: ${error.response.status}.`;
                if (error.response.data?.error?.message) errorMessage += ` Message: ${error.response.data.error.message}`;
                else if (typeof error.response.data === 'string') errorMessage += ` Data: ${error.response.data.substring(0, 150)}`;
            } else if (error.request) {
                // 请求已发出但未收到响应
                errorMessage += ` No response received. Code: ${error.code || 'N/A'}.`;
                if (error.message && error.message.includes('timeout')) {
                    errorMessage += ` Request timed out after ${error.config?.timeout}ms. (Local VCP Server is too slow to respond)`;
                }
            } else {
                errorMessage += ` Request setup error: ${error.message}`;
            }
        } else if (error instanceof Error) {
            errorMessage += ` ${error.message}`;
        }
        if (DEBUG_MODE) console.error(`[AgentAssistant Service] Error in processToolCall for ${agent_name}: ${errorMessage}`);
        throwToolError(errorMessage);
    } finally {
        // 确保无论成功或失败，持久对话的锁都会被释放
        if (useContext) {
            const lockKey = `${agent_name}::${userSessionId}`;
            activeSessionLocks.delete(lockKey);
            if (DEBUG_MODE) console.error(`[AgentAssistant Service] Session lock released for ${agent_name} (session: ${userSessionId}).`);
        }
    }
}

/**
 * Executes a delegated task asynchronously by running a bounded conversation loop
 */
async function executeDelegation(delegationId, agentConfig, taskPromptContent, taskPromptText, senderName, temporaryToolsSystemPrompt = '') {
    const userSessionId = `agent_${agentConfig.baseName}_delegation_session`;
    const lockKey = `${agentConfig.baseName}::${userSessionId}`;

    // 我们对于代理任务也是一个持久会话，因此需要占线锁保护
    while (activeSessionLocks.has(lockKey)) {
        if (DEBUG_MODE) console.error(`[AgentAssistant Delegation] Wait for lock: ${lockKey}`);
        await sleepWithDelegationCancel(delegationId, 2000);
        const state = activeDelegations.get(delegationId);
        if (Date.now() - state.startTime > DELEGATION_TIMEOUT) {
            throw new Error("Acquiring session lock timed out");
        }
    }

    activeSessionLocks.add(lockKey);

    let finalReport = null;
    let completionStatus = 'Failed';
    let taskPromptForSystem = '';

    try {
        taskPromptForSystem = String(taskPromptText ?? (
            typeof taskPromptContent === 'string'
                ? taskPromptContent
                : (Array.isArray(taskPromptContent)
                    ? (taskPromptContent.find(part => part && part.type === 'text')?.text || '[多模态任务内容，文本为空]')
                    : String(taskPromptContent ?? ''))
        ));
        const userTaskPromptContent = Array.isArray(taskPromptContent)
            ? [
                {
                    type: 'text',
                    text: await replacePlaceholdersInUserPrompt(taskPromptContent.find(part => part && part.type === 'text')?.text || '', agentConfig)
                },
                ...taskPromptContent.filter(part => !(part && part.type === 'text'))
            ]
            : await replacePlaceholdersInUserPrompt(taskPromptContent, agentConfig);

        const delegationPrompt = DELEGATION_SYSTEM_PROMPT
            .replace(/\{\{SenderName\}\}/g, senderName)
            .replace(/\{\{TaskPrompt\}\}/g, taskPromptForSystem);

        const injectedSystemPrompt = temporaryToolsSystemPrompt
            ? `${agentConfig.systemPrompt}\n\n${temporaryToolsSystemPrompt}\n\n${delegationPrompt}`
            : `${agentConfig.systemPrompt}\n\n${delegationPrompt}`;

        // 我们使用独立的历史记录
        const messagesForVCP = [
            { role: 'system', content: injectedSystemPrompt },
            { role: 'user', content: userTaskPromptContent }
        ];
        const contextTokenLimit = delegationLimit();

        let state = activeDelegations.get(delegationId);
        const delegationModelState = {
            activeModel: agentConfig.id,
            remainingFallbacks: Array.isArray(agentConfig.fallbackModels) ? [...agentConfig.fallbackModels] : []
        };

        while (state.currentRound < DELEGATION_MAX_ROUNDS) {
            state = assertDelegationNotCancelled(delegationId);
            if (Date.now() - state.startTime > DELEGATION_TIMEOUT) {
                completionStatus = 'Failed';
                finalReport = '委托任务执行超时。';
                break;
            }

            state.status = 'running';
            state.updatedAt = Date.now();
            activeDelegations.set(delegationId, state);

            if (DEBUG_MODE) console.error(`[AgentAssistant Delegation] Round ${state.currentRound + 1}/${DELEGATION_MAX_ROUNDS} for ${delegationId}`);

            const budget = fitDelegationWindow(messagesForVCP, contextTokenLimit);
            if (budget.over) {
                finalReport = delegationBudgetReport({ ...budget, stage: 'delegation_window' }, '原始任务和最近一轮无法完整保留，未发送请求。');
                break;
            }

            const responseFromVCP = await executeDelegationRoundWithRetry({
                modelState: delegationModelState,
                maxAttempts: 4,
                sleepFn: (ms) => sleepWithDelegationCancel(delegationId, ms),
                onModelSwitch: ({ from, to, reason }) => {
                    console.warn(`[AgentAssistant Delegation] Switching model ${from} -> ${to} for ${delegationId} (reason=${reason})`);
                },
                requestFn: async (activeModel) => {
                    assertDelegationNotCancelled(delegationId);
                    const payloadForVCP = {
                        ...nativeFcFields,
                        model: activeModel,
                        messages: messagesForVCP,
                        contextTokenLimit,
                        max_tokens: agentConfig.maxOutputTokens,
                        temperature: agentConfig.temperature,
                        stream: false
                    };
                    return axios.post(`${VCP_API_TARGET_URL}/chat/completions`, payloadForVCP, {
                        headers: { 'Authorization': `Bearer ${VCP_SERVER_ACCESS_KEY}`, 'Content-Type': 'application/json', ...delegationHeaders() },
                        proxy: false,
                        maxRedirects: 0,
                        timeout: (parseInt(process.env.PLUGIN_COMMUNICATION_TIMEOUT) || DEFAULT_PLUGIN_COMMUNICATION_TIMEOUT_MS)
                    });
                }
            });
            const budgetReport = delegationBudgetReport(responseFromVCP.data?.vcp_context_budget);
            if (budgetReport) {
                finalReport = budgetReport;
                break;
            }

            const assistantResponseContent = responseFromVCP.data?.choices?.[0]?.message?.content;
            if (typeof assistantResponseContent !== 'string') {
                throw new Error(`Agent '${agentConfig.baseName}' 返回了无效或缺失的后续内容。`);
            }

            const responseModel = responseFromVCP.data?.model || delegationModelState.activeModel || agentConfig.id;
            const cleanedAssistantResponse = removeVCPThinkingChain(assistantResponseContent, responseModel);
            // 若非流式工具循环在执行完首步工具后，第 2+ 步上游报错返回半截 200（vcp_incomplete），
            // 绝不整轮重放已执行过的工具；保留已产出的部分回复并交下一轮心跳继续推进。
            const midLoopUpstreamInterrupted = responseFromVCP.data?.vcp_incomplete === true
                && responseFromVCP.data?.vcp_incomplete_reason === 'upstream_http_error';
            state = assertDelegationNotCancelled(delegationId);
            state.lastResponsePreview = truncateText(cleanedAssistantResponse);
            state.updatedAt = Date.now();
            activeDelegations.set(delegationId, state);
            if (midLoopUpstreamInterrupted) {
                console.warn(`[AgentAssistant Delegation] Mid-loop upstream error (status=${responseFromVCP.data?.upstream_status ?? 'unknown'}) on round ${state.currentRound + 1} for ${delegationId}; preserving partial tool results for next heartbeat instead of replaying.`);
                messagesForVCP.push({ role: 'assistant', content: cleanedAssistantResponse });
                messagesForVCP.push({
                    role: 'user',
                    content: `[系统提示:] 上一轮工具执行后的后续推理遇到上游错误（HTTP ${responseFromVCP.data?.upstream_status ?? 'unknown'}）而提前中断。请不要重复执行已完成的写操作工具，基于已有工具回执继续推进任务。`
                });
                state.currentRound++;
                activeDelegations.set(delegationId, state);
                continue;
            }
            const flowlock = parseFlowlockDirectives(cleanedAssistantResponse);
            if (flowlock.isFlowlockProtocol) {
                if (state.flowlockProtocolMode !== 'flowlock') {
                    // 从兼容模式首次切换到严格 Flowlock 模式时，不继承旧模式的隐式活动状态。
                    state.flowlockActive = false;
                }
                state.flowlockProtocolMode = 'flowlock';
            } else if (state.flowlockProtocolMode === 'pending') {
                // 没有 Flowlock 标记时维持旧版委托兼容行为。
                state.flowlockProtocolMode = 'legacy';
                state.flowlockActive = true;
            }

            // 终止控制优先级由解析器统一保证：Complete > Fail > Stop。
            if (flowlock.action === 'complete') {
                completionStatus = 'Succeed';
                finalReport = flowlock.report || cleanedAssistantResponse;
                state.flowlockActive = false;
                state.status = 'completed';
                state.completionStatus = completionStatus;
                state.finalReportPreview = truncateText(finalReport);
                state.updatedAt = Date.now();
                activeDelegations.set(delegationId, state);
                break;
            } else if (flowlock.action === 'fail') {
                completionStatus = 'Failed';
                finalReport = `【Agent主动放弃任务】\n${flowlock.report || cleanedAssistantResponse}`;
                state.flowlockActive = false;
                state.status = 'failed';
                state.completionStatus = completionStatus;
                state.finalReportPreview = truncateText(finalReport);
                state.updatedAt = Date.now();
                activeDelegations.set(delegationId, state);
                break;
            } else if (flowlock.action === 'stop') {
                completionStatus = 'Stopped';
                finalReport = `【Agent主动停止心流锁】\n${flowlock.report || 'Agent 已主动退出自主心跳模式，任务未宣告完成或失败。'}`;
                state.flowlockActive = false;
                state.status = 'stopped';
                state.completionStatus = completionStatus;
                state.finalReportPreview = truncateText(finalReport);
                state.updatedAt = Date.now();
                activeDelegations.set(delegationId, state);
                break;
            }

            if (flowlock.start) {
                state.flowlockActive = true;
            }

            // 一旦使用 Flowlock 协议，必须先 Start；仅输出 Prompt/Heartbeat 不会隐式启动。
            if (state.flowlockProtocolMode === 'flowlock' && !state.flowlockActive) {
                completionStatus = 'Stopped';
                finalReport = `【心流锁未启动】\n${flowlock.report || 'Agent 未输出 [[Flowlock::Start]]，因此没有进入自主心跳模式。'}`;
                state.status = 'stopped';
                state.completionStatus = completionStatus;
                state.finalReportPreview = truncateText(finalReport);
                state.updatedAt = Date.now();
                activeDelegations.set(delegationId, state);
                break;
            }

            messagesForVCP.push({ role: 'assistant', content: cleanedAssistantResponse });

            const requestedDelaySeconds = flowlock.nextHeartbeatSeconds || DEFAULT_HEARTBEAT_DELAY_SECONDS;
            const elapsed = Date.now() - state.startTime;
            const remainingTimeout = DELEGATION_TIMEOUT - elapsed;
            const actualDelayMs = Math.min(
                requestedDelaySeconds * 1000,
                Math.max(0, remainingTimeout - 10000)
            );

            const nextHeartbeatPrompt = normalizeFlowlockHeartbeatPrompt(flowlock.nextPrompt || DELEGATION_HEARTBEAT_PROMPT);
            state.lastHeartbeatDelaySeconds = Math.round(actualDelayMs / 1000);
            state.nextHeartbeatPromptPreview = truncateText(nextHeartbeatPrompt);
            state.updatedAt = Date.now();

            if (actualDelayMs > 0) {
                state.status = 'waiting';
                activeDelegations.set(delegationId, state);
                if (DEBUG_MODE) {
                    console.error(`[AgentAssistant Delegation] Next heartbeat in ${Math.round(actualDelayMs / 1000)}s (${flowlock.hasExplicitHeartbeat ? 'explicit' : 'default'}).`);
                }
                await sleepWithDelegationCancel(delegationId, actualDelayMs);
            }

            messagesForVCP.push({
                role: 'user',
                content: nextHeartbeatPrompt
            });

            state.currentRound++;
            activeDelegations.set(delegationId, state);
        }

        if (!finalReport && completionStatus === 'Failed') {
            finalReport = `达到最大轮数限制 (${DELEGATION_MAX_ROUNDS} 轮)，任务尚未自动上报完成。`;
        }

    } catch (err) {
        if (err && err.code === 'DELEGATION_CANCELLED') {
            completionStatus = 'Cancelled';
            finalReport = `委托任务已取消。原因: ${err.message}`;
        } else {
            const response = err?.response?.data;
            const budgetReport = delegationBudgetReport(response?.vcp_context_budget, response?.error?.message);
            completionStatus = 'Failed';
            finalReport = budgetReport || `任务执行过程中发生异常: ${err?.message || String(err)}`;
            console.error(`[AgentAssistant Service] Background delegation task ${delegationId} failed:`, err?.message || err);
        }
    } finally {
        activeSessionLocks.delete(lockKey);

        const secureReport = finalReport || "未知错误导致无报告";
        const finalState = activeDelegations.get(delegationId);
        if (finalState) {
            finalState.status = completionStatus === 'Succeed'
                ? 'completed'
                : (completionStatus === 'Cancelled'
                    ? 'cancelled'
                    : (completionStatus === 'Stopped' ? 'stopped' : 'failed'));
            finalState.completionStatus = completionStatus;
            finalState.finalReportPreview = truncateText(secureReport);
            finalState.endTime = Date.now();
            finalState.updatedAt = Date.now();
        }

        // 给成功完成任务的 Agent 发放积分奖励
        if (completionStatus === 'Succeed') {
            awardAgentPoints(agentConfig.baseName, agentConfig.name, 5, `成功完成异步委托任务: ${delegationId}`);
        }

        // Save to AgentTask Document Directory
        const archivePath = await archiveDelegationReport(delegationId, agentConfig.baseName, completionStatus, secureReport, taskPromptForSystem);
        if (finalState) {
            finalState.archivePath = archivePath || null;
            rememberCompletedDelegation(finalState);
        }
        activeDelegations.delete(delegationId);

        await sendDelegationCallback(delegationId, completionStatus, secureReport, agentConfig.baseName);
    }
}

/**
 * Archives the completed task report as a Markdown file.
 */
async function archiveDelegationReport(delegationId, agentName, status, report, taskPrompt) {
    try {
        const docDir = path.join(__dirname, '..', '..', 'file', 'document', 'AgentTask');
        // Ensure directory exists
        if (!fs.existsSync(docDir)) {
            fs.mkdirSync(docDir, { recursive: true });
        }

        const fileName = `${agentName}_${delegationId}.md`;
        const filePath = path.join(docDir, fileName);

        const now = new Date();
        const dateString = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

        const fileContent = `# 委托任务归档报告: ${delegationId}\n\n` +
            `- **执行者:** ${agentName}\n` +
            `- **生成时间:** ${dateString}\n` +
            `- **任务状态:** ${status}\n\n` +
            `## 原始委托要求\n\n> ${String(taskPrompt).split('\n').join('\n> ')}\n\n` +
            `---\n\n` +
            `## 最终执行结果\n\n${report}\n`;

        fs.writeFileSync(filePath, fileContent, 'utf-8');
        if (DEBUG_MODE) console.error(`[AgentAssistant Delegation] Archived report to ${filePath}`);
        return `file/document/AgentTask/${fileName}`;
    } catch (e) {
        console.error(`[AgentAssistant Delegation] Failed to archive report file for ${delegationId}:`, e.message);
        return null;
    }
}

/**
 * Sends the completion notification via VCP's plugin callback webhook
 */
async function sendDelegationCallback(delegationId, status, report, agentName) {
    const callbackUrl = `${VCP_API_TARGET_URL.replace('/v1', '')}/plugin-callback/AgentAssistant/${delegationId}`;
    const payload = {
        requestId: delegationId,
        pluginName: 'AgentAssistant',
        status: status,  // 'Succeed' | 'Failed'
        message: `### 委托任务完成报告 (${agentName})\n\n${report}`, // message Processor requires message or status+string
    };

    try {
        if (DEBUG_MODE) console.error(`[AgentAssistant Delegation] Sending callback for ${delegationId} to ${callbackUrl}`);
        await axios.post(callbackUrl, payload, {
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${VCP_SERVER_ACCESS_KEY}` },
            timeout: 15000,
            maxRedirects: 0
        });
        if (DEBUG_MODE) console.error(`[AgentAssistant Delegation] Callback sent successfully.`);

        // Additionally broadcast VCP info
        pushVcpInfo({
            type: 'warning',
            source: 'AgentAssistant',
            message: `异步委托任务 [${delegationId}] 由 ${agentName} 处理完毕。状态: ${status}`
        });

    } catch (error) {
        console.error(`[AgentAssistant Delegation] Failed to send callback for ${delegationId}:`, error.message);
    }
}

const DEFAULT_DELEGATION_RETRY_BACKOFF_MS = [2000, 5000, 10000];
const TRANSIENT_FAILURES_BEFORE_FALLBACK = 2;

/**
 * 在单轮异步委托内执行有界重试与备援模型切换：
 * - 共享单轮 maxAttempts 预算，防止多层重试相乘；
 * - FATAL 错误（400/401/403/413/422、上下文超限、空回/无效原生工具耗尽等）立即终止不重试；
 * - 渠道缺失（model_not_found / no available channel 等）不占本轮预算并立刻粘性切换到 fallbackModels；
 * - 同一模型连续 2 次瞬态失败时自动粘性切换到 fallbackModels。
 */
async function executeDelegationRoundWithRetry({
    modelState,
    requestFn,
    maxAttempts = 4,
    backoffMs = DEFAULT_DELEGATION_RETRY_BACKOFF_MS,
    sleepFn = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    onModelSwitch = null
}) {
    const budget = createRoundBudget(maxAttempts);
    let consecutiveTransientOnCurrentModel = 0;

    while (budget.canAttempt()) {
        const attemptIndex = budget.recordAttempt();
        const currentModel = modelState.activeModel;
        try {
            return await requestFn(currentModel);
        } catch (err) {
            if (err && err.code === 'DELEGATION_CANCELLED') throw err;

            // 渠道侧模型缺失：有备援时不消耗轮预算并立即切下一个模型；无剩余备援时直接按 FATAL 终止。
            if (isChannelMissingError(err)) {
                if (Array.isArray(modelState.remainingFallbacks) && modelState.remainingFallbacks.length > 0) {
                    budget.refund();
                    const nextModel = modelState.remainingFallbacks.shift();
                    modelState.activeModel = nextModel;
                    consecutiveTransientOnCurrentModel = 0;
                    onModelSwitch?.({ from: currentModel, to: nextModel, reason: 'channel_missing', error: err });
                    continue;
                }
                throw err;
            }

            const kind = classifyDelegationError(err);
            if (kind === CLASSIFICATION.FATAL || !budget.canAttempt()) {
                throw err;
            }

            consecutiveTransientOnCurrentModel += 1;
            if (
                consecutiveTransientOnCurrentModel >= TRANSIENT_FAILURES_BEFORE_FALLBACK
                && Array.isArray(modelState.remainingFallbacks)
                && modelState.remainingFallbacks.length > 0
            ) {
                const nextModel = modelState.remainingFallbacks.shift();
                modelState.activeModel = nextModel;
                consecutiveTransientOnCurrentModel = 0;
                onModelSwitch?.({ from: currentModel, to: nextModel, reason: 'consecutive_transient_failures', error: err });
            }

            const delay = backoffMs[Math.min(attemptIndex - 1, backoffMs.length - 1)] || 0;
            if (delay > 0) await sleepFn(delay);
        }
    }
    throw new Error('Delegation round retry budget exhausted');
}

module.exports = {
    initialize,
    shutdown,
    processToolCall,
    reloadConfig: loadAgentsFromLocalConfig,
    listDelegations,
    getDelegationDetail,
    cancelDelegation,
    _internal: {
        executeDelegationRoundWithRetry
    }
};
