'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const lockfile = require('proper-lockfile');
const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const Database = require('better-sqlite3');
const legacy = require('../modules/coldLegacyReader');
const store = require('../modules/coldKnowledgeStore');
const legacyArchive = require('../modules/coldLegacyArchive');

function rootIdentity(root) {
    const stat = fs.lstatSync(root, { bigint: true });
    assert(stat.isDirectory(), 'Cold source root is not a directory');
    fs.readdirSync(root);
    return `${fs.realpathSync(root)}:${stat.dev}:${stat.ino}`;
}

function legacyInventory(config) {
    const db = new Database(path.join(config.store, 'tdb_knowledge_meta.sqlite'), {
        readonly: true, fileMustExist: true,
    });
    try {
        db.pragma('query_only=ON');
        return db.transaction(() => {
            const files = db.prepare('SELECT library,path,checksum FROM files ORDER BY library,path').all();
            const chunks = db.prepare('SELECT library,path,chunk_index,node_id,checksum FROM chunks ORDER BY library,path,chunk_index').all();
            const generationTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tdb_generations'").get();
            const generations = new Map((generationTable
                ? db.prepare('SELECT library,generation FROM tdb_generations').all() : [])
                .map(x => [x.library, x.generation]));
            const libraries = new Set([...generations.keys(), ...files.map(x => x.library), ...chunks.map(x => x.library)]);
            for (const name of fs.readdirSync(config.store)) if (name.endsWith('.tdb')) libraries.add(name.slice(0, -4));
            return { files, chunks, generations, libraries };
        })();
    } finally { db.close(); }
}

function preflight(config, options = {}) {
    const root = rootIdentity(config.root);
    const inventory = legacyInventory(config);
    const aliases = new Map(Object.entries(options.aliases || {}).map(([old, current]) =>
        [legacy.canonicalRelative(old), legacy.canonicalRelative(current)]));
    const deferred = new Set(options.defer || []);
    const destinations = new Set();
    const targetsByLegacy = new Map();
    const files = [], ghosts = [], blocked = [];
    const sameModel = (options.legacyModelSig || config.sharedLegacyModelSig) === config.modelSig;
    for (const library of inventory.libraries) {
        if (deferred.has(library)) continue;
        const targets = new Set([library]);
        targetsByLegacy.set(library, targets);
        const rows = inventory.files.filter(x => x.library === library);
        const chunkRows = inventory.chunks.filter(x => x.library === library);
        const fileKeys = new Set(rows.map(row => legacy.canonicalRelative(row.path)));
        const chunkCounts = new Map();
        for (const row of chunkRows) {
            const key = legacy.canonicalRelative(row.path);
            chunkCounts.set(key, (chunkCounts.get(key) || 0) + 1);
        }
        const present = [];
        for (const row of rows) {
            const oldKey = legacy.canonicalRelative(row.path);
            const key = aliases.get(oldKey) || oldKey;
            targets.add(key.includes('/') ? key.split('/')[0] : 'Root');
            const dest = process.platform === 'win32' ? key.toLowerCase() : key;
            assert(!destinations.has(dest), `Cold path collision: ${key}`);
            destinations.add(dest);
            let source;
            try { source = store.fileText(config.root, key); }
            catch (error) {
                if (error.code === 'ENOENT') ghosts.push({ library, key });
                else blocked.push({ library, key, reason: error.message });
                continue;
            }
            const target = store.identify(config, key);
            if (!target) {
                blocked.push({ library, key, reason: 'File exists but is excluded by current cold source rules' });
                continue;
            }
            present.push({ ...target, ...source, oldKey, oldChecksum: row.checksum });
        }
        if (!rows.length || chunkRows.some(x => !fileKeys.has(legacy.canonicalRelative(x.path)))) {
            blocked.push({ library, reason: 'Legacy database has no complete file manifest; no automatic rebuild' });
            continue;
        }
        if (!present.length) continue;
        let pairs;
        try {
            const database = legacy.databasePath(config.store, library, inventory.generations.get(library));
            pairs = legacy.pairRows(legacy.load(database, config.dimension), library, chunkRows);
        } catch (error) {
            blocked.push({ library, reason: error.message });
            continue;
        }
        for (const file of present) {
            const old = sameModel ? pairs.get(file.oldKey) : null;
            const ordered = old ? [...old.values()].sort((a, b) => a.ordinal - b.ordinal) : [];
            const count = chunkCounts.get(file.oldKey) || 0;
            const full = file.checksum === file.oldChecksum && count > 0 && ordered.length === count
                && ordered.every((chunk, i) => chunk.ordinal === i && chunk.text != null);
            const texts = full ? ordered.map(x => x.text) : store.splitText(file.text);
            const chunks = texts.map(text => ({ text, vector: old?.get(legacy.digest(text))?.vector || null }));
            files.push({ key: file.key, library: file.library, legacyLibrary: library, checksum: file.checksum, chunks });
        }
    }
    for (const name of deferred) assert(inventory.libraries.has(name), `Not a legacy library: ${name}`);
    const report = {
        sameModel, files: files.length, reusedChunks: 0, missingVectors: 0, ghosts, blocked, deferred: [...deferred],
    };
    for (const file of files) {
        for (const chunk of file.chunks) report[chunk.vector ? 'reusedChunks' : 'missingVectors']++;
    }
    return { root, files, report, targetsByLegacy };
}

function selectAutomaticLibraries(plan) {
    const presentLibraries = new Set(plan.files.map(file => file.legacyLibrary));
    const skipped = new Set(plan.report.blocked.map(x => x.library));
    for (const ghost of plan.report.ghosts) {
        // If every source is missing, leave the whole library offline rather
        // than assuming its source directory was mounted correctly.
        if (!presentLibraries.has(ghost.library)) skipped.add(ghost.library);
    }
    for (const file of plan.files) {
        if (file.chunks.some(chunk => !chunk.vector)) skipped.add(file.legacyLibrary);
    }
    // Aliases can merge multiple legacy libraries into one native library.
    // Freeze the whole connected set so the watcher cannot silently rebuild it.
    const frozen = new Set(skipped);
    let changed;
    do {
        changed = false;
        for (const targets of plan.targetsByLegacy.values()) {
            if (![...targets].some(name => frozen.has(name))) continue;
            for (const name of targets) {
                if (!frozen.has(name)) {
                    frozen.add(name);
                    changed = true;
                }
            }
        }
    } while (changed);
    return {
        files: plan.files.filter(file => !frozen.has(file.library) && !frozen.has(file.legacyLibrary)),
        deferred: [...frozen].sort(),
    };
}

async function withMigrationLock(config, operation) {
    const release = await lockfile.lock(config.store, {
        lockfilePath: path.join(config.store, '.vexus-cold-migration.lock'),
        stale: 120000,
    });
    try { return await operation(); }
    finally { await release(); }
}

async function migrate(config, options, dependencies = {}) {
    if (!options.apply) return preflight(config, options).report;
    return withMigrationLock(config, () => applyMigration(config, options, dependencies));
}

async function applyMigration(config, options, dependencies) {
    assert(!store.active(config), 'A cold generation is already active');
    let legacyArtifacts, plan;
    try {
        legacyArtifacts = options.defer?.length ? null : await legacyArchive.inventory(config.store);
        plan = preflight(config, options);
    } catch (error) {
        if (!options.automatic) throw error;
        return { status: 'blocked', reason: error.message };
    }
    let files = plan.files;
    let deferred = plan.report.deferred;
    if (options.automatic) {
        ({ files, deferred } = selectAutomaticLibraries(plan));
        if (!files.length) return { status: 'blocked', report: summary(plan.report) };
    } else {
        assert(!plan.report.blocked.length, 'Resolve or explicitly defer blocked libraries before publishing');
        assert(!plan.report.ghosts.length || options.confirmMissing, 'Confirm missing source files first');
        assert(!plan.report.missingVectors || options.allowEmbed, 'Explicit permission is required to embed unmatched chunks');
    }
    const binding = dependencies.binding || store.nativeBinding();
    const generation = store.createGeneration(config);
    const libraries = new Map();
    for (const file of files) {
        let entry = libraries.get(file.library);
        if (!entry) {
            entry = { db: store.openLibrary(config, generation, file.library, binding), vector: null };
            libraries.set(file.library, entry);
        }
        const missing = file.chunks.filter(x => x.vector == null);
        if (missing.length) {
            assert(!options.automatic && options.allowEmbed, 'Automatic migration must not embed unmatched chunks');
            const vectors = await (dependencies.embed || store.embed)(missing.map(x => x.text), config);
            missing.forEach((chunk, i) => { chunk.vector = vectors[i]; });
        }
        assert(await entry.db.replaceFile(file.key, file.checksum, file.chunks), `Staged path already exists: ${file.key}`);
        entry.vector ||= file.chunks[0]?.vector || null;
    }
    for (const [library, entry] of libraries) {
        const reopened = store.openLibrary(config, generation, library, binding);
        const expected = files.filter(f => f.library === library);
        assert.deepEqual((await reopened.listPaths()).sort(), expected.map(f => f.key).sort());
        const verification = new Database(store.libraryFile(generation, library), { readonly: true, fileMustExist: true });
        try {
            const read = verification.prepare('SELECT ordinal,text,vector FROM cold_chunks WHERE path=? ORDER BY ordinal');
            for (const file of expected) {
                const rows = read.all(file.key);
                assert.equal(rows.length, file.chunks.length);
                rows.forEach((row, i) => {
                    assert.equal(row.ordinal, i);
                    assert.equal(row.text, file.chunks[i].text);
                    assert(row.vector.equals(file.chunks[i].vector), `FP32 mismatch in ${file.key} at ${i}`);
                });
            }
        } finally { verification.close(); }
        if (entry.vector) {
            const results = await entry.db.search(entry.vector, 1);
            assert(results.length && Number.isFinite(results[0].distance), `Staged lookup failed: ${library}`);
            assert.deepEqual(await reopened.search(entry.vector, 1), results, `Snapshot reopen differs: ${library}`);
        }
    }
    assert.equal(rootIdentity(config.root), plan.root, 'Cold source root changed');
    for (const file of files) assert.equal(store.fileText(config.root, file.key).checksum, file.checksum, `File changed: ${file.key}`);
    for (const ghost of plan.report.ghosts) {
        if (options.automatic && deferred.includes(ghost.library)) continue;
        assert.throws(() => store.resolveSource(config.root, ghost.key), { code: 'ENOENT' }, `Missing file changed: ${ghost.key}`);
    }
    if (legacyArtifacts) {
        assert.deepEqual(await legacyArchive.inventory(config.store), legacyArtifacts, 'Legacy artifacts changed during migration');
    }
    const migration = {
        ...plan.report, deferred, files: files.length,
        reusedChunks: options.automatic ? files.reduce((n, file) => n + file.chunks.length, 0) : plan.report.reusedChunks,
    };
    store.publish(config, generation, {
        migration, deferred,
        legacyArtifacts: deferred.length || (options.automatic && migration.ghosts.length) ? null : legacyArtifacts,
    });
    return { ...migration, generation: generation.generation };
}

function summary(report) {
    const counts = new Map();
    for (const { library } of report.ghosts) counts.set(library, (counts.get(library) || 0) + 1);
    return { ...report, ghosts: Object.fromEntries(counts) };
}

async function startupMigration(config, options = {}, dependencies = {}) {
    const legacyModelSig = options.legacyModelSig || config.sharedLegacyModelSig;
    const identity = legacy.digest(JSON.stringify({
        version: 4, root: config.root, model: config.model, modelSig: config.modelSig,
        hotEmbedding: config.embeddingIdentity,
        dimension: config.dimension, extensions: [...config.extensions], exclude: [...config.exclude],
        prefixes: config.prefixes, suffixes: config.suffixes,
        legacyModelSig, aliasesJson: options.aliasesJson, retry: options.retry,
    }));
    const marker = path.join(config.store, 'vexus-cold-migration-status.json');
    try {
        return await withMigrationLock(config, async () => {
            if (store.active(config)) return { status: 'ready' };
            try {
                const previous = JSON.parse(fs.readFileSync(marker, 'utf8'));
                if (previous.identity === identity && previous.status === 'blocked') {
                    return { ...previous, cached: true };
                }
            } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }

            let result;
            if (!legacyModelSig || legacyModelSig !== config.modelSig) {
                result = {
                    status: 'blocked',
                    reason: options.legacyModelSig
                        ? 'TDB_KNOWLEDGE_LEGACY_MODEL_SIG differs from the current cold embedding signature.'
                        : 'Cold embedding identity differs from the shared model. Remove stale cold model/signature overrides if both stores share the same embedding. For a truly independent cold model, verify TDB_KNOWLEDGE_LEGACY_MODEL_SIG.',
                    embedding: config.embeddingIdentity,
                };
            } else {
                let aliases;
                try {
                    aliases = options.aliasesJson ? JSON.parse(options.aliasesJson) : {};
                    assert(aliases && typeof aliases === 'object' && !Array.isArray(aliases), 'Expected a JSON object');
                } catch (error) {
                    result = { status: 'blocked', reason: `Invalid TDB_KNOWLEDGE_MIGRATION_ALIASES: ${error.message}` };
                }
                if (!result) result = await applyMigration(config, {
                    apply: true, automatic: true, aliases, legacyModelSig,
                }, dependencies);
            }
            if (result.generation) return {
                status: 'ready', generation: result.generation,
                ...(result.deferred.length || result.ghosts.length ? { report: summary(result) } : {}),
            };
            const record = { ...result, identity, checkedAt: new Date().toISOString() };
            const temporary = `${marker}.${randomUUID()}.tmp`;
            try {
                fs.writeFileSync(temporary, JSON.stringify(record, null, 2), { flag: 'wx' });
                fs.renameSync(temporary, marker);
            } finally { fs.rmSync(temporary, { force: true }); }
            return record;
        });
    } catch (error) {
        if (error.code === 'ELOCKED') return { status: 'busy' };
        throw error;
    }
}

function loadCliConfig(root, allowEmbed) {
    const configPath = path.join(root, 'config.env');
    try {
        require('../modules/trustRuntime').loadTrustForMaintenance(root);
    } catch (error) {
        if (error.code !== 'ENOENT' || allowEmbed) throw error;
        if (!fs.existsSync(configPath)) return;
        const { partitionConfig, readConfig } = require('../modules/localTrustVault');
        const { scanDotenv } = require('../modules/dotenvPatch');
        for (const { key, value } of scanDotenv(partitionConfig(readConfig(configPath)).content).entries) {
            if (/^(?:HUMAN_TOOL_|VCP_LOCAL_TRUST_)/i.test(key)) continue;
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            if (!Object.hasOwn(process.env, key)) process.env[key] = value;
        }
    }
}

async function main(argv = process.argv.slice(2), root = path.resolve(__dirname, '..')) {
    const { values } = parseArgs({ args: argv, options: {
        apply: { type: 'boolean' }, details: { type: 'boolean' },
        'confirm-missing': { type: 'boolean' }, 'allow-embed': { type: 'boolean' },
        'legacy-model-sig': { type: 'string' }, aliases: { type: 'string' }, defer: { type: 'string', multiple: true },
        'archive-legacy': { type: 'boolean' }, 'confirm-server-stopped': { type: 'boolean' },
    } });
    loadCliConfig(root, values['allow-embed']);
    const options = {
        apply: values.apply, confirmMissing: values['confirm-missing'], allowEmbed: values['allow-embed'],
        legacyModelSig: values['legacy-model-sig'], defer: values.defer,
        aliases: values.aliases ? JSON.parse(fs.readFileSync(values.aliases, 'utf8')) : {},
    };
    const config = store.configuration();
    if (values['archive-legacy']) {
        const result = await withMigrationLock(config, () => legacyArchive.archive(config, store.active(config), {
            apply: values.apply, stopped: values['confirm-server-stopped'],
        }));
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    const output = report => console.log(JSON.stringify(values.details ? report : summary(report), null, 2));
    if (options.apply) output(preflight(config, options).report);
    output(await migrate(config, options));
}
if (require.main === module) {
    if (process.argv[2] === '--startup-worker' && process.send) {
        process.once('message', async ({ config, options }) => {
            let result;
            try { result = await startupMigration(config, options); }
            catch (error) { result = { status: 'error', reason: error.message }; }
            process.send(result, () => process.disconnect());
        });
    } else {
        main().catch(error => { console.error(error.message); process.exitCode = 1; });
    }
}

module.exports = { preflight, migrate, startupMigration, main };