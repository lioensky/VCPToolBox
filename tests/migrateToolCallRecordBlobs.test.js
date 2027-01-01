'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'migrate-tool-call-record-blobs.js');
const { parseCliArgs, runMigration, verifyMigratedAssets } = require(SCRIPT_PATH);

const PNG_BUF = Buffer.from([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
]);
const WAV_BUF = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00', 'latin1');
const SVG_BUF = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>', 'utf8');

const PNG_B64 = PNG_BUF.toString('base64');
const WAV_B64 = WAV_BUF.toString('base64');
const SVG_B64 = SVG_BUF.toString('base64');
const PNG_SHA = crypto.createHash('sha256').update(PNG_BUF).digest('hex');

async function createFixtureEnv(t, { withLegacyImages = true } = {}) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tcr-migrate-test-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const dbPath = path.join(tmpDir, 'tool-call-records.sqlite3');
  const imageDir = path.join(tmpDir, 'image', 'tool-call-records');

  const db = new Database(dbPath);
  db.exec(`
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
  `);

  const insert = db.prepare(`
    INSERT INTO tool_call_records (
      id, tool_name, started_at, started_at_ms, status, success,
      call_content_json, return_content_json, has_multimodal
    ) VALUES (?, ?, '2027-01-01T00:00:00.000Z', 1798761600000, 'success', 1, ?, ?, ?)
  `);

  // 1. Real multimodal in BOTH call & return (same PNG duplicated to verify dedup)
  insert.run(
    'tcr-mig-001',
    'ImageTool',
    JSON.stringify({ tool_name: 'ImageTool', arguments: { ref_image: `data:image/png;base64,${PNG_B64}` } }),
    JSON.stringify({ content: [{ type: 'image', data: PNG_B64, mimeType: 'image/png' }] }),
    1
  );

  // 2. Real multimodal audio (inline_data) + spoofed SVG data URI
  insert.run(
    'tcr-mig-002',
    'MediaTool',
    JSON.stringify({ tool_name: 'MediaTool', arguments: { prompt: 'hello' } }),
    JSON.stringify({
      inline_data: { mime_type: 'audio/wav', data: WAV_B64 },
      image_url: { url: `data:image/png;base64,${SVG_B64}` }
    }),
    1
  );

  // 3. False has_multimodal=1 with plain-text SVG markup (no A-class structured media)
  insert.run(
    'tcr-mig-003-svg-text',
    'FileOperator',
    JSON.stringify({ tool_name: 'FileOperator', arguments: { path: 'icons.md' } }),
    JSON.stringify({ original_plugin_output: '<svg width="10"></svg>\n'.repeat(10) }),
    1
  );

  // 4. Normal code text mentioning "b64_json" (false-positive LIKE match, has_multimodal=0)
  insert.run(
    'tcr-mig-004-code',
    'CodeSearcher',
    JSON.stringify({ tool_name: 'CodeSearcher', arguments: { query: 'b64_json' } }),
    JSON.stringify({ original_plugin_output: 'const x = obj.b64_json;' }),
    0
  );

  db.close();

  if (withLegacyImages) {
    const sub = path.join(imageDir, 'tcr-mig-003-svg-text');
    await fsp.mkdir(sub, { recursive: true });
    await fsp.writeFile(path.join(sub, '01-old.svg'), '<svg></svg>');
    await fsp.writeFile(path.join(sub, '02-old.png'), PNG_BUF);
  }

  return { tmpDir, dbPath, imageDir };
}

test('migrate-tool-call-record-blobs: dry-run performs zero DB/FS writes and reports plan accurately', async (t) => {
  const { dbPath, imageDir } = await createFixtureEnv(t);
  const report = runMigration({
    dbPath,
    imageDir,
    apply: false,
    batchSize: 2,
    cleanLegacyImages: true,
    enableAutoVacuum: true
  });

  assert.equal(report.mode, 'dry-run');
  assert.equal(report.assetsTablesExisted, false);
  assert.equal(report.migratedRecords, 2);
  assert.equal(report.migratedAssets, 4);
  assert.equal(report.migratedBlobs, 3); // PNG (deduped), WAV, SVG
  assert.equal(report.calibratedRecords, 1);
  assert.equal(report.untouchedCandidates, 1);
  assert.equal(report.autoVacuum.before, 0);
  assert.equal(report.autoVacuum.skippedReason, 'dry_run');
  assert.equal(report.legacyImages.files, 2);
  assert.equal(report.legacyImages.cleaned, false);
  assert.equal(report.legacyImages.skippedReason, 'dry_run');

  // Verify DB tables were NOT created and legacy files still exist
  const db = new Database(dbPath, { readonly: true });
  const tableNames = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  assert.equal(tableNames.includes('tool_call_record_assets'), false);
  assert.equal(db.prepare('SELECT has_multimodal FROM tool_call_records WHERE id=?').get('tcr-mig-003-svg-text').has_multimodal, 1);
  db.close();
  assert.equal(fs.existsSync(path.join(imageDir, 'tcr-mig-003-svg-text', '01-old.svg')), true);
});

test('migrate-tool-call-record-blobs: batched apply, idempotency, calibration, cleanup, and auto_vacuum', async (t) => {
  const { dbPath, imageDir } = await createFixtureEnv(t);

  // First apply (small batch size = 2)
  const run1 = runMigration({
    dbPath,
    imageDir,
    apply: true,
    batchSize: 2,
    cleanLegacyImages: true,
    enableAutoVacuum: true
  });

  assert.equal(run1.mode, 'apply');
  assert.equal(run1.migratedRecords, 2);
  assert.equal(run1.migratedAssets, 4);
  assert.equal(run1.migratedBlobs, 3);
  assert.equal(run1.calibratedRecords, 1);
  assert.equal(run1.errors.length, 0);
  assert.equal(run1.parseErrors.length, 0);
  assert.equal(run1.verification.ok, true);
  assert.equal(run1.verification.checkedAssets, 4);
  assert.equal(run1.verification.verifiedUniqueBlobs, 3);
  assert.equal(run1.legacyImages.cleaned, true);
  assert.equal(run1.legacyImages.deletedFiles, 2);
  assert.ok(run1.legacyImages.freedBytes > 0);
  assert.equal(run1.autoVacuum.before, 0);
  assert.equal(run1.autoVacuum.after, 2);
  assert.equal(run1.autoVacuum.changed, true);

  // Inspect migrated DB state
  const db = new Database(dbPath, { readonly: true });
  const rec1 = db.prepare('SELECT call_content_json, return_content_json, has_multimodal FROM tool_call_records WHERE id=?').get('tcr-mig-001');
  assert.equal(rec1.has_multimodal, 1);
  assert.match(JSON.parse(rec1.call_content_json).arguments.ref_image, /^\[已外置图片: image\/png,/);
  assert.match(JSON.parse(rec1.return_content_json).content[0].data, /^\[已外置图片: image\/png,/);

  const svgRec = db.prepare('SELECT has_multimodal FROM tool_call_records WHERE id=?').get('tcr-mig-003-svg-text');
  assert.equal(svgRec.has_multimodal, 0, 'Plain-text SVG record must be calibrated back to 0');

  const pngBlob = db.prepare('SELECT mime_type, bytes FROM tool_call_record_blobs WHERE sha256=?').get(PNG_SHA);
  assert.equal(pngBlob.mime_type, 'image/png');
  assert.equal(pngBlob.bytes, PNG_BUF.length);

  const svgBlob = db.prepare('SELECT mime_type FROM tool_call_record_blobs WHERE sha256=?').get(
    crypto.createHash('sha256').update(SVG_BUF).digest('hex')
  );
  assert.equal(svgBlob.mime_type, 'image/svg+xml', 'Spoofed SVG must store authoritative image/svg+xml');
  db.close();

  // Legacy files removed, root dir retained
  assert.equal(fs.existsSync(imageDir), true);
  assert.deepEqual(fs.readdirSync(imageDir), []);

  // Second apply is strictly idempotent and skips redundant VACUUM
  const run2 = runMigration({
    dbPath,
    imageDir,
    apply: true,
    batchSize: 2,
    cleanLegacyImages: true,
    enableAutoVacuum: true
  });
  assert.equal(run2.migratedRecords, 0);
  assert.equal(run2.migratedAssets, 0);
  assert.equal(run2.calibratedRecords, 0);
  assert.equal(run2.verification.ok, true);
  assert.equal(run2.verification.checkedAssets, 4);
  assert.equal(run2.autoVacuum.skippedReason, 'already_incremental');
  assert.equal(run2.autoVacuum.changed, false);
});

test('migrate-tool-call-record-blobs: verification failure blocks legacy image cleanup and exits non-zero', async (t) => {
  const { dbPath, imageDir } = await createFixtureEnv(t);

  // First migrate cleanly without cleaning legacy images
  const first = runMigration({ dbPath, imageDir, apply: true });
  assert.equal(first.verification.ok, true);
  assert.equal(fs.existsSync(path.join(imageDir, 'tcr-mig-003-svg-text', '01-old.svg')), true);

  // Corrupt stored BLOB bytes to trigger SHA-256 verification failure
  const db = new Database(dbPath);
  const corrupted = Buffer.from(PNG_BUF);
  corrupted[corrupted.length - 1] ^= 0xFF;
  db.prepare('UPDATE tool_call_record_blobs SET data = ? WHERE sha256 = ?').run(corrupted, PNG_SHA);
  db.close();

  // Run via CLI subprocess to confirm non-zero exit code and blocked deletion
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [
      SCRIPT_PATH,
      '--db', dbPath,
      '--image-dir', imageDir,
      '--apply',
      '--clean-legacy-images'
    ], { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    exitCode = err.status;
    const parsed = JSON.parse(err.stdout);
    assert.equal(parsed.verification.ok, false);
    assert.equal(parsed.legacyImages.cleaned, false);
    assert.equal(parsed.legacyImages.skippedReason, 'verification_failed');
  }
  assert.equal(exitCode, 1);
  assert.equal(fs.existsSync(path.join(imageDir, 'tcr-mig-003-svg-text', '01-old.svg')), true);

  // --help works cleanly
  const helpOut = execFileSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /--dry-run/);
  assert.match(helpOut, /--enable-auto-vacuum/);
  assert.match(helpOut, /stop the server first/i);
});

test('migrate-tool-call-record-blobs: enforces explicit Fail-Closed paths, refuses unsafe imageDir, and avoids duplicate missing-record errors', async (t) => {
  const { tmpDir, dbPath, imageDir } = await createFixtureEnv(t);

  // parseCliArgs must not pre-fill production defaults and must reject blank paths (no silent cwd fallback)
  const parsedEmpty = parseCliArgs([]);
  assert.equal(parsedEmpty.dbPath, null);
  assert.equal(parsedEmpty.imageDir, null);
  assert.throws(() => parseCliArgs(['--db', '']), /non-empty path/i);
  assert.throws(() => parseCliArgs(['--db=   ']), /non-empty path/i);
  assert.throws(() => parseCliArgs(['--image-dir', '   ']), /non-empty path/i);

  // Refuse cleaning a parent directory of PROJECT_ROOT (or ancestor of prod imageDir like image/) even when dbPath is elsewhere
  const projectParent = path.resolve(__dirname, '..', '..');
  const parentReport = runMigration({
    dbPath,
    imageDir: projectParent,
    apply: true,
    cleanLegacyImages: true
  });
  assert.equal(parentReport.legacyImages.cleaned, false);
  assert.equal(parentReport.legacyImages.skippedReason, 'invalid_path');

  const prodImagesParent = path.resolve(__dirname, '..', 'image');
  const imagesParentReport = runMigration({
    dbPath,
    imageDir: prodImagesParent,
    apply: true,
    cleanLegacyImages: true
  });
  assert.equal(imagesParentReport.legacyImages.cleaned, false);
  assert.equal(imagesParentReport.legacyImages.skippedReason, 'invalid_path');

  // CLI rejects non-prod DB targeting a descendant or ancestor of prod legacy image dir (outside whitelist)
  const prodImageSubdir = path.resolve(__dirname, '..', 'image', 'tool-call-records', 'sub');
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT_PATH, '--db', dbPath, '--image-dir', prodImageSubdir, '--clean-legacy-images'], {
      encoding: 'utf8',
      stdio: 'pipe'
    }),
    (err) => err.status === 2 && /outside whitelist/i.test(err.stderr)
  );

  // Programmatic API also refuses non-prod DB targeting PROD_DEFAULT_IMAGE_DIR itself
  const prodImageDir = path.resolve(__dirname, '..', 'image', 'tool-call-records');
  const prodDirReport = runMigration({
    dbPath,
    imageDir: prodImageDir,
    apply: true,
    cleanLegacyImages: true
  });
  assert.equal(prodDirReport.legacyImages.cleaned, false);
  assert.equal(prodDirReport.legacyImages.skippedReason, 'invalid_path');

  // Whitelist rejects arbitrary directory outside PROJECT_ROOT and os.tmpdir(), and rejects os.tmpdir() itself
  for (const outsideDir of [os.homedir(), os.tmpdir()]) {
    const outsideReport = runMigration({
      dbPath,
      imageDir: outsideDir,
      apply: true,
      cleanLegacyImages: true
    });
    assert.equal(outsideReport.legacyImages.cleaned, false);
    assert.equal(outsideReport.legacyImages.skippedReason, 'invalid_path');
  }

  // Fail-Closed: runMigration requires explicit non-empty dbPath
  assert.throws(() => runMigration({}), /explicit non-empty dbPath/i);
  assert.throws(() => runMigration({ dbPath: '   ' }), /explicit non-empty dbPath/i);

  // Omitting imageDir without cleanup never inspects production DEFAULT_IMAGE_DIR
  const noDirReport = runMigration({ dbPath, apply: false });
  assert.equal(noDirReport.imageDir, null);
  assert.equal(noDirReport.legacyImages.exists, false);
  assert.equal(noDirReport.legacyImages.skippedReason, 'no_image_dir');

  // Refuse cleaning when imageDir is omitted (never fall back to live DEFAULT_IMAGE_DIR)
  assert.throws(
    () => runMigration({ dbPath, apply: true, cleanLegacyImages: true }),
    /explicit imageDir/i
  );

  // CLI rejects non-default --db + --clean-legacy-images without explicit --image-dir
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT_PATH, '--db', dbPath, '--clean-legacy-images'], {
      encoding: 'utf8',
      stdio: 'pipe'
    }),
    (err) => err.status !== 0 && /explicit imageDir/i.test(err.stderr)
  );

  // VCP_TOOL_CALL_RECORDS_DB_PATH pointing to a non-prod DB must never bind prod DEFAULT_IMAGE_DIR
  const envDryOut = execFileSync(process.execPath, [SCRIPT_PATH, '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath }
  });
  const envDryReport = JSON.parse(envDryOut);
  assert.equal(envDryReport.imageDir, null);
  assert.equal(envDryReport.legacyImages.skippedReason, 'no_image_dir');
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT_PATH, '--clean-legacy-images'], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath }
    }),
    (err) => err.status !== 0 && /explicit imageDir/i.test(err.stderr)
  );

  // Refuse cleaning directory that contains dbPath
  const unsafeReport = runMigration({
    dbPath,
    imageDir: tmpDir,
    apply: true,
    cleanLegacyImages: true
  });
  assert.equal(unsafeReport.legacyImages.cleaned, false);
  assert.equal(unsafeReport.legacyImages.skippedReason, 'invalid_path');
  assert.equal(fs.existsSync(dbPath), true);

  // Refuse cleaning symlinked imageDir (both programmatic API and CLI pre-migration gate)
  const symlinkDir = path.join(tmpDir, 'legacy-symlink');
  fs.symlinkSync(imageDir, symlinkDir);
  const symReport = runMigration({
    dbPath,
    imageDir: symlinkDir,
    apply: true,
    cleanLegacyImages: true
  });
  assert.equal(symReport.legacyImages.cleaned, false);
  assert.equal(symReport.legacyImages.skippedReason, 'invalid_path');
  assert.equal(fs.existsSync(path.join(imageDir, 'tcr-mig-003-svg-text', '01-old.svg')), true);

  // CLI rejects symlinked imageDir with exit 2 BEFORE migrating the database
  const freshEnv = await createFixtureEnv(t);
  const freshSymlink = path.join(freshEnv.tmpDir, 'fresh-symlink');
  fs.symlinkSync(freshEnv.imageDir, freshSymlink);
  assert.throws(
    () => execFileSync(process.execPath, [
      SCRIPT_PATH,
      '--db', freshEnv.dbPath,
      '--image-dir', freshSymlink,
      '--apply',
      '--clean-legacy-images'
    ], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err.status === 2 && /outside whitelist/i.test(err.stderr)
  );
  const untouchedDb = new Database(freshEnv.dbPath, { readonly: true });
  const freshTables = untouchedDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  untouchedDb.close();
  assert.equal(freshTables.includes('tool_call_record_assets'), false);

  // Read-only dry-run inspects real non-tmpdir directories accurately without lying that they are empty
  const readOnlyOutside = runMigration({ dbPath, imageDir: __dirname, apply: false });
  assert.equal(readOnlyOutside.legacyImages.exists, true);
  assert.ok(readOnlyOutside.legacyImages.files > 0);
  assert.equal(readOnlyOutside.legacyImages.cleaned, false);
  assert.equal(readOnlyOutside.legacyImages.skippedReason, null);

  // Read-only dry-run reports invalid_path for symlink and broken symlink
  const symDry = runMigration({ dbPath, imageDir: symlinkDir, apply: false });
  assert.equal(symDry.legacyImages.exists, false);
  assert.equal(symDry.legacyImages.skippedReason, 'invalid_path');

  const brokenSym = path.join(tmpDir, 'broken-symlink');
  fs.symlinkSync(path.join(tmpDir, 'does-not-exist'), brokenSym);
  const brokenSymDry = runMigration({ dbPath, imageDir: brokenSym, apply: false });
  assert.equal(brokenSymDry.legacyImages.exists, false);
  assert.equal(brokenSymDry.legacyImages.skippedReason, 'invalid_path');

  // dry-run + cleanLegacyImages surfaces invalid_path instead of masking it as dry_run
  const outsideDryClean = runMigration({
    dbPath,
    imageDir: __dirname,
    apply: false,
    cleanLegacyImages: true
  });
  assert.equal(outsideDryClean.legacyImages.skippedReason, 'invalid_path');
  assert.equal(outsideDryClean.errors.length, 0);

  // Directory name starting with ".." inside os.tmpdir() is not falsely rejected
  const dotdotDir = path.join(tmpDir, '..weird');
  await fsp.mkdir(dotdotDir, { recursive: true });
  await fsp.writeFile(path.join(dotdotDir, 'sample.txt'), 'ok');
  const dotdotReport = runMigration({
    dbPath: freshEnv.dbPath,
    imageDir: dotdotDir,
    apply: true,
    cleanLegacyImages: true
  });
  assert.equal(dotdotReport.legacyImages.cleaned, true);
  assert.equal(dotdotReport.legacyImages.deletedFiles, 1);

  // Dry-run with --enable-auto-vacuum keeps autoVacuum.after populated
  const dryVac = runMigration({ dbPath, imageDir, apply: false, enableAutoVacuum: true });
  assert.equal(dryVac.autoVacuum.after, dryVac.autoVacuum.before);
  assert.equal(dryVac.autoVacuum.skippedReason, 'dry_run');

  // Orphan assets sharing a missing record_id emit exactly one missing-record error (no spurious JSON parse error)
  const db = new Database(dbPath);
  db.pragma('foreign_keys = OFF');
  db.prepare(`
    INSERT INTO tool_call_record_assets (record_id, field, slot_index, json_path, encoding, declared_mime, media_kind, status, sha256, bytes)
    VALUES
      ('ghost-rec', 'call', 0, '/a', 'data_uri', 'image/png', 'image', 'redacted', NULL, NULL),
      ('ghost-rec', 'return', 0, '/b', 'data_uri', 'image/png', 'image', 'redacted', NULL, NULL)
  `).run();
  const v = verifyMigratedAssets(db, ['ghost-rec']);
  db.close();
  assert.equal(v.ok, false);
  assert.equal(v.errors.length, 1);
  assert.match(v.errors[0], /missing record_id=ghost-rec/);
});

test('Gate 2 P1: skips status=running records in dry-run and apply, then migrates cleanly once finished', async (t) => {
  const { dbPath } = await createFixtureEnv(t, { withLegacyImages: false });
  const callWithPng = JSON.stringify({
    tool_name: 'RunningImgTool',
    arguments: { img: `data:image/png;base64,${PNG_B64}` }
  });
  const callFalseMultimodal = JSON.stringify({
    tool_name: 'RunningTextTool',
    arguments: { q: 'hello' }
  });

  const db = new Database(dbPath);
  db.prepare(`
    INSERT INTO tool_call_records (
      id, tool_name, started_at, started_at_ms, status, success,
      call_content_json, return_content_json, has_multimodal
    ) VALUES
      ('tcr-running-img', 'RunningImgTool', '2027-01-01T00:00:00.000Z', 1798761600000, 'running', 0, ?, NULL, 1),
      ('tcr-running-cal', 'RunningTextTool', '2027-01-01T00:00:00.000Z', 1798761600000, 'running', 0, ?, NULL, 1)
  `).run(callWithPng, callFalseMultimodal);
  db.close();

  const dry = runMigration({ dbPath, apply: false });
  assert.equal(dry.migratedRecords, 2, 'dry-run must exclude running records');
  assert.equal(dry.calibratedRecords, 1, 'dry-run must not calibrate running records');

  const firstApply = runMigration({ dbPath, apply: true });
  assert.equal(firstApply.migratedRecords, 2);
  assert.equal(firstApply.calibratedRecords, 1);
  assert.equal(firstApply.verification.ok, true);

  // Verify running records were completely untouched (no assets, no return overwrite, no calibration)
  const checkDb = new Database(dbPath);
  const runImgBefore = checkDb.prepare('SELECT status, call_content_json, return_content_json, has_multimodal FROM tool_call_records WHERE id = ?').get('tcr-running-img');
  const runCalBefore = checkDb.prepare('SELECT status, has_multimodal FROM tool_call_records WHERE id = ?').get('tcr-running-cal');
  const runAssetsBefore = checkDb.prepare("SELECT COUNT(*) AS c FROM tool_call_record_assets WHERE record_id IN ('tcr-running-img', 'tcr-running-cal')").get().c;
  assert.equal(runImgBefore.status, 'running');
  assert.equal(runImgBefore.call_content_json, callWithPng);
  assert.equal(runImgBefore.return_content_json, null);
  assert.equal(runCalBefore.has_multimodal, 1);
  assert.equal(runAssetsBefore, 0);

  // Simulate main server finishing both records with real return_content_json
  const finishedReturn = JSON.stringify({ result: 'completed-ok', count: 42 });
  checkDb.prepare(`
    UPDATE tool_call_records
    SET status = 'success', success = 1, return_content_json = ?
    WHERE id IN ('tcr-running-img', 'tcr-running-cal')
  `).run(finishedReturn);
  checkDb.close();

  // Re-run migration: finished records are migrated/calibrated cleanly and return_content_json is preserved intact
  const secondApply = runMigration({ dbPath, apply: true });
  assert.equal(secondApply.migratedRecords, 1);
  assert.equal(secondApply.calibratedRecords, 1);
  assert.equal(secondApply.verification.ok, true);

  const afterDb = new Database(dbPath, { readonly: true });
  const runImgAfter = afterDb.prepare('SELECT call_content_json, return_content_json, has_multimodal FROM tool_call_records WHERE id = ?').get('tcr-running-img');
  const runCalAfter = afterDb.prepare('SELECT return_content_json, has_multimodal FROM tool_call_records WHERE id = ?').get('tcr-running-cal');
  afterDb.close();
  assert.ok(runImgAfter.call_content_json.includes('[已外置图片:'));
  assert.equal(runImgAfter.return_content_json, finishedReturn, 'return_content_json must stay intact');
  assert.equal(runImgAfter.has_multimodal, 1);
  assert.equal(runCalAfter.return_content_json, finishedReturn);
  assert.equal(runCalAfter.has_multimodal, 0);
});
