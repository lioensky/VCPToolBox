'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const express = require('express');
const { createMemoryThreadArchive } = require('../modules/memoryThreadArchive');
const { mountMemoryThreads } = require('../routes/memoryThreads');

const input = { query: '索引换代', diaries: ['b', 'a'] };
const base = '/v1/memory/threads';

async function serve(dir, service, scope = new Set(['a', 'b'])) {
    const archive = createMemoryThreadArchive(dir);
    await archive.ready;
    const app = express();
    app.use(express.json());
    mountMemoryThreads(app, { archive, service, listDiaries: async () => [...scope], authorize(req) {
        const owner = req.get('x-test-owner') || 'owner1';
        return { owner };
    } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        archive,
        request(suffix = '', opts) { return fetch(`http://127.0.0.1:${server.address().port}${base}${suffix}`, opts); },
        close: () => new Promise(resolve => server.close(resolve))
    };
}

function post(api, body) {
    return api.request('', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function finished(api, id) {
    for (let i = 0; i < 100; i++) {
        const item = await (await api.request(`/${id}`)).json();
        if (item.endedAt) return item;
        await sleep(10);
    }
    assert.fail('job did not finish');
}

test('deduplicates inflight work, reuses archived raw output and replays after restart', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-thread-'));
    let api;
    t.after(async () => { if (api) await api.close(); await rm(dir, { recursive: true, force: true }); });
    let runs = 0;
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const service = { async run({ onProgress }) {
        runs++;
        for (let i = 0; i < 260; i++) onProgress({ type: 'probe' });
        await hold;
        return { status: 'complete', reasons: [], chunks: [{ text: '原文\r\n' }] };
    } };
    api = await serve(dir, service);
    const [a, b] = await Promise.all([post(api, input), post(api, { ...input, diaries: ['a', 'b'] })]);
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    const [one, two] = await Promise.all([a.json(), b.json()]);
    assert.equal(one.jobId, two.jobId);
    assert.ok([one.reused, two.reused].includes('inflight'));
    release();
    await finished(api, one.jobId);
    await api.close();
    const scope = new Set(['a', 'b']);
    api = await serve(dir, service, scope);
    const cached = await post(api, input);
    assert.equal(cached.status, 200);
    const body = await cached.json();
    assert.equal(body.reused, 'history');
    assert.equal(body.result.chunks[0].text, '原文\r\n');
    assert.equal(runs, 1);
    assert.match(await (await api.request(`/${one.jobId}/events`)).text(), /event: reset[\s\S]*"type":"probe"[\s\S]*"type":"terminal"/);
    assert.equal((await (await api.request('?q=' + encodeURIComponent('换代'))).json()).items.length, 1);
    assert.equal((await (await api.request('', { headers: { 'x-test-owner': 'owner2' } })).json()).items.length, 0);
    scope.delete('b');
    assert.equal((await api.request(`/${one.jobId}`)).status, 200);
    assert.equal((await api.request(`/${one.jobId}/events`)).status, 200);
    assert.equal((await post(api, input)).status, 400);
    scope.add('b');
    const refreshed = await post(api, { ...input, refresh: true });
    assert.equal(refreshed.status, 202);
    const fresh = await refreshed.json();
    assert.notEqual(fresh.jobId, one.jobId);
    await finished(api, fresh.jobId);
    assert.equal(runs, 2);
});

test('an unfinished checkpoint becomes interrupted on restart, without inventing a result', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-thread-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const archive = createMemoryThreadArchive(dir);
    const id = '00000000-0000-0000-0000-000000000001';
    await archive.save({ version: 1, id, owner: 'owner1', input, status: 'running', started: Date.now(),
        ended: 0, seq: 1, events: [{ seq: 1, type: 'probe' }], result: null });
    const restarted = createMemoryThreadArchive(dir);
    await restarted.ready;
    const job = await restarted.get(id);
    assert.equal(job.status, 'interrupted');
    assert.equal(job.result, null);
    assert.deepEqual(job.events.at(-1), { seq: 2, type: 'terminal', status: 'interrupted', reason: 'server-restart' });
});
