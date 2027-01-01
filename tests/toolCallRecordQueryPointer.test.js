// tests/toolCallRecordQueryPointer.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const express = require('express');
const Database = require('better-sqlite3');

const REPO_ROOT = path.resolve(__dirname, '..');
const QUERY_SCRIPT = path.join(REPO_ROOT, 'Plugin', 'ToolCallRecordQuery', 'ToolCallRecordQuery.js');
const STORE_PATH = path.join(REPO_ROOT, 'modules', 'toolCallRecordStore.js');
const ROUTER_PATH = path.join(REPO_ROOT, 'routes', 'admin', 'toolCallRecords.js');
const {
  MAX_INLINE_IMAGE_READ_CHARS,
  foldInlineBase64,
  formatTruncatedField,
  planHeadTailBudget,
  countCodePoints,
  sliceByCodePoints,
  sliceLastCodePoints
} = require('../modules/toolCallRecordQueryRef');
const { queryHostToolCallRecords } = require('../Plugin/TimeGrain/services/proactive-delivery');

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'id', 'toolName', 'callerSignature', 'callerType', 'requestIp', 'sourceNode',
  'startedAt', 'finishedAt', 'durationMs', 'status', 'outcomeCode', 'success', 'callContent',
  'returnContent', 'errorText', 'hasMultimodal', 'distributedTarget', 'truncated',
  'sanitized'
]);
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function captureEnvAndCache(t, tmpDir) {
  const savedDb = process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
  const savedCfg = process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
  const savedBase = process.env.PROJECT_BASE_PATH;
  const storeResolved = require.resolve(STORE_PATH);
  const routerResolved = require.resolve(ROUTER_PATH);
  const savedStoreCache = require.cache[storeResolved];
  const savedRouterCache = require.cache[routerResolved];

  t.after(() => {
    const currentStore = require.cache[storeResolved]?.exports;
    if (currentStore && typeof currentStore.shutdown === 'function') {
      try { currentStore.shutdown(); } catch (_) {}
    }
    if (savedStoreCache) require.cache[storeResolved] = savedStoreCache;
    else delete require.cache[storeResolved];
    if (savedRouterCache) require.cache[routerResolved] = savedRouterCache;
    else delete require.cache[routerResolved];

    if (savedDb === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = savedDb;
    if (savedCfg === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = savedCfg;
    if (savedBase === undefined) delete process.env.PROJECT_BASE_PATH;
    else process.env.PROJECT_BASE_PATH = savedBase;

    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });
}

function loadFreshStore(tmpDir, configOverrides = {}) {
  const dbPath = path.join(tmpDir, 'records.sqlite3');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    enabled: true,
    retentionDays: 30,
    autoCleanupEnabled: false,
    listPayloadPreviewChars: 1200,
    excludeTools: [],
    ...configOverrides
  }, null, 2));

  process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = dbPath;
  process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = configPath;

  delete require.cache[require.resolve(STORE_PATH)];
  delete require.cache[require.resolve(ROUTER_PATH)];
  const store = require(STORE_PATH);
  store.initialize();
  return { store, dbPath, configPath };
}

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

async function withAdminServer(store, fn) {
  const app = express();
  app.use(express.json());
  const routerFactory = require(ROUTER_PATH);
  app.use('/admin_api', routerFactory());

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.shutdown();
  }
}

test('DEFAULT_CONFIG no longer excludes ToolCallRecordQuery, getCardById is removed, and finishRecord collapses queryRef cleanly', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-ptr-'));
  captureEnvAndCache(t, tmpDir);

  const defaultCfgDir = path.join(tmpDir, 'default-cfg');
  fs.mkdirSync(defaultCfgDir, { recursive: true });
  process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = path.join(defaultCfgDir, 'config.json');
  process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = path.join(defaultCfgDir, 'records.sqlite3');
  delete require.cache[require.resolve(STORE_PATH)];
  const freshStore = require(STORE_PATH);
  freshStore.initialize();
  assert.deepEqual(freshStore.getConfig().excludeTools, []);
  assert.equal(freshStore.getCardById, undefined);
  freshStore.shutdown();

  const { store, dbPath } = loadFreshStore(tmpDir);

  const handle = store.beginRecord({
    toolName: 'ToolCallRecordQuery',
    args: { maid: 'Nova', id: 'tcr-a', detail: true }
  });
  const originalResult = {
    content: [{ type: 'text', text: '很长的报告正文' }],
    record: { id: 'tcr-a', data: PNG_1X1 },
    assets: [{ url: 'http://example.com/a.png' }],
    MaidName: 'Nova',
    timestamp: '2027-01-01 02:10:00',
    __vcpApprovalFeedback: '已审核放行',
    queryRef: {
      version: 1,
      mode: 'detail',
      format: 'markdown',
      requestedIds: ['tcr-a'],
      matchedIds: ['tcr-a'],
      missingIds: [],
      total: 1
    }
  };
  const originalContentRef = originalResult.content;

  store.finishRecord(handle, { success: true, result: originalResult });
  assert.equal(originalResult.content, originalContentRef, 'original result must not be mutated');
  assert.ok(originalResult.record);

  const stored = store.getRecordById(handle.id);
  assert.equal(stored.hasMultimodal, false, 'pointer collapse must precede containsMultimodal');
  assert.deepEqual(Object.keys(stored.returnContent).sort(), ['MaidName', '__vcpApprovalFeedback', 'queryRef', 'timestamp']);
  assert.equal(stored.returnContent.__vcpApprovalFeedback, '已审核放行');

  // 无 queryRef 的 ToolCallRecordQuery 回执（如 timely_contact）原样落库
  const timedHandle = store.beginRecord({
    toolName: 'ToolCallRecordQuery',
    args: { maid: 'Nova', timely_contact: '2027-01-01-03:00' }
  });
  store.finishRecord(timedHandle, { success: true, result: { scheduled: true, message: '定时任务已排期' } });
  assert.deepEqual(store.getRecordById(timedHandle.id).returnContent, { scheduled: true, message: '定时任务已排期' });

  // 非 ToolCallRecordQuery 即使携带同名 queryRef 也不被吞掉正文
  const otherHandle = store.beginRecord({ toolName: 'OtherPlugin', args: { x: 1 } });
  store.finishRecord(otherHandle, {
    success: true,
    result: {
      payload: 'keep-me',
      queryRef: { version: 1, mode: 'list', format: 'json', requestedIds: [], matchedIds: ['tcr-a'], missingIds: [], total: 1 }
    }
  });
  assert.equal(store.getRecordById(otherHandle.id).returnContent.payload, 'keep-me');

  const db = new Database(dbPath, { readonly: true });
  const rawRow = db.prepare('SELECT return_content_json, has_multimodal FROM tool_call_records WHERE id = ?').get(handle.id);
  db.close();
  assert.equal(rawRow.has_multimodal, 0);
  assert.equal(rawRow.return_content_json.includes('很长的报告正文'), false);
  assert.equal(rawRow.return_content_json.includes('data:image/png'), false);
});

test('ToolCallRecordQuery emits queryRef on all branches, prevents self-pollution, and compensates pagination when top running self rows exist', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-branches-'));
  captureEnvAndCache(t, tmpDir);

  const { store, dbPath, configPath } = loadFreshStore(tmpDir);
  const env = {
    PROJECT_BASE_PATH: tmpDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: configPath
  };

  const hMail = store.beginRecord({ toolName: 'VCPClawMail', args: { maid: 'Nova', subject: '日报外发2027' } });
  store.finishRecord(hMail, { success: true, result: { ok: true, note: '日报外发2027' } });

  const hShell = store.beginRecord({ toolName: 'LinuxShellExecutor', args: { maid: 'Nova', command: 'echo ok' } });
  store.finishRecord(hShell, { success: true, result: { stdout: 'ok' } });

  const hSelfOlder = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { maid: 'Nova', search: 'older' } });
  store.finishRecord(hSelfOlder, {
    success: true,
    result: { queryRef: { version: 1, mode: 'list', format: 'markdown', requestedIds: [], matchedIds: [hShell.id], missingIds: [], total: 1 } }
  });

  const hSelfNewer = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { maid: 'Nova', search: '日报外发2027' } });
  store.finishRecord(hSelfNewer, {
    success: true,
    result: { queryRef: { version: 1, mode: 'list', format: 'markdown', requestedIds: [], matchedIds: [hMail.id], missingIds: [], total: 1 } }
  });

  // 顶部放置 2 条在途 running 自身记录（按 started_at_ms DESC 恒排在最前）
  const hSelfRunning1 = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { maid: 'Nova', search: '日报外发2027' } });
  const hSelfRunning2 = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { maid: 'Nova', search: 'concurrent' } });
  store.shutdown();

  // 显式调整 started_at_ms 保证排序完全确定（running2 > running1 > newer > older > shell > mail）
  const fixDb = new Database(dbPath);
  const baseMs = Date.now() - 10_000;
  const setTs = fixDb.prepare('UPDATE tool_call_records SET started_at_ms = ? WHERE id = ?');
  setTs.run(baseMs + 1, hMail.id);
  setTs.run(baseMs + 2, hShell.id);
  setTs.run(baseMs + 3, hSelfOlder.id);
  setTs.run(baseMs + 4, hSelfNewer.id);
  setTs.run(baseMs + 5, hSelfRunning1.id);
  setTs.run(baseMs + 6, hSelfRunning2.id);
  fixDb.close();

  // 1) 单条详情 markdown / json & 未找到
  const dMd = await runQueryPlugin({ id: hMail.id, detail: true }, env);
  assert.equal(dMd.code, 0);
  assert.equal(dMd.parsed.result.queryRef.mode, 'detail');
  assert.equal(dMd.parsed.result.queryRef.format, 'markdown');
  assert.deepEqual(dMd.parsed.result.queryRef.matchedIds, [hMail.id]);

  const dJson = await runQueryPlugin({ id: hMail.id, detail: true, format: 'json' }, env);
  assert.equal(dJson.code, 0);
  assert.equal(dJson.parsed.result.queryRef.mode, 'detail');
  assert.equal(dJson.parsed.result.queryRef.format, 'json');

  const dMiss = await runQueryPlugin({ id: 'tcr-nope', detail: true }, env);
  assert.equal(dMiss.code, 0);
  assert.deepEqual(dMiss.parsed.result.queryRef.matchedIds, []);
  assert.deepEqual(dMiss.parsed.result.queryRef.missingIds, ['tcr-nope']);

  // 2) 批量详情 markdown / json
  const bMd = await runQueryPlugin({ id: [hMail.id, 'tcr-miss', hShell.id], detail: true }, env);
  assert.equal(bMd.code, 0);
  assert.equal(bMd.parsed.result.queryRef.mode, 'batch_detail');
  assert.deepEqual(bMd.parsed.result.queryRef.matchedIds, [hMail.id, hShell.id]);
  assert.deepEqual(bMd.parsed.result.queryRef.missingIds, ['tcr-miss']);

  const bJson = await runQueryPlugin({ id: [hMail.id, hShell.id], detail: true, format: 'json' }, env);
  assert.equal(bJson.code, 0);
  assert.equal(bJson.parsed.result.queryRef.format, 'json');

  // 3) 默认列表排除 ToolCallRecordQuery（观澜查重不自命中），且不泄漏 excludeToolNames
  const listSearch = await runQueryPlugin({ search: '日报外发2027', format: 'json' }, env);
  assert.equal(listSearch.code, 0);
  assert.deepEqual(listSearch.parsed.result.queryRef.matchedIds, [hMail.id]);
  assert.equal(listSearch.parsed.result.total, 1);

  const listAllMd = await runQueryPlugin({ limit: 20 }, env);
  assert.equal(listAllMd.code, 0);
  assert.equal(listAllMd.parsed.result.records.some(r => r.toolName === 'ToolCallRecordQuery'), false);
  assert.equal(listAllMd.parsed.result.content[0].text.includes('excludeToolNames'), false);

  // 4) 4 个工具名别名显式查自身：顶部有 2 条 running 行时，limit=1 / offset=1 仍精确返回并算准 total！
  for (const alias of ['targetTool', 'toolName', 'tool_name', 'tool']) {
    const q1 = await runQueryPlugin({ [alias]: 'ToolCallRecordQuery', limit: 1, format: 'json' }, env);
    assert.equal(q1.code, 0, alias);
    assert.deepEqual(q1.parsed.result.queryRef.matchedIds, [hSelfNewer.id], `${alias} limit=1 must skip top running rows`);
    assert.equal(q1.parsed.result.total, 2, `${alias} total must exclude both running rows`);

    const q2 = await runQueryPlugin({ [alias]: 'ToolCallRecordQuery', limit: 1, offset: 1, format: 'json' }, env);
    assert.equal(q2.code, 0, alias);
    assert.deepEqual(q2.parsed.result.queryRef.matchedIds, [hSelfOlder.id], `${alias} offset=1 must align cleanly`);
    assert.equal(q2.parsed.result.total, 2);
  }

  // 5) 显式 status='running' 时保留在途行
  const qRunning = await runQueryPlugin({ toolName: 'ToolCallRecordQuery', status: 'running', format: 'json' }, env);
  assert.equal(qRunning.code, 0);
  assert.deepEqual(qRunning.parsed.result.queryRef.matchedIds, [hSelfRunning2.id, hSelfRunning1.id]);

  // 6) includeMetaTools=true：无 toolName 时放行已完成元工具并过滤在途 running；
  //    搭配其他 toolName 时不误扣无关的 running 自身行。
  const qMeta1 = await runQueryPlugin({ includeMetaTools: true, limit: 1, format: 'json' }, env);
  assert.equal(qMeta1.code, 0);
  assert.deepEqual(qMeta1.parsed.result.queryRef.matchedIds, [hSelfNewer.id]);
  assert.equal(qMeta1.parsed.result.total, 4);

  const qMetaOther = await runQueryPlugin({ includeMetaTools: true, toolName: 'VCPClawMail', format: 'json' }, env);
  assert.equal(qMetaOther.code, 0);
  assert.equal(qMetaOther.parsed.result.total, 1);
  assert.deepEqual(qMetaOther.parsed.result.queryRef.matchedIds, [hMail.id]);

  // 7) SQL LIKE 通配符（% / _）自查仍过滤顶部在途 running 行并算准 total
  const likeCases = [
    { args: { targetTool: '%ToolCallRecordQuery', limit: 1, format: 'json' }, expectedTotal: 2, expectedIds: [hSelfNewer.id] },
    { args: { includeMetaTools: true, targetTool: 'Tool%RecordQuery', limit: 1, format: 'json' }, expectedTotal: 2, expectedIds: [hSelfNewer.id] },
    { args: { includeMetaTools: true, targetTool: 'ToolCallRecord_uery', limit: 1, format: 'json' }, expectedTotal: 2, expectedIds: [hSelfNewer.id] },
    { args: { includeMetaTools: true, targetTool: '%Query%', limit: 2, format: 'json' }, expectedTotal: 2, expectedIds: [hSelfNewer.id, hSelfOlder.id] }
  ];
  for (const tc of likeCases) {
    const res = await runQueryPlugin(tc.args, env);
    assert.equal(res.code, 0, JSON.stringify(tc.args));
    assert.equal(res.parsed.result.total, tc.expectedTotal, JSON.stringify(tc.args));
    assert.deepEqual(res.parsed.result.queryRef.matchedIds, tc.expectedIds, JSON.stringify(tc.args));
  }
});

test('Unified getRecordById + HTTP read endpoint: head-tail truncation, formatting, multiline base64, no hidden caps, E2E pointer expansion, zero disk writes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-http-'));
  captureEnvAndCache(t, tmpDir);
  process.env.PROJECT_BASE_PATH = tmpDir;

  const { store, dbPath, configPath } = loadFreshStore(tmpDir, { listPayloadPreviewChars: 1200 });
  const env = {
    PROJECT_BASE_PATH: tmpDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: configPath
  };

  // 1) foldInlineBase64 卫生：共享非环引用不误标 [Circular]，Date/RegExp 原样保留，真环安全处理，多行/转义换行 base64 全折
  const shared = { note: 'hello' };
  const dateObj = new Date('2027-01-01T00:00:00.000Z');
  const regObj = /abc/i;
  const nonCircular = foldInlineBase64({ a: shared, b: shared, d: dateObj, r: regObj });
  assert.deepEqual(nonCircular.a, { note: 'hello' });
  assert.deepEqual(nonCircular.b, { note: 'hello' });
  assert.equal(nonCircular.d, dateObj);
  assert.equal(nonCircular.r, regObj);

  const circular = { name: 'root' };
  circular.self = circular;
  assert.equal(foldInlineBase64(circular).self, '[Circular]');

  const multiLineB64 = 'prefix data:image/png;base64,AAAABBBBCCCCDDDD\nEEEEFFFFGGGGHHHH\r\nIIIIJJJJKKKKLLLL suffix';
  assert.equal(foldInlineBase64(multiLineB64), 'prefix [已省略内联图片数据: image/png] suffix');
  const escapedNlB64 = 'prefix data:image/jpeg;base64,AAAABBBBCCCCDDDD\\nEEEEFFFFGGGGHHHH\\r\\nIIIIJJJJKKKKLLLL" end';
  assert.equal(foldInlineBase64(escapedNlB64), 'prefix [已省略内联图片数据: image/jpeg]" end');

  // 2) emoji 码点边界测试（returnContent / callContent / errorText）
  const hEmoji = store.beginRecord({ toolName: 'EmojiAll', args: { text: '🍀'.repeat(150) } });
  store.finishRecord(hEmoji, {
    success: false,
    result: '🍀'.repeat(150),
    error: '🍀'.repeat(150)
  });
  const cEmoji = store.getRecordById(hEmoji.id, { maxChars: 100 });
  assert.equal(cEmoji.truncated, true);
  for (const field of ['callContent', 'returnContent', 'errorText']) {
    assert.ok(Array.from(cEmoji[field]).length <= 100, `${field} exceeded 100 code points`);
    assert.equal(LONE_SURROGATE_RE.test(cEmoji[field]), false, `${field} split surrogate pair`);
    assert.match(cEmoji[field], /已省略中间 \d+ 字符/);
  }

  // 3) 层 1a（纯 JSON 字符串 + 切口落单反斜杠）与层 1b（MCP content text 壳）与 errorText 不反转义
  const rawShellStr = 'HEAD_LINE\n' + 'A\\'.repeat(80) + '\nTAIL_LINE\t"quoted"\\end';
  const hPlainStr = store.beginRecord({ toolName: 'ShellText', args: {} });
  store.finishRecord(hPlainStr, { success: false, result: rawShellStr, error: 'C:\\raw\\nerror_' + 'E'.repeat(200) });

  const hMcpText = store.beginRecord({ toolName: 'McpText', args: {} });
  store.finishRecord(hMcpText, {
    success: true,
    result: { content: [{ type: 'text', text: 'MCP_HEAD\n' + 'M'.repeat(400) + '\nMCP_TAIL\t"ok"' }] }
  });

  // 4) 层 2（复杂嵌套 JSON 对象/数组截断美化，且严格 <= maxChars）
  const nestedObj = {
    meta: { title: 'nested-demo', items: Array.from({ length: 40 }, (_, i) => ({ idx: i, val: `row-${i}-${'K'.repeat(12)}` })) },
    tailKey: 'TAIL_MARKER'
  };
  const hNested = store.beginRecord({ toolName: 'NestedJson', args: {} });
  store.finishRecord(hNested, { success: true, result: nestedObj });

  // 5) 25K 长文本 + 505K 超长文本 + 20 条 20K 大记录（验证无 8192/32000 暗帽）
  const longText = 'A'.repeat(25_000);
  const hLong = store.beginRecord({ toolName: 'LongTool', args: {} });
  store.finishRecord(hLong, { success: true, result: longText });

  const hHuge = store.beginRecord({ toolName: 'HugeTool', args: {} });
  store.finishRecord(hHuge, { success: true, result: 'Z'.repeat(505_000) });

  const big40k = 'B'.repeat(40_000);
  const hBig40k = store.beginRecord({ toolName: 'Big40k', args: {} });
  store.finishRecord(hBig40k, { success: true, result: big40k });

  const twentyIds = [];
  for (let i = 0; i < 20; i++) {
    const h = store.beginRecord({ toolName: 'Item20k', args: { i } });
    store.finishRecord(h, { success: true, result: `item-${i}-` + 'Q'.repeat(20_000) });
    twentyIds.push(h.id);
  }
  const extra5Ids = [];
  for (let i = 20; i < 25; i++) {
    const h = store.beginRecord({ toolName: 'Item20k', args: { i } });
    store.finishRecord(h, { success: true, result: `item-${i}` });
    extra5Ids.push(h.id);
  }
  const all25Ids = [...twentyIds, ...extra5Ids];

  // 6) 含内联多行 base64 的记录（has_multimodal=0）+ 切口短 base64 尾段
  const hInlineB64 = store.beginRecord({ toolName: 'InlineB64Tool', args: {} });
  store.finishRecord(hInlineB64, {
    success: true,
    result: { text: `前缀 ${PNG_1X1} 后缀` }
  });
  const hShortTailB64 = store.beginRecord({ toolName: 'TailB64', args: {} });
  store.finishRecord(hShortTailB64, {
    success: true,
    result: 'prefix data:image/jpeg;base64,ABCDEFGH1234567890' + 'W'.repeat(200)
  });

  // 7) 嵌套 ToolCallRecordQuery（单层不递归）
  const hInnerQuery = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: hLong.id, detail: true } });
  store.finishRecord(hInnerQuery, {
    success: true,
    result: { queryRef: { version: 1, mode: 'detail', format: 'markdown', requestedIds: [hLong.id], matchedIds: [hLong.id], missingIds: [], total: 1 } }
  });

  const hOuterQuery = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: [hInlineB64.id, hInnerQuery.id, 'tcr-deleted'], detail: true } });
  store.finishRecord(hOuterQuery, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'batch_detail',
        format: 'markdown',
        requestedIds: [hInlineB64.id, hInnerQuery.id, 'tcr-deleted'],
        matchedIds: [hInlineB64.id, hInnerQuery.id, 'tcr-deleted'],
        missingIds: [],
        total: 3
      }
    }
  });

  const hSingle40kQuery = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: hBig40k.id, detail: true } });
  store.finishRecord(hSingle40kQuery, {
    success: true,
    result: { queryRef: { version: 1, mode: 'detail', format: 'json', requestedIds: [hBig40k.id], matchedIds: [hBig40k.id], missingIds: [], total: 1 } }
  });

  const hTwentyQuery = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { limit: 20 } });
  store.finishRecord(hTwentyQuery, {
    success: true,
    result: { queryRef: { version: 1, mode: 'list', format: 'json', requestedIds: [], matchedIds: twentyIds, missingIds: [], total: 20, limit: 20, offset: 0 } }
  });

  const hMany25Query = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { limit: 25 } });
  store.finishRecord(hMany25Query, {
    success: true,
    result: { queryRef: { version: 1, mode: 'list', format: 'markdown', requestedIds: [], matchedIds: all25Ids, missingIds: [], total: 25, limit: 25, offset: 0 } }
  });

  // 8) 真实端到端：子进程 ToolCallRecordQuery 输出 -> finishRecord 自动收敛 -> HTTP 展开
  store.shutdown();
  const e2ePluginOut = await runQueryPlugin({ id: [hInlineB64.id, hLong.id], detail: true, format: 'json' }, env);
  assert.equal(e2ePluginOut.code, 0);
  store.initialize();
  const hE2E = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: [hInlineB64.id, hLong.id], detail: true, format: 'json' } });
  store.finishRecord(hE2E, { success: true, result: e2ePluginOut.parsed.result });
  const rawDb = new Database(dbPath, { readonly: true });
  const e2eRaw = rawDb.prepare('SELECT return_content_json FROM tool_call_records WHERE id = ?').get(hE2E.id);
  rawDb.close();
  assert.equal(e2eRaw.return_content_json.includes('iVBORw0KGgo'), false);
  assert.equal(e2eRaw.return_content_json.includes('A'.repeat(100)), false);

  await withAdminServer(store, async (baseUrl) => {
    // 端到端 HTTP 展开（传 maxChars=500000 & 兼容老 ?view=summary 静默忽略）
    const rE2E = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hE2E.id}?view=summary&maxChars=500000`)).json();
    assert.equal(rE2E.status, 'success');
    assert.equal(rE2E.record.truncated, false);
    assert.equal(rE2E.record.returnContent.expandedCount, 2);
    assert.match(rE2E.record.returnContent.expandedRecords[0].returnContent.text, /\[已省略内联图片数据: image\/png\]/);
    assert.equal(rE2E.record.returnContent.expandedRecords[1].returnContent, longText);

    // 未传 maxChars 或非法值 -> 保持全量返回，无 truncated 截断
    for (const q of ['', '?maxChars=0', '?maxChars=-10', '?maxChars=NaN', '?maxChars=Infinity', '?maxChars=abc']) {
      const rFull = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hLong.id}${q}`)).json();
      assert.equal(rFull.record.returnContent, longText, `query=${q}`);
      assert.equal(Object.hasOwn(rFull.record, 'truncated'), false, `query=${q}`);
    }

    // maxChars=9999999 安全硬封顶至 500000（严格 <= 500000）
    const rCap = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hHuge.id}?maxChars=9999999`)).json();
    assert.equal(rCap.record.truncated, true);
    assert.ok(rCap.record.returnContent.length <= 500_000);
    assert.match(rCap.record.returnContent, /已省略中间 \d+ 字符/);

    // 层 1a：纯 JSON 字符串剥壳反转义，且 errorText 保持字面量 \n 不被反转义
    const rPlain = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hPlainStr.id}?maxChars=100`)).json();
    assert.equal(rPlain.record.truncated, true);
    assert.ok(rPlain.record.returnContent.startsWith('HEAD_LINE\n'));
    assert.ok(rPlain.record.returnContent.endsWith('TAIL_LINE\t"quoted"\\end'));
    assert.ok(rPlain.record.returnContent.length <= 100);
    assert.ok(rPlain.record.errorText.startsWith('C:\\raw\\nerror_'));
    assert.ok(rPlain.record.errorText.length <= 100);

    // 层 1b：MCP content text 壳剥壳反转义
    const rMcp = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hMcpText.id}?maxChars=120`)).json();
    assert.equal(rMcp.record.truncated, true);
    assert.ok(rMcp.record.returnContent.startsWith('MCP_HEAD\n'));
    assert.ok(rMcp.record.returnContent.endsWith('MCP_TAIL\t"ok"'));
    assert.ok(rMcp.record.returnContent.length <= 120);

    // 层 2：嵌套 JSON 对象轻量美化，含换行与缩进、结尾花括号完整且严格 <= maxChars
    const rNested = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hNested.id}?maxChars=240`)).json();
    assert.equal(rNested.record.truncated, true);
    assert.ok(rNested.record.returnContent.includes('\n  "meta": {'));
    assert.ok(rNested.record.returnContent.includes('TAIL_MARKER'));
    assert.ok(rNested.record.returnContent.trimEnd().endsWith('}'));
    assert.ok(Array.from(rNested.record.returnContent).length <= 240);

    // 方案 C：含内联图片且 <= 32MB 时先去图再判长 -> 删完 <= 120 不再截断，保留完整文本
    const rTail = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hShortTailB64.id}?maxChars=120`)).json();
    assert.equal(rTail.record.truncated, false);
    assert.equal(rTail.record.sanitized, true);
    assert.equal(rTail.record.returnContent, 'prefix [已省略内联图片数据: image/jpeg]');

    // 单层不递归、deletedIds、严守顶层白名单
    const rOuter = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hOuterQuery.id}?maxChars=500000`)).json();
    for (const key of Object.keys(rOuter.record)) {
      assert.equal(ALLOWED_TOP_LEVEL_KEYS.has(key), true, `unexpected key: ${key}`);
    }
    assert.equal(rOuter.record.returnContent.expandedCount, 2);
    assert.deepEqual(rOuter.record.returnContent.deletedIds, ['tcr-deleted']);
    assert.equal(rOuter.record.returnContent.expandedRecords[1].returnContent.expandedRecords, undefined);

    // 无 8192 / 32000 暗帽：maxChars=500000 展开 1 条 40K 记录 -> 完整无截断！
    const r1 = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hSingle40kQuery.id}?maxChars=500000`)).json();
    assert.equal(r1.record.truncated, false);
    assert.equal(r1.record.returnContent.expandedRecords[0].returnContent, big40k);

    // 无 8192 / 32000 暗帽：maxChars=500000 展开 20 条 20K 记录 -> 每条分到 25K，20 条全部完整无截断！
    const r20 = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hTwentyQuery.id}?maxChars=500000`)).json();
    assert.equal(r20.record.truncated, false);
    assert.equal(r20.record.returnContent.expandedCount, 20);
    for (const child of r20.record.returnContent.expandedRecords) {
      assert.equal(child.truncated, false);
      assert.ok(child.returnContent.length > 20_000);
    }

    // 25 条封顶 20 条 + truncated 冒泡 + 小 maxChars 下仍能经 getQueryRefPointerById 展开
    const r25Tiny = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hMany25Query.id}?maxChars=100`)).json();
    assert.equal(r25Tiny.record.truncated, true);
    assert.equal(r25Tiny.record.returnContent.expandedCount, 20);
    assert.equal(r25Tiny.record.returnContent.truncatedCount, 5);
    assert.deepEqual(r25Tiny.record.returnContent.unexpandedIds, extra5Ids);

    // 全程 0 写盘
    assert.equal(fs.existsSync(path.join(tmpDir, 'image')), false);
  });
});

test('TimeGrain proactive-delivery passes excludeToolNames for ToolCallRecordQuery', () => {
  let capturedOptions = null;
  const fakeStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: (opts) => {
      capturedOptions = opts;
      return { status: 'success', records: [] };
    }
  };
  queryHostToolCallRecords(fakeStore, {
    agentId: 'Nova',
    sinceMs: Date.now() - 60_000,
    untilMs: Date.now()
  });
  assert.ok(capturedOptions);
  assert.deepEqual(capturedOptions.excludeToolNames, ['ToolCallRecordQuery']);
});

test('Adversarial base64 folding, Layer 1 surrogate symmetry, Layer 2 exact raw count, and quote/nesting edge cuts', () => {
  // 1) Base64 防误吞正文（padding 后立即终止、不跨空行、不吞英文标题/短语、short head 不跨换行）
  const padThenNext = 'data:image/png;base64,' + 'A'.repeat(40) + '==\nNext step: check server logs\nAll done';
  assert.equal(foldInlineBase64(padThenNext), '[已省略内联图片数据: image/png]\nNext step: check server logs\nAll done');

  const blankLineBreak = 'data:image/png;base64,' + 'A'.repeat(40) + '\r\n\r\nDone reading file';
  assert.equal(foldInlineBase64(blankLineBreak), '[已省略内联图片数据: image/png]\r\n\r\nDone reading file');

  const escapedNlProse = 'data:image/png;base64,' + 'A'.repeat(40) + '\\nhello\\nworld';
  assert.equal(foldInlineBase64(escapedNlProse), '[已省略内联图片数据: image/png]\\nhello\\nworld');

  const mimeWithCaption = 'data:image/png;base64,' + ('A'.repeat(76) + '\n').repeat(4) + 'Caption: a cute cat';
  assert.equal(foldInlineBase64(mimeWithCaption), '[已省略内联图片数据: image/png]\nCaption: a cute cat');

  const jsonItemAfterPad = '{ "url": "data:image/png;base64,' + 'A'.repeat(40) + '==\nItem description 0" }';
  assert.equal(foldInlineBase64(jsonItemAfterPad), '{ "url": "[已省略内联图片数据: image/png]\nItem description 0" }');

  const shortHeadNl = 'prefix data:image/png;base64,iVBORw0KGgo\nNextLineAfterImage';
  assert.equal(foldInlineBase64(shortHeadNl), shortHeadNl);

  // 2) 方案 C 端到端测试：含图记录（<= 32MB）先完整去图再判长；多图、大小写头、超 32MB 保护
  const schemeCTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-schemec-'));
  const savedDb = process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
  const savedCfg = process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
  const storeResolved = require.resolve(STORE_PATH);
  const savedStoreCache = require.cache[storeResolved];
  try {
    const { store: scStore, dbPath: scDbPath } = loadFreshStore(schemeCTmp);

    // 2a) 5.5MB PNG JSON + 短文本：maxChars=500000 和 400 下均完整保留正文且 truncated=false
    const bigPngObj = {
      image: 'data:image/png;base64,' + 'iVBORw0KGgo'.repeat(500_000) + '==',
      next: 'hello\nNext step'
    };
    const hBigPng = scStore.beginRecord({ toolName: 'BigPngTool', args: {} });
    scStore.finishRecord(hBigPng, { success: true, result: bigPngObj });
    for (const cap of [400, 500_000]) {
      const rec = scStore.getRecordById(hBigPng.id, { maxChars: cap });
      assert.equal(rec.truncated, false, `cap=${cap}`);
      assert.equal(rec.sanitized, true, `cap=${cap}`);
      assert.deepEqual(rec.returnContent, {
        image: '[已省略内联图片数据: image/png]',
        next: 'hello\nNext step'
      });
    }

    // 2b) 5.5MB 图 + 600KB 正文：先去图再切片，clean 正文 > 500K 才截断，且头尾均无 base64
    const hImgAndHugeText = scStore.beginRecord({ toolName: 'ImgHugeTextTool', args: {} });
    scStore.finishRecord(hImgAndHugeText, {
      success: true,
      result: {
        headNote: 'HEAD_START',
        img: 'data:image/png;base64,' + 'iVBORw0KGgo'.repeat(500_000) + '==',
        body: 'X'.repeat(600_000),
        tailNote: 'TAIL_END'
      }
    });
    const recImgHuge = scStore.getRecordById(hImgAndHugeText.id, { maxChars: 500_000 });
    assert.equal(recImgHuge.truncated, true);
    assert.equal(recImgHuge.sanitized, true);
    assert.ok(countCodePoints(recImgHuge.returnContent) <= 500_000);
    assert.ok(recImgHuge.returnContent.includes('[已省略内联图片数据: image/png]'));
    assert.ok(recImgHuge.returnContent.includes('HEAD_START'));
    assert.ok(recImgHuge.returnContent.includes('TAIL_END'));
    assert.equal(recImgHuge.returnContent.includes('iVBORw0KGgoiVBORw0KGgo'), false);

    // 2c) 单条多图（3 张图含大写头与多行 MIME Base64）-> 一遍线性全折，正文完整保留
    const mimeB64 = ('A'.repeat(76) + '\n').repeat(100) + 'B'.repeat(76) + '==';
    const hMultiImg = scStore.beginRecord({ toolName: 'MultiImgTool', args: {} });
    scStore.finishRecord(hMultiImg, {
      success: true,
      result: {
        imgs: [
          'data:image/png;base64,' + 'P'.repeat(20_000) + '==',
          'DATA:IMAGE/WEBP;BASE64,' + 'W'.repeat(20_000) + '==',
          'data:image/jpeg;base64,' + mimeB64
        ],
        summary: 'all images stripped'
      }
    });
    const recMulti = scStore.getRecordById(hMultiImg.id, { maxChars: 1000 });
    assert.equal(recMulti.truncated, false);
    assert.equal(recMulti.sanitized, true);
    assert.deepEqual(recMulti.returnContent, {
      imgs: [
        '[已省略内联图片数据: image/png]',
        '[已省略内联图片数据: IMAGE/WEBP]',
        '[已省略内联图片数据: image/jpeg]'
      ],
      summary: 'all images stripped'
    });

    // 2d) 展开子记录含大图 + 短文本 -> 子与父均 truncated=false, sanitized=true
    const hChildImg = scStore.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: hBigPng.id } });
    scStore.finishRecord(hChildImg, {
      success: true,
      result: {
        queryRef: { version: 1, mode: 'detail', format: 'json', requestedIds: [hBigPng.id], matchedIds: [hBigPng.id], missingIds: [], total: 1 }
      }
    });
    const { hydrateRecordForRead } = require('../modules/toolCallRecordQueryRef');
    const hydrated = hydrateRecordForRead(scStore.getRecordById(hChildImg.id, { maxChars: 500_000 }), { maxChars: 500_000, store: scStore });
    assert.equal(hydrated.truncated, false);
    assert.equal(hydrated.sanitized, true);
    assert.deepEqual(hydrated.returnContent.expandedRecords[0].returnContent, {
      image: '[已省略内联图片数据: image/png]',
      next: 'hello\nNext step'
    });

    // 2e) > 32MB 保护边界：直接向临时 SQLite 写入 33MB 含图行与 33MB 纯文本行，
    // 以及：仅含 'data:image/' 不含 ';base64,' 文档、15M 中文含图（UTF-8 > 32MB）、error_text 裸 \0 + 33MB 图片。
    scStore.shutdown();
    const rawDb = new Database(scDbPath);
    const overLen = MAX_INLINE_IMAGE_READ_CHARS + 1024;
    const hugeImgId = 'tcr-huge-img-33m';
    const hugeTxtId = 'tcr-huge-txt-33m';
    const docOnlyPrefixId = 'tcr-doc-only-prefix';
    const hugeZhImgId = 'tcr-huge-zh-img-45m-bytes';
    const nulHugeErrId = 'tcr-nul-huge-err-33m';
    const insertStmt = rawDb.prepare(`
      INSERT INTO tool_call_records
        (id, tool_name, started_at, started_at_ms, status, success, call_content_json, return_content_json, error_text, has_multimodal)
      VALUES (?, ?, '2027-01-01T00:00:00.000Z', ?, 'success', 1, '{}', ?, ?, 0)
    `);
    insertStmt.run(hugeImgId, 'MonsterImg', Date.now(), `"data:image/png;base64,${'A'.repeat(overLen)}"`, null);
    insertStmt.run(hugeTxtId, 'MonsterTxt', Date.now(), `"${'T'.repeat(overLen)}"`, null);
    insertStmt.run(docOnlyPrefixId, 'DocOnly', Date.now(), `"doc mentions data:image/ png syntax without payload ${'D'.repeat(2000)}"`, null);
    insertStmt.run(hugeZhImgId, 'HugeZhImg', Date.now(), `"${'中'.repeat(11 * 1024 * 1024)}data:image/png;base64,${'A'.repeat(100)}=="`, null);
    insertStmt.run(nulHugeErrId, 'NulHugeErr', Date.now(), '{}', `abc\0data:image/png;base64,${'A'.repeat(overLen)}==`);
    rawDb.close();

    scStore.initialize();
    const recMonsterImg = scStore.getRecordById(hugeImgId, { maxChars: 500_000 });
    assert.equal(recMonsterImg.truncated, true);
    assert.equal(recMonsterImg.sanitized, true);
    assert.match(recMonsterImg.returnContent, /体积过大（约 32\.0 MB）且含内联图片/);

    const recMonsterImgTiny = scStore.getRecordById(hugeImgId, { maxChars: 10 });
    assert.equal(recMonsterImgTiny.truncated, true);
    assert.equal(recMonsterImgTiny.sanitized, true);
    assert.ok(countCodePoints(recMonsterImgTiny.returnContent) <= 10);

    const recMonsterTxt = scStore.getRecordById(hugeTxtId, { maxChars: 500 });
    assert.equal(recMonsterTxt.truncated, true);
    assert.equal(recMonsterTxt.sanitized, undefined);
    assert.doesNotMatch(recMonsterTxt.returnContent, /含内联图片/);
    assert.ok(countCodePoints(recMonsterTxt.returnContent) <= 500);

    const recDocOnly = scStore.getRecordById(docOnlyPrefixId, { maxChars: 500 });
    assert.equal(recDocOnly.truncated, true);
    assert.equal(recDocOnly.sanitized, undefined);
    assert.ok(recDocOnly.returnContent.includes('data:image/'));

    const recHugeZhImg = scStore.getRecordById(hugeZhImgId, { maxChars: 500_000 });
    assert.equal(recHugeZhImg.truncated, true);
    assert.equal(recHugeZhImg.sanitized, true);
    assert.match(recHugeZhImg.returnContent, /体积过大（约 33\.0 MB）且含内联图片/);

    const recNulHugeErr = scStore.getRecordById(nulHugeErrId, { maxChars: 500_000 });
    assert.equal(recNulHugeErr.truncated, true);
    assert.equal(recNulHugeErr.sanitized, undefined);
    assert.match(recNulHugeErr.errorText, /体积过大（约 32\.0 MB），为保护内存已跳过完整展开/);

    scStore.shutdown();
  } finally {
    if (savedStoreCache) require.cache[storeResolved] = savedStoreCache;
    else delete require.cache[storeResolved];
    if (savedDb === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = savedDb;
    if (savedCfg === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = savedCfg;
    fs.rmSync(schemeCTmp, { recursive: true, force: true });
  }

  // head 发生 base64 折叠后不再与 tail 紧邻，即使 omitted=0 也不应误传 initialEscaped
  const foldedHeadEsc = '{"img":"data:image/png;base64,' + 'A'.repeat(40) + '==","x":"abc\\';
  const foldedTailEsc = '","b":1}';
  const outFoldedEsc = formatTruncatedField(foldedHeadEsc, foldedTailEsc, {
    totalLen: foldedHeadEsc.length + foldedTailEsc.length,
    maxChars: 200,
    budget: { mode: 'head_tail', head: foldedHeadEsc.length, tail: foldedTailEsc.length, marker: '\n...[已省略中间 0 字符]...\n', omitted: 0 },
    isJson: true
  });
  assert.ok(outFoldedEsc.includes(',\n  "b": 1'));

  // 3) 层 1 对称清理残缺 \uD83C\uDF4 与孤立低代理 \uDF40
  const l1Out = formatTruncatedField('"hello\\uD83C\\uDF4', '\\uDF40 world"', {
    totalLen: 50,
    maxChars: 80,
    budget: { mode: 'head_tail', head: 17, tail: 12, marker: '\n...[已省略中间 10 字符]...\n', omitted: 10 },
    isJson: true
  });
  assert.equal(LONE_SURROGATE_RE.test(l1Out), false);
  assert.equal(l1Out.includes('\\uD83C'), false);
  assert.equal(l1Out.toLowerCase().includes('df40'), false);
  assert.equal(l1Out, 'hello\n...[已省略中间 10 字符]...\n world');

  // 4) 层 2 紧凑 JSON 与 [[1,2],[3,4]] 剧烈膨胀时：totalLen <= maxChars 且省略原文字数严格精确
  const rawCompactArr = JSON.stringify(Array.from({ length: 100 }, () => [[1, 2], [3, 4]]));
  for (const cap of [80, 120, 200, 300, 500]) {
    const bgt = planHeadTailBudget(rawCompactArr.length, cap);
    const out = formatTruncatedField(
      rawCompactArr.slice(0, bgt.head),
      rawCompactArr.slice(rawCompactArr.length - bgt.tail),
      { totalLen: rawCompactArr.length, maxChars: cap, budget: bgt, isJson: true }
    );
    assert.ok(countCodePoints(out) <= cap);
    const parts = out.split(/\n\.\.\.\[已省略中间 (\d+) 字符\]\.\.\.\n/);
    assert.equal(parts.length, 3);
    const visibleRaw = (parts[0] + parts[2]).replace(/\s+/g, '').length;
    const omitted = Number(parts[1]);
    assert.equal(visibleRaw + omitted, rawCompactArr.length, `cap=${cap}: ${visibleRaw} + ${omitted} !== ${rawCompactArr.length}`);
  }

  // 5) 层 2 引号转义切口（\"、\\"、\\\"）、键名中间、冒号前后、tail 深度下探 }, {
  const splitEsc = '{"a":"hi\\"there","b":1}';
  const i1 = splitEsc.indexOf('\\"') + 1;
  const o1 = formatTruncatedField(splitEsc.slice(0, i1), splitEsc.slice(i1), {
    totalLen: splitEsc.length, maxChars: 200,
    budget: { mode: 'head_tail', head: i1, tail: splitEsc.length - i1, marker: '\n...[已省略中间 0 字符]...\n', omitted: 0 },
    isJson: true
  });
  assert.ok(o1.includes('"b": 1'));
  assert.equal(o1.includes('\n  "there"'), false);

  const splitEven = '{"p":"C:\\\\","b":1}';
  const i2 = splitEven.indexOf('\\\\"') + 2;
  const o2 = formatTruncatedField(splitEven.slice(0, i2), splitEven.slice(i2), {
    totalLen: splitEven.length, maxChars: 200,
    budget: { mode: 'head_tail', head: i2, tail: splitEven.length - i2, marker: '\n...[已省略中间 0 字符]...\n', omitted: 0 },
    isJson: true
  });
  assert.ok(o2.includes(',\n  "b": 1'));

  const splitTriple = '{"p":"C:\\\\\\"end","b":1}';
  const i3 = splitTriple.indexOf('\\\\\\"') + 3;
  const o3 = formatTruncatedField(splitTriple.slice(0, i3), splitTriple.slice(i3), {
    totalLen: splitTriple.length, maxChars: 200,
    budget: { mode: 'head_tail', head: i3, tail: splitTriple.length - i3, marker: '\n...[已省略中间 0 字符]...\n', omitted: 0 },
    isJson: true
  });
  assert.ok(o3.includes('"end"'));
  assert.ok(o3.includes(',\n  "b": 1'));

  const tailDip = formatTruncatedField('[{"x":1', '},{"a":1}]', {
    totalLen: 50, maxChars: 200,
    budget: { mode: 'head_tail', head: 7, tail: 10, marker: '\n...[已省略中间 33 字符]...\n', omitted: 33 },
    isJson: true
  });
  assert.ok(tailDip.includes('  },\n  {\n    "a": 1\n  }\n]'));
  assert.equal(tailDip.includes('...\n\n  },'), false);

  const keyCut = formatTruncatedField('{"longKey', 'Name":"val","k2":2}', {
    totalLen: 50, maxChars: 200,
    budget: { mode: 'head_tail', head: 9, tail: 19, marker: '\n...[已省略中间 22 字符]...\n', omitted: 22 },
    isJson: true
  });
  assert.ok(keyCut.includes('"val"'));
  assert.ok(keyCut.includes('"k2": 2'));

  // 6) 5 层与 >16 层嵌套（缩进封顶 16 层）+ emoji 代理对在极小 maxChars=80/120 下安全
  let deep = { leaf: '🍀'.repeat(40) };
  for (let i = 0; i < 20; i++) deep = { ['lvl' + i]: [deep] };
  const deepStr = JSON.stringify(deep);
  for (const cap of [80, 120, 300]) {
    const bgt = planHeadTailBudget(countCodePoints(deepStr), cap);
    const out = formatTruncatedField(
      sliceByCodePoints(deepStr, bgt.head).text,
      sliceLastCodePoints(deepStr, bgt.tail),
      { totalLen: countCodePoints(deepStr), maxChars: cap, budget: bgt, isJson: true }
    );
    assert.ok(countCodePoints(out) <= cap);
    assert.equal(LONE_SURROGATE_RE.test(out), false);
    assert.equal(out.includes('  '.repeat(17)), false);
  }

  // skipBase64Fold: true 时不再重复折叠 head/tail 中的 data:image/ 片段
  const skipB64Head = `"data:image/png;base64,${'A'.repeat(40)}==`;
  const skipB64Tail = 'tail"';
  const skipMeta = { sanitized: false };
  const skipOut = formatTruncatedField(skipB64Head, skipB64Tail, {
    totalLen: skipB64Head.length + skipB64Tail.length + 10,
    maxChars: 200,
    budget: { mode: 'head_tail', head: skipB64Head.length, tail: skipB64Tail.length, marker: '\n...[已省略中间 10 字符]...\n', omitted: 10 },
    isJson: true,
    meta: skipMeta,
    skipBase64Fold: true
  });
  assert.equal(skipMeta.sanitized, false);
  assert.ok(skipOut.includes('data:image/png;base64,'));

  // 7) 线性性能（零 ReDoS）
  const t0 = Date.now();
  foldInlineBase64('data:image/png;base64,'.repeat(1000));
  foldInlineBase64('data:image/png;base64,' + 'ABCD\n'.repeat(6000));
  assert.ok(Date.now() - t0 < 150);
});

test('getRecordById returns null instead of throwing when record is deleted between two-stage PK queries', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-race-'));
  captureEnvAndCache(t, tmpDir);
  const { store, dbPath } = loadFreshStore(tmpDir);

  const h = store.beginRecord({ toolName: 'RaceTool', args: { k: 'v' } });
  store.finishRecord(h, { success: true, result: { data: 'X'.repeat(500) } });

  const origPrepare = Database.prototype.prepare;
  let metaQuerySeen = false;
  Database.prototype.prepare = function patchedPrepare(sql, ...rest) {
    const stmt = origPrepare.call(this, sql, ...rest);
    if (!metaQuerySeen && typeof sql === 'string' && sql.includes('length(call_content_json)')) {
      metaQuerySeen = true;
      const origGet = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        const meta = origGet(...args);
        if (meta && meta.id === h.id) {
          origPrepare.call(this, 'DELETE FROM tool_call_records WHERE id = ?').run(h.id);
        }
        return meta;
      };
    }
    return stmt;
  };

  try {
    await withAdminServer(store, async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/admin_api/tool-call-records/${h.id}?maxChars=100`);
      assert.equal(resp.status, 404);
      const body = await resp.json();
      assert.equal(body.status, 'error');
    });
  } finally {
    Database.prototype.prepare = origPrepare;
  }
  assert.equal(metaQuerySeen, true);
  assert.ok(fs.existsSync(dbPath));
});

test('formatTruncatedField strictly caps non-layer-2 outputs at maxChars when base64 folds or budget is tiny', () => {
  // 1) !isJson: 展开后触发 clampHeadTailToMaxChars 仍严格 <= maxChars 且不劈碎代理对
  {
    const head = 'hello 🍀 data:image/png;base64,' + 'A'.repeat(32) + '==';
    const tail = ' world ' + 'B'.repeat(20);
    const bgt = { mode: 'head_tail', head: countCodePoints(head), tail: countCodePoints(tail), marker: '\n...[已省略中间 120 字符]...\n', omitted: 120 };
    const cap = countCodePoints(bgt.marker) + 12;
    const out = formatTruncatedField(head, tail, { totalLen: 300, maxChars: cap, budget: bgt, isJson: false });
    assert.ok(countCodePoints(out) <= cap, `!isJson exceeded cap: ${countCodePoints(out)} > ${cap} (${out})`);
    assert.equal(LONE_SURROGATE_RE.test(out), false);
    assert.match(out, /已省略中间 120 字符/);
  }

  // 2) 层 1a：纯 JSON 字符串内 svg+xml 展开且收紧预算
  {
    const head = '"prefix data:image/svg+xml;base64,' + 'A'.repeat(32) + '==';
    const tail = ' suffix"';
    const bgt = { mode: 'head_tail', head: countCodePoints(head), tail: countCodePoints(tail), marker: '\n...[已省略中间 120 字符]...\n', omitted: 120 };
    const cap = countCodePoints(bgt.marker) + 10;
    const out = formatTruncatedField(head, tail, { totalLen: 300, maxChars: cap, budget: bgt, isJson: true });
    assert.ok(countCodePoints(out) <= cap, `layer 1a exceeded cap: ${countCodePoints(out)} > ${cap} (${out})`);
    assert.equal(LONE_SURROGATE_RE.test(out), false);
    assert.match(out, /已省略中间 120 字符/);
  }

  // 3) 层 1b：MCP text wrapper 内 svg+xml 展开且收紧预算
  {
    const head = '{"content":[{"type":"text","text":"data:image/svg+xml;base64,' + 'A'.repeat(32) + '==';
    const tail = ' end"}]}';
    const bgt = { mode: 'head_tail', head: countCodePoints(head), tail: countCodePoints(tail), marker: '\n...[已省略中间 50 字符]...\n', omitted: 50 };
    const cap = countCodePoints(bgt.marker) + 10;
    const out = formatTruncatedField(head, tail, { totalLen: 200, maxChars: cap, budget: bgt, isJson: true });
    assert.ok(countCodePoints(out) <= cap, `layer 1b exceeded cap: ${countCodePoints(out)} > ${cap}`);
    assert.equal(LONE_SURROGATE_RE.test(out), false);
    assert.match(out, /已省略中间 50 字符/);
  }

  // 4) 极端小 cap <= markerLen（available === 0）降级仍不超 cap 且不劈碎代理对
  {
    const head = '🍀🍀🍀data:image/png;base64,' + 'A'.repeat(32) + '==';
    const tail = 'tail🍀';
    const bgt = { mode: 'head_tail', head: countCodePoints(head), tail: countCodePoints(tail), marker: '\n...[已省略中间 99 字符]...\n', omitted: 99 };
    const cap = 5;
    const out = formatTruncatedField(head, tail, { totalLen: 200, maxChars: cap, budget: bgt, isJson: false });
    assert.ok(countCodePoints(out) <= cap);
    assert.equal(LONE_SURROGATE_RE.test(out), false);
  }
});

test('sanitized:true propagates for folded records/children and error_text with NUL stays within maxChars', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-san-nul-'));
  captureEnvAndCache(t, tmpDir);
  const { store, dbPath } = loadFreshStore(tmpDir, {
    enabled: true,
    maxQueryLimit: 10,
    defaultQueryLimit: 5,
    listPayloadPreviewChars: 1200,
    excludeTools: []
  });
  const routerFactory = require(ROUTER_PATH);

  const app = express();
  app.use('/admin_api', routerFactory());
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1) 普通无图片记录：不应标 sanitized
  const hClean = store.beginRecord({ toolName: 'CleanTool', callContent: { q: 'hi' } });
  store.finishRecord(hClean, { success: true, result: { text: 'plain' } });
  const rClean = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hClean.id}?maxChars=500000`)).json();
  assert.equal(rClean.record.sanitized, undefined);
  assert.equal(rClean.record.truncated, false);

  // 2) 存量未外置内联 base64 图片记录（直接注入旧库原始 JSON）：应标 sanitized: true
  const legacyImgId = 'tcr-legacy-inline-img';
  const legacyBigImgId = 'tcr-legacy-inline-big-img';
  const bigImg = `data:image/png;base64,${'iVBORw0KGgo'.repeat(400)}`;
  const rawDb = new Database(dbPath);
  const insertLegacy = rawDb.prepare(`
    INSERT INTO tool_call_records
      (id, tool_name, started_at, started_at_ms, status, success, call_content_json, return_content_json, error_text, has_multimodal)
    VALUES (?, ?, '2027-01-01T00:00:00.000Z', ?, 'success', 1, '{}', ?, NULL, 1)
  `);
  insertLegacy.run(legacyImgId, 'ImgTool', Date.now(), JSON.stringify({ img: PNG_1X1 }));
  insertLegacy.run(legacyBigImgId, 'BigImgTool', Date.now(), JSON.stringify({ img: bigImg }));
  rawDb.close();
  const hImg = { id: legacyImgId };
  const hBigImg = { id: legacyBigImgId };

  const rImg = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hImg.id}?maxChars=500000`)).json();
  assert.equal(rImg.record.sanitized, true);
  assert.equal(rImg.record.truncated, false);
  assert.equal(rImg.record.returnContent.img, '[已省略内联图片数据: image/png]');

  // 3) 方案 C：存量含图记录 <= 32MB 先去图再判长 -> 删完 <= 200 不再截断且标 sanitized: true
  const directBig = store.getRecordById(hBigImg.id, { maxChars: 200 });
  assert.equal(directBig.truncated, false);
  assert.equal(directBig.sanitized, true);
  assert.equal(directBig.returnContent.img, '[已省略内联图片数据: image/png]');
  const rBigImg = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hBigImg.id}?maxChars=200`)).json();
  assert.equal(rBigImg.record.truncated, false);
  assert.equal(rBigImg.record.sanitized, true);

  // 4) ToolCallRecordQuery 父记录本身无图，但展开子记录含图 -> 父记录透传 sanitized: true
  const hQueryImg = store.beginRecord({ toolName: 'ToolCallRecordQuery', callContent: { id: hImg.id } });
  store.finishRecord(hQueryImg, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'detail',
        format: 'json',
        requestedIds: [hImg.id],
        matchedIds: [hImg.id],
        missingIds: [],
        total: 1
      }
    }
  });
  const rQueryImg = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hQueryImg.id}?maxChars=500000`)).json();
  assert.equal(rQueryImg.record.sanitized, true);
  assert.equal(rQueryImg.record.returnContent.expandedRecords[0].sanitized, true);

  // 5) ToolCallRecordQuery 展开干净子记录 -> 不标 sanitized
  const hQueryClean = store.beginRecord({ toolName: 'ToolCallRecordQuery', callContent: { id: hClean.id } });
  store.finishRecord(hQueryClean, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'detail',
        format: 'json',
        requestedIds: [hClean.id],
        matchedIds: [hClean.id],
        missingIds: [],
        total: 1
      }
    }
  });
  const rQueryClean = await (await fetch(`${baseUrl}/admin_api/tool-call-records/${hQueryClean.id}?maxChars=500000`)).json();
  assert.equal(rQueryClean.record.sanitized, undefined);

  // 6) error_text 含裸 \0 绕过 SQLite length() -> 仍先去图再按 maxChars 头尾截断
  const nulErr = `err\0${'X'.repeat(500)}🍀END`;
  const hNul = store.beginRecord({ toolName: 'NulErrTool', callContent: { a: 1 } });
  store.finishRecord(hNul, { success: false, error: nulErr });
  const rNul = store.getRecordById(hNul.id, { maxChars: 120 });
  assert.equal(rNul.truncated, true);
  assert.ok(countCodePoints(rNul.errorText) <= 120, `errorText exceeded 120: ${countCodePoints(rNul.errorText)}`);
  assert.equal(LONE_SURROGATE_RE.test(rNul.errorText), false);
  assert.match(rNul.errorText, /^err\0/);
  assert.match(rNul.errorText, /已省略中间/);
  assert.match(rNul.errorText, /🍀END$/);
  // 方案 C：带 base64 且去图后 <= cap -> 完整保留错误文本，truncated=false, sanitized=true
  const nulErrB64 = `err\0${bigImg}== END`;
  const hNulB64 = store.beginRecord({ toolName: 'NulErrB64Tool', callContent: { a: 1 } });
  store.finishRecord(hNulB64, { success: false, error: nulErrB64 });
  const rNulB64 = store.getRecordById(hNulB64.id, { maxChars: 160 });
  assert.equal(rNulB64.truncated, false);
  assert.equal(rNulB64.sanitized, true);
  assert.equal(rNulB64.errorText, 'err\0[已省略内联图片数据: image/png] END');
  // 带 base64 且去图后仍 > cap -> truncated=true, sanitized=true, <= cap
  const nulErrB64Long = `err\0${bigImg}== ${'E'.repeat(400)}END`;
  const hNulB64Long = store.beginRecord({ toolName: 'NulErrB64LongTool', callContent: { a: 1 } });
  store.finishRecord(hNulB64Long, { success: false, error: nulErrB64Long });
  const rNulB64Long = store.getRecordById(hNulB64Long.id, { maxChars: 160 });
  assert.equal(rNulB64Long.truncated, true);
  assert.equal(rNulB64Long.sanitized, true);
  assert.ok(countCodePoints(rNulB64Long.errorText) <= 160);
  assert.ok(rNulB64Long.errorText.includes('[已省略内联图片数据: image/png]'));
  // 确认 tmpDir 已由 captureEnvAndCache 注册清理
  assert.ok(fs.existsSync(tmpDir));
});

test('layer 1b unwraps real LinuxShellExecutor/FileOperator envelopes while keeping structured JSON in layer 2', () => {
  // 1) LinuxShellExecutor success 外壳（含 status、hosts、invalidHosts、commandCount、MaidName、timestamp）
  const shellBody = '<local> [exit: 0, 194ms]:\n```\nline1 "quoted"\n' + 'A'.repeat(400) + '\n```\nLAST_LINE';
  const shellRaw = JSON.stringify({
    status: 'success',
    content: [{ type: 'text', text: shellBody }],
    hosts: ['local'],
    invalidHosts: [],
    commandCount: 1,
    MaidName: 'Nova',
    timestamp: '2027-01-01T21:00:00.000+08:00'
  });
  const shellCap = 360;
  const shellBgt = planHeadTailBudget(countCodePoints(shellRaw), shellCap);
  const shellOut = formatTruncatedField(
    sliceByCodePoints(shellRaw, shellBgt.head).text,
    sliceLastCodePoints(shellRaw, shellBgt.tail),
    { totalLen: countCodePoints(shellRaw), maxChars: shellCap, budget: shellBgt, isJson: true }
  );
  assert.ok(countCodePoints(shellOut) <= shellCap);
  assert.equal(shellOut.startsWith('{"status"'), false, `should unwrap shell wrapper: ${shellOut}`);
  assert.ok(shellOut.includes('line1 "quoted"\n'), `should unescape newline and quote: ${shellOut}`);
  assert.equal(shellOut.includes('\\n'), false);
  assert.equal(shellOut.includes('\\"'), false);
  assert.ok(shellOut.endsWith('LAST_LINE'), `should strip trailing hosts/MaidName/timestamp: ${shellOut}`);

  // 2) LinuxShellExecutor running_detached 外壳（含 taskId）
  const detachedRaw = JSON.stringify({
    status: 'running_detached',
    content: [{ type: 'text', text: 'detached line 1\n' + 'D'.repeat(400) + '\ndetached end' }],
    taskId: 'task-12345',
    MaidName: 'Nova',
    timestamp: '2027-01-01T21:00:00.000+08:00'
  });
  const detachedBgt = planHeadTailBudget(countCodePoints(detachedRaw), 320);
  const detachedOut = formatTruncatedField(
    sliceByCodePoints(detachedRaw, detachedBgt.head).text,
    sliceLastCodePoints(detachedRaw, detachedBgt.tail),
    { totalLen: countCodePoints(detachedRaw), maxChars: 320, budget: detachedBgt, isJson: true }
  );
  assert.ok(detachedOut.startsWith('detached line 1\n'));
  assert.ok(detachedOut.endsWith('detached end'));

  // 3) FileOperator 双 text 块 + 嵌套 details 外壳（包含 fake escaped `"}]` 正文）
  const fileRaw = JSON.stringify({
    content: [
      { type: 'text', text: "已读取文件 'rp_diag_3.txt' (6.27 MB)。" },
      { type: 'text', text: '=== head ===\n' + 'F'.repeat(800) + '\nfake "}] end\nTAIL_OK' }
    ],
    details: {
      size: 6579576,
      fileName: 'rp_diag_3.txt',
      detectedEncoding: { encoding: 'utf-8', bom: false, confidence: 'fallback' },
      lines: { requested: '1-350', start: 1, end: 350 }
    },
    MaidName: 'Nova',
    timestamp: '2026-12-30T21:00:48.997+08:00'
  });
  const fileCap = 680;
  const fileBgt = planHeadTailBudget(countCodePoints(fileRaw), fileCap);
  const fileOut = formatTruncatedField(
    sliceByCodePoints(fileRaw, fileBgt.head).text,
    sliceLastCodePoints(fileRaw, fileBgt.tail),
    { totalLen: countCodePoints(fileRaw), maxChars: fileCap, budget: fileBgt, isJson: true }
  );
  assert.ok(countCodePoints(fileOut) <= fileCap);
  assert.ok(fileOut.startsWith("已读取文件 'rp_diag_3.txt' (6.27 MB)。\n=== head ===\n"), `should merge leading text block: ${fileOut}`);
  assert.ok(fileOut.endsWith('fake "}] end\nTAIL_OK'), `should preserve escaped fake closer and strip details: ${fileOut}`);
  assert.equal(fileOut.includes('"details"'), false);

  // 4) CodeSearcher 结构化数组 -> 仍走层 2 缩进 JSON
  const searchRaw = JSON.stringify({
    content: [{ file_path: 'a/b.js', matches: ['line 1\n' + 'S'.repeat(200), 'line 2'] }],
    MaidName: 'Nova',
    timestamp: '2026-12-30T21:00:48.997+08:00'
  });
  const searchBgt = planHeadTailBudget(countCodePoints(searchRaw), 220);
  const searchOut = formatTruncatedField(
    sliceByCodePoints(searchRaw, searchBgt.head).text,
    sliceLastCodePoints(searchRaw, searchBgt.tail),
    { totalLen: countCodePoints(searchRaw), maxChars: 220, budget: searchBgt, isJson: true }
  );
  assert.ok(searchOut.startsWith('{\n  "content"'), `structured JSON must remain in layer 2: ${searchOut}`);

  // 5) 非纯文本（short text + image_url）-> 不剥壳，安全留在层 2
  const mixedRaw = JSON.stringify({
    content: [
      { type: 'text', text: 'caption' },
      { type: 'image_url', image_url: { url: 'http://example.com/' + 'x'.repeat(200) + '.png' } }
    ],
    MaidName: 'Nova'
  });
  const mixedBgt = planHeadTailBudget(countCodePoints(mixedRaw), 200);
  const mixedOut = formatTruncatedField(
    sliceByCodePoints(mixedRaw, mixedBgt.head).text,
    sliceLastCodePoints(mixedRaw, mixedBgt.tail),
    { totalLen: countCodePoints(mixedRaw), maxChars: 200, budget: mixedBgt, isJson: true }
  );
  assert.ok(mixedOut.startsWith('{\n  "content"'), `mixed content must stay in layer 2: ${mixedOut}`);

  // 6) content 尾随另一段 text 块（未在 head 消费）-> findUnescapedQuote 拦住，不把 `"},{"type":"text","text":"` 裸露进文本
  const trailingTextBlockRaw = JSON.stringify({
    content: [
      { type: 'text', text: 'BODY_START\n' + 'B'.repeat(250) + '\nBODY_END' },
      { type: 'text', text: 'FOOTER' }
    ],
    MaidName: 'Nova'
  });
  const tbBgt = planHeadTailBudget(countCodePoints(trailingTextBlockRaw), 220);
  const tbOut = formatTruncatedField(
    sliceByCodePoints(trailingTextBlockRaw, tbBgt.head).text,
    sliceLastCodePoints(trailingTextBlockRaw, tbBgt.tail),
    { totalLen: countCodePoints(trailingTextBlockRaw), maxChars: 220, budget: tbBgt, isJson: true }
  );
  assert.ok(tbOut.startsWith('{\n  "content"'), `trailing second text block must safely stay in layer 2: ${tbOut}`);

  // 7) 真实 LinuxShellExecutor 三份重复载荷（content[0].text + output + results[0].output）：大输出头尾剥壳 + 中等输出去重
  const bigShellText = '<local> [exit: 0, 12ms]:\nlineA\n' + 'Q'.repeat(800) + '\nSHELL_END';
  const bigShellFull = JSON.stringify({
    status: 'success',
    content: [{ type: 'text', text: bigShellText }],
    output: bigShellText,
    results: [{
      hostId: 'local', status: 'success', exitCode: 0, durationMs: 12,
      output: bigShellText, taskId: 'task-1', command: 'echo big', executionType: 'local', terminalId: 'default'
    }],
    hosts: ['local'], invalidHosts: [], commandCount: 1, MaidName: 'Nova', timestamp: '2027-01-01T21:00:00.000+08:00'
  });
  // 模拟 head/tail 各自只覆盖一半（大输出）
  const bsCap = 520;
  const bsBgt = planHeadTailBudget(countCodePoints(bigShellFull), bsCap);
  const bsOut = formatTruncatedField(
    sliceByCodePoints(bigShellFull, bsBgt.head).text,
    sliceLastCodePoints(bigShellFull, bsBgt.tail),
    { totalLen: countCodePoints(bigShellFull), maxChars: bsCap, budget: bsBgt, isJson: true }
  );
  assert.ok(countCodePoints(bsOut) <= bsCap);
  assert.ok(bsOut.startsWith('<local> [exit: 0, 12ms]:\nlineA\n'), `big shell head must unwrap: ${bsOut}`);
  assert.ok(bsOut.endsWith('\nSHELL_END'), `big shell tail must unwrap from results[0].output: ${bsOut}`);
  assert.equal(bsOut.includes('results'), false);

  // 模拟 medium 输出：head 完整覆盖 content[0].text，tail 完整覆盖 results[0].output -> 自动折叠重复副本
  const medShellText = '<local> [exit: 0, 9ms]:\nMED_START\n' + 'M'.repeat(180) + '\nMED_END';
  const medShellFull = JSON.stringify({
    status: 'success',
    content: [{ type: 'text', text: medShellText }],
    output: medShellText,
    results: [{
      hostId: 'local', status: 'success', exitCode: 0, durationMs: 9,
      output: medShellText, taskId: 'task-2', command: 'echo med', executionType: 'local', terminalId: 'default'
    }],
    hosts: ['local'], invalidHosts: [], commandCount: 1, MaidName: 'Nova', timestamp: '2027-01-01T21:00:00.000+08:00'
  });
  const msCap = 980;
  const msBgt = planHeadTailBudget(countCodePoints(medShellFull), msCap);
  const msOut = formatTruncatedField(
    sliceByCodePoints(medShellFull, msBgt.head).text,
    sliceLastCodePoints(medShellFull, msBgt.tail),
    { totalLen: countCodePoints(medShellFull), maxChars: msCap, budget: msBgt, isJson: true }
  );
  assert.ok(countCodePoints(msOut) <= msCap);
  assert.ok(msOut.startsWith('<local> [exit: 0, 9ms]:\nMED_START\n'));
  assert.ok(msOut.includes('[已折叠原记录重复的 output/results 副本]'));
  assert.equal(msOut.includes('\\"'), false);
});

test('ToolCallRecordQuery format=json defaults to safe 32K single / 64K batch caps and honors explicit maxChars', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcrq-json-cap-'));
  captureEnvAndCache(t, tmpDir);
  const { store, dbPath, configPath } = loadFreshStore(tmpDir);
  const env = {
    PROJECT_BASE_PATH: tmpDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: configPath
  };

  const ids = [];
  for (let i = 0; i < 4; i++) {
    const h = store.beginRecord({ toolName: 'LinuxShellExecutor', args: { command: `echo ${i}` } });
    store.finishRecord(h, {
      success: true,
      result: {
        status: 'success',
        content: [{ type: 'text', text: `START-${i}\n` + 'Z'.repeat(90_000) + `\nEND-${i}` }],
        hosts: ['local'],
        invalidHosts: [],
        commandCount: 1,
        MaidName: 'Nova',
        timestamp: '2027-01-01T21:00:00.000+08:00'
      }
    });
    ids.push(h.id);
  }
  store.shutdown();

  // 1) 单条 format=json 不传 maxChars -> 默认 32,000 字符截断（远低于 500K）
  const singleDefault = await runQueryPlugin({ id: ids[0], detail: true, format: 'json' }, env);
  assert.equal(singleDefault.code, 0);
  const rec0 = singleDefault.parsed.result.record;
  assert.equal(rec0.truncated, true);
  assert.ok(countCodePoints(rec0.returnContent) <= 32_000);
  assert.ok(rec0.returnContent.startsWith('START-0\n'));
  assert.ok(rec0.returnContent.endsWith('\nEND-0'));
  assert.equal(rec0.returnContent.includes('\\"'), false);

  // 2) 单条 format=json 显式传 maxChars=70000 -> 放宽到 70,000
  const singleEnlarged = await runQueryPlugin({ id: ids[0], detail: true, format: 'json', maxChars: 70_000 }, env);
  assert.equal(singleEnlarged.code, 0);
  assert.equal(singleEnlarged.parsed.result.record.truncated, true);
  assert.ok(countCodePoints(singleEnlarged.parsed.result.record.returnContent) > 32_000);
  assert.ok(countCodePoints(singleEnlarged.parsed.result.record.returnContent) <= 70_000);

  // 3) 批量 4 条 format=json 不传 maxChars -> 默认合计 64,000（每条 <= 16,000）
  const batchDefault = await runQueryPlugin({ id: ids, detail: true, format: 'json' }, env);
  assert.equal(batchDefault.code, 0);
  assert.equal(batchDefault.parsed.result.records.length, 4);
  for (const r of batchDefault.parsed.result.records) {
    assert.equal(r.truncated, true);
    assert.ok(countCodePoints(r.returnContent) <= 16_000, `batch default child exceeded 16000: ${countCodePoints(r.returnContent)}`);
  }
});

test('AI ToolCallRecordQuery expands pointer records strictly to depth 1 and returns raw queryRef beyond depth 1', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcrq-ai-depth1-'));
  captureEnvAndCache(t, tmpDir);
  const { store, dbPath, configPath } = loadFreshStore(tmpDir);
  const env = {
    PROJECT_BASE_PATH: tmpDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: configPath
  };

  // 底层 2 条普通记录（各带唯一标记）
  const hNormal1 = store.beginRecord({ toolName: 'FileOperator', args: { command: 'ReadFile', filePath: '/a.txt' } });
  store.finishRecord(hNormal1, { success: true, result: { content: [{ type: 'text', text: 'DEEP_LEAF_MARKER_ONE' }] } });

  const hNormal2 = store.beginRecord({ toolName: 'LinuxShellExecutor', args: { command: 'echo two' } });
  store.finishRecord(hNormal2, { success: true, result: { content: [{ type: 'text', text: 'DEEP_LEAF_MARKER_TWO' }] } });

  // 第 1 层查询记录（含 2 条命中 + 1 条已删除）
  const hQuery1 = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: [hNormal1.id, 'tcr-gone', hNormal2.id], detail: true } });
  store.finishRecord(hQuery1, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'batch_detail',
        format: 'markdown',
        requestedIds: [hNormal1.id, 'tcr-gone', hNormal2.id],
        matchedIds: [hNormal1.id, hNormal2.id, 'tcr-gone'],
        missingIds: [],
        total: 3
      }
    }
  });

  // 第 2 层查询记录（查 hQuery1）
  const hQuery2 = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: hQuery1.id, detail: true } });
  store.finishRecord(hQuery2, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'detail',
        format: 'markdown',
        requestedIds: [hQuery1.id],
        matchedIds: [hQuery1.id],
        missingIds: [],
        total: 1
      }
    }
  });

  // 空命中查询记录
  const hEmptyQuery = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { search: 'nothing' } });
  store.finishRecord(hEmptyQuery, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'list',
        format: 'markdown',
        requestedIds: [],
        matchedIds: [],
        missingIds: [],
        total: 0
      }
    }
  });

  // 超过 20 条命中（25 条）
  const manyIds = [];
  for (let i = 0; i < 25; i++) {
    const h = store.beginRecord({ toolName: 'EchoTool', args: { i } });
    store.finishRecord(h, { success: true, result: { content: [{ type: 'text', text: `MANY_ITEM_${i}` }] } });
    manyIds.push(h.id);
  }
  const hManyQuery = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { limit: 25 } });
  store.finishRecord(hManyQuery, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'list',
        format: 'markdown',
        requestedIds: [],
        matchedIds: manyIds,
        missingIds: [],
        total: 25
      }
    }
  });

  // 自环畸形指针防御（matchedIds 指向自己）
  const hSelfLoop = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: 'self' } });
  store.finishRecord(hSelfLoop, {
    success: true,
    result: {
      queryRef: {
        version: 1,
        mode: 'detail',
        format: 'markdown',
        requestedIds: [hSelfLoop.id],
        matchedIds: [hSelfLoop.id],
        missingIds: [],
        total: 1
      }
    }
  });

  store.shutdown();

  // 1) 单查 hQuery1 (markdown) -> 深度 1 展开看到两条底层正文，且外层 queryRef 仅指向 hQuery1
  const q1Md = await runQueryPlugin({ id: hQuery1.id, detail: true }, env);
  assert.equal(q1Md.code, 0);
  const q1Text = q1Md.parsed.result.content[0].text;
  assert.ok(q1Text.includes('指针深度 1 展开'));
  assert.ok(q1Text.includes('DEEP_LEAF_MARKER_ONE'));
  assert.ok(q1Text.includes('DEEP_LEAF_MARKER_TWO'));
  assert.ok(q1Text.includes('tcr-gone'));
  assert.equal(q1Text.includes('# 工具调用记录批量详情'), false);
  assert.deepEqual(q1Md.parsed.result.queryRef.matchedIds, [hQuery1.id]);

  // 2) 单查 hQuery1 (json) -> expandedDepth=1, records 包含 2 条底层记录
  const q1Json = await runQueryPlugin({ id: hQuery1.id, detail: true, format: 'json' }, env);
  assert.equal(q1Json.code, 0);
  const q1JsonPayload = JSON.parse(q1Json.parsed.result.content[0].text);
  assert.equal(q1JsonPayload.expandedDepth, 1);
  assert.equal(q1JsonPayload.sourceQueryRecordId, hQuery1.id);
  assert.equal(q1JsonPayload.records.length, 2);
  assert.deepEqual(q1JsonPayload.missingIds, ['tcr-gone']);
  assert.deepEqual(q1Json.parsed.result.queryRef.matchedIds, [hQuery1.id]);

  // 3) 套娃单查 hQuery2 (markdown) -> 严格停在深度 1，只看到 hQuery1 的指针摘要，绝不出现底层正文！
  const q2Md = await runQueryPlugin({ id: hQuery2.id, detail: true }, env);
  assert.equal(q2Md.code, 0);
  const q2Text = q2Md.parsed.result.content[0].text;
  assert.ok(q2Text.includes('[查询指针] mode=batch_detail'));
  assert.ok(q2Text.includes(hNormal1.id));
  assert.equal(q2Text.includes('DEEP_LEAF_MARKER_ONE'), false, 'depth > 1 must NOT expand leaf content');
  assert.equal(q2Text.includes('DEEP_LEAF_MARKER_TWO'), false, 'depth > 1 must NOT expand leaf content');
  assert.deepEqual(q2Md.parsed.result.queryRef.matchedIds, [hQuery2.id]);

  // 4) 套娃单查 hQuery2 (json) -> 子记录保持纯 queryRef，无 expandedRecords
  const q2Json = await runQueryPlugin({ id: hQuery2.id, detail: true, format: 'json' }, env);
  assert.equal(q2Json.code, 0);
  const q2JsonPayload = JSON.parse(q2Json.parsed.result.content[0].text);
  assert.equal(q2JsonPayload.records.length, 1);
  assert.equal(q2JsonPayload.records[0].toolName, 'ToolCallRecordQuery');
  assert.ok(q2JsonPayload.records[0].returnContent.queryRef);
  assert.equal(q2JsonPayload.records[0].returnContent.expandedRecords, undefined);

  // 5) 批量查询含指针记录 -> 不二次展开，显示 [查询指针]
  const batchWithPtr = await runQueryPlugin({ id: [hQuery1.id, hNormal1.id], detail: true }, env);
  assert.equal(batchWithPtr.code, 0);
  const batchText = batchWithPtr.parsed.result.content[0].text;
  assert.ok(batchText.includes('[查询指针] mode=batch_detail'));
  assert.equal(batchText.includes('DEEP_LEAF_MARKER_TWO'), false, 'batch_detail must NOT expand nested query pointer');

  // 6) 空命中指针 & 超过 20 条上限 & 自环防御
  const emptyRes = await runQueryPlugin({ id: hEmptyQuery.id, detail: true }, env);
  assert.equal(emptyRes.code, 0);
  assert.ok(emptyRes.parsed.result.content[0].text.includes('无可展开内容'));

  const manyRes = await runQueryPlugin({ id: hManyQuery.id, detail: true }, env);
  assert.equal(manyRes.code, 0);
  assert.equal(manyRes.parsed.result.records.length, 20);
  assert.equal(manyRes.parsed.result.unexpandedIds.length, 5);
  assert.ok(manyRes.parsed.result.content[0].text.includes('未展开 (5)'));

  const loopRes = await runQueryPlugin({ id: hSelfLoop.id, detail: true }, env);
  assert.equal(loopRes.code, 0);
  assert.equal(loopRes.parsed.result.records.length, 1);
  assert.ok(loopRes.parsed.result.content[0].text.includes('[查询指针]'));
});
