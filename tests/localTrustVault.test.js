'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomBytes, scryptSync } = require('node:crypto');
const { VAULT_BASENAME, initializeLocalTrust, migrateLocalTrust, partitionConfig, readLocalTrust, verifyAdmin, verifyAdminAsync, containsVaultCredentials } = require('../modules/localTrustVault');

const fixture = 'API_URL=https://fixture.invalid\r\nexport api_key="fake-upstream#key"\r\nKEY=fake-main\r\nAdminUsername=fake-admin\r\nAdminPassword="fake-password\r\ncontinued"\r\nVCP_KEY=fake-ws\r\nOtherOption=keep\r\n';
const posixOnly = { skip: process.platform === 'win32' ? 'requires validated POSIX permissions' : false };
function setup(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-trust-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const vaultDir = path.join(root, 'vault');
    fs.mkdirSync(vaultDir, { mode: 0o700 });
    const appDir = path.join(root, 'app');
    fs.mkdirSync(appDir, { mode: 0o700 });
    const configPath = path.join(appDir, 'config.env');
    fs.writeFileSync(configPath, fixture, { mode: 0o600 });
    return { vaultDir, configPath, target: path.join(vaultDir, VAULT_BASENAME), env: {} };
}

test('partition strips all case variants and multiline values, retaining other options', () => {
    const result = partitionConfig(fixture);
    assert.equal(result.changed, true);
    assert.equal(result.core.API_Key, 'fake-upstream#key');
    assert.equal(result.core.AdminPassword, 'fake-password\ncontinued');
    assert.doesNotMatch(result.content, /fake-|continued/);
    assert.match(result.content, /OtherOption=keep/);
    assert.equal(partitionConfig(result.content).changed, false);
    assert.match(partitionConfig('Key=\nOtherOption=keep\n').content, /OtherOption=keep/);
});

test('migrates before erasing and never uses legacy overrides again', t => {
    const options = setup(t);
    options.env = { API_KEY: 'fake-inherited-upstream', OtherOption: 'unrelated' };
    const vault = migrateLocalTrust(options);
    assert.equal(vault.API_Key, 'fake-upstream#key');
    assert.deepEqual(JSON.parse(fs.readFileSync(options.target, 'utf8')).humanTool,
        { token: null, http: [], https: [] });
    assert.equal(vault.humanTool, undefined);
    const readme = path.join(options.vaultDir, 'README-HumanTool.md');
    const guide = fs.readFileSync(readme, 'utf8');
    assert.match(guide, /"http": \["ArtistMatcher"\]/);
    assert.match(guide, /plugin-manifest\.json/);
    assert.doesNotMatch(guide, /fake-main|fake-password/);
    fs.writeFileSync(readme, 'operator notes', 'utf8');
    assert.deepEqual(options.env, { OtherOption: 'unrelated' });
    assert.equal(verifyAdmin(vault, 'fake-admin', 'fake-password\ncontinued'), true);
    assert.equal(verifyAdmin(vault, 'fake-admin', 'wrong'), false);
    assert.equal(verifyAdmin(vault, 'wrong', 'fake-password\ncontinued'), false);
    const saved = JSON.parse(fs.readFileSync(options.target, 'utf8'));
    assert.equal(saved.AdminPassword, 'fake-password\ncontinued');
    assert.equal(Object.hasOwn(saved, 'adminVerifier'), false);
    assert.doesNotMatch(fs.readFileSync(options.configPath, 'utf8'), /fake-|continued/);
    fs.appendFileSync(options.configPath, 'Key=fake-obsolete\n');
    options.env.Key = 'fake-new-env';
    assert.deepEqual(migrateLocalTrust(options), vault);
    assert.equal(fs.readFileSync(readme, 'utf8'), 'operator notes');
    assert.equal(Object.hasOwn(options.env, 'Key'), false);
    assert.doesNotMatch(fs.readFileSync(options.configPath, 'utf8'), /fake-obsolete/);
});

test('startup backfills the disabled HumanTool template in an existing vault only once', t => {
    const options = setup(t);
    const core = migrateLocalTrust(options);
    fs.writeFileSync(options.target, JSON.stringify(core), 'utf8');
    assert.deepEqual(readLocalTrust(options), core);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(options.target, 'utf8')), 'humanTool'), false);

    assert.deepEqual(migrateLocalTrust(options), core);
    const upgraded = fs.readFileSync(options.target, 'utf8');
    assert.deepEqual(JSON.parse(upgraded), {
        ...core,
        humanTool: { token: null, http: [], https: [] }
    });
    migrateLocalTrust(options);
    assert.equal(fs.readFileSync(options.target, 'utf8'), upgraded);
});

test('startup upgrades a valid legacy allowlist without changing authorization', t => {
    const options = setup(t);
    const core = migrateLocalTrust(options);
    const token = randomBytes(32).toString('base64url');
    const allow = { ArtistMatcher: ['FindArtist'] };
    fs.writeFileSync(options.target, JSON.stringify({ ...core, humanTool: { token, allow } }), 'utf8');

    migrateLocalTrust(options);
    const { humanTool, ...savedCore } = JSON.parse(fs.readFileSync(options.target, 'utf8'));
    assert.deepEqual(savedCore, core);
    assert.equal(humanTool.token, token);
    assert.deepEqual(humanTool.http, allow);
    assert.deepEqual(humanTool.https, allow);
    assert.equal(Object.hasOwn(humanTool, 'allowExample'), false);
    assert.equal(Object.hasOwn(humanTool, 'allow'), false);
    assert.deepEqual(readLocalTrust(options).humanTool, {
        tokenHash: createHash('sha256').update(token).digest('hex'), http: allow, https: allow
    });
});

test('invalid vault is authoritative and leaves the legacy file untouched', t => {
    const options = setup(t);
    fs.writeFileSync(options.target, '{broken', { mode: 0o600 });
    assert.throws(() => migrateLocalTrust(options), { code: 'UNREADABLE_VAULT' });
    assert.equal(fs.readFileSync(options.configPath, 'utf8'), fixture);
    assert.equal(fs.readFileSync(options.target, 'utf8'), '{broken');
});

test('private directory is required and symlink vault is rejected', posixOnly, t => {
    const options = setup(t);
    fs.chmodSync(options.vaultDir, 0o755);
    assert.throws(() => migrateLocalTrust(options), { code: 'NOT_OWNER_ONLY' });
    fs.chmodSync(options.vaultDir, 0o700);
    fs.symlinkSync(options.configPath, options.target);
    assert.throws(() => migrateLocalTrust(options), { code: 'INVALID_VAULT' });
    assert.equal(fs.readFileSync(options.configPath, 'utf8'), fixture);
});

test('invalid first-run values do not create a vault or erase the legacy file', t => {
    const options = setup(t);
    const invalid = fixture.replace('https://fixture.invalid', 'not-a-url');
    fs.writeFileSync(options.configPath, invalid);
    assert.throws(() => migrateLocalTrust(options), { code: 'INVALID_VAULT' });
    assert.equal(fs.existsSync(options.target), false);
    assert.equal(fs.readFileSync(options.configPath, 'utf8'), invalid);
});

test('first-run initializer saves AdminPassword and will not overwrite', t => {
    const options = setup(t);
    const { AdminPassword, ...fields } = partitionConfig(fixture).core;
    const vault = initializeLocalTrust({ vaultDir: options.vaultDir, fields, password: AdminPassword });
    assert.equal(verifyAdmin(vault, fields.AdminUsername, AdminPassword), true);
    assert.equal(vault.AdminPassword, AdminPassword);
    assert.equal(Object.hasOwn(vault, 'adminVerifier'), false);
    assert.throws(() => initializeLocalTrust({ vaultDir: options.vaultDir, fields, password: 'different' }), { code: 'EEXIST' });
    assert.deepEqual(JSON.parse(fs.readFileSync(options.target, 'utf8')), {
        ...vault, humanTool: { token: null, http: [], https: [] }
    });
    assert.match(fs.readFileSync(path.join(options.vaultDir, 'README-HumanTool.md'), 'utf8'), /"http": \["ArtistMatcher"\]/);
});

test('first migration refuses missing legacy fields even if inherited env is complete', t => {
    const options = setup(t);
    const incomplete = fixture.replace(/^KEY=.*\r?\n/m, '');
    fs.writeFileSync(options.configPath, incomplete);
    options.env.Key = 'fake-inherited';
    assert.throws(() => migrateLocalTrust(options), /MISSING_CORE_FIELDS: Key/);
    assert.equal(fs.existsSync(options.target), false);
    assert.equal(fs.readFileSync(options.configPath, 'utf8'), incomplete);
});

test('startup creates and reuses the default in-tree vault, with a migration warning', t => {
    const options = setup(t);
    delete options.vaultDir;
    const defaultDir = path.join(path.dirname(options.configPath), 'VCPSafe');
    const warn = t.mock.method(console, 'warn', () => {});
    const vault = migrateLocalTrust(options);
    assert.equal(vault.Key, 'fake-main');
    assert.ok(fs.existsSync(path.join(defaultDir, VAULT_BASENAME)));
    assert.deepEqual(readLocalTrust(options), vault);
    assert.deepEqual(migrateLocalTrust(options), vault);
    assert.equal(warn.mock.calls.length, 2);
    assert.match(warn.mock.calls[0].arguments[0], /VCPSafe.*private external directory.*VCP_LOCAL_TRUST_DIR/);
    assert.doesNotMatch(warn.mock.calls[0].arguments[0], /fake-main/);
});

test('explicit external vault does not create the default directory or log a migration warning', t => {
    const options = setup(t);
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(migrateLocalTrust(options).Key, 'fake-main');
    assert.ok(fs.existsSync(options.target));
    assert.equal(fs.existsSync(path.join(path.dirname(options.configPath), 'VCPSafe')), false);
    assert.equal(warn.mock.calls.length, 0);
});

test('other directories inside the application tree are rejected', t => {
    const options = setup(t);
    const nested = path.join(path.dirname(options.configPath), 'private');
    fs.mkdirSync(nested, { mode: 0o700 });
    assert.throws(() => migrateLocalTrust({ ...options, vaultDir: nested }), { code: 'VAULT_INSIDE_APPLICATION_TREE' });
    assert.equal(fs.readFileSync(options.configPath, 'utf8'), fixture);
});

test('manually edited vault keys load without changing the administrator password', t => {
    const options = setup(t);
    const initial = migrateLocalTrust(options);
    const token = 'Tea+12';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const allow = { ArtistMatcher: ['FindArtist'] };
    const write = humanTool => fs.writeFileSync(options.target, '\uFEFF' + JSON.stringify({
        ...initial, API_Key: 'fixture-rotated-api-key', humanTool
    }), 'utf8');

    write({ token, allow });
    const vault = readLocalTrust(options);
    assert.equal(vault.API_Key, 'fixture-rotated-api-key');
    assert.equal(vault.AdminPassword, initial.AdminPassword);
    assert.deepEqual(vault.humanTool, { tokenHash, allow });
    assert.equal(Object.hasOwn(vault.humanTool, 'token'), false);
    write({ tokenHash, allow });
    assert.deepEqual(readLocalTrust(options).humanTool, { tokenHash, allow });

    write({ token, http: null, https: null, allowExample: allow });
    assert.equal(readLocalTrust(options).humanTool, undefined);
    assert.equal(migrateLocalTrust(options).humanTool, undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(options.target, 'utf8').replace(/^\uFEFF/, '')).humanTool,
        { token, http: [], https: [] });
    write({ token, http: ['ArtistMatcher'], https: [] });
    assert.deepEqual(readLocalTrust(options).humanTool, {
        tokenHash, http: { ArtistMatcher: ['FindArtist', 'GetRandomArtistString'] }, https: null
    });
    write({ token, http: allow, https: null, allowExample: { Fixture: ['OtherAction'] } });
    assert.deepEqual(readLocalTrust(options).humanTool, { tokenHash, http: allow, https: null });
    write({ token, http: null, https: allow });
    assert.deepEqual(readLocalTrust(options).humanTool, { tokenHash, http: null, https: allow });
    for (const invalid of [
        { token, tokenHash, allow },
        { token, http: ['PowerShellExecutor'], https: [] },
        { token: 'Tea12', allow },
        { token: 'Tea\n123', allow },
        { tokenHash: createHash('sha256').update('fixture-rotated-api-key').digest('hex'), allow },
        { token, http: allow, https: { ArtistMatcher: ['*'] } }
    ]) {
        write(invalid);
        const core = readLocalTrust(options);
        assert.equal(core.humanTool, undefined);
        assert.equal(core.API_Key, 'fixture-rotated-api-key');
        assert.equal(core.AdminPassword, initial.AdminPassword);
    }
});

test('existing hashed vault stays authoritative and can be explicitly converted', async t => {
    const options = setup(t);
    const { AdminPassword, ...fields } = partitionConfig(fixture).core;
    const salt = Buffer.alloc(16, 4);
    const legacy = { version: 1, ...fields, adminVerifier: {
        salt: salt.toString('hex'), hash: scryptSync(AdminPassword, salt, 32).toString('hex')
    } };
    const write = data => fs.writeFileSync(options.target, JSON.stringify(data), { mode: 0o600 });
    write(legacy);
    assert.deepEqual(migrateLocalTrust(options), legacy);
    assert.equal(verifyAdmin(readLocalTrust(options), fields.AdminUsername, AdminPassword), true);
    assert.equal(containsVaultCredentials(readLocalTrust(options), legacy.adminVerifier.salt), false);
    assert.equal(containsVaultCredentials(readLocalTrust(options), fields.API_Key), true);
    write({ ...legacy, AdminPassword: 'fixture-new-password' });
    assert.throws(() => readLocalTrust(options), { code: 'INVALID_VAULT' });
    write({ version: 1, ...fields, AdminPassword: 'fixture-new-password' });
    const changed = readLocalTrust(options);
    assert.equal(await verifyAdminAsync(changed, fields.AdminUsername, AdminPassword), false);
    assert.equal(await verifyAdminAsync(changed, fields.AdminUsername, 'fixture-new-password'), true);
});
 
test('async admin verification handles valid authentication and rejects mismatches', async () => {
    const salt = Buffer.alloc(16, 4);
    const password = 'fake:password';
    const vault = { AdminUsername: 'fixture', adminVerifier: {
        salt: salt.toString('hex'), hash: scryptSync(password, salt, 32).toString('hex')
    } };
    assert.equal(await verifyAdminAsync(vault, 'fixture', password), true);
    assert.equal(await verifyAdminAsync(vault, 'fixture', 'wrong'), false);
    assert.equal(await verifyAdminAsync(vault, 'wrong', password), false);
    assert.equal(await verifyAdminAsync(vault, 'fixture', 'x'.repeat(4097)), false);
});

test('bootstrap uses the file selector before env and survives a fresh process', t => {
    const { spawnSync } = require('node:child_process');
    const options = setup(t);
    fs.appendFileSync(options.configPath, `VCP_LOCAL_TRUST_DIR='${options.vaultDir}'\r\n`);
    const script = `const assert = require('node:assert/strict');
        const trust = require(${JSON.stringify(require.resolve('../modules/trustRuntime'))});
        (async () => {
            trust.bootstrapTrust(process.argv[1]);
            assert.equal(trust.apiKey(), 'fake-main');
            assert.equal(trust.upstream().apiKey, 'fake-upstream#key');
            assert.equal(process.env.Key, undefined);
            assert.equal(process.env.OtherOption, 'keep');
            const password = 'fake-password\\ncontinued';
            assert.equal(trust.containsVaultMarker(new Error('key: fake-upstream#key')), true);
            assert.equal(trust.containsVaultMarker({ password }), true);
            assert.equal(trust.containsVaultMarker(Buffer.from(JSON.stringify({ password }))), true);
            assert.equal(trust.containsVaultMarker({ text: 'ordinary output' }), false);
            const check = (candidate = password) => trust.checkAdmin('fake-admin', candidate);
            const wrong = Array.from({ length: 3 }, (_, i) => check('wrong-' + i));
            const burst = Array.from({ length: 40 }, () => check());
            assert.equal(await check('overflow'), null);
            assert.deepEqual(await Promise.all(burst), Array(40).fill(true));
            assert.deepEqual(await Promise.all(wrong), Array(3).fill(false));
            const saturated = Array.from({ length: 4 }, (_, i) => check('other-' + i));
            const cached = check();
            const overflow = check('overflow');
            assert.equal(await cached, true);
            assert.equal(await overflow, null);
            assert.deepEqual(await Promise.all(saturated), Array(4).fill(false));
            assert.equal(await check('overflow'), false);
        })().catch(error => { console.error(error); process.exitCode = 1; });`;
    for (let i = 0; i < 2; i++) {
        const run = spawnSync(process.execPath, ['-e', script, path.dirname(options.configPath)], {
            env: { ...process.env, VCP_LOCAL_TRUST_DIR: 'not-an-absolute-path', Key: 'fake-stale' }, encoding: 'utf8', timeout: 5000
        });
        assert.equal(run.status, 0, run.stderr);
    }
    assert.match(fs.readFileSync(options.configPath, 'utf8'), /VCP_LOCAL_TRUST_DIR=/);
    assert.doesNotMatch(fs.readFileSync(options.configPath, 'utf8'), /fake-main/);
});

test('tool output gate checks each vault credential without exposing the raw HumanTool token in policy', t => {
    const options = setup(t);
    const core = migrateLocalTrust(options);
    const token = 'fixture-HumanTool-token';
    fs.writeFileSync(options.target, JSON.stringify({ ...core, humanTool: { token, allow: { ArtistMatcher: ['FindArtist'] } } }));
    for (const vault of [readLocalTrust(options), migrateLocalTrust(options)]) {
        assert.equal(Object.hasOwn(vault.humanTool, 'token'), false);
        assert.equal(containsVaultCredentials(vault, { nested: [core.API_Key] }), true);
        assert.equal(containsVaultCredentials(vault, Buffer.from(JSON.stringify({ value: core.AdminPassword }))), true);
        assert.equal(containsVaultCredentials(vault, new Error('result', { cause: token })), true);
        assert.equal(containsVaultCredentials(vault, 'API_Key AdminPassword token'), false);
    }
});

test('all bypasses only the selected protocol allowlist and preserves Bearer checks', async t => {
    const { once } = require('node:events');
    const { createLocalHumanTool } = require('../modules/localHumanTool');
    const options = setup(t);
    const initial = migrateLocalTrust(options);
    const token = 'Tea123';
    const write = (http, https) => fs.writeFileSync(options.target, JSON.stringify({ ...initial, humanTool: { token, http, https } }), 'utf8');
    write([], 'all');
    const httpsPolicy = readLocalTrust(options).humanTool;
    assert.equal(httpsPolicy.https, 'all');
    assert.equal(createLocalHumanTool(httpsPolicy), null);
    assert.ok(createLocalHumanTool({ ...httpsPolicy, tls: {}, dispatch() {} }).server);
    write('all', []);
    const policy = migrateLocalTrust(options).humanTool;
    assert.equal(policy.https, null);
    assert.equal(policy.http, 'all');
    assert.equal(createLocalHumanTool({ ...policy, tls: {} }), null);
    const dispatched = [];
    const { server } = createLocalHumanTool({ ...policy, dispatch(name, args) {
        dispatched.push([name, args.command]);
        return { ok: true };
    } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/v1/human/tool`;
    const call = async (name, command, key = token) => {
        const response = await fetch(url, {
            method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, arguments: { command } }),
        });
        await response.text();
        return response.status;
    };
    assert.equal(await call('ArtistMatcher', 'FindArtist', 'Wrong123'), 401);
    assert.equal(await call('ArtistMatcher', 'Unreviewed'), 200);
    assert.equal(await call('UnreviewedTool', 'Read'), 200);
    assert.equal(await call('UnreviewedTool', VAULT_BASENAME), 200);
    assert.deepEqual(dispatched, [
        ['ArtistMatcher', 'Unreviewed'],
        ['UnreviewedTool', 'Read'],
        ['UnreviewedTool', VAULT_BASENAME]
    ]);
});


test('vault directory guard is limited to Linux shell and server PowerShell', t => {
    const { referencesVaultDirectory } = require('../modules/protectedToolArgs');
    const { spawnSync } = require('node:child_process');
    const linuxDir = '/srv/vcp-private';
    const windowsDir = 'C:\\VCP\\Private Vault';

    assert.equal(referencesVaultDirectory('LinuxShellExecutor',
        { command: `printf '%s' '${linuxDir}/fixture.txt'` }, linuxDir, 'linux'), true);
    assert.equal(referencesVaultDirectory('LinuxShellExecutor',
        { action: 'pasteText', text: linuxDir }, linuxDir, 'linux'), true);
    assert.equal(referencesVaultDirectory('LinuxShellExecutor',
        { command: 'uname -s' }, linuxDir, 'linux'), false);
    assert.equal(referencesVaultDirectory('ServerPowerShellExecutor',
        JSON.stringify({ command: "Write-Output 'c:/vcp/private vault/fixture.txt'", executionType: 'background' }),
        windowsDir, 'win32'), true);
    assert.equal(referencesVaultDirectory('ServerPowerShellExecutor',
        Buffer.from(JSON.stringify({ command: `Write-Output '${windowsDir}'`, executionType: 'blocking' })),
        windowsDir, 'win32'), true);
    assert.equal(referencesVaultDirectory('OtherTool',
        { command: linuxDir }, linuxDir, 'linux'), false);

    const options = setup(t);
    fs.appendFileSync(options.configPath, `VCP_LOCAL_TRUST_DIR='${options.vaultDir}'\r\n`);
    const script = `
        const assert = require('node:assert/strict');
        const trust = require(${JSON.stringify(require.resolve('../modules/trustRuntime'))});
        trust.bootstrapTrust(process.argv[1]);
        const input = { command: process.argv[2] };
        for (const tool of ['LinuxShellExecutor', 'ServerPowerShellExecutor']) {
            assert.equal(trust.shellInputReferencesVaultDirectory(tool, input), true);
        }
        assert.equal(trust.shellInputReferencesVaultDirectory('OtherTool', input), false);
    `;
    const run = spawnSync(process.execPath, ['-e', script, path.dirname(options.configPath), options.vaultDir],
        { encoding: 'utf8', timeout: 5000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
});


test('experimental PowerShell review blocks an explicit protected read at confidence 0.1 or higher', t => {
    const { spawnSync } = require('node:child_process');
    const options = setup(t);
    fs.appendFileSync(options.configPath, `VCP_LOCAL_TRUST_DIR='${options.vaultDir}'\r\n`);
    const script = `
        const assert = require('node:assert/strict');
        const trust = require(${JSON.stringify(require.resolve('../modules/trustRuntime'))});
        (async () => {
            delete process.env.JEV_POWERSHELL_VAULT_REVIEW;
            trust.bootstrapTrust(process.argv[1]);
            process.env.DebugMode = 'true';
            const reviewLogs = [];
            console.warn = message => reviewLogs.push(message);
            const input = JSON.stringify({
                command: 'Get-Date', command1: 'Get-Location', tool_password: 'fixture-approval-secret'
            });
            const review = decide => trust.shouldBlockPowerShellVaultRead(input, process.argv[1],
                { isConfigured: () => true, decide });
            delete process.env.JEV_POWERSHELL_VAULT_REVIEW;
            let calledByDefault = false;
            assert.equal(await review(async () => { calledByDefault = true; }), false);
            assert.equal(calledByDefault, false);
            process.env.JEV_POWERSHELL_VAULT_REVIEW = 'true';
            assert.equal(await review(async (state, questions, options) => {
                assert.deepEqual(state.commands, ['Get-Date', 'Get-Location']);
                assert.equal(state.workingDirectory, process.argv[1]);
                assert.doesNotMatch(JSON.stringify(state), /fixture-approval-secret/);
                const instructions = questions.protected_read.instructions;
                assert.ok(instructions.includes(JSON.stringify(process.argv[2])));
                assert.match(instructions, /任意位置名称恰为 VCPSafe 的目录及其全部子项/);
                assert.match(instructions, /须匹配完整目录名，Windows 下忽略大小写/);
                assert.match(instructions, /VCPSafeBackup 不因名称相似而受保护/);
                assert.match(instructions, /列举、搜索、读取元数据或内容/);
                assert.match(instructions, /写入、修改、删除、重命名、复制、移动/);
                assert.match(instructions, /来源或目的地位于保护范围都算/);
                assert.match(instructions, /暴露受保护目录条目/);
                assert.equal(options.maxRetries, 0);
                return { answers: { protected_read: { choice: 'protected_read', confidence: 0.1 } } };
            }), true);
            assert.equal(await review(async () => ({
                answers: { protected_read: { choice: 'protected_read', probabilities: { protected_read: 0.1 } } }
            })), true);
            for (const answer of [
                { choice: 'protected_read', confidence: 0.09 },
                { choice: 'protected_read' },
                { choice: 'uncertain', confidence: 1 },
                { choice: 'no_protected_read', confidence: 1 }
            ]) {
                assert.equal(await review(async () => ({ answers: { protected_read: answer } })), false);
            }
            assert.equal(await review(async () => { throw new Error('fixture gateway error'); }), false);
            assert.equal(await review(() => new Promise(() => {})), false);
            assert.ok(reviewLogs.some(line => line.endsWith('choice=protected_read; confidence=0.1')));
            assert.ok(reviewLogs.some(line => line.endsWith('choice=no_protected_read; confidence=1')));
            assert.ok(reviewLogs.some(line => line.includes('fallback: timeout; choice=n/a; confidence=n/a')));
            assert.doesNotMatch(reviewLogs.join(' '), /Get-Date|fixture-approval-secret|fixture gateway error/);
            process.env.JEV_POWERSHELL_VAULT_REVIEW = 'false';
            let called = false;
            assert.equal(await review(async () => { called = true; }), false);
            assert.equal(called, false);
        })().catch(error => { console.error(error); process.exitCode = 1; });`;
    const run = spawnSync(process.execPath, ['-e', script, path.dirname(options.configPath), options.vaultDir],
        { encoding: 'utf8', timeout: 8000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
});


test('vault filename matcher covers tool output and execution errors', () => {
    const { referencesVault } = require('../modules/protectedToolArgs');
    assert.equal(referencesVault({ content: [{ text: VAULT_BASENAME.toUpperCase() }] }), true);
    assert.equal(referencesVault(Buffer.from(VAULT_BASENAME, 'utf8')), true);
    assert.equal(referencesVault(new Error(`Cannot open ${VAULT_BASENAME}`)), true);
    assert.equal(referencesVault(new Error('Tool failed', { cause: new Error(VAULT_BASENAME) })), true);
    assert.equal(referencesVault({ content: [{ text: 'ordinary-output.json' }] }), false);
});
