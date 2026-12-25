'use strict';
// 端口被占用时，Express 5 仍会调用 app.listen 的回调并传入错误。
// 从 server.js 取出真实的回调开头执行，确认未监听成功的实例会退出，而不是继续初始化。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

function listenCallback(calls) {
    const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const start = source.indexOf('app.listen(port, ');
    const end = source.indexOf("server.on('connection'", start);
    assert.ok(start > 0 && end > start);
    const callback = `${source.slice(start + 'app.listen(port, '.length, end)} continued(); }`;
    return vm.runInNewContext(`(${callback})`, {
        port: 0,
        console: { log() {}, error() {} },
        process: { exit(code) { calls.push(`exit ${code}`); throw new Error('process exit'); } },
        continued: () => calls.push('initialize'),
    });
}

test('an instance that cannot bind its port exits instead of initializing', async t => {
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

test('an instance that binds its port initializes as before', () => {
    const calls = [];
    listenCallback(calls)();
    assert.deepEqual(calls, ['initialize']);
});
