'use strict';

// Offline readers only. An unsupported layout, WAL, or broken association is not
// interpreted as an empty library. The caller must preserve such source files.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const int = (buf, at) => {
    const n = Number(buf.readBigUInt64LE(at));
    assert(Number.isSafeInteger(n), 'Unsafe legacy integer');
    return n;
};
const magic = (buf, value) => buf.subarray(0, 4).toString('ascii') === value;

function canonicalRelative(input) {
    assert(typeof input === 'string' && !/[:\0]/.test(input), 'Invalid source path');
    const name = input.replace(/\\/g, '/');
    assert(name.split('/').every(part => part && part !== '.' && part !== '..'), 'Non-relative source path');
    return name;
}

function load(database, expectedDimension) {
    const main = fs.readFileSync(database);
    const marker = fs.readFileSync(`${database}.flush_ok`);
    const wal = fs.readFileSync(`${database}.wal`);
    const vectors = fs.readFileSync(`${database}.vec`);
    assert(magic(main, 'TVDB'), 'Unknown legacy header');
    const version = main.readUInt16LE(4);
    const dim = main.readUInt32LE(6);
    assert.equal(dim, expectedDimension, 'Legacy vector dimension differs');
    const next = int(main, 10), slots = int(main, 18);
    const start = int(main, 26), embedded = int(main, 34), end = int(main, 42);
    assert(embedded === 0 && start <= end && end <= main.length, 'Unknown legacy main layout');
    assert.equal(vectors.length, slots * dim * 4, 'Legacy vector slot count differs');
    let payloads;
    if (version === 15) {
        assert(marker.length === 81 && magic(marker, 'TFMK') && marker[4] === 4, 'Unknown v15 commit marker');
        const generation = int(marker, 5);
        assert.equal(int(marker, 13), main.length, 'Uncommitted legacy main');
        assert.equal(int(marker, 21), vectors.length, 'Uncommitted legacy vectors');
        assert(wal.length === 34 && magic(wal, 'TVWL') && wal.readUInt16LE(4) === 7
            && wal.readUInt32LE(6) === 20 && wal.readUInt32LE(10) === 12, 'Unsupported v15 WAL');
        const payload = fs.readFileSync(`${database}.pld.${generation}`);
        assert.equal(payload.length, int(marker, 29), 'Uncommitted payload');
        payloads = readPayloads(payload, generation);
    } else if (version === 5) {
        assert(marker.length === 16 && wal.length === 0 && start === 58, 'Unsupported v5 marker/WAL');
        assert.equal(int(marker, 0), main.length);
        assert.equal(int(marker, 8), vectors.length);
    } else if (version === 7) {
        assert(marker.length === 41 && magic(marker, 'TFMK') && marker[4] === 2 && start === 58, 'Unsupported v7 marker');
        assert(wal.length === 6 && magic(wal, 'TVWL') && wal.readUInt16LE(4) === 3, 'Nonempty v7 WAL');
        assert.equal(int(marker, 13), main.length);
        assert.equal(int(marker, 21), vectors.length);
    } else {
        throw new Error(`Unsupported legacy TDB format ${version}`);
    }
    let cursor = start;
    const nodes = new Map();
    for (let slot = 0; slot < slots; slot++) {
        assert(cursor + 12 <= end, 'Truncated legacy node');
        const id = int(main, cursor), size = main.readUInt32LE(cursor + 8);
        cursor += 12;
        assert(cursor + size <= end && (!payloads || size === 0), 'Invalid legacy inline payload');
        if (id) {
            assert(id < next && !nodes.has(id), 'Invalid legacy node identity');
            const payload = payloads ? payloads.get(id) : size && JSON.parse(main.toString('utf8', cursor, cursor + size));
            const vector = vectors.subarray(slot * dim * 4, (slot + 1) * dim * 4);
            nodes.set(id, { payload, vector });
        } else {
            assert.equal(size, 0, 'Invalid legacy tombstone');
        }
        cursor += size;
    }
    assert.equal(cursor, end, 'Legacy node boundary mismatch');
    assert(!payloads || [...payloads.keys()].every(id => nodes.has(id)), 'Legacy payload references a missing node');
    return nodes;
}

function readPayloads(buf, generation) {
    assert(buf.length >= 40 && magic(buf, 'TPLD') && buf.readUInt32LE(4) === 1, 'Unknown v15 payload layout');
    assert.equal(int(buf, 8), generation, 'Payload generation differs');
    const count = int(buf, 16), start = int(buf, 24), end = int(buf, 32);
    assert(start === 40 && end === start + count * 32 && end <= buf.length, 'Invalid v15 payload table');
    const rows = new Map();
    for (let at = start; at < end; at += 32) {
        const id = int(buf, at), offset = int(buf, at + 8), size = buf.readUInt32LE(at + 16);
        assert(id > 0 && !rows.has(id) && offset >= end && offset + size <= buf.length, 'Invalid v15 payload row');
        rows.set(id, JSON.parse(buf.toString('utf8', offset, offset + size)));
    }
    return rows;
}

function validVector(vector) {
    let nonzero = false;
    for (let off = 0; off < vector.length; off += 4) {
        const value = vector.readFloatLE(off);
        if (!Number.isFinite(value)) return false;
        if (value !== 0) nonzero = true;
    }
    return nonzero;
}

function pairRows(nodes, library, chunks) {
    const files = new Map();
    for (const row of chunks) {
        const key = canonicalRelative(row.path);
        const node = nodes.get(row.node_id);
        const payload = node?.payload;
        if (!payload || payload.type !== 'chunk' || payload.library !== library
            || canonicalRelative(payload.source_path) !== key
            || payload.chunk_index !== row.chunk_index || payload.checksum !== row.checksum
            || !validVector(node.vector)) continue;
        if (!files.has(key)) files.set(key, new Map());
        const byHash = files.get(key);
        if (!byHash.has(row.checksum)) byHash.set(row.checksum, {
            ordinal: row.chunk_index,
            text: typeof payload.text_preview === 'string' && digest(payload.text_preview) === row.checksum
                ? payload.text_preview : null,
            vector: node.vector,
        });
    }
    return files;
}

function databasePath(store, library, generation) {
    if (generation != null) {
        assert(/^v\d+-[a-f0-9]{64}$/.test(generation), 'Invalid legacy generation pointer');
        return path.join(store, '.tdb-generations', generation, 'database.tdb');
    }
    assert(canonicalRelative(library) === library && !library.includes('/'), 'Invalid legacy library name');
    return path.join(store, `${library}.tdb`);
}

module.exports = { load, pairRows, databasePath, canonicalRelative, digest };