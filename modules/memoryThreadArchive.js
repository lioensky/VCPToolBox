'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const idPattern = /^[a-f0-9-]{36}$/;
const hash = value => createHash('sha256').update(value).digest('hex');

function threadCacheKey(owner, namespace, { query, diaries, subqueries, scope }) {
    return hash(JSON.stringify([owner, namespace, scope ?? 'selected', [...diaries].sort(), query,
        subqueries.map(q => [q.text, q.weight])]));
}

// Single writer: the main server process owns this directory. Do not share it across replicas.
function createMemoryThreadArchive(directory, { maxEntries = 200, retentionMs = 7 * 86_400_000 } = {}) {
    const index = new Map();
    const filename = id => path.join(directory, `${id}.json`);
    const read = async id => JSON.parse(await fs.readFile(filename(id), 'utf8'));
    const meta = ({ id, owner, input, status, key, started, ended, seq }) =>
        ({ id, owner, input, status, key, started, ended, seq });
    async function write(job) {
        const temporary = path.join(directory, `.thread-${randomUUID()}.tmp`);
        try {
            await fs.writeFile(temporary, JSON.stringify(job), { flag: 'wx', mode: 0o600, flush: true });
            await fs.rename(temporary, filename(job.id));
        } finally {
            await fs.rm(temporary, { force: true });
        }
    }
    async function prune() {
        const ended = [...index.values()].filter(job => job.ended).sort((a, b) => b.ended - a.ended);
        for (const [i, item] of ended.entries()) {
            if (i < maxEntries && Date.now() - item.ended <= retentionMs) continue;
            index.delete(item.id);
            await fs.rm(filename(item.id), { force: true });
        }
    }
    const ready = (async () => {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        for (const name of await fs.readdir(directory)) {
            if (/^\.thread-[a-f0-9-]{36}\.tmp$/.test(name)) {
                await fs.rm(path.join(directory, name), { force: true });
                continue;
            }
            const id = name.slice(0, -5);
            if (!name.endsWith('.json') || !idPattern.test(id)) continue;
            try {
                let job = await read(id);
                if (job.version !== 1 || job.id !== id || !Array.isArray(job.input?.diaries)) continue;
                if (!job.ended) {
                    const seq = job.seq + 1;
                    const event = { seq, type: 'terminal', status: 'interrupted', reason: 'server-restart' };
                    job = { ...job, seq, status: 'interrupted', ended: Date.now(), events: [...job.events, event].slice(-256) };
                    await write(job);
                }
                index.set(id, meta(job));
            } catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
                console.warn(`[MemoryThread] Ignoring malformed archive record ${id}`);
            }
        }
        await prune();
    })();
    ready.catch(error => console.error('[MemoryThread] Archive initialization failed:', error.code || error.name));
    let tail = ready;
    return {
        ready,
        list: () => [...index.values()].filter(job => !job.ended || Date.now() - job.ended <= retentionMs),
        async get(id) {
            if (!idPattern.test(id) || !index.has(id)) return null;
            try { return await read(id); }
            catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        },
        save(job) {
            const operation = tail.then(async () => {
                await ready;
                await write(job);
                index.set(job.id, meta(job));
                await prune();
            });
            tail = operation.catch(() => {});
            return operation;
        }
    };
}

module.exports = { createMemoryThreadArchive, threadCacheKey };
