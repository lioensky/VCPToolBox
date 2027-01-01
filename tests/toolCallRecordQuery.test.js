const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const REPO_ROOT = path.resolve(__dirname, '..');
const QUERY_SCRIPT = path.join(REPO_ROOT, 'Plugin', 'ToolCallRecordQuery', 'ToolCallRecordQuery.js');
const store = require('../modules/toolCallRecordStore');

function runQueryPlugin(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [QUERY_SCRIPT], {
      env: { ...process.env, ...env }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      try {
        resolve({ code, stderr, parsed: JSON.parse(stdout) });
      } catch (err) {
        reject(new Error(`Invalid JSON stdout (code=${code}): ${stdout}\nstderr=${stderr}\n${err.message}`));
      }
    });
    child.stdin.end(JSON.stringify(args));
  });
}

function seedTestDb(dbPath, configPath) {
  fs.writeFileSync(configPath, JSON.stringify({
    enabled: true,
    retentionDays: 30,
    autoCleanupEnabled: false
  }, null, 2));

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_call_records (
      id TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      caller_signature TEXT,
      caller_type TEXT,
      request_ip TEXT,
      source_node TEXT,
      started_at TEXT NOT NULL,
      started_at_ms INTEGER NOT NULL,
      finished_at TEXT,
      finished_at_ms INTEGER,
      duration_ms INTEGER,
      status TEXT NOT NULL,
      outcome_code TEXT,
      success INTEGER NOT NULL DEFAULT 0,
      call_content_json TEXT,
      return_content_json TEXT,
      error_text TEXT,
      has_multimodal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const insert = db.prepare(`
    INSERT INTO tool_call_records (
      id, tool_name, caller_signature, caller_type, request_ip, source_node,
      started_at, started_at_ms, finished_at, finished_at_ms, duration_ms,
      status, success, call_content_json, return_content_json, error_text,
      has_multimodal, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  insert.run(
    'tcr-1', 'FileOperator', 'Nova', 'maid', '127.0.0.1', 'laptop',
    '2026-12-02T14:00:00.000Z', 1796191200000, '2026-12-02T14:00:00.020Z', 1796191200020, 20,
    'success', 1, JSON.stringify({ command: 'ReadFile', filePath: '/tmp/a.js' }),
    JSON.stringify({ content: [{ type: 'text', text: '文件内容A' }] }), null, 0,
    '2026-12-02T14:00:00.000Z', '2026-12-02T14:00:00.020Z'
  );

  insert.run(
    'tcr-2', 'LinuxShellExecutor', 'Nova', 'maid', '127.0.0.1', 'laptop',
    '2026-12-02T14:01:00.000Z', 1796191260000, '2026-12-02T14:01:05.000Z', 1796191265000, 5000,
    'failure', 0, JSON.stringify({ command: 'npm test' }),
    JSON.stringify({ error: 'ReferenceError: op is not defined' }), 'ReferenceError: op is not defined', 0,
    '2026-12-02T14:01:00.000Z', '2026-12-02T14:01:05.000Z'
  );

  insert.run(
    'tcr-3', 'BrowserTool', 'Nova', 'maid', '127.0.0.1', 'laptop',
    '2026-12-02T14:02:00.000Z', 1796191320000, '2026-12-02T14:02:00.500Z', 1796191320500, 500,
    'success', 1, JSON.stringify({ action: 'screenshot' }),
    JSON.stringify({ content: [{ type: 'image_url', image_url: { url: png1x1 } }] }), null, 1,
    '2026-12-02T14:02:00.000Z', '2026-12-02T14:02:00.500Z'
  );

  db.close();
}

test('normalizeIdList supports single string, arrays, comma/newline/chinese-comma strings, JSON array strings, and deduplicates in order', () => {
  assert.deepEqual(store.normalizeIdList('tcr-1'), ['tcr-1']);
  assert.deepEqual(store.normalizeIdList(['tcr-2', 'tcr-1', 'tcr-2', ' ']), ['tcr-2', 'tcr-1']);
  assert.deepEqual(store.normalizeIdList('tcr-1, tcr-2，tcr-3\ntcr-1'), ['tcr-1', 'tcr-2', 'tcr-3']);
  assert.deepEqual(store.normalizeIdList('["tcr-3","tcr-1","tcr-3"]'), ['tcr-3', 'tcr-1']);
  assert.deepEqual(store.normalizeIdList(''), []);
  assert.deepEqual(store.normalizeIdList(null), []);
});

test('ToolCallRecordQuery supports single id backward compatibility and multi-id formats in detail and list modes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-batch-'));
  const dbPath = path.join(tmpDir, 'records.sqlite3');
  const configPath = path.join(tmpDir, 'config.json');
  seedTestDb(dbPath, configPath);

  const env = {
    PROJECT_BASE_PATH: tmpDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: configPath
  };

  try {
    // 1. 原有单条 id + detail: true 完全兼容
    const single = await runQueryPlugin({ id: 'tcr-1', detail: true }, env);
    assert.equal(single.code, 0);
    assert.equal(single.parsed.status, 'success');
    assert.equal(single.parsed.result.record.id, 'tcr-1');
    assert.match(single.parsed.result.content[0].text, /^# 工具调用记录详情/m);
    assert.match(single.parsed.result.content[0].text, /文件内容A/);

    const db = new Database(dbPath);
    db.exec("UPDATE tool_call_records SET outcome_code='approval_timeout' WHERE id='tcr-1'");
    db.close();
    for (const key of ['outcomeCode', 'outcome_code']) {
      const filtered = await runQueryPlugin({ [key]: 'approval_timeout', format: 'json' }, env);
      assert.equal(filtered.parsed.result.total, 1);
      assert.equal(filtered.parsed.result.records[0].outcomeCode, 'approval_timeout');
      const details = await runQueryPlugin({ id: ['tcr-1', 'tcr-2'], detail: true, [key]: 'approval_timeout' }, env);
      assert.deepEqual(details.parsed.result.records.map(r => r.id), ['tcr-1']);
    }

    // 1b. 原有 recordId / record_id 别名兜底保持兼容（支持单条与多条）
    const aliasSingle = await runQueryPlugin({ recordId: 'tcr-1', detail: true }, env);
    assert.equal(aliasSingle.code, 0);
    assert.equal(aliasSingle.parsed.result.record.id, 'tcr-1');
    const aliasBatch = await runQueryPlugin({ record_id: 'tcr-1, tcr-2', detail: true }, env);
    assert.equal(aliasBatch.code, 0);
    assert.deepEqual(aliasBatch.parsed.result.records.map(r => r.id), ['tcr-1', 'tcr-2']);

    // 2. 原有单条缺失 id 完全兼容
    const singleMissing = await runQueryPlugin({ id: 'tcr-404', detail: true }, env);
    assert.equal(singleMissing.code, 0);
    assert.equal(singleMissing.parsed.result.record, null);
    assert.match(singleMissing.parsed.result.content[0].text, /未找到工具调用记录: tcr-404/);

    // 3. 数组形式多 id + detail: true，含保序、去重与缺失报告；纯只读不写盘，内联 B 类 base64 自动折叠
    const batchArray = await runQueryPlugin({ id: ['tcr-3', 'tcr-2', 'tcr-missing', 'tcr-3'], detail: true }, env);
    assert.equal(batchArray.code, 0);
    assert.equal(batchArray.parsed.status, 'success');
    assert.deepEqual(batchArray.parsed.result.requestedIds, ['tcr-3', 'tcr-2', 'tcr-missing']);
    assert.deepEqual(batchArray.parsed.result.missingIds, ['tcr-missing']);
    assert.deepEqual(batchArray.parsed.result.records.map(r => r.id), ['tcr-3', 'tcr-2']);
    assert.equal(batchArray.parsed.result.assets.length, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, 'image')), false, 'read-only query must never create image files');
    const md = batchArray.parsed.result.content[0].text;
    assert.match(md, /^# 工具调用记录批量详情/m);
    assert.match(md, /未找到记录ID \(1\): tcr-missing/);
    assert.match(md, /## 记录 1\/2: BrowserTool \(tcr-3\)/);
    assert.match(md, /\[已省略内联图片数据: image\/png\]/);
    assert.equal(md.includes('data:image/png;base64,'), false);
    assert.match(md, /## 记录 2\/2: LinuxShellExecutor \(tcr-2\)/);
    assert.match(md, /ReferenceError: op is not defined/);

    // 3b. format: json 同样折叠内联 B 类 base64 且不写盘
    const batchJsonMedia = await runQueryPlugin({ id: 'tcr-3', detail: true, format: 'json' }, env);
    assert.equal(batchJsonMedia.code, 0);
    assert.equal(batchJsonMedia.parsed.result.record.sanitized, true);
    assert.equal(batchJsonMedia.parsed.result.content[0].text.includes('data:image/png;base64,'), false);
    assert.match(batchJsonMedia.parsed.result.content[0].text, /已省略内联图片数据: image\/png/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'image')), false);

    // 4. 逗号分隔字符串形式多 id + format: json
    const batchCsvJson = await runQueryPlugin({ id: 'tcr-1, tcr-2', detail: true, format: 'json' }, env);
    assert.equal(batchCsvJson.code, 0);
    assert.equal(batchCsvJson.parsed.status, 'success');
    assert.deepEqual(batchCsvJson.parsed.result.records.map(r => r.id), ['tcr-1', 'tcr-2']);
    const jsonPayload = JSON.parse(batchCsvJson.parsed.result.content[0].text);
    assert.equal(jsonPayload.totalRequested, 2);
    assert.equal(jsonPayload.found, 2);

    // 5. 多 id 不带 detail（列表模式 IN 查询）
    const listMulti = await runQueryPlugin({ id: 'tcr-1\ntcr-3' }, env);
    assert.equal(listMulti.code, 0);
    assert.equal(listMulti.parsed.result.total, 2);
    assert.deepEqual(listMulti.parsed.result.records.map(r => r.id).sort(), ['tcr-1', 'tcr-3']);

    // 6. 超过 20 条上限拦截
    const tooMany = Array.from({ length: 21 }, (_, idx) => `tcr-${idx + 1}`);
    const overLimit = await runQueryPlugin({ id: tooMany, detail: true }, env);
    assert.equal(overLimit.code, 1);
    assert.equal(overLimit.parsed.status, 'error');
    assert.match(overLimit.parsed.error, /最多支持 20 个记录ID/);

    // 7. callerSignature / caller / maid / valet 四种调用者署名别名均支持模糊筛选
    for (const aliasKey of ['callerSignature', 'caller', 'maid', 'valet']) {
      const matched = await runQueryPlugin({ [aliasKey]: 'Nova', format: 'json' }, env);
      assert.equal(matched.code, 0);
      assert.equal(matched.parsed.result.total, 3, `${aliasKey}=Nova should match 3 records`);

      const unmatched = await runQueryPlugin({ [aliasKey]: 'NonExistentCaller', format: 'json' }, env);
      assert.equal(unmatched.code, 0);
      assert.equal(unmatched.parsed.result.total, 0, `${aliasKey}=NonExistentCaller should match 0 records`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
