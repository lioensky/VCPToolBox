'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { mountMemoryThreads } = require('../routes/memoryThreads');
const { projectMemoryThread } = require('../modules/memoryThreadBackend');

test('admin can query all or selected indices, with per-account job replay', async t => {
    const app = express();
    app.use(express.json());
    const seen = [];
    const expected = Array.from({ length: 70 }, (_, i) => `notes-${String(i).padStart(2, '0')}`);
    mountMemoryThreads(app, {
        base: '/admin_api/memory/threads',
        listDiaries: async () => ['Root', '希夷星池簇', '工程_Timeline', ...expected].reverse(),
        authorize(req) {
            const owner = req.get('authorization');
            return ['one', 'two'].includes(owner) ? { owner } : null;
        },
        service: { async run({ onProgress, diaries }) {
            seen.push(diaries);
            for (let i = 0; i < 260; i++) onProgress({ type: 'probe' });
            return { status: 'complete', reasons: [], chunks: [{ text: '原文\r\n' }] };
        } }
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/admin_api/memory/threads`;
    const headers = { authorization: 'one', 'content-type': 'application/json' };
    const post = payload => fetch(base, { method: 'POST', headers, body: JSON.stringify({ query: 'q', ...payload }) });
    assert.equal((await fetch(`${base}/indices`)).status, 401);
    assert.deepEqual(await (await fetch(`${base}/indices`, { headers })).json(), { indices: expected });
    const missing = await post({ diaries: ['missing'] });
    assert.equal(missing.status, 400);
    assert.deepEqual(await missing.json(), { code: 'INDICES_NOT_INDEXED', error: '所选日记本未出现在当前知识库索引目录', indices: ['missing'] });
    const invalid = await post({ scope: 'all', diaries: [expected[0]] });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'INVALID_THREAD_INPUT');
    assert.equal((await post({ diaries: ['Root', '希夷星池簇', '工程_Timeline'] })).status, 409);
    assert.deepEqual(seen, []);
    assert.equal((await post({ scope: 'selected', diaries: [expected[2], 'Root', '希夷星池簇', expected[0], '工程_Timeline'] })).status, 202);
    const response = await post({ scope: 'all' });
    assert.equal(response.status, 202);
    const { jobId } = await response.json();
    assert.deepEqual(seen, [[expected[2], expected[0]], expected]);
    for (const [path, method] of [['', 'GET'], ['/events', 'GET'], ['', 'DELETE']]) {
        assert.equal((await fetch(`${base}/${jobId}${path}`, { method, headers: { authorization: 'two' } })).status, 404);
    }
    const url = `${base}/${jobId}`;
    const snapshot = await (await fetch(url, { headers: { authorization: 'one' } })).json();
    assert.equal(snapshot.result.chunks[0].text, '原文\r\n');
    const connect = id => fetch(`${url}/events`, { headers: { authorization: 'one', 'last-event-id': String(id) } });
    assert.match(await (await connect(259)).text(), /"type":"terminal"/);
    assert.match(await (await connect(1)).text(), /event: reset/);
});

test('a tight budget raises the threshold rather than selecting one arbitrary tied chunk', () => {
    const chunks = [{ id: 1, text: 'aaa' }, { id: 2, text: 'bbb' }, { id: 3, text: 'ccc' }];
    const result = { status: 'complete', reasons: [], chunks, diagnostics: {
        nodes: [{ id: 1, confidence: 0.8 }, { id: 2, confidence: 0.94 }, { id: 3, confidence: 0.8 }]
    } };
    const view = projectMemoryThread(result, JSON.stringify(chunks.slice(0, 2)).length, s => s.length);
    assert.deepEqual(view.chunks, [chunks[1]]);
    assert.equal(view.confidenceExclusiveFloor, 0.8);
    assert.equal(view.truncated, true);
});
