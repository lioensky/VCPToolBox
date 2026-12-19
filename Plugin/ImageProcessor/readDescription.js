'use strict';

// Some gateways return SSE even for stream:false, sometimes labelled application/json.
// Both callers need the entire description before they can update the cache.
async function readDescription(response) {
    const body = (await response.text()).trim();
    if (body.startsWith('{')) {
        return JSON.parse(body).choices?.[0]?.message?.content?.trim();
    }

    let text = '';
    let complete = false;
    for (const line of body.split(/\r\n|\n|\r/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') {
            complete = true;
            break;
        }
        const frame = JSON.parse(data);
        if (frame.error) throw new Error('多模态上游返回错误事件');
        const choice = frame.choices?.find(item => (item.index ?? 0) === 0);
        if (!choice) continue; // e.g. usage-only frame
        if (typeof choice.message?.content === 'string') text = choice.message.content;
        else if (typeof choice.delta?.content === 'string') text += choice.delta.content;
        if (choice.finish_reason) complete = true;
    }
    if (!complete) throw new Error('多模态响应格式异常或流提前结束');
    return text.trim();
}

module.exports = { readDescription };
