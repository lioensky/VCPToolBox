// tests/toolCallRecordMediaStore.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const STORE_PATH = path.resolve(__dirname, '../modules/toolCallRecordStore.js');
const {
  MEDIA_ERROR_CODES,
  sniffMediaMime,
  extractStructuredMedia,
  restoreStructuredMedia
} = require('../modules/toolCallRecordMedia');
const { foldInlineBase64 } = require('../modules/toolCallRecordQueryRef');

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'id', 'toolName', 'callerSignature', 'callerType', 'requestIp', 'sourceNode',
  'startedAt', 'finishedAt', 'durationMs', 'status', 'outcomeCode', 'success', 'callContent',
  'returnContent', 'errorText', 'hasMultimodal', 'distributedTarget', 'truncated',
  'sanitized'
]);

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_DATA_URI = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const JPEG_BYTES = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(24, 0x11)]);
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(16, 0x00)]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(16, 0x22)]);
const AVIF_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypavif'), Buffer.from([0, 0, 0, 0]), Buffer.from('avifmif1')]);
const HEIC_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.from([0, 0, 0, 0]), Buffer.from('heicmif1')]);
const SVG_BYTES = Buffer.from('<?xml version="1.0"?><!-- x --><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
const HTML_BYTES = Buffer.from('<!doctype html><html><script>alert(1)</script></html>', 'utf8');
const BMP_BYTES = Buffer.concat([Buffer.from('BM'), Buffer.alloc(16, 0x00)]);
const TIFF_BYTES = Buffer.concat([Buffer.from([0x49, 0x49, 0x2A, 0x00]), Buffer.alloc(16, 0x00)]);
const WAV_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE'), Buffer.alloc(20, 0x33)]);
const MP3_ID3_BYTES = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(24, 0x44)]);
const MP3_SYNC_BYTES = Buffer.concat([Buffer.from([0xFF, 0xFB, 0x90, 0x00]), Buffer.alloc(24, 0x45)]);
const AAC_ADTS_BYTES = Buffer.concat([Buffer.from([0xFF, 0xF1, 0x50, 0x80]), Buffer.alloc(24, 0x46)]);
const FLAC_BYTES = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(24, 0x47)]);
const OGG_BYTES = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24, 0x48), Buffer.from('OpusHead')]);
const M4A_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(12, 0)]);
const MP4_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.from([0, 0, 0, 0]), Buffer.from('isommp42')]);
const MOV_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypqt  '), Buffer.alloc(12, 0)]);
const WEBM_BYTES = Buffer.concat([Buffer.from([0x1A, 0x45, 0xDF, 0xA3]), Buffer.from('....webm....'), Buffer.alloc(16, 0x55)]);

function setupStoreEnv(t, prefix, configOverrides = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'records.sqlite3');
  const configPath = path.join(dir, 'config.json');
  const savedDb = process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
  const savedCfg = process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
  const savedCache = require.cache[STORE_PATH];

  if (configOverrides !== null) {
    fs.writeFileSync(configPath, JSON.stringify({
      enabled: true,
      retentionDays: 30,
      autoCleanupEnabled: false,
      captureMultimodal: true,
      listPayloadPreviewChars: 1200,
      excludeTools: [],
      ...configOverrides
    }, null, 2));
  }

  const loadFresh = () => {
    process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = dbPath;
    process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = configPath;
    delete require.cache[STORE_PATH];
    return require(STORE_PATH);
  };

  t.after(() => {
    const active = require.cache[STORE_PATH]?.exports;
    if (active && typeof active.shutdown === 'function') {
      try { active.shutdown(); } catch (_) {}
    }
    if (savedCache) require.cache[STORE_PATH] = savedCache;
    else delete require.cache[STORE_PATH];
    if (savedDb === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = savedDb;
    if (savedCfg === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = savedCfg;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { dir, dbPath, configPath, loadFresh };
}

test('sniffMediaMime enforces magic sniffing and strict safe-raster whitelist', () => {
  for (const [buf, mime] of [
    [PNG_BYTES, 'image/png'],
    [JPEG_BYTES, 'image/jpeg'],
    [GIF_BYTES, 'image/gif'],
    [WEBP_BYTES, 'image/webp'],
    [AVIF_BYTES, 'image/avif']
  ]) {
    assert.deepEqual(sniffMediaMime(buf, 'application/octet-stream'), { mime, mediaKind: 'image', isSafeRaster: true });
  }

  // SVG / HTML / BMP / TIFF / HEIC must never be safe raster even when spoofing image/png.
  assert.deepEqual(sniffMediaMime(SVG_BYTES, 'image/png'), { mime: 'image/svg+xml', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(HTML_BYTES, 'image/png'), { mime: 'text/html', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(BMP_BYTES, 'image/png'), { mime: 'image/bmp', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(TIFF_BYTES, 'image/png'), { mime: 'image/tiff', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(HEIC_BYTES, 'image/png'), { mime: 'image/heic', mediaKind: 'image', isSafeRaster: false });

  for (const [buf, mime, kind] of [
    [WAV_BYTES, 'audio/wav', 'audio'],
    [MP3_ID3_BYTES, 'audio/mpeg', 'audio'],
    [MP3_SYNC_BYTES, 'audio/mpeg', 'audio'],
    [AAC_ADTS_BYTES, 'audio/aac', 'audio'],
    [FLAC_BYTES, 'audio/flac', 'audio'],
    [OGG_BYTES, 'audio/ogg', 'audio'],
    [M4A_BYTES, 'audio/mp4', 'audio'],
    [MP4_BYTES, 'video/mp4', 'video'],
    [MOV_BYTES, 'video/quicktime', 'video'],
    [WEBM_BYTES, 'video/webm', 'video']
  ]) {
    assert.deepEqual(sniffMediaMime(buf), { mime, mediaKind: kind, isSafeRaster: false });
  }

  // Unknown bytes fall back conservatively and never claim isSafeRaster.
  assert.deepEqual(sniffMediaMime(Buffer.from('mystery-bytes'), 'image/png'), { mime: 'image/png', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(Buffer.from('mystery-bytes')), { mime: 'application/octet-stream', mediaKind: null, isSafeRaster: false });

  // Short random bytes starting with 0xFF 0xF1 must not false-match ADTS AAC,
  // mixed-case <?XmL SVG prologs must still be flagged as unsafe SVG,
  // and plain XML spoofing image/png or image/bmp must report application/xml symmetrically with HTML.
  assert.deepEqual(sniffMediaMime(Buffer.from([0xFF, 0xF1])), { mime: 'application/octet-stream', mediaKind: null, isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(Buffer.from('<?XmL version="1.0"?><svg></svg>'), 'image/png'), { mime: 'image/svg+xml', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(Buffer.from('<?xml version="1.0"?><root/>'), 'image/png'), { mime: 'application/xml', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(Buffer.from('<?xml version="1.0"?><root/>'), 'image/bmp'), { mime: 'application/xml', mediaKind: 'image', isSafeRaster: false });
  assert.deepEqual(sniffMediaMime(Buffer.from('<?xml version="1.0"?><root/>'), 'image/svg+xml'), { mime: 'image/svg+xml', mediaKind: 'image', isSafeRaster: false });
});

test('extractStructuredMedia handles 5 Class A slots, ignores Class B mid-text, escapes RFC 6901, and round-trips immutably', () => {
  const wavUri = `data:audio/wav;base64,${WAV_BYTES.toString('base64')}`;
  const mp4Uri = `data:video/mp4;base64,${MP4_BYTES.toString('base64')}`;
  const midTextClassB = `note: ${PNG_DATA_URI} end`;

  const payload = {
    'nested~key/with': {
      scalarImg: PNG_DATA_URI
    },
    content: [
      { type: 'image_url', image_url: { url: PNG_DATA_URI } }, // deduped sha256 with scalarImg
      { type: 'image_url', image_url: { url: 'https://example.com/keep.png' } },
      { type: 'image_url', image_url: { url: wavUri } },
      { type: 'audio', data: WAV_BYTES.toString('base64'), mimeType: 'audio/wav' },
      { type: 'image', data: 'not-a-media-slug-just-text' },
      { inline_data: { mime_type: 'image/jpeg', data: JPEG_BYTES.toString('base64') } },
      { inlineData: { mimeType: 'application/pdf', data: Buffer.from('%PDF-1.7').toString('base64') } },
      { b64_json: WEBP_BYTES.toString('base64'), output_format: 'webp' },
      { type: 'text', text: midTextClassB },
      { video: mp4Uri }
    ]
  };
  const snapshot = structuredClone(payload);

  const ext = extractStructuredMedia(payload, { captureMultimodal: true, maxBlobBytes: 10 * 1024 * 1024 });
  assert.deepEqual(payload, snapshot, 'input payload must not be mutated');
  assert.equal(ext.hasMultimodal, true);
  assert.equal(ext.assets.length, 7);
  assert.equal(ext.blobs.length, 5, 'identical PNG and WAV payloads must be deduplicated');

  // Verify Chinese human-readable placeholders and untouched non-media / Class B fields.
  assert.match(ext.rewrittenPayload['nested~key/with'].scalarImg, /^\[已外置图片: image\/png, \d+ B\]$/);
  assert.equal(ext.rewrittenPayload.content[1].image_url.url, 'https://example.com/keep.png');
  assert.match(ext.rewrittenPayload.content[2].image_url.url, /^\[已外置音频: audio\/wav, \d+ B\]$/);
  assert.match(ext.rewrittenPayload.content[3].data, /^\[已外置音频: audio\/wav, \d+ B\]$/);
  assert.equal(ext.rewrittenPayload.content[4].data, 'not-a-media-slug-just-text');
  assert.match(ext.rewrittenPayload.content[5].inline_data.data, /^\[已外置图片: image\/jpeg, \d+ B\]$/);
  assert.equal(ext.rewrittenPayload.content[6].inlineData.data, Buffer.from('%PDF-1.7').toString('base64'));
  assert.match(ext.rewrittenPayload.content[7].b64_json, /^\[已外置图片: image\/webp, \d+ B\]$/);
  assert.equal(ext.rewrittenPayload.content[8].text, midTextClassB);
  assert.match(ext.rewrittenPayload.content[9].video, /^\[已外置视频: video\/mp4, \d+ B\]$/);
  assert.equal(ext.assets[0].jsonPath, '/nested~0key~1with/scalarImg');

  // Round-trip restore without mutating rewrittenPayload.
  const blobMap = new Map(ext.blobs.map(b => [b.sha256, { data: b.data, mime: b.mimeType, bytes: b.bytes }]));
  const rewrittenSnap = structuredClone(ext.rewrittenPayload);
  const restored = restoreStructuredMedia(ext.rewrittenPayload, ext.assets, blobMap);
  assert.deepEqual(ext.rewrittenPayload, rewrittenSnap, 'restore must not mutate input');
  assert.deepEqual(restored, snapshot);

  // Redacted & oversized modes.
  const redacted = extractStructuredMedia({ img: PNG_DATA_URI }, { captureMultimodal: false });
  assert.equal(redacted.blobs.length, 0);
  assert.equal(redacted.assets[0].status, 'redacted');
  assert.equal(redacted.assets[0].sha256, null);
  assert.equal(redacted.rewrittenPayload.img, '[已脱敏多媒体: image/png]');

  const oversized = extractStructuredMedia({ img: PNG_DATA_URI }, { captureMultimodal: true, maxBlobBytes: 10 });
  assert.equal(oversized.blobs.length, 0);
  assert.equal(oversized.assets[0].status, 'oversized');
  assert.equal(oversized.assets[0].bytes, PNG_BYTES.length);
  assert.match(oversized.rewrittenPayload.img, /^\[超限未外置多媒体: image\/png, \d+ B\]$/);

  // Verify all 6 standard error codes.
  assert.throws(() => restoreStructuredMedia({ img: 'x' }, redacted.assets, blobMap), { code: MEDIA_ERROR_CODES.ASSET_REDACTED });
  assert.throws(() => restoreStructuredMedia({ img: 'x' }, oversized.assets, blobMap), { code: MEDIA_ERROR_CODES.ASSET_OVERSIZED });
  assert.throws(() => restoreStructuredMedia({ img: 'x' }, [{ ...ext.assets[0], status: 'failed', sha256: null }], blobMap), { code: MEDIA_ERROR_CODES.ASSET_FAILED });
  assert.throws(() => restoreStructuredMedia({ img: 'x' }, [{ ...ext.assets[0], jsonPath: '/img' }], new Map()), { code: MEDIA_ERROR_CODES.BLOB_MISSING });
  assert.throws(() => restoreStructuredMedia(ext.rewrittenPayload, [ext.assets[0]], blobMap, { maxHydrateBytes: 5 }), { code: MEDIA_ERROR_CODES.HYDRATE_LIMIT_EXCEEDED });
  assert.throws(() => restoreStructuredMedia({ img: 'x' }, [{ ...ext.assets[0], jsonPath: '/missing' }], blobMap), { code: MEDIA_ERROR_CODES.RESTORE_PATH_INVALID });
  assert.throws(() => restoreStructuredMedia({}, [{ ...ext.assets[0], jsonPath: '/__proto__/polluted' }], blobMap), { code: MEDIA_ERROR_CODES.RESTORE_PATH_INVALID });
  assert.throws(() => restoreStructuredMedia({ 'a~b': 'x' }, [{ ...ext.assets[0], jsonPath: '/a~2b' }], blobMap), { code: MEDIA_ERROR_CODES.RESTORE_PATH_INVALID });

  // Heavily whitespace-padded oversized base64 still sniffs real PNG magic.
  const paddedOversized = `data:image/png;base64,${' '.repeat(600)}${PNG_BYTES.toString('base64')}`;
  const paddedRes = extractStructuredMedia({ img: paddedOversized }, { captureMultimodal: true, maxBlobBytes: 10 });
  assert.equal(paddedRes.assets[0].status, 'oversized');
  assert.equal(paddedRes.assets[0].mime, 'image/png');

  // Sibling media inside image_url object must not be skipped.
  const siblingObj = { image_url: { url: PNG_DATA_URI, alt: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}` } };
  const siblingExt = extractStructuredMedia(siblingObj, { captureMultimodal: true });
  assert.equal(siblingExt.assets.length, 2);
  assert.deepEqual(siblingExt.assets.map(a => a.jsonPath), ['/image_url/url', '/image_url/alt']);

  // Root scalar round-trip & fields filter.
  const rootExt = extractStructuredMedia(PNG_DATA_URI, { captureMultimodal: true });
  assert.equal(rootExt.assets[0].jsonPath, '');
  assert.equal(restoreStructuredMedia(rootExt.rewrittenPayload, rootExt.assets, blobMap), PNG_DATA_URI);
  assert.equal(
    restoreStructuredMedia('kept', [{ ...ext.assets[0], field: 'call', status: 'redacted' }], blobMap, { fields: ['return'] }),
    'kept'
  );
});

test('Store schema invariants, finishRecord state gate, atomic failure fallback, and lock-error non-fallback', (t) => {
  const { dbPath, loadFresh } = setupStoreEnv(t, 'vcp-media-store-tx-', {});
  const store = loadFresh();
  store.initialize();

  // Check column order (`data` MUST be last in tool_call_record_blobs) and partial index.
  const rawDb = new Database(dbPath);
  const blobCols = rawDb.pragma('table_info(tool_call_record_blobs)').map(c => c.name);
  assert.equal(blobCols[blobCols.length - 1], 'data');
  const indexes = rawDb.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_assets_sha256'").all();
  assert.equal(indexes.length, 1);
  assert.match(indexes[0].sql, /WHERE sha256 IS NOT NULL/i);

  // Symmetric call + return extraction + pointer collapse precedence.
  const hMedia = store.beginRecord({ toolName: 'MediaTool', args: { maid: 'Nova', ref: PNG_DATA_URI } });
  assert.equal(store.finishRecord(hMedia, { success: true, result: { out: PNG_DATA_URI } }), hMedia.id);

  // Second finishRecord must be a no-op (changes === 0).
  assert.equal(store.finishRecord(hMedia, { success: false, result: { out: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}` } }), null);
  const assets = store.getAssetsByRecordIds([hMedia.id]).get(hMedia.id);
  assert.equal(assets.length, 2);
  assert.deepEqual(assets.map(a => a.field), ['call', 'return']);
  assert.equal(assets[0].sha256, assets[1].sha256);

  // Stored asset row invariant in DB: bytes IS NULL.
  const storedAssetRows = rawDb.prepare('SELECT status, sha256, bytes FROM tool_call_record_assets WHERE record_id = ?').all(hMedia.id);
  for (const r of storedAssetRows) {
    assert.equal(r.status, 'stored');
    assert.ok(r.sha256);
    assert.equal(r.bytes, null);
  }

  // Top-level 18-key contract (no `assets` injected), mutex validation, and hydrateBlobs.
  const light = store.getRecordById(hMedia.id);
  for (const key of Object.keys(light)) {
    assert.equal(ALLOWED_TOP_LEVEL_KEYS.has(key), true, `unexpected top-level key: ${key}`);
  }
  assert.equal(Object.hasOwn(light, 'assets'), false);
  assert.throws(() => store.getRecordById(hMedia.id, { maxChars: 200, hydrateBlobs: true }), { code: 'TCR_INVALID_OPTION' });
  const hydratedReturnOnly = store.getRecordById(hMedia.id, { hydrateBlobs: true, hydrateFields: ['return'] });
  assert.match(hydratedReturnOnly.callContent.arguments.ref, /^\[已外置图片: image\/png,/);
  assert.equal(hydratedReturnOnly.returnContent.out, PNG_DATA_URI);

  // QueryRef collapse must precede media extraction.
  const hPtr = store.beginRecord({ toolName: 'ToolCallRecordQuery', args: { id: hMedia.id } });
  store.finishRecord(hPtr, {
    success: true,
    result: {
      record: { img: PNG_DATA_URI },
      queryRef: { version: 1, mode: 'detail', format: 'json', requestedIds: [hMedia.id], matchedIds: [hMedia.id], missingIds: [], total: 1 }
    }
  });
  assert.equal(store.getRecordById(hPtr.id).hasMultimodal, false);
  assert.equal(store.getAssetsByRecordIds([hPtr.id]).has(hPtr.id), false);

  // Non-lock blob insert failure triggers atomic rollback + failed placeholder + failed asset (sha256=NULL).
  const newJpegUri = `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`;
  rawDb.exec("CREATE TRIGGER trig_fail_blob BEFORE INSERT ON tool_call_record_blobs BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END;");
  const hFail = store.beginRecord({ toolName: 'FailBlobTool', args: { maid: 'Nova' } });
  assert.equal(store.finishRecord(hFail, { success: true, result: { img: newJpegUri } }), hFail.id);
  const failRec = store.getRecordById(hFail.id);
  assert.equal(failRec.status, 'success');
  assert.equal(failRec.returnContent.img, '[多媒体外置失败已省略: image/jpeg]');
  const failAssets = store.getAssetsByRecordIds([hFail.id]).get(hFail.id);
  assert.equal(failAssets.length, 1);
  assert.equal(failAssets[0].status, 'failed');
  assert.equal(failAssets[0].sha256, null);
  assert.equal(store.getBlobBySha256(assets[0].sha256, { includeData: false }).bytes, PNG_BYTES.length);
  rawDb.exec('DROP TRIGGER trig_fail_blob;');

  // SQLITE_BUSY / lock error must NOT run a secondary fallback write.
  rawDb.exec("CREATE TRIGGER trig_busy_blob BEFORE INSERT ON tool_call_record_blobs BEGIN SELECT RAISE(ABORT, 'database is locked'); END;");
  const hBusy = store.beginRecord({ toolName: 'BusyBlobTool', args: { maid: 'Nova' } });
  assert.equal(store.finishRecord(hBusy, { success: true, result: { img: newJpegUri } }), null);
  assert.equal(store.getRecordById(hBusy.id).status, 'running');
  assert.equal(store.getAssetsByRecordIds([hBusy.id]).has(hBusy.id), false);
  rawDb.exec('DROP TRIGGER trig_busy_blob;');

  rawDb.close();
});

test('Read-only state machine blocks all writes, stays sticky on missing DB, and tolerates legacy schema', async (t) => {
  // 1) Missing DB: sticky unavailable, zero file creation, safe empty reads.
  {
    const { configPath, dbPath, loadFresh } = setupStoreEnv(t, 'vcp-media-ro-miss-', null);
    const store = loadFresh();
    const status = store.initializeReadOnly();
    assert.equal(status.mode, 'ro');
    assert.equal(status.roUnavailable, true);
    assert.equal(fs.existsSync(configPath), false);
    assert.equal(fs.existsSync(dbPath), false);
    assert.equal(store.queryRecords({}).total, 0);
    assert.equal(store.getRecordById('x'), null);
    assert.deepEqual(store.getRecordsByIds(['x']), []);
    assert.equal(store.getAssetsByRecordIds(['x']).size, 0);
    assert.equal(store.getBlobBySha256('abc'), null);
    assert.equal(store.hasRecordAsset('x', 'abc'), false);
    assert.throws(() => store.initialize(), { code: 'TCR_STORE_READ_ONLY' });
    assert.throws(() => store.saveConfig({ enabled: true }), { code: 'TCR_STORE_READ_ONLY' });
    assert.equal(store.beginRecord({ toolName: 'A' }), null);
    assert.throws(() => store.recordDistributedTarget(null, {}), { code: 'TCR_STORE_READ_ONLY' });
    assert.equal(store.finishRecord(null, { success: true }), null);
    await assert.rejects(() => store.cleanupExpired(), { code: 'TCR_STORE_READ_ONLY' });
    await assert.rejects(() => store.clearAll(), { code: 'TCR_STORE_READ_ONLY' });
  }

  // 2) Legacy DB without assets tables or distributed_target_json column.
  {
    const { dbPath, loadFresh } = setupStoreEnv(t, 'vcp-media-ro-legacy-', {});
    const rawDb = new Database(dbPath);
    rawDb.exec(`
      CREATE TABLE tool_call_records (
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
        success INTEGER NOT NULL DEFAULT 0,
        call_content_json TEXT NOT NULL,
        return_content_json TEXT,
        error_text TEXT,
        has_multimodal INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO tool_call_records (id, tool_name, started_at, started_at_ms, status, success, call_content_json, return_content_json)
      VALUES ('leg-1', 'LegacyTool', '2027-01-01T00:00:00.000Z', 1000, 'success', 1, '{}', '{"ok":true}');
    `);
    rawDb.close();

    const store = loadFresh();
    const status = store.initializeReadOnly();
    assert.equal(status.mode, 'ro');
    assert.equal(status.roUnavailable, false);
    assert.deepEqual(status.roSchemaCaps, { hasAssetsTables: false, hasDistributedTarget: false, hasOutcomeCode: false });
    const rec = store.getRecordById('leg-1', { includeDistributedTarget: true });
    assert.equal(rec.distributedTarget, null);
    assert.equal(store.queryRecords({ outcomeCode: 'approval_timeout' }).total, 0);
    assert.equal(store.queryRecords({}).total, 1);
    assert.equal(store.getAssetsByRecordIds(['leg-1']).size, 0);
    assert.equal(store.getBlobBySha256('abc', { includeData: true }), null);
    assert.equal(store.hasRecordAsset('leg-1', 'abc'), false);
    assert.equal(store.beginRecord({ toolName: 'Blocked' }), null);
  }
});

test('Zero-BLOB metadata reads, poisoned blob detection, revocation, batched cleanupExpired, and clearAll', async (t) => {
  const { dbPath, loadFresh } = setupStoreEnv(t, 'vcp-media-ops-', { retentionDays: 1 });
  const store = loadFresh();
  store.initialize();

  const h1 = store.beginRecord({ toolName: 'Img1', args: {} });
  store.finishRecord(h1, { success: true, result: { img: PNG_DATA_URI } });
  const h2 = store.beginRecord({ toolName: 'Img2', args: {} });
  store.finishRecord(h2, { success: true, result: { img: PNG_DATA_URI } });
  const h3 = store.beginRecord({ toolName: 'JpegOnly', args: {} });
  store.finishRecord(h3, { success: true, result: { img: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}` } });

  const pngSha = store.getAssetsByRecordIds([h1.id]).get(h1.id)[0].sha256;
  const jpgSha = store.getAssetsByRecordIds([h3.id]).get(h3.id)[0].sha256;

  // Verify SQL for includeData:false & getAssetsByRecordIds NEVER selects `data`.
  const origPrepare = Database.prototype.prepare;
  const seenSql = [];
  Database.prototype.prepare = function patched(sql, ...rest) {
    seenSql.push(sql);
    return origPrepare.call(this, sql, ...rest);
  };
  try {
    const meta = store.getBlobBySha256(pngSha, { includeData: false });
    assert.equal(meta.sha256, pngSha);
    assert.equal(meta.mime, 'image/png');
    assert.equal(meta.mediaKind, 'image');
    assert.equal(meta.isSafeRaster, true);
    assert.equal(meta.bytes, PNG_BYTES.length);
    assert.equal(Object.hasOwn(meta, 'data'), false);
    store.getAssetsByRecordIds([h1.id, h2.id]);
  } finally {
    Database.prototype.prepare = origPrepare;
  }
  assert.equal(seenSql.some(s => /\bdata\b/i.test(s)), false, `metadata query must not select data column: ${seenSql.join(' | ')}`);

  // Full read returns Buffer and catches spoofed SVG bytes labeled image/png.
  const fullBlob = store.getBlobBySha256(pngSha, { includeData: true });
  assert.ok(Buffer.isBuffer(fullBlob.data));
  assert.deepEqual(fullBlob.data, PNG_BYTES);
  const rawDb = new Database(dbPath);
  rawDb.pragma('foreign_keys = ON');
  rawDb.prepare('INSERT INTO tool_call_record_blobs (sha256, mime_type, bytes, created_at_ms, data) VALUES (?, ?, ?, ?, ?)')
    .run('poison-svg', 'image/png', SVG_BYTES.length, Date.now(), SVG_BYTES);
  assert.equal(store.getBlobBySha256('poison-svg', { includeData: true }).isSafeRaster, false);
  assert.equal(store.getBlobBySha256('poison-svg', { includeData: true }).mime, 'image/svg+xml');

  // hasRecordAsset tracks ownership and revokes immediately upon deletion.
  assert.equal(store.hasRecordAsset(h1.id, pngSha), true);
  assert.equal(store.hasRecordAsset(h3.id, pngSha), false);
  rawDb.prepare('DELETE FROM tool_call_records WHERE id = ?').run(h1.id);
  assert.equal(store.hasRecordAsset(h1.id, pngSha), false);
  assert.equal(store.hasRecordAsset(h2.id, pngSha), true);

  // Unrecognized bytes claiming image/png must downgrade blob mime to application/octet-stream
  // so HEAD (includeData:false), GET (includeData:true), and getAssetsByRecordIds all agree.
  const mysteryUri = `data:image/png;base64,${Buffer.from('not-really-a-png-payload').toString('base64')}`;
  const hMystery = store.beginRecord({ toolName: 'MysteryTool', args: {} });
  store.finishRecord(hMystery, { success: true, result: { img: mysteryUri } });
  const mysteryAsset = store.getAssetsByRecordIds([hMystery.id]).get(hMystery.id)[0];
  assert.equal(mysteryAsset.mime, 'application/octet-stream');
  assert.equal(mysteryAsset.isSafeRaster, false);
  const mysteryHead = store.getBlobBySha256(mysteryAsset.sha256, { includeData: false });
  const mysteryGet = store.getBlobBySha256(mysteryAsset.sha256, { includeData: true });
  assert.equal(mysteryHead.mime, 'application/octet-stream');
  assert.equal(mysteryHead.isSafeRaster, false);
  assert.equal(mysteryGet.mime, 'application/octet-stream');
  assert.equal(mysteryGet.isSafeRaster, false);
  const expectedMysteryUri = `data:application/octet-stream;base64,${Buffer.from('not-really-a-png-payload').toString('base64')}`;
  assert.equal(store.getRecordById(hMystery.id, { hydrateBlobs: true }).returnContent.img, expectedMysteryUri);
  rawDb.prepare('DELETE FROM tool_call_records WHERE id = ?').run(hMystery.id);
  rawDb.prepare('DELETE FROM tool_call_record_blobs WHERE sha256 = ?').run(mysteryAsset.sha256);

  // cleanupExpired: single-flight, batched, deletes orphan JPG blob, preserves shared PNG blob.
  const oldMs = Date.now() - 10 * 24 * 60 * 60 * 1000;
  const hOld1 = store.beginRecord({ toolName: 'OldJpg', args: {} });
  store.finishRecord(hOld1, { success: true, result: { ok: 1 } });
  const hOld2 = store.beginRecord({ toolName: 'Old2', args: {} });
  store.finishRecord(hOld2, { success: true, result: { ok: 2 } });
  rawDb.prepare('UPDATE tool_call_records SET started_at_ms = ? WHERE id IN (?, ?, ?)').run(oldMs, h3.id, hOld1.id, hOld2.id);
  rawDb.close();

  const p1 = store.cleanupExpired({ batchSize: 2 });
  const p2 = store.cleanupExpired({ batchSize: 2 });
  assert.equal(p1, p2, 'concurrent cleanupExpired must share single-flight promise');
  const cleaned = await p1;
  assert.equal(cleaned.deleted, 3);
  assert.equal(cleaned.blobsDeleted, 1);
  assert.ok(cleaned.batches >= 2);
  assert.equal(store.getBlobBySha256(jpgSha), null, 'orphan JPG blob must be removed');
  assert.ok(store.getBlobBySha256(pngSha), 'PNG blob still referenced by h2 must survive');

  // clearAll empties all 3 tables cleanly (respecting RESTRICT) and counts ONLY main table rows.
  const cleared = await store.clearAll();
  assert.equal(cleared.deleted, 1);
  assert.equal(store.queryRecords({}).total, 0);
  assert.equal(store.getBlobBySha256(pngSha), null);
});

test('Class B safety net folds audio/video while keeping image placeholder identical, including SQLite maxChars path', (t) => {
  const b64 = 'A'.repeat(48) + '==';
  assert.equal(foldInlineBase64(`x data:image/png;base64,${b64} y`), 'x [已省略内联图片数据: image/png] y');
  assert.equal(foldInlineBase64(`x data:audio/mpeg;base64,${b64} y`), 'x [已省略内联音频数据: audio/mpeg] y');
  assert.equal(foldInlineBase64(`x data:video/mp4;base64,${b64} y`), 'x [已省略内联视频数据: video/mp4] y');

  const { dbPath, loadFresh } = setupStoreEnv(t, 'vcp-media-classb-', {});
  const store = loadFresh();
  store.initialize();
  const rawDb = new Database(dbPath);
  const longAudio = `prefix data:audio/wav;base64,${'A'.repeat(600)}== suffix`;
  rawDb.prepare(`
    INSERT INTO tool_call_records (id, tool_name, started_at, started_at_ms, status, success, call_content_json, return_content_json)
    VALUES ('leg-aud', 'AudioTool', '2027-01-01T00:00:00.000Z', 1000, 'success', 1, '{}', ?)
  `).run(JSON.stringify({ text: longAudio }));
  rawDb.close();

  const rec = store.getRecordById('leg-aud', { maxChars: 200 });
  assert.equal(rec.truncated, false);
  assert.equal(rec.sanitized, true);
  assert.equal(rec.returnContent.text, 'prefix [已省略内联音频数据: audio/wav] suffix');

  // Parameterized audio/video MIME (e.g. ;codecs=opus) must also fold cleanly.
  assert.equal(
    foldInlineBase64(`clip data:audio/webm;codecs=opus;base64,${b64} end`),
    'clip [已省略内联音频数据: audio/webm] end'
  );
  assert.equal(
    foldInlineBase64(`vid data:video/webm;codecs="vp8, opus";base64,${b64} end`),
    'vid [已省略内联视频数据: video/webm] end'
  );
});

test('Gate 1 polish: forbidden keys skipped symmetrically & malformed small ftyp boxSize does not overscan to avif', () => {
  // Forbidden keys (__proto__, constructor, prototype) must not be extracted as unrestorable assets.
  const payload = JSON.parse(`{"__proto__":{"img":"${PNG_DATA_URI}"},"constructor":{"img":"${PNG_DATA_URI}"},"safe":"${PNG_DATA_URI}"}`);
  const extracted = extractStructuredMedia(payload, { captureMultimodal: true });
  assert.equal(extracted.assets.length, 1);
  assert.equal(extracted.assets[0].jsonPath, '/safe');
  const blobMap = new Map(extracted.blobs.map(b => [b.sha256, { data: b.data, mime: b.mimeType }]));
  const restored = restoreStructuredMedia(extracted.rewrittenPayload, extracted.assets, blobMap);
  assert.equal(restored.safe, PNG_DATA_URI);

  // Malformed ftyp boxSize=12 followed by trailing 'avif' bytes must NOT be misclassified as safe-raster AVIF.
  const forgedFtyp = Buffer.alloc(24, 0);
  forgedFtyp.writeUInt32BE(12, 0);
  forgedFtyp.write('ftyp', 4, 'ascii');
  forgedFtyp.write('isom', 8, 'ascii');
  forgedFtyp.write('avif', 16, 'ascii');
  const sniffed = sniffMediaMime(forgedFtyp, 'image/avif');
  assert.equal(sniffed.mime, 'video/mp4');
  assert.equal(sniffed.isSafeRaster, false);
});

test('Gate 2 P1: cold-start cleanupExpired with autoCleanupEnabled does not recursively bypass single-flight lock', async (t) => {
  const { dbPath, loadFresh } = setupStoreEnv(t, 'vcp-media-cold-cleanup-', {
    retentionDays: 1,
    autoCleanupEnabled: true
  });

  // Seed 5 expired records (including one with a stored PNG blob) using a first instance, then shut down.
  const seeder = loadFresh();
  seeder.initialize();
  const oldMs = Date.now() - 5 * 24 * 60 * 60 * 1000;
  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    const h = seeder.beginRecord({ toolName: `ColdTool${i}`, args: {} });
    seeder.finishRecord(h, {
      success: true,
      result: i === 0 ? { image_url: { url: PNG_DATA_URI } } : { ok: i }
    });
    ids.push(h.id);
  }
  seeder.shutdown();

  const rawDb = new Database(dbPath);
  const placeholders = ids.map(() => '?').join(', ');
  rawDb.prepare(`UPDATE tool_call_records SET started_at_ms = ? WHERE id IN (${placeholders})`).run(oldMs, ...ids);
  rawDb.close();

  // Cold-start a fresh module instance (mode='none') and invoke cleanupExpired directly before initialize().
  const coldStore = loadFresh();
  const p1 = coldStore.cleanupExpired({ batchSize: 2 });
  const p2 = coldStore.cleanupExpired({ batchSize: 2 });
  assert.equal(p1, p2, 'cold-start concurrent cleanupExpired calls must share the same single-flight promise');
  const res = await p1;
  assert.equal(res.deleted, 5, 'must report all 5 expired records deleted without re-entrant loop stealing batches');
  assert.equal(res.blobsDeleted, 1, 'must delete the orphan blob exactly once');
  assert.equal(coldStore.queryRecords({}).total, 0);
});
