'use strict';

const path = require('node:path');
function recordedCount(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 传播的三道门槛：点火阈值、最小注入电流、最多几轮。引擎回显的请求参数里有才给。 */
function propagationGates(parameters) {
    const routing = parameters?.spikeRouting ?? parameters;
    if (!routing || typeof routing !== 'object') return null;
    return {
        firingThreshold: routing.firingThreshold, minimumCurrent: routing.minimumInjectedCurrent, maxHops: routing.maxSafeHops,
    };
}

function projectResult(response, folder, origin) {
    const river = response.warpedRiver;
    const graph = river?.queryRiverGraph;
    const results = Array.isArray(river?.results) ? river.results : null;
    const ranked = Array.isArray(river?.candidateDiagnostics) ? river.candidateDiagnostics : null;
    const recalled = Array.isArray(response.recallPools?.warped) ? response.recallPools.warped : null;
    const routing = river?.diagnostics?.chunkRouting ?? response.diagnostics?.warpedChunks;
    const chunkPath = ['scope-exact-warped', 'global-warped-ann'].includes(routing?.path)
        ? routing.path : null;
    for (const item of [...(results ?? []), ...(ranked ?? [])]) {
        if (item.dbName !== folder || item.retrievalEngine !== 'rivermemo_v5'
            || !Number.isSafeInteger(item.chunkId)) {
            throw new Error('原生结果的日记本、检索引擎或片段标识不符，已拒绝展示。');
        }
    }
    const recallSet = new Set(recalled);
    const rankSet = new Set(ranked?.map(item => item.chunkId));
    if ((recalled && (recallSet.size !== recalled.length || !recalled.every(Number.isSafeInteger)))
        || (ranked && (rankSet.size !== ranked.length
            || (recalled && ranked.some(item => !recallSet.has(item.chunkId)))))
        || (ranked && results && results.some((item, index) => item.chunkId !== ranked[index]?.chunkId))) {
        throw new Error('同次 V5 召回、重排与命中记录不一致，已拒绝展示。');
    }

    return {
        folder, origin, queryId: response.warpedMemoObservation?.queryId ?? null,
        recall: {
            path: chunkPath,
            scopeChunks: recordedCount(routing?.scopeChunks),
            visited: chunkPath === 'global-warped-ann' ? recordedCount(routing.visited) : null,
            expanded: chunkPath === 'global-warped-ann' ? recordedCount(routing.expanded) : null,
            coldReads: recordedCount(routing?.coldReads),
            candidateBudget: recordedCount(routing?.candidateBudget),
            ids: recalled
        },
        chunkReplay: chunkPath ? routing.replay ?? null : null,
        propagationReplay: river?.propagationReplay ?? null,
        propagationGates: propagationGates(river?.requestedParameters),
        ranked: ranked?.map(item => ({ id: item.chunkId, score: item.score ?? null })) ?? null,
        graph: graph ? {
            nodes: Array.isArray(graph.nodes) ? graph.nodes.map(node => ({
                id: node.id, name: node.name, energy: node.normalizedEnergy, rawEnergy: node.energy, hop: node.hop
            })) : null,
            edges: Array.isArray(graph.edges) ? graph.edges.map(edge => ({
                source: edge.sourceId, target: edge.targetId, flow: edge.normalizedFlow,
                minHop: edge.minHop, wormhole: edge.wormhole
            })) : null,
            returnedEdges: Array.isArray(graph.edges) ? graph.edges.length : null,
            totalNodes: graph.totalNodes ?? null,
            totalEdges: graph.totalEdges ?? null,
            truncated: typeof graph.truncated === 'boolean' ? graph.truncated : null
        } : null,
        results: results?.map(item => ({
            id: item.chunkId, text: item.text ?? null, score: item.score ?? null,
            fileId: item.fileId ?? null, file: item.sourceFile ? path.win32.basename(item.sourceFile) : null
        })) ?? null
    };
}
module.exports = { projectResult };
