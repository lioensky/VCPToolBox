'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const sdkVersion = '0.9.3';
const targetFormat = 15;
const binaryName = process.platform === 'win32' ? 'triviumdb-migrate.exe' : 'triviumdb-migrate';
const defaultTool = path.resolve(__dirname, '../node_modules/.vcp-tdb-migrator', binaryName);

async function readFormat(file) {
    if (!(await fs.lstat(file)).isFile()) throw new Error(`Expected a regular database file: ${file}`);
    const fd = await fs.open(file, 'r');
    try {
        const header = Buffer.alloc(6);
        const { bytesRead } = await fd.read(header, 0, header.length, 0);
        if (bytesRead !== header.length || header.toString('ascii', 0, 4) !== 'TVDB') throw new Error('Invalid TDB header');
        return header.readUInt16LE(4);
    } finally { await fd.close(); }
}

async function prepareColdLibraries({ store, meta, blocked, open, dimension, tool = defaultTool, signal }) {
    if (require('triviumdb/package.json').version !== sdkVersion) return;
    const published = new Map(meta.prepare('SELECT library, generation FROM tdb_generations').all().map(row => [row.library, row.generation]));
    const names = new Set(published.keys());
    for (const entry of await fs.readdir(store, { withFileTypes: true })) {
        if (!entry.isDirectory() && entry.name.endsWith('.tdb')) names.add(entry.name.slice(0, -4));
    }
    let identity;
    async function invoke(args, timeout) {
        const { stdout } = await run(tool, args, { timeout, signal, windowsHide: true, maxBuffer: 1024 * 1024 });
        return JSON.parse(stdout);
    }
    for (const name of [...names].sort()) {
        signal?.throwIfAborted();
        blocked.set(name, 'startup format check');
        try {
            if (published.has(name)) {
                if (await readFormat(generationPath(store, published.get(name))) !== targetFormat) throw new Error('Published generation has unexpected format');
                blocked.delete(name);
                continue;
            }
            const source = path.join(store, `${name}.tdb`);
            const format = await readFormat(source);
            if (format === targetFormat) { blocked.delete(name); continue; }
            if (format < 5 || format > targetFormat) throw new Error(`Unsupported TDB format ${format}`);
            console.log(`[TDBKnowledge] Frozen "${name}" for migration ${format} → ${targetFormat}.`);
            identity ||= await invoke(['--protocol'], 10000);
            if (identity.protocol !== 1 || identity.tool !== 'tdb-migrate-2' || identity.target_format !== targetFormat || !identity.source_formats?.includes(format)) {
                throw new Error('Incompatible native migrator');
            }
            const generation = `v${targetFormat}-${createHash('sha256').update(name).digest('hex')}`;
            const file = generationPath(store, generation);
            await fs.mkdir(path.dirname(path.dirname(file)), { recursive: true });
            // Native --execute checks and reopens its candidate before publication; same source/target can resume after a crash.
            const report = await invoke(['--source', source, '--destination', path.dirname(file), '--storage', 'mmap', '--source-dtype', 'f32', '--execute'], 600000);
            if (report.committed !== true || report.source_format !== format || report.target_format !== targetFormat || report.dtype !== 'f32'
                || report.facts?.dimension !== dimension || await readFormat(file) !== targetFormat) {
                throw new Error('Migrated generation does not match the runtime format, dtype or dimension');
            }
            const db = open(file);
            try {
                const refs = meta.prepare('SELECT node_id AS id FROM chunks WHERE library = ? UNION SELECT doc_node_id FROM files WHERE library = ? AND doc_node_id IS NOT NULL');
                for (const { id } of refs.iterate(name, name)) {
                    if (!db.get(id)) throw new Error(`VCP metadata references missing node ${id}`);
                }
            } finally { db.close(); }
            signal?.throwIfAborted();
            // SQLite commits one routing pointer; the old multi-file group is never renamed or patched.
            meta.prepare('INSERT INTO tdb_generations(library, generation) VALUES (?, ?)').run(name, generation);
            blocked.delete(name);
            console.log(`[TDBKnowledge] Upgraded and thawed "${name}" (${format} → ${targetFormat}).`);
        } catch (error) {
            signal?.throwIfAborted();
            const reason = error.stderr?.trim().slice(0, 1200) || error.message;
            blocked.set(name, reason);
            console.error(`[TDBKnowledge] "${name}" remains frozen: ${reason}`);
        }
    }
}

function generationPath(store, generation) {
    if (!/^v\d+-[a-f0-9]{64}$/.test(generation)) throw new Error('Invalid TDB generation pointer');
    return path.join(store, '.tdb-generations', generation, 'database.tdb');
}

module.exports = { prepareColdLibraries, generationPath, defaultTool, sdkVersion };
