'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { canonicalRelative } = require('./coldLegacyReader');

const ARTIFACT = /^(?:.+\.tdb(?:\.(?:vec|idx|gidx|quiver(?:\.meta)?|text(?:\.meta)?|pld\.\d+|flush_ok|lock|wal))?|tdb_knowledge_meta\.sqlite(?:-wal)?|migration-(?:source|report)\.json)$/u;

function nativePath(root, key) {
    return path.join(root, ...canonicalRelative(key).split('/'));
}

function scan(root) {
    const result = [];
    function walk(dir, prefix = '', all = false) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!all && !ARTIFACT.test(entry.name) && entry.name !== '.tdb-generations') continue;
            const key = prefix + entry.name;
            if (entry.isDirectory() && (all || entry.name === '.tdb-generations')) {
                walk(path.join(dir, entry.name), `${key}/`, true);
            } else {
                assert(entry.isFile(), `Not a regular legacy artifact: ${key}`);
                result.push(key);
            }
        }
    }
    walk(root);
    return result.sort();
}

async function fingerprint(file) {
    const hash = createHash('sha256');
    let bytes = 0;
    const stat = fs.lstatSync(file);
    assert(stat.isFile(), `Not a regular legacy artifact: ${file}`);
    for await (const chunk of fs.createReadStream(file)) {
        bytes += chunk.length;
        hash.update(chunk);
    }
    const after = fs.lstatSync(file);
    assert(bytes === stat.size && after.size === stat.size && after.mtimeMs === stat.mtimeMs
        && after.ino === stat.ino && after.dev === stat.dev, `Legacy artifact changed: ${file}`);
    return { bytes, sha256: hash.digest('hex') };
}

async function inventory(root) {
    const result = [];
    for (const key of scan(root)) result.push({ key, ...await fingerprint(nativePath(root, key)) });
    return result;
}

async function matches(root, item) {
    const { key, ...expected } = item;
    assert.deepEqual(await fingerprint(nativePath(root, key)), expected, `Legacy bytes changed: ${key}`);
}

function exists(file) {
    try { fs.lstatSync(file); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function archive(config, generation, { apply = false, stopped = false } = {}) {
    assert(generation?.migration && !generation.migration.deferred.length && !generation.migration.blocked.length
        && Array.isArray(generation.legacyArtifacts) && generation.legacyArtifacts.length,
    'Archive requires a verified complete migration without deferred libraries');
    const expected = generation.legacyArtifacts;
    const keys = new Set(expected.map(x => x.key));
    assert(keys.size === expected.length && scan(config.store).every(key => keys.has(key)),
        'Unexpected legacy files present; archive refused');
    const target = path.join(config.store, `legacy-archive-${generation.generation}`);
    if (exists(target)) assert(fs.lstatSync(target).isDirectory(), 'Invalid archive directory');
    const tmp = target + '.copying';
    if (exists(tmp)) assert(fs.lstatSync(tmp).isDirectory(), 'Invalid archive staging directory');
    let remaining = 0;
    for (const item of expected) {
        const src = nativePath(config.store, item.key);
        if (exists(src)) {
            await matches(config.store, item);
            remaining++;
        } else {
            await matches(target, item);
        }
    }
    if (!apply) return { remaining, archive: target };
    assert(stopped, 'Stop VCP and any legacy writer before archiving; explicit confirmation is required');
    if (!exists(target)) {
        assert(!exists(tmp), `A previous archive copy was interrupted; inspect ${tmp} before retrying`);
        fs.mkdirSync(tmp);
        for (const item of expected) {
            const dest = nativePath(tmp, item.key);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(nativePath(config.store, item.key), dest, fs.constants.COPYFILE_EXCL);
            const fd = fs.openSync(dest, 'r+');
            try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            await matches(tmp, item);
        }
        fs.renameSync(tmp, target);
    }
    // Verify the entire backup before removing any original. Resume safely if
    // interrupted during removal: already removed files are present in the archive.
    for (const item of expected) await matches(target, item);
    for (const item of expected) {
        const file = nativePath(config.store, item.key);
        if (!exists(file)) continue;
        await matches(config.store, item);
        fs.unlinkSync(file);
    }
    return { remaining: 0, archive: target };
}

module.exports = { archive, inventory };