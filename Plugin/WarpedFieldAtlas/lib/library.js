'use strict';

// 只读打开一个知识库目录（含 knowledge_base.sqlite 和双曲场快照）。这里不写任何东西。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const DATABASE = 'knowledge_base.sqlite';

/** node:sqlite（Node 22.5 起自带）优先；没有时退到后端已有的 better-sqlite3。两者都以只读方式打开。 */
function openReadOnly(file) {
    try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(file, { readOnly: true });
        return {
            all: (sql, ...args) => db.prepare(sql).all(...args),
            get: (sql, ...args) => db.prepare(sql).get(...args),
            prepare: sql => { const s = db.prepare(sql); return { get: (...a) => s.get(...a), all: (...a) => s.all(...a) }; },
            close: () => db.close(),
        };
    } catch (error) {
        if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && error.code !== 'MODULE_NOT_FOUND') throw error;
        const Database = require('better-sqlite3');
        const db = new Database(file, { readonly: true, fileMustExist: true });
        return {
            all: (sql, ...args) => db.prepare(sql).all(...args),
            get: (sql, ...args) => db.prepare(sql).get(...args),
            prepare: sql => db.prepare(sql),
            close: () => db.close(),
        };
    }
}

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const hasTable = (db, name) => !!db.get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", name);

function openLibrary(directory) {
    const databaseFile = path.join(directory, DATABASE);
    if (!fs.existsSync(databaseFile)) throw new Error(`这个目录里没有 ${DATABASE}。`);
    const db = openReadOnly(databaseFile);
    const files = fs.readdirSync(directory);

    /** 当前生效的 River 资产：Tag 场快照的文件名里是它签名的 SHA-256。 */
    function readyArtifacts() {
        if (!hasTable(db, 'rivermemo_artifacts')) return [];
        return db.all("SELECT artifact_sig AS sig, model_sig AS model, node_count AS nodes, edge_count AS edges, updated_at AS updated " +
            "FROM rivermemo_artifacts WHERE status='ready' ORDER BY updated_at DESC, artifact_sig");
    }

    /** 目录里可能同时有新旧两代 .vcpwf：按当前生效的资产签名选，都对不上才退到最新的一份并标明。 */
    function tagSnapshot() {
        const candidates = files.filter(name => name.startsWith(`${DATABASE}.warped-`) && name.endsWith('.vcpwf'));
        if (!candidates.length) return null;
        for (const artifact of readyArtifacts()) {
            const match = candidates.find(name => name.startsWith(`${DATABASE}.warped-${sha256(artifact.sig)}-`));
            if (match) return { file: path.join(directory, match), artifact, current: true };
        }
        const newest = candidates.map(name => ({ name, time: fs.statSync(path.join(directory, name)).mtimeMs }))
            .sort((a, b) => b.time - a.time)[0];
        return { file: path.join(directory, newest.name), artifact: null, current: false };
    }

    function chunkSnapshot() {
        const candidates = files.filter(name => name.startsWith(`${DATABASE}.chunks-warped-`) && name.endsWith('.vcpwc'))
            .map(name => ({ name, time: fs.statSync(path.join(directory, name)).mtimeMs }))
            .sort((a, b) => b.time - a.time);
        return candidates.length ? { file: path.join(directory, candidates[0].name) } : null;
    }

    function tags() {
        return db.all('SELECT id, name FROM tags ORDER BY id');
    }

    /** 残差比按 Tag 编号；另给出没算出残差的原因（没进场的 Tag 用）。 */
    function residuals(geometry) {
        const ratio = new Map();
        if (hasTable(db, 'tag_intrinsic_residuals')) {
            const rows = geometry
                ? db.all("SELECT tag_id AS id, raw_residual_ratio AS ratio FROM tag_intrinsic_residuals WHERE status='computed' AND artifact_sig=?", geometry)
                : db.all("SELECT tag_id AS id, raw_residual_ratio AS ratio FROM tag_intrinsic_residuals WHERE status='computed'");
            for (const row of rows) ratio.set(row.id, row.ratio);
        }
        const reason = new Map();
        if (hasTable(db, 'tag_intrinsic_residual_status')) {
            for (const row of db.all('SELECT tag_id AS id, status FROM tag_intrinsic_residual_status')) reason.set(row.id, row.status);
        }
        return { ratio, reason };
    }

    /** River 网络（Tag 共现网络）：gzip 压缩的 JSON，CSR 存边。 */
    function riverNetwork(signature) {
        if (!signature) return null;
        const row = db.get("SELECT payload_codec AS codec, payload FROM rivermemo_artifacts WHERE artifact_sig=? AND status='ready'", signature);
        if (!row || row.codec !== 'gzip-json-v1' || !row.payload) return null;
        const payload = JSON.parse(zlib.gunzipSync(Buffer.from(row.payload)).toString('utf8'));
        const transport = payload.sharedTransport;
        if (!transport || !Array.isArray(transport.nodeIds) || !Array.isArray(transport.rowOffsets)) return null;
        // only use directional file contributions in this artifact, never infer them from matching text.
        const evidence = new Map();
        const filesById = new Map(db.all('SELECT id, diary_name AS diary, path FROM files')
            .map(file => [file.id, { diary: file.diary, name: path.win32.basename(file.path || '') }]));
        for (const [key, contributions] of payload.provenanceView?.edges || []) {
            if (!Array.isArray(contributions)) continue;
            let first, second;
            for (const row of contributions) {
                if (!Array.isArray(row)) continue;
                const fileId = row[0], mass = row[row.length - 1];
                if (!filesById.has(fileId) || !Number.isFinite(mass) || mass <= 0) continue;
                if (!first || mass > first.mass) { second = first; first = { fileId, mass }; }
                else if (!second || mass > second.mass) second = { fileId, mass };
            }
            if (first) evidence.set(key, [first, second].filter(Boolean).map(item => filesById.get(item.fileId)));
        }
        const wormholes = new Set(Array.isArray(payload.wormholeView) ? payload.wormholeView : []);
        return {
            ids: transport.nodeIds,
            offsets: transport.rowOffsets,
            targets: transport.targetIndices,
            weights: transport.weights,
            inbound: new Map(payload.inboundMassView || []),
            sources: (from, to) => evidence.get(`${from}:${to}`) || [],
            isWormhole: (from, to) => wormholes.has(`${from}:${to}`),
        };
    }

    function vectorReader(table) {
        const statement = db.prepare(`SELECT vector FROM ${table === 'chunks' ? 'chunks' : 'tags'} WHERE id=?`);
        return id => {
            const row = statement.get(id);
            const blob = row && row.vector;
            if (!blob || blob.byteLength % 4) return null;
            return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
        };
    }

    function chunks() {
        return db.all('SELECT c.id, c.file_id AS file, c.chunk_index AS position, f.diary_name AS diary, f.path, substr(c.content, 1, 240) AS content ' +
            'FROM chunks c JOIN files f ON f.id = c.file_id ORDER BY c.id');
    }

    /** 思维簇（名字以“簇”结尾的日记本，检索按这个约定跳过它们）独占的 Tag：挂着的文件全在这类本子里。 */
    function clusterOnlyTags() {
        return new Set(db.all("SELECT ft.tag_id AS id FROM file_tags ft JOIN files f ON f.id = ft.file_id " +
            "GROUP BY ft.tag_id HAVING SUM(CASE WHEN f.diary_name LIKE '%簇' THEN 0 ELSE 1 END) = 0").map(row => row.id));
    }

    function diaries() {
        return db.all("SELECT DISTINCT diary_name AS name FROM files WHERE diary_name <> '' ORDER BY name")
            .map(row => row.name);
    }

    /** 检索回放用：这些片段的路径和开头一段，只取指定日记本里的。 */
    function replayChunkMetadata(ids, diary) {
        if (!ids.length) return [];
        const placeholders = ids.map(() => '?').join(',');
        return db.all('SELECT c.id, f.path, substr(c.content, 1, 240) AS content ' +
            'FROM chunks c JOIN files f ON f.id = c.file_id ' +
            `WHERE f.diary_name = ? AND c.id IN (${placeholders})`, diary, ...ids);
    }

    const excerptOf = text => String(text || '').replace(/\s+/g, ' ').trim();

    /** 带这个 Tag 的日记片段。 */
    function chunksOfTag(tagId, limit = 40) {
        const total = db.get('SELECT COUNT(*) AS n FROM chunks c JOIN file_tags t ON t.file_id = c.file_id WHERE t.tag_id=?', tagId).n;
        const rows = db.all('SELECT c.id, f.diary_name AS diary, f.path, c.chunk_index AS position, substr(c.content, 1, 240) AS text ' +
            'FROM file_tags t JOIN chunks c ON c.file_id = t.file_id JOIN files f ON f.id = c.file_id ' +
            'WHERE t.tag_id=? ORDER BY f.mtime DESC, c.id LIMIT ?', tagId, limit);
        return { total, rows: rows.map(row => ({ ...row, text: excerptOf(row.text) })) };
    }

    function chunkDetail(chunkId) {
        const row = db.get('SELECT c.id, c.file_id AS file, c.chunk_index AS position, f.diary_name AS diary, f.path, substr(c.content, 1, 1200) AS text ' +
            'FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id=?', chunkId);
        if (!row) return null;
        const tagRows = db.all('SELECT t.id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id=? ORDER BY ft.position', row.file);
        return { ...row, text: excerptOf(row.text), tags: tagRows };
    }

    return {
        directory, readyArtifacts, tagSnapshot, chunkSnapshot, tags, residuals, riverNetwork, vectorReader,
        chunks, clusterOnlyTags, diaries, replayChunkMetadata, chunksOfTag, chunkDetail, close: () => db.close(),
    };
}

module.exports = { openLibrary, openReadOnly };
