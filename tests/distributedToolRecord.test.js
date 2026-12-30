const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const Database = require('better-sqlite3');

test('distributed target survives record completion and is only returned by admin detail', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-distributed-record-'));
    const filename = require.resolve('../modules/toolCallRecordStore');
    const exportsModule = { exports: {} };
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', '__dirname'], { filename })(
        createRequire(filename), exportsModule, path.join(root, 'modules')
    );
    const store = exportsModule.exports;
    t.after(() => {
        store.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });

    fs.mkdirSync(path.dirname(store.CONFIG_PATH), { recursive: true });
    fs.writeFileSync(store.CONFIG_PATH, JSON.stringify({ enabled: true, autoCleanupEnabled: false }));
    const legacy = store.beginRecord({ toolName: 'legacy' });
    store.shutdown();
    const db = new Database(store.DB_PATH);
    db.exec('ALTER TABLE tool_call_records DROP COLUMN distributed_target_json');
    db.exec('DROP INDEX idx_tool_call_outcome; ALTER TABLE tool_call_records DROP COLUMN outcome_code');
    db.close();
    assert.equal(store.getRecordById(legacy.id).outcomeCode, null);
    const detached = store.beginRecord({ toolName: 'PowerShellExecutor' });
    detached.outcomeCode = 'backgrounded_on_sync_timeout';
    store.finishRecord(detached, { success: true });
    const filtered = store.queryRecords({ outcome_code: detached.outcomeCode, success: true });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.records[0].status, 'success');
    assert.equal(filtered.records[0].outcomeCode, detached.outcomeCode);
    assert.equal(store.queryRecords({ outcomeCode: detached.outcomeCode, success: false }).total, 0);

    assert.equal(store.getRecordById(legacy.id, { includeDistributedTarget: true }).distributedTarget, null);
    const record = store.beginRecord({ toolName: 'demo', args: { command: 'read' } });
    const target = {
        serverId: 'dist-1', serverName: 'node', requestId: 'wire-1',
        appVersion: '0.8.0-alpha.1', appMode: 'development'
    };
    store.recordDistributedTarget(record, target);
    store.finishRecord(record, { success: false, error: 'Tool timed out' });
    const admin = store.getRecordById(record.id, { includeDistributedTarget: true });
    assert.deepEqual(admin.distributedTarget, target);
    assert.equal(admin.status, 'failure');
    assert.equal(admin.outcomeCode, 'failed');
    assert.equal(admin.errorText, 'Tool timed out');
    const { distributedTarget, ...visibleRecord } = admin;
    assert.deepEqual(store.getRecordById(record.id), visibleRecord);
    assert.equal(Object.hasOwn(store.queryRecords({ id: record.id, detail: true }).records[0], 'distributedTarget'), false);
});
