'use strict';
// 双重契约验证：
// 1. 完整保留上游原有的 Express 5 app.listen(port, (error) => ...) 监听失败即退契约；
// 2. 验证 startServer() 在加载任何状态库与插件前即通过 acquireInstanceSovereignty 完成确定性主权与端口预检（不提前暴露主端口）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

const {
    SOVEREIGNTY_MAGIC,
    acquireInstanceSovereignty,
    readInstanceLedger,
    writeInstanceLedger,
    releaseInstanceLedgerIfOwned,
    closeLocalControlBeacon
} = require('../modules/instanceSovereignty');

function listenCallback(calls) {
    const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const start = source.indexOf('app.listen(port, ');
    const end = source.indexOf("server.on('connection'", start);
    assert.ok(start > 0 && end > start);
    const callback = `${source.slice(start + 'app.listen(port, '.length, end)} continued(); }`;
    return vm.runInNewContext(`(${callback})`, {
        port: 0,
        INSTANCE_LEDGER_PATH: null,
        SERVER_LIFECYCLE: { RUNNING: 'RUNNING' },
        writeInstanceLedger() {},
        console: { log() {}, error() {} },
        process: { pid: 12345, exit(code) { calls.push(`exit ${code}`); throw new Error('process exit'); } },
        continued: () => calls.push('initialize'),
    });
}

function makeTempLedgerPath(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-sovereignty-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, '.vcp-main-worker.pid');
}

const silentLogger = { log() {}, warn() {}, error() {} };

test('an instance that cannot bind its port in app.listen exits instead of continuing', async t => {
    const holder = net.createServer();
    await new Promise(resolve => holder.listen(0, resolve));
    t.after(() => holder.close());
    const calls = [];
    const callback = listenCallback(calls);
    const error = await new Promise(resolve => express().listen(holder.address().port, value => {
        try { callback(value); } catch (exit) { if (exit.message !== 'process exit') throw exit; }
        resolve(value);
    }));
    assert.equal(error.code, 'EADDRINUSE');
    assert.deepEqual(calls, ['exit 1']);
});

test('an instance that binds its port in app.listen continues normally', () => {
    const calls = [];
    listenCallback(calls)();
    assert.deepEqual(calls, ['initialize']);
});

test('server.js acquires instance sovereignty strictly before initialize() and app.listen()', () => {
    const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const fnStart = source.indexOf('async function startServer()');
    assert.ok(fnStart > 0);
    const acquirePos = source.indexOf('await acquireInstanceSovereignty(', fnStart);
    const initPos = source.indexOf('await initialize()', fnStart);
    const listenPos = source.indexOf('server = app.listen(port, ', fnStart);
    assert.ok(acquirePos > fnStart);
    assert.ok(initPos > acquirePos);
    assert.ok(listenPos > initPos);
});

test('exits immediately without initializing when ledger belongs to a verified live RUNNING instance', async (t) => {
    const ledgerPath = makeTempLedgerPath(t);
    const liveBeacon = net.createServer((socket) => {
        socket.end(`${JSON.stringify({ magic: SOVEREIGNTY_MAGIC, pid: 999991, port: 6005, state: 'RUNNING' })}\n`);
    });
    await new Promise((resolve) => liveBeacon.listen(0, '127.0.0.1', resolve));
    t.after(() => liveBeacon.close());

    writeInstanceLedger(ledgerPath, {
        workerPid: 999991,
        port: 6005,
        controlPort: liveBeacon.address().port,
        state: 'RUNNING'
    });

    const exits = [];
    const acquired = await acquireInstanceSovereignty({
        port: 0,
        ledgerPath,
        enableBeacon: false,
        activeConfirmDelayMs: 20,
        checkPidAlive: (pid) => pid === 999991,
        logger: silentLogger,
        onFatalConflict: (code) => exits.push(code)
    });

    assert.equal(acquired, false);
    assert.deepEqual(exits, [1]);
    assert.equal(readInstanceLedger(ledgerPath).workerPid, 999991);
});

test('takes over cleanly when stale ledger PID was reused by another process (e.g. Docker container restart)', async (t) => {
    const ledgerPath = makeTempLedgerPath(t);
    // Simulate stale ledger pointing to PID 18 (now reused by vcp-admin, whose old controlPort is closed)
    const closedPortProbe = net.createServer();
    await new Promise((resolve) => closedPortProbe.listen(0, '127.0.0.1', resolve));
    const staleControlPort = closedPortProbe.address().port;
    await new Promise((resolve) => closedPortProbe.close(resolve));

    writeInstanceLedger(ledgerPath, {
        workerPid: 18,
        port: 6005,
        controlPort: staleControlPort,
        state: 'RUNNING'
    });

    t.after(() => {
        releaseInstanceLedgerIfOwned(ledgerPath, { workerPid: process.pid });
        closeLocalControlBeacon();
    });

    const exits = [];
    const acquired = await acquireInstanceSovereignty({
        port: 0,
        ledgerPath,
        checkPidAlive: (pid) => pid === 18, // PID 18 is alive, but belongs to another process!
        logger: silentLogger,
        onFatalConflict: (code) => exits.push(code)
    });

    assert.equal(acquired, true);
    assert.deepEqual(exits, []);
    const updated = readInstanceLedger(ledgerPath);
    assert.equal(updated.workerPid, process.pid);
    assert.ok(Number.isInteger(updated.controlPort) && updated.controlPort > 0);
});

test('waits deterministically for DRAINING predecessor to exit before registering STARTING sovereignty', async (t) => {
    const ledgerPath = makeTempLedgerPath(t);
    const predecessor = net.createServer();
    await new Promise((resolve) => predecessor.listen(0, '127.0.0.1', resolve));
    const port = predecessor.address().port;

    const predecessorBeacon = net.createServer((socket) => {
        socket.end(`${JSON.stringify({ magic: SOVEREIGNTY_MAGIC, pid: 888881, port, state: 'DRAINING' })}\n`);
    });
    await new Promise((resolve) => predecessorBeacon.listen(0, '127.0.0.1', resolve));

    let predecessorAlive = true;
    writeInstanceLedger(ledgerPath, {
        workerPid: 888881,
        port,
        controlPort: predecessorBeacon.address().port,
        state: 'DRAINING'
    });

    setTimeout(() => {
        predecessorBeacon.close(() => {
            predecessor.close(() => {
                predecessorAlive = false;
            });
        });
    }, 100);

    t.after(() => closeLocalControlBeacon());

    const exits = [];
    const acquired = await acquireInstanceSovereignty({
        port: { host: '127.0.0.1', port },
        ledgerPath,
        enableBeacon: false,
        handoverPollMs: 25,
        maxHandoverWaitMs: 3000,
        checkPidAlive: (pid) => (pid === 888881 ? predecessorAlive : false),
        logger: silentLogger,
        onFatalConflict: (code) => exits.push(code)
    });

    assert.equal(acquired, true);
    assert.deepEqual(exits, []);
    const ledger = readInstanceLedger(ledgerPath);
    assert.equal(ledger.workerPid, process.pid);
    assert.equal(ledger.state, 'STARTING');

    // Compare-And-Delete prevents late predecessor exit from deleting successor ledger
    assert.equal(releaseInstanceLedgerIfOwned(ledgerPath, { workerPid: 888881 }), false);
    assert.equal(readInstanceLedger(ledgerPath).workerPid, process.pid);
    assert.equal(releaseInstanceLedgerIfOwned(ledgerPath, { workerPid: process.pid }), true);
    assert.equal(readInstanceLedger(ledgerPath), null);
});

test('exits cleanly when port is held by an external unmanaged process without keeping port open', async (t) => {
    const ledgerPath = makeTempLedgerPath(t);
    const externalHolder = net.createServer();
    await new Promise((resolve) => externalHolder.listen(0, '127.0.0.1', resolve));
    t.after(() => externalHolder.close());
    const port = externalHolder.address().port;

    const exits = [];
    const acquired = await acquireInstanceSovereignty({
        port: { host: '127.0.0.1', port },
        ledgerPath,
        transientSocketWaitMs: 60,
        transientPollMs: 20,
        logger: silentLogger,
        onFatalConflict: (code) => exits.push(code)
    });

    assert.equal(acquired, false);
    assert.deepEqual(exits, [1]);
});
