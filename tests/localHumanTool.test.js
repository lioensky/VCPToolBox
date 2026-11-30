'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes, createHash } = require('node:crypto');
const { createLocalHumanTool } = require('../modules/localHumanTool');
const { VAULT_BASENAME } = require('../modules/localTrustVault');

test('no tools means no listener; a non-empty allowlist requires a valid credential', () => {
    assert.equal(createLocalHumanTool(), null);
    assert.equal(createLocalHumanTool({ http: {}, https: null }), null);
    assert.throws(() => createLocalHumanTool({ http: { Fixture: ['Read'] } }), /Missing or invalid HumanTool credential/);
});
test('disabled transport never falls back to the other policy', () => {
    const allow = { Fixture: ['Read'] };
    assert.equal(createLocalHumanTool({ http: null, https: allow }), null);
    assert.equal(createLocalHumanTool({ tls: {}, http: allow, https: null }), null);
});

test('exact authorization and protocol on a disposable listener', async t => {
    const token = 'Tea123';
    const dispatched = [];
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const { server } = createLocalHumanTool({
        tokenHash, http: { Fixture: ['Read'] }, https: { Fixture: ['Write'] },
        dispatch(name, args) {
            dispatched.push({ name, args });
            return { success: true };
        }
    });
    server.listen({ port: 0 });
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/v1/human/tool`;
    const preflight = await fetch(url, {
        method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
    assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization, Content-Type/i);
    assert.equal(preflight.headers.has('access-control-allow-credentials'), false);
    assert.equal(dispatched.length, 0);
    const post = (name, args, bearer = token) => fetch(url, {
        method: 'POST', headers: { Origin: 'null', 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ name, arguments: args })
    });
    const unauthorized = await post('Fixture', { command: 'Read' }, randomBytes(32).toString('base64url'));
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('access-control-allow-origin'), '*');
    assert.equal((await post('Unknown', { command: 'Read' })).status, 403);
    assert.equal((await post('Fixture', { command: 'Write' })).status, 403);
    assert.equal((await post('Fixture', { command: 'Read', command2: 'Write' })).status, 403);
    assert.equal((await post('Fixture', { command: 'Read', data: { path: VAULT_BASENAME } })).status, 403);
    const success = await post('Fixture', { command: 'Read', value: 3 });
    assert.equal(success.status, 200);
    assert.equal(success.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await success.json(), { success: true });
    assert.deepEqual(dispatched, [{ name: 'Fixture', args: { command: 'Read', value: 3 } }]);
});
