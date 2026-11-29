const fs = require('fs').promises;
const path = require('path');
const { assertSafePath, resolveSafePath } = require('./safeFilePath');

const MUSIC_DIARY_DIR = path.resolve(process.env.TDB_KNOWLEDGE_ROOT_PATH || path.join(__dirname, '..', 'knowledge'), 'MusicDiary');
const MAX_TRACKS = 10000;
const MAX_FIELD_BYTES = 192;
const MAX_FILENAME_BYTES = 240;
const MAX_REMOVALS = 100;
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
let syncInProgress = false;
const GARBLED_CHARS = new Set(['乧', '偄', '傛', '偹', '偠', '傞', '怣', '｢', 'ﾊ', 'ｿ', 'ﾈ']);

function sanitizeFilename(name) {
    return String(name || '').replace(/[\\/*?:"<>|]/g, '').trim();
}

function fixGarbledText(value, fallback) {
    const text = typeof value === 'string' && value.trim() ? value.trim() : fallback;
    if (![...GARBLED_CHARS].some(char => text.includes(char))) {
        return text;
    }

    // Node.js 默认不支持 gbk/shift-jis 转码；这里保持与旧脚本“失败则原样返回”的安全行为。
    return text;
}

function normalizeTitle(title) {
    let normalized = fixGarbledText(title, '未知曲名');
    if (normalized.toLowerCase().endsWith('.mp3')) {
        normalized = normalized.slice(0, -4);
    }
    return normalized.trim() || '未知曲名';
}

function normalizeTrack(track) {
    if (!track || typeof track !== 'object' || Array.isArray(track)
        || typeof track.title !== 'string' || !track.title.trim()) {
        throw new TypeError('Invalid track');
    }
    for (const field of [track.title, track.artist, track.album]) {
        if (field === undefined) continue;
        if (typeof field !== 'string' || Buffer.byteLength(field) > MAX_FIELD_BYTES || UNSAFE_TEXT.test(field)) {
            throw new TypeError('Invalid track text');
        }
    }

    const title = normalizeTitle(track.title);
    const artist = fixGarbledText(track.artist, '未知歌手');
    const album = fixGarbledText(track.album, '未知专辑');
    const parts = [title, artist, album].map(sanitizeFilename);
    if (parts.some(part => !part)) throw new TypeError('Invalid track filename component');
    const filename = `${parts.join('-')}.txt`;
    if (Buffer.byteLength(filename) > MAX_FILENAME_BYTES) throw new TypeError('Track filename too long');
    resolveSafePath(MUSIC_DIARY_DIR, filename, { singleSegment: true });

    return { title, artist, album, filename, content: title };
}

function buildDesiredMusicFiles(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0 || tracks.length > MAX_TRACKS) {
        throw new TypeError('Invalid playlist size');
    }
    const desiredFiles = new Map();

    for (const track of tracks) {
        const { filename, content } = normalizeTrack(track);
        // 与旧 process_songs.py 行为一致：同名曲目只需要一个 chunk 文件。
        if (!desiredFiles.has(filename)) desiredFiles.set(filename, content);
    }

    return desiredFiles;
}

async function listExistingMusicChunkFiles() {
    try {
        const entries = await fs.readdir(MUSIC_DIARY_DIR, { withFileTypes: true });
        return entries
            .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.txt'))
            .map(entry => entry.name);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }
        throw error;
    }
}

async function syncDistributedMusicDiary(payload, options = {}) {
    const logger = options.logger || console;
    const data = payload && typeof payload === 'object' ? payload : {};
    const serverName = data.serverName || 'unknown-distributed-server';

    if (data.error) {
        logger.warn?.(`[DistributedMusicDiarySync] Skip sync from ${serverName}: playlist payload contains error: ${data.error}`);
        return {
            skipped: true,
            reason: 'payload_error',
            serverName,
            added: [],
            removed: [],
            kept: [],
            targetDir: MUSIC_DIARY_DIR
        };
    }

    if (syncInProgress) return { skipped: true, reason: 'sync_in_progress' };
    syncInProgress = true;
    try {
        return await applyMusicPlaylist(data.tracks, serverName, logger);
    } finally {
        syncInProgress = false;
    }
}

async function applyMusicPlaylist(tracks, serverName, logger) {
    let desiredFiles;
    try {
        desiredFiles = buildDesiredMusicFiles(tracks);
    } catch {
        return { skipped: true, reason: 'invalid_playlist' };
    }
    await assertSafePath(MUSIC_DIARY_DIR, MUSIC_DIARY_DIR, { allowRoot: true });
    const existingFiles = await listExistingMusicChunkFiles();
    const fileKey = filename => process.platform === 'win32' ? filename.toLowerCase() : filename;
    const existingFileSet = new Set(existingFiles.map(fileKey));
    const desiredKeys = new Set(Array.from(desiredFiles.keys(), fileKey));
    const toRemove = existingFiles.filter(filename => !desiredKeys.has(fileKey(filename)));
    // 超出上限时拒绝整次同步，不做部分删除。
    if (toRemove.length > MAX_REMOVALS || toRemove.length > Math.max(1, Math.floor(existingFiles.length / 4))) {
        return { skipped: true, reason: 'deletion_limit', desiredCount: desiredFiles.size };
    }

    await fs.mkdir(MUSIC_DIARY_DIR, { recursive: true });
    const added = [];
    const removed = [];
    const kept = [];

    for (const [filename, content] of desiredFiles) {
        const key = fileKey(filename);
        if (existingFileSet.has(key)) {
            kept.push(filename);
            continue;
        }
        const targetPath = resolveSafePath(MUSIC_DIARY_DIR, filename, { singleSegment: true });
        await assertSafePath(MUSIC_DIARY_DIR, targetPath);
        await fs.writeFile(targetPath, content, { encoding: 'utf8', flag: 'wx' });
        existingFileSet.add(key);
        added.push(filename);
    }

    for (const filename of toRemove) {
        const targetPath = resolveSafePath(MUSIC_DIARY_DIR, filename, { singleSegment: true });
        await assertSafePath(MUSIC_DIARY_DIR, targetPath);
        await fs.unlink(targetPath);
        removed.push(filename);
    }

    logger.log?.(`[DistributedMusicDiarySync] ${serverName}: added ${added.length}, removed ${removed.length}, kept ${kept.length}, desired ${desiredFiles.size}.`);
    return {
        skipped: false, serverName, added, removed, kept, desiredCount: desiredFiles.size,
        existingCount: existingFiles.length, targetDir: MUSIC_DIARY_DIR
    };
}

module.exports = {
    MUSIC_DIARY_DIR,
    sanitizeFilename,
    normalizeTrack,
    buildDesiredMusicFiles,
    syncDistributedMusicDiary
};