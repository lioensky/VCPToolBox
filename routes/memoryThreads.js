'use strict';

const { randomUUID } = require('node:crypto');
const { threadCacheKey } = require('../modules/memoryThreadArchive');
const { isThreadIndex } = require('../modules/memoryThread');

const BASE = '/v1/memory/threads';
const KEYS = new Set(['query', 'subqueries', 'diaries']);
const text = (value, max) => typeof value === 'string' && value.length <= max && value.trim().length > 0;

function validateThreadInput(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !KEYS.has(k))) return null;
    const { query, diaries, subqueries = [] } = body;
    if (!text(query, 4000) || !Array.isArray(diaries) || !diaries.length
        || !diaries.every(name => text(name, 200) && name === name.trim()) || !Array.isArray(subqueries)
        || subqueries.length > 8 || !subqueries.every(q => q && typeof q === 'object' && !Array.isArray(q)
            && Object.keys(q).every(k => k === 'text' || k === 'weight') && text(q.text, 2000)
            && Number.isFinite(q.weight) && q.weight > 0 && q.weight <= 1)) return null;
    return { query, diaries: [...new Set(diaries)], subqueries };
}

function mountMemoryThreads(app, { service, authorize, archive, listDiaries, base = BASE, cacheNamespace = 'memory-thread-v1',
    maxJobs = 24, maxActive = 4, ttlMs = 300_000, deadlineMs = 60_000 }) {
    const jobs = new Map();
    const prune = () => {
        for (const [id, job] of jobs) if (job.ended && Date.now() - job.ended > ttlMs) jobs.delete(id);
    };
    const auth = (req, res) => {
        res.set('Cache-Control', 'no-store');
        const principal = authorize(req, res);
        if (!principal) res.sendStatus(401);
        return principal;
    };
    const visible = (job, principal) => job?.owner === principal.owner;
    const catalog = async () => [...new Set(await listDiaries())].filter(name => text(name, 200) && name === name.trim() && isThreadIndex(name)).sort();
    const handle = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(error => {
        console.error('[MemoryThread] Request failed:', error.code || error.name);
        if (!res.headersSent) res.sendStatus(503);
        else res.destroy();
    });
    const get = async (req, res) => {
        const principal = auth(req, res);
        if (!principal) return null;
        await archive?.ready;
        prune();
        const id = req.params.id;
        const live = jobs.get(id);
        if (visible(live, principal)) return live;
        if (visible(archive?.list().find(item => item.id === id), principal)) {
            const archived = await archive.get(id);
            if (visible(archived, principal)) return archived;
        }
        res.sendStatus(404);
        return null;
    };
    const snapshot = job => ({ jobId: job.id, status: job.status, seq: job.seq, progress: job.progress ?? null,
        startedAt: job.started, endedAt: job.ended || null });
    const persist = job => archive?.save({ version: 1, id: job.id, owner: job.owner, input: job.input,
        key: job.key, started: job.started, ended: job.ended, status: job.status, seq: job.seq,
        progress: job.progress, events: [...job.events], result: job.result });
    const emit = (job, event) => {
        job.events.push({ ...event, seq: ++job.seq });
        if (job.events.length > 256) job.events.shift();
        if (event.counts) job.progress = event.counts;
    };
    app.get(`${base}/indices`, handle(async (req, res) => {
        if (auth(req, res)) res.json({ indices: await catalog() });
    }));
    app.post(base, handle(async (req, res) => {
        const principal = auth(req, res);
        if (!principal) return;
        const badInput = error => res.status(400).json({ code: 'INVALID_THREAD_INPUT', error });
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return badInput('请求必须是 JSON 对象');
        const { refresh = false, scope = 'selected', ...body } = req.body;
        if (typeof refresh !== 'boolean' || !['all', 'selected'].includes(scope)) return badInput('检索范围或刷新参数无效');
        if (scope === 'all' && Object.hasOwn(body, 'diaries')) return badInput('全库查询不应传入手选索引');
        const input = validateThreadInput(scope === 'all' ? { ...body, diaries: ['all'] } : body);
        if (!input) return badInput('请检查主查询、索引名称和副查询权重（大于 0 且不超过 1）');
        const indices = await catalog();
        if (scope === 'all') input.diaries = indices;
        else input.diaries = input.diaries.filter(isThreadIndex);
        if (!indices.length || !input.diaries.length) return res.status(409).json({ error: '没有可检索的索引' });
        if (scope === 'selected') {
            const names = new Set(indices);
            const missing = input.diaries.filter(name => !names.has(name));
            if (missing.length) return res.status(400).json({ code: 'INDICES_NOT_INDEXED', error: '所选日记本未出现在当前知识库索引目录', indices: missing });
        }
        input.scope = scope;
        await archive?.ready;
        prune();
        const threadSnapshot = typeof cacheNamespace==='function' ? cacheNamespace() : undefined;
        const key = threadCacheKey(principal.owner, threadSnapshot?.cacheNamespace ?? cacheNamespace, input);
        const active = () => [...jobs.values()].find(job => job.key === key && !job.ended && job.status !== 'cancelling');
        if (archive && !refresh && !active()) {
            const cached = archive.list().filter(job => job.key === key && job.status === 'complete')
                .sort((a, b) => b.ended - a.ended)[0];
            if (cached) {
                const record = await archive.get(cached.id);
                if (visible(record, principal)) return res.json({ ...snapshot(record), reused: 'history', result: record.result });
            }
        }
        const live = active();
        if (live) {
            await live.admission;
            return res.status(202).json({ ...snapshot(live), reused: 'inflight' });
        }
        if (jobs.size >= maxJobs || [...jobs.values()].filter(job => !job.ended).length >= maxActive) return res.sendStatus(429);
        const job = { id: randomUUID(), owner: principal.owner, input, key, started: Date.now(),
            status: 'running', controller: new AbortController(), ended: 0, seq: 0, progress: null, events: [], result: null };
        job.admission = persist(job);
        jobs.set(job.id, job);
        try { await job.admission; } catch (error) { jobs.delete(job.id); throw error; }
        const timer = setTimeout(() => job.controller.abort('deadline'), deadlineMs);
        timer.unref();
        let checkpoint = null;
        let lastCheckpoint = job.started;
        const warn = error => console.error('[MemoryThread] Archive write failed:', error.code || error.name);
        Promise.resolve().then(() => service.run({ ...input, threadSnapshot, signal: job.controller.signal, onProgress(event) {
            emit(job, event);
            if (archive && !checkpoint && Date.now() - lastCheckpoint >= 1000) {
                lastCheckpoint = Date.now();
                checkpoint = persist(job).catch(warn).finally(() => { checkpoint = null; });
            }
        } })).then(result => {
            if (job.controller.signal.reason === 'deadline') {
                result = { ...result, status: 'partial', reasons: [...result.reasons.filter(r => r !== 'cancelled'), 'job-deadline'] };
            }
            job.result = result;
            job.status = result.status;
        }, () => {
            job.status = job.controller.signal.aborted ? 'cancelled' : 'failed';
        }).finally(async () => {
            clearTimeout(timer);
            emit(job, { type: 'terminal', status: job.status });
            const ended = Date.now();
            try { await persist({ ...job, ended }); }
            catch (error) { job.archiveWriteFailed = true; warn(error); }
            finally {
                job.ended = ended;
                if (archive && !job.archiveWriteFailed) jobs.delete(job.id);
            }
        });
        return res.status(202).json(snapshot(job));
    }));
    app.get(base, handle(async (req, res) => {
        const principal = auth(req, res);
        if (!principal) return;
        await archive?.ready;
        prune();
        const { limit: rawLimit = '30', offset: rawOffset = '0', q = '' } = req.query;
        const limit = Number(rawLimit);
        const offset = Number(rawOffset);
        if (typeof rawLimit !== 'string' || typeof rawOffset !== 'string' || typeof q !== 'string' || q.length > 4000
            || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) return res.sendStatus(400);
        const all = new Map((archive?.list() || []).map(job => [job.id, job]));
        for (const job of jobs.values()) all.set(job.id, job);
        const needle = q.toLowerCase();
        const rows = [...all.values()].filter(job => visible(job, principal) && job.input.query.toLowerCase().includes(needle))
            .sort((a, b) => b.started - a.started || b.id.localeCompare(a.id));
        res.json({ items: rows.slice(offset, offset + limit).map(job => ({ ...snapshot(job), input: job.input })),
            nextOffset: offset + limit < rows.length ? offset + limit : null });
    }));
    app.get(`${base}/:id`, handle(async (req, res) => {
        const job = await get(req, res);
        if (job) res.json({ ...snapshot(job), archiveWriteFailed: job.archiveWriteFailed || false, result: job.result });
    }));
    app.delete(`${base}/:id`, handle(async (req, res) => {
        const job = await get(req, res);
        if (!job) return;
        if (job.status === 'running' && job.controller) {
            job.status = 'cancelling';
            job.controller.abort('client-cancelled');
        }
        res.json(snapshot(job));
    }));
    app.get(`${base}/:id/events`, handle(async (req, res) => {
        const job = await get(req, res);
        if (!job) return;
        if (job.observers >= 4) return res.sendStatus(429);
        job.observers = (job.observers || 0) + 1;
        const header = req.get('last-event-id');
        let cursor = /^\d+$/.test(header || '') ? Number(header) : 0;
        let lastWrite = Date.now();
        res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        function flush() {
            if (res.destroyed || res.writableNeedDrain) return;
            const oldestCursor = (job.events[0]?.seq ?? 1) - 1;
            if (cursor > job.seq || cursor < oldestCursor) {
                cursor = !job.controller && cursor < oldestCursor ? oldestCursor : job.seq;
                lastWrite = Date.now();
                if (!res.write(`id: ${cursor}\nevent: reset\ndata: ${JSON.stringify(snapshot(job))}\n\n`)) return;
            }
            for (const event of job.events) {
                if (event.seq <= cursor) continue;
                cursor = event.seq;
                lastWrite = Date.now();
                if (!res.write(`id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`)) return;
            }
            if (job.ended) res.end();
            else if (Date.now() - lastWrite > 10_000) {
                res.write(': keep-alive\n\n');
                lastWrite = Date.now();
            }
        }
        const interval = setInterval(flush, 150);
        const expiry = setTimeout(() => res.destroy(), deadlineMs + 15_000);
        res.once('close', () => { clearInterval(interval); clearTimeout(expiry); job.observers--; });
        flush();
    }));
}

module.exports = { mountMemoryThreads, validateThreadInput };
