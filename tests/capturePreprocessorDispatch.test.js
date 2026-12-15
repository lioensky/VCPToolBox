const assert = require('node:assert/strict');
const { test } = require('node:test');
const capture = require('../Plugin/CapturePreprocessor/CapturePreprocessor');

function messages(system) {
    return [{ role: 'system', content: system }, { role: 'user', content: 'check' }];
}

function init(processToolCall, config = {}) {
    capture.initialize(config, { pluginManager: { processToolCall } });
}

test('dispatches screenshot and deduplicates window aliases without API credentials', async () => {
    const calls = [];
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
    const windows = { type: 'text', text: 'Window list' };
    init(async (...args) => {
        calls.push(args);
        return { content: [args[1].command === 'ScreenCapture' ? image : windows] };
    });
    const input = messages('Monitor {{VCPScreenShot:QQ}} {{VCPWindowList}} {{VCPProcessList}}');
    await capture.processMessages(input);
    assert.deepEqual(calls, [
        ['ScreenPilot', { command: 'ScreenCapture', ocr: 'false', windowTitle: 'QQ' }, null, 'CapturePreprocessor'],
        ['ScreenPilot', { command: 'QueryWindows' }, null, 'CapturePreprocessor']
    ]);
    assert.equal(input[0].content, 'Monitor');
    assert.deepEqual(input[1].content, [{ type: 'text', text: 'check' }, image, windows]);
});

test('surfaces dispatcher failures and does not wait indefinitely for a node', async () => {
    init(async () => { throw new Error(JSON.stringify({ plugin_error: 'ScreenPilot offline' })); });
    const offline = messages('{{VCPScreenShot:QQ}}');
    await capture.processMessages(offline);
    assert.match(offline[1].content[0].text, /ScreenShot\(QQ\): ScreenPilot offline/);

    init(() => new Promise(() => {}), { MONITOR_TIMEOUT_MS: '10' });
    const timeout = messages('{{VCPWindowList}}');
    await capture.processMessages(timeout);
    assert.match(timeout[1].content[0].text, /WindowList: ScreenPilot request timed out after 10ms/);
});
