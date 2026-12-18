'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const runner = require('../Plugin/AsyncToolRunner/AsyncToolRunner.js');

const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(processToolCall, tools = ['ComfyUIGen']) {
    const written = [];
    const pushed = [];
    const calls = [];
    const pluginManager = {
        getPlugin: name => name === 'AsyncToolRunner'
            ? { webSocketPush: { enabled: true, messageType: 'plugin_callback_notification' } }
            : (tools.includes(name) ? {} : undefined),
        processToolCall: (...args) => { calls.push(args); return processToolCall(...args); },
    };
    runner._setDepsForTest({
        pluginManager: () => pluginManager,
        writeResult: async (taskId, payload) => { written.push({ taskId, payload }); },
        broadcast: (message, target) => pushed.push({ message, target }),
    });
    runner.initialize({});
    return { written, pushed, calls };
}

test('returns at once with a placeholder, then publishes the result like a plugin callback', async () => {
    let finish;
    const h = harness(() => new Promise(resolve => { finish = resolve; }));
    const reply = await runner.processToolCall(
        { command: 'Run', tool: 'ComfyUIGen', tool_command: 'ComfyUIGenerateImage', prompt: 'cat', maid: 'Nova' },
        { requestIp: '127.0.0.1' });
    const taskId = /\{\{VCP_ASYNC_RESULT::AsyncToolRunner::(atr-[\w-]+)\}\}/.exec(reply.content[0].text)[1];
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].slice(0, 3), ['ComfyUIGen', { command: 'ComfyUIGenerateImage', prompt: 'cat', maid: 'Nova' }, '127.0.0.1']);
    assert.equal(h.written.length, 0);

    finish({ content: [{ type: 'text', text: 'image at http://x/a.png' }, { type: 'image_url', image_url: { url: 'data:' } }] });
    await settle(); await settle();
    assert.equal(h.written.length, 1);
    assert.equal(h.written[0].taskId, taskId);
    assert.equal(h.written[0].payload.status, 'Succeed');
    assert.equal(h.written[0].payload.requestId, taskId);
    assert.match(h.written[0].payload.message, /a\.png[\s\S]*1 image part/);
    assert.deepEqual(h.pushed[0], { message: { type: 'plugin_callback_notification', data: h.written[0].payload }, target: null });
    assert.equal(runner._runningForTest().size, 0);
});

test('a failing tool publishes Failed with the plugin error', async () => {
    const h = harness(async () => { throw new Error(JSON.stringify({ plugin_error: 'ComfyUI timed out' })); });
    await runner.processToolCall({ tool: 'ComfyUIGen' });
    await settle(); await settle();
    assert.equal(h.written[0].payload.status, 'Failed');
    assert.match(h.written[0].payload.message, /ComfyUI timed out/);
});

test('refuses unknown tools, itself, and more than the running limit', async () => {
    harness(() => new Promise(() => {}));
    await assert.rejects(runner.processToolCall({ tool: 'Nope' }), /No tool named Nope/);
    await assert.rejects(runner.processToolCall({ tool: 'AsyncToolRunner' }), /cannot run itself/);
    await assert.rejects(runner.processToolCall({ command: 'Other', tool: 'ComfyUIGen' }), /Unknown command/);
    runner.initialize({ ASYNC_TOOL_RUNNER_MAX_RUNNING: '1' });
    runner._runningForTest().clear();
    await runner.processToolCall({ tool: 'ComfyUIGen' });
    await assert.rejects(runner.processToolCall({ tool: 'ComfyUIGen' }), /already running/);
    runner._runningForTest().clear();
});

test('reads results the way ToolExecutor does: silent rejection, success:false, scalar wrapper, approval note', async () => {
    const cases = [
        [undefined, 'Failed', /审批时被拒绝/],
        [{ success: false, error: 'quota exceeded' }, 'Failed', /quota exceeded/],
        [{ original_plugin_output: 'line 1\nline 2', MaidName: 'Nova', timestamp: 't', tool_call_record_id: 'r' }, 'Succeed', /^### [^\n]+\n\nline 1\nline 2$/],
        [{ content: [{ type: 'text', text: 'drawn' }], __vcpApprovalFeedback: '画小一点' }, 'Succeed', /drawn\n\n【用户审核留言】\n画小一点/],
    ];
    for (const [value, status, pattern] of cases) {
        const h = harness(async () => value);
        await runner.processToolCall({ tool: 'ComfyUIGen' });
        await settle(); await settle();
        assert.equal(h.written[0].payload.status, status);
        assert.match(h.written[0].payload.message, pattern);
        assert.doesNotMatch(h.written[0].payload.message, /__vcpApprovalFeedback|tool_call_record_id/);
    }
});

test('refuses tools that agents may not call, before starting anything', async () => {
    const h = harness(async () => 'x');
    runner._setDepsForTest({ pluginManager: () => ({ getPlugin: () => ({ agentCallable: false }), processToolCall: () => { throw new Error('ran'); } }) });
    await assert.rejects(runner.processToolCall({ tool: 'AdminOnly' }), /not callable by agents/);
    assert.equal(h.written.length, 0);
});

test('shutdown writes running tasks as interrupted; a late finish is not published again', async () => {
    let finish;
    const h = harness(() => new Promise(resolve => { finish = resolve; }));
    await runner.processToolCall({ tool: 'ComfyUIGen' });
    await runner.shutdown();
    assert.equal(h.written.length, 1);
    assert.equal(h.written[0].payload.status, 'Failed');
    assert.match(h.written[0].payload.message, /已中断/);
    assert.equal(runner._runningForTest().size, 0);
    finish('late');
    await settle(); await settle();
    assert.equal(h.written.length, 1);
});

test('carries the requesting conversation into the inner call and the published result', async () => {
    let finish;
    const h = harness(() => new Promise(resolve => { finish = resolve; }));
    const conversation = { agentId: 'Nova', topicId: 'topic_1' };
    await runner.processToolCall({ tool: 'ComfyUIGen' }, { conversation });
    assert.deepEqual(h.calls[0][4], { conversation });
    finish('done');
    await settle(); await settle();
    assert.deepEqual(h.written[0].payload.conversation, conversation);
    assert.deepEqual(h.pushed[0].message.data.conversation, conversation);
});

test('without a conversation the payload has none', async () => {
    const h = harness(async () => 'done');
    await runner.processToolCall({ tool: 'ComfyUIGen' });
    await settle(); await settle();
    assert.equal('conversation' in h.written[0].payload, false);
});
