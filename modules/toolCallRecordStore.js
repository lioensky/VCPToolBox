// modules/toolCallRecordStore.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chokidar = require('chokidar');
const Database = require('better-sqlite3');
const humanScope = require('./humanScope');
function recordGuard() {
  return humanScope.current()?.allow ? ' AND human_record_allowed(tool_name, call_content_json) = 1' : '';
}
const { isInternalToolCall } = require('./toolCallRecordInternalFilter');
const {
  DEFAULT_MAX_BLOB_BYTES,
  DEFAULT_MAX_HYDRATE_BYTES,
  MEDIA_ERROR_CODES,
  createMediaError,
  mimeToMediaKind,
  isSafeRasterMime,
  sniffMediaMime,
  extractStructuredMedia,
  restoreStructuredMedia,
  applyFailedFallback
} = require('./toolCallRecordMedia');
const {
  QUERY_REF_CARD_READ_CAP,
  MAX_INLINE_IMAGE_READ_CHARS,
  isValidQueryRef,
  collapsePointerReturnContent,
  normalizeMaxChars,
  countCodePoints,
  sliceByCodePoints,
  sliceLastCodePoints,
  foldBase64Payload,
  formatOversizedImageNotice,
  planHeadTailBudget,
  formatTruncatedField
} = require('./toolCallRecordQueryRef');

const PROJECT_ROOT = path.join(__dirname, '..');
const CONFIG_DIR = path.join(PROJECT_ROOT, 'config');
const CONFIG_PATH = process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH || path.join(CONFIG_DIR, 'tool-call-records.config.json');
const DB_PATH = process.env.VCP_TOOL_CALL_RECORDS_DB_PATH || path.join(CONFIG_DIR, 'tool-call-records.sqlite3');

const DEFAULT_CLEANUP_BATCH_SIZE = 200;
const ID_CHUNK_SIZE = 200;

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  retentionDays: 30,
  autoCleanupEnabled: true,
  cleanupIntervalMinutes: 1440,
  maxQueryLimit: 100,
  defaultQueryLimit: 20,
  captureMultimodal: true,
  summarizeLargePayloadsInList: true,
  listPayloadPreviewChars: 1200,
  excludeTools: [],
  __description: {
    enabled: '工具调用记录总开关。开启后会记录工具名、调用者署名、发起/返回时间、调用内容、返回内容、成功失败与记录ID。',
    retentionDays: '记录保留天数。<=0 表示不按时间过期。',
    autoCleanupEnabled: '是否按 cleanupIntervalMinutes 自动清理过期记录。',
    cleanupIntervalMinutes: '自动清理周期，单位分钟。',
    maxQueryLimit: '查询接口允许的最大返回条数。',
    defaultQueryLimit: '查询未指定 limit 时的默认返回条数。',
    captureMultimodal: '是否保存包含 image_url/data URI 等多模态返回内容。关闭后会保存脱敏摘要。',
    summarizeLargePayloadsInList: '列表查询时是否对调用内容/返回内容做预览截断，详情查询不截断。',
    listPayloadPreviewChars: '列表查询预览截断字符数。',
    excludeTools: '不记录的工具名列表。默认为空（ToolCallRecordQuery 以纯指针方式记录）。'
  }
});

let db = null;
let config = { ...DEFAULT_CONFIG };
let watcher = null;
let cleanupTimer = null;
let cleanupInFlight = null;
let initialized = false;
let mode = 'none'; // 'none' | 'ro' | 'rw'
let roUnavailable = false;
let roSchemaCaps = { hasAssetsTables: false, hasDistributedTarget: false, hasOutcomeCode: false };
let lifecycleGen = 0;
let lastLoadError = null;

function createReadOnlyError(opName) {
  const err = new Error(`[ToolCallRecordStore] Store is in read-only mode; "${opName}" is not permitted.`);
  err.code = 'TCR_STORE_READ_ONLY';
  return err;
}

function assertWritable(opName) {
  if (mode === 'ro') {
    throw createReadOnlyError(opName);
  }
}

function isSqliteLockError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '');
  return (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    code.startsWith('SQLITE_BUSY_') ||
    code.startsWith('SQLITE_LOCKED_') ||
    /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
  );
}

function ensureConfigDir() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

function writeDefaultConfigIfMissing() {
  ensureConfigDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, 'utf8');
  }
}

function normalizeInteger(value, fallback, min = null) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const integer = Math.floor(parsed);
  return min === null ? integer : Math.max(min, integer);
}

function normalizeConfig(raw) {
  const next = { ...DEFAULT_CONFIG };
  if (!raw || typeof raw !== 'object') return next;

  next.enabled = raw.enabled === true;
  next.retentionDays = normalizeInteger(raw.retentionDays, DEFAULT_CONFIG.retentionDays);
  next.autoCleanupEnabled = raw.autoCleanupEnabled !== false;
  next.cleanupIntervalMinutes = normalizeInteger(raw.cleanupIntervalMinutes, DEFAULT_CONFIG.cleanupIntervalMinutes, 1);
  next.maxQueryLimit = normalizeInteger(raw.maxQueryLimit, DEFAULT_CONFIG.maxQueryLimit, 1);
  next.defaultQueryLimit = normalizeInteger(raw.defaultQueryLimit, DEFAULT_CONFIG.defaultQueryLimit, 1);
  next.defaultQueryLimit = Math.min(next.defaultQueryLimit, next.maxQueryLimit);
  next.captureMultimodal = raw.captureMultimodal !== false;
  next.summarizeLargePayloadsInList = raw.summarizeLargePayloadsInList !== false;
  next.listPayloadPreviewChars = normalizeInteger(raw.listPayloadPreviewChars, DEFAULT_CONFIG.listPayloadPreviewChars, 100);
  next.excludeTools = Array.isArray(raw.excludeTools)
    ? raw.excludeTools.map(item => String(item || '').trim()).filter(Boolean)
    : [...DEFAULT_CONFIG.excludeTools];
  next.__description = DEFAULT_CONFIG.__description;

  return next;
}

function readConfigFromDiskReadOnly() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      config = { ...DEFAULT_CONFIG };
      lastLoadError = null;
      return;
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    config = normalizeConfig(raw);
    lastLoadError = null;
  } catch (error) {
    lastLoadError = error;
    config = { ...DEFAULT_CONFIG };
  }
}

function loadConfig() {
  writeDefaultConfigIfMissing();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    config = normalizeConfig(raw);
    lastLoadError = null;
    scheduleCleanup();
    return getConfig();
  } catch (error) {
    lastLoadError = error;
    console.error('[ToolCallRecordStore] Failed to load config:', error.message);
    config = { ...DEFAULT_CONFIG };
    scheduleCleanup();
    return getConfig();
  }
}

function saveConfig(patchOrFullConfig) {
  assertWritable('saveConfig');
  const merged = normalizeConfig({ ...config, ...(patchOrFullConfig || {}) });
  config = merged;
  ensureConfigDir();
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  scheduleCleanup();
  return getConfig();
}

function getConfig() {
  return JSON.parse(JSON.stringify(config));
}

function getStatus() {
  return {
    initialized,
    mode,
    roUnavailable,
    roSchemaCaps: { ...roSchemaCaps },
    enabled: config.enabled === true,
    configPath: CONFIG_PATH,
    dbPath: DB_PATH,
    watcherActive: !!watcher,
    autoCleanupEnabled: config.autoCleanupEnabled === true,
    retentionDays: config.retentionDays,
    cleanupIntervalMinutes: config.cleanupIntervalMinutes,
    lastLoadError: lastLoadError ? lastLoadError.message : null
  };
}

function probeSchemaCaps(database) {
  const tables = new Set(
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tool_call_records', 'tool_call_record_blobs', 'tool_call_record_assets')")
      .all()
      .map(row => row.name)
  );
  if (!tables.has('tool_call_records')) {
    return { hasMainTable: false, hasAssetsTables: false, hasDistributedTarget: false, hasOutcomeCode: false };
  }
  const cols = database.pragma('table_info(tool_call_records)');
  const hasDistributedTarget = cols.some(column => column.name === 'distributed_target_json');
  const hasOutcomeCode = cols.some(column => column.name === 'outcome_code');
  const hasAssetsTables = tables.has('tool_call_record_blobs') && tables.has('tool_call_record_assets');
  return { hasMainTable: true, hasAssetsTables, hasDistributedTarget, hasOutcomeCode };
}

function hasAssetsTablesAvailable() {
  if (mode === 'ro') return roSchemaCaps.hasAssetsTables;
  return Boolean(db);
}

function hasDistributedTargetAvailable() {
  if (mode === 'ro') return roSchemaCaps.hasDistributedTarget;
  return Boolean(db);
}

function hasOutcomeCodeAvailable() {
  if (mode === 'ro') return roSchemaCaps.hasOutcomeCode;
  return Boolean(db);
}

function initDb() {
  assertWritable('initDb');
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  if (db) return db;

  db = new Database(DB_PATH);
  db.function('human_record_allowed', (name, raw) => humanScope.canReadRecord(name, raw) ? 1 : 0);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_call_records (
      id TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      caller_signature TEXT,
      caller_type TEXT,
      request_ip TEXT,
      source_node TEXT,
      distributed_target_json TEXT,
      started_at TEXT NOT NULL,
      started_at_ms INTEGER NOT NULL,
      finished_at TEXT,
      finished_at_ms INTEGER,
      duration_ms INTEGER,
      status TEXT NOT NULL,
      outcome_code TEXT,
      success INTEGER NOT NULL DEFAULT 0,
      call_content_json TEXT NOT NULL,
      return_content_json TEXT,
      error_text TEXT,
      has_multimodal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_tool_call_records_started_at_ms ON tool_call_records(started_at_ms);
    CREATE INDEX IF NOT EXISTS idx_tool_call_records_tool_name ON tool_call_records(tool_name);
    CREATE INDEX IF NOT EXISTS idx_tool_call_records_caller_signature ON tool_call_records(caller_signature);
    CREATE INDEX IF NOT EXISTS idx_tool_call_records_status ON tool_call_records(status);
    CREATE INDEX IF NOT EXISTS idx_tool_call_records_success ON tool_call_records(success);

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
  `);

  // Always check legacy distributed_target_json column independently of user_version (required for VM sandboxes).
  try {
    db.transaction(() => {
      const cols = db.pragma('table_info(tool_call_records)');
      if (!cols.some(column => column.name === 'distributed_target_json')) {
        db.exec('ALTER TABLE tool_call_records ADD COLUMN distributed_target_json TEXT');
      }
      if (!cols.some(column => column.name === 'outcome_code')) {
        db.exec('ALTER TABLE tool_call_records ADD COLUMN outcome_code TEXT');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_tool_call_outcome ON tool_call_records(outcome_code, started_at_ms) WHERE outcome_code IS NOT NULL');
    }).immediate();
  } catch (error) {
    db.close();
    db = null;
    throw error;
  }

  return db;
}

function startWatcher() {
  if (watcher) return;
  watcher = chokidar.watch(CONFIG_PATH, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 }
  });
  watcher.on('add', () => {
    console.log('[ToolCallRecordStore] Config file added, reloading.');
    loadConfig();
  });
  watcher.on('change', () => {
    console.log('[ToolCallRecordStore] Config file changed, reloading.');
    loadConfig();
  });
  watcher.on('unlink', () => {
    console.warn('[ToolCallRecordStore] Config file removed, recreating defaults.');
    writeDefaultConfigIfMissing();
    loadConfig();
  });
  watcher.on('error', error => console.error('[ToolCallRecordStore] watcher error:', error.message));
}

function initialize({ skipInitialCleanup = false } = {}) {
  assertWritable('initialize');
  if (mode === 'rw' && initialized) return getStatus();
  writeDefaultConfigIfMissing();
  loadConfig();
  initDb();
  startWatcher();
  mode = 'rw';
  roUnavailable = false;
  roSchemaCaps = { hasAssetsTables: true, hasDistributedTarget: true, hasOutcomeCode: true };
  initialized = true;
  if (config.autoCleanupEnabled && !skipInitialCleanup) {
    cleanupExpired().catch(error => console.error('[ToolCallRecordStore] Initial cleanup failed:', error.message));
  }
  console.log(`[ToolCallRecordStore] Initialized. db=${DB_PATH}, config=${CONFIG_PATH}, enabled=${config.enabled}`);
  return getStatus();
}

function initializeReadOnly() {
  if (mode === 'rw' || mode === 'ro') {
    return getStatus();
  }

  mode = 'ro';
  initialized = true;
  roUnavailable = false;
  roSchemaCaps = { hasAssetsTables: false, hasDistributedTarget: false, hasOutcomeCode: false };
  readConfigFromDiskReadOnly();

  let opened = null;
  try {
    opened = new Database(DB_PATH, { readonly: true, fileMustExist: true });
    opened.function('human_record_allowed', (name, raw) => humanScope.canReadRecord(name, raw) ? 1 : 0);
    const caps = probeSchemaCaps(opened);
    if (!caps.hasMainTable) {
      opened.close();
      opened = null;
      roUnavailable = true;
      lastLoadError = new Error('tool_call_records table does not exist');
      return getStatus();
    }
    db = opened;
    roSchemaCaps = {
      hasAssetsTables: caps.hasAssetsTables,
      hasDistributedTarget: caps.hasDistributedTarget,
      hasOutcomeCode: caps.hasOutcomeCode
    };
    return getStatus();
  } catch (error) {
    if (opened) {
      try { opened.close(); } catch (_) {}
    }
    db = null;
    roUnavailable = true;
    roSchemaCaps = { hasAssetsTables: false, hasDistributedTarget: false, hasOutcomeCode: false };
    lastLoadError = error;
    return getStatus();
  }
}

function ensureReadableDb() {
  if (mode === 'ro') {
    return roUnavailable ? null : db;
  }
  initialize();
  return db;
}

function shutdown() {
  lifecycleGen += 1;
  cleanupInFlight = null;
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  if (watcher) {
    watcher.close();
    watcher = null;
  }
  if (db) {
    db.close();
    db = null;
  }
  initialized = false;
  mode = 'none';
  roUnavailable = false;
  roSchemaCaps = { hasAssetsTables: false, hasDistributedTarget: false, hasOutcomeCode: false };
}

function scheduleCleanup() {
  if (mode === 'ro') return;
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  if (!config.autoCleanupEnabled) return;
  const intervalMs = Math.max(1, config.cleanupIntervalMinutes) * 60 * 1000;
  cleanupTimer = setInterval(() => {
    cleanupExpired().catch(error => console.error('[ToolCallRecordStore] Scheduled cleanup failed:', error.message));
  }, intervalMs);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
}

function nowIso(date = new Date()) {
  const pad = (value, length = 2) => String(value).padStart(length, '0');
  const timezoneOffsetMinutes = date.getTimezoneOffset();
  const offsetSign = timezoneOffsetMinutes > 0 ? '-' : '+';
  const offsetHours = pad(Math.floor(Math.abs(timezoneOffsetMinutes) / 60));
  const offsetMinutes = pad(Math.abs(timezoneOffsetMinutes) % 60);

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offsetSign}${offsetHours}:${offsetMinutes}`;
}

function createId() {
  return `tcr-${Date.now()}-${crypto.randomUUID()}`;
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return JSON.stringify({
      __serialization_error: error.message,
      valuePreview: String(value).slice(0, 2000)
    });
  }
}

function insertBlobsAndAssets(database, recordId, field, blobs, assets, nowMs) {
  if (Array.isArray(blobs) && blobs.length > 0) {
    const insertBlob = database.prepare(`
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
    const insertAsset = database.prepare(`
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

function shouldRecord(toolName, args = {}) {
  initialize();
  if (!config.enabled) return false;
  if (config.excludeTools.includes(toolName)) return false;
  if (isInternalToolCall({ toolName, args })) return false;
  return true;
}

function detectCaller(args = {}) {
  const maid = typeof args.maid === 'string' && args.maid.trim() ? args.maid.trim() : null;
  const valet = typeof args.valet === 'string' && args.valet.trim() ? args.valet.trim() : null;
  if (maid) return { callerSignature: maid, callerType: 'maid' };
  if (valet) return { callerSignature: valet, callerType: 'valet' };
  return { callerSignature: null, callerType: null };
}

function extractMediaSafely(payload, captureMultimodal) {
  try {
    return {
      extracted: extractStructuredMedia(payload, {
        captureMultimodal,
        maxBlobBytes: DEFAULT_MAX_BLOB_BYTES
      }),
      error: null
    };
  } catch (error) {
    console.warn('[ToolCallRecordStore] Structured media extraction failed:', error.message);
    return {
      extracted: {
        rewrittenPayload: payload,
        hasMultimodal: false,
        assets: [],
        blobs: []
      },
      error
    };
  }
}

// 只隔离执行旁路的审计写入；查询、权限过滤和显式初始化仍向调用方报告异常。
function bestEffortWrite(write) {
  return (...params) => {
    try {
      return write(...params);
    } catch (err) {
      console.warn(`[ToolCallRecordStore] ${write.name} failed:`, err?.code || err?.name || 'unknown');
      return null;
    }
  };
}

function beginRecord({ toolName, args, requestIp = null, sourceNode = null }) {
  assertWritable('beginRecord');
  if (!shouldRecord(toolName, args)) return null;

  const startedDate = new Date();
  const startedAt = nowIso(startedDate);
  const startedAtMs = startedDate.getTime();
  const id = createId();
  const { callerSignature, callerType } = detectCaller(args);
  const callContent = {
    tool_name: toolName,
    arguments: args || {}
  };

  // river_context 是运行时注入载荷，不是可重放参数。扫描多模态前先投影。
  if (args && Object.hasOwn(args, 'river_context')) {
    const { river_context: river, ...recordedArgs } = args;
    callContent.arguments = recordedArgs;
    callContent.injected = { river_context: { omitted: true, count: Array.isArray(river) ? river.length : null } };
  }

  const { extracted } = extractMediaSafely(callContent, config.captureMultimodal);
  const database = initDb();

  const insertStmt = database.prepare(`
    INSERT INTO tool_call_records (
      id, tool_name, caller_signature, caller_type, request_ip, source_node,
      started_at, started_at_ms, status, success, call_content_json, has_multimodal, created_at, updated_at
    ) VALUES (
      @id, @toolName, @callerSignature, @callerType, @requestIp, @sourceNode,
      @startedAt, @startedAtMs, 'running', 0, @callContentJson, @hasMultimodal, @startedAt, @startedAt
    )
  `);

  const commitCall = (mediaResult) => {
    database.transaction(() => {
      insertStmt.run({
        id,
        toolName,
        callerSignature,
        callerType,
        requestIp,
        sourceNode,
        startedAt,
        startedAtMs,
        callContentJson: safeJsonStringify(mediaResult.rewrittenPayload),
        hasMultimodal: mediaResult.hasMultimodal ? 1 : 0
      });
      insertBlobsAndAssets(database, id, 'call', mediaResult.blobs, mediaResult.assets, startedAtMs);
    }).immediate();
  };

  try {
    commitCall(extracted);
  } catch (error) {
    if (isSqliteLockError(error) || !extracted.assets.some(a => a.status === 'stored')) {
      throw error;
    }
    console.warn('[ToolCallRecordStore] Call media externalization failed, falling back atomically:', error.message);
    commitCall(applyFailedFallback(extracted));
  }

  return {
    id,
    toolName,
    startedAt,
    startedAtMs
  };
}

function recordDistributedTarget(recordHandle, target) {
  assertWritable('recordDistributedTarget');
  if (!recordHandle?.id) return;
  try {
    initDb().prepare(`
      UPDATE tool_call_records
      SET distributed_target_json = ?
      WHERE id = ?
    `).run(safeJsonStringify(target), recordHandle.id);
  } catch (error) {
    console.warn('[ToolCallRecordStore] Failed to record distributed tool target:', error.message);
  }
}

function finishRecord(recordHandle, { success, result = null, error = null }) {
  assertWritable('finishRecord');
  if (!recordHandle || !recordHandle.id) return null;

  const finishedDate = new Date();
  const finishedAt = nowIso(finishedDate);
  const finishedAtMs = finishedDate.getTime();
  // Pointer collapse must run strictly BEFORE media extraction and has_multimodal detection.
  const collapsedReturn = collapsePointerReturnContent(recordHandle.toolName, result);
  const { extracted } = extractMediaSafely(collapsedReturn, config.captureMultimodal);

  const status = success ? 'success' : 'failure';
  const errorText = error ? (error instanceof Error ? error.message : String(error)) : null;
  const durationMs = finishedAtMs - recordHandle.startedAtMs;

  const database = initDb();
  const updateStmt = database.prepare(`
    UPDATE tool_call_records
    SET finished_at = @finishedAt,
        finished_at_ms = @finishedAtMs,
        duration_ms = @durationMs,
        status = @status,
        outcome_code = @outcomeCode,
        success = @success,
        return_content_json = @returnContentJson,
        error_text = @errorText,
        has_multimodal = CASE WHEN has_multimodal = 1 OR @hasMultimodal = 1 THEN 1 ELSE 0 END,
        updated_at = @finishedAt
    WHERE id = @id AND status = 'running'
  `);

  const commitFinish = (mediaResult) => {
    return database.transaction(() => {
      const info = updateStmt.run({
        id: recordHandle.id,
        finishedAt,
        finishedAtMs,
        durationMs,
        status,
        outcomeCode: recordHandle.outcomeCode || (success ? 'completed' : 'failed'),
        success: success ? 1 : 0,
        returnContentJson: safeJsonStringify(mediaResult.rewrittenPayload),
        errorText,
        hasMultimodal: mediaResult.hasMultimodal ? 1 : 0
      });
      if (info.changes !== 1) {
        return false;
      }
      insertBlobsAndAssets(database, recordHandle.id, 'return', mediaResult.blobs, mediaResult.assets, finishedAtMs);
      return true;
    }).immediate();
  };

  let updated = false;
  try {
    updated = commitFinish(extracted);
  } catch (err) {
    // Do NOT attempt secondary fallback write on SQLITE_BUSY / lock timeout errors.
    if (isSqliteLockError(err) || !extracted.assets.some(a => a.status === 'stored')) {
      throw err;
    }
    console.warn('[ToolCallRecordStore] Return media externalization failed, falling back atomically:', err.message);
    updated = commitFinish(applyFailedFallback(extracted));
  }

  return updated ? recordHandle.id : null;
}

function parseJsonField(value) {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch (error) {
    return { __parse_error: error.message, raw: value };
  }
}

function preview(value, maxChars) {
  if (!config.summarizeLargePayloadsInList) return value;
  const text = typeof value === 'string' ? value : safeJsonStringify(value);
  if (text.length <= maxChars) return value;
  return {
    __preview: true,
    truncated: true,
    chars: text.length,
    preview: text.slice(0, maxChars)
  };
}

function normalizeIdList(rawId) {
  const result = [];
  const seen = new Set();

  const pushId = (value) => {
    const trimmed = String(value ?? '').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    result.push(trimmed);
  };

  const visit = (input) => {
    if (input === undefined || input === null) return;
    if (Array.isArray(input)) {
      input.forEach(visit);
      return;
    }
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) return;
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            parsed.forEach(visit);
            return;
          }
        } catch (_) {
          // 非标准 JSON 数组时回退到分隔符拆分
        }
      }
      trimmed.split(/[\r\n,，;；|\s]+/).forEach(pushId);
      return;
    }
    pushId(input);
  };

  visit(rawId);
  return result;
}

function normalizeQueryOptions(options = {}) {
  const limit = Math.min(
    normalizeInteger(options.limit, config.defaultQueryLimit, 1),
    config.maxQueryLimit
  );
  const offset = normalizeInteger(options.offset, 0, 0);
  return { ...options, limit, offset };
}

function buildWhere(options = {}) {
  const clauses = [];
  const params = {};
  const scope = humanScope.current();
  if (scope?.allow) {
    const names = [...scope.names].map((name, i) => {
      params['humanName' + i] = name;
      return '@humanName' + i;
    });
    clauses.push(names.length ? '(tool_name IN (' + names.join(',') + ')' + recordGuard() + ')' : '0');
  }

  if (options.id !== undefined && options.id !== null && options.id !== '') {
    const ids = normalizeIdList(options.id);
    if (ids.length === 1) {
      clauses.push('id = @id');
      params.id = ids[0];
    } else if (ids.length > 1) {
      const placeholders = ids.map((id, index) => {
        const key = `id_${index}`;
        params[key] = id;
        return `@${key}`;
      });
      clauses.push(`id IN (${placeholders.join(', ')})`);
    }
  }
  if (Array.isArray(options.toolNames) && options.toolNames.length > 0) {
    const cleanNames = [...new Set(options.toolNames.map(n => String(n || '').trim().toLowerCase()).filter(Boolean))];
    if (cleanNames.length > 0) {
      const placeholders = cleanNames.map((n, idx) => {
        const key = `toolNameIn_${idx}`;
        params[key] = n;
        return `@${key}`;
      });
      clauses.push(`LOWER(tool_name) IN (${placeholders.join(', ')})`);
    }
  } else if (options.toolName) {
    clauses.push('tool_name LIKE @toolName');
    params.toolName = `%${String(options.toolName)}%`;
  }
  if (Array.isArray(options.excludeToolNames) && options.excludeToolNames.length > 0) {
    const cleanEx = [...new Set(options.excludeToolNames.map(n => String(n || '').trim().toLowerCase()).filter(Boolean))];
    if (cleanEx.length > 0) {
      const placeholders = cleanEx.map((n, idx) => {
        const key = `toolNameEx_${idx}`;
        params[key] = n;
        return `@${key}`;
      });
      clauses.push(`LOWER(tool_name) NOT IN (${placeholders.join(', ')})`);
    }
  }
  if (options.callerSignature) {
    clauses.push('caller_signature LIKE @callerSignature');
    params.callerSignature = `%${String(options.callerSignature)}%`;
  }
  if (options.callerType) {
    clauses.push('caller_type = @callerType');
    params.callerType = String(options.callerType);
  }
  if (options.sourceNode !== undefined && options.sourceNode !== null && String(options.sourceNode).trim() !== '') {
    const rawSource = String(options.sourceNode).trim();
    if (rawSource === 'workflow' || rawSource === 'workflow:') {
      clauses.push("(source_node = 'workflow' OR source_node LIKE 'workflow:%')");
    } else if (rawSource.endsWith('*') || rawSource.endsWith('%')) {
      clauses.push('source_node LIKE @sourceNodePrefix');
      params.sourceNodePrefix = `${rawSource.slice(0, -1)}%`;
    } else if (rawSource.startsWith('workflow:') && rawSource.split(':').length === 2) {
      clauses.push('(source_node = @sourceNode OR source_node LIKE @sourceNodeSub)');
      params.sourceNode = rawSource;
      params.sourceNodeSub = `${rawSource}:%`;
    } else {
      clauses.push('source_node = @sourceNode');
      params.sourceNode = rawSource;
    }
  }
  const outcome = options.outcomeCode ?? options.outcome_code;
  if (outcome) {
    if (hasOutcomeCodeAvailable()) {
      clauses.push('outcome_code = @outcomeCode');
      params.outcomeCode = String(outcome);
    } else {
      clauses.push('0');
    }
  }
  if (options.status) {
    clauses.push('status = @status');
    params.status = String(options.status);
  }
  if (options.success !== undefined && options.success !== null && options.success !== '') {
    clauses.push('success = @success');
    params.success = options.success === true || options.success === 'true' || options.success === 1 || options.success === '1' ? 1 : 0;
  }
  if (options.from) {
    const fromMs = new Date(options.from).getTime();
    if (Number.isFinite(fromMs)) {
      clauses.push('started_at_ms >= @fromMs');
      params.fromMs = fromMs;
    }
  }
  if (options.to) {
    const toMs = new Date(options.to).getTime();
    if (Number.isFinite(toMs)) {
      clauses.push('started_at_ms <= @toMs');
      params.toMs = toMs;
    }
  }
  if (options.search) {
    clauses.push(`(
      id LIKE @search OR
      tool_name LIKE @search OR
      caller_signature LIKE @search OR
      call_content_json LIKE @search OR
      return_content_json LIKE @search OR
      error_text LIKE @search
    )`);
    params.search = `%${String(options.search)}%`;
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params
  };
}

function rowToRecord(row, { detail = false } = {}) {
  const callContent = parseJsonField(row.call_content_json);
  const returnContent = parseJsonField(row.return_content_json);
  const maxChars = config.listPayloadPreviewChars;

  return {
    id: row.id,
    toolName: row.tool_name,
    callerSignature: row.caller_signature,
    callerType: row.caller_type,
    requestIp: row.request_ip,
    sourceNode: row.source_node,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    status: row.status,
    outcomeCode: row.outcome_code ?? null,
    success: row.success === 1,
    callContent: detail ? callContent : preview(callContent, maxChars),
    returnContent: detail ? returnContent : preview(returnContent, maxChars),
    errorText: row.error_text,
    hasMultimodal: row.has_multimodal === 1
  };
}

function queryRecords(options = {}) {
  const normalized = normalizeQueryOptions(options);
  const database = ensureReadableDb();
  if (!database) {
    return {
      status: 'success',
      total: 0,
      limit: normalized.limit,
      offset: normalized.offset,
      records: []
    };
  }

  const { whereSql, params } = buildWhere(normalized);
  const order = String(normalized.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const total = database.prepare(`SELECT COUNT(*) AS count FROM tool_call_records ${whereSql}`).get(params).count;
  const rows = database.prepare(`
    SELECT * FROM tool_call_records
    ${whereSql}
    ORDER BY started_at_ms ${order}
    LIMIT @limit OFFSET @offset
  `).all({ ...params, limit: normalized.limit, offset: normalized.offset });

  return {
    status: 'success',
    total,
    limit: normalized.limit,
    offset: normalized.offset,
    records: rows.map(row => rowToRecord(row, { detail: normalized.detail === true || normalized.detail === 'true' }))
  };
}

// 仅用于识别大列表 ToolCallRecordQuery 的纯指针对象，有界读取上限 32KB。
function getQueryRefPointerById(id) {
  const database = ensureReadableDb();
  if (!database) return null;
  const row = database.prepare(`
    SELECT tool_name, substr(return_content_json, 1, @cap) AS result
    FROM tool_call_records WHERE id = @id${recordGuard()}
  `).get({ id: String(id || ''), cap: QUERY_REF_CARD_READ_CAP + 1 });
  if (!row || row.tool_name !== 'ToolCallRecordQuery' || !row.result) return null;
  if (sliceByCodePoints(row.result, QUERY_REF_CARD_READ_CAP).truncated) return null;
  const parsed = parseJsonField(row.result);
  if (!parsed || typeof parsed !== 'object' || !isValidQueryRef(parsed.queryRef)) return null;
  return parsed;
}

function hydrateRecordInSnapshot(database, record, recordId, { hydrateFields, maxHydrateBytes }) {
  if (!hasAssetsTablesAvailable()) return record;

  const validFields = Array.isArray(hydrateFields)
    ? [...new Set(hydrateFields.filter(f => f === 'call' || f === 'return'))]
    : ['call', 'return'];
  if (validFields.length === 0) return record;

  const limit = Number.isFinite(Number(maxHydrateBytes)) && Number(maxHydrateBytes) >= 0
    ? Math.floor(Number(maxHydrateBytes))
    : DEFAULT_MAX_HYDRATE_BYTES;

  const placeholders = validFields.map(() => '?').join(', ');
  const rows = database.prepare(`
    SELECT
      a.id, a.record_id, a.field, a.slot_index, a.json_path, a.encoding,
      a.declared_mime, a.media_kind, a.status, a.sha256, a.bytes AS asset_bytes,
      b.mime_type AS blob_mime_type, b.bytes AS blob_bytes
    FROM tool_call_record_assets a
    LEFT JOIN tool_call_record_blobs b ON a.sha256 = b.sha256
    WHERE a.record_id = ? AND a.field IN (${placeholders})
    ORDER BY a.field, a.slot_index
  `).all(recordId, ...validFields);

  if (rows.length === 0) return record;

  // Validate statuses and cumulative byte budget BEFORE loading any BLOB data into memory.
  let plannedBytes = 0;
  const neededShas = new Set();
  const assetsByField = { call: [], return: [] };

  for (const row of rows) {
    if (row.status === 'redacted') {
      throw createMediaError(MEDIA_ERROR_CODES.ASSET_REDACTED, `Cannot hydrate redacted asset at ${row.json_path}`);
    }
    if (row.status === 'oversized') {
      throw createMediaError(MEDIA_ERROR_CODES.ASSET_OVERSIZED, `Cannot hydrate oversized asset at ${row.json_path}`);
    }
    if (row.status === 'failed') {
      throw createMediaError(MEDIA_ERROR_CODES.ASSET_FAILED, `Cannot hydrate failed asset at ${row.json_path}`);
    }
    if (row.status !== 'stored') {
      throw createMediaError(MEDIA_ERROR_CODES.ASSET_FAILED, `Cannot hydrate asset with status "${row.status}"`);
    }
    if (!row.sha256 || row.blob_bytes == null) {
      throw createMediaError(MEDIA_ERROR_CODES.BLOB_MISSING, `Missing BLOB metadata for sha256=${String(row.sha256 || '')}`);
    }

    plannedBytes += row.blob_bytes;
    if (plannedBytes > limit) {
      throw createMediaError(
        MEDIA_ERROR_CODES.HYDRATE_LIMIT_EXCEEDED,
        `Hydrated media bytes (${plannedBytes}) exceeded limit (${limit})`
      );
    }

    neededShas.add(row.sha256);
    assetsByField[row.field].push({
      id: row.id,
      recordId: row.record_id,
      field: row.field,
      slotIndex: row.slot_index,
      jsonPath: row.json_path,
      encoding: row.encoding,
      declaredMime: row.declared_mime,
      mime: row.blob_mime_type || row.declared_mime || 'application/octet-stream',
      mediaKind: row.media_kind,
      isSafeRaster: isSafeRasterMime(row.blob_mime_type),
      status: row.status,
      sha256: row.sha256,
      bytes: row.blob_bytes
    });
  }

  const blobMap = new Map();
  const shaList = Array.from(neededShas);
  const selectBlob = database.prepare('SELECT sha256, mime_type, bytes, data FROM tool_call_record_blobs WHERE sha256 = ?');
  for (const sha of shaList) {
    const bRow = selectBlob.get(sha);
    if (!bRow || bRow.data == null) {
      throw createMediaError(MEDIA_ERROR_CODES.BLOB_MISSING, `Missing BLOB payload for sha256=${sha}`);
    }
    blobMap.set(sha, {
      mime: bRow.mime_type,
      bytes: bRow.bytes,
      data: Buffer.isBuffer(bRow.data) ? bRow.data : Buffer.from(bRow.data)
    });
  }

  let nextCall = record.callContent;
  let nextReturn = record.returnContent;
  let remaining = limit;

  if (assetsByField.call.length > 0) {
    nextCall = restoreStructuredMedia(nextCall, assetsByField.call, blobMap, {
      fields: ['call'],
      maxHydrateBytes: remaining
    });
    for (const a of assetsByField.call) remaining -= blobMap.get(a.sha256).data.length;
  }
  if (assetsByField.return.length > 0) {
    nextReturn = restoreStructuredMedia(nextReturn, assetsByField.return, blobMap, {
      fields: ['return'],
      maxHydrateBytes: Math.max(0, remaining)
    });
  }

  return {
    ...record,
    callContent: nextCall,
    returnContent: nextReturn
  };
}

function readRecordSlicedInSnapshot(database, recordId, cap, includeDistributedTarget) {
  // 第一段：仅按主键读取元信息、三列长度/字节数与是否含内联多媒体（image/audio/video）。
  const hasMediaExpr = (col) => (
    `CASE WHEN length(${col}) > @cap THEN ` +
    `CASE WHEN ${col} LIKE '%data:image/%;base64,%' ` +
    `OR ${col} LIKE '%data:audio/%;base64,%' ` +
    `OR ${col} LIKE '%data:video/%;base64,%' ` +
    `THEN 1 ELSE 0 END ` +
    `ELSE 0 END`
  );
  const canReadDist = includeDistributedTarget && hasDistributedTargetAvailable();
  const metaCols = [
    'id', 'tool_name', 'caller_signature', 'caller_type', 'request_ip', 'source_node',
    'started_at', 'finished_at', 'duration_ms', 'status', 'success', 'has_multimodal',
    'length(call_content_json) AS call_len',
    'length(return_content_json) AS return_len',
    'length(error_text) AS error_len',
    'octet_length(call_content_json) AS call_bytes',
    'octet_length(return_content_json) AS return_bytes',
    'octet_length(error_text) AS error_bytes',
    `${hasMediaExpr('call_content_json')} AS call_has_img`,
    `${hasMediaExpr('return_content_json')} AS return_has_img`,
    `${hasMediaExpr('error_text')} AS error_has_img`
  ];
  if (canReadDist) metaCols.push('distributed_target_json');
  if (hasOutcomeCodeAvailable()) metaCols.push('outcome_code');
  const meta = database
    .prepare(`SELECT ${metaCols.join(', ')} FROM tool_call_records WHERE id = @id${recordGuard()}`)
    .get({ id: recordId, cap });
  if (!meta) return null;

  const selectParts = [];
  const params = { id: recordId };
  const plans = {};
  const fields = [
    { key: 'call', col: 'call_content_json', len: meta.call_len, bytes: meta.call_bytes, hasImg: meta.call_has_img === 1, isJson: true },
    { key: 'return', col: 'return_content_json', len: meta.return_len, bytes: meta.return_bytes, hasImg: meta.return_has_img === 1, isJson: true },
    { key: 'error', col: 'error_text', len: meta.error_len, bytes: meta.error_bytes, hasImg: meta.error_has_img === 1, isJson: false }
  ];

  for (const f of fields) {
    if (f.len == null) {
      plans[f.key] = { mode: 'null' };
    } else if (f.len <= cap && f.bytes <= MAX_INLINE_IMAGE_READ_CHARS) {
      plans[f.key] = { mode: 'full', isJson: f.isJson };
      selectParts.push(`${f.col} AS ${f.key}_full`);
    } else if (f.hasImg && f.bytes <= MAX_INLINE_IMAGE_READ_CHARS) {
      plans[f.key] = { mode: 'strip_then_slice', isJson: f.isJson };
      selectParts.push(`${f.col} AS ${f.key}_full`);
    } else if (f.hasImg || (f.len <= cap && f.bytes > MAX_INLINE_IMAGE_READ_CHARS)) {
      plans[f.key] = { mode: 'oversized', totalBytes: f.bytes, hasImage: f.hasImg };
    } else {
      const budget = planHeadTailBudget(f.len, cap);
      plans[f.key] = { mode: 'sliced', totalLen: f.len, budget, isJson: f.isJson };
      selectParts.push(`substr(${f.col}, 1, @${f.key}_head) AS ${f.key}_head`);
      params[`${f.key}_head`] = budget.head;
      if (budget.tail > 0) {
        selectParts.push(`substr(${f.col}, -@${f.key}_tail) AS ${f.key}_tail`);
        params[`${f.key}_tail`] = budget.tail;
      }
    }
  }

  const payload = selectParts.length > 0
    ? database.prepare(`SELECT ${selectParts.join(', ')} FROM tool_call_records WHERE id = @id${recordGuard()}`).get(params)
    : {};
  if (selectParts.length > 0 && !payload) return null;

  let truncated = false;
  let sanitized = false;
  function truncateInMemory(text, isJson, { skipBase64Fold = false } = {}) {
    const totalCp = countCodePoints(text);
    if (totalCp <= cap) {
      return isJson ? parseJsonField(text) : text;
    }
    truncated = true;
    const budget = planHeadTailBudget(totalCp, cap);
    const head = sliceByCodePoints(text, budget.head).text;
    const tail = budget.tail > 0 ? sliceLastCodePoints(text, budget.tail) : '';
    const fieldMeta = { sanitized: false };
    const formatted = formatTruncatedField(head, tail, {
      totalLen: totalCp,
      maxChars: cap,
      budget,
      isJson,
      meta: fieldMeta,
      skipBase64Fold
    });
    if (fieldMeta.sanitized) sanitized = true;
    return formatted;
  }

  function materialize(key) {
    const plan = plans[key];
    if (plan.mode === 'null') return null;
    if (plan.mode === 'oversized') {
      truncated = true;
      if (plan.hasImage) sanitized = true;
      return formatOversizedImageNotice(plan.totalBytes, cap, { hasImage: plan.hasImage });
    }
    if (plan.mode === 'strip_then_slice') {
      const raw = payload[`${key}_full`];
      if (typeof raw !== 'string') return plan.isJson ? parseJsonField(raw) : raw;
      const foldedRes = foldBase64Payload(raw);
      if (foldedRes.folded) sanitized = true;
      return truncateInMemory(foldedRes.text, plan.isJson, { skipBase64Fold: true });
    }
    if (plan.mode === 'full') {
      const raw = payload[`${key}_full`];
      if (!plan.isJson && typeof raw === 'string' && raw.length > cap) {
        const foldedRes = foldBase64Payload(raw);
        if (foldedRes.folded) sanitized = true;
        return truncateInMemory(foldedRes.text, false, { skipBase64Fold: true });
      }
      return plan.isJson ? parseJsonField(raw) : raw;
    }
    truncated = true;
    const head = payload[`${key}_head`] ?? '';
    const tail = plan.budget.tail > 0 ? (payload[`${key}_tail`] ?? '') : '';
    const fieldMeta = { sanitized: false };
    const formatted = formatTruncatedField(head, tail, {
      totalLen: plan.totalLen,
      maxChars: cap,
      budget: plan.budget,
      isJson: plan.isJson,
      meta: fieldMeta
    });
    if (fieldMeta.sanitized) sanitized = true;
    return formatted;
  }

  const record = {
    id: meta.id,
    toolName: meta.tool_name,
    callerSignature: meta.caller_signature,
    callerType: meta.caller_type,
    requestIp: meta.request_ip,
    sourceNode: meta.source_node,
    startedAt: meta.started_at,
    finishedAt: meta.finished_at,
    durationMs: meta.duration_ms,
    status: meta.status,
    outcomeCode: meta.outcome_code ?? null,
    success: meta.success === 1,
    callContent: materialize('call'),
    returnContent: materialize('return'),
    errorText: materialize('error'),
    hasMultimodal: meta.has_multimodal === 1,
    truncated
  };
  if (sanitized) {
    record.sanitized = true;
  }
  if (includeDistributedTarget) {
    record.distributedTarget = canReadDist ? parseJsonField(meta.distributed_target_json) : null;
  }
  return record;
}

function getRecordById(id, {
  includeDistributedTarget = false,
  maxChars = undefined,
  hydrateBlobs = false,
  hydrateFields = undefined,
  maxHydrateBytes = DEFAULT_MAX_HYDRATE_BYTES
} = {}) {
  const cap = normalizeMaxChars(maxChars);
  if (hydrateBlobs === true && cap !== null) {
    const err = new Error('[ToolCallRecordStore] Options "maxChars" and "hydrateBlobs: true" are mutually exclusive.');
    err.code = 'TCR_INVALID_OPTION';
    throw err;
  }

  const database = ensureReadableDb();
  if (!database) return null;
  const recordId = String(id || '');

  return database.transaction(() => {
    if (cap !== null) {
      return readRecordSlicedInSnapshot(database, recordId, cap, includeDistributedTarget);
    }

    const row = database.prepare('SELECT * FROM tool_call_records WHERE id = ?' + recordGuard()).get(recordId);
    if (!row) return null;
    let record = rowToRecord(row, { detail: true });
    if (includeDistributedTarget) {
      record.distributedTarget = hasDistributedTargetAvailable()
        ? parseJsonField(row.distributed_target_json)
        : null;
    }
    if (hydrateBlobs === true) {
      record = hydrateRecordInSnapshot(database, record, recordId, { hydrateFields, maxHydrateBytes });
    }
    return record;
  }).deferred();
}

function getRecordsByIds(rawIds, { maxChars = undefined } = {}) {
  const ids = normalizeIdList(rawIds);
  if (ids.length === 0) return [];

  const database = ensureReadableDb();
  if (!database) return [];
  const cap = normalizeMaxChars(maxChars);

  return database.transaction(() => {
    if (cap !== null) {
      const out = [];
      for (const id of ids) {
        const rec = readRecordSlicedInSnapshot(database, id, cap, false);
        if (rec) out.push(rec);
      }
      return out;
    }

    const byId = new Map();
    for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = database
        .prepare(`SELECT * FROM tool_call_records WHERE id IN (${placeholders})${recordGuard()}`)
        .all(...chunk);
      for (const row of rows) {
        byId.set(row.id, rowToRecord(row, { detail: true }));
      }
    }
    return ids.map(id => byId.get(id)).filter(Boolean);
  }).deferred();
}

function getAssetsByRecordIds(recordIds) {
  const result = new Map();
  const database = ensureReadableDb();
  if (!database || !hasAssetsTablesAvailable()) return result;

  const ids = normalizeIdList(recordIds);
  if (ids.length === 0) return result;

  for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    // Never select b.data here — metadata lookup stays off BLOB overflow pages.
    const rows = database.prepare(`
      SELECT
        a.id,
        a.record_id,
        a.field,
        a.slot_index,
        a.json_path,
        a.encoding,
        a.declared_mime,
        a.media_kind,
        a.status,
        a.sha256,
        a.bytes AS asset_bytes,
        b.mime_type AS blob_mime_type,
        b.bytes AS blob_bytes
      FROM tool_call_record_assets a
      LEFT JOIN tool_call_record_blobs b ON a.sha256 = b.sha256
      WHERE a.record_id IN (${placeholders})
      ORDER BY a.record_id, a.field, a.slot_index
    `).all(...chunk);

    for (const row of rows) {
      const isStored = row.status === 'stored';
      const mime = isStored
        ? (row.blob_mime_type || row.declared_mime || 'application/octet-stream')
        : (row.declared_mime || `${row.media_kind}/unknown`);
      const bytes = isStored
        ? (row.blob_bytes != null ? row.blob_bytes : null)
        : (row.asset_bytes != null ? row.asset_bytes : null);
      const isSafeRaster = isStored && row.blob_mime_type != null
        ? isSafeRasterMime(row.blob_mime_type)
        : false;

      const entry = {
        id: row.id,
        recordId: row.record_id,
        field: row.field,
        slotIndex: row.slot_index,
        jsonPath: row.json_path,
        encoding: row.encoding,
        declaredMime: row.declared_mime,
        mime,
        mediaKind: row.media_kind,
        isSafeRaster,
        status: row.status,
        sha256: row.sha256,
        bytes
      };

      let list = result.get(row.record_id);
      if (!list) {
        list = [];
        result.set(row.record_id, list);
      }
      list.push(entry);
    }
  }

  return result;
}

function getBlobBySha256(sha256, { includeData = false } = {}) {
  const database = ensureReadableDb();
  if (!database || !hasAssetsTablesAvailable()) return null;

  const key = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : '';
  if (!key) return null;

  if (includeData !== true) {
    // Strictly omit `data` column so HEAD / 304 checks incur zero BLOB I/O.
    const row = database.prepare(`
      SELECT sha256, mime_type, bytes
      FROM tool_call_record_blobs
      WHERE sha256 = ?
    `).get(key);
    if (!row) return null;
    return {
      sha256: row.sha256,
      mime: row.mime_type,
      mediaKind: mimeToMediaKind(row.mime_type),
      isSafeRaster: isSafeRasterMime(row.mime_type),
      bytes: row.bytes
    };
  }

  const row = database.prepare(`
    SELECT sha256, mime_type, bytes, data
    FROM tool_call_record_blobs
    WHERE sha256 = ?
  `).get(key);
  if (!row) return null;

  const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
  const sniffed = sniffMediaMime(buf, row.mime_type);
  return {
    sha256: row.sha256,
    mime: sniffed.mime,
    mediaKind: sniffed.mediaKind,
    isSafeRaster: sniffed.isSafeRaster,
    bytes: row.bytes,
    data: buf
  };
}

function hasRecordAsset(recordId, sha256) {
  const database = ensureReadableDb();
  if (!database || !hasAssetsTablesAvailable()) return false;

  const recKey = typeof recordId === 'string' ? recordId.trim() : '';
  const shaKey = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : '';
  if (!recKey || !shaKey) return false;

  const row = database.prepare(`
    SELECT 1 AS found
    FROM tool_call_record_assets
    WHERE record_id = ? AND sha256 = ? AND status = 'stored'
    LIMIT 1
  `).get(recKey, shaKey);
  return Boolean(row);
}

function runCleanupBatch(database, cutoffMs, batchSize) {
  return database.transaction(() => {
    const idRows = database.prepare(`
      SELECT id FROM tool_call_records
      WHERE started_at_ms < ?
      ORDER BY started_at_ms ASC
      LIMIT ?
    `).all(cutoffMs, batchSize);
    if (idRows.length === 0) {
      return { deleted: 0, blobsDeleted: 0, done: true };
    }

    const ids = idRows.map(row => row.id);
    const idPlaceholders = ids.map(() => '?').join(', ');

    const candidateShas = database.prepare(`
      SELECT DISTINCT sha256
      FROM tool_call_record_assets
      WHERE record_id IN (${idPlaceholders}) AND sha256 IS NOT NULL
    `).all(...ids).map(row => row.sha256);

    const delInfo = database
      .prepare(`DELETE FROM tool_call_records WHERE id IN (${idPlaceholders})`)
      .run(...ids);

    let blobsDeleted = 0;
    for (let i = 0; i < candidateShas.length; i += ID_CHUNK_SIZE) {
      const shaChunk = candidateShas.slice(i, i + ID_CHUNK_SIZE);
      const shaPlaceholders = shaChunk.map(() => '?').join(', ');
      const blobInfo = database.prepare(`
        DELETE FROM tool_call_record_blobs
        WHERE sha256 IN (${shaPlaceholders})
          AND NOT EXISTS (
            SELECT 1 FROM tool_call_record_assets a
            WHERE a.sha256 = tool_call_record_blobs.sha256
          )
      `).run(...shaChunk);
      blobsDeleted += blobInfo.changes || 0;
    }

    return {
      deleted: delInfo.changes || 0,
      blobsDeleted,
      done: idRows.length < batchSize
    };
  }).immediate();
}

function cleanupExpired({ batchSize = DEFAULT_CLEANUP_BATCH_SIZE } = {}) {
  if (mode === 'ro') return Promise.reject(createReadOnlyError('cleanupExpired'));
  if (cleanupInFlight) return cleanupInFlight;

  const myGen = lifecycleGen;
  const run = async () => {
    initialize({ skipInitialCleanup: true });
    const retentionDays = Number(config.retentionDays);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return { status: 'success', deleted: 0, blobsDeleted: 0, skipped: true, reason: 'retentionDays<=0' };
    }

    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const effectiveBatchSize = normalizeInteger(batchSize, DEFAULT_CLEANUP_BATCH_SIZE, 1);
    let totalDeleted = 0;
    let totalBlobsDeleted = 0;
    let batches = 0;

    while (true) {
      if (myGen !== lifecycleGen || mode !== 'rw' || !db) {
        break;
      }
      const res = runCleanupBatch(db, cutoffMs, effectiveBatchSize);
      batches += 1;
      totalDeleted += res.deleted;
      totalBlobsDeleted += res.blobsDeleted;
      if (res.done) break;
      // Yield the event loop and write lock between batches.
      await new Promise(resolve => setImmediate(resolve));
    }

    return {
      status: 'success',
      deleted: totalDeleted,
      blobsDeleted: totalBlobsDeleted,
      batches,
      cutoff: new Date(cutoffMs).toISOString(),
      retentionDays
    };
  };

  const promise = run().finally(() => {
    if (cleanupInFlight === promise) {
      cleanupInFlight = null;
    }
  });
  cleanupInFlight = promise;
  return promise;
}

async function clearAll() {
  assertWritable('clearAll');
  initialize();
  const database = initDb();
  const deleted = database.transaction(() => {
    database.prepare('DELETE FROM tool_call_record_assets').run();
    database.prepare('DELETE FROM tool_call_record_blobs').run();
    const info = database.prepare('DELETE FROM tool_call_records').run();
    return info.changes || 0;
  }).immediate();
  return { status: 'success', deleted };
}

module.exports = {
  initialize,
  initializeReadOnly,
  shutdown,
  getConfig,
  saveConfig,
  getStatus,
  beginRecord: bestEffortWrite(beginRecord),
  recordDistributedTarget,
  finishRecord: bestEffortWrite(finishRecord),
  queryRecords,
  getQueryRefPointerById,
  getRecordById,
  getRecordsByIds,
  getAssetsByRecordIds,
  getBlobBySha256,
  hasRecordAsset,
  normalizeIdList,
  cleanupExpired,
  clearAll,
  CONFIG_PATH,
  DB_PATH
};
