'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const vm = require('node:vm');
const express = require('express');
const source = require('node:fs').readFileSync(require.resolve('../server.js'), 'utf8');
function section(from, to) {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return source.slice(start, end);
}
const utils = section('async function bindMainPort', 'async function waitForActiveRequests') +
    section('function lifecycleGate(', 'app.use(lifecycleGate)');
const bind = vm.runInNewContext(utils + '\nbindMainPort', { http, setTimeout });

test('occupied port rejects before boot; a released port can be reacquired', async t => {
    const owner = await bind(express(), 0, () => false);
    t.after(() => owner.close());
    const port = owner.address().port;
    await assert.rejects(bind(express(), port, () => false), { code: 'EADDRINUSE' });
    const retry = bind(express(), port, () => false);
    setTimeout(() => owner.close(), 80);
    const next = await retry;
    t.after(() => next.close());
    assert.equal(next.address().port, port);
});

test('STARTING and teardown return 503; RUNNING serves business', async t => {
    const app = express();
    const context = { serverLifecycleState: 'STARTING', bootResources: new Set(), SERVER_LIFECYCLE: { RUNNING: 'RUNNING', DRAINING: 'DRAINING' } };
    app.use(vm.runInNewContext(utils + '\nlifecycleGate', context));
    app.use((req, res) => res.send('ok'));
    const owner = await bind(app, 0, () => false);
    t.after(() => owner.close());
    for (const state of ['STARTING', 'RUNNING', 'SHUTTING_DOWN']) {
        context.serverLifecycleState = state;
        const res = await fetch(`http://127.0.0.1:${owner.address().port}/`, { headers: { Connection: 'close' } });
        assert.equal(res.status, state === 'RUNNING' ? 200 : 503);
        await res.text();
    }
});

test('shutdown during boot joins in-flight work and keeps port through storage teardown', { timeout: 5000 }, async t => {
    const events = [];
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const ctx = { http, port: 0, app: express(), setTimeout, clearTimeout, console,
        process: { exit: code => events.push(code) }, activeRequests: new Map(),
        logger: { getLogWriteStream: () => null }, destroyIdleSockets() {}, waitForActiveRequestsToDrain: () => true,
        loadBlacklist: async () => { entered.resolve(); await finish.promise; },
        ensureAgentDirectory: () => events.push('continued'),
        knowledgeBaseManager: { shutdown: async () => {
            const port = api.listener().address().port;
            await assert.rejects(bind(express(), port, () => true), { code: 'EADDRINUSE' });
            events.push('closed');
        } }
    };
    const api = vm.runInNewContext(utils + section('const SERVER_LIFECYCLE =', 'function getServerLifecycleStatus') +
        'let server, humanServer;\n' + section('async function startServer()', "process.on('SIGINT'") +
        '\n({ stop: gracefulShutdown, listener: () => server, bootResources })', ctx);
    t.after(() => api.listener()?.close());
    await entered.promise;
    api.bootResources.add('kb');
    const stops = [api.stop(), api.stop()];
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, []);
    finish.resolve();
    await Promise.all(stops);
    assert.deepEqual(events, ['closed', 0]);
});

test('persistent collision exits with PM2 stop code before any startup work', async t => {
    const holder = await bind(express(), 0, () => false);
    t.after(() => holder.close());
    const calls = [];
    const ctx = { http, app: express(), port: holder.address().port, setTimeout,
        shutdownPromise: null, console: { error() {} },
        process: { exit: code => calls.push(code) }, loadBlacklist: () => calls.push('boot') };
    await vm.runInNewContext(utils + 'let server;\n' + section('async function startServer()', 'async function gracefulShutdown'), ctx);
    assert.deepEqual(calls, [78]);
    const main = require('../ecosystem.config').apps.find(app => app.name === 'vcp-main');
    assert.ok(main.stop_exit_codes.includes(calls[0]));
    assert.ok(main.shutdown_with_message && main.kill_timeout > 60000);
});
