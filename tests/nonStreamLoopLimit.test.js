'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');

const tool = step => `<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」,\nstep:「始」${step}「末」\n<<<[END_TOOL_REQUEST]>>>`;
const toolResult = () => ({ success: true, raw: 'ok', content: [{ type: 'text', text: '工具结果' }] });

function baseContext(controller, fetchWithRetry, extra = {}) {
    return {
        apiUrl: 'http://upstream.invalid', apiKey: 'test',
        originalBody: { model: 'test', requestId: 'r', messages: [{ role: 'user', content: '你好' }] },
        abortController: controller,
        pluginManager: { messagePreprocessors: new Map() },
        ToolCallParser, apiRetries: 1, apiRetryDelay: 0, clientIp: '127.0.0.1',
        handoffGate: { isReady: () => false, wait: async () => {} },
        toolExecutor: { execute: async () => toolResult(), executeAll: async calls => calls.map(toolResult) },
        isToolResultError: () => false, fetchWithRetry, writeChatLog() {},
        ...extra,
    };
}

async function runNonStream(replies, max) {
    const queue = [...replies];
    const next = async () => ({
        ok: true, status: 200,
        arrayBuffer: async () => Buffer.from(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: queue.shift() }, finish_reason: 'stop' }],
        })),
    });
    let output;
    const res = { writableEnded: false, destroyed: false, send(data) { output = JSON.parse(data.toString()); this.writableEnded = true; } };
    await new NonStreamHandler(baseContext(new AbortController(), next, { maxVCPLoopNonStream: max })).handle({}, res, await next());
    assert.equal(queue.length, 0);
    return output.choices[0];
}

test('non-stream loop keeps the last answer when the round limit is reached', async () => {
    const choice = await runNonStream([tool(1), tool(2), '最终结论'], 2);
    assert.equal(choice.finish_reason, 'tool-limit');
    assert.equal(choice.message.content.split('最终结论').length - 1, 1);
});

test('non-stream loop does not repeat the answer when it ends below the limit', async () => {
    const choice = await runNonStream([tool(1), '最终结论'], 5);
    assert.equal(choice.finish_reason, 'stop');
    assert.equal(choice.message.content.split('最终结论').length - 1, 1);
});
