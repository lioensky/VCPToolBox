'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const db = require('../Plugin/OneRing/OneRingDB.js');
const plugin = require('../Plugin/OneRing/OneRing.js');

test('raw client inserts respect configured retention, unlimited and default', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onering-retention-'));
    t.after(() => {
        plugin.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const limits = [];
    t.mock.method(db, 'getDb', () => ({}));
    t.mock.method(db, 'getRecentMessagesByFrontend', () => []);
    t.mock.method(db, 'insertMessage', (_, row) => limits.push(row.maxRecords));
    for (const value of ['237', '0', undefined]) {
        plugin.initialize({ PROJECT_BASE_PATH: root, ONERING_MAX_DB_RECORDS: value });
        const strategy = plugin._createRawClientTimelineStrategy({ bindings: [] });
        strategy.scheduleTimestampCorrections('Example', 'test', [{
            hash: 'fixture', role: 'user', dbText: 'sample', timestamp: '2025-01-01T00:00:00Z'
        }]);
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(limits, [237, 0, 100]);
});
