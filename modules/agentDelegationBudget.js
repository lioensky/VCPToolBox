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

/**
 * 保留区里剩下的 assistant 消息（最后一条及倒数第二条）常带着本轮的超长工具结果：
 * 成对裁剪动不了它们，循环一次都进不去。这里复用历史裁剪的同一套规则，把每条工具
 * 结果块压成「工具名/状态 + 省略说明 + 结尾」。没有可压缩的块时返回 false。
 */
function compressPreservedAssistants(messages) {
    const targets = [];
    for (let i = messages.length - 1; i >= 2 && targets.length < 2; i--) {
        if (messages[i]?.role === 'assistant') targets.push(i);
    }
    let changed = false;
    for (const index of targets) {
        const message = messages[index];
        if (typeof message.content === 'string') {
            const next = contextBudget.slimToolResultBlocks(message.content);
            if (next !== message.content) {
                messages[index] = { ...message, content: next };
                changed = true;
            }
        } else if (Array.isArray(message.content)) {
            let partChanged = false;
            const content = message.content.map(part => {
                if (!part || typeof part.text !== 'string') return part;
                const next = contextBudget.slimToolResultBlocks(part.text);
                if (next === part.text) return part;
                partChanged = true;
                return { ...part, text: next };
            });
            if (partChanged) {
                messages[index] = { ...message, content };
                changed = true;
            }
        }
    }
    return changed;
}

/**
 * Input shape: [system, task, ...assistant/heartbeat pairs].
 * 成对裁剪之后仍超限时，压缩保留区里的工具结果再估一次；仍超才判 over。
 */
function fitDelegationWindow(messages, limit) {
    const weights = messages.map(contextBudget.estimateMessageTokens);
    let estimated = weights.reduce((total, weight) => total + weight, 0);
    let keepFrom = 2;
    while (estimated > limit && keepFrom < messages.length - 2) {
        estimated -= weights[keepFrom] + weights[keepFrom + 1];
        keepFrom += 2;
    }
    if (keepFrom > 2) messages.splice(2, keepFrom - 2);
    if (estimated > limit && compressPreservedAssistants(messages)) {
        estimated = contextBudget.estimateMessagesTokens(messages);
    }
    return { estimated, limit, over: estimated > limit };
}

function delegationBudgetReport(details, fallbackMessage) {
    if (!details || !Number.isFinite(details.estimated) || !Number.isFinite(details.limit)) return null;
    return `委托上下文超限（${details.stage}）：估算 ${details.estimated} token，上限 ${details.limit}。`
        + (typeof fallbackMessage === 'string' ? ` ${fallbackMessage}` : '');
}

module.exports = { delegationHeaders, isAgentDelegation, delegationLimit, fitDelegationWindow, delegationBudgetReport };
