'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { resolveEmotionMeta, intensityAt, clamp01, HOUR_MS, DEFAULT_RESIDUAL_RESOLVED } = require('../core/affect');
const { isWindowsReservedName } = require('./work-drawer');
const {
  assessExperienceAdmission,
  extractSourceTokens,
  attachSourceToken,
  isSameEventEvidence,
  hasOppositeExperiencePolarity
} = require('../core/experience-policy');

const APP_ID = 0x54473130; // 'TG10'
const LEGACY_APP_ID = 0x41533830; // 'AS80'
const SCHEMA_VERSION = 4;
const MAX_ACTIVE_INTERESTS = 3;
const MAX_PENDING_CONTINUATIONS = 3;
const MAX_LEISURE_CHAIN_DEPTH = 2;
const DEFAULT_THREAD_EXPIRE_MS = 30 * 24 * HOUR_MS;
const DEFAULT_MENTION_COOLDOWN_MS = 4 * HOUR_MS;
const SINGLETON_PREF_KEY_RE = /(?:^(?:回复|沟通|交流|说话|表达|输出|叙事|聊天|互动|联系|打扰|提醒|唤醒|作息|睡眠|起床|午休)|^(?:风格|语气|称呼|长度|频率|方式|节奏|模式|态度|底线|作息|时间)$|(?:称呼|语气|长度|频率|底线|作息|睡眠时间|起床时间|休息时间)$)/;
const EXPLICIT_REPLACE_VAL_RE = /^(?:不再|改成|换成|改为)/;

function isSingletonPreferenceKey(key, value = '') {
  const cleanKey = String(key || '').trim();
  const cleanVal = String(value || '').trim();
  if (SINGLETON_PREF_KEY_RE.test(cleanKey)) return true;
  if (cleanVal && EXPLICIT_REPLACE_VAL_RE.test(cleanVal)) return true;
  return false;
}

const SCHEMA_SQL = `
  CREATE TABLE agent_meta (
    agent_id TEXT PRIMARY KEY,
    last_user_at INTEGER NOT NULL DEFAULT 0,
    last_proactive_at INTEGER NOT NULL DEFAULT 0,
    turn_count INTEGER NOT NULL DEFAULT 0,
    last_drift_check_turn INTEGER NOT NULL DEFAULT 0,
    last_soul_write_turn INTEGER NOT NULL DEFAULT 0,
    last_nudge_turn INTEGER NOT NULL DEFAULT 0,
    last_reflect_at INTEGER NOT NULL DEFAULT 0,
    last_reflect_msg_id INTEGER NOT NULL DEFAULT 0,
    last_reflect_summary TEXT NOT NULL DEFAULT '',
    paused INTEGER NOT NULL DEFAULT 0,
    heartbeat_hours INTEGER NOT NULL DEFAULT 18,
    last_leisure_activity_at INTEGER NOT NULL DEFAULT 0,
    last_leisure_wake_at INTEGER NOT NULL DEFAULT 0,
    leisure_enabled INTEGER NOT NULL DEFAULT -1,
    leisure_floor_hours INTEGER NOT NULL DEFAULT 0,
    leisure_share_enabled INTEGER NOT NULL DEFAULT -1,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE affects (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT 'default',
    kind TEXT NOT NULL,
    mood_label TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    thread_id TEXT,
    initial_strength REAL NOT NULL,
    half_life_ms INTEGER NOT NULL,
    valence REAL NOT NULL DEFAULT 0,
    arousal REAL NOT NULL DEFAULT 0.4,
    started_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    resolved_at INTEGER,
    residual_factor REAL NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_affects_agent_status ON affects(agent_id, status, started_at);
  CREATE INDEX idx_affects_thread ON affects(agent_id, thread_id, status);

  CREATE TABLE user_facts (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'fact',
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global',
    source TEXT NOT NULL DEFAULT 'conversation',
    protected INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    supersedes_id TEXT,
    valid_until INTEGER,
    effective_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_facts_lookup ON user_facts(agent_id, category, key, scope, status);

  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT 'default',
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'follow_up',
    status TEXT NOT NULL DEFAULT 'open',
    follow_up_after INTEGER,
    expires_at INTEGER,
    mention_count INTEGER NOT NULL DEFAULT 0,
    last_mentioned_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_threads_agent_status ON threads(agent_id, status, updated_at);

  CREATE TABLE pills (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    text TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'user',
    created_at INTEGER NOT NULL,
    consumed_at INTEGER
  ) STRICT;
  CREATE INDEX idx_pills_pending ON pills(agent_id, consumed_at, created_at);

  CREATE TABLE experiences (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    scene TEXT NOT NULL DEFAULT 'global',
    trigger_cue TEXT NOT NULL DEFAULT '',
    behavior_guidance TEXT NOT NULL,
    evidence_note TEXT NOT NULL DEFAULT '',
    counter_note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'trial',
    support_count INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_exp_agent_status ON experiences(agent_id, status, scene);

  CREATE TABLE interests (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    question TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'self',
    status TEXT NOT NULL DEFAULT 'active',
    progress_note TEXT NOT NULL DEFAULT '',
    next_step TEXT NOT NULL DEFAULT '',
    last_explored_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_interests_agent_status ON interests(agent_id, status);

  CREATE TABLE works (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    interest_id TEXT,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    artifact_path TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    stage TEXT NOT NULL DEFAULT 'completed',
    origin_kind TEXT NOT NULL DEFAULT 'original',
    content_text TEXT NOT NULL DEFAULT '',
    verified INTEGER NOT NULL DEFAULT 0,
    shared_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_works_agent_status ON works(agent_id, status);

  CREATE TABLE proactive_log (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    dedup_key TEXT NOT NULL UNIQUE,
    ref_id TEXT,
    status TEXT NOT NULL DEFAULT 'reserved',
    summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    sent_at INTEGER
  ) STRICT;
  CREATE INDEX idx_proactive_time ON proactive_log(created_at, agent_id, status);

  CREATE TABLE milestones (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    title TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    event_date TEXT NOT NULL,
    remind_before_days INTEGER NOT NULL DEFAULT 3,
    annual INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_milestones_agent ON milestones(agent_id, status, event_date);

  CREATE TABLE injection_logs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT 'default',
    scene TEXT NOT NULL DEFAULT 'casual',
    char_count INTEGER NOT NULL DEFAULT 0,
    affect_count INTEGER NOT NULL DEFAULT 0,
    thread_count INTEGER NOT NULL DEFAULT 0,
    fact_count INTEGER NOT NULL DEFAULT 0,
    pill_count INTEGER NOT NULL DEFAULT 0,
    conflict_count INTEGER NOT NULL DEFAULT 0,
    preview_text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_injection_agent_time ON injection_logs(agent_id, created_at DESC);

  CREATE TABLE family_pulse (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_pulse_expires ON family_pulse(expires_at DESC, created_at DESC);

  CREATE TABLE metabolism_proposals (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_ids TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL,
    proposed_json TEXT NOT NULL DEFAULT '{}',
    requires_approval INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_metabolism_agent_status ON metabolism_proposals(agent_id, status, created_at DESC);

  CREATE TABLE reflection_logs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    trigger_reason TEXT NOT NULL DEFAULT 'idle',
    model TEXT NOT NULL DEFAULT '',
    input_messages INTEGER NOT NULL DEFAULT 0,
    input_diaries INTEGER NOT NULL DEFAULT 0,
    applied_json TEXT NOT NULL DEFAULT '{}',
    proposals_created INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ok',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_reflect_agent_time ON reflection_logs(agent_id, created_at DESC);

  CREATE TABLE leisure_logs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL DEFAULT 'floor',
    mode TEXT NOT NULL DEFAULT 'explore',
    summary TEXT NOT NULL DEFAULT '',
    tool_used TEXT NOT NULL DEFAULT '',
    evidence_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'ok',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX idx_leisure_logs_agent_time ON leisure_logs(agent_id, created_at DESC);

  CREATE TABLE leisure_continuations (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    due_at INTEGER NOT NULL,
    chain_depth INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  ) STRICT;
  CREATE INDEX idx_leisure_cont_agent_due ON leisure_continuations(agent_id, status, due_at);
`;

const V2_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS milestones (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    title TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    event_date TEXT NOT NULL,
    remind_before_days INTEGER NOT NULL DEFAULT 3,
    annual INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_milestones_agent ON milestones(agent_id, status, event_date);

  CREATE TABLE IF NOT EXISTS injection_logs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT 'default',
    scene TEXT NOT NULL DEFAULT 'casual',
    char_count INTEGER NOT NULL DEFAULT 0,
    affect_count INTEGER NOT NULL DEFAULT 0,
    thread_count INTEGER NOT NULL DEFAULT 0,
    fact_count INTEGER NOT NULL DEFAULT 0,
    pill_count INTEGER NOT NULL DEFAULT 0,
    conflict_count INTEGER NOT NULL DEFAULT 0,
    preview_text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_injection_agent_time ON injection_logs(agent_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS family_pulse (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_pulse_expires ON family_pulse(expires_at DESC, created_at DESC);

  CREATE TABLE IF NOT EXISTS metabolism_proposals (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_ids TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL,
    proposed_json TEXT NOT NULL DEFAULT '{}',
    requires_approval INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_metabolism_agent_status ON metabolism_proposals(agent_id, status, created_at DESC);
`;

const V3_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS reflection_logs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    trigger_reason TEXT NOT NULL DEFAULT 'idle',
    model TEXT NOT NULL DEFAULT '',
    input_messages INTEGER NOT NULL DEFAULT 0,
    input_diaries INTEGER NOT NULL DEFAULT 0,
    applied_json TEXT NOT NULL DEFAULT '{}',
    proposals_created INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ok',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_reflect_agent_time ON reflection_logs(agent_id, created_at DESC);
`;

const V4_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS leisure_logs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL DEFAULT 'floor',
    mode TEXT NOT NULL DEFAULT 'explore',
    summary TEXT NOT NULL DEFAULT '',
    tool_used TEXT NOT NULL DEFAULT '',
    evidence_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'ok',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_leisure_logs_agent_time ON leisure_logs(agent_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS leisure_continuations (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    due_at INTEGER NOT NULL,
    chain_depth INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_leisure_cont_agent_due ON leisure_continuations(agent_id, status, due_at);
`;

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function dayStartMs(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function openSoulDb(filename = ':memory:', { clock = Date.now, allowedArtifactRoots = null } = {}) {
  if (filename !== ':memory:') {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
  }
  const db = new Database(filename, { timeout: 3000 });
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 3000');
  if (filename !== ':memory:') {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('wal_autocheckpoint = 250');
    db.pragma('journal_size_limit = 1048576');
  }

  const resolvedArtifactRoots = [path.resolve(os.tmpdir())];
  if (filename && filename !== ':memory:') {
    resolvedArtifactRoots.push(path.resolve(path.dirname(filename)));
  }
  if (Array.isArray(allowedArtifactRoots)) {
    for (const root of allowedArtifactRoots) {
      if (root) resolvedArtifactRoots.push(path.resolve(String(root)));
    }
  }

  function isAllowedLocalArtifactPath(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw || /^(?:\\\\|\/\/)/.test(raw) || isWindowsReservedName(raw)) {
      return false;
    }
    const full = path.resolve(raw);
    const segments = full.split(/[\\/]+/).filter(Boolean);
    if (segments.some((seg) => !seg.endsWith(':') && isWindowsReservedName(seg))) {
      return false;
    }
    const isWin = process.platform === 'win32';
    const normFull = isWin ? full.toLowerCase() : full;
    for (const root of resolvedArtifactRoots) {
      const prefix = root.endsWith(path.sep) ? root : root + path.sep;
      const normRoot = isWin ? root.toLowerCase() : root;
      const normPrefix = isWin ? prefix.toLowerCase() : prefix;
      if (normFull !== normRoot && normFull.startsWith(normPrefix)) {
        return true;
      }
    }
    return false;
  }

  const currentAppId = db.pragma('application_id', { simple: true });
  const version = db.pragma('user_version', { simple: true });
  if (currentAppId !== 0 && currentAppId !== APP_ID && currentAppId !== LEGACY_APP_ID) {
    db.close();
    throw new Error(`Unexpected SQLite application_id: ${currentAppId}`);
  }
  if (version === 0) {
    db.exec(SCHEMA_SQL);
    db.pragma(`application_id = ${APP_ID}`);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  } else if (version < SCHEMA_VERSION) {
    db.transaction(() => {
      if (version < 2) {
        const factCols = db.prepare('PRAGMA table_info(user_facts)').all();
        if (!factCols.some((c) => c.name === 'effective_at')) {
          db.exec('ALTER TABLE user_facts ADD COLUMN effective_at INTEGER;');
        }
        db.exec(V2_MIGRATION_SQL);
      }
      if (version < 3) {
        const metaCols = db.prepare('PRAGMA table_info(agent_meta)').all();
        if (metaCols.length > 0) {
          const addMetaCol = (name, def) => {
            if (!metaCols.some((c) => c.name === name)) {
              db.exec(`ALTER TABLE agent_meta ADD COLUMN ${name} ${def};`);
            }
          };
          addMetaCol('last_soul_write_turn', 'INTEGER NOT NULL DEFAULT 0');
          addMetaCol('last_nudge_turn', 'INTEGER NOT NULL DEFAULT 0');
          addMetaCol('last_reflect_at', 'INTEGER NOT NULL DEFAULT 0');
          addMetaCol('last_reflect_msg_id', 'INTEGER NOT NULL DEFAULT 0');
          addMetaCol('last_reflect_summary', "TEXT NOT NULL DEFAULT ''");
        }
        db.exec(V3_MIGRATION_SQL);
      }
      if (version < 4) {
        const metaCols = db.prepare('PRAGMA table_info(agent_meta)').all();
        if (metaCols.length > 0) {
          const addMetaCol = (name, def) => {
            if (!metaCols.some((c) => c.name === name)) {
              db.exec(`ALTER TABLE agent_meta ADD COLUMN ${name} ${def};`);
            }
          };
          addMetaCol('last_leisure_activity_at', 'INTEGER NOT NULL DEFAULT 0');
          addMetaCol('last_leisure_wake_at', 'INTEGER NOT NULL DEFAULT 0');
          addMetaCol('leisure_enabled', 'INTEGER NOT NULL DEFAULT -1');
          addMetaCol('leisure_floor_hours', 'INTEGER NOT NULL DEFAULT 0');
          addMetaCol('leisure_share_enabled', 'INTEGER NOT NULL DEFAULT -1');
        }
        const workCols = db.prepare('PRAGMA table_info(works)').all();
        if (workCols.length > 0) {
          const addWorkCol = (name, def) => {
            if (!workCols.some((c) => c.name === name)) {
              db.exec(`ALTER TABLE works ADD COLUMN ${name} ${def};`);
            }
          };
          addWorkCol('stage', "TEXT NOT NULL DEFAULT 'completed'");
          addWorkCol('origin_kind', "TEXT NOT NULL DEFAULT 'original'");
          addWorkCol('content_text', "TEXT NOT NULL DEFAULT ''");
          addWorkCol('verified', 'INTEGER NOT NULL DEFAULT 1');
        }
        db.exec(V4_MIGRATION_SQL);
      }
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
  } else if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(`Unsupported TimeGrain schema version: ${version}`);
  }

  function nowMs(override) {
    const t = override ?? clock();
    return Number.isFinite(t) ? Math.floor(t) : Date.now();
  }

  function getMeta(agentId) {
    return db.prepare('SELECT * FROM agent_meta WHERE agent_id = ?').get(agentId) || null;
  }

  function ensureMeta(agentId, now = nowMs()) {
    let row = db.prepare('SELECT * FROM agent_meta WHERE agent_id = ?').get(agentId);
    if (!row) {
      db.prepare(`
        INSERT INTO agent_meta(agent_id, last_user_at, last_proactive_at, turn_count, last_drift_check_turn, paused, heartbeat_hours, updated_at)
        VALUES (?, 0, 0, 0, 0, 0, 18, ?)
      `).run(agentId, now);
      row = db.prepare('SELECT * FROM agent_meta WHERE agent_id = ?').get(agentId);
    }
    return row;
  }

  const recordUserTurn = db.transaction((agentId, now = nowMs(), driftInterval = 20) => {
    const meta = ensureMeta(agentId, now);
    const prevLastUser = meta.last_user_at;
    const nextTurn = meta.turn_count + 1;
    const nextLastUser = Math.max(prevLastUser, now);
    const needDriftCheck = driftInterval > 0 && nextTurn - meta.last_drift_check_turn >= driftInterval;
    const nextDriftTurn = needDriftCheck ? nextTurn : meta.last_drift_check_turn;
    db.prepare(`
      UPDATE agent_meta
      SET last_user_at = ?, turn_count = ?, last_drift_check_turn = ?, updated_at = ?
      WHERE agent_id = ?
    `).run(nextLastUser, nextTurn, nextDriftTurn, now, agentId);

    // Reunion mood-recovery: gently soften lingering unthreaded waiting/concern after >=2h quiet gap.
    let recoveredAffects = 0;
    if (prevLastUser > 0 && now - prevLastUser >= 2 * HOUR_MS) {
      const res = db.prepare(`
        UPDATE affects
        SET initial_strength = ROUND(initial_strength * 0.78, 4), updated_at = ?
        WHERE agent_id = ? AND status = 'active'
          AND thread_id IS NULL
          AND kind IN ('concern', 'sadness', 'disappointment')
          AND ? - started_at >= ?
      `).run(now, agentId, now, 2 * HOUR_MS);
      recoveredAffects = res.changes;
    }

    return { turnCount: nextTurn, lastUserAt: nextLastUser, needDriftCheck, recoveredAffects };
  });

  function setPaused(agentId, paused, now = nowMs()) {
    ensureMeta(agentId, now);
    db.prepare('UPDATE agent_meta SET paused = ?, updated_at = ? WHERE agent_id = ?')
      .run(paused ? 1 : 0, now, agentId);
    return ensureMeta(agentId, now);
  }

  function markSoulWrite(agentId, now = nowMs()) {
    const meta = ensureMeta(agentId, now);
    db.prepare('UPDATE agent_meta SET last_soul_write_turn = ?, updated_at = ? WHERE agent_id = ?')
      .run(meta.turn_count, now, agentId);
    return meta.turn_count;
  }

  function markNudgeShown(agentId, now = nowMs()) {
    const meta = ensureMeta(agentId, now);
    db.prepare('UPDATE agent_meta SET last_nudge_turn = ?, updated_at = ? WHERE agent_id = ?')
      .run(meta.turn_count, now, agentId);
    return meta.turn_count;
  }

  const recordReflection = db.transaction(({
    agentId,
    triggerReason = 'idle',
    model = '',
    inputMessages = 0,
    inputDiaries = 0,
    applied = {},
    proposalsCreated = 0,
    summary = '',
    status = 'ok',
    error = '',
    lastReflectMsgId = 0,
    advanceCursor = true,
    now = nowMs()
  }) => {
    const meta = ensureMeta(agentId, now);
    const id = makeId('ref');
    const cleanSummary = String(summary || '').trim().slice(0, 400);
    db.prepare(`
      INSERT INTO reflection_logs(id, agent_id, trigger_reason, model, input_messages, input_diaries, applied_json, proposals_created, summary, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      agentId,
      String(triggerReason || 'idle'),
      String(model || ''),
      Math.max(0, Math.floor(Number(inputMessages) || 0)),
      Math.max(0, Math.floor(Number(inputDiaries) || 0)),
      JSON.stringify(applied || {}),
      Math.max(0, Math.floor(Number(proposalsCreated) || 0)),
      cleanSummary,
      String(status || 'ok'),
      String(error || '').slice(0, 400),
      now
    );

    db.prepare(`
      DELETE FROM reflection_logs
      WHERE agent_id = ? AND id NOT IN (
        SELECT id FROM reflection_logs WHERE agent_id = ? ORDER BY created_at DESC LIMIT 100
      )
    `).run(agentId, agentId);

    if (advanceCursor && status === 'ok') {
      const nextMsgId = Math.max(meta.last_reflect_msg_id || 0, Math.floor(Number(lastReflectMsgId) || 0));
      const nextSummary = cleanSummary || meta.last_reflect_summary || '';
      db.prepare(`
        UPDATE agent_meta
        SET last_reflect_at = ?, last_reflect_msg_id = ?, last_reflect_summary = ?, updated_at = ?
        WHERE agent_id = ?
      `).run(now, nextMsgId, nextSummary, now, agentId);
    }

    return db.prepare('SELECT * FROM reflection_logs WHERE id = ?').get(id);
  });

  function listReflectionLogs(agentId, limit = 15) {
    const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 15)));
    return db.prepare('SELECT * FROM reflection_logs WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?').all(agentId, cap);
  }

  function setHeartbeatHours(agentId, hours, now = nowMs()) {
    const clamped = Math.max(2, Math.min(168, Math.round(Number(hours) || 18)));
    ensureMeta(agentId, now);
    db.prepare('UPDATE agent_meta SET heartbeat_hours = ?, updated_at = ? WHERE agent_id = ?')
      .run(clamped, now, agentId);
    return ensureMeta(agentId, now);
  }

  function updateAgentLeisureSettings(agentId, updates = {}, now = nowMs()) {
    const meta = ensureMeta(agentId, now);
    const normalizeTri = (val, current) => {
      if (val === undefined) return current;
      if (val === null || val === -1 || val === 'inherit') return -1;
      if (val === true || val === 1 || val === 'on' || val === 'true') return 1;
      if (val === false || val === 0 || val === 'off' || val === 'false') return 0;
      return current;
    };
    const nextEnabled = normalizeTri(updates.leisureEnabled, meta.leisure_enabled ?? -1);
    const nextShareEnabled = normalizeTri(updates.leisureShareEnabled, meta.leisure_share_enabled ?? -1);
    let nextFloor = meta.leisure_floor_hours ?? 0;
    if (updates.leisureFloorHours !== undefined) {
      const n = Number(updates.leisureFloorHours);
      nextFloor = Number.isFinite(n) && n > 0 ? Math.max(6, Math.min(336, Math.round(n))) : 0;
    }
    db.prepare(`
      UPDATE agent_meta
      SET leisure_enabled = ?, leisure_floor_hours = ?, leisure_share_enabled = ?, updated_at = ?
      WHERE agent_id = ?
    `).run(nextEnabled, nextFloor, nextShareEnabled, now, agentId);
    return ensureMeta(agentId, now);
  }

  function markLeisureActivity(agentId, now = nowMs()) {
    const meta = ensureMeta(agentId, now);
    const nextAt = Math.max(meta.last_leisure_activity_at || 0, now);
    db.prepare('UPDATE agent_meta SET last_leisure_activity_at = ?, updated_at = ? WHERE agent_id = ?')
      .run(nextAt, now, agentId);
    return nextAt;
  }

  function markLeisureWake(agentId, now = nowMs()) {
    const meta = ensureMeta(agentId, now);
    const nextAt = Math.max(meta.last_leisure_wake_at || 0, now);
    db.prepare('UPDATE agent_meta SET last_leisure_wake_at = ?, updated_at = ? WHERE agent_id = ?')
      .run(nextAt, now, agentId);
    return nextAt;
  }

  function markLeisureBaseline(agentId, now = nowMs()) {
    const nextAt = markLeisureWake(agentId, now);
    const existingBaseline = db.prepare(`
      SELECT id FROM leisure_logs WHERE agent_id = ? AND trigger_kind = 'baseline' LIMIT 1
    `).get(agentId);
    if (!existingBaseline) {
      db.prepare(`
        INSERT INTO leisure_logs(id, agent_id, trigger_kind, mode, summary, tool_used, evidence_json, status, error, created_at)
        VALUES (?, ?, 'baseline', 'init', ?, '', '{}', 'baseline', '', ?)
      `).run(makeId('lsr'), agentId, '首次启用闲暇保底计时基准（未触发模型唤醒）', now);
    }
    return nextAt;
  }

  // Strictly read-only: uses getMeta, never ensureMeta.
  function getLeisureWakeSummary(agentId) {
    const meta = getMeta(agentId);
    const actualRow = db.prepare(`
      SELECT created_at, trigger_kind, status
      FROM leisure_logs
      WHERE agent_id = ? AND trigger_kind IN ('floor', 'continuation', 'manual')
      ORDER BY created_at DESC LIMIT 1
    `).get(agentId);
    const baselineRow = db.prepare(`
      SELECT created_at
      FROM leisure_logs
      WHERE agent_id = ? AND trigger_kind = 'baseline'
      ORDER BY created_at DESC LIMIT 1
    `).get(agentId);
    if (actualRow) {
      return {
        lastActualWakeAt: actualRow.created_at,
        baselineInitializedAt: baselineRow?.created_at || 0,
        wakeTimestampKind: 'actual_wake'
      };
    }
    if (baselineRow) {
      return {
        lastActualWakeAt: 0,
        baselineInitializedAt: baselineRow.created_at,
        wakeTimestampKind: 'baseline_only'
      };
    }
    if ((meta?.last_leisure_wake_at || 0) > 0) {
      return {
        lastActualWakeAt: 0,
        baselineInitializedAt: meta.last_leisure_wake_at,
        wakeTimestampKind: 'legacy_baseline_or_unverified'
      };
    }
    return {
      lastActualWakeAt: 0,
      baselineInitializedAt: 0,
      wakeTimestampKind: 'never'
    };
  }

  function recordLeisureRun({
    id: explicitId = null,
    agentId,
    triggerKind = 'floor',
    mode = 'explore',
    summary = '',
    toolUsed = '',
    evidence = {},
    status = 'ok',
    error = '',
    now = nowMs()
  }) {
    ensureMeta(agentId, now);
    const id = (explicitId && /^lsr_[A-Za-z0-9_-]{6,40}$/.test(String(explicitId))) ? String(explicitId) : makeId('lsr');
    const cleanSummary = String(summary || '').trim().slice(0, 600);
    db.prepare(`
      INSERT INTO leisure_logs(id, agent_id, trigger_kind, mode, summary, tool_used, evidence_json, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      agentId,
      String(triggerKind || 'floor'),
      String(mode || 'explore'),
      cleanSummary,
      String(toolUsed || '').slice(0, 200),
      JSON.stringify(evidence || {}),
      String(status || 'ok'),
      String(error || '').slice(0, 400),
      now
    );

    db.prepare(`
      DELETE FROM leisure_logs
      WHERE agent_id = ? AND id NOT IN (
        SELECT id FROM leisure_logs WHERE agent_id = ? ORDER BY created_at DESC, id DESC LIMIT 100
      )
    `).run(agentId, agentId);

    return db.prepare('SELECT * FROM leisure_logs WHERE id = ?').get(id);
  }

  function listLeisureLogs(agentId, limit = 20) {
    const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    if (!agentId) {
      return db.prepare('SELECT * FROM leisure_logs ORDER BY created_at DESC, id DESC LIMIT ?').all(cap);
    }
    return db.prepare('SELECT * FROM leisure_logs WHERE agent_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(agentId, cap);
  }

  function getLeisureLogById(id) {
    if (!id) return null;
    return db.prepare('SELECT * FROM leisure_logs WHERE id = ?').get(String(id)) || null;
  }

  function queryLeisureLogs({
    agentIds = null,
    agentId = null,
    excludeBaseline = false,
    fromMs = null,
    toMs = null,
    limit = 100,
    offset = 0
  } = {}) {
    const clauses = [];
    const params = [];
    if (agentId) {
      clauses.push('agent_id = ?');
      params.push(String(agentId));
    } else if (Array.isArray(agentIds)) {
      const uniq = Array.from(new Set(agentIds.map((x) => String(x)).filter(Boolean))).slice(0, 500);
      if (uniq.length === 0) return { total: 0, rows: [] };
      clauses.push(`agent_id IN (${uniq.map(() => '?').join(', ')})`);
      params.push(...uniq);
    }
    if (excludeBaseline) {
      clauses.push("trigger_kind != 'baseline'");
    }
    if (Number.isFinite(fromMs)) {
      clauses.push('created_at >= ?');
      params.push(Math.floor(fromMs));
    }
    if (Number.isFinite(toMs)) {
      clauses.push('created_at <= ?');
      params.push(Math.floor(toMs));
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 100)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const total = db.prepare(`SELECT COUNT(*) AS n FROM leisure_logs ${whereSql}`).get(...params).n;
    const rows = db.prepare(`SELECT * FROM leisure_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, safeLimit, safeOffset);
    return { total, rows };
  }

  function countGlobalLeisureToday(now = nowMs()) {
    const start = dayStartMs(now);
    return db.prepare(`
      SELECT COUNT(*) AS n FROM leisure_logs
      WHERE created_at >= ?
        AND trigger_kind IN ('floor', 'continuation')
        AND status IN ('ok', 'rest', 'explored', 'created', 'shared', 'unknown')
    `).get(start).n;
  }

  function normContinuationTopic(s) {
    return String(s || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  }

  function isSameContinuationTopic(a, b) {
    const na = normContinuationTopic(a);
    const nb = normContinuationTopic(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    return guidanceSimilarity(a, b) >= 0.65;
  }

  const scheduleLeisureContinuation = db.transaction(({
    agentId,
    topic,
    note = '',
    afterHours = null,
    dueAt = null,
    chainDepth = null,
    activeRunDepth = 0,
    activeContinuationId = null,
    now = nowMs()
  }) => {
    const cleanTopic = String(topic || '').trim();
    if (!cleanTopic) throw new Error('continuation topic is required');

    // Anti-evasion: renaming topic while already inside a max-depth continuation run is blocked.
    if (Number(activeRunDepth) >= MAX_LEISURE_CHAIN_DEPTH) {
      return { status: 'max_depth_reached', maxDepth: MAX_LEISURE_CHAIN_DEPTH };
    }

    const hasExplicitDepth = chainDepth !== undefined && chainDepth !== null && String(chainDepth).trim() !== '' && Number.isFinite(Number(chainDepth)) && Number(chainDepth) > 0;
    const explicitDepth = hasExplicitDepth ? Math.floor(Number(chainDepth)) : null;
    if (explicitDepth !== null && explicitDepth > MAX_LEISURE_CHAIN_DEPTH) {
      return { status: 'max_depth_reached', maxDepth: MAX_LEISURE_CHAIN_DEPTH };
    }

    ensureMeta(agentId, now);
    const pending = db.prepare(`
      SELECT * FROM leisure_continuations
      WHERE agent_id = ? AND status = 'pending'
      ORDER BY due_at ASC
    `).all(agentId);

    const runningRow = activeContinuationId
      ? (pending.find((r) => r.id === activeContinuationId) || null)
      : null;
    const waitingPending = activeContinuationId
      ? pending.filter((r) => r.id !== activeContinuationId)
      : pending;

    const sameWaiting = waitingPending.find((r) => isSameContinuationTopic(r.topic, cleanTopic));
    let depth = 1;
    let cancelRowId = null;
    if (sameWaiting) {
      // Case A: refining an unexecuted bookmark waiting in queue must NOT burn chain_depth.
      depth = explicitDepth !== null ? explicitDepth : sameWaiting.chain_depth;
      if (depth > MAX_LEISURE_CHAIN_DEPTH) {
        return { status: 'max_depth_reached', maxDepth: MAX_LEISURE_CHAIN_DEPTH };
      }
      cancelRowId = sameWaiting.id;
    } else if (runningRow && isSameContinuationTopic(runningRow.topic, cleanTopic)) {
      // Case B: scheduling next link for the currently executing continuation; do NOT cancel runningRow.
      depth = explicitDepth !== null ? explicitDepth : (Number(runningRow.chain_depth) || 1) + 1;
      if (depth > MAX_LEISURE_CHAIN_DEPTH) {
        return { status: 'max_depth_reached', maxDepth: MAX_LEISURE_CHAIN_DEPTH };
      }
      if (waitingPending.length >= MAX_PENDING_CONTINUATIONS) {
        return {
          status: 'queue_full',
          maxPending: MAX_PENDING_CONTINUATIONS,
          pending: waitingPending
        };
      }
    } else {
      // Case C: brand-new bookmark (or follow-up on a recently completed topic within 6h).
      const recentCompleted = db.prepare(`
        SELECT * FROM leisure_continuations
        WHERE agent_id = ? AND status = 'completed' AND COALESCE(completed_at, created_at) >= ?
        ORDER BY COALESCE(completed_at, created_at) DESC
        LIMIT 5
      `).all(agentId, now - 6 * HOUR_MS);
      const recentSame = recentCompleted.find((r) => isSameContinuationTopic(r.topic, cleanTopic));
      depth = explicitDepth !== null ? explicitDepth : (recentSame ? recentSame.chain_depth + 1 : 1);
      if (depth > MAX_LEISURE_CHAIN_DEPTH) {
        return { status: 'max_depth_reached', maxDepth: MAX_LEISURE_CHAIN_DEPTH };
      }
      if (waitingPending.length >= MAX_PENDING_CONTINUATIONS) {
        return {
          status: 'queue_full',
          maxPending: MAX_PENDING_CONTINUATIONS,
          pending: waitingPending
        };
      }
    }

    let resolvedDue = Number.isFinite(Number(dueAt)) && Number(dueAt) > now ? Math.floor(Number(dueAt)) : 0;
    if (!resolvedDue) {
      const hours = Number.isFinite(Number(afterHours)) && Number(afterHours) > 0
        ? Math.max(0.25, Math.min(168, Number(afterHours)))
        : 0.5;
      resolvedDue = now + Math.round(hours * HOUR_MS);
    }

    if (cancelRowId) {
      db.prepare(`
        UPDATE leisure_continuations
        SET status = 'cancelled', completed_at = ?
        WHERE id = ? AND agent_id = ? AND status = 'pending'
      `).run(now, cancelRowId, agentId);
    }

    const id = makeId('lct');
    db.prepare(`
      INSERT INTO leisure_continuations(id, agent_id, topic, note, due_at, chain_depth, status, created_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
    `).run(id, agentId, cleanTopic.slice(0, 120), String(note || '').trim().slice(0, 400), resolvedDue, depth, now);

    return {
      status: 'scheduled',
      updatedExisting: Boolean(cancelRowId),
      continuation: db.prepare('SELECT * FROM leisure_continuations WHERE id = ?').get(id)
    };
  });

  function expireStaleContinuations(now = nowMs(), maxOverdueMs = 7 * 24 * HOUR_MS) {
    const cutoff = now - Math.max(HOUR_MS, Number(maxOverdueMs) || 7 * 24 * HOUR_MS);
    return db.prepare(`
      UPDATE leisure_continuations
      SET status = 'expired', completed_at = ?
      WHERE status = 'pending' AND due_at <= ?
    `).run(now, cutoff).changes;
  }

  function listPendingContinuations(agentId = null, { dueBefore = null } = {}) {
    const clauses = ["status = 'pending'"];
    const params = [];
    if (agentId) {
      clauses.push('agent_id = ?');
      params.push(agentId);
    }
    if (Number.isFinite(dueBefore)) {
      clauses.push('due_at <= ?');
      params.push(Math.floor(dueBefore));
    }
    return db.prepare(`SELECT * FROM leisure_continuations WHERE ${clauses.join(' AND ')} ORDER BY due_at ASC`).all(...params);
  }

  function completeContinuation(agentId, id, now = nowMs()) {
    const res = db.prepare(`
      UPDATE leisure_continuations SET status = 'completed', completed_at = ?
      WHERE id = ? AND agent_id = ? AND status = 'pending'
    `).run(now, id, agentId);
    return res.changes > 0 ? db.prepare('SELECT * FROM leisure_continuations WHERE id = ?').get(id) : null;
  }

  function cancelLeisureContinuation(agentId, id = null, now = nowMs()) {
    if (id) {
      const res = db.prepare(`
        UPDATE leisure_continuations SET status = 'cancelled', completed_at = ?
        WHERE id = ? AND agent_id = ? AND status = 'pending'
      `).run(now, id, agentId);
      return res.changes;
    }
    return db.prepare(`
      UPDATE leisure_continuations SET status = 'cancelled', completed_at = ?
      WHERE agent_id = ? AND status = 'pending'
    `).run(now, agentId).changes;
  }

  // --- Affects ---
  function addAffect({
    agentId,
    conversationId = 'default',
    mood,
    moodLabel,
    intensity,
    initialStrength,
    reason = '',
    threadId = null,
    halfLifeHours,
    valence,
    arousal,
    now = nowMs()
  }) {
    const rawMood = mood ?? moodLabel;
    const rawStrength = intensity ?? initialStrength ?? 0.55;
    const hasExplicitCoords =
      (valence !== undefined && valence !== null && valence !== '' && Number.isFinite(Number(valence))) ||
      (arousal !== undefined && arousal !== null && arousal !== '' && Number.isFinite(Number(arousal)));
    const meta = resolveEmotionMeta(
      rawMood,
      halfLifeHours,
      hasExplicitCoords ? { valence, arousal } : null
    );
    const strength = clamp01(rawStrength, 0.55);
    const cleanReason = String(reason || '').trim().slice(0, 500);
    const normThreadId = threadId || null;

    const existing = db.prepare(`
      SELECT * FROM affects
      WHERE agent_id = ? AND status = 'active' AND mood_label = ?
        AND ((thread_id IS NULL AND ? IS NULL) OR thread_id = ?)
      ORDER BY started_at DESC
      LIMIT 1
    `).get(agentId, meta.moodLabel, normThreadId, normThreadId);

    if (existing) {
      const currentVal = intensityAt(existing, now);
      const nextStrength = Math.max(strength, currentVal);
      const nextReason = cleanReason || existing.reason || '';
      db.prepare(`
        UPDATE affects
        SET kind = ?, reason = ?, conversation_id = ?, initial_strength = ?,
            half_life_ms = ?, valence = ?, arousal = ?, started_at = ?, updated_at = ?
        WHERE id = ?
      `).run(
        meta.kind, nextReason, conversationId, nextStrength,
        meta.halfLifeMs, meta.valence, meta.arousal, now, now, existing.id
      );
      return db.prepare('SELECT * FROM affects WHERE id = ?').get(existing.id);
    }

    const id = makeId('aff');
    db.prepare(`
      INSERT INTO affects(id, agent_id, conversation_id, kind, mood_label, reason, thread_id, initial_strength, half_life_ms, valence, arousal, started_at, status, resolved_at, residual_factor, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, 1, ?)
    `).run(
      id, agentId, conversationId, meta.kind, meta.moodLabel,
      cleanReason, normThreadId, strength, meta.halfLifeMs,
      meta.valence, meta.arousal, now, now
    );
    return db.prepare('SELECT * FROM affects WHERE id = ?').get(id);
  }

  function listAffects(agentId, { includeResolved = true, limit = 120 } = {}) {
    const cap = Math.max(10, Math.min(500, Math.floor(Number(limit) || 120)));
    if (includeResolved) {
      return db.prepare(`
        SELECT * FROM affects
        WHERE agent_id = ? AND status != 'archived'
        ORDER BY (status = 'active') DESC, started_at DESC
        LIMIT ?
      `).all(agentId, cap);
    }
    return db.prepare(`
      SELECT * FROM affects
      WHERE agent_id = ? AND status = 'active'
      ORDER BY started_at DESC
      LIMIT ?
    `).all(agentId, cap);
  }

  function resolveAffect(agentId, affectId, { mode = 'resolved', now = nowMs() } = {}) {
    const row = db.prepare('SELECT * FROM affects WHERE id = ? AND agent_id = ?').get(affectId, agentId);
    if (!row) return null;
    const residual = mode === 'reappraised' ? 0 : DEFAULT_RESIDUAL_RESOLVED;
    const nextStatus = mode === 'reappraised' ? 'reappraised' : 'resolved';
    db.prepare(`
      UPDATE affects SET status = ?, resolved_at = ?, residual_factor = ?, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(nextStatus, now, residual, now, affectId, agentId);
    return db.prepare('SELECT * FROM affects WHERE id = ?').get(affectId);
  }

  // --- Facts / Preferences / Boundaries (S3 protected confirmation + P16 multi-value preferences) ---
  function normFactValue(s) {
    return String(s || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  }

  function normFactKey(s) {
    return String(s || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  }

  const setFact = db.transaction(({
    id: targetId = null,
    agentId,
    category = 'fact',
    key,
    value,
    scope = 'global',
    source = 'conversation',
    isProtected = false,
    validUntil = null,
    effectiveAt = null,
    mode = 'auto',
    userConfirmed = false,
    now = nowMs()
  }) => {
    const cleanKey = String(key || '').trim().slice(0, 120);
    const cleanValue = String(value || '').trim().slice(0, 2000);
    if (!cleanKey || !cleanValue) throw new Error('key and value are required');

    const normalizedValidUntil = Number.isFinite(validUntil) ? Math.floor(validUntil) : null;
    const normalizedEffectiveAt = Number.isFinite(effectiveAt) ? Math.floor(effectiveAt) : now;
    const isCore = category === 'core_identity' || isProtected;
    const protectedFlag = isCore ? 1 : 0;
    const normVal = normFactValue(cleanValue);
    const cleanMode = ['auto', 'append', 'replace'].includes(String(mode || '').trim()) ? String(mode).trim() : 'auto';

    let existing = null;
    if (targetId) {
      const candidate = db.prepare(`
        SELECT * FROM user_facts WHERE id = ? AND agent_id = ? AND status = 'active'
      `).get(targetId, agentId) || null;
      if (candidate && normalizedValidUntil !== null && candidate.valid_until === null) {
        // Guard: temporary state/preference with validUntil MUST NEVER overwrite a permanent fact even when targetId is passed.
        const tempRows = db.prepare(`
          SELECT * FROM user_facts
          WHERE agent_id = ? AND category = ? AND key = ? AND scope = ? AND status = 'active' AND valid_until IS NOT NULL
          ORDER BY updated_at DESC
        `).all(agentId, category, cleanKey, scope);
        existing = tempRows.find((r) => normFactValue(r.value) === normVal) || null;
      } else {
        existing = candidate;
      }
    } else if (normalizedValidUntil !== null) {
      // Temporary states/restrictions only compare/update active temporary rows; never supersede permanent facts.
      const tempRows = db.prepare(`
        SELECT * FROM user_facts
        WHERE agent_id = ? AND category = ? AND key = ? AND scope = ? AND status = 'active' AND valid_until IS NOT NULL
        ORDER BY updated_at DESC
      `).all(agentId, category, cleanKey, scope);
      const exactTemp = tempRows.find((r) => normFactValue(r.value) === normVal);
      if (exactTemp) {
        existing = exactTemp;
      } else if (cleanMode === 'replace' && tempRows.length > 0) {
        existing = tempRows[0];
      }
    } else if (category === 'preference') {
      // Permanent preferences coexist by default (key + normalized value), unless explicitly replaced or singleton key.
      const permRows = db.prepare(`
        SELECT * FROM user_facts
        WHERE agent_id = ? AND category = 'preference' AND key = ? AND scope = ? AND status = 'active' AND valid_until IS NULL
        ORDER BY updated_at DESC
      `).all(agentId, cleanKey, scope);
      const exactPerm = permRows.find((r) => normFactValue(r.value) === normVal);
      if (exactPerm) {
        existing = exactPerm;
      } else if (cleanMode === 'replace' || (cleanMode === 'auto' && isSingletonPreferenceKey(cleanKey, cleanValue))) {
        existing = permRows[0] || null;
      }
    } else {
      // Non-preference permanent facts (fact / relationship / boundary / core_identity) stay single-valued per key+scope.
      existing = db.prepare(`
        SELECT * FROM user_facts
        WHERE agent_id = ? AND category = ? AND key = ? AND scope = ? AND status = 'active' AND valid_until IS NULL
        ORDER BY updated_at DESC LIMIT 1
      `).get(agentId, category, cleanKey, scope) || null;
    }

    if (existing && (existing.protected === 1 || category === 'core_identity') && !userConfirmed) {
      return { status: 'pending_confirmation', existing, proposedValue: cleanValue };
    }
    if (!existing && category === 'core_identity' && !userConfirmed) {
      return { status: 'pending_confirmation', existing: null, proposedValue: cleanValue };
    }

    if (
      existing &&
      existing.value === cleanValue &&
      existing.valid_until === normalizedValidUntil &&
      existing.protected === protectedFlag
    ) {
      return { status: 'unchanged', fact: existing, supersededId: null };
    }

    if (existing) {
      db.prepare("UPDATE user_facts SET status = 'superseded', updated_at = ? WHERE id = ?")
        .run(now, existing.id);
    }

    const id = makeId('fct');
    db.prepare(`
      INSERT INTO user_facts(id, agent_id, category, key, value, scope, source, protected, status, supersedes_id, valid_until, effective_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(
      id, agentId, category, cleanKey, cleanValue, scope, source,
      protectedFlag, existing ? existing.id : null,
      normalizedValidUntil,
      normalizedEffectiveAt,
      now, now
    );
    return {
      status: existing ? 'updated' : 'created',
      fact: db.prepare('SELECT * FROM user_facts WHERE id = ?').get(id),
      supersededId: existing ? existing.id : null
    };
  });

  function revokeFact(agentId, { id, category, key, value, scope, userConfirmed = false, now = nowMs() }) {
    let target = null;
    if (id) {
      target = db.prepare("SELECT * FROM user_facts WHERE id = ? AND agent_id = ? AND status = 'active'").get(id, agentId);
    } else if (key) {
      const clauses = ['agent_id = ?', 'key = ?', "status = 'active'"];
      const params = [agentId, String(key).trim()];
      if (category) {
        clauses.push('category = ?');
        params.push(String(category).trim());
      }
      if (scope) {
        clauses.push('scope = ?');
        params.push(String(scope).trim());
      }
      const candidates = db.prepare(
        `SELECT * FROM user_facts WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`
      ).all(...params);
      if (value !== undefined && value !== null) {
        const targetNorm = normFactValue(value);
        if (!targetNorm) return { status: 'not_found' };
        target = candidates.find((r) => normFactValue(r.value) === targetNorm) || null;
        if (!target) {
          const partialMatches = candidates.filter((r) => {
            const rv = normFactValue(r.value);
            if (!rv) return false;
            return (targetNorm.length >= 1 && rv.includes(targetNorm)) || (rv.length >= 2 && targetNorm.includes(rv));
          });
          if (partialMatches.length === 1) {
            target = partialMatches[0];
          }
        }
      } else {
        target = candidates[0] || null;
      }
    }
    if (!target) return { status: 'not_found' };
    if (target.protected === 1 && !userConfirmed) {
      return { status: 'pending_confirmation', existing: target };
    }
    db.prepare("UPDATE user_facts SET status = 'revoked', updated_at = ? WHERE id = ?").run(now, target.id);
    return { status: 'revoked', fact: db.prepare('SELECT * FROM user_facts WHERE id = ?').get(target.id) };
  }

  function listFacts(agentId, { category, includeInactive = false, now = nowMs() } = {}) {
    const clauses = ['agent_id = ?'];
    const params = [agentId];
    if (category) {
      clauses.push('category = ?');
      params.push(category);
    }
    if (!includeInactive) {
      clauses.push("status = 'active'");
      clauses.push('(valid_until IS NULL OR valid_until > ?)');
      params.push(now);
    }
    return db.prepare(`SELECT * FROM user_facts WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`).all(...params);
  }

  function getActiveFactsForScene(agentId, scene, now = nowMs()) {
    const rows = db.prepare(`
      SELECT * FROM user_facts
      WHERE agent_id = ? AND status = 'active' AND category != 'boundary'
        AND (valid_until IS NULL OR valid_until > ?)
      ORDER BY (valid_until IS NOT NULL) DESC, (scope = ?) DESC, updated_at DESC
    `).all(agentId, now, scene);

    // Keep temporary restrictions, coexisting permanent preferences, and scene-specific overrides separate.
    const seen = new Set();
    const selected = [];
    for (const row of rows) {
      if (row.scope !== 'global' && row.scope !== scene) continue;
      const sig = row.valid_until !== null
        ? `temp::${row.category}::${row.key}::${normFactValue(row.value)}`
        : row.category === 'preference' && !isSingletonPreferenceKey(row.key, row.value)
          ? `pref::${row.key}::${normFactValue(row.value)}`
          : `single::${row.category}::${row.key}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      selected.push(row);
    }
    return selected;
  }

  function listInactiveFacts(agentId, { limit = 500, excludeActive = true, scene = null, now = nowMs() } = {}) {
    const rows = db.prepare(`
      SELECT * FROM user_facts
      WHERE agent_id = ? AND status IN ('revoked', 'superseded') AND category != 'boundary'
      ORDER BY updated_at DESC
    `).all(agentId);

    let filtered = rows;
    if (excludeActive !== false && rows.length > 0) {
      const activeRows = db.prepare(`
        SELECT key, value, scope FROM user_facts
        WHERE agent_id = ? AND status = 'active' AND category != 'boundary'
          AND (valid_until IS NULL OR valid_until > ?)
      `).all(agentId, now);
      if (activeRows.length > 0) {
        const activePairs = new Set();
        const activeByScope = new Set();
        for (const ar of activeRows) {
          const nk = normFactKey(ar.key);
          const nv = normFactValue(ar.value);
          if (!nk || !nv) continue;
          const sig = `${nk}::${nv}`;
          activeByScope.add(`${ar.scope}::${sig}`);
          if (ar.scope === 'global' || !scene || ar.scope === scene) {
            activePairs.add(sig);
          }
        }
        filtered = rows.filter((row) => {
          const nk = normFactKey(row.key);
          const nv = normFactValue(row.value);
          if (!nk || !nv) return true;
          const sig = `${nk}::${nv}`;
          if (activePairs.has(sig)) return false;
          if (activeByScope.has(`${row.scope}::${sig}`)) return false;
          return true;
        });
      }
    }

    if (limit !== undefined && Number(limit) <= 0) {
      return filtered;
    }
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(Number(limit) || 500)));
    return filtered.slice(0, safeLimit);
  }

  // --- Threads & Shared Events ---
  function parseOptionalHours(val) {
    if (val === undefined || val === null || typeof val === 'boolean' || String(val).trim() === '') return null;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function openThread({
    agentId,
    conversationId = 'default',
    title,
    summary = '',
    kind = 'follow_up',
    followUpAfterHours = null,
    expireDays = 30,
    now = nowMs()
  }) {
    const cleanTitle = String(title || '').trim().slice(0, 200);
    if (!cleanTitle) throw new Error('thread title is required');
    const id = makeId('thr');
    const parsedHours = parseOptionalHours(followUpAfterHours);
    const followUpAfter = parsedHours !== null
      ? now + Math.round(parsedHours * HOUR_MS)
      : null;
    const expiresAt = expireDays > 0 ? now + Math.round(expireDays * 24 * HOUR_MS) : now + DEFAULT_THREAD_EXPIRE_MS;
    db.prepare(`
      INSERT INTO threads(id, agent_id, conversation_id, title, summary, kind, status, follow_up_after, expires_at, mention_count, last_mentioned_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, 0, 0, ?, ?)
    `).run(id, agentId, conversationId, cleanTitle, String(summary || '').trim().slice(0, 2000), kind, followUpAfter, expiresAt, now, now);
    return db.prepare('SELECT * FROM threads WHERE id = ?').get(id);
  }

  function updateThread(agentId, threadId, updates = {}, now = nowMs()) {
    const row = db.prepare('SELECT * FROM threads WHERE id = ? AND agent_id = ?').get(threadId, agentId);
    if (!row) return null;
    const nextTitle = updates.title !== undefined ? String(updates.title).trim().slice(0, 200) : row.title;
    const nextSummary = updates.summary !== undefined ? String(updates.summary).trim().slice(0, 2000) : row.summary;
    const parsedUpdateHours = updates.followUpAfterHours !== undefined
      ? parseOptionalHours(updates.followUpAfterHours)
      : undefined;
    const nextFollowUp = updates.followUpAfterHours !== undefined
      ? (parsedUpdateHours !== null ? now + Math.round(parsedUpdateHours * HOUR_MS) : null)
      : row.follow_up_after;
    db.prepare(`
      UPDATE threads SET title = ?, summary = ?, follow_up_after = ?, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(nextTitle, nextSummary, nextFollowUp, now, threadId, agentId);
    return db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId);
  }

  const resolveThread = db.transaction((agentId, threadId, now = nowMs()) => {
    const row = db.prepare('SELECT * FROM threads WHERE id = ? AND agent_id = ?').get(threadId, agentId);
    if (!row) return null;
    db.prepare("UPDATE threads SET status = 'resolved', updated_at = ? WHERE id = ? AND agent_id = ?")
      .run(now, threadId, agentId);
    const affected = db.prepare(`
      UPDATE affects
      SET status = 'resolved', resolved_at = ?, residual_factor = ?, updated_at = ?
      WHERE agent_id = ? AND thread_id = ? AND status = 'active'
    `).run(now, DEFAULT_RESIDUAL_RESOLVED, now, agentId, threadId);
    return {
      thread: db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId),
      resolvedAffects: affected.changes
    };
  });

  function setThreadStatus(agentId, threadId, status, now = nowMs()) {
    if (!['open', 'deferred', 'resolved', 'no_follow_up', 'dismissed'].includes(status)) {
      throw new Error(`Invalid thread status: ${status}`);
    }
    if (status === 'resolved') return resolveThread(agentId, threadId, now);
    const row = db.prepare('SELECT * FROM threads WHERE id = ? AND agent_id = ?').get(threadId, agentId);
    if (!row) return null;
    db.prepare('UPDATE threads SET status = ?, updated_at = ? WHERE id = ? AND agent_id = ?')
      .run(status, now, threadId, agentId);
    return { thread: db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId), resolvedAffects: 0 };
  }

  function listThreads(agentId, { statuses = ['open'], now = nowMs(), respectCooldown = false, cooldownMs = DEFAULT_MENTION_COOLDOWN_MS, includeExpired = false } = {}) {
    const placeholders = statuses.map(() => '?').join(',');
    const rows = includeExpired
      ? db.prepare(`
          SELECT * FROM threads
          WHERE agent_id = ? AND status IN (${placeholders})
          ORDER BY updated_at DESC
        `).all(agentId, ...statuses)
      : db.prepare(`
          SELECT * FROM threads
          WHERE agent_id = ? AND status IN (${placeholders})
            AND (expires_at IS NULL OR expires_at > ?)
          ORDER BY updated_at DESC
        `).all(agentId, ...statuses, now);
    if (!respectCooldown) return rows;
    return rows.filter((t) => !t.last_mentioned_at || now - t.last_mentioned_at >= cooldownMs);
  }

  function recordThreadMentions(threadIds, now = nowMs()) {
    if (!Array.isArray(threadIds) || threadIds.length === 0) return;
    const stmt = db.prepare(`
      UPDATE threads SET mention_count = mention_count + 1, last_mentioned_at = ?
      WHERE id = ?
    `);
    const tx = db.transaction((ids) => {
      for (const id of ids) stmt.run(now, id);
    });
    tx(threadIds);
  }

  // --- Pills (S2 single-turn burn-after-reading) ---
  function addPill(agentId, text, source = 'user', now = nowMs()) {
    const clean = String(text || '').trim().slice(0, 1000);
    if (!clean) throw new Error('pill text is required');
    const id = makeId('pill');
    db.prepare('INSERT INTO pills(id, agent_id, text, source, created_at, consumed_at) VALUES (?, ?, ?, ?, ?, NULL)')
      .run(id, agentId, clean, source, now);
    db.prepare(`
      DELETE FROM pills
      WHERE agent_id = ? AND consumed_at IS NULL AND id NOT IN (
        SELECT id FROM pills WHERE agent_id = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 20
      )
    `).run(agentId, agentId);
    return db.prepare('SELECT * FROM pills WHERE id = ?').get(id);
  }

  function listPendingPills(agentId) {
    return db.prepare('SELECT * FROM pills WHERE agent_id = ? AND consumed_at IS NULL ORDER BY created_at ASC').all(agentId);
  }

  function consumePills(agentId, pillIds, now = nowMs()) {
    if (!Array.isArray(pillIds) || pillIds.length === 0) return 0;
    const stmt = db.prepare('UPDATE pills SET consumed_at = ? WHERE id = ? AND agent_id = ? AND consumed_at IS NULL');
    let count = 0;
    const tx = db.transaction((ids) => {
      for (const id of ids) count += stmt.run(now, id, agentId).changes;
    });
    tx(pillIds);
    return count;
  }

  // --- Experiences (R6) ---
  function normalizeExpText(s) {
    return String(s || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  }

  function guidanceSimilarity(a, b) {
    const na = normalizeExpText(a);
    const nb = normalizeExpText(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    const ca = Array.from(na);
    const cb = Array.from(nb);
    if (ca.length < 4 || cb.length < 4) return 0;
    const setA = new Set();
    const setB = new Set();
    for (let i = 0; i < ca.length - 1; i++) setA.add(ca[i] + ca[i + 1]);
    for (let i = 0; i < cb.length - 1; i++) setB.add(cb[i] + cb[i + 1]);
    let inter = 0;
    for (const g of setA) if (setB.has(g)) inter += 1;
    return inter / (setA.size + setB.size - inter);
  }

  function appendEvidenceNote(existing, extra) {
    const cleanExtra = String(extra || '').trim();
    const cleanExisting = String(existing || '').trim();
    if (!cleanExtra) return cleanExisting;
    const tokenOrder = [];
    const seenTokens = new Set();
    const collectTokens = (text) => {
      for (const tok of extractSourceTokens(text)) {
        if (!seenTokens.has(tok)) {
          seenTokens.add(tok);
          tokenOrder.push(tok);
        }
      }
    };
    collectTokens(cleanExisting);
    collectTokens(cleanExtra);
    const keptTokens = tokenOrder.slice(-12);
    const tokenSuffix = keptTokens.length > 0 ? keptTokens.map((t) => `[src:${t}]`).join(' ') : '';

    const stripTokens = (text) => String(text || '').replace(/\[src:[^\]]+\]/g, ' ').replace(/\s+/g, ' ').trim();
    const proseExisting = stripTokens(cleanExisting);
    const proseExtra = stripTokens(cleanExtra);
    const proseParts = [];
    if (proseExisting) proseParts.push(proseExisting);
    if (proseExtra && !proseExisting.includes(proseExtra)) proseParts.push(proseExtra);
    const joinedProse = proseParts.join('；');

    if (!tokenSuffix) {
      return joinedProse.length > 400 ? `${joinedProse.slice(0, 399)}…` : joinedProse;
    }
    if (!joinedProse) {
      return tokenSuffix;
    }
    const maxProseBudget = Math.max(80, 400 - tokenSuffix.length - 1);
    const finalProse = joinedProse.length > maxProseBudget
      ? `${joinedProse.slice(0, maxProseBudget - 1)}…`
      : joinedProse;
    return `${finalProse} ${tokenSuffix}`;
  }

  function supportExperience(agentId, expId, { evidenceNote = '', sourceKey = '', minIntervalMs = 2 * HOUR_MS, now = nowMs() } = {}) {
    const row = db.prepare('SELECT * FROM experiences WHERE id = ? AND agent_id = ?').get(expId, agentId);
    if (!row || row.status === 'retired') return null;

    const cleanSourceKey = String(sourceKey || '').trim();
    const existingTokens = extractSourceTokens(row.evidence_note);
    if (cleanSourceKey && existingTokens.has(cleanSourceKey)) {
      return {
        experience: row,
        incremented: false,
        reason: 'duplicate_source'
      };
    }

    if (evidenceNote && isSameEventEvidence(row.evidence_note, evidenceNote)) {
      const tagged = cleanSourceKey ? attachSourceToken(evidenceNote, cleanSourceKey) : evidenceNote;
      const mergedNote = cleanSourceKey && !row.evidence_note.includes(`[src:${cleanSourceKey}]`)
        ? appendEvidenceNote(row.evidence_note, `[src:${cleanSourceKey}]`)
        : appendEvidenceNote(row.evidence_note, tagged);
      if (mergedNote !== row.evidence_note && cleanSourceKey) {
        db.prepare('UPDATE experiences SET evidence_note = ? WHERE id = ? AND agent_id = ?')
          .run(appendEvidenceNote(row.evidence_note, `[src:${cleanSourceKey}]`), expId, agentId);
      }
      return {
        experience: db.prepare('SELECT * FROM experiences WHERE id = ?').get(expId),
        incremented: false,
        reason: 'duplicate_event'
      };
    }

    const taggedNote = attachSourceToken(evidenceNote, cleanSourceKey);
    const nextNote = appendEvidenceNote(row.evidence_note, taggedNote);
    if (minIntervalMs > 0 && now - row.updated_at < minIntervalMs) {
      if (nextNote !== row.evidence_note) {
        db.prepare('UPDATE experiences SET evidence_note = ? WHERE id = ? AND agent_id = ?')
          .run(nextNote, expId, agentId);
      }
      return {
        experience: db.prepare('SELECT * FROM experiences WHERE id = ?').get(expId),
        incremented: false,
        reason: 'cooldown'
      };
    }
    db.prepare(`
      UPDATE experiences SET support_count = support_count + 1, evidence_note = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(nextNote, now, expId, agentId);
    return {
      experience: db.prepare('SELECT * FROM experiences WHERE id = ?').get(expId),
      incremented: true
    };
  }

  function addExperience({
    agentId,
    scene = 'global',
    triggerCue = '',
    guidance,
    evidenceNote = '',
    sourceKey = '',
    status = 'trial',
    enforceAdmission = false,
    allowResurrectRetired = false,
    minSupportIntervalMs = 2 * HOUR_MS,
    now = nowMs()
  }) {
    const cleanGuidance = String(guidance || '').trim().slice(0, 1000);
    if (!cleanGuidance) throw new Error('experience guidance is required');
    if (enforceAdmission) {
      const check = assessExperienceAdmission({ scene, triggerCue, guidance: cleanGuidance });
      if (!check.allowed) {
        return { rejected: true, reason: check.reason };
      }
    }
    const cleanCue = String(triggerCue || '').trim().slice(0, 200);
    const existing = db.prepare("SELECT * FROM experiences WHERE agent_id = ? AND status IN ('active', 'trial') ORDER BY updated_at DESC").all(agentId);
    const matched = existing.find((row) => {
      if (hasOppositeExperiencePolarity(row.behavior_guidance, cleanGuidance)) return false;
      if (row.trigger_cue && cleanCue && hasOppositeExperiencePolarity(row.trigger_cue, cleanCue)) return false;
      if (guidanceSimilarity(row.behavior_guidance, cleanGuidance) < 0.75) return false;
      const sceneOk = row.scene === scene || row.scene === 'global' || scene === 'global';
      if (!sceneOk) return false;
      if (row.trigger_cue && cleanCue && guidanceSimilarity(row.trigger_cue, cleanCue) < 0.35) {
        return false;
      }
      return true;
    });
    if (matched) {
      const supported = supportExperience(agentId, matched.id, {
        evidenceNote: String(evidenceNote || '').slice(0, 1000),
        sourceKey,
        minIntervalMs: minSupportIntervalMs,
        now
      });
      return supported.experience;
    }
    if (!allowResurrectRetired) {
      const retired = db.prepare("SELECT * FROM experiences WHERE agent_id = ? AND status = 'retired' ORDER BY updated_at DESC").all(agentId);
      const retiredMatch = retired.find((row) => {
        if (hasOppositeExperiencePolarity(row.behavior_guidance, cleanGuidance)) return false;
        const sceneOk = row.scene === scene || row.scene === 'global' || scene === 'global';
        if (!sceneOk) return false;
        return guidanceSimilarity(row.behavior_guidance, cleanGuidance) >= 0.75;
      });
      if (retiredMatch) {
        return {
          rejected: true,
          reason: 'retired_conflict',
          retiredId: retiredMatch.id,
          retiredGuidance: retiredMatch.behavior_guidance,
          counterNote: retiredMatch.counter_note || ''
        };
      }
    }
    const id = makeId('exp');
    const storedNote = attachSourceToken(String(evidenceNote || '').slice(0, 1000), sourceKey).slice(0, 1200);
    db.prepare(`
      INSERT INTO experiences(id, agent_id, scene, trigger_cue, behavior_guidance, evidence_note, counter_note, status, support_count, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '', ?, 1, 1, ?, ?)
    `).run(id, agentId, scene, cleanCue, cleanGuidance, storedNote, status, now, now);
    return db.prepare('SELECT * FROM experiences WHERE id = ?').get(id);
  }

  function promoteExperience(agentId, expId, evidenceNote = '', now = nowMs()) {
    const row = db.prepare('SELECT * FROM experiences WHERE id = ? AND agent_id = ?').get(expId, agentId);
    if (!row || row.status === 'retired') return null;
    const nextNote = appendEvidenceNote(row.evidence_note, evidenceNote);
    if (row.status === 'active') {
      if (nextNote !== row.evidence_note) {
        db.prepare('UPDATE experiences SET evidence_note = ? WHERE id = ? AND agent_id = ?')
          .run(nextNote, expId, agentId);
      }
      return db.prepare('SELECT * FROM experiences WHERE id = ?').get(expId);
    }
    db.prepare(`
      UPDATE experiences SET status = 'active', evidence_note = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(nextNote, now, expId, agentId);
    return db.prepare('SELECT * FROM experiences WHERE id = ?').get(expId);
  }

  function retireExperience(agentId, expId, counterNote = '', now = nowMs()) {
    const row = db.prepare('SELECT * FROM experiences WHERE id = ? AND agent_id = ?').get(expId, agentId);
    if (!row) return null;
    db.prepare(`
      UPDATE experiences SET status = 'retired', counter_note = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(String(counterNote || '').trim(), now, expId, agentId);
    return db.prepare('SELECT * FROM experiences WHERE id = ?').get(expId);
  }

  function restoreExperience(agentId, expId, note = '', now = nowMs()) {
    const row = db.prepare('SELECT * FROM experiences WHERE id = ? AND agent_id = ?').get(expId, agentId);
    if (!row || row.status !== 'retired') return null;
    const nextStatus = row.support_count >= 2 ? 'active' : 'trial';
    const nextNote = note ? appendEvidenceNote(row.evidence_note, note) : row.evidence_note;
    db.prepare(`
      UPDATE experiences SET status = ?, counter_note = '', evidence_note = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(nextStatus, nextNote, now, expId, agentId);
    return db.prepare('SELECT * FROM experiences WHERE id = ?').get(expId);
  }

  function listExperiences(agentId, { statuses = ['active', 'trial'] } = {}) {
    const placeholders = statuses.map(() => '?').join(',');
    return db.prepare(`
      SELECT * FROM experiences
      WHERE agent_id = ? AND status IN (${placeholders})
      ORDER BY (status = 'active') DESC, support_count DESC, updated_at DESC
    `).all(agentId, ...statuses);
  }

  // --- Interests & Works (R4) ---
  function addInterest({ agentId, topic, question = '', origin = 'self', progressNote = '', nextStep = '', now = nowMs() }) {
    const cleanTopic = String(topic || '').trim().slice(0, 160);
    if (!cleanTopic) throw new Error('interest topic is required');
    const activeCount = db.prepare("SELECT COUNT(*) AS n FROM interests WHERE agent_id = ? AND status = 'active'").get(agentId).n;
    if (activeCount >= MAX_ACTIVE_INTERESTS) {
      return { status: 'limit_reached', max: MAX_ACTIVE_INTERESTS, activeCount };
    }
    const id = makeId('int');
    db.prepare(`
      INSERT INTO interests(id, agent_id, topic, question, origin, status, progress_note, next_step, last_explored_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(id, agentId, cleanTopic, String(question || '').trim().slice(0, 1000), origin, String(progressNote || '').trim().slice(0, 1000), String(nextStep || '').trim().slice(0, 1000), now, now, now);
    return { status: 'created', interest: db.prepare('SELECT * FROM interests WHERE id = ?').get(id) };
  }

  function updateInterest(agentId, interestId, updates = {}, now = nowMs()) {
    const row = db.prepare('SELECT * FROM interests WHERE id = ? AND agent_id = ?').get(interestId, agentId);
    if (!row) return null;
    const nextStatus = updates.status ?? row.status;
    if (nextStatus === 'active' && row.status !== 'active') {
      const activeCount = db.prepare("SELECT COUNT(*) AS n FROM interests WHERE agent_id = ? AND status = 'active'").get(agentId).n;
      if (activeCount >= MAX_ACTIVE_INTERESTS) {
        return { status: 'limit_reached', max: MAX_ACTIVE_INTERESTS, activeCount };
      }
    }
    db.prepare(`
      UPDATE interests
      SET status = ?, progress_note = ?, next_step = ?, question = ?, last_explored_at = ?, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(
      nextStatus,
      updates.progressNote !== undefined ? String(updates.progressNote).trim().slice(0, 1000) : row.progress_note,
      updates.nextStep !== undefined ? String(updates.nextStep).trim().slice(0, 1000) : row.next_step,
      updates.question !== undefined ? String(updates.question).trim().slice(0, 1000) : row.question,
      updates.progressNote !== undefined ? now : row.last_explored_at,
      now, interestId, agentId
    );
    return { status: 'updated', interest: db.prepare('SELECT * FROM interests WHERE id = ?').get(interestId) };
  }

  function listInterests(agentId, { statuses = ['active'] } = {}) {
    const placeholders = statuses.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM interests WHERE agent_id = ? AND status IN (${placeholders}) ORDER BY updated_at DESC`).all(agentId, ...statuses);
  }

  const VALID_WORK_STAGES = new Set(['idea', 'draft', 'completed']);
  const VALID_WORK_ORIGINS = new Set(['original', 'collection']);

  const TEXT_WORK_EXT_RE = /\.(?:md|txt|html|svg|json|csv|css)$/i;

  function verifyWorkArtifact({ artifactPath = '', contentText = '', summary = '', kind = 'note', originKind = 'original', explicitVerified } = {}) {
    if (typeof explicitVerified === 'boolean') return explicitVerified ? 1 : 0;
    const cleanContent = String(contentText || '').trim();
    const cleanPath = String(artifactPath || '').trim();
    const cleanSummary = String(summary || '').trim();
    if (cleanPath) {
      if (originKind === 'collection' && /^https?:\/\//i.test(cleanPath)) return 1;
      if (/^(?:\\\\|\/\/)/.test(cleanPath) || isWindowsReservedName(cleanPath)) return 0;
      if (path.isAbsolute(cleanPath)) {
        if (!isAllowedLocalArtifactPath(cleanPath)) return 0;
        try {
          if (!fs.existsSync(cleanPath)) return 0;
          const st = fs.statSync(cleanPath);
          if (!st.isFile() || st.size <= 0) return 0;
          if (TEXT_WORK_EXT_RE.test(cleanPath) && st.size <= 256) {
            return fs.readFileSync(cleanPath, 'utf8').trim().length > 0 ? 1 : 0;
          }
          return 1;
        } catch {
          return 0;
        }
      }
      if (cleanContent.length > 0) return 1;
      return 0;
    }
    if (cleanContent.length > 0) return 1;
    if ((!kind || kind === 'note') && cleanSummary.length > 0) return 1;
    return 0;
  }

  function addWork({
    agentId,
    interestId = null,
    title,
    kind = 'note',
    artifactPath = '',
    summary = '',
    version = 1,
    stage = 'completed',
    originKind = 'original',
    contentText = '',
    sharePolicy = 'normal',
    verified,
    now = nowMs()
  }) {
    const cleanTitle = String(title || '').trim().slice(0, 200);
    if (!cleanTitle) throw new Error('work title is required');
    const cleanStage = VALID_WORK_STAGES.has(String(stage || '').trim()) ? String(stage).trim() : 'completed';
    const cleanOrigin = VALID_WORK_ORIGINS.has(String(originKind || '').trim()) ? String(originKind).trim() : 'original';
    const cleanPath = String(artifactPath || '').trim().slice(0, 520);
    const cleanContent = String(contentText || '').trim().slice(0, 65536);
    const cleanSummary = String(summary || '').trim().slice(0, 2000);
    const verifiedFlag = verifyWorkArtifact({
      artifactPath: cleanPath,
      contentText: cleanContent,
      summary: cleanSummary,
      kind,
      originKind: cleanOrigin,
      explicitVerified: verified
    });
    const policy = String(sharePolicy || 'normal').trim().toLowerCase();
    const initialSharedAt = policy === 'private' || policy === 'only_self' ? -1 : null;
    const id = makeId('wrk');
    db.prepare(`
      INSERT INTO works(id, agent_id, interest_id, title, kind, artifact_path, summary, version, status, stage, origin_kind, content_text, verified, shared_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
    `).run(id, agentId, interestId || null, cleanTitle, kind, cleanPath, cleanSummary, Math.max(1, Number(version) || 1), cleanStage, cleanOrigin, cleanContent, verifiedFlag, initialSharedAt, now, now);
    return db.prepare('SELECT * FROM works WHERE id = ?').get(id);
  }

  function updateWork(agentId, workId, updates = {}, now = nowMs()) {
    const row = db.prepare('SELECT * FROM works WHERE id = ? AND agent_id = ?').get(workId, agentId);
    if (!row) return null;
    const nextTitle = updates.title !== undefined ? (String(updates.title).trim().slice(0, 200) || row.title) : row.title;
    const nextKind = updates.kind !== undefined ? String(updates.kind).trim() || row.kind : row.kind;
    const nextPath = updates.artifactPath !== undefined ? String(updates.artifactPath).trim().slice(0, 520) : row.artifact_path;
    const nextSummary = updates.summary !== undefined ? String(updates.summary).trim().slice(0, 2000) : row.summary;
    const nextContent = updates.contentText !== undefined ? String(updates.contentText).trim().slice(0, 65536) : row.content_text;
    const nextStage = updates.stage !== undefined && VALID_WORK_STAGES.has(String(updates.stage).trim())
      ? String(updates.stage).trim()
      : row.stage;
    const nextOrigin = updates.originKind !== undefined && VALID_WORK_ORIGINS.has(String(updates.originKind).trim())
      ? String(updates.originKind).trim()
      : row.origin_kind;
    const nextVersion = updates.version !== undefined ? Math.max(1, Number(updates.version) || row.version) : row.version;
    const nextVerified = verifyWorkArtifact({
      artifactPath: nextPath,
      contentText: nextContent,
      summary: nextSummary,
      kind: nextKind,
      originKind: nextOrigin,
      explicitVerified: updates.verified
    });
    let nextSharedAt = row.shared_at;
    if (updates.sharePolicy !== undefined) {
      const policy = String(updates.sharePolicy || 'normal').trim().toLowerCase();
      if (policy === 'private' || policy === 'only_self') {
        if (nextSharedAt === null) nextSharedAt = -1;
      } else if (policy === 'normal' && nextSharedAt === -1) {
        nextSharedAt = null;
      }
    }
    if (nextVersion > row.version && row.shared_at > 0 && updates.resetShareOnNewVersion === true) {
      nextSharedAt = null;
    }
    db.prepare(`
      UPDATE works
      SET title = ?, kind = ?, artifact_path = ?, summary = ?, content_text = ?, stage = ?, origin_kind = ?, version = ?, verified = ?, shared_at = ?, updated_at = ?
      WHERE id = ? AND agent_id = ?
    `).run(nextTitle, nextKind, nextPath, nextSummary, nextContent, nextStage, nextOrigin, nextVersion, nextVerified, nextSharedAt, now, workId, agentId);
    return db.prepare('SELECT * FROM works WHERE id = ?').get(workId);
  }

  function reverifyWork(agentId, workId, now = nowMs()) {
    const row = db.prepare('SELECT * FROM works WHERE id = ? AND agent_id = ?').get(workId, agentId);
    if (!row) return null;
    const nextVerified = verifyWorkArtifact({
      artifactPath: row.artifact_path,
      contentText: row.content_text,
      summary: row.summary,
      kind: row.kind,
      originKind: row.origin_kind
    });
    if (nextVerified !== row.verified) {
      db.prepare('UPDATE works SET verified = ?, updated_at = ? WHERE id = ? AND agent_id = ?')
        .run(nextVerified, now, workId, agentId);
      return db.prepare('SELECT * FROM works WHERE id = ?').get(workId);
    }
    return row;
  }

  function withdrawWork(agentId, workId, now = nowMs()) {
    const res = db.prepare("UPDATE works SET status = 'withdrawn', updated_at = ? WHERE id = ? AND agent_id = ?").run(now, workId, agentId);
    return res.changes > 0 ? db.prepare('SELECT * FROM works WHERE id = ?').get(workId) : null;
  }

  function markWorkShared(agentId, workId, now = nowMs(), { expectedVersion = null } = {}) {
    const row = db.prepare('SELECT * FROM works WHERE id = ? AND agent_id = ?').get(workId, agentId);
    if (!row || row.status !== 'active' || row.stage !== 'completed' || row.origin_kind !== 'original' || row.shared_at === -1) {
      return { marked: false, reason: 'ineligible_state' };
    }
    if (expectedVersion !== null && expectedVersion !== undefined && Number(row.version) !== Number(expectedVersion)) {
      return { marked: false, reason: 'version_changed_mid_flight' };
    }
    db.prepare('UPDATE works SET shared_at = ?, updated_at = ? WHERE id = ? AND agent_id = ?').run(now, now, workId, agentId);
    return { marked: true, work: db.prepare('SELECT * FROM works WHERE id = ?').get(workId) };
  }

  function listWorks(agentId, { includeWithdrawn = false, unsharedOnly = false, shareableOnly = false } = {}) {
    const clauses = ['agent_id = ?'];
    if (!includeWithdrawn) clauses.push("status = 'active'");
    if (unsharedOnly || shareableOnly) clauses.push('shared_at IS NULL');
    if (shareableOnly) {
      clauses.push("stage = 'completed'");
      clauses.push("origin_kind = 'original'");
      clauses.push('verified = 1');
    }
    return db.prepare(`SELECT * FROM works WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`).all(agentId);
  }

  // --- Proactive Log & Budget (R5 / P11 / P13) ---
  function hasActiveReservedProactive(agentId, now = nowMs(), { staleMs = 15 * 60000, excludeId = null } = {}) {
    if (!agentId) return false;
    const cutoff = now - Math.max(60000, Number(staleMs) || 15 * 60000);
    const row = excludeId
      ? db.prepare(`
          SELECT id FROM proactive_log
          WHERE agent_id = ? AND status = 'reserved' AND created_at > ? AND id != ?
          LIMIT 1
        `).get(agentId, cutoff, excludeId)
      : db.prepare(`
          SELECT id FROM proactive_log
          WHERE agent_id = ? AND status = 'reserved' AND created_at > ?
          LIMIT 1
        `).get(agentId, cutoff);
    return Boolean(row);
  }

  function reserveProactive({
    agentId,
    kind,
    dedupKey,
    refId = null,
    summary = '',
    enforceSingleFlight = false,
    excludeId = null,
    cooldownMs = 0,
    maxDailyGlobal = 0,
    staleReservedMs = 15 * 60000,
    now = nowMs()
  }) {
    const runReserve = db.transaction(() => {
      if (enforceSingleFlight) {
        const staleCutoff = now - Math.max(60000, Number(staleReservedMs) || 15 * 60000);
        db.prepare(`
          UPDATE proactive_log SET status = 'expired'
          WHERE agent_id = ? AND status = 'reserved' AND created_at <= ?
        `).run(agentId, staleCutoff);
        const activeReserved = excludeId
          ? db.prepare(`
              SELECT id FROM proactive_log
              WHERE agent_id = ? AND status = 'reserved' AND created_at > ? AND id != ?
              LIMIT 1
            `).get(agentId, staleCutoff, excludeId)
          : db.prepare(`
              SELECT id FROM proactive_log
              WHERE agent_id = ? AND status = 'reserved' AND created_at > ?
              LIMIT 1
            `).get(agentId, staleCutoff);
        if (activeReserved) {
          return { reserved: false, reason: 'in_flight' };
        }
        if (cooldownMs > 0) {
          const metaRow = db.prepare('SELECT last_proactive_at FROM agent_meta WHERE agent_id = ?').get(agentId);
          const lastAt = Number(metaRow?.last_proactive_at || 0);
          if (lastAt > 0 && now - lastAt < cooldownMs) {
            return { reserved: false, reason: 'agent_cooldown' };
          }
        }
        if (maxDailyGlobal > 0) {
          const usedToday = countGlobalProactiveToday(now);
          if (usedToday >= maxDailyGlobal) {
            return { reserved: false, reason: 'global_budget_exhausted' };
          }
        }
      }
      const id = makeId('pro');
      const cleanSummary = stripReservedProactiveTags(summary).slice(0, 240);
      db.prepare(`
        INSERT INTO proactive_log(id, agent_id, kind, dedup_key, ref_id, status, summary, created_at, sent_at)
        VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, NULL)
      `).run(id, agentId, kind, dedupKey, refId, cleanSummary, now);
      return { reserved: true, entry: db.prepare('SELECT * FROM proactive_log WHERE id = ?').get(id) };
    });
    try {
      return runReserve();
    } catch (err) {
      if (String(err.message || '').includes('UNIQUE constraint')) {
        return { reserved: false, reason: 'duplicate' };
      }
      throw err;
    }
  }

  function parseProactiveMetaTags(summary) {
    const raw = String(summary || '');
    const pick = (tag) => {
      const m = new RegExp(`\\[${tag}:([^\\]]+)\\]`).exec(raw);
      return m ? m[1].trim() : null;
    };
    return {
      topicId: pick('topic'),
      recordId: pick('tcr'),
      reason: pick('reason'),
      candidateTopicId: pick('cand_topic'),
      candidateRecordId: pick('cand_tcr'),
      error: pick('err')
    };
  }

  function finishProactive(id, status, now = nowMs(), metaPatch = {}) {
    const validStatuses = new Set(['reserved', 'sent', 'skipped', 'deferred', 'failed', 'unknown', 'expired', 'simulated']);
    const safeStatus = validStatuses.has(String(status || '')) ? String(status) : 'unknown';
    const rowBefore = db.prepare('SELECT * FROM proactive_log WHERE id = ?').get(id);
    if (!rowBefore) return null;

    // Idempotent guard: already finalized as 'sent' cannot be downgraded or duplicate-tagged.
    if (rowBefore.status === 'sent' && safeStatus !== 'sent') {
      return rowBefore;
    }

    const effectiveSentAt = safeStatus === 'sent'
      ? (Number.isFinite(Number(metaPatch?.sentAt)) && Number(metaPatch.sentAt) > 0 ? Math.floor(Number(metaPatch.sentAt)) : now)
      : null;

    const existingTags = parseProactiveMetaTags(rowBefore.summary);
    const baseSummary = stripReservedProactiveTags(rowBefore.summary).slice(0, 240);
    const sanitizeTagVal = (rawVal, maxLen) => {
      if (rawVal === undefined || rawVal === null) return null;
      const clean = String(rawVal).replace(/[\[\]\r\n]/g, ' ').trim().slice(0, maxLen);
      return clean || null;
    };
    const mergedTags = {
      topic: rowBefore.status === 'sent' && existingTags.topicId
        ? sanitizeTagVal(existingTags.topicId, 48)
        : sanitizeTagVal(metaPatch?.topicId ?? existingTags.topicId, 48),
      tcr: rowBefore.status === 'sent' && existingTags.recordId
        ? sanitizeTagVal(existingTags.recordId, 48)
        : sanitizeTagVal(metaPatch?.recordId ?? existingTags.recordId, 48),
      reason: sanitizeTagVal(metaPatch?.reason ?? existingTags.reason, 40),
      cand_topic: sanitizeTagVal(metaPatch?.candidateTopicId ?? existingTags.candidateTopicId, 48),
      cand_tcr: sanitizeTagVal(metaPatch?.candidateRecordId ?? existingTags.candidateRecordId, 48),
      err: sanitizeTagVal(metaPatch?.error ?? existingTags.error, 60)
    };
    const tagTokens = [];
    for (const [k, v] of Object.entries(mergedTags)) {
      if (v) tagTokens.push(`[${k}:${v}]`);
    }
    const nextSummary = [baseSummary, ...tagTokens].filter(Boolean).join(' ').slice(0, 500);

    db.prepare('UPDATE proactive_log SET status = ?, sent_at = COALESCE(sent_at, ?), summary = ? WHERE id = ?')
      .run(safeStatus, effectiveSentAt, nextSummary, id);
    if (safeStatus === 'sent') {
      ensureMeta(rowBefore.agent_id, now);
      db.prepare('UPDATE agent_meta SET last_proactive_at = MAX(last_proactive_at, ?), updated_at = ? WHERE agent_id = ?')
        .run(effectiveSentAt, now, rowBefore.agent_id);
    }
    return db.prepare('SELECT * FROM proactive_log WHERE id = ?').get(id);
  }

  function getProactiveLogById(id) {
    if (!id) return null;
    return db.prepare('SELECT * FROM proactive_log WHERE id = ?').get(String(id)) || null;
  }

  function listProactiveLogs({
    agentIds = null,
    agentId = null,
    fromMs = null,
    toMs = null,
    statuses = null,
    limit = 100,
    offset = 0
  } = {}) {
    const clauses = [];
    const params = [];
    if (agentId) {
      clauses.push('agent_id = ?');
      params.push(String(agentId));
    } else if (Array.isArray(agentIds)) {
      const uniq = Array.from(new Set(agentIds.map((x) => String(x)).filter(Boolean))).slice(0, 500);
      if (uniq.length === 0) return { total: 0, rows: [] };
      clauses.push(`agent_id IN (${uniq.map(() => '?').join(', ')})`);
      params.push(...uniq);
    }
    if (Array.isArray(statuses) && statuses.length > 0) {
      const uniqSt = Array.from(new Set(statuses.map((x) => String(x)).filter(Boolean))).slice(0, 20);
      if (uniqSt.length > 0) {
        clauses.push(`status IN (${uniqSt.map(() => '?').join(', ')})`);
        params.push(...uniqSt);
      }
    }
    if (Number.isFinite(fromMs)) {
      clauses.push('created_at >= ?');
      params.push(Math.floor(fromMs));
    }
    if (Number.isFinite(toMs)) {
      clauses.push('created_at <= ?');
      params.push(Math.floor(toMs));
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const total = db.prepare(`SELECT COUNT(*) AS n FROM proactive_log ${whereSql}`).get(...params).n;
    const rows = db.prepare(`SELECT * FROM proactive_log ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, safeLimit, safeOffset);
    return { total, rows };
  }

  function expireStaleProactive(now = nowMs(), maxAgeMs = 30 * 60 * 1000) {
    const cutoff = now - Math.max(60000, Number(maxAgeMs) || 30 * 60 * 1000);
    return db.prepare(`
      UPDATE proactive_log
      SET status = 'expired'
      WHERE status = 'reserved' AND created_at <= ?
    `).run(cutoff).changes;
  }

  function getProactiveDedupInfo(dedupKey) {
    if (!dedupKey) return null;
    return db.prepare('SELECT id, status, created_at, sent_at, summary, ref_id FROM proactive_log WHERE dedup_key = ? LIMIT 1')
      .get(String(dedupKey)) || null;
  }

  function hasUnresolvedProactiveForRef(agentId, kind, refId, { excludeId = null } = {}) {
    if (!agentId || !refId) return false;
    if (excludeId) {
      return Boolean(
        db.prepare(`
          SELECT 1 FROM proactive_log
          WHERE agent_id = ? AND kind = ? AND ref_id = ? AND id != ? AND status IN ('reserved', 'sent', 'unknown')
          LIMIT 1
        `).get(agentId, kind, String(refId), String(excludeId))
      );
    }
    return Boolean(
      db.prepare(`
        SELECT 1 FROM proactive_log
        WHERE agent_id = ? AND kind = ? AND ref_id = ? AND status IN ('reserved', 'sent', 'unknown')
        LIMIT 1
      `).get(agentId, kind, String(refId))
    );
  }

  function hasProactiveDedup(dedupKey) {
    if (!dedupKey) return false;
    return Boolean(
      db.prepare('SELECT 1 FROM proactive_log WHERE dedup_key = ? LIMIT 1').get(String(dedupKey))
    );
  }

  function countGlobalProactiveToday(now = nowMs()) {
    const start = dayStartMs(now);
    return db.prepare(`
      SELECT COUNT(*) AS n FROM proactive_log
      WHERE created_at >= ? AND status IN ('reserved', 'sent', 'simulated', 'unknown')
    `).get(start).n;
  }

  function listAgents() {
    return db.prepare('SELECT * FROM agent_meta ORDER BY agent_id ASC').all();
  }

  // --- Milestones (rare meaningful dates) ---
  function addMilestone({ agentId, title, note = '', eventDate, remindBeforeDays = 3, annual = false, now = nowMs() }) {
    const cleanTitle = String(title || '').trim().slice(0, 160);
    const cleanDate = String(eventDate || '').trim();
    if (!cleanTitle || !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      throw new Error('milestone title and YYYY-MM-DD eventDate are required');
    }
    const id = makeId('mls');
    const days = Math.max(0, Math.min(30, Math.round(Number(remindBeforeDays) || 3)));
    db.prepare(`
      INSERT INTO milestones(id, agent_id, title, note, event_date, remind_before_days, annual, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(id, agentId, cleanTitle, String(note || '').trim().slice(0, 600), cleanDate, days, annual ? 1 : 0, now, now);
    return db.prepare('SELECT * FROM milestones WHERE id = ?').get(id);
  }

  function listMilestones(agentId, { includeArchived = false } = {}) {
    if (includeArchived) {
      return db.prepare('SELECT * FROM milestones WHERE agent_id = ? ORDER BY event_date ASC').all(agentId);
    }
    return db.prepare("SELECT * FROM milestones WHERE agent_id = ? AND status = 'active' ORDER BY event_date ASC").all(agentId);
  }

  function getUpcomingMilestones(agentId, now = nowMs()) {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const items = listMilestones(agentId, { includeArchived: false });
    const upcoming = [];
    for (const m of items) {
      const parts = m.event_date.split('-').map(Number);
      if (parts.length !== 3) continue;
      const target = m.annual === 1
        ? new Date(today.getFullYear(), parts[1] - 1, parts[2])
        : new Date(parts[0], parts[1] - 1, parts[2]);
      if (m.annual === 1 && target.getTime() < today.getTime() - 86400000) {
        target.setFullYear(today.getFullYear() + 1);
      }
      const diffDays = Math.round((target.getTime() - today.getTime()) / 86400000);
      if (diffDays >= -1 && diffDays <= m.remind_before_days) {
        upcoming.push({ ...m, daysUntil: diffDays });
      }
    }
    return upcoming.sort((a, b) => a.daysUntil - b.daysUntil);
  }

  function deleteMilestone(agentId, id) {
    return db.prepare('DELETE FROM milestones WHERE id = ? AND agent_id = ?').run(id, agentId).changes > 0;
  }

  // --- Injection Logs (real-time visibility, capped to 100/agent) ---
  function logInjection({
    agentId,
    conversationId = 'default',
    scene = 'casual',
    charCount = 0,
    affectCount = 0,
    threadCount = 0,
    factCount = 0,
    pillCount = 0,
    conflictCount = 0,
    previewText = '',
    now = nowMs()
  }) {
    const id = makeId('inj');
    const preview = String(previewText || '').slice(0, 2400);
    db.prepare(`
      INSERT INTO injection_logs(id, agent_id, conversation_id, scene, char_count, affect_count, thread_count, fact_count, pill_count, conflict_count, preview_text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, agentId, conversationId, scene, charCount, affectCount, threadCount, factCount, pillCount, conflictCount, preview, now);

    db.prepare(`
      DELETE FROM injection_logs
      WHERE agent_id = ? AND id NOT IN (
        SELECT id FROM injection_logs WHERE agent_id = ? ORDER BY created_at DESC LIMIT 100
      )
    `).run(agentId, agentId);
    return id;
  }

  function listInjectionLogs(agentId, limit = 20) {
    const safeLimit = Math.max(1, Math.min(100, Math.round(Number(limit) || 20)));
    return db.prepare('SELECT * FROM injection_logs WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?').all(agentId, safeLimit);
  }

  // --- Family Pulse (non-private ambient awareness across agents) ---
  function addFamilyPulse({ agentId, kind = 'activity', summary, ttlHours = 24, now = nowMs() }) {
    const cleanSummary = String(summary || '').trim();
    if (!agentId || !cleanSummary) return null;
    const id = makeId('pls');
    const expiresAt = now + Math.max(1, Number(ttlHours) || 24) * HOUR_MS;
    db.prepare(`
      INSERT INTO family_pulse(id, agent_id, kind, summary, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, agentId, kind, cleanSummary.slice(0, 200), now, expiresAt);
    db.prepare('DELETE FROM family_pulse WHERE expires_at < ?').run(now - 7 * 24 * HOUR_MS);
    return db.prepare('SELECT * FROM family_pulse WHERE id = ?').get(id);
  }

  function listFamilyPulse(excludeAgentId = null, now = nowMs(), limit = 5) {
    const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limit) || 5)));
    if (excludeAgentId) {
      return db.prepare(`
        SELECT * FROM family_pulse
        WHERE agent_id != ? AND expires_at > ?
        ORDER BY created_at DESC LIMIT ?
      `).all(excludeAgentId, now, safeLimit);
    }
    return db.prepare(`
      SELECT * FROM family_pulse WHERE expires_at > ? ORDER BY created_at DESC LIMIT ?
    `).all(now, safeLimit);
  }

  // --- Metabolism Proposals (self-maintenance queue) ---
  function addMetabolismProposal({ agentId, kind, targetIds = [], summary, proposed = {}, requiresApproval = true, now = nowMs() }) {
    const cleanSummary = String(summary || '').trim().slice(0, 600);
    const proposedStr = (() => {
      try {
        const s = JSON.stringify(proposed);
        return s.length <= 8000 ? s : '{}';
      } catch {
        return '{}';
      }
    })();
    const targetJson = JSON.stringify(targetIds);
    const dup = targetIds.length > 0
      ? db.prepare(`
          SELECT id FROM metabolism_proposals
          WHERE agent_id = ? AND kind = ? AND target_ids = ? AND status = 'pending'
          LIMIT 1
        `).get(agentId, kind, targetJson)
      : db.prepare(`
          SELECT id FROM metabolism_proposals
          WHERE agent_id = ? AND kind = ? AND summary = ? AND status = 'pending'
          LIMIT 1
        `).get(agentId, kind, cleanSummary);
    if (dup) return db.prepare('SELECT * FROM metabolism_proposals WHERE id = ?').get(dup.id);

    const id = makeId('mtb');
    db.prepare(`
      INSERT INTO metabolism_proposals(id, agent_id, kind, target_ids, summary, proposed_json, requires_approval, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(id, agentId, kind, targetJson, cleanSummary, proposedStr, requiresApproval ? 1 : 0, now, now);
    return db.prepare('SELECT * FROM metabolism_proposals WHERE id = ?').get(id);
  }

  function listMetabolismProposals(agentId, { statuses = ['pending'] } = {}) {
    const placeholders = statuses.map(() => '?').join(',');
    return db.prepare(`
      SELECT * FROM metabolism_proposals
      WHERE agent_id = ? AND status IN (${placeholders})
      ORDER BY created_at DESC
    `).all(agentId, ...statuses);
  }

  function resolveMetabolismProposal(agentId, id, status, now = nowMs()) {
    const res = db.prepare(`
      UPDATE metabolism_proposals SET status = ?, updated_at = ? WHERE id = ? AND agent_id = ?
    `).run(status, now, id, agentId);
    return res.changes > 0 ? db.prepare('SELECT * FROM metabolism_proposals WHERE id = ?').get(id) : null;
  }

  function listAllKnownAgents(preset = []) {
    const rows = db.prepare(`
      SELECT agent_id FROM agent_meta
      UNION SELECT agent_id FROM affects
      UNION SELECT agent_id FROM user_facts
      UNION SELECT agent_id FROM threads
      UNION SELECT agent_id FROM interests
    `).all().map((r) => r.agent_id);
    return Array.from(new Set([...preset, ...rows]));
  }

  // --- Governance Delete ---
  const DELETABLE_TABLES = new Set([
    'affects', 'user_facts', 'threads', 'pills',
    'experiences', 'interests', 'works', 'milestones', 'metabolism_proposals',
    'leisure_logs', 'leisure_continuations'
  ]);
  function deleteRecord(agentId, table, id) {
    if (!DELETABLE_TABLES.has(table)) throw new Error(`Unsupported table: ${table}`);
    return db.prepare(`DELETE FROM ${table} WHERE id = ? AND agent_id = ?`).run(id, agentId).changes > 0;
  }

  function clearRevoked(agentId) {
    const a = db.prepare("DELETE FROM user_facts WHERE agent_id = ? AND status IN ('revoked', 'superseded')").run(agentId).changes;
    const b = db.prepare("DELETE FROM experiences WHERE agent_id = ? AND status = 'retired'").run(agentId).changes;
    const c = db.prepare("DELETE FROM threads WHERE agent_id = ? AND status IN ('dismissed')").run(agentId).changes;
    return { factsCleared: a, experiencesCleared: b, threadsCleared: c };
  }

  const pruneStaleRecords = db.transaction((agentId, now = nowMs()) => {
    const dayMs = 24 * HOUR_MS;
    let affectsArchived = 0;

    affectsArchived += db.prepare(`
      UPDATE affects SET status = 'archived', updated_at = ?
      WHERE agent_id = ? AND (
        (status = 'reappraised' AND COALESCE(resolved_at, updated_at) < ?)
        OR (status = 'resolved' AND COALESCE(resolved_at, updated_at) < ?)
      )
    `).run(now, agentId, now - 7 * dayMs, now - 30 * dayMs).changes;

    const oldActive = db.prepare(`
      SELECT * FROM affects WHERE agent_id = ? AND status = 'active' AND started_at < ?
    `).all(agentId, now - 45 * dayMs);
    const archiveStmt = db.prepare("UPDATE affects SET status = 'archived', updated_at = ? WHERE id = ? AND agent_id = ?");
    for (const row of oldActive) {
      if (intensityAt(row, now) < 0.02) {
        affectsArchived += archiveStmt.run(now, row.id, agentId).changes;
      }
    }

    const affectsDeleted = db.prepare(`
      DELETE FROM affects WHERE agent_id = ? AND status = 'archived' AND updated_at < ?
    `).run(agentId, now - 90 * dayMs).changes;
    const pillsDeleted = db.prepare(`
      DELETE FROM pills WHERE agent_id = ? AND consumed_at IS NOT NULL AND consumed_at < ?
    `).run(agentId, now - 30 * dayMs).changes;
    const proactiveDeleted = db.prepare(`
      DELETE FROM proactive_log WHERE agent_id = ? AND created_at < ?
    `).run(agentId, now - 60 * dayMs).changes;
    const continuationsDeleted = db.prepare(`
      DELETE FROM leisure_continuations
      WHERE agent_id = ? AND status IN ('completed', 'cancelled') AND COALESCE(completed_at, created_at) < ?
    `).run(agentId, now - 30 * dayMs).changes;
    const proposalsDeleted = db.prepare(`
      DELETE FROM metabolism_proposals
      WHERE agent_id = ? AND status IN ('approved', 'dismissed') AND updated_at < ?
    `).run(agentId, now - 60 * dayMs).changes;

    return {
      affectsArchived,
      affectsDeleted,
      pillsDeleted,
      proactiveDeleted,
      continuationsDeleted,
      proposalsDeleted
    };
  });

  return {
    db,
    close: () => {
      if (filename !== ':memory:') {
        try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore busy readers */ }
      }
      db.close();
    },
    getMeta,
    ensureMeta,
    recordUserTurn,
    markSoulWrite,
    markNudgeShown,
    recordReflection,
    listReflectionLogs,
    setPaused,
    setHeartbeatHours,
    updateAgentLeisureSettings,
    markLeisureActivity,
    markLeisureWake,
    markLeisureBaseline,
    getLeisureWakeSummary,
    recordLeisureRun,
    listLeisureLogs,
    getLeisureLogById,
    queryLeisureLogs,
    countGlobalLeisureToday,
    scheduleLeisureContinuation,
    expireStaleContinuations,
    listPendingContinuations,
    completeContinuation,
    cancelLeisureContinuation,
    listAgents,
    addAffect,
    listAffects,
    resolveAffect,
    setFact,
    revokeFact,
    listFacts,
    getActiveFactsForScene,
    listInactiveFacts,
    openThread,
    updateThread,
    resolveThread,
    setThreadStatus,
    listThreads,
    recordThreadMentions,
    addPill,
    listPendingPills,
    consumePills,
    addExperience,
    supportExperience,
    promoteExperience,
    retireExperience,
    restoreExperience,
    listExperiences,
    addInterest,
    updateInterest,
    listInterests,
    addWork,
    updateWork,
    reverifyWork,
    verifyWorkArtifact,
    withdrawWork,
    markWorkShared,
    listWorks,
    reserveProactive,
    hasActiveReservedProactive,
    finishProactive,
    getProactiveLogById,
    listProactiveLogs,
    parseProactiveMetaTags,
    stripReservedProactiveTags,
    expireStaleProactive,
    getProactiveDedupInfo,
    hasUnresolvedProactiveForRef,
    hasProactiveDedup,
    countGlobalProactiveToday,
    addMilestone,
    listMilestones,
    getUpcomingMilestones,
    deleteMilestone,
    logInjection,
    listInjectionLogs,
    addFamilyPulse,
    listFamilyPulse,
    addMetabolismProposal,
    listMetabolismProposals,
    resolveMetabolismProposal,
    listAllKnownAgents,
    deleteRecord,
    clearRevoked,
    pruneStaleRecords
  };
}

function stripReservedProactiveTags(text) {
  return String(text || '')
    .replace(/\s*\[(?:topic|tcr|reason|cand_topic|cand_tcr|err):[^\]]*\]/gi, '')
    .replace(/\s*\[(?:topic|tcr|reason|cand_topic|cand_tcr|err):[^\]]*$/gi, '')
    .trim();
}

function parseProactiveMetaTags(summary) {
  const raw = String(summary || '');
  const pick = (tag) => {
    const m = new RegExp(`\\[${tag}:([^\\]]+)\\]`).exec(raw);
    return m ? m[1].trim() : null;
  };
  return {
    topicId: pick('topic'),
    recordId: pick('tcr'),
    reason: pick('reason'),
    candidateTopicId: pick('cand_topic'),
    candidateRecordId: pick('cand_tcr'),
    error: pick('err')
  };
}

module.exports = {
  APP_ID,
  LEGACY_APP_ID,
  SCHEMA_VERSION,
  MAX_ACTIVE_INTERESTS,
  MAX_PENDING_CONTINUATIONS,
  MAX_LEISURE_CHAIN_DEPTH,
  isSingletonPreferenceKey,
  parseProactiveMetaTags,
  stripReservedProactiveTags,
  openSoulDb
};
