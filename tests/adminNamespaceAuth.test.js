'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const express = require('express');
const basicAuth = require('basic-auth');
const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const panel = fs.readFileSync(require.resolve('../adminServer.js'), 'utf8');
function section(text, first, after) {
    const a = text.indexOf(first), b = text.indexOf(after, a);
    assert.ok(a >= 0 && b > a, `missing production section: ${first}`);
    return text.slice(a, b);
}
const good = 'Basic ' + Buffer.from('test:admin').toString('base64');
for (const main of [true, false]) test(`${main ? 'main' : 'panel'} admin namespace requires admin credentials`, async t => {
    const app = express(), adminPanelRoutes = express.Router(), forumApiRoutes = express.Router();
    const ctx = vm.createContext({ app, express, basicAuth, Buffer, console, port: 5555,
        adminPanelRoutes, forumApiRoutes, getServerLifecycleStatus: () => 'test', lastShutdownExitCode: null,
        trust: { checkAdmin: async (username, password) => username === 'test' && password === 'admin' },
        acceptsCallbackToken: () => false, serverKey: 'client', loginAttempts: new Map(),
        tempBlocks: new Map(), noCredentialAccess: new Map(), LOGIN_ATTEMPT_WINDOW: 60000,
        MAX_LOGIN_ATTEMPTS: 5, TEMP_BLOCK_DURATION: 1800000,
        MAX_NO_CREDENTIAL_REQUESTS: 100, NO_CREDENTIAL_WINDOW: 60000 });
    let hits = 0;
    const probe = (_req, res) => { hits++; res.sendStatus(204); };
    if (main) {
        vm.runInContext(section(source, 'const publicPanelAssets', '// Image server logic'), ctx);
        vm.runInContext(section(source, '// General API authentication', '// Model allowlists'), ctx);
        vm.runInContext(section(source, "adminRoot.get('/server/lifecycle'", '// 新增：紧急停止路由'), ctx);
        vm.runInContext(section(source, 'adminRoot.use(adminPanelRoutes)', "console.log('服务类插件初始化完成"), ctx);
        app.get('/ordinary', probe);
    } else {
        vm.runInContext(section(panel, 'const adminAuth =', '// 静态文件'), ctx);
        app.use('/admin_api', adminPanelRoutes);
    }
    adminPanelRoutes.all('/probe', probe);
    forumApiRoutes.get('/probe', probe);
    const server = app.listen(0, '127.0.0.1');
    await require('node:events').once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const request = async (path, auth, method = 'GET', accept = 'application/json') => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, redirect: 'manual', headers: { Accept: accept, ...(auth && { Authorization: auth }) } });
        await r.arrayBuffer(); return r;
    };
    const status = async (...args) => (await request(...args)).status;
    for (const prefix of ['/admin_api', '/Admin_Api']) {
        for (const auth of [undefined, 'Bearer client']) for (const method of ['GET','POST']) {
            assert.equal(await status(prefix + '/probe', auth, method), 401);
        }
    }
    assert.equal(hits, 0);
    assert.equal(await status('/Admin_Api/probe', good), 204);
    if (main) {
        assert.equal(await status('/admin_api/forum/probe', good), 204);
        assert.equal(await status('/admin_api/server/lifecycle', good), 200);
        assert.equal(await status('/admin_api/missing', good), 404);
        assert.equal(await status('/ordinary', 'Bearer client'), 204);
        assert.equal(await status('/ordinary', good), 401);
        assert.equal(await status('/AdminPanel/login.html', undefined, 'GET', 'text/html'), 302);
        assert.equal(await status('/admin_api/login.html', undefined), 401);
    }
    const checkAdmin = ctx.trust.checkAdmin;
    const hitsBeforeBusy = hits;
    ctx.trust.checkAdmin = async () => null;
    for (let i = 0; i < 6; i++) {
        const response = await request('/admin_api/probe', good);
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('retry-after'), '1');
    }
    assert.equal(hits, hitsBeforeBusy);
    assert.equal(ctx.loginAttempts.size, 0);
    assert.equal(ctx.tempBlocks.size, 0);
    ctx.trust.checkAdmin = checkAdmin;
    assert.equal(await status('/admin_api/probe', good), 204);
    const wrong = 'Basic ' + Buffer.from('test:wrong').toString('base64');
    for (let i = 0; i < 5; i++) {
        assert.equal(await status('/Admin_Api/probe', wrong), 401);
    }
    assert.equal(await status('/Admin_Api/probe', good), 429);
});