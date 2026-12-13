'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { openLibrary } = require('./lib/library');

test('file evidence is directional, bounded and optional', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-source-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new DatabaseSync(path.join(dir, 'knowledge_base.sqlite'));
    db.exec(`CREATE TABLE files(id INTEGER, diary_name TEXT, path TEXT);
        INSERT INTO files VALUES(1,'test','dir/a'),(2,'test','dir/b'),(3,'test','dir/c');
        CREATE TABLE rivermemo_artifacts(artifact_sig TEXT,status TEXT,payload_codec TEXT,payload BLOB);`);
    const insert = db.prepare("INSERT INTO rivermemo_artifacts VALUES(?,'ready','gzip-json-v1',?)");
    const payload = { sharedTransport: { nodeIds: [1, 2], rowOffsets: [0, 1, 2], targetIndices: [1, 0], weights: [1, 1] } };
    insert.run('old', gzipSync(JSON.stringify(payload)));
    payload.provenanceView = { edges: [['1:2', [[1, 1], [9, 99], [2, 5], [3, 4]]], ['2:1', [[1, 'old', 'unused', 4]]]] };
    insert.run('new', gzipSync(JSON.stringify(payload)));
    db.close();
    const lib = openLibrary(dir);
    try {
        const net = lib.riverNetwork('new');
        assert.deepEqual(net.sources(1, 2).map(f => f.name), ['b', 'c']);
        assert.deepEqual(net.sources(2, 1), [{diary:'test', name:'a'}]);
        assert.deepEqual(lib.riverNetwork('old').sources(1, 2), []);
    } finally { lib.close(); }
});
test('cluster-only tags and restricted index keep diary nodes consistent', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-cluster-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new DatabaseSync(path.join(dir, 'knowledge_base.sqlite'));
    db.exec(`CREATE TABLE files(id INTEGER, diary_name TEXT, path TEXT);
        INSERT INTO files VALUES(1,'日记','a'),(2,'某某星池簇','b');
        CREATE TABLE file_tags(file_id INTEGER, tag_id INTEGER, position INTEGER);
        INSERT INTO file_tags VALUES(1,10,0),(1,11,1),(2,11,0),(2,12,1);`);
    db.close();
    const lib = openLibrary(dir);
    try {
        // 10 只在日记里，11 两边都有，12 只在思维簇里。
        assert.deepEqual([...lib.clusterOnlyTags()], [12]);
    } finally { lib.close(); }
    const { restrictIndex } = require('./lib/atlas');
    const index = {
        ids: [10, 12, 11], radius: Float32Array.from([0.4, 0.5, 0.6]),
        offsets: Uint32Array.from([0, 2, 4, 6]), graph: Uint32Array.from([1, 2, 0, 2, 0, 1]),
        entries: Uint32Array.from([1, 2]), directionLandmarks: Uint32Array.from([0]), shellLandmarks: Uint32Array.from([1]),
        config: { radiusMax: 0.65 },
    };
    const kept = restrictIndex(index, [true, false, true]);
    assert.deepEqual(kept.ids, [10, 11]);
    assert.deepEqual(Array.from(kept.radius), Array.from(Float32Array.from([0.4, 0.6])));
    assert.deepEqual(Array.from(kept.offsets), [0, 1, 2]);
    assert.deepEqual(Array.from(kept.graph), [1, 0]);
    assert.deepEqual(Array.from(kept.entries), [1]);
    assert.deepEqual(Array.from(kept.directionLandmarks), [0]);
    assert.deepEqual(Array.from(kept.shellLandmarks), []);
    assert.equal(kept.config, index.config);
});
