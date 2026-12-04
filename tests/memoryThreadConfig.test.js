'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { loadMemoryThreadConfig } = require('../modules/memoryThreadConfig');
const defaults = require('../ToolConfigs/memory_thread.json');

const root = resolve(__dirname, '..');

test('ships a usable MemoryThread configuration', () => {
    const config = loadMemoryThreadConfig(root);
    assert.equal(config.concurrency, 6);
    assert.equal(config.archiveDir, join(root, 'MemoryThreadArchive'));
    assert.deepEqual(config.policy['query:river'].default, defaults.localPolicy['query:river']);
    assert.equal(config.policy['query:warped_ann'], undefined);
});

test('JSON edits are validated; only policy changes invalidate otherwise equal requests', t => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'memory-thread-config-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(join(dir, 'ToolConfigs'));
    const save = config => fs.writeFileSync(join(dir, 'ToolConfigs', 'memory_thread.json'), '\uFEFF' + JSON.stringify(config, null, 2));
    const before = loadMemoryThreadConfig(root);
    save({ ...defaults, concurrency: 12 });
    assert.equal(loadMemoryThreadConfig(dir).cacheNamespace, before.cacheNamespace);
    const localPolicy = { ...defaults.localPolicy, 'query:river': { weak: 0.1, strong: 0.2 } };
    save({ ...defaults, localPolicy });
    assert.notEqual(loadMemoryThreadConfig(dir).cacheNamespace, before.cacheNamespace);
    save({ ...defaults, localPolicy: {} });
    assert.throws(() => loadMemoryThreadConfig(dir), /query:river/);
});
