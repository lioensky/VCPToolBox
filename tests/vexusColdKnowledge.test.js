'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { migrate, preflight, startupMigration } = require('../scripts/migrate-vexus-cold');
const store = require('../modules/coldKnowledgeStore');
const { archive } = require('../modules/coldLegacyArchive');
const { digest, canonicalRelative } = require('../modules/coldLegacyReader');
const { NativeColdKnowledge } = require('../modules/nativeColdKnowledge');

const addon = process.env.VCP_TEST_COLD_ADDON;
let binding;
if (addon) {
    const module = { exports: {} };
    process.dlopen(module, path.resolve(addon));
    binding = module.exports;
} else {
    try { binding = require('../rust-vexus-lite'); } catch { /* Build required for native cases. */ }
}

function temporary(t) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vexus-cold-test-'));
    t.after(() => {
        try { fs.rmSync(base, { recursive: true, force: true }); }
        catch (error) {
            // Windows can keep SQLite files open until N-API finalization.
            if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
        }
    });
    return base;
}

function oneHot(i = 0) {
    const buffer = Buffer.alloc(32);
    buffer.writeFloatLE(1, i * 4);
    return buffer;
}

function legacyFixture(base) {
    const root = path.join(base, 'sources');
    const target = path.join(base, 'store');
    fs.mkdirSync(path.join(root, 'Lib'), { recursive: true });
    fs.mkdirSync(target);
    const meta = new Database(path.join(target, 'tdb_knowledge_meta.sqlite'));
    meta.exec('CREATE TABLE files(library,path,checksum); CREATE TABLE chunks(library,path,chunk_index,node_id,checksum);');
    const texts = ['complete original chunk', 'missing source chunk'];
    const payloads = texts.map((text, n) => {
        const key = `Lib\\${n === 0 ? 'old' : 'missing'}.txt`;
        const checksum = digest(text);
        meta.prepare('INSERT INTO files VALUES(?,?,?)').run('Lib', key, checksum);
        meta.prepare('INSERT INTO chunks VALUES(?,?,?,?,?)').run('Lib', key, 0, n + 1, checksum);
        return Buffer.from(JSON.stringify({
            type: 'chunk', library: 'Lib', source_path: key, chunk_index: 0, checksum, text_preview: text,
        }));
    });
    meta.close();
    fs.writeFileSync(path.join(root, 'Lib', 'new.txt'), texts[0]);
    const main = Buffer.alloc(58 + payloads.reduce((n, p) => n + p.length + 12, 0));
    main.write('TVDB');
    main.writeUInt16LE(5, 4);
    main.writeUInt32LE(8, 6);
    main.writeBigUInt64LE(3n, 10);
    main.writeBigUInt64LE(2n, 18);
    main.writeBigUInt64LE(58n, 26);
    main.writeBigUInt64LE(BigInt(main.length), 42);
    let cursor = 58;
    payloads.forEach((payload, n) => {
        main.writeBigUInt64LE(BigInt(n + 1), cursor);
        main.writeUInt32LE(payload.length, cursor + 8);
        payload.copy(main, cursor + 12);
        cursor += 12 + payload.length;
    });
    const marker = Buffer.alloc(16);
    marker.writeBigUInt64LE(BigInt(main.length));
    marker.writeBigUInt64LE(64n, 8);
    const database = path.join(target, 'Lib.tdb');
    fs.writeFileSync(database, main);
    fs.writeFileSync(`${database}.flush_ok`, marker);
    fs.writeFileSync(`${database}.wal`, '');
    fs.writeFileSync(`${database}.vec`, Buffer.concat([oneHot(), oneHot(1)]));
    return store.configuration({ root, store: target, dimension: 8, model: 'fixture', modelSig: 'fixture' });
}

const migrationOptions = { aliases: { 'Lib\\old.txt': 'Lib/new.txt' }, legacyModelSig: 'fixture' };

test('read-only preflight matches Windows paths and requires an explicit missing-file decision', async t => {
    const config = legacyFixture(temporary(t));
    assert.equal(canonicalRelative('Lib\\x.txt'), 'Lib/x.txt');
    assert.throws(() => canonicalRelative('Lib\\..\\x.txt'));
    const report = preflight(config, migrationOptions).report;
    assert.equal(report.files, 1);
    assert.equal(report.reusedChunks, 1);
    assert.equal(report.missingVectors, 0);
    assert.equal(report.ghosts.length, 1);
    await assert.rejects(migrate(config, { ...migrationOptions, apply: true }), /Confirm missing/);
    assert.equal(store.active(config), null);
});

test('native migration round trip does not embed matched chunks or remove the legacy bytes',
    { skip: !binding?.VexusColdKnowledge }, async t => {
        const config = legacyFixture(temporary(t));
        const old = path.join(config.store, 'Lib.tdb.vec');
        const hash = digest(fs.readFileSync(old));
        const report = await migrate(config, { ...migrationOptions, confirmMissing: true, apply: true }, {
            binding, embed: () => { throw new Error('Unexpected second embedding'); },
        });
        assert.equal(report.reusedChunks, 1);
        assert.equal(digest(fs.readFileSync(old)), hash);
        const db = store.openLibrary(config, store.active(config), 'Lib', binding);
        assert.deepEqual(await db.listPaths(), ['Lib/new.txt']);
        assert.equal((await db.search(oneHot(), 1))[0].text, 'complete original chunk');
        await assert.rejects(migrate(config, { ...migrationOptions, confirmMissing: true, apply: true }, { binding }),
            /already active/);
        const generation = store.active(config);
        await assert.rejects(archive(config, generation, { apply: true }), /explicit confirmation/);
        assert.equal(digest(fs.readFileSync(old)), hash);
        const result = await archive(config, generation, { apply: true, stopped: true });
        assert.equal(result.remaining, 0);
        assert.equal(fs.existsSync(old), false);
        assert.equal(digest(fs.readFileSync(path.join(result.archive, 'Lib.tdb.vec'))), hash);
        assert.equal((await archive(config, generation)).remaining, 0);
        assert.equal((await db.search(oneHot(), 1))[0].text, 'complete original chunk');
    });

test('independent native ANN baseline sees revisions, rejects invalid vectors, and survives reopening',
    { skip: !binding?.VexusColdKnowledge }, async t => {
        const base = temporary(t);
        const a = new binding.VexusColdKnowledge(path.join(base, 'a.sqlite'), 8, 'fixture');
        const b = new binding.VexusColdKnowledge(path.join(base, 'b.sqlite'), 8, 'fixture');
        const anchor = { text: 'anchor', vector: oneHot() };
        const rows = Array.from({ length: 144 }, (_, i) => {
            const values = Array.from({ length: 8 }, (_, j) => Math.sin((i + 1) * (j + 2)) + 0.1);
            return { text: `other ${i}`, vector: store.encodeVector(values, 8) };
        });
        await a.replaceFile('A/distinct.txt', digest('distinct'), rows);
        await a.replaceFile('A/anchor.txt', digest('anchor'), [anchor]);
        await b.replaceFile('B/anchor.txt', digest('anchor'), [anchor]);
        const before = await a.search(oneHot(), 3);
        assert.equal(before[0].text, 'anchor');
        const reopened = new binding.VexusColdKnowledge(path.join(base, 'a.sqlite'), 8, 'fixture');
        assert.deepEqual(await reopened.search(oneHot(), 3), before);
        await assert.rejects(a.replaceFile('A/anchor.txt', digest('invalid'), [{ text: 'bad', vector: Buffer.alloc(32) }]), /INVALID_VECTOR/);
        await reopened.removeFile('A/anchor.txt');
        await reopened.replaceFile('A/new.txt', digest('replacement'), [{ text: 'replacement', vector: oneHot() }]);
        const after = await a.search(oneHot(), 3);
        assert.equal(after[0].text, 'replacement');
        assert(!after.some(x => x.text === 'anchor'));
        assert.equal((await b.search(oneHot(), 1))[0].path, 'B/anchor.txt');
    });

async function eventually(predicate) {
    const until = Date.now() + 12000;
    while (Date.now() < until) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 120));
    }
    assert.fail('Native watcher did not converge');
}

test('native notify applies file additions and confirmed unlink without embedding unchanged files',
    { skip: !binding?.VexusColdKnowledge }, async t => {
        const base = temporary(t);
        const root = path.join(base, 'source');
        fs.mkdirSync(path.join(root, 'Lib'), { recursive: true });
        let embeds = 0;
        const runtime = new NativeColdKnowledge({
            enabled: true, root, store: path.join(base, 'store'), dimension: 8, model: 'fixture',
        }, { binding, embed: async texts => {
            embeds += texts.length;
            return texts.map(() => oneHot());
        } });
        await runtime.initialize();
        try {
            const file = path.join(root, 'Lib', 'notify.txt');
            fs.writeFileSync(file, 'native watcher text');
            await eventually(async () => (await runtime.searchBytes(oneHot(), { topK: 3 })).length === 1);
            assert.equal(embeds, 1);
            fs.unlinkSync(file);
            await eventually(async () => (await runtime.searchBytes(oneHot(), { topK: 3 })).length === 0);
            assert.equal(embeds, 1);
        } finally { await runtime.shutdown(); }
    });

test('startup migration persists a blocked preflight until the retry token changes',
    { skip: !binding?.VexusColdKnowledge }, async t => {
        const config = legacyFixture(temporary(t));
        const options = { aliasesJson: JSON.stringify(migrationOptions.aliases) };
        const dependencies = { binding, embed: () => { throw new Error('Startup must not embed'); } };
        const unknown = await startupMigration(config, {}, dependencies);
        assert.equal(unknown.status, 'blocked');
        assert.match(unknown.reason, /LEGACY_MODEL_SIG/);
        config.sharedLegacyModelSig = config.modelSig;
        const renamed = path.join(config.root, 'Lib', 'new.txt');
        fs.unlinkSync(renamed);
        const blocked = await startupMigration(config, options, dependencies);
        assert.equal(blocked.status, 'blocked');
        assert.deepEqual(blocked.report.ghosts, { Lib: 2 });
        fs.writeFileSync(renamed, 'complete original chunk');
        fs.writeFileSync(path.join(config.root, 'Lib', 'missing.txt'), 'missing source chunk');
        const cached = await startupMigration(config, options, dependencies);
        assert.equal(cached.cached, true);
        assert.equal(cached.checkedAt, blocked.checkedAt);
        assert.equal(store.active(config), null);
        const ready = await startupMigration(config, { ...options, retry: '1' }, dependencies);
        assert.equal(ready.status, 'ready');
        const active = store.active(config);
        assert.equal(active.migration.reusedChunks, 2);
        assert.equal(active.generation, ready.generation);
        assert.deepEqual(await startupMigration(config, {}, dependencies), { status: 'ready' });
        assert.equal(store.active(config).generation, active.generation);
        assert(fs.existsSync(path.join(config.store, 'Lib.tdb')));
    });

test('startup runs the preflight child without waiting in initialize',
    { skip: !binding?.VexusColdKnowledge }, async t => {
        const config = legacyFixture(temporary(t));
        const runtime = new NativeColdKnowledge({ ...config, enabled: true }, { binding });
        await runtime.initialize();
        try {
            assert.equal(runtime.migrationStatus.status, 'checking');
            assert.equal(runtime.initialized, false);
            await runtime.migrationTask;
            assert.equal(runtime.migrationStatus.status, 'blocked');
            assert.equal(store.active(config), null);
            assert(fs.existsSync(path.join(config.store, 'vexus-cold-migration-status.json')));
        } finally { await runtime.shutdown(); }
    });

test('startup publishes for different model names with the same effective signature and no cold signature override',
    { skip: Boolean(addon) || !binding?.VexusColdKnowledge }, async t => {
        const env = {
            WhitelistEmbeddingModel: 'gemini-embedding-2',
            EmbeddingModelSig: 'gemini-embedding-2-preview',
            TDB_KNOWLEDGE_MODEL: 'gemini-embedding-2-preview',
            TDB_KNOWLEDGE_MODEL_SIG: undefined,
            TDB_KNOWLEDGE_LEGACY_MODEL_SIG: undefined,
            TDB_KNOWLEDGE_MIGRATION_ALIASES: undefined,
        };
        const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
        const setEnv = values => {
            for (const [key, value] of Object.entries(values)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        };
        t.after(() => setEnv(previous));
        setEnv(env);
        const config = legacyFixture(temporary(t));
        const shared = store.configuration({ root: config.root, store: config.store, dimension: 8 });
        assert.equal(shared.sharedLegacyModelSig, 'gemini-embedding-2-preview');
        assert.equal(shared.embeddingIdentity.explicitColdSignature, false);
        const oldMarker = await startupMigration({ ...shared, sharedLegacyModelSig: null });
        assert.equal(oldMarker.status, 'blocked');
        const dir = path.join(config.root, 'Lib');
        fs.renameSync(path.join(dir, 'new.txt'), path.join(dir, 'old.txt'));
        const broken = path.join(config.root, 'TDB文档');
        fs.mkdirSync(broken);
        fs.writeFileSync(path.join(broken, 'kept.txt'), 'source still exists');
        const meta = new Database(path.join(config.store, 'tdb_knowledge_meta.sqlite'));
        try {
            meta.prepare('INSERT INTO files VALUES(?,?,?)').run('TDB文档', 'TDB文档\\kept.txt', digest('source still exists'));
        } finally { meta.close(); }
        const runtime = new NativeColdKnowledge({
            enabled: true, root: config.root, store: config.store, dimension: 8,
        }, { binding, embed: () => { throw new Error('Cannot embed migrated content'); } });
        await runtime.initialize();
        try {
            await runtime.migrationTask;
            assert.equal(runtime.migrationStatus?.status, 'ready', JSON.stringify(runtime.migrationStatus));
            assert.equal(runtime.initialized, true);
            assert.deepEqual((await runtime.searchBytes(oneHot(), { topK: 5 })).map(hit => hit.path), ['Lib/old.txt']);
            assert.deepEqual(runtime.migrationStatus.report.ghosts, { Lib: 1 });
            assert.deepEqual(runtime.migrationStatus.report.deferred, ['TDB文档']);
            assert.match(runtime.migrationStatus.report.blocked[0].reason, /ENOENT/);
            assert.deepEqual(runtime.listLibraries(), ['Lib']);
            runtime.enqueue('TDB文档/kept.txt', 'change');
            assert.equal(runtime.pending.has('TDB文档/kept.txt'), false);
            const active = store.active(runtime.config);
            await assert.rejects(archive(runtime.config, active), /complete migration/);
            assert(fs.existsSync(path.join(config.store, 'Lib.tdb')));
            assert(fs.existsSync(path.join(broken, 'kept.txt')));
        } finally { await runtime.shutdown(); }
    });

test('CLI main loads upstream credentials from local trust vault for --allow-embed',
    { skip: !binding?.VexusColdKnowledge }, async t => {
        const http = require('node:http');
        const { once } = require('node:events');
        const { execFile } = require('node:child_process');
        const { promisify } = require('node:util');
        const { migrateLocalTrust } = require('../modules/localTrustVault');

        const base = temporary(t);
        const config = legacyFixture(base);
        fs.writeFileSync(path.join(config.root, 'Lib', 'new.txt'), 'updated chunk requiring fresh embedding');
        const aliasesFile = path.join(base, 'aliases.json');
        fs.writeFileSync(aliasesFile, JSON.stringify({ 'Lib\\old.txt': 'Lib/new.txt' }));

        const requests = [];
        const embedServer = http.createServer(async (req, res) => {
            let body = '';
            for await (const chunk of req) body += chunk;
            requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
            const data = requests.at(-1).body.input.map((_, index) => ({
                index,
                embedding: [0, 0, 1, 0, 0, 0, 0, 0],
            }));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data }));
        });
        embedServer.listen(0, '127.0.0.1');
        await once(embedServer, 'listening');
        t.after(() => new Promise(resolve => embedServer.close(resolve)));

        const appRoot = path.join(base, 'app');
        const vaultDir = path.join(base, 'vault');
        fs.mkdirSync(appRoot, { mode: 0o700 });
        fs.mkdirSync(vaultDir, { mode: 0o700 });
        const configPath = path.join(appRoot, 'config.env');
        const apiUrl = `http://127.0.0.1:${embedServer.address().port}`;
        fs.writeFileSync(configPath, [
            `VCP_LOCAL_TRUST_DIR=${vaultDir}`,
            `API_URL=${apiUrl}`,
            'API_Key=vault-embed-secret',
            'Key=vault-main-key',
            'AdminUsername=admin',
            'AdminPassword=vault-admin-pass',
            'VCP_Key=vault-ws-key',
            `TDB_KNOWLEDGE_ROOT_PATH=${config.root}`,
            `TDB_KNOWLEDGE_STORE_PATH=${config.store}`,
            'TDB_KNOWLEDGE_DIMENSION=8',
            'VECTORDB_DIMENSION=8',
            'WhitelistEmbeddingModel=fixture',
            'EmbeddingModelSig=fixture',
        ].join('\n'), { mode: 0o600 });
        migrateLocalTrust({ vaultDir, configPath, env: {} });
        assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /vault-embed-secret|127\.0\.0\.1/);

        const scriptPath = path.resolve(__dirname, '../scripts/migrate-vexus-cold.js');
        const runner = `require(${JSON.stringify(scriptPath)}).main(process.argv.slice(1), process.env.TEST_VCP_ROOT).catch(e => { console.error(e.message); process.exitCode = 1; });`;
        const cleanEnv = { ...process.env, TEST_VCP_ROOT: appRoot };
        for (const k of ['API_URL', 'API_Key', 'VCP_LOCAL_TRUST_DIR', 'TDB_KNOWLEDGE_ROOT_PATH', 'TDB_KNOWLEDGE_STORE_PATH', 'TDB_KNOWLEDGE_DIMENSION', 'VECTORDB_DIMENSION', 'WhitelistEmbeddingModel', 'EmbeddingModelSig']) {
            delete cleanEnv[k];
        }

        const { stdout, stderr } = await promisify(execFile)(process.execPath, [
            '-e', runner,
            '--',
            '--apply', '--confirm-missing', '--allow-embed',
            '--legacy-model-sig', 'fixture',
            '--aliases', aliasesFile,
        ], { env: cleanEnv, timeout: 15000 });

        assert.equal(stderr, '');
        assert.match(stdout, /"generation":\s*"native-/);
        assert.match(store.active(config)?.generation ?? '', /^native-/);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, '/v1/embeddings');
        assert.equal(requests[0].auth, 'Bearer vault-embed-secret');
        assert.deepEqual(requests[0].body.input, ['updated chunk requiring fresh embedding']);
    });