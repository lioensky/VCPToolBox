const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STORE_PATH = path.resolve(__dirname, '../modules/toolCallRecordStore.js');

test('getRecordById supports optional SQLite head-tail maxChars truncation while preserving full reads and emoji safety', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-'));
  const savedCfg = process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
  const savedDb = process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
  const savedStoreCache = require.cache[STORE_PATH];

  process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = path.join(dir, 'config.json');
  process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = path.join(dir, 'db.sqlite');
  fs.writeFileSync(
    process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH,
    JSON.stringify({ enabled: true, autoCleanupEnabled: false, listPayloadPreviewChars: 100 })
  );

  delete require.cache[STORE_PATH];
  const store = require(STORE_PATH);
  t.after(() => {
    store.shutdown();
    if (savedStoreCache) require.cache[STORE_PATH] = savedStoreCache;
    else delete require.cache[STORE_PATH];
    if (savedCfg === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = savedCfg;
    if (savedDb === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = savedDb;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  store.initialize();
  assert.equal(store.getCardById, undefined, 'getCardById must be removed');

  const h = store.beginRecord({ toolName: 'FileOperator', args: { x: 1 } });
  const result = '🍀'.repeat(5000);
  store.finishRecord(h, { success: true, result });

  // 无参调用保持全量返回，且不添加多余 truncated 字段
  const full = store.getRecordById(h.id);
  assert.equal(full.returnContent, result);
  assert.equal(full.callContent.arguments.x, 1);
  assert.equal(Object.hasOwn(full, 'truncated'), false);

  // 非正整数 maxChars 同样全量返回
  for (const bad of [0, -5, NaN, Infinity, 'abc', '', null, true]) {
    const r = store.getRecordById(h.id, { maxChars: bad });
    assert.equal(r.returnContent, result, `bad maxChars=${String(bad)}`);
    assert.equal(Object.hasOwn(r, 'truncated'), false);
  }

  // 传 maxChars=100 触发 SQLite 源头头尾截断，严格不超过 100 码点且不劈裂 emoji 代理对
  const sliced = store.getRecordById(h.id, { maxChars: 100 });
  assert.equal(sliced.truncated, true);
  assert.ok(Array.from(sliced.returnContent).length <= 100);
  assert.match(sliced.returnContent, /已省略中间 \d+ 字符/);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(sliced.returnContent),
    false
  );
  assert.equal(sliced.callContent.arguments.x, 1);

  // 极小 maxChars 优雅降级为前缀 + 省略号（严格 <= maxChars）
  const tiny = store.getRecordById(h.id, { maxChars: 10 });
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.returnContent.endsWith('…'));
  assert.ok(Array.from(tiny.returnContent).length <= 10);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(tiny.returnContent),
    false
  );

  // maxChars=1 优雅降级
  const one = store.getRecordById(h.id, { maxChars: 1 });
  assert.equal(one.truncated, true);
  assert.equal(Array.from(one.returnContent).length, 1);

  // 不存在的记录返回 null
  assert.equal(store.getRecordById('missing'), null);
  assert.equal(store.getRecordById('missing', { maxChars: 100 }), null);
});
