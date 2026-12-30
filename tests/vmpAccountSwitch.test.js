'use strict';

// Switching between signed-in profiles. Temporary stores only; every HTTP
// exit is a fake fetch and no test reaches the browser sign-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPlanAccounts } = require('../Plugin/VMPChatGPT/lib/planAccounts');
const { createPlanStore } = require('../Plugin/VMPChatGPT/lib/planStore');
const { createAdminService } = require('../Plugin/VMP/lib/admin');

const signal = new AbortController().signal;
const metadata = issuer => Response.json({
    issuer, authorization_endpoint: issuer + '/authorize',
    token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys'
});

function account(name, { expired = false, signedIn = true } = {}) {
    const profile = {
        id: crypto.randomUUID(), clientId: 'client-' + name, subject: 'subject-' + name,
        email: name + '@example.invalid'
    };
    const session = signedIn ? {
        clientId: profile.clientId, subject: profile.subject, email: profile.email,
        activationId: crypto.randomUUID(), accessToken: 'token-' + name,
        refreshToken: 'refresh-' + name, idToken: 'id',
        scopes: ['chatgpt.tokens.use.direct', 'resource.invoke'],
        savedAt: Date.now() - 120000, expiresAt: Date.now() + (expired ? -1000 : 3600000)
    } : null;
    return { ...profile, session };
}

async function setup(t, profiles, {
    renew = () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
    serve = () => Response.json({ models: [] }),
    wrap = store => store
} = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-switch-'));
    const renewals = [];
    const served = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const { origin, pathname } = new URL(url);
        if (pathname === '/.well-known/openid-configuration') return metadata(origin);
        if (pathname === '/token') {
            renewals.push(init.body.get('refresh_token'));
            return renew(renewals.length);
        }
        if (pathname === '/keys') throw new Error('offline');
        served.push(init.headers.Authorization);
        return serve(init.headers.Authorization, pathname);
    });
    const store = createPlanStore({ directory });
    await store.transaction(state => {
        state.profiles.push(...profiles);
        state.activeId = profiles[0].id;
    });
    const changes = [];
    let owner;
    owner = createPlanAccounts({
        store: wrap(store, () => owner), onChange: state => changes.push(state)
    });
    t.after(async () => {
        await owner.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    await owner.initialize();
    const read = id => store.transaction(state => ({
        activeId: state.activeId,
        session: state.profiles.find(profile => profile.id === id).session
    }));
    return { owner, renewals, served, changes, read };
}

test('切到仍在登录的账号：不续期、不开浏览器，旧连接被替换，原账号保留会话', async t => {
    const [a, b] = [account('a'), account('b')];
    const f = await setup(t, [a, b]);
    const before = f.owner.status();
    const old = f.owner.connection();
    await old.getCatalog(signal);

    const state = await f.owner.activate({ profileId: b.id });
    assert.equal(state.phase, 'connected');
    assert.equal(state.activeId, b.id);
    assert.ok(state.ready);
    assert.ok(state.generation > before.generation);
    assert.deepEqual(state.accounts.map(item => [item.active, item.signedIn]),
        [[false, true], [true, true]]);
    assert.deepEqual(f.renewals, []);

    // The retired connection can no longer spend either account.
    assert.ok(old.signal.aborted);
    assert.equal(old.isReady(), false);
    await assert.rejects(old.getCatalog(signal));

    await f.owner.connection().getCatalog(signal);
    assert.deepEqual(f.served, ['Bearer token-a', 'Bearer token-b']);

    const saved = await f.read(b.id);
    assert.equal(saved.activeId, b.id);
    assert.notEqual(saved.session.activationId, b.session.activationId);
    assert.equal((await f.read(a.id)).session.accessToken, 'token-a');

    // Selecting the active account again keeps the live connection.
    const live = f.owner.connection();
    await f.owner.activate({ profileId: b.id });
    assert.equal(f.owner.status().generation, state.generation);
    assert.ok(live.isReady());

    await f.owner.activate({ profileId: a.id });
    assert.equal(f.owner.status().activeId, a.id);
    assert.equal(live.isReady(), false);
});

test('目标账号已过期且被拒绝续期：报需要重新登录，当前账号和连接不变', async t => {
    const [a, b, c] = [account('a'), account('b', { expired: true }), account('c', { signedIn: false })];
    const f = await setup(t, [a, b, c]);
    const old = f.owner.connection();
    const generation = f.owner.status().generation;

    await assert.rejects(f.owner.activate({ profileId: b.id }), { code: 'PLAN_REAUTH_REQUIRED' });
    assert.deepEqual(f.renewals, ['refresh-b']);
    await assert.rejects(f.owner.activate({ profileId: c.id }), { code: 'PLAN_REAUTH_REQUIRED' });
    await assert.rejects(f.owner.activate({ profileId: crypto.randomUUID() }),
        { code: 'PLAN_INVALID_REGISTRATION' });

    const state = f.owner.status();
    assert.equal(state.activeId, a.id);
    assert.equal(state.generation, generation);
    assert.equal(state.phase, 'connected');
    assert.equal(state.lastError, null);
    assert.ok(old.isReady());
    await old.getCatalog(signal);
    // The rejected session is gone, so the list offers a sign-in for it.
    assert.deepEqual(state.accounts.map(item => item.signedIn), [true, false, false]);
    assert.equal((await f.read(b.id)).session, null);
    assert.equal((await f.read(b.id)).activeId, a.id);
});

test('目标账号已过期但可续期：续期后切换；续期暂时失败则不切换、不登出', async t => {
    const [a, b] = [account('a'), account('b', { expired: true })];
    const f = await setup(t, [a, b], { renew: n => n === 1
        ? Response.json({}, { status: 503 })
        : Response.json({ access_token: 'renewed-b', token_type: 'Bearer', expires_in: 3600 }) });

    await assert.rejects(f.owner.activate({ profileId: b.id }), { code: 'PLAN_REFRESH_TEMPORARY' });
    assert.equal(f.owner.status().activeId, a.id);
    assert.equal((await f.read(b.id)).session.accessToken, 'token-b');

    await f.owner.activate({ profileId: b.id });
    await f.owner.connection().getCatalog(signal);
    assert.equal(f.served.at(-1), 'Bearer renewed-b');
    assert.equal((await f.read(b.id)).session.refreshToken, 'refresh-b');
});

test('切换后用量暂停不带到新账号，用途确认仍按账号各自进行', async t => {
    const [a, b] = [account('a'), account('b')];
    const limited = () => Response.json(
        { error: { code: 'subscription_sharing_usage_limit_exceeded' } }, { status: 429 });
    const f = await setup(t, [a, b], { serve: token => token === 'Bearer token-a'
        ? limited() : Response.json({ models: [] }) });
    const request = { model: 'gpt-test', stream: true, store: false, input: [{ role: 'user', content: 'hi' }] };
    await assert.rejects(Array.fromAsync(f.owner.connection().openText(request, signal)),
        { code: 'PLAN_USAGE_LIMIT' });
    assert.equal(f.owner.status().lastError, 'PLAN_USAGE_LIMIT');

    await f.owner.acknowledgePlanUse({ profileId: a.id });
    assert.equal(f.owner.status().welcomePending, false);

    const state = await f.owner.activate({ profileId: b.id });
    assert.equal(state.lastError, null);
    assert.equal(f.owner.resumeAfterUsageReview(), false);
    assert.equal(state.welcomePending, true);
    await assert.rejects(f.owner.acknowledgePlanUse({ profileId: a.id }), { code: 'PLAN_ACCOUNT_CHANGED' });
    await f.owner.acknowledgePlanUse({ profileId: b.id });
    assert.equal(f.owner.status().welcomePending, false);
    await f.owner.connection().getCatalog(signal);
});

test('另一进程改了当前账号时拒绝切换', async t => {
    const [a, b] = [account('a'), account('b')];
    let moved = false;
    const f = await setup(t, [a, b], { wrap: store => ({
        close: () => store.close(),
        transaction: (work, abort) => store.transaction(state => {
            if (moved) state.activeId = null;
            return work(state);
        }, abort)
    }) });
    moved = true;
    await assert.rejects(f.owner.activate({ profileId: b.id }), { code: 'PLAN_ACCOUNT_CHANGED' });
});

test('已有账号在用时可以开始登录另一个账号，不再要求先断开', async t => {
    const [a, b] = [account('a'), account('b', { signedIn: false })];
    // Cancel as soon as the opening transaction has accepted the request, so
    // the flow stops before discovery and the browser.
    const f = await setup(t, [a, b], { wrap: (store, owner) => ({
        close: () => store.close(),
        transaction: (work, abort) => store.transaction(async state => {
            const result = await work(state);
            owner()?.cancelSignIn();
            return result;
        }, abort)
    }) });
    const old = f.owner.connection();
    for (const profileId of [b.id, null]) {
        await assert.rejects(f.owner.connect({ profileId }), { name: 'AbortError' });
    }
    assert.equal(f.owner.status().activeId, a.id);
    assert.ok(old.isReady());
    assert.equal((await f.read(a.id)).session.accessToken, 'token-a');
});

test('管理接口的 activate 必须带合法 profileId，并转给供应商', async () => {
    const calls = [];
    const profileId = crypto.randomUUID();
    const api = {
        status: () => ({ phase: 'connected', accounts: [] }),
        async activate(options) {
            calls.push(options);
            if (calls.length === 2) throw Object.assign(new Error('x'), { code: 'PLAN_REAUTH_REQUIRED' });
        }
    };
    const entry = { providerId: 'chatgpt-plan', enabled: true, phase: 'enabled' };
    const admin = createAdminService({
        status: () => ({}), list: () => [entry], provider: () => api
    });
    assert.ok(admin.list().providers[0].actions.includes('activate'));
    for (const body of [{ action: 'activate' }, { action: 'activate', profileId: 'x' },
        { action: 'activate', profileId, requestConsent: true }]) {
        assert.throws(() => admin.start('chatgpt-plan', body), { code: 'VMP_INVALID_REQUEST' });
    }
    const done = async () => {
        admin.start('chatgpt-plan', { action: 'activate', profileId });
        await new Promise(resolve => setImmediate(resolve));
        return admin.list().providers[0].operation;
    };
    assert.deepEqual(await done(), { serial: 1, action: 'activate', pending: false, ok: true });
    assert.deepEqual(calls[0], { profileId });
    assert.equal((await done()).error, 'PLAN_REAUTH_REQUIRED');
});

test('当前没有选中账号时，也可以直接切到仍在登录的账号', async t => {
    const [a, b] = [account('a'), account('b')];
    const f = await setup(t, [a, b]);
    await f.owner.disconnect();
    assert.equal(f.owner.status().activeId, null);
    assert.equal((await f.read(b.id)).session.accessToken, 'token-b');

    const state = await f.owner.activate({ profileId: b.id });
    assert.equal(state.activeId, b.id);
    assert.ok(state.ready);
    await f.owner.connection().getCatalog(signal);
    assert.equal(f.served.at(-1), 'Bearer token-b');
});
