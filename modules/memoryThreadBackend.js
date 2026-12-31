'use strict';

const { createMemoryThread, createJevThreadReviewer, makeLocalGate, isThreadIndex } = require('./memoryThread');

function sourceDate(path) {
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?=[-_.]|$)/.exec(String(path).split(/[\\/]/).pop());
    if (!match) return null;
    const date = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function createMemoryThreadBackend({ kbm, getRagPlugin, getJevClient, policy, concurrency, tuning }) {
    const pool = require('./memoryThread').createReviewPool(concurrency ?? 10);
    tuning?.onChange(next=>pool.resize(next.concurrency));
    function build(snapshot) {
        const cfg = snapshot?.values ?? require('./threadTuning').defaults;
        return createMemoryThread({
            ...cfg, cfg, pool, record:snapshot?.record, concurrency:snapshot?.concurrency ?? concurrency,
            gate: makeLocalGate(snapshot?.policy ?? policy),
            review: createJevThreadReviewer(getJevClient,cfg),
            async embed(texts, signal) {
                const vectors = await getRagPlugin().getBatchEmbeddings(texts, { signal });
                return vectors.map(vector => vector?.length ? vector : null);
            },
            async search({ vector, text, diaries, k, signal, seed, control }) {
                signal?.throwIfAborted();
                const files = [];
                if (seed) {
                    const rag = getRagPlugin();
                    for (let i = 0; i < diaries.length; i += 4) {
                        signal?.throwIfAborted();
                        await control?.checkpoint();
                        const sparse = await rag._getBM25FileCandidates(diaries.slice(i, i + 4), text, '', cfg.bm25K, 'body');
                        files.push(...sparse.files.filter(f => f.bm25Score > 0));
                    }
                }
                signal?.throwIfAborted();
                await control?.checkpoint();
                const result = await kbm.executeNativeRiverQuery({ vector, text }, { diaryNames: diaries, topK: k,
                    ...(files.length ? { hybridPlan: { fileCandidates: files, bm25Mode: 'body' } } : {}) });
                const engine = result.diagnostics?.degraded ? 'warped_ann' : 'river';
                return result.results.map((row, i) => ({ id: Number(row.chunkId ?? row.id),
                    rank: i + 1, score: row.score, engine, baseScore: row.baseScore,
                    matchedTags: row.matchedTags, fileSource: row.source }));
            },
            async hydrate(ids, signal, geometry) {
                signal?.throwIfAborted();
                return (await (geometry ? geometry.hydrate(ids) : kbm.hydrateChunksByIds(ids))).map(row => {
                    if (!Number.isSafeInteger(row.chunkOrdinal) || typeof row.revision !== 'string' || !row.revision) {
                        throw new Error('MemoryThread requires the updated native chunk metadata');
                    }
                    const recordedAt = sourceDate(row.sourceFile);
                    return { id: row.id, index: row.diaryName, documentId: row.fileId, ordinal: row.chunkOrdinal,
                        revision: row.revision, path: row.sourceFile, recordedAt,
                        timePrecision: recordedAt ? 'day' : null, text: row.text, vector: row.vector, retained:row.retained, dimension:kbm.config.dimension };
                });
            }
        });
    }
    return { run(input) {
        const snapshot=input.control?.snapshot ?? input.threadSnapshot ?? tuning?.get();
        const engine=build(snapshot);
        const strategy = snapshot ? require('./threadTuning').strategy(snapshot.values.experiment) : input.control ?? require('./threadTuning').strategy('off');
        const native = kbm.nativeKnowledgeRuntime;
        const geometry = require('./threadGeometry').openGeometry(kbm, strategy.observe, snapshot?.values);
        if (input.control) {
            const generation = native.databaseGeneration();
            input.control.guard(() => native.databaseGeneration() === generation);
        }
        return engine.run({ ...input, geometry, strategy });
    } };
}

// Threshold only. Equal-confidence chunks are never sliced by rank or length.
function projectMemoryThread(result, tokenBudget, countTokens) {
    const confidences = new Map(result.diagnostics.nodes.map(n => [n.id, n.confidence]));
    const levels = [...new Set(result.chunks.map(chunk => confidences.get(chunk.id)))].sort((a, b) => a - b);
    let chunks = result.chunks;
    let threshold = null;
    let tokens = countTokens(JSON.stringify(chunks));
    if (tokens > tokenBudget && levels.length) {
        const view = i => result.chunks.filter(c => confidences.get(c.id) > levels[i]);
        // Locate the first fitting confidence tier. Exact final JSON accounting, never split a tie.
        let lo = 0, hi = levels.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (countTokens(JSON.stringify(view(mid))) <= tokenBudget) hi = mid;
            else lo = mid + 1;
        }
        threshold = levels[lo];
        chunks = view(lo);
        tokens = countTokens(JSON.stringify(chunks));
    }
    return { status: result.status, reasons: result.reasons, counts: result.diagnostics.counts, chunks,
        truncated: chunks.length < result.chunks.length, confidenceExclusiveFloor: threshold, tokens };
}

function createMemoryThreadTool({ service, countTokens }) {
    return async function runTool({ query, subqueries, diaries, tokenBudget }, { scope, signal, control } = {}) {
        const input = require('../routes/memoryThreads').validateThreadInput({ query, subqueries, diaries });
        if (!input) throw new TypeError('Invalid MemoryThread tool arguments');
        if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1 || tokenBudget > 200_000) {
            throw new RangeError('tokenBudget 必须为 1 到 200000 之间的整数');
        }
        input.diaries = input.diaries.filter(isThreadIndex);
        if (!input.diaries.length) throw new Error('没有可检索的索引');
        if (!(scope instanceof Set) || input.diaries.some(d => !scope.has(d))) {
            throw new Error('MemoryThread tool scope denied');
        }
        control?.projection(nodes => {
            const chunks = nodes.map(({row:{vector,retained,dimension,...chunk}})=>chunk);
            const view = projectMemoryThread({chunks,diagnostics:{nodes:nodes.map(n=>({id:n.row.id,confidence:n.confidence}))}}, tokenBudget, countTokens);
            return {chunks:view.chunks, tokens:view.tokens, truncated:view.truncated, confidenceExclusiveFloor:view.confidenceExclusiveFloor};
        });
        const result = await service.run({ ...input, signal, control, onProgress: control?.progress });
        return projectMemoryThread(result, tokenBudget, countTokens);
    };
}

module.exports = { createMemoryThreadBackend, createMemoryThreadTool, projectMemoryThread };
