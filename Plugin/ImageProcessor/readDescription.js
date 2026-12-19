'use strict';

const ABNORMAL_FINISH = new Set([
    'error', 'failed', 'timeout', 'network_error', 'content_filter', 'abort', 'aborted', 'cancelled', 'canceled',
    'malformed_response', 'length', 'max_tokens', 'tool_calls', 'function_call'
]);

function extractText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(part => {
        if (typeof part === 'string') return part;
        if (part?.type && part.type !== 'text' && part.type !== 'output_text') return '';
        return typeof part?.text === 'string' ? part.text : '';
    }).join('');
}

// 错误会进入聊天上下文，只返回可识别的错误类别，避免回显网关原文。
function upstreamError(error) {
    const detail = [error?.code, error?.type, error?.message, typeof error === 'string' ? error : ''].join(' ');
    if (/rate[ _-]?limit|too many requests|限流/i.test(detail)) return new Error('多模态上游请求被限流');
    if (/timed?\s*out|超时/i.test(detail)) return new Error('多模态上游请求超时');
    if (/unauthorized|authentication|invalid_api_key|鉴权/i.test(detail)) return new Error('多模态上游鉴权失败');
    return new Error('多模态上游返回错误');
}

function readChoice(data) {
    let frame;
    try {
        frame = JSON.parse(data);
    } catch {
        throw new Error('多模态响应 JSON 格式异常');
    }
    if (frame?.error) throw upstreamError(frame.error);
    const choice = frame?.choices?.find(item => (item.index ?? 0) === 0);
    const reason = String(choice?.finish_reason ?? '').trim().toLowerCase();
    if (ABNORMAL_FINISH.has(reason)) throw new Error(`多模态响应异常结束：${reason}`);
    return choice;
}

// 部分网关即使收到 stream:false 也返回 SSE，甚至仍标注为 application/json。
async function readDescription(response) {
    const body = (await response.text()).trim();
    if (response.ok === false) throw new Error(`多模态上游请求失败：HTTP ${response.status}`);
    if (body.startsWith('{')) return extractText(readChoice(body)?.message?.content).trim();

    let text = '';
    let complete = false;
    for (const line of body.split(/\r\n|\n|\r/)) {
        if (/^event:\s*error\s*$/i.test(line)) throw new Error('多模态上游返回错误事件');
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') {
            complete = true;
            break;
        }
        const choice = readChoice(data);
        if (!choice) continue; // e.g. usage-only frame
        const message = extractText(choice.message?.content);
        if (message.trim()) text = message;
        else text += extractText(choice.delta?.content);
        if (String(choice.finish_reason ?? '').trim()) complete = true;
    }
    if (!complete) throw new Error('多模态响应格式异常或流提前结束');
    return text.trim();
}

// 每次尝试独立计时，覆盖连接和读取正文。单次超时允许重试，调用方取消则终止整组。
async function requestDescription(fetch, endpoint, options) {
    const deadline = AbortSignal.timeout(60_000);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    try {
        const response = await fetch(endpoint, { ...options, signal });
        return await readDescription(response);
    } catch (error) {
        if (deadline.aborted) throw new Error('多模态转写请求超时（60 秒）');
        throw error;
    }
}

module.exports = { readDescription, requestDescription };
