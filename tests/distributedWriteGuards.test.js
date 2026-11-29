'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { resultPath, writeJson } = require('../modules/asyncResultStore');

test('music sync preserves Unicode names and single-line titles, and rejects unsafe snapshots', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-music-guard-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const modulePath = require.resolve('../modules/distributedMusicDiarySync');
    const context = {
        require: createRequire(modulePath), __dirname: path.dirname(modulePath),
        module: { exports: {} }, Buffer, process: {
            platform: process.platform, env: { TDB_KNOWLEDGE_ROOT_PATH: root }
        }
    };
    vm.runInNewContext(await fs.readFile(modulePath, 'utf8'), context);
    const { syncDistributedMusicDiary: sync, MUSIC_DIARY_DIR } = context.module.exports;
    const options = { logger: {} };
    const tracks = [
        { title: '【綾波】ほっぺぷにぷに', artist: 'キネマ106', album: '銃' },
        { title: '01 highway, highway', artist: '阿部芙蓉美', album: '沈黙の恋人' }
    ];
    const first = sync({ tracks }, options);
    assert.equal((await sync({ tracks }, options)).reason, 'sync_in_progress');
    assert.equal((await first).skipped, false);
    for (const { title, artist, album } of tracks) {
        assert.equal(await fs.readFile(path.join(MUSIC_DIARY_DIR, `${title}-${artist}-${album}.txt`), 'utf8'), title);
    }

    for (const payload of [{}, { tracks: [] }, { tracks: [tracks[0], { title: '两个\n行' }] },
        { tracks: [{ title: '曲'.repeat(65) }] },
        { tracks: [{ title: '曲'.repeat(40), artist: '乐'.repeat(40) }] }]) {
        assert.equal((await sync(payload, options)).reason, 'invalid_playlist');
    }
    assert.equal((await sync({ tracks: [{ title: '别的歌' }] }, options)).reason, 'deletion_limit');
    assert.equal((await fs.readdir(MUSIC_DIARY_DIR)).length, 2);
});

test('create-only callback publication does not overwrite, including with concurrent writes', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-result-guard-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const target = resultPath(root, 'AsyncTool', 'task');
    const outcomes = await Promise.allSettled([1, 2].map(value =>
        writeJson(root, target, { value }, { createOnly: true })));
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(item => item.status === 'rejected').reason.code, 'EEXIST');
    const original = await fs.readFile(target, 'utf8');
    await assert.rejects(writeJson(root, target, { value: 3 }, { createOnly: true }), { code: 'EEXIST' });
    assert.equal(await fs.readFile(target, 'utf8'), original);
    assert.deepEqual(await fs.readdir(root), [path.basename(target)]);
});

test('placeholder batches are bounded and reject collisions without partial mutation', async () => {
    const source = await fs.readFile(require.resolve('../Plugin'), 'utf8');
    const start = source.indexOf('    updateDistributedStaticPlaceholders(');
    const end = source.indexOf('    // 新增：清理分布式静态占位符', start);
    assert.ok(start >= 0 && end > start);
    const { updateDistributedStaticPlaceholders: update } = vm.runInNewContext(
        `({${source.slice(start, end)}})`, { Buffer, hasFoldMarkers: () => false });
    const state = { staticPlaceholderValues: new Map([['{{VCPLocal}}', { value: 'local', serverId: 'local' }]]) };
    assert.equal(update.call(state, 'node-a', 'A', { Good: 'ok', VCPLocal: 'no' }), false);
    assert.equal(state.staticPlaceholderValues.has('Good'), false);
    assert.equal(update.call(state, 'node-a', 'A', { '{{Remote}}': 'ok' }), true);
    assert.equal(update.call(state, 'node-b', 'B', { '{{Remote}}': 'no' }), false);
    assert.equal(update.call(state, 'node-a', 'A', { Remote: 'a'.repeat(16385) }), false);
    assert.equal(update.call(state, 'node-a', 'A', { Remote: 'new' }), true);
    const additions = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`Key${i}`, 'ok']));
    assert.equal(update.call(state, 'node-a', 'A', additions), false);
    assert.equal(state.staticPlaceholderValues.get('Remote').value, 'new');
    assert.equal(state.staticPlaceholderValues.size, 2);
});