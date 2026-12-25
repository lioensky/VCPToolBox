// routes/protocolBridge.js
// 协议桥接路由：将 OpenAI Responses API、Anthropic Messages、Gemini GenerateContent
// 格式的请求转换为标准 v1/chat/completions messages 数组，内部转发到主服务器处理链路。
// 这样所有 VCP 能力（插件、RAG、角色分割等）对所有协议客户端透明可用。

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const {
    REASONING_KEYS,
    extractReasoningTextFromSources
} = require('../modules/reasoningContentAdapter.js');

const DEBUG_MODE = (process.env.DebugMode || 'False').toLowerCase() === 'true';
const RESPONSE_RETRY_SUPPRESSION_WINDOW_MS = parseInt(process.env.PROTOCOL_BRIDGE_RETRY_SUPPRESSION_MS || '15000', 10);
const recentResponsesRequests = new Map();

// ============================================================
// 消息提取工具函数（从各协议格式提取为统一 messages 数组）
// ============================================================

/**
 * 将多模态 content 数组归一化为纯文本字符串
 */
function normalizeTextContent(content, geminiParts = false) {
    if (typeof content === 'string') {
        return content;
    }

    if (Array.isArray(content)) {
        return content
            .map(item => {
                if (typeof item === 'string') return item;
                if (geminiParts && item?.thought === true) return '';
                if (geminiParts && item?.type === undefined && typeof item?.text === 'string') return item.text;
                if (item && typeof item === 'object') {
                    if (item.type === 'text' && typeof item.text === 'string') return item.text;
                    if (item.type === 'input_text' && typeof item.text === 'string') return item.text;
                    if (item.type === 'output_text' && typeof item.text === 'string') return item.text;
                }
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }

    return '';
}

/**
 * 将各协议的图片块转换为内部统一的 image_url part；不是图片或缺少数据时返回 null
 */
function toImageUrlPart(item) {
    if (!item || typeof item !== 'object') return null;

    // OpenAI Responses input_image / Chat image_url
    if (item.type === 'input_image' || item.type === 'image_url') {
        const url = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
        const detail = item.image_url?.detail || item.detail;
        return url ? { type: 'image_url', image_url: { url, ...(detail && { detail }) } } : null;
    }

    // Anthropic image（base64 / url）
    if (item.type === 'image' && item.source) {
        const { type, media_type: mediaType, data, url } = item.source;
        if (type === 'base64' && mediaType && data) {
            return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${data}` } };
        }
        return type === 'url' && url ? { type: 'image_url', image_url: { url } } : null;
    }

    // Gemini inlineData（REST 同时接受 snake_case）
    const inlineData = item.inlineData || item.inline_data;
    const mimeType = inlineData?.mimeType || inlineData?.mime_type;
    if (inlineData?.data && /^image\//i.test(mimeType || '')) {
        return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${inlineData.data}` } };
    }

    return null;
}

/**
 * 提取消息正文：纯文本仍归一化为字符串；用户消息含图片时按原顺序保留为多模态 content 数组
 */
function normalizeMessageContent(role, content, geminiParts = false) {
    if (role !== 'user' || !Array.isArray(content) || !content.some(toImageUrlPart)) {
        return normalizeTextContent(content, geminiParts);
    }

    return content
        .map(item => {
            const imagePart = toImageUrlPart(item);
            if (imagePart) return imagePart;
            const text = normalizeTextContent([item], geminiParts);
            return text ? { type: 'text', text } : null;
        })
        .filter(Boolean);
}

/**
 * 标准化消息角色
 */
function normalizeMessageRole(role) {
    if (!role) return null;
    if (role === 'developer') return 'system';
    if (role === 'system' || role === 'user' || role === 'assistant' || role === 'tool') return role;
    return 'user';
}

// ============================================================
// 原生工具字段保护/转换（不进入 messages/RAG，只在转发前加回请求体）
// ============================================================

function normalizeToolParameters(parameters) {
    if (parameters && typeof parameters === 'object') return parameters;
    return { type: 'object', properties: {} };
}

function toOpenAiChatTool(tool) {
    if (!tool || typeof tool !== 'object') return null;

    if (tool.type === 'function' && tool.function?.name) {
        return {
            type: 'function',
            function: {
                name: tool.function.name,
                ...(tool.function.description && { description: tool.function.description }),
                parameters: normalizeToolParameters(tool.function.parameters || tool.function.input_schema)
            }
        };
    }

    if ((tool.type === 'function' || !tool.type) && tool.name) {
        return {
            type: 'function',
            function: {
                name: tool.name,
                ...(tool.description && { description: tool.description }),
                parameters: normalizeToolParameters(tool.parameters || tool.input_schema || tool.schema)
            }
        };
    }

    return null;
}

function extractProtectedTools(body) {
    const tools = [];

    if (Array.isArray(body?.tools)) {
        for (const tool of body.tools) {
            const functionDeclarations = tool?.functionDeclarations || tool?.function_declarations;
            if (Array.isArray(functionDeclarations)) {
                for (const declaration of functionDeclarations) {
                    const converted = toOpenAiChatTool(declaration);
                    if (converted) tools.push(converted);
                }
                continue;
            }

            const converted = toOpenAiChatTool(tool);
            if (converted) tools.push(converted);
        }
    }

    if (Array.isArray(body?.functions)) {
        for (const fn of body.functions) {
            const converted = toOpenAiChatTool({ type: 'function', ...fn });
            if (converted) tools.push(converted);
        }
    }

    return tools;
}

function normalizeToolChoice(toolChoice, body) {
    if (!toolChoice && body?.toolConfig?.functionCallingConfig) {
        const config = body.toolConfig.functionCallingConfig;
        const mode = String(config.mode || '').toUpperCase();
        if (mode === 'NONE') return 'none';
        if (mode === 'ANY') {
            const allowed = Array.isArray(config.allowedFunctionNames) ? config.allowedFunctionNames.filter(Boolean) : [];
            if (allowed.length === 1) {
                return { type: 'function', function: { name: allowed[0] } };
            }
            return 'required';
        }
        if (mode === 'AUTO') return 'auto';
    }

    if (!toolChoice) return undefined;
    if (typeof toolChoice === 'string') return toolChoice;
    if (typeof toolChoice !== 'object') return undefined;

    if (toolChoice.type === 'function' && toolChoice.function?.name) {
        return { type: 'function', function: { name: toolChoice.function.name } };
    }

    if (toolChoice.type === 'function' && toolChoice.name) {
        return { type: 'function', function: { name: toolChoice.name } };
    }

    if (toolChoice.type === 'tool' && toolChoice.name) {
        return { type: 'function', function: { name: toolChoice.name } };
    }

    if (toolChoice.type === 'auto') return 'auto';
    if (toolChoice.type === 'any') return 'required';
    if (toolChoice.type === 'none') return 'none';

    return undefined;
}

function attachProtectedToolFields(chatBody, originalBody) {
    const tools = extractProtectedTools(originalBody);
    if (tools.length > 0) {
        chatBody.tools = tools;
    }

    const toolChoice = normalizeToolChoice(originalBody?.tool_choice, originalBody);
    if (toolChoice !== undefined && (tools.length > 0 || toolChoice === 'none')) {
        chatBody.tool_choice = toolChoice;
    }

    if (typeof originalBody?.parallel_tool_calls === 'boolean' && tools.length > 0) {
        chatBody.parallel_tool_calls = originalBody.parallel_tool_calls;
    }

    return chatBody;
}

// ============================================================
// 请求稳定标识（降低客户端重试导致的重复预处理）
// ============================================================

function buildStableRequestId(prefix, payload) {
    const hash = crypto
        .createHash('sha256')
        .update(JSON.stringify(payload || {}))
        .digest('hex')
        .slice(0, 24);
    return `${prefix}_${hash}`;
}

function isSuppressedDuplicateResponsesRequest(requestId) {
    if (!requestId || RESPONSE_RETRY_SUPPRESSION_WINDOW_MS <= 0) return false;

    const now = Date.now();
    for (const [key, value] of recentResponsesRequests.entries()) {
        if (now - value.lastSeenAt > RESPONSE_RETRY_SUPPRESSION_WINDOW_MS * 4) {
            recentResponsesRequests.delete(key);
        }
    }

    const entry = recentResponsesRequests.get(requestId);
    if (entry && now - entry.lastSeenAt <= RESPONSE_RETRY_SUPPRESSION_WINDOW_MS) {
        entry.lastSeenAt = now;
        entry.count += 1;
        return true;
    }

    recentResponsesRequests.set(requestId, { lastSeenAt: now, count: 1 });
    return false;
}

function buildImmediateResponsesPayload(model, text, status = 'completed') {
    const response = buildBaseResponsesEnvelope(model || 'unknown');
    response.status = status;
    response.output_text = text || '';
    response.output[0].content[0].text = response.output_text;
    return response;
}

function sendImmediateResponsesResult(res, { model, text, stream }) {
    const responsePayload = buildImmediateResponsesPayload(model, text, 'completed');
    const item = responsePayload.output[0];
    const part = item.content[0];

    if (!stream) {
        return res.status(200).json(responsePayload);
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const writeEvent = (eventName, data) => {
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('response.created', {
        type: 'response.created',
        response: {
            id: responsePayload.id,
            object: responsePayload.object,
            created_at: responsePayload.created_at,
            status: 'in_progress',
            model: responsePayload.model,
            usage: buildResponsesUsage(null)
        }
    });
    writeEvent('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: item.id, type: item.type, role: item.role, content: [] }
    });
    writeEvent('response.content_part.added', {
        type: 'response.content_part.added',
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        part: { type: part.type, text: '' }
    });
    if (responsePayload.output_text) {
        writeEvent('response.output_text.delta', {
            type: 'response.output_text.delta',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: responsePayload.output_text
        });
    }
    writeEvent('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        text: responsePayload.output_text
    });
    writeEvent('response.content_part.done', {
        type: 'response.content_part.done',
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        part
    });
    writeEvent('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: 0,
        item
    });
    writeEvent('response.completed', {
        type: 'response.completed',
        response: responsePayload
    });
    return res.end();
}

// ============================================================
// OpenAI Responses API (/v1/responses) 消息提取
// ============================================================

function stableJsonValue(value) {
    if (value === undefined) return 'null';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(item => stableJsonValue(item)).join(',')}]`;
    return `{${Object.keys(value)
        .filter(key => value[key] !== undefined)
        .sort()
        .map(key => `${JSON.stringify(key)}:${stableJsonValue(value[key])}`)
        .join(',')}}`;
}

function stableJsonStringify(value) {
    if (typeof value === 'string') return value;
    if (value === undefined) return '';
    return stableJsonValue(value);
}

function normalizeResponsesFunctionArguments(argumentsValue) {
    if (typeof argumentsValue === 'string') return argumentsValue;
    return stableJsonStringify(argumentsValue);
}

function normalizeResponsesFunctionOutput(output) {
    if (typeof output === 'string') return output;
    if (!Array.isArray(output) || !output.some(part => part?.type === 'input_image')) {
        return stableJsonStringify(output);
    }
    return output.map(part => {
        if (part?.type === 'input_image') {
            return {
                type: 'image_url',
                image_url: { url: part.image_url, detail: part.detail }
            };
        }
        return {
            type: 'text',
            text: part?.type === 'input_text' && typeof part.text === 'string'
                ? part.text
                : stableJsonStringify(part)
        };
    });
}

function extractEncryptedContentFromValue(value, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);

    if (typeof value.encrypted_content === 'string' && value.encrypted_content.length > 0) {
        return value.encrypted_content;
    }
    if (value.type === 'reasoning.encrypted_content' && typeof value.data === 'string' && value.data.length > 0) {
        return value.data;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            const encryptedContent = extractEncryptedContentFromValue(item, seen);
            if (encryptedContent) return encryptedContent;
        }
    }

    return null;
}

function extractEncryptedContents(...sources) {
    const encryptedContents = [];
    const seenValues = new Set();
    for (const source of sources) {
        const valuesToInspect = [source, source?.reasoning_details];
        for (const value of valuesToInspect) {
            const encryptedContent = extractEncryptedContentFromValue(value, seenValues);
            if (encryptedContent && !encryptedContents.includes(encryptedContent)) {
                encryptedContents.push(encryptedContent);
            }
        }
    }
    return encryptedContents;
}

function hasReasoningField(...sources) {
    return sources.some(source => source && typeof source === 'object' && REASONING_KEYS.some(key => {
        if (!Object.prototype.hasOwnProperty.call(source, key)) return false;
        const value = source[key];
        if (value === undefined || value === null || value === false) return false;
        if (typeof value === 'string') return value.length > 0;
        if (Array.isArray(value)) return value.length > 0;
        if (typeof value === 'object') return Object.keys(value).length > 0;
        return true;
    }));
}

function extractResponsesReasoningText(...sources) {
    return extractReasoningTextFromSources(...sources);
}

function extractResponsesReasoningItemText(item) {
    return extractReasoningTextFromSources(
        item,
        item && Array.isArray(item.summary) ? { reasoning_summary: item.summary } : null
    );
}

function buildReasoningDetailsCarrier(encryptedContents) {
    if (!Array.isArray(encryptedContents) || encryptedContents.length === 0) return undefined;
    return encryptedContents.map(data => ({
        type: 'reasoning.encrypted_content',
        data
    }));
}

function buildInternalReasoningFields(reasoningItems) {
    const items = Array.isArray(reasoningItems) ? reasoningItems : [];
    const reasoningText = items
        .map(extractResponsesReasoningItemText)
        .filter(text => typeof text === 'string' && text.trim().length > 0)
        .join('\n');
    const encryptedContents = extractEncryptedContents(...items);
    const fields = {};

    if (reasoningText) fields.reasoning_content = reasoningText;
    const reasoningDetails = buildReasoningDetailsCarrier(encryptedContents);
    if (reasoningDetails) fields.reasoning_details = reasoningDetails;
    return fields;
}

function buildResponsesReasoningOutput(message, choice, index = 0) {
    const reasoningText = extractResponsesReasoningText(message, choice);
    const encryptedContents = extractEncryptedContents(message, choice);
    if (!reasoningText && encryptedContents.length === 0 && !hasReasoningField(message, choice)) {
        return null;
    }

    return {
        id: `rs_${Date.now()}_${index}`,
        type: 'reasoning',
        status: 'completed',
        summary: reasoningText ? [{ type: 'summary_text', text: reasoningText }] : [],
        ...(encryptedContents.length > 0 ? { encrypted_content: encryptedContents[0] } : {})
    };
}

function extractMessagesFromResponsesInput(input, instructions) {
    const messages = [];

    // Responses API 的 instructions 是插入模型上下文的 system/developer 消息。
    // 先转换为内部统一的 system 消息，确保它能进入 VCP 的变量与占位符处理链路。
    if (typeof instructions === 'string' && instructions.trim().length > 0) {
        messages.push({ role: 'system', content: instructions });
    }

    if (typeof input === 'string') {
        messages.push({ role: 'user', content: input });
        return messages;
    }

    if (!Array.isArray(input)) {
        return messages;
    }

    let pendingFunctionCalls = [];
    let pendingReasoningItems = [];

    const flushPendingReasoning = () => {
        if (pendingReasoningItems.length === 0) return;
        const reasoningFields = buildInternalReasoningFields(pendingReasoningItems);
        messages.push({
            role: 'assistant',
            content: null,
            ...reasoningFields
        });
        pendingReasoningItems = [];
    };

    const flushPendingFunctionCalls = () => {
        if (pendingFunctionCalls.length === 0) return;
        const reasoningFields = buildInternalReasoningFields(pendingReasoningItems);
        messages.push({
            role: 'assistant',
            content: null,
            ...reasoningFields,
            tool_calls: pendingFunctionCalls
        });
        pendingFunctionCalls = [];
        pendingReasoningItems = [];
    };

    for (const item of input) {
        if (!item || typeof item !== 'object') continue;

        if (item.type === 'reasoning') {
            // 延迟 flush，使 reasoning 位于 function_call 前后时都能合并到同一个 assistant 消息。
            pendingReasoningItems.push(item);
            continue;
        }

        if (item.type === 'function_call') {
            const callId = item.call_id || item.id || `call_${Date.now()}_${pendingFunctionCalls.length}`;
            pendingFunctionCalls.push({
                id: callId,
                type: 'function',
                function: {
                    name: item.name || '',
                    arguments: normalizeResponsesFunctionArguments(item.arguments)
                }
            });
            continue;
        }

        if (item.type === 'function_call_output') {
            flushPendingFunctionCalls();
            flushPendingReasoning();
            messages.push({
                role: 'tool',
                ...(item.call_id || item.id ? { tool_call_id: item.call_id || item.id } : {}),
                content: normalizeResponsesFunctionOutput(item.output)
            });
            continue;
        }

        flushPendingFunctionCalls();
        flushPendingReasoning();
        const role = normalizeMessageRole(item.role || (item.type === 'message' ? 'user' : null));
        const content = normalizeMessageContent(role, item.content || item.output);

        if (role && content) {
            messages.push({ role, content });
            continue;
        }

        if (item.type === 'message' && (Array.isArray(item.content) || Array.isArray(item.output))) {
            const nestedContent = normalizeTextContent(item.content || item.output);
            if (nestedContent) {
                messages.push({
                    role: normalizeMessageRole(item.role || 'user'),
                    content: nestedContent
                });
            }
        }
    }

    flushPendingFunctionCalls();
    flushPendingReasoning();
    return messages;
}

// ============================================================
// Anthropic Messages API (/v1/messages) 消息提取
// ============================================================

function stringifyAnthropicSystem(systemValue) {
    if (!systemValue) return '';
    if (typeof systemValue === 'string') return systemValue;

    if (Array.isArray(systemValue)) {
        return systemValue
            .map(item => {
                if (typeof item === 'string') return item;
                if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
                    return item.text;
                }
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }

    return '';
}

function extractMessagesFromAnthropicBody(body) {
    const messages = [];

    // 提取 system
    const system = stringifyAnthropicSystem(body.system);
    if (system) {
        messages.push({ role: 'system', content: system });
    }

    // 提取 messages
    if (Array.isArray(body.messages)) {
        for (const msg of body.messages) {
            const role = normalizeMessageRole(msg.role);
            const content = normalizeMessageContent(role, msg.content);
            if (role && content) {
                messages.push({ role, content });
            }
        }
    }

    return messages;
}

// ============================================================
// Gemini GenerateContent API 消息提取
// ============================================================

function extractMessagesFromGeminiBody(body) {
    const messages = [];

    // 提取 systemInstruction
    if (body.systemInstruction && typeof body.systemInstruction === 'object') {
        const parts = Array.isArray(body.systemInstruction.parts) ? body.systemInstruction.parts : [];
        const systemText = parts
            .map(part => (part && typeof part.text === 'string' ? part.text : ''))
            .filter(Boolean)
            .join('\n');
        if (systemText) {
            messages.push({ role: 'system', content: systemText });
        }
    }

    // 提取 contents
    if (Array.isArray(body.contents)) {
        for (const content of body.contents) {
            const role = content.role === 'model' ? 'assistant' : normalizeMessageRole(content.role || 'user');
            const messageContent = normalizeMessageContent(role, content.parts, true);
            if (role && messageContent) {
                messages.push({ role, content: messageContent });
            }
        }
    }

    return messages;
}

// ============================================================
// 响应格式构建工具
// ============================================================

/**
 * 将标准 chat completion 响应转换为 OpenAI Responses API 格式
 */
function buildResponsesFunctionCallOutput(toolCall, index) {
    const functionData = toolCall?.function || {};
    const callId = toolCall?.id || `call_${Date.now()}_${index}`;
    return {
        id: `fc_${callId}`,
        type: 'function_call',
        status: 'completed',
        call_id: callId,
        name: functionData.name || toolCall?.name || '',
        arguments: normalizeResponsesFunctionArguments(functionData.arguments ?? toolCall?.arguments ?? '')
    };
}

function buildResponsesApiOutput(chatResponse) {
    const message = chatResponse?.choices?.[0]?.message || {};
    const choice = chatResponse?.choices?.[0] || {};
    const content = typeof message.content === 'string' ? message.content : normalizeTextContent(message.content);
    const toolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
        ? message.tool_calls
        : (message.function_call ? [{ id: message.function_call.id, function: message.function_call }] : []);
    const output = [];
    const reasoningOutput = buildResponsesReasoningOutput(message, choice, 0);

    if (reasoningOutput) {
        output.push(reasoningOutput);
    }

    if (content) {
        output.push({
            id: `msg_${Date.now()}`,
            type: 'message',
            role: 'assistant',
            content: [
                {
                    type: 'output_text',
                    text: content,
                    annotations: []
                }
            ]
        });
    }

    toolCalls.forEach((toolCall, index) => {
        output.push(buildResponsesFunctionCallOutput(toolCall, index));
    });

    if (output.length === 0) {
        output.push({
            id: `msg_${Date.now()}`,
            type: 'message',
            role: 'assistant',
            content: [
                {
                    type: 'output_text',
                    text: '',
                    annotations: []
                }
            ]
        });
    }

    return {
        id: chatResponse?.id || `resp_${Date.now()}`,
        object: 'response',
        created_at: chatResponse?.created || Math.floor(Date.now() / 1000),
        status: 'completed',
        model: chatResponse?.model,
        output,
        output_text: content,
        usage: buildResponsesUsage(chatResponse?.usage)
    };
}

/**
 * 将标准 chat completion 响应转换为 Anthropic Messages API 格式
 */
function buildAnthropicApiOutput(chatResponse) {
    const content = chatResponse?.choices?.[0]?.message?.content || '';
    return {
        id: chatResponse?.id || `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: chatResponse?.model,
        content: [
            {
                type: 'text',
                text: content
            }
        ],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
            input_tokens: chatResponse?.usage?.prompt_tokens || 0,
            output_tokens: chatResponse?.usage?.completion_tokens || 0
        }
    };
}

/**
 * 将标准 chat completion 响应转换为 Gemini GenerateContent 格式
 */
function buildGeminiApiOutput(chatResponse) {
    const content = chatResponse?.choices?.[0]?.message?.content || '';
    return {
        candidates: [
            {
                content: {
                    role: 'model',
                    parts: [{ text: content }]
                },
                finishReason: 'STOP',
                index: 0
            }
        ],
        usageMetadata: {
            promptTokenCount: chatResponse?.usage?.prompt_tokens || 0,
            candidatesTokenCount: chatResponse?.usage?.completion_tokens || 0,
            totalTokenCount: chatResponse?.usage?.total_tokens || 0
        }
    };
}

// ============================================================
// SSE 流式响应转换
// ============================================================

function buildResponsesUsage(usage) {
    return {
        input_tokens: usage?.prompt_tokens || usage?.input_tokens || 0,
        output_tokens: usage?.completion_tokens || usage?.output_tokens || 0,
        total_tokens: usage?.total_tokens || ((usage?.input_tokens || 0) + (usage?.output_tokens || 0)),
        input_tokens_details: usage?.prompt_tokens_details || usage?.input_tokens_details || {},
        output_tokens_details: usage?.completion_tokens_details || usage?.output_tokens_details || {}
    };
}

function buildBaseResponsesEnvelope(model) {
    return {
        id: `resp_${Date.now()}`,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'in_progress',
        model,
        output: [
            {
                id: `msg_${Date.now()}`,
                type: 'message',
                role: 'assistant',
                content: [
                    {
                        type: 'output_text',
                        text: '',
                        annotations: []
                    }
                ]
            }
        ],
        output_text: '',
        usage: buildResponsesUsage(null)
    };
}

/**
 * 将 chat completion SSE 流转换为 Responses API SSE 流。
 * 结构对齐原始 hackserver.js 的 Responses envelope：同一个 responsePayload 持续更新，
 * 最终 response.completed/response.failed 都携带完整 payload，避免 Codex 判定“无终态断流”。
 */
function createResponsesStreamTransformer(res, model) {
    const responsePayload = buildBaseResponsesEnvelope(model);
    responsePayload.output = [];
    const responseId = responsePayload.id;
    let headersSent = false;
    let terminalEventSent = false;
    let finalUsage = null;
    let textItem = null;
    let reasoningItem = null;
    let reasoningText = '';
    const reasoningEncryptedContents = [];
    const functionCalls = new Map();

    function writeSseEvent(eventName, data) {
        if (res.destroyed || res.writableEnded) return false;
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        return true;
    }

    function ensureTextItem() {
        if (textItem) return textItem;
        textItem = {
            id: `msg_${Date.now()}`,
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '', annotations: [] }]
        };
        responsePayload.output.push(textItem);
        writeSseEvent('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: responsePayload.output.length - 1,
            item: { id: textItem.id, type: 'message', role: 'assistant', content: [] }
        });
        writeSseEvent('response.content_part.added', {
            type: 'response.content_part.added',
            item_id: textItem.id,
            output_index: responsePayload.output.length - 1,
            content_index: 0,
            part: { type: 'output_text', text: '' }
        });
        return textItem;
    }

    function ensureReasoningItem() {
        if (reasoningItem) return reasoningItem;
        reasoningItem = {
            id: `rs_${Date.now()}_${responsePayload.output.length}`,
            type: 'reasoning',
            status: 'in_progress',
            summary: [{ type: 'summary_text', text: '' }]
        };
        responsePayload.output.push(reasoningItem);
        const outputIndex = responsePayload.output.length - 1;
        writeSseEvent('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: outputIndex,
            item: { ...reasoningItem, summary: [] }
        });
        writeSseEvent('response.reasoning_summary_part.added', {
            type: 'response.reasoning_summary_part.added',
            item_id: reasoningItem.id,
            output_index: outputIndex,
            summary_index: 0,
            part: { type: 'summary_text', text: '' }
        });
        return reasoningItem;
    }

    function appendReasoningEncryptedContents(sources) {
        for (const encryptedContent of extractEncryptedContents(...sources)) {
            if (!reasoningEncryptedContents.includes(encryptedContent)) {
                reasoningEncryptedContents.push(encryptedContent);
            }
        }
        if (reasoningItem && reasoningEncryptedContents.length > 0) {
            reasoningItem.encrypted_content = reasoningEncryptedContents[0];
        }
    }

    function emitReasoningSummaryDone() {
        if (!reasoningItem) return;
        reasoningItem.summary[0].text = reasoningText;
        if (reasoningEncryptedContents.length > 0) {
            reasoningItem.encrypted_content = reasoningEncryptedContents[0];
        }
        const outputIndex = responsePayload.output.indexOf(reasoningItem);
        writeSseEvent('response.reasoning_summary_text.done', {
            type: 'response.reasoning_summary_text.done',
            item_id: reasoningItem.id,
            output_index: outputIndex,
            summary_index: 0,
            text: reasoningText
        });
        writeSseEvent('response.reasoning_summary_part.done', {
            type: 'response.reasoning_summary_part.done',
            item_id: reasoningItem.id,
            output_index: outputIndex,
            summary_index: 0,
            part: { type: 'summary_text', text: reasoningText }
        });
    }

    function ensureFunctionCall(index, callDelta) {
        let state = functionCalls.get(index);
        const functionData = callDelta?.function || {};
        const callId = callDelta?.id || state?.callId || `call_${responseId}_${index}`;
        if (!state) {
            const item = {
                id: `fc_${callId}`,
                type: 'function_call',
                status: 'in_progress',
                call_id: callId,
                name: functionData.name || callDelta?.name || '',
                arguments: ''
            };
            state = { index, item, callId, arguments: '' };
            functionCalls.set(index, state);
            responsePayload.output.push(item);
            writeSseEvent('response.output_item.added', {
                type: 'response.output_item.added',
                output_index: responsePayload.output.length - 1,
                item: { ...item }
            });
        }
        if (functionData.name || callDelta?.name) {
            state.item.name = functionData.name || callDelta.name;
        }
        return state;
    }

    function finalizeCompletedPayload(usage) {
        if (textItem) textItem.content[0].text = responsePayload.output_text;
        if (reasoningItem) {
            reasoningItem.summary[0].text = reasoningText;
            if (reasoningEncryptedContents.length > 0) {
                reasoningItem.encrypted_content = reasoningEncryptedContents[0];
            }
            reasoningItem.status = 'completed';
        }
        for (const state of functionCalls.values()) {
            state.item.arguments = state.arguments;
            state.item.status = 'completed';
        }
        responsePayload.status = 'completed';
        if (usage) responsePayload.usage = buildResponsesUsage(usage);
        return responsePayload;
    }

    function finalizeFailedPayload(errorMessage) {
        if (textItem) textItem.content[0].text = responsePayload.output_text;
        if (reasoningItem) {
            reasoningItem.summary[0].text = reasoningText;
            if (reasoningEncryptedContents.length > 0) {
                reasoningItem.encrypted_content = reasoningEncryptedContents[0];
            }
            reasoningItem.status = 'incomplete';
        }
        for (const state of functionCalls.values()) {
            state.item.arguments = state.arguments;
            state.item.status = 'incomplete';
        }
        responsePayload.status = 'failed';
        responsePayload.error = {
            code: 'protocol_bridge_stream_error',
            message: errorMessage || 'Protocol bridge stream ended before completion.'
        };
        return responsePayload;
    }

    return {
        onStart() {
            if (headersSent) return;
            headersSent = true;
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            writeSseEvent('response.created', {
                type: 'response.created',
                response: {
                    id: responsePayload.id,
                    object: responsePayload.object,
                    created_at: responsePayload.created_at,
                    status: 'in_progress',
                    model: responsePayload.model,
                    usage: buildResponsesUsage(null)
                }
            });
        },

        onReasoning(...sources) {
            if (terminalEventSent || res.destroyed || res.writableEnded) return;
            if (!headersSent) this.onStart();
            const text = extractResponsesReasoningText(...sources);
            const encryptedContents = extractEncryptedContents(...sources);
            if ((!text || text.length === 0) && encryptedContents.length === 0 && !hasReasoningField(...sources)) return;
            const item = ensureReasoningItem();
            appendReasoningEncryptedContents(sources);
            if (typeof text !== 'string' || text.length === 0) return;
            reasoningText += text;
            item.summary[0].text = reasoningText;
            writeSseEvent('response.reasoning_summary_text.delta', {
                type: 'response.reasoning_summary_text.delta',
                item_id: item.id,
                output_index: responsePayload.output.indexOf(item),
                summary_index: 0,
                delta: text
            });
        },

        onDelta(delta) {
            if (terminalEventSent || res.destroyed || res.writableEnded) return;
            if (!headersSent) this.onStart();
            if (typeof delta !== 'string' || delta.length === 0) return;
            const item = ensureTextItem();
            responsePayload.output_text += delta;
            item.content[0].text = responsePayload.output_text;
            writeSseEvent('response.output_text.delta', {
                type: 'response.output_text.delta',
                item_id: item.id,
                output_index: responsePayload.output.indexOf(item),
                content_index: 0,
                delta
            });
        },

        onToolCalls(toolCalls) {
            if (terminalEventSent || res.destroyed || res.writableEnded) return;
            if (!headersSent) this.onStart();
            if (!Array.isArray(toolCalls)) return;
            for (const toolCall of toolCalls) {
                const index = Number.isInteger(toolCall?.index) ? toolCall.index : 0;
                const state = ensureFunctionCall(index, toolCall);
                const functionData = toolCall?.function || {};
                const argumentsDelta = typeof functionData.arguments === 'string'
                    ? functionData.arguments
                    : (typeof toolCall?.arguments === 'string' ? toolCall.arguments : '');
                if (!argumentsDelta) continue;
                state.arguments += argumentsDelta;
                state.item.arguments = state.arguments;
                writeSseEvent('response.function_call_arguments.delta', {
                    type: 'response.function_call_arguments.delta',
                    item_id: state.item.id,
                    output_index: responsePayload.output.indexOf(state.item),
                    delta: argumentsDelta
                });
            }
        },

        onUsage(usage) {
            if (usage) finalUsage = usage;
        },

        onModel(upstreamModel) {
            if (upstreamModel) responsePayload.model = upstreamModel;
        },

        onEnd(usage) {
            if (terminalEventSent || res.destroyed || res.writableEnded) return;
            if (!headersSent) this.onStart();
            if (responsePayload.output.length === 0) ensureTextItem();

            // 先完成各 output item 的专属内容事件，再按实际 output 顺序发出 done。
            for (const item of responsePayload.output) {
                if (item === reasoningItem) {
                    emitReasoningSummaryDone();
                } else if (item === textItem) {
                    writeSseEvent('response.output_text.done', {
                        type: 'response.output_text.done',
                        item_id: textItem.id,
                        output_index: responsePayload.output.indexOf(textItem),
                        content_index: 0,
                        text: responsePayload.output_text
                    });
                    writeSseEvent('response.content_part.done', {
                        type: 'response.content_part.done',
                        item_id: textItem.id,
                        output_index: responsePayload.output.indexOf(textItem),
                        content_index: 0,
                        part: { type: 'output_text', text: responsePayload.output_text }
                    });
                } else {
                    const state = Array.from(functionCalls.values()).find(candidate => candidate.item === item);
                    if (state) {
                        state.item.arguments = state.arguments;
                        writeSseEvent('response.function_call_arguments.done', {
                            type: 'response.function_call_arguments.done',
                            item_id: state.item.id,
                            output_index: responsePayload.output.indexOf(state.item),
                            arguments: state.arguments
                        });
                    }
                }
            }

            for (const item of responsePayload.output) {
                if (item === reasoningItem) {
                    item.status = 'completed';
                } else {
                    const state = Array.from(functionCalls.values()).find(candidate => candidate.item === item);
                    if (state) {
                        state.item.arguments = state.arguments;
                        state.item.status = 'completed';
                    }
                }
                writeSseEvent('response.output_item.done', {
                    type: 'response.output_item.done',
                    output_index: responsePayload.output.indexOf(item),
                    item
                });
            }
            terminalEventSent = true;
            writeSseEvent('response.completed', {
                type: 'response.completed',
                response: finalizeCompletedPayload(usage || finalUsage)
            });
            if (!res.destroyed && !res.writableEnded) res.end();
        },

        onError(errorMessage) {
            if (terminalEventSent || res.destroyed || res.writableEnded) return;
            if (!headersSent) this.onStart();
            if (reasoningItem) emitReasoningSummaryDone();
            const failedPayload = finalizeFailedPayload(errorMessage);
            terminalEventSent = true;
            writeSseEvent('response.failed', {
                type: 'response.failed',
                response: failedPayload
            });
            if (!res.destroyed && !res.writableEnded) res.end();
        }
    };
}

/**
 * 将 chat completion SSE 流转换为 Anthropic Messages SSE 流
 */
function createAnthropicStreamTransformer(res, model) {
    let headersSent = false;
    const messageId = `msg_${Date.now()}`;

    return {
        onStart() {
            if (headersSent) return;
            headersSent = true;
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');

            res.write(`event: message_start\ndata: ${JSON.stringify({
                type: 'message_start',
                message: {
                    id: messageId, type: 'message', role: 'assistant',
                    content: [], model, stop_reason: null, stop_sequence: null,
                    usage: { input_tokens: 0, output_tokens: 0 }
                }
            })}\n\n`);

            res.write(`event: content_block_start\ndata: ${JSON.stringify({
                type: 'content_block_start', index: 0,
                content_block: { type: 'text', text: '' }
            })}\n\n`);
        },

        onDelta(delta) {
            if (!headersSent) this.onStart();
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta', index: 0,
                delta: { type: 'text_delta', text: delta }
            })}\n\n`);
        },

        onEnd(usage) {
            if (!headersSent) this.onStart();
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
            res.write(`event: message_delta\ndata: ${JSON.stringify({
                type: 'message_delta',
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: usage?.completion_tokens || 0 }
            })}\n\n`);
            res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
            res.end();
        }
    };
}

/**
 * 将 chat completion SSE 流转换为 Gemini SSE 流
 */
function createGeminiStreamTransformer(res) {
    let headersSent = false;

    return {
        onStart() {
            if (headersSent) return;
            headersSent = true;
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
        },

        onDelta(delta) {
            if (!headersSent) this.onStart();
            const chunk = {
                candidates: [{
                    content: { role: 'model', parts: [{ text: delta }] },
                    finishReason: null,
                    index: 0
                }]
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        },

        onEnd(usage) {
            if (!headersSent) this.onStart();
            const finalChunk = {
                candidates: [{
                    content: { role: 'model', parts: [{ text: '' }] },
                    finishReason: 'STOP',
                    index: 0
                }],
                usageMetadata: {
                    promptTokenCount: usage?.prompt_tokens || 0,
                    candidatesTokenCount: usage?.completion_tokens || 0,
                    totalTokenCount: usage?.total_tokens || 0
                }
            };
            res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
            res.end();
        }
    };
}

// ============================================================
// 内部转发核心函数
// ============================================================

/**
 * 将提取的 messages 数组构造为 chat completions 请求体，
 * 通过 HTTP 内部转发到本地 /v1/chat/completions 端点。
 * 
 * 这样可以完整走 VCP 的处理链路（认证、插件、RAG、角色分割等）。
 */
async function forwardToChatCompletions(req, res, {
    messages,
    model,
    temperature,
    topP,
    maxTokens,
    stream,
    outputFormat, // 'responses' | 'anthropic' | 'gemini'
    originalBody // 保留原始 body 中的其他字段（如 tools 等）
}) {
    const port = process.env.PORT || 3000;
    const serverKey = require('../modules/trustRuntime').apiKey();
    const localBaseUrl = `http://127.0.0.1:${port}`;

    // 构造标准 chat completions 请求体
    const chatBody = {
        model: model || 'gpt-4.1-mini',
        messages,
        stream: stream === true
    };

    if (typeof temperature !== 'undefined') chatBody.temperature = temperature;
    if (typeof topP !== 'undefined') chatBody.top_p = topP;
    if (typeof maxTokens !== 'undefined') chatBody.max_tokens = maxTokens;

    // 原生 function tools 字段不参与 messages/RAG/变量处理；在转发本地 chat 链路前作为受保护字段加回。
    attachProtectedToolFields(chatBody, originalBody);

    // 保留原始请求中可能有用的字段（如 requestId、messageId 等 VCP 特有字段）。
    // Codex Responses API 通常不会带 VCP 自定义 ID；为同构重试生成稳定 ID，便于主链路识别/缓存/中断追踪。
    if (originalBody?.requestId) chatBody.requestId = originalBody.requestId;
    if (originalBody?.messageId) {
        chatBody.messageId = originalBody.messageId;
    } else if (outputFormat === 'responses') {
        chatBody.messageId = buildStableRequestId('responses', {
            model: chatBody.model,
            messages: chatBody.messages,
            temperature: chatBody.temperature,
            top_p: chatBody.top_p,
            max_tokens: chatBody.max_tokens,
            stream: chatBody.stream
        });
    }

    if (DEBUG_MODE) {
        console.log(`[ProtocolBridge] Forwarding ${outputFormat} request to local /v1/chat/completions (model: ${chatBody.model}, stream: ${chatBody.stream}, messages: ${messages.length})`);
    }

    let activeTransformer = null;

    try {
        const { default: fetch } = await import('node-fetch');

        const upstreamResponse = await fetch(`${localBaseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${serverKey}`,
                // 透传原始请求的 user-agent
                ...(req.headers['user-agent'] && { 'User-Agent': req.headers['user-agent'] })
            },
            body: JSON.stringify(chatBody)
        });

        if (!upstreamResponse.ok && !stream) {
            const errorText = await upstreamResponse.text();
            if (DEBUG_MODE) console.error(`[ProtocolBridge] Local forward failed: ${upstreamResponse.status} ${errorText.substring(0, 200)}`);
            return res.status(upstreamResponse.status).type('application/json').send(errorText);
        }

        // --- 非流式响应 ---
        if (!stream) {
            const rawJson = await upstreamResponse.json();

            let outputPayload;
            switch (outputFormat) {
                case 'responses':
                    outputPayload = buildResponsesApiOutput(rawJson);
                    break;
                case 'anthropic':
                    outputPayload = buildAnthropicApiOutput(rawJson);
                    break;
                case 'gemini':
                    outputPayload = buildGeminiApiOutput(rawJson);
                    break;
                default:
                    outputPayload = rawJson;
            }

            return res.status(200).json(outputPayload);
        }

        // --- 流式响应 ---
        if (!upstreamResponse.ok) {
            const errorText = await upstreamResponse.text();
            return res.status(upstreamResponse.status).type('application/json').send(errorText);
        }

        let transformer;
        switch (outputFormat) {
            case 'responses':
                transformer = createResponsesStreamTransformer(res, chatBody.model);
                activeTransformer = transformer;
                break;
            case 'anthropic':
                transformer = createAnthropicStreamTransformer(res, chatBody.model);
                break;
            case 'gemini':
                transformer = createGeminiStreamTransformer(res);
                break;
            default:
                // 直接透传 SSE 流
                res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache, no-transform');
                res.setHeader('Connection', 'keep-alive');
                for await (const chunk of upstreamResponse.body) {
                    res.write(chunk);
                }
                return res.end();
        }

        // 解析上游 SSE 流并通过 transformer 转换格式
        transformer.onStart();
        let lastUsage = null;

        const decoder = new (require('util').TextDecoder)('utf-8');
        let buffer = '';

        for await (const chunk of upstreamResponse.body) {
            buffer += decoder.decode(chunk, { stream: true });

            while (true) {
                const newlineIndex = buffer.indexOf('\n');
                if (newlineIndex === -1) break;

                const line = buffer.slice(0, newlineIndex).trimEnd();
                buffer = buffer.slice(newlineIndex + 1);

                if (!line.startsWith('data:')) continue;
                const data = line.slice(5).trim();
                if (data === '[DONE]') continue;

                try {
                    const json = JSON.parse(data);
                    const choice = json?.choices?.[0];
                    if (typeof transformer.onReasoning === 'function') {
                        transformer.onReasoning(choice?.delta, choice?.message, choice);
                    }
                    const delta = choice?.delta?.content ?? choice?.message?.content;
                    if (typeof delta === 'string' && delta.length > 0) {
                        transformer.onDelta(delta);
                    }
                    const toolCalls = choice?.delta?.tool_calls || choice?.message?.tool_calls;
                    if (Array.isArray(toolCalls) && typeof transformer.onToolCalls === 'function') {
                        transformer.onToolCalls(toolCalls);
                    }
                    if (json?.usage) {
                        lastUsage = json.usage;
                        if (typeof transformer.onUsage === 'function') transformer.onUsage(json.usage);
                    }
                    if (json?.model && typeof transformer.onModel === 'function') {
                        transformer.onModel(json.model);
                    }
                } catch (e) {
                    // 忽略解析错误
                }
            }
        }

        transformer.onEnd(lastUsage);

    } catch (error) {
        console.error(`[ProtocolBridge] Error forwarding to local chat completions:`, error.message);
        if (activeTransformer && typeof activeTransformer.onError === 'function') {
            activeTransformer.onError(error.message);
        } else if (!res.headersSent) {
            res.status(502).json({
                error: {
                    message: `Protocol bridge internal forward failed: ${error.message}`,
                    type: 'protocol_bridge_error'
                }
            });
        } else if (!res.writableEnded) {
            res.end();
        }
    }
}

// ============================================================
// 路由端点
// ============================================================

/**
 * OpenAI Responses API 兼容端点
 * POST /v1/responses
 */
router.post('/v1/responses', async (req, res) => {
    const body = req.body || {};
    const messages = extractMessagesFromResponsesInput(body.input, body.instructions);

    if (messages.length === 0) {
        return res.status(400).json({
            error: {
                message: 'No valid messages could be extracted from the input field.',
                type: 'invalid_request_error'
            }
        });
    }

    const wantsStream = body.stream === true || String(req.headers.accept || '').includes('text/event-stream');
    if (!body.messageId && !body.requestId) {
        body.messageId = buildStableRequestId('responses', {
            model: body.model || 'gpt-4.1-mini',
            messages,
            temperature: body.temperature,
            top_p: body.top_p,
            max_tokens: body.max_output_tokens || body.max_tokens,
            stream: wantsStream
        });
    }

    const stableRequestId = body.messageId || body.requestId;
    if (isSuppressedDuplicateResponsesRequest(stableRequestId)) {
        if (DEBUG_MODE) {
            console.warn(`[ProtocolBridge] Suppressed duplicate /v1/responses retry: ${stableRequestId}`);
        }
        return sendImmediateResponsesResult(res, {
            model: body.model || 'gpt-4.1-mini',
            stream: wantsStream,
            text: '[VCP_PROTOCOL_BRIDGE] 检测到客户端短时间内重复提交同一 Responses 请求；已抑制重复转发以避免重复触发 RAG 与上游重试。请稍后重试或检查上游 API 可用性。'
        });
    }

    await forwardToChatCompletions(req, res, {
        messages,
        model: body.model,
        temperature: body.temperature,
        topP: body.top_p,
        maxTokens: body.max_output_tokens || body.max_tokens,
        stream: wantsStream,
        outputFormat: 'responses',
        originalBody: body
    });
});

/**
 * Anthropic Messages API 兼容端点
 * POST /v1/messages
 */
router.post('/v1/messages', async (req, res) => {
    const body = req.body || {};
    const messages = extractMessagesFromAnthropicBody(body);

    if (messages.length === 0) {
        return res.status(400).json({
            error: {
                message: 'No valid messages could be extracted from the request body.',
                type: 'invalid_request_error'
            }
        });
    }

    const wantsStream = body.stream === true || String(req.headers.accept || '').includes('text/event-stream');

    await forwardToChatCompletions(req, res, {
        messages,
        model: body.model,
        temperature: body.temperature,
        topP: body.top_p,
        maxTokens: body.max_tokens,
        stream: wantsStream,
        outputFormat: 'anthropic',
        originalBody: { ...body, stream: wantsStream }
    });
});

/**
 * Gemini GenerateContent API 兼容端点
 * POST /v1beta/models/:model:generateContent
 * POST /v1beta/models/:model:streamGenerateContent
 */
router.post(/^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/, async (req, res) => {
    const body = req.body || {};
    const messages = extractMessagesFromGeminiBody(body);
    const modelFromPath = req.params[0];
    const isStreamRoute = req.params[1] === 'streamGenerateContent';

    if (messages.length === 0) {
        return res.status(400).json({
            error: {
                message: 'No valid messages could be extracted from the contents field.',
                type: 'invalid_request_error'
            }
        });
    }

    await forwardToChatCompletions(req, res, {
        messages,
        model: modelFromPath || body.model,
        temperature: body.generationConfig?.temperature,
        topP: body.generationConfig?.topP,
        maxTokens: body.generationConfig?.maxOutputTokens,
        stream: isStreamRoute,
        outputFormat: 'gemini',
        originalBody: body
    });
});

module.exports = router;