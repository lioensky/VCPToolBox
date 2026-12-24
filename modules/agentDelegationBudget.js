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

    // 阶段 1：先以紧凑档压缩较早轮次中的工具结果块，尽量保留历史推理进展而不提前整对裁剪。
    if (contextBudget.slimEarlierToolResults(messages, lastAssistantIndex, { from: 2 }) > 0) {
        estimated = contextBudget.estimateMessagesTokens(messages);
        if (estimated <= limit) return estimated;
    }

    // 保留原始最后一轮消息快照，防止阶段 3 在阶段 2 的截断半成品上二次截断导致省略字数失真。
    const rawLast = messages[lastAssistantIndex];
    const recent = contextBudget.recentSizes();
    const compact = contextBudget.compactSizes();

    // 阶段 2：当宽裕档确实比紧凑档更宽时，最后一轮优先尝试宽裕档以保留刚读取的上下文。
    if (recent.head > compact.head || recent.tail > compact.tail) {
        if (contextBudget.slimEarlierToolResults(messages, lastAssistantIndex + 1, { from: lastAssistantIndex, sizes: recent }) > 0) {
            estimated = contextBudget.estimateMessagesTokens(messages);
            if (estimated <= limit) return estimated;
            messages[lastAssistantIndex] = rawLast;
        }
    }

    // 阶段 3：仍超限时，基于原始最后一轮消息执行紧凑档单次切分；无工具块时普通正文绝不静默截断。
    if (contextBudget.slimEarlierToolResults(messages, lastAssistantIndex + 1, { from: lastAssistantIndex, sizes: compact }) > 0) {
        estimated = contextBudget.estimateMessagesTokens(messages);
    }
    return estimated;
}

/**
 * Input shape: [system, task, ...assistant/heartbeat pairs].
 * 超限时先分级压缩工具结果块以保留历史轮次；仍超限再从老到新成对裁剪历史轮次，最后一对与原始任务始终保护。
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
