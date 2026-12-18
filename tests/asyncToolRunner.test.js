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
