'use strict';

const { projectResult } = require('./replayResult');
const { projectCapture } = require('./replayRecord');

class ReplayError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function parseReplayInput(body) {
    const { text, folder } = body || {};
    if (typeof text !== 'string' || !text.trim() || text.length > 500 || /[\r\n]/.test(text)) {
        throw new ReplayError(400, '请输入一行查询文字（最多 500 字）。');
    }
    if (typeof folder !== 'string' || !folder.trim() || folder.length > 512) {
        throw new ReplayError(400, '请选择一本日记。');
    }
    return { text: text.trim(), folder };
}

async function embed(text, config, signal, fetchImpl) {
    const { apiKey, apiUrl, model, dimension } = config;
    if (!apiKey || !apiUrl || !model || !Number.isSafeInteger(dimension) || dimension < 1) {
        throw new ReplayError(503, '知识库嵌入配置尚未就绪。');
    }
    // 不使用通用嵌入批处理的跨模型备援、文本审计或返回体日志。
    const payload = { model, input: [text] };
    if (String(process.env.EMBEDDING_SEND_DIMENSIONS ?? 'true').trim().toLowerCase() !== 'false') {
        payload.dimensions = dimension;
    }
    try {
        const response = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}/v1/embeddings`, {
            method: 'POST', redirect: 'error', signal,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify(payload),
        });
        if (!response.ok) throw new Error('embedding response not ok');
        const vector = (await response.json())?.data?.[0]?.embedding;
        if (!Array.isArray(vector) || vector.length !== dimension || !vector.every(Number.isFinite)) {
            throw new Error('invalid embedding');
        }
        const values = Float32Array.from(vector);
        if (!values.every(Number.isFinite) || !values.some(value => value !== 0)) {
            throw new Error('invalid float32 embedding');
        }
        return values;
    } catch {
        signal.throwIfAborted();
        throw new ReplayError(502, '配置的嵌入模型未返回有效查询向量。');
    }
}

function readScoreEvidence(row) {
    const trace = row.topologyV3 ?? row.topology_v3;
    const budget = trace?.wormholeUnified;
    return {
        base: row.baseScore ?? row.base_score,
        path: row.pathBonus ?? row.path_bonus,
        graph: row.graphBonus ?? row.graph_bonus,
        anchor: row.anchorBonus ?? row.anchor_bonus,
        clipping: row.scoreClipping ?? row.score_clipping,
        final: row.score,
        ...(budget?.mode === 'continuous-shared-topology-budget' && budget.active === true ? {
            previousGraph: budget.previousGraphBonus,
            requestedTransport: budget.transportRequested,
            appliedGraph: budget.appliedGraphBonus,
        } : {}),
    };
}

async function runLiveReplay({ text, folder }, { kb, getDiaries, getContext, signal, fetchImpl = fetch }) {
    signal.throwIfAborted();
    if (!(await getDiaries()).includes(folder)) throw new ReplayError(400, '所选日记不在当前知识库中。');
    signal.throwIfAborted();
    const vector = await embed(text, kb.config, signal, fetchImpl);
    signal.throwIfAborted();
    // 当前原生实现通过 A/B 路径提供逐项粗筛与精算记录；仅投影 V5 分支。
    const response = await kb.executeLightMemoQuery({ text, vector }, {
        scope: { exactDiaryNames: [folder], searchAll: false },
        engineMode: 'rivermemo', abMode: true, warpedAb: true, k: 5, candidateK: 30,
        useBm25: false, coreTags: [], includeWarpedReplay: true, maxTransitionRecords: 4096, signal,
    });
    signal.throwIfAborted();
    const result = projectResult(response, folder, { mode: 'live' });
    if (!result.chunkReplay || !result.propagationReplay || !Array.isArray(result.recall.ids)
        || !Array.isArray(result.ranked) || !Array.isArray(result.results)) {
        throw new ReplayError(409, '本次查询没有返回完整的 V5 回放记录；请检查原生模块与知识库是否已就绪。');
    }
    const observation = response.warpedMemoObservation;
    const levels = observation?.pyramid?.levels ?? [];
    const chunkIds = [...new Set([
        ...result.recall.ids, ...(result.chunkReplay.coarseIds ?? []),
        ...(result.chunkReplay.directExactIds ?? []), ...(result.chunkReplay.outcomes ?? []).map(row => row[0]),
    ])];
    const tagIds = [...new Set([
        ...(result.graph?.nodes ?? []).map(node => node.id),
        ...(result.propagationReplay.events ?? []).flatMap(event => [event.sourceId, event.targetId]),
        ...levels.flatMap(level => (level.tags ?? []).map(tag => tag.id)),
    ])];
    result.queryRadius = response.warpedRiver?.diagnostics?.chunkRouting?.queryRadius
        ?? response.diagnostics?.warpedChunks?.queryRadius;
    const context = await getContext({
        // 片段场快照按向量空间签名（EmbeddingModelSig）命名，不是请求嵌入时用的模型名；两者可以不同（例如模型名带服务商前缀）。
        folder, tagIds, chunkIds, model: kb.config.modelSig || kb.config.model, vector, queryRadius: result.queryRadius,
        artifactSig: observation?.artifactSig,
        observed: (response.warpedTopK ?? []).filter(row => Number.isFinite(row.warpedDistance))
            .map(row => [row.chunkId ?? row.id, row.warpedDistance]),
    });
    signal.throwIfAborted();
    return projectCapture({
        ...result, ...context, captureQueryText: text, capturePyramid: observation?.pyramid,
        captureScores: response.warpedRiver.candidateDiagnostics.map(row => [row.chunkId, readScoreEvidence(row)]),
        captureBonuses: response.warpedRiver.candidateDiagnostics.map(row => [row.chunkId, {
            resonance: row.fieldResonanceBonus ?? row.field_resonance_bonus,
            topology: row.topologyBonus ?? row.topology_bonus,
            anchor: row.anchorBonus ?? row.anchor_bonus,
            path: row.pathBonus ?? row.path_bonus,
            graph: row.graphBonus ?? row.graph_bonus,
        }]),
    }, { includeLabels: true });
}

module.exports = { ReplayError, parseReplayInput, runLiveReplay };