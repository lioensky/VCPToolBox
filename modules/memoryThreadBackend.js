'use strict';

const { createMemoryThread, createJevThreadReviewer, makeLocalGate, isThreadIndex } = require('./memoryThread');

function sourceDate(path) {
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?=[-_.]|$)/.exec(String(path).split(/[\\/]/).pop());
    if (!match) return null;
    const date = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function createMemoryThreadBackend({ kbm, getRagPlugin, getJevClient, policy, concurrency }) {
    const engine = createMemoryThread({
        concurrency,
        gate: makeLocalGate(policy),
        review: createJevThreadReviewer(getJevClient),
        async embed(texts, signal) {
            const vectors = await getRagPlugin().getBatchEmbeddings(texts, { signal });
            return vectors.map(vector => vector?.length ? vector : null);
        },
        async search({ vector, text, diaries, k, signal, seed }) {
            signal?.throwIfAborted();
            const files = [];
            if (seed) {
                const rag = getRagPlugin();
                for (let i = 0; i < diaries.length; i += 4) {
                    signal?.throwIfAborted();
                    const sparse = await rag._getBM25FileCandidates(diaries.slice(i, i + 4), text, '', 4, 'body');
                    files.push(...sparse.files.filter(f => f.bm25Score > 0));
                }
            }
            signal?.throwIfAborted();
            const result = await kbm.executeNativeRiverQuery({ vector, text }, { diaryNames: diaries, topK: k,
                ...(files.length ? { hybridPlan: { fileCandidates: files, bm25Mode: 'body' } } : {}) });
            const engine = result.diagnostics?.degraded ? 'warped_ann' : 'river';
            return result.results.map((row, i) => ({ id: Number(row.chunkId ?? row.id),
                rank: i + 1, score: row.score, engine, baseScore: row.baseScore,
                matchedTags: row.matchedTags, fileSource: row.source }));
        },
        async hydrate(ids, signal) {
            signal?.throwIfAborted();
            return (await kbm.hydrateChunksByIds(ids)).map(row => {
                if (!Number.isSafeInteger(row.chunkOrdinal) || typeof row.revision !== 'string' || !row.revision) {
                    throw new Error('MemoryThread requires the updated native chunk metadata');
                }
                const recordedAt = sourceDate(row.sourceFile);
                return { id: row.id, index: row.diaryName, documentId: row.fileId, ordinal: row.chunkOrdinal,
                    revision: row.revision, path: row.sourceFile, recordedAt,
                    timePrecision: recordedAt ? 'day' : null, text: row.text, vector: row.vector };
            });
        }
    });
    return engine;
}

// Threshold only. Equal-confidence chunks are never sliced by rank or length.
function projectMemoryThread(result, tokenBudget, countTokens) {
    const confidences = new Map(result.diagnostics.nodes.map(n => [n.id, n.confidence]));
    const levels = [...new Set(result.chunks.map(chunk => confidences.get(chunk.id)))].sort((a, b) => a - b);
    let chunks = result.chunks;
    let threshold = null;
    let tokens = countTokens(JSON.stringify(chunks));
    for (const level of levels) {
        if (tokens <= tokenBudget) break;
        threshold = level;
        chunks = chunks.filter(chunk => confidences.get(chunk.id) > level);
        tokens = countTokens(JSON.stringify(chunks));
    }
    return { status: result.status, reasons: result.reasons, chunks,
        truncated: chunks.length < result.chunks.length, confidenceExclusiveFloor: threshold, tokens };
}

function createMemoryThreadTool({ service, countTokens }) {
    return async function runTool({ query, subqueries, diaries, tokenBudget }, { scope, signal } = {}) {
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
        const result = await service.run({ ...input, signal });
        return projectMemoryThread(result, tokenBudget, countTokens);
    };
}

module.exports = { createMemoryThreadBackend, createMemoryThreadTool, projectMemoryThread };
