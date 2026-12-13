'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const trust = require('../modules/trustRuntime');

test('ImageProcessor uses the host upstream without plugin credentials on a cache miss', async t => {
    // Load a separate plugin instance so its SQLite cache stays out of the running service.
    const dir = await fs.mkdtemp(path.join(__dirname, 'image-processor-'));
    const file = path.join(dir, 'image-processor.js');
    await fs.copyFile(require.resolve('../Plugin/ImageProcessor/image-processor'), file);
    const processor = require(file);
    t.after(async () => {
        await processor.shutdown();
        await fs.rm(dir, { recursive: true, force: true });
    });

    const calls = [];
    const description = 'A blue square next to a red circle.';
    const server = http.createServer((req, res) => {
        calls.push([req.url, req.headers.authorization]);
        req.resume();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: description } }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    t.mock.method(trust, 'upstream', () => ({
        apiUrl: `http://127.0.0.1:${server.address().port}/`, apiKey: 'test-only'
    }));
    await processor.initialize({ MultiModalModel: 'vision', MultiModalPrompt: 'Describe' });
    const messages = [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }
    ] }];
    const first = await processor.processMessages(messages);
    assert.ok(first[0].content[0].text.includes(description));
    assert.deepEqual(await processor.processMessages(messages), first);
    assert.deepEqual(calls, [['/v1/chat/completions', 'Bearer test-only']]);
});
