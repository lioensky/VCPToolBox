'use strict';

const CLASSIFICATION = {
    TRANSIENT: 'transient',
    CHECKPOINT_RESUME: 'checkpoint_resume',
    FATAL: 'fatal'
};

const TRANSIENT_RE = /await_first_byte|请求等待预算已耗尽|First byte budget exhausted|upstream_no_first_byte|upstream_stalled|upstream_error|upstream_empty_response|上游空回(?!.*finish_reason=length)|流式响应未完成|Stream interrupted before completion|ended prematurely without finishReason|incomplete response|SSE (?:流提前中断|连接异常关闭|流空闲超时)|concurrency limit|rate limit|too many requests|overloaded|capacity|temporarily unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up|上游连接中断|连接(?:被重置|已断开)|HTTP (?:408|429|500|502|503|504|520|521|522|523|524|525|526|529)/i;
const END_ROLE_MARKER = '<<<[END_ROLE_DIVIDE_USER]>>>';
// 渠道侧已经没有这个模型（删模型 / 摘渠道 / 无可用账号）：重试同一模型必然再失败，
// 与瞬态限流分开判定，交给派遣侧立即切 fallback 且不消耗本轮请求预算。
const CHANNEL_MISSING_RE = /model_not_found|no available channel|no_available_accounts|credential_unavailable|model not found|channel not found|无可用渠道|无可用账号|模型不存在/i;
const CONTEXT_BUDGET_RE = /\bcontext_budget\b|委托上下文超限/i;

function isContextBudgetError(err) {
    if (!err) return false;
    if (err.vcpContextBudget || err.response?.data?.vcp_context_budget) return true;
    return CONTEXT_BUDGET_RE.test(String(err.message || ''));
}

function isChannelMissingError(err) {
    if (!err) return false;
    // 非 200 流式响应此时仍是 Readable，直接 JSON.stringify 会因 Socket 循环引用抛错。
    let body = '';
    const data = err.response?.data;
    if (typeof data === 'string') body = data;
    else if (data && typeof data === 'object' && typeof data.pipe !== 'function') {
        try { body = JSON.stringify(data); } catch (_) { body = ''; }
    }
    return CHANNEL_MISSING_RE.test(`${err.message || ''} ${body}`);
}

function hasDanglingToolRequest(partialContent) {
    const raw = String(partialContent || '');
    const lastEnd = raw.lastIndexOf(END_ROLE_MARKER);
    const tail = raw.slice(lastEnd < 0 ? 0 : lastEnd + END_ROLE_MARKER.length);
    return tail.includes('<<<[TOOL_REQUEST]>>>');
}

function classifyStreamError(err) {
    const status = err?.response?.status;
    if (status && [400, 401, 403, 404, 413, 422].includes(status)) {
        return CLASSIFICATION.FATAL;
    }
    // 工具结果确定性未知时，哪怕有结束标记也不得自动重放；超长冷却重试同样没有意义。
    if (err?.toolOutcomeKnown === false) {
        return CLASSIFICATION.FATAL;
    }
    const retryAfterMs = Number(err?.retryAfterMs ?? err?.response?.data?.retryAfterMs);
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 60000) {
        return CLASSIFICATION.FATAL;
    }
    const partialContent = String(err?.partialContent || '');
    const hasBatch = partialContent.includes(END_ROLE_MARKER);
    const msg = String(err?.message || '');
    if (isContextBudgetError(err)) {
        return CLASSIFICATION.FATAL;
    }
    // Box 侧已对空回与无效原生 FC 做过环内补发；耗尽后不可在派遣侧再乘一次重试预算。
    if (/upstream_empty_length|upstream_empty_exhausted|invalid_native_tool_call_exhausted|上游空回[^\]]*finish_reason=length/i.test(msg)) {
        return CLASSIFICATION.FATAL;
    }
    if (err?.toolOutcomeKnown === undefined && msg.includes('执行结果未确认')
        && hasDanglingToolRequest(partialContent)) {
        return CLASSIFICATION.FATAL;
    }
    const isTransient = status === 408 || status === 429 || (status >= 500 && status <= 529) || TRANSIENT_RE.test(msg);
    if (hasBatch && isTransient) {
        return CLASSIFICATION.CHECKPOINT_RESUME;
    }
    if (isTransient) {
        return CLASSIFICATION.TRANSIENT;
    }
    return CLASSIFICATION.FATAL;
}

function createRoundBudget(maxAttempts = 4) {
    let used = 0;
    return {
        canAttempt() {
            return used < maxAttempts;
        },
        recordAttempt() {
            if (used >= maxAttempts) {
                const err = new Error(`BudgetExhausted: attempt limit of ${maxAttempts} reached`);
                err.code = 'ERR_BUDGET_EXHAUSTED';
                throw err;
            }
            used += 1;
            return used;
        },
        /** 渠道缺失这类「换模型才有意义」的失败不占预算：退还本次尝试。 */
        refund() {
            if (used > 0) used -= 1;
            return used;
        },
        getUsed() {
            return used;
        },
        getRemaining() {
            return Math.max(0, maxAttempts - used);
        }
    };
}

module.exports = {
    CLASSIFICATION,
    classifyStreamError,
    createRoundBudget,
    isChannelMissingError,
    isContextBudgetError,
    TRANSIENT_RE,
    CHANNEL_MISSING_RE,
    CONTEXT_BUDGET_RE,
    hasDanglingToolRequest
};
