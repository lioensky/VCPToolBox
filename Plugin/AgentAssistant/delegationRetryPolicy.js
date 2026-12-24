'use strict';

const CLASSIFICATION = {
    TRANSIENT: 'transient',
    FATAL: 'fatal'
};

// 适用于 AgentAssistant 非流式（stream: false）axios.post 委托请求的瞬态故障特征
const TRANSIENT_RE = /await_first_byte|请求等待预算已耗尽|First byte budget exhausted|upstream_no_first_byte|upstream_stalled|upstream_empty_response|上游空回(?!.*finish_reason=length)|concurrency limit|rate limit|too many requests|overloaded|capacity|temporarily unavailable|bad gateway|gateway timeout|service unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up|上游连接中断|连接(?:被重置|已断开)|HTTP (?:408|429|500|502|503|504|520|521|522|523|524|525|526|529)/i;

// 渠道侧已经没有这个模型（删模型 / 摘渠道 / 无可用账号）：重试同一模型必然再失败。
// 有备援模型时交给委托层退还预算并立即切 fallbackModels；无备援时直接按 FATAL 终止。
const CHANNEL_MISSING_RE = /model_not_found|no available channel|no_available_accounts|credential_unavailable|model not found|channel not found|无可用渠道|无可用账号|模型不存在/i;

const CONTEXT_BUDGET_RE = /\bcontext_budget\b|context[_-\s]?length[_-\s]?exceeded|maximum context length|prompt[_-\s]?too[_-\s]?long|payload too large|委托上下文超限|超出上下文/i;

// 即使被宿主 catch 包装成 HTTP 500，也属于确定性失败（绝不可误判瞬态或误切备援）
const DETERMINISTIC_FATAL_RE = /VMP_NATIVE_TOOLS_UNSUPPORTED|VMP_EXTENSION_UNAVAILABLE|VMP_EXTENSION_BINDING_FAILED|VMP_REQUEST_CHANGED|invalid[_-\s]?api[_-\s]?key|unauthorized|forbidden|insufficient[_-\s]?quota|quota[_-\s]?exceeded|billing[_-\s]?not[_-\s]?active|content[_-\s]?filter|upstream_empty_length|upstream_empty_exhausted|invalid_native_tool_call_exhausted|上游空回[^\]]*finish_reason=length/i;

function extractErrorText(err) {
    if (!err) return '';
    let body = '';
    const data = err.response?.data;
    if (typeof data === 'string') {
        body = data;
    } else if (data && typeof data === 'object' && typeof data.pipe !== 'function') {
        try {
            body = JSON.stringify(data);
        } catch (_) {
            body = '';
        }
    }
    return `${err.message || ''} ${err.code || ''} ${body}`.trim();
}

function isContextBudgetError(err) {
    if (!err) return false;
    if (err.vcpContextBudget || err.response?.data?.vcp_context_budget) return true;
    return CONTEXT_BUDGET_RE.test(extractErrorText(err));
}

function isChannelMissingError(err) {
    if (!err) return false;
    return CHANNEL_MISSING_RE.test(extractErrorText(err));
}

/**
 * 面向 AgentAssistant 非流式（stream: false）axios.post 的错误分类：
 * - 渠道缺失、确定性 4xx、上下文超限、宿主 500 包装的确定性错误、超长 retryAfterMs 一律判 FATAL；
 * - 网络错误码、408/429/5xx 瞬态网关异常判 TRANSIENT。
 * 注意：渠道缺失对“当前同一模型”是 FATAL；是否切换备援模型由外层 executeDelegationRoundWithRetry 先行判定。
 */
function classifyDelegationError(err) {
    if (!err) return CLASSIFICATION.FATAL;
    const status = err?.response?.status;
    const combinedText = extractErrorText(err);

    if (status && [400, 401, 403, 404, 413, 422].includes(status)) {
        return CLASSIFICATION.FATAL;
    }
    if (isChannelMissingError(err)) {
        return CLASSIFICATION.FATAL;
    }
    if (isContextBudgetError(err)) {
        return CLASSIFICATION.FATAL;
    }
    if (DETERMINISTIC_FATAL_RE.test(combinedText)) {
        return CLASSIFICATION.FATAL;
    }
    const retryAfterMs = Number(err?.retryAfterMs ?? err?.response?.data?.retryAfterMs);
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 60000) {
        return CLASSIFICATION.FATAL;
    }

    const isTransient = status === 408
        || status === 429
        || (Number.isInteger(status) && status >= 500 && status <= 529)
        || TRANSIENT_RE.test(combinedText);
    return isTransient ? CLASSIFICATION.TRANSIENT : CLASSIFICATION.FATAL;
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
    classifyDelegationError,
    classifyStreamError: classifyDelegationError,
    createRoundBudget,
    extractErrorText,
    isChannelMissingError,
    isContextBudgetError,
    TRANSIENT_RE,
    CHANNEL_MISSING_RE,
    CONTEXT_BUDGET_RE,
    DETERMINISTIC_FATAL_RE
};
