'use strict';

/**
 * Public error vocabulary for application-owned model providers.
 * No upstream message, stack, account identifier or arbitrary object
 * may enter the public response through this module.
 */

const ERROR_DEFINITIONS = new Map([
    ['INVALID_MODEL_ID',
        [400, '模型名称无效。']],
    ['INVALID_EXTENSION_MODEL',
        [400, '扩展模型名称格式无效。']],
    ['INVALID_PROVIDER_REQUEST',
        [400, '模型请求格式无效。']],
    ['PROVIDER_MODEL_CHANGED',
        [409, '本次任务绑定的模型发生变化，请重新确认。']],
    ['PROVIDER_MODEL_UNAVAILABLE',
        [400, '当前连接未提供所选模型，请刷新模型目录。']],
    ['PROVIDER_MODEL_CONFLICT',
        [409, '模型名称存在来源冲突，已停止调用，请检查模型目录。']],
    ['PROVIDER_CATALOG_UNAVAILABLE',
        [503, '扩展模型目录尚未就绪，请刷新模型列表。']],
    ['PROVIDER_CATALOG_EXPIRED',
        [409, '扩展模型目录已失效，请重新刷新模型列表。']],
    ['PROVIDER_ACCESS_DENIED',
        [403, '当前请求未获得模型供应商使用授权。']],
    ['PROVIDER_SELECTION_DENIED',
        [403, '当前应用不允许使用该模型。']],
    ['PROVIDER_IMPLICIT_ROUTE_DENIED',
        [403, '扩展模型不能通过自动路由或容灾隐式启用。']],
    ['PROVIDER_NOT_REGISTERED',
        [503, '模型供应商未注册或已停用。']],
    ['PROVIDER_UNAVAILABLE',
        [503, '模型供应商暂不可用。']],
    ['PROVIDER_NOT_READY',
        [503, '模型供应商尚未就绪。']],
    ['PROVIDER_CHANGED',
        [409, '模型供应商状态已变化，请重新确认。']],
    ['PROVIDER_BINDING_FAILED',
        [503, '模型供应商绑定失败。']],
    ['PROVIDER_REQUEST_CLOSED',
        [409, '本次模型请求已经结束，请重新发起对话。']],
    ['PROVIDER_CONTEXT_BUDGET_EXCEEDED',
        [400, '本轮模型输入的本地估算或请求体大小超过限制，已停止发送。请缩短上下文后重试。']],
    ['INVALID_PROVIDER_CONTRACT',
        [502, '模型供应商接口版本不兼容。']],
    ['INVALID_PROVIDER_RESPONSE',
        [502, '模型供应商返回了不兼容的响应。']],
    ['PROVIDER_BODY_CONSUMED',
        [502, '模型响应正文已被读取。']],
    ['PROVIDER_BIND_TIMEOUT',
        [504, '模型供应商连接准备超时。']],
    ['PROVIDER_RESPONSE_TIMEOUT',
        [504, '等待模型供应商响应超时。']],
    ['PROVIDER_BODY_TIMEOUT',
        [504, '读取模型响应内容超时。']],
    ['PROVIDER_AUTH_REQUIRED',
        [401, '模型供应商授权已失效，请检查连接。']],
    ['PROVIDER_QUOTA_EXCEEDED',
        [429, '当前应用或套餐的用量已达到限制，请检查官方用量页面。']],
    ['PROVIDER_RATE_LIMITED',
        [429, '请求频率或可用额度受到限制，请检查供应商状态与用量。']],
    ['PROVIDER_REQUEST_REJECTED',
        [400, '模型供应商未接受本次请求，请检查请求参数。']],
    ['PROVIDER_USAGE_UNAVAILABLE',
        [503, '供应商暂时无法确认可用额度。']],
    ['PROVIDER_UNSUPPORTED_CAPABILITY',
        [400, '所选模型或当前渠道不支持本次请求的部分功能。']],
    ['PROVIDER_UPSTREAM_FAILURE',
        [502, '模型供应商请求失败。']]
]);

const HTTP_CODES = new Map([
    [400, 'PROVIDER_REQUEST_REJECTED'],
    [401, 'PROVIDER_AUTH_REQUIRED'],
    [403, 'PROVIDER_ACCESS_DENIED'],
    [429, 'PROVIDER_RATE_LIMITED'],
    [503, 'PROVIDER_UNAVAILABLE'],
    [504, 'PROVIDER_RESPONSE_TIMEOUT']
]);

function projectProviderError(code) {
    const approved = typeof code === 'string' &&
        ERROR_DEFINITIONS.has(code)
        ? code : 'PROVIDER_UPSTREAM_FAILURE';

    const [status, message] = ERROR_DEFINITIONS.get(approved);
    return Object.freeze({
        status,
        code: approved,
        message,
        incomplete: true
    });
}

function projectProviderHttpError(status) {
    const code = Number.isInteger(status)
        ? HTTP_CODES.get(status) : undefined;
    return projectProviderError(code);
}

function buildProviderErrorBody(projected) {
    const safe = projectProviderError(projected?.code);
    return {
        error: {
            code: safe.code,
            message: safe.message,
            status: safe.status
        },
        vcp_incomplete: true
    };
}

function buildProviderErrorFrame(projected) {
    const safe = projectProviderError(projected?.code);
    return {
        object: 'chat.completion.chunk',
        vcp_incomplete: true,
        error: {
            code: safe.code,
            message: safe.message,
            status: safe.status
        },
        choices: [{
            index: 0,
            delta: { content: `\n[模型供应商] ${safe.message}\n` },
            finish_reason: null
        }]
    };
}

module.exports = Object.freeze({
    projectProviderError,
    projectProviderHttpError,
    buildProviderErrorBody,
    buildProviderErrorFrame
});