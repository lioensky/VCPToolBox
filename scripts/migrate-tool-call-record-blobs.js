#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  DEFAULT_MAX_BLOB_BYTES,
  extractStructuredMedia,
  parseJsonPointer
} = require('../modules/toolCallRecordMedia');

const PROJECT_ROOT = path.join(__dirname, '..');
// Production defaults are resolved exclusively in the top-level CLI entry main(), never in runMigration().
const PROD_DEFAULT_DB_PATH = path.join(PROJECT_ROOT, 'config', 'tool-call-records.sqlite3');
const PROD_DEFAULT_IMAGE_DIR = path.join(PROJECT_ROOT, 'image', 'tool-call-records');
const DEFAULT_BATCH_SIZE = 20;
const MAX_BATCH_SIZE = 500;
const DEFAULT_BUSY_TIMEOUT_MS = 10000;

const AUTO_VACUUM_LABELS = Object.freeze({
  0: 'NONE',
  1: 'FULL',
  2: 'INCREMENTAL'
});

const ASSETS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS tool_call_record_blobs (
    sha256 TEXT PRIMARY KEY,
    mime_type TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK(bytes >= 0),
    created_at_ms INTEGER NOT NULL,
    data BLOB NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tool_call_record_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id TEXT NOT NULL REFERENCES tool_call_records(id) ON DELETE CASCADE,
    field TEXT NOT NULL CHECK(field IN ('call','return')),
    slot_index INTEGER NOT NULL,
    json_path TEXT NOT NULL,
    encoding TEXT NOT NULL CHECK(encoding IN ('data_uri','raw_base64')),
    declared_mime TEXT,
    media_kind TEXT NOT NULL CHECK(media_kind IN ('image','audio','video')),
    status TEXT NOT NULL CHECK(status IN ('stored','redacted','oversized','failed')),
    sha256 TEXT REFERENCES tool_call_record_blobs(sha256) ON DELETE RESTRICT,
    bytes INTEGER,
    UNIQUE(record_id, field, slot_index),
    CHECK (
      (status = 'stored' AND sha256 IS NOT NULL AND bytes IS NULL) OR
      (status = 'oversized' AND sha256 IS NULL AND bytes IS NOT NULL AND bytes >= 0) OR
      (status IN ('redacted', 'failed') AND sha256 IS NULL)
    )
  );

  CREATE INDEX IF NOT EXISTS idx_assets_sha256 ON tool_call_record_assets(sha256) WHERE sha256 IS NOT NULL;
`;

function candidateWhereSql(hasAssetsTable) {
  const notExistsClause = hasAssetsTable
    ? 'AND NOT EXISTS (SELECT 1 FROM tool_call_record_assets a WHERE a.record_id = tool_call_records.id)'
    : '';
  return `
    WHERE rowid > @lastRowid
      AND status IS NOT 'running'
      ${notExistsClause}
      AND (
        has_multimodal = 1
        OR call_content_json LIKE '%data:image/%'
        OR call_content_json LIKE '%data:audio/%'
        OR call_content_json LIKE '%data:video/%'
        OR call_content_json LIKE '%inline_data%'
        OR call_content_json LIKE '%inlineData%'
        OR call_content_json LIKE '%b64_json%'
        OR call_content_json LIKE '%"type":"image"%'
        OR call_content_json LIKE '%"type": "image"%'
        OR call_content_json LIKE '%"type":"audio"%'
        OR call_content_json LIKE '%"type": "audio"%'
        OR call_content_json LIKE '%"type":"video"%'
        OR call_content_json LIKE '%"type": "video"%'
        OR return_content_json LIKE '%data:image/%'
        OR return_content_json LIKE '%data:audio/%'
        OR return_content_json LIKE '%data:video/%'
        OR return_content_json LIKE '%inline_data%'
        OR return_content_json LIKE '%inlineData%'
        OR return_content_json LIKE '%b64_json%'
        OR return_content_json LIKE '%"type":"image"%'
        OR return_content_json LIKE '%"type": "image"%'
        OR return_content_json LIKE '%"type":"audio"%'
        OR return_content_json LIKE '%"type": "audio"%'
        OR return_content_json LIKE '%"type":"video"%'
        OR return_content_json LIKE '%"type": "video"%'
      )
    ORDER BY rowid ASC
    LIMIT @batchSize
  `;
}

function formatHelpText() {
  return [
    'Usage: node scripts/migrate-tool-call-record-blobs.js [options]',
    '',
    'Offline migration tool for VCP tool_call_records multimodal BLOB externalization.',
    'By default this script runs in READ-ONLY --dry-run mode (0 DB writes, 0 FS writes).',
    '',
    'Options:',
    `  --db <path>                   SQLite DB path (CLI default: config/tool-call-records.sqlite3)`,
    `  --image-dir <path>            Legacy image cache directory (CLI default: image/tool-call-records with default --db)`,
    '  --apply                       Execute writes (omit for read-only --dry-run)',
    `  --batch-size <N>              Batch size for keyset pagination (default: ${DEFAULT_BATCH_SIZE}, max: ${MAX_BATCH_SIZE})`,
    `  --max-blob-bytes <N>          Max single BLOB size in bytes (default: ${DEFAULT_MAX_BLOB_BYTES})`,
    '  --capture-multimodal <bool>   Store externalized bytes (true) or redact (false) (default: true)',
    '  --clean-legacy-images         After --apply AND 100% readback verification, remove legacy files in --image-dir',
    '                                (whitelist: default DB + image/tool-call-records pair, or dedicated dir under os.tmpdir())',
    '  --enable-auto-vacuum          After --apply, switch SQLite to PRAGMA auto_vacuum = INCREMENTAL; VACUUM;',
    '                                WARNING: requires exclusive DB lock & full DB rewrite; stop the server first.',
    '  --help, -h                    Show this help message',
    '',
    'Safety notes:',
    '  - Always stop the running server or ensure no concurrent writers before using --apply.',
    '  - --clean-legacy-images is blocked and exits non-zero if any verification check fails.',
    '  - Re-running with --apply is idempotent (records with existing assets are skipped).'
  ].join('\n');
}

function parseBooleanFlag(raw, flagName) {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`Invalid boolean value "${raw}" for ${flagName}. Use true or false.`);
}

function parsePositiveIntFlag(raw, flagName, min, max) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || (max !== null && n > max)) {
    throw new Error(`Invalid integer value "${raw}" for ${flagName}. Expected ${min}..${max ?? 'inf'}.`);
  }
  return n;
}

function parseCliArgs(argv) {
  const opts = {
    help: false,
    apply: false,
    dbPath: null,
    imageDir: null,
    batchSize: DEFAULT_BATCH_SIZE,
    maxBlobBytes: DEFAULT_MAX_BLOB_BYTES,
    captureMultimodal: true,
    cleanLegacyImages: false,
    enableAutoVacuum: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--apply') {
      opts.apply = true;
      continue;
    }
    if (arg === '--dry-run') {
      opts.apply = false;
      continue;
    }
    if (arg === '--clean-legacy-images') {
      opts.cleanLegacyImages = true;
      continue;
    }
    if (arg === '--enable-auto-vacuum') {
      opts.enableAutoVacuum = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const readValue = () => {
      if (eqIdx >= 0) return arg.slice(eqIdx + 1);
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for option ${flag}.`);
      return argv[i];
    };

    const readNonEmptyPath = () => {
      const value = readValue();
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`Option ${flag} requires a non-empty path.`);
      }
      return path.resolve(value);
    };

    if (flag === '--db') {
      opts.dbPath = readNonEmptyPath();
    } else if (flag === '--image-dir') {
      opts.imageDir = readNonEmptyPath();
    } else if (flag === '--batch-size') {
      opts.batchSize = parsePositiveIntFlag(readValue(), flag, 1, MAX_BATCH_SIZE);
    } else if (flag === '--max-blob-bytes') {
      opts.maxBlobBytes = parsePositiveIntFlag(readValue(), flag, 1, null);
    } else if (flag === '--capture-multimodal') {
      opts.captureMultimodal = parseBooleanFlag(readValue(), flag);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function nowIso() {
  return new Date().toISOString();
}

function probeTables(db) {
  const names = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tool_call_records', 'tool_call_record_blobs', 'tool_call_record_assets')")
      .all()
      .map(r => r.name)
  );
  return {
    hasMainTable: names.has('tool_call_records'),
    hasAssetsTables: names.has('tool_call_record_blobs') && names.has('tool_call_record_assets')
  };
}

function parseJsonSafe(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function getAtJsonPointer(root, tokens) {
  let cursor = root;
  for (const token of tokens) {
    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9]\d*)$/.test(token)) return { found: false, value: undefined };
      const idx = Number(token);
      if (idx < 0 || idx >= cursor.length) return { found: false, value: undefined };
      cursor = cursor[idx];
    } else if (cursor && typeof cursor === 'object') {
      if (!Object.prototype.hasOwnProperty.call(cursor, token)) return { found: false, value: undefined };
      cursor = cursor[token];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cursor };
}

function insertBlobsAndAssets(db, recordId, field, blobs, assets, nowMs) {
  if (Array.isArray(blobs) && blobs.length > 0) {
    const insertBlob = db.prepare(`
      INSERT OR IGNORE INTO tool_call_record_blobs (sha256, mime_type, bytes, created_at_ms, data)
      VALUES (@sha256, @mimeType, @bytes, @createdAtMs, @data)
    `);
    for (const blob of blobs) {
      insertBlob.run({
        sha256: blob.sha256,
        mimeType: blob.mimeType,
        bytes: blob.bytes,
        createdAtMs: nowMs,
        data: blob.data
      });
    }
  }

  if (Array.isArray(assets) && assets.length > 0) {
    const insertAsset = db.prepare(`
      INSERT INTO tool_call_record_assets (
        record_id, field, slot_index, json_path, encoding,
        declared_mime, media_kind, status, sha256, bytes
      ) VALUES (
        @recordId, @field, @slotIndex, @jsonPath, @encoding,
        @declaredMime, @mediaKind, @status, @sha256, @bytes
      )
    `);
    for (const asset of assets) {
      const status = asset.status;
      insertAsset.run({
        recordId,
        field,
        slotIndex: asset.slotIndex,
        jsonPath: asset.jsonPath,
        encoding: asset.encoding,
        declaredMime: asset.declaredMime || null,
        mediaKind: asset.mediaKind,
        status,
        sha256: status === 'stored' ? asset.sha256 : null,
        bytes: status === 'oversized' ? asset.bytes : null
      });
    }
  }
}

function verifyMigratedAssets(db, recordIds = null) {
  const errors = [];
  const verifiedShas = new Set();
  const checkedRecordIds = new Set();

  const selectAssetBase = `
    SELECT id, record_id, field, slot_index, json_path, encoding, media_kind, status, sha256, bytes
    FROM tool_call_record_assets
  `;
  const selectRecord = db.prepare(`
    SELECT id, has_multimodal, call_content_json, return_content_json
    FROM tool_call_records
    WHERE id = ?
  `);
  const selectBlob = db.prepare(`
    SELECT sha256, bytes, data
    FROM tool_call_record_blobs
    WHERE sha256 = ?
  `);

  let assetRows = [];
  if (Array.isArray(recordIds)) {
    const uniqueIds = [...new Set(recordIds)];
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const chunk = uniqueIds.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db.prepare(`${selectAssetBase} WHERE record_id IN (${placeholders}) ORDER BY record_id, field, slot_index`).all(...chunk);
      assetRows.push(...rows);
    }
  } else {
    assetRows = db.prepare(`${selectAssetBase} ORDER BY record_id, field, slot_index`).all();
  }

  let currentRecordId = null;
  let currentRecordMissing = false;
  let currentParsed = { call: null, return: null };

  for (const asset of assetRows) {
    if (asset.record_id !== currentRecordId) {
      currentRecordId = asset.record_id;
      currentRecordMissing = false;
      currentParsed = { call: null, return: null };
      const rec = selectRecord.get(currentRecordId);
      if (!rec) {
        currentRecordMissing = true;
        errors.push(`Asset id=${asset.id} references missing record_id=${currentRecordId}`);
        continue;
      }
      checkedRecordIds.add(currentRecordId);
      if (rec.has_multimodal !== 1) {
        errors.push(`Record ${currentRecordId} has assets but has_multimodal=${rec.has_multimodal}`);
      }
      currentParsed = {
        call: parseJsonSafe(rec.call_content_json),
        return: parseJsonSafe(rec.return_content_json)
      };
    }

    if (currentRecordMissing) {
      continue;
    }

    const fieldParsed = asset.field === 'call' ? currentParsed.call : currentParsed.return;
    if (!fieldParsed || !fieldParsed.ok) {
      errors.push(`Record ${asset.record_id} field=${asset.field} JSON parse failed during verification`);
    } else {
      try {
        const tokens = parseJsonPointer(asset.json_path);
        const resolved = getAtJsonPointer(fieldParsed.value, tokens);
        if (!resolved.found || typeof resolved.value !== 'string' || !resolved.value.startsWith('[')) {
          errors.push(`Record ${asset.record_id} field=${asset.field} path=${asset.json_path} does not point to a placeholder string`);
        }
      } catch (err) {
        errors.push(`Record ${asset.record_id} field=${asset.field} invalid json_path=${asset.json_path}: ${err.message}`);
      }
    }

    if (asset.status === 'stored') {
      if (!asset.sha256) {
        errors.push(`Asset id=${asset.id} (${asset.record_id}) status=stored missing sha256`);
        continue;
      }
      if (!verifiedShas.has(asset.sha256)) {
        const blob = selectBlob.get(asset.sha256);
        if (!blob || blob.data == null) {
          errors.push(`Missing BLOB sha256=${asset.sha256} for asset id=${asset.id} (${asset.record_id})`);
          continue;
        }
        const buf = Buffer.isBuffer(blob.data) ? blob.data : Buffer.from(blob.data);
        if (buf.length !== blob.bytes) {
          errors.push(`BLOB byte length mismatch for sha256=${asset.sha256}: stored=${blob.bytes}, actual=${buf.length}`);
          continue;
        }
        const digest = crypto.createHash('sha256').update(buf).digest('hex');
        if (digest !== asset.sha256) {
          errors.push(`BLOB SHA-256 mismatch for sha256=${asset.sha256}: computed=${digest}`);
          continue;
        }
        verifiedShas.add(asset.sha256);
      }
    } else if (asset.status === 'oversized') {
      if (asset.sha256 !== null || asset.bytes === null || asset.bytes < 0) {
        errors.push(`Asset id=${asset.id} (${asset.record_id}) invalid oversized metadata`);
      }
    } else if (asset.status === 'redacted' || asset.status === 'failed') {
      if (asset.sha256 !== null) {
        errors.push(`Asset id=${asset.id} (${asset.record_id}) status=${asset.status} unexpectedly has sha256`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedRecords: checkedRecordIds.size,
    checkedAssets: assetRows.length,
    verifiedUniqueBlobs: verifiedShas.size,
    errors
  };
}

function resolveRealOrAbs(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrParentDir(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isStrictlyInsideDir(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Single cleanup whitelist shared by CLI main(), runMigration(), and cleanLegacyImageDir().
 * Allows only:
 *   1. The exact production pair (PROD_DEFAULT_DB_PATH + PROD_DEFAULT_IMAGE_DIR); or
 *   2. A dedicated real directory strictly inside os.tmpdir() that does not contain dbPath.
 */
function isAllowedCleanTarget(imageDir, dbPath = null) {
  if (typeof imageDir !== 'string' || imageDir.trim().length === 0) {
    return false;
  }
  const resolved = path.resolve(imageDir);
  if (resolved === path.parse(resolved).root) {
    return false;
  }
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      return false;
    }
  }
  const realDir = resolveRealOrAbs(resolved);
  if (realDir === path.parse(realDir).root) {
    return false;
  }
  const realDb = typeof dbPath === 'string' && dbPath.trim().length > 0
    ? resolveRealOrAbs(dbPath)
    : null;
  if (realDb && isSameOrParentDir(realDir, realDb)) {
    return false;
  }

  const realProdDb = resolveRealOrAbs(PROD_DEFAULT_DB_PATH);
  const realProdImageDir = resolveRealOrAbs(PROD_DEFAULT_IMAGE_DIR);
  if (realDb === realProdDb && realDir === realProdImageDir) {
    return true;
  }

  const realTmpDir = resolveRealOrAbs(os.tmpdir());
  return isStrictlyInsideDir(realTmpDir, realDir);
}

function inspectLegacyImageDir(imageDir) {
  const emptyStats = (invalidPath) => ({
    exists: false,
    invalidPath,
    files: 0,
    dirs: 0,
    symlinks: 0,
    totalBytes: 0
  });
  if (typeof imageDir !== 'string' || imageDir.trim().length === 0) {
    return emptyStats(true);
  }
  const resolved = path.resolve(imageDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(resolved);
  } catch (err) {
    return emptyStats(err.code !== 'ENOENT');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return emptyStats(true);
  }

  let files = 0;
  let dirs = 0;
  let symlinks = 0;
  let totalBytes = 0;

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks += 1;
      } else if (entry.isDirectory()) {
        dirs += 1;
        walk(full);
      } else if (entry.isFile()) {
        files += 1;
        totalBytes += fs.statSync(full).size;
      }
    }
  };
  walk(resolved);

  return {
    exists: true,
    invalidPath: false,
    files,
    dirs,
    symlinks,
    totalBytes
  };
}

function cleanLegacyImageDir(imageDir, options = {}) {
  if (!isAllowedCleanTarget(imageDir, options.dbPath)) {
    throw new Error(`Refusing to clean unsafe legacy image directory path: ${String(imageDir)}`);
  }
  const stats = inspectLegacyImageDir(imageDir);
  if (stats.invalidPath) {
    throw new Error(`Refusing to clean unsafe legacy image directory path: ${String(imageDir)}`);
  }
  if (!stats.exists) {
    return {
      cleaned: false,
      exists: false,
      deletedFiles: 0,
      deletedDirs: 0,
      deletedSymlinks: 0,
      freedBytes: 0
    };
  }

  const resolved = path.resolve(imageDir);
  for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
    const full = path.join(resolved, entry.name);
    fs.rmSync(full, { recursive: true, force: true });
  }

  return {
    cleaned: true,
    exists: true,
    deletedFiles: stats.files,
    deletedDirs: stats.dirs,
    deletedSymlinks: stats.symlinks,
    freedBytes: stats.totalBytes
  };
}

function runMigration(rawOptions = {}) {
  const hasExplicitDbPath = typeof rawOptions.dbPath === 'string' && rawOptions.dbPath.trim().length > 0;
  if (!hasExplicitDbPath) {
    throw new Error('runMigration requires an explicit non-empty dbPath.');
  }
  const hasExplicitImageDir = typeof rawOptions.imageDir === 'string' && rawOptions.imageDir.trim().length > 0;
  if (rawOptions.cleanLegacyImages === true && !hasExplicitImageDir) {
    throw new Error('Refusing --clean-legacy-images without an explicit imageDir.');
  }

  const opts = {
    dbPath: path.resolve(rawOptions.dbPath),
    imageDir: hasExplicitImageDir ? path.resolve(rawOptions.imageDir) : null,
    apply: rawOptions.apply === true,
    batchSize: rawOptions.batchSize ?? DEFAULT_BATCH_SIZE,
    maxBlobBytes: rawOptions.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES,
    captureMultimodal: rawOptions.captureMultimodal !== false,
    cleanLegacyImages: rawOptions.cleanLegacyImages === true,
    enableAutoVacuum: rawOptions.enableAutoVacuum === true
  };

  if (!fs.existsSync(opts.dbPath)) {
    throw new Error(`SQLite database not found: ${opts.dbPath}`);
  }

  const report = {
    mode: opts.apply ? 'apply' : 'dry-run',
    dbPath: opts.dbPath,
    imageDir: opts.imageDir,
    batchSize: opts.batchSize,
    maxBlobBytes: opts.maxBlobBytes,
    captureMultimodal: opts.captureMultimodal,
    assetsTablesExisted: false,
    autoVacuum: {
      before: null,
      beforeLabel: null,
      after: null,
      afterLabel: null,
      requested: opts.enableAutoVacuum,
      changed: false,
      skippedReason: null
    },
    scannedCandidates: 0,
    migratedRecords: 0,
    migratedAssets: 0,
    migratedBlobs: 0,
    migratedBytes: 0,
    calibratedRecords: 0,
    untouchedCandidates: 0,
    parseErrors: [],
    errors: [],
    verification: {
      performed: false,
      ok: true,
      checkedRecords: 0,
      checkedAssets: 0,
      verifiedUniqueBlobs: 0,
      errors: []
    },
    legacyImages: {
      requested: opts.cleanLegacyImages,
      exists: false,
      files: 0,
      dirs: 0,
      symlinks: 0,
      totalBytes: 0,
      cleaned: false,
      deletedFiles: 0,
      deletedDirs: 0,
      deletedSymlinks: 0,
      freedBytes: 0,
      skippedReason: null
    }
  };

  const db = new Database(opts.dbPath, opts.apply
    ? { fileMustExist: true }
    : { readonly: true, fileMustExist: true });

  const migratedRecordIds = [];
  const uniqueBlobShasInRun = new Set();

  try {
    if (opts.apply) {
      db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
      db.pragma('foreign_keys = ON');
    }

    const tablesBefore = probeTables(db);
    if (!tablesBefore.hasMainTable) {
      throw new Error('Table "tool_call_records" does not exist in target database.');
    }
    report.assetsTablesExisted = tablesBefore.hasAssetsTables;

    const autoVacuumBefore = db.pragma('auto_vacuum', { simple: true });
    report.autoVacuum.before = autoVacuumBefore;
    report.autoVacuum.beforeLabel = AUTO_VACUUM_LABELS[autoVacuumBefore] || String(autoVacuumBefore);

    if (opts.apply) {
      db.exec(ASSETS_SCHEMA_SQL);
    }

    const hasAssetsInQuery = opts.apply || tablesBefore.hasAssetsTables;
    const selectCandidates = db.prepare(`
      SELECT rowid, id, has_multimodal, call_content_json, return_content_json
      FROM tool_call_records
      ${candidateWhereSql(hasAssetsInQuery)}
    `);

    const hasExistingAssetsStmt = hasAssetsInQuery
      ? db.prepare('SELECT 1 FROM tool_call_record_assets WHERE record_id = ? LIMIT 1')
      : null;
    const updateRecordCallReturn = opts.apply
      ? db.prepare(`
          UPDATE tool_call_records
          SET call_content_json = CASE WHEN @updateCall = 1 THEN @callContentJson ELSE call_content_json END,
              return_content_json = CASE WHEN @updateReturn = 1 THEN @returnContentJson ELSE return_content_json END,
              has_multimodal = 1,
              updated_at = @updatedAt
          WHERE id = @id
            AND status IS NOT 'running'
            AND call_content_json IS @origCallJson
            AND return_content_json IS @origReturnJson
        `)
      : null;
    const calibrateFalseMultimodal = opts.apply
      ? db.prepare(`
          UPDATE tool_call_records
          SET has_multimodal = 0,
              updated_at = @updatedAt
          WHERE id = @id
            AND has_multimodal = 1
            AND status IS NOT 'running'
            AND call_content_json IS @origCallJson
            AND return_content_json IS @origReturnJson
        `)
      : null;

    let lastRowid = 0;
    while (true) {
      const batch = selectCandidates.all({ lastRowid, batchSize: opts.batchSize });
      if (batch.length === 0) break;
      lastRowid = batch[batch.length - 1].rowid;
      report.scannedCandidates += batch.length;

      const batchPlans = [];
      for (const row of batch) {
        const callParsed = parseJsonSafe(row.call_content_json);
        const returnParsed = parseJsonSafe(row.return_content_json);
        if (!callParsed.ok || !returnParsed.ok) {
          report.parseErrors.push({
            recordId: row.id,
            callError: callParsed.ok ? null : callParsed.error,
            returnError: returnParsed.ok ? null : returnParsed.error
          });
          continue;
        }

        let callExtracted;
        let returnExtracted;
        try {
          callExtracted = callParsed.value !== null
            ? extractStructuredMedia(callParsed.value, {
              captureMultimodal: opts.captureMultimodal,
              maxBlobBytes: opts.maxBlobBytes
            })
            : { rewrittenPayload: null, hasMultimodal: false, assets: [], blobs: [] };

          returnExtracted = returnParsed.value !== null
            ? extractStructuredMedia(returnParsed.value, {
              captureMultimodal: opts.captureMultimodal,
              maxBlobBytes: opts.maxBlobBytes
            })
            : { rewrittenPayload: null, hasMultimodal: false, assets: [], blobs: [] };
        } catch (err) {
          report.errors.push(`Extraction failed for ${row.id}: ${err.message}`);
          continue;
        }

        const totalAssets = callExtracted.assets.length + returnExtracted.assets.length;
        if (totalAssets > 0) {
          batchPlans.push({
            kind: 'migrate',
            row,
            callExtracted,
            returnExtracted,
            totalAssets
          });
        } else if (row.has_multimodal === 1) {
          batchPlans.push({
            kind: 'calibrate',
            row
          });
        } else {
          report.untouchedCandidates += 1;
        }
      }

      if (batchPlans.length === 0) continue;

      if (!opts.apply) {
        for (const plan of batchPlans) {
          if (plan.kind === 'migrate') {
            report.migratedRecords += 1;
            report.migratedAssets += plan.totalAssets;
            for (const blob of [...plan.callExtracted.blobs, ...plan.returnExtracted.blobs]) {
              if (!uniqueBlobShasInRun.has(blob.sha256)) {
                uniqueBlobShasInRun.add(blob.sha256);
                report.migratedBlobs += 1;
                report.migratedBytes += blob.bytes;
              }
            }
          } else {
            report.calibratedRecords += 1;
          }
        }
        continue;
      }

      const commitBatch = db.transaction((plans) => {
        const nowMs = Date.now();
        const updatedAt = nowIso();
        const committedIds = [];

        for (const plan of plans) {
          // Re-check inside BEGIN IMMEDIATE for full idempotency under re-runs.
          if (hasExistingAssetsStmt && hasExistingAssetsStmt.get(plan.row.id)) {
            continue;
          }

          if (plan.kind === 'migrate') {
            const updateCall = plan.callExtracted.assets.length > 0 ? 1 : 0;
            const updateReturn = plan.returnExtracted.assets.length > 0 ? 1 : 0;
            const nextCallJson = updateCall
              ? JSON.stringify(plan.callExtracted.rewrittenPayload)
              : plan.row.call_content_json;
            const nextReturnJson = updateReturn
              ? JSON.stringify(plan.returnExtracted.rewrittenPayload)
              : plan.row.return_content_json;

            const info = updateRecordCallReturn.run({
              id: plan.row.id,
              updateCall,
              callContentJson: nextCallJson,
              updateReturn,
              returnContentJson: nextReturnJson,
              origCallJson: plan.row.call_content_json,
              origReturnJson: plan.row.return_content_json,
              updatedAt
            });
            if (info.changes === 0) {
              continue;
            }
            if (updateCall) {
              insertBlobsAndAssets(db, plan.row.id, 'call', plan.callExtracted.blobs, plan.callExtracted.assets, nowMs);
            }
            if (updateReturn) {
              insertBlobsAndAssets(db, plan.row.id, 'return', plan.returnExtracted.blobs, plan.returnExtracted.assets, nowMs);
            }

            report.migratedRecords += 1;
            report.migratedAssets += plan.totalAssets;
            for (const blob of [...plan.callExtracted.blobs, ...plan.returnExtracted.blobs]) {
              if (!uniqueBlobShasInRun.has(blob.sha256)) {
                uniqueBlobShasInRun.add(blob.sha256);
                report.migratedBlobs += 1;
                report.migratedBytes += blob.bytes;
              }
            }
            committedIds.push(plan.row.id);
          } else {
            const info = calibrateFalseMultimodal.run({
              id: plan.row.id,
              origCallJson: plan.row.call_content_json,
              origReturnJson: plan.row.return_content_json,
              updatedAt
            });
            if (info.changes > 0) {
              report.calibratedRecords += 1;
            }
          }
        }

        return committedIds;
      });

      const committedIds = commitBatch.immediate(batchPlans);
      migratedRecordIds.push(...committedIds);
    }

    // Readback verification after migration (verify all assets when cleaning legacy images).
    if (opts.apply) {
      const targetVerifyIds = opts.cleanLegacyImages ? null : migratedRecordIds;
      const verification = verifyMigratedAssets(db, targetVerifyIds);
      report.verification = {
        performed: true,
        ...verification
      };
    }

    // Legacy image directory inspection (read-only) / gated cleanup (whitelist enforced before walking).
    if (opts.imageDir) {
      const cleanTargetAllowed = opts.cleanLegacyImages
        ? isAllowedCleanTarget(opts.imageDir, opts.dbPath)
        : true;

      if (!cleanTargetAllowed) {
        report.legacyImages.skippedReason = 'invalid_path';
        if (opts.apply) {
          report.errors.push(`Unsafe legacy image dir: ${opts.imageDir}`);
        }
      } else {
        const legacyStats = inspectLegacyImageDir(opts.imageDir);
        report.legacyImages.exists = legacyStats.exists;
        report.legacyImages.files = legacyStats.files;
        report.legacyImages.dirs = legacyStats.dirs;
        report.legacyImages.symlinks = legacyStats.symlinks;
        report.legacyImages.totalBytes = legacyStats.totalBytes;

        if (legacyStats.invalidPath) {
          report.legacyImages.skippedReason = 'invalid_path';
          if (opts.cleanLegacyImages && opts.apply) {
            report.errors.push(`Unsafe legacy image dir: ${opts.imageDir}`);
          }
        } else if (opts.cleanLegacyImages) {
          if (!opts.apply) {
            report.legacyImages.skippedReason = 'dry_run';
          } else if (!report.verification.ok) {
            report.legacyImages.skippedReason = 'verification_failed';
          } else if (report.errors.length > 0 || report.parseErrors.length > 0) {
            report.legacyImages.skippedReason = 'migration_errors';
          } else if (legacyStats.exists) {
            const cleaned = cleanLegacyImageDir(opts.imageDir, { dbPath: opts.dbPath });
            report.legacyImages.cleaned = cleaned.cleaned;
            report.legacyImages.deletedFiles = cleaned.deletedFiles;
            report.legacyImages.deletedDirs = cleaned.deletedDirs;
            report.legacyImages.deletedSymlinks = cleaned.deletedSymlinks;
            report.legacyImages.freedBytes = cleaned.freedBytes;
          }
        }
      }
    } else {
      report.legacyImages.skippedReason = 'no_image_dir';
    }

    // Optional offline auto_vacuum switch (exclusive lock + full VACUUM).
    if (opts.enableAutoVacuum) {
      if (!opts.apply) {
        report.autoVacuum.skippedReason = autoVacuumBefore === 2 ? 'already_incremental' : 'dry_run';
        report.autoVacuum.after = autoVacuumBefore;
        report.autoVacuum.afterLabel = report.autoVacuum.beforeLabel;
      } else if (autoVacuumBefore === 2) {
        report.autoVacuum.skippedReason = 'already_incremental';
        report.autoVacuum.after = autoVacuumBefore;
        report.autoVacuum.afterLabel = AUTO_VACUUM_LABELS[autoVacuumBefore];
      } else if (!report.verification.ok || report.errors.length > 0 || report.parseErrors.length > 0) {
        report.autoVacuum.skippedReason = 'verification_or_migration_failed';
        report.autoVacuum.after = autoVacuumBefore;
        report.autoVacuum.afterLabel = report.autoVacuum.beforeLabel;
      } else {
        db.pragma('auto_vacuum = INCREMENTAL');
        db.exec('VACUUM');
        const autoVacuumAfter = db.pragma('auto_vacuum', { simple: true });
        report.autoVacuum.after = autoVacuumAfter;
        report.autoVacuum.afterLabel = AUTO_VACUUM_LABELS[autoVacuumAfter] || String(autoVacuumAfter);
        report.autoVacuum.changed = autoVacuumAfter === 2;
      }
    } else {
      report.autoVacuum.after = autoVacuumBefore;
      report.autoVacuum.afterLabel = report.autoVacuum.beforeLabel;
    }
  } finally {
    db.close();
  }

  return report;
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[migrate-tool-call-record-blobs] ${err.message}`);
    console.error('Use --help for usage.');
    process.exit(2);
  }

  if (opts.help) {
    console.log(formatHelpText());
    process.exit(0);
  }

  const envDbPath = process.env.VCP_TOOL_CALL_RECORDS_DB_PATH?.trim() || '';
  const resolvedDbPath = opts.dbPath || envDbPath || PROD_DEFAULT_DB_PATH;
  const isProdDb = resolveRealOrAbs(resolvedDbPath) === resolveRealOrAbs(PROD_DEFAULT_DB_PATH);
  const resolvedImageDir = opts.imageDir || (isProdDb ? PROD_DEFAULT_IMAGE_DIR : null);

  if (opts.cleanLegacyImages && resolvedImageDir && !isAllowedCleanTarget(resolvedImageDir, resolvedDbPath)) {
    console.error(
      `[migrate-tool-call-record-blobs] Refusing to clean legacy image directory outside whitelist: ${resolvedImageDir}. ` +
      'Only the production pair (default DB + image/tool-call-records) or a dedicated directory under os.tmpdir() is allowed.'
    );
    process.exit(2);
  }

  let report;
  try {
    report = runMigration({
      ...opts,
      dbPath: resolvedDbPath,
      imageDir: resolvedImageDir
    });
  } catch (err) {
    console.error(`[migrate-tool-call-record-blobs] Fatal error: ${err.message}`);
    process.exit(1);
  }

  console.log(JSON.stringify(report, null, 2));

  const hasFatal = (
    !report.verification.ok ||
    report.errors.length > 0 ||
    report.parseErrors.length > 0
  );
  process.exit(hasFatal ? 1 : 0);
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_BATCH_SIZE,
  parseCliArgs,
  formatHelpText,
  verifyMigratedAssets,
  inspectLegacyImageDir,
  cleanLegacyImageDir,
  runMigration
};
