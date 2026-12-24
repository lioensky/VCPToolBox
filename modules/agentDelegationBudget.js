'use strict';

const { randomBytes, timingSafeEqual } = require('node:crypto');
const contextBudget = require('./contextBudget.js');

const DEFAULT_LIMIT = 64000;
const HEADER = 'x-vcp-agent-delegation';
// AgentAssistant is a direct service in the same process. Do not use the public API key as a source marker.
const proof = randomBytes(32).toString('hex');
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function delegationHeaders() {
    return { [HEADER]: proof };
}

function isAgentDelegation(req) {
    const candidate = req.headers?.[HEADER];
    return loopback.has(req.socket?.remoteAddress)
        && typeof candidate === 'string' && /^[a-f0-9]{64}$/.test(candidate)
        && timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(proof, 'hex'));
}

function delegationLimit(requestLimit) {
    const configured = contextBudget.normalizeLimit(process.env.AgentDelegationContextTokenLimit) || DEFAULT_LIMIT;
    return contextBudget.effectiveLimit(Math.min(configured, contextBudget.normalizeLimit(requestLimit) || configured));
}

const RECENT_TOOL_RESULT_SIZES = Object.freeze({ head: 6000, tail: 2000, min: 9000 });

function slimAssistantMessageToolResults(message, sizes) {
    if (!message || message.role !== 'assistant') return null;
    if (typeof message.content === 'string') {
        const next = sizes === undefined
            ? contextBudget.slimToolResultBlocks(message.content)
            : contextBudget.slimToolResultBlocks(message.content, sizes);
        return next !== message.content ? { ...message, content: next } : null;
    }
    if (Array.isArray(message.content)) {
        let partChanged = false;
        const content = message.content.map(part => {
            if (!part || typeof part.text !== 'string') return part;
            const next = sizes === undefined
                ? contextBudget.slimToolResultBlocks(part.text)
                : contextBudget.slimToolResultBlocks(part.text, sizes);
            if (next === part.text) return part;
            partChanged = true;
            return { ...part, text: next };
        });
        return partChanged ? { ...message, content } : null;
    }
    return null;
}

/**
 * 分级压缩委托窗口内 assistant 消息中的工具结果块：
 * 1. 先以默认紧凑档压缩较早轮次的 assistant，尽量保住历史推理摘要不被提前裁剪；
 * 2. 若仍超限，对刚结束的最后一轮 assistant 先试宽裕档（6000+2000），避免轻微超限时一步压成存根；
 * 3. 仍超限时再对最后一轮降级到默认紧凑档。
 * 没有可压缩的工具块时原样返回，普通正文绝不静默截断。
 */
function compressDelegationToolResults(messages, limit, initialEstimated) {
    let estimated = initialEstimated;
    let lastAssistantIndex = -1;
    for (let i = messages.length - 1; i >= 2; i--) {
        if (messages[i]?.role === 'assistant') {
            lastAssistantIndex = i;
            break;
        }
    }
    if (lastAssistantIndex === -1) return estimated;

    // 阶段 1：压缩较早轮次的 assistant（默认紧凑档）
    let olderChanged = false;
    for (let i = 2; i < lastAssistantIndex; i++) {
        const slimmed = slimAssistantMessageToolResults(messages[i]);
        if (slimmed) {
            messages[i] = slimmed;
            olderChanged = true;
        }
    }
    if (olderChanged) {
        estimated = contextBudget.estimateMessagesTokens(messages);
        if (estimated <= limit) return estimated;
    }

    // 阶段 2：最后一轮先试宽裕档，尽量保留本轮刚读取的上下文
    const relaxed = slimAssistantMessageToolResults(messages[lastAssistantIndex], RECENT_TOOL_RESULT_SIZES);
    if (relaxed) {
        messages[lastAssistantIndex] = relaxed;
        estimated = contextBudget.estimateMessagesTokens(messages);
        if (estimated <= limit) return estimated;
    }

    // 阶段 3：仍超限时，最后一轮降级到默认紧凑档
    const compact = slimAssistantMessageToolResults(messages[lastAssistantIndex]);
    if (compact) {
        messages[lastAssistantIndex] = compact;
        estimated = contextBudget.estimateMessagesTokens(messages);
    }
    return estimated;
}

/**
 * Input shape: [system, task, ...assistant/heartbeat pairs].
 * 超限时先分级压缩工具结果块以尽量保留历史轮次；仍超限时再从老到新成对裁剪历史轮次。
 */
function fitDelegationWindow(messages, limit) {
    let estimated = contextBudget.estimateMessagesTokens(messages);
    if (estimated > limit) {
        estimated = compressDelegationToolResults(messages, limit, estimated);
    }
    if (estimated > limit) {
        const weights = messages.map(contextBudget.estimateMessageTokens);
        let keepFrom = 2;
        while (estimated > limit && keepFrom < messages.length - 2) {
            estimated -= weights[keepFrom] + weights[keepFrom + 1];
            keepFrom += 2;
        }
        if (keepFrom > 2) messages.splice(2, keepFrom - 2);
    }
    return { estimated, limit, over: estimated > limit };
}

function delegationBudgetReport(details, fallbackMessage) {
    if (!details || !Number.isFinite(details.estimated) || !Number.isFinite(details.limit)) return null;
    return `委托上下文超限（${details.stage}）：估算 ${details.estimated} token，上限 ${details.limit}。`
        + (typeof fallbackMessage === 'string' ? ` ${fallbackMessage}` : '');
}

module.exports = { delegationHeaders, isAgentDelegation, delegationLimit, fitDelegationWindow, delegationBudgetReport };
