'use strict';

// 正式查询和隔离采集共用的回放记录契约。

function projectCapture(result, { includeLabels = false } = {}) {
    const routing = result.recall;
    if (!result.fields?.tag || !result.fields?.chunk || !routing?.path
        || !Array.isArray(routing.ids) || !Array.isArray(result.ranked) || !Array.isArray(result.results)) {
        throw new Error('这次查询缺少 V5 召回、重排、命中或匹配底图，不能生成演示。');
    }
    const aliases = { tag: new Map(), chunk: new Map() };
    const alias = (kind, id) => {
        if (!Number.isSafeInteger(id)) throw new Error('查询记录包含无效节点编号。');
        const map = aliases[kind];
        if (!map.has(id)) map.set(id, map.size + 1);
        return map.get(id);
    };
    const tag = id => alias('tag', id);
    const chunk = id => alias('chunk', id);
    const trace = result.propagationReplay;
    const exact = result.chunkReplay;
    const routes = new Set(['radial_bound', 'distance_bound', 'vector_unavailable', 'evaluated']);
    // flow 是这次转移送到目标的能量，wormhole 标出走的是不是虫洞边；旧记录没有这两项。
    const events = trace?.events?.map(({ hop, sourceId, targetId, flow, wormhole }) => {
        if (!Number.isSafeInteger(hop) || hop < 1) throw new Error('查询记录包含无效轮次。');
        return {
            hop, from: tag(sourceId), to: tag(targetId),
            ...(Number.isFinite(flow) && flow >= 0 ? { flow: Number(flow.toPrecision(4)) } : {}),
            ...(wormhole === true ? { wormhole: true } : {}),
        };
    }) ?? null;
    const seedRawIds = new Set((result.graph?.nodes ?? [])
        .filter(node => node.hop === 0).map(node => node.id));
    const seedTags = [...seedRawIds].map(tag);
    // 传播结束时每个标签身上的能量（引擎原值）和它是第几轮到的。
    const tagEnergy = (result.graph?.nodes ?? [])
        .filter(node => Number.isSafeInteger(node.id) && Number.isFinite(node.rawEnergy) && node.rawEnergy >= 0)
        .map(node => [tag(node.id), Number(node.rawEnergy.toPrecision(4)), Number.isSafeInteger(node.hop) ? node.hop : null]);
    const gates = result.propagationGates;
    const roundCounts = Array.isArray(trace?.stopDiagnostics?.rounds) ? trace.stopDiagnostics.rounds.map(round => ({
        input: round.inputStates ?? null, belowFiring: round.belowFiringThreshold ?? null,
        accepted: round.acceptedTransfers ?? null, belowCurrent: round.belowMinimumCurrent ?? null,
        retained: round.retainedNextStates ?? null,
    })) : null;
    const pyrRaw = result.capturePyramid;
    const pyramid = pyrRaw && Array.isArray(pyrRaw.levels) && pyrRaw.levels.length
        ? {
            depth: pyrRaw.levels.length,
            totalExplainedEnergy: Number.isFinite(pyrRaw.totalExplainedEnergy) ? Number(pyrRaw.totalExplainedEnergy.toFixed(4)) : null,
            levels: pyrRaw.levels.map(lv => ({
                level: Number.isSafeInteger(lv.level) ? lv.level : 0,
                energyExplained: Number.isFinite(lv.energyExplained) ? Number(lv.energyExplained.toFixed(4)) : null,
                residualEnergyRatio: Number.isFinite(lv.residualEnergyRatio) ? Number(lv.residualEnergyRatio.toFixed(4)) : null,
                tags: (lv.tags ?? []).filter(t => Number.isSafeInteger(t.id) && Number.isFinite(t.contribution) && t.contribution > 1e-6)
                    .map(t => ({
                        id: tag(t.id),
                        contribution: Number(t.contribution.toFixed(4)),
                        seed: seedRawIds.has(t.id),
                    })),
            })),
        } : null;
    const resultIds = result.results.map(row => chunk(row.id));
    const candidate = {
        path: routing.path, source: result.origin.chunkId == null ? null : chunk(result.origin.chunkId),
        coarse: exact?.coarseIds?.map(chunk) ?? null, coarseTotal: exact?.coarseTotal ?? null,
        outcomes: exact?.outcomes?.map(([id, status]) => {
            if (!routes.has(status)) throw new Error('未知精算去向。');
            return [chunk(id), status];
        }) ?? null,
        outcomeTotal: exact?.outcomeTotal ?? null,
        direct: exact?.directExactIds?.map(chunk) ?? null, directTotal: exact?.directExactTotal ?? null,
        recalled: routing.ids.map(chunk), ranked: result.ranked.map(row => chunk(row.id)), hits: resultIds,
    };
    const evaluated = new Set([
        ...(exact?.outcomes ?? []).filter(([, status]) => status === 'evaluated').map(([id]) => id),
        ...(exact?.directExactIds ?? []),
    ]);
    const exactDistances = new Map();
    for (const [id, distance] of exact?.exactDistances ?? []) {
        if (evaluated.has(id) && Number.isFinite(distance) && distance >= 0) {
            exactDistances.set(chunk(id), distance);
        }
    }
    const chunkPointCount = result.fields.chunk.points.length;
    const fields = Object.fromEntries(['tag', 'chunk'].map(kind => {
        const field = result.fields[kind];
        return [kind, {
            maxRadius: field.maxRadius,
            points: field.points.map(([angle, radius, id]) => [angle, radius, aliases[kind].get(id) ?? null]),
        }];
    }));
    const distances = result.captureDistances;
    const cutoff = distances?.get(routing.ids.at(-1));
    const ordered = routing.ids.every((id, i) => Number.isFinite(distances?.get(id))
        && (!i || distances.get(id) >= distances.get(routing.ids[i - 1]) - 1e-8));
    const rankedIds = new Set(result.ranked.map(row => row.id));
    const bonusKeys = ['resonance', 'topology', 'anchor', 'path', 'graph'];
    const bonuses = (result.captureBonuses ?? []).flatMap(([id, values]) => {
        if (!rankedIds.has(id)) return [];
        const entries = bonusKeys.filter(key => Number.isFinite(values[key])).map(key => [key, values[key]]);
        return entries.length ? [[chunk(id), Object.fromEntries(entries)]] : [];
    });
    const scoreKeys = ['base', 'path', 'graph', 'anchor', 'clipping', 'final',
        'previousGraph', 'requestedTransport', 'appliedGraph'];
    const scores = (result.captureScores ?? []).flatMap(([id, values]) => {
        if (!rankedIds.has(id) || !values) return [];
        const entries = scoreKeys.filter(key => Number.isFinite(values[key])).map(key => [key, values[key]]);
        return entries.length ? [[chunk(id), Object.fromEntries(entries)]] : [];
    });
    const distancesByAlias = [...aliases.chunk].flatMap(([id, name]) => {
        const distance = distances?.get(id);
        return Number.isFinite(distance) && distance >= 0 ? [[name, distance]] : [];
    });
    const round = (n, digits) => Number(n.toFixed(digits));
    const qv = result.captureQueryView;
    const queryView = qv && Array.isArray(qv.theta) && qv.theta.length === chunkPointCount
        && Array.isArray(qv.radii) && Array.isArray(qv.angles) && Array.isArray(qv.table)
        ? {
            queryRadius: round(qv.queryRadius, 6),
            radii: qv.radii.map(r => round(r, 4)),
            angles: qv.angles.map(a => round(a, 4)),
            table: qv.table.map(row => row.map(d => round(d, 5))),
            theta: qv.theta.map(value => (Number.isFinite(value) ? round(value, 3) : null)),
        } : null;
    let tagNames = null;
    let chunkNames = null;
    let hitTexts = null;
    let queryText = null;
    if (includeLabels) {
        const nameMap = new Map();
        const recordName = (rawId, name) => {
            if (!Number.isSafeInteger(rawId) || typeof name !== 'string' || !name.trim()) return;
            const mapped = aliases.tag.get(rawId);
            if (mapped != null && !nameMap.has(mapped)) nameMap.set(mapped, name.trim());
        };
        for (const node of result.graph?.nodes ?? []) recordName(node.id, node.name);
        for (const ev of trace?.events ?? []) {
            recordName(ev.sourceId, ev.sourceName);
            recordName(ev.targetId, ev.targetName);
        }
        for (const lv of pyrRaw?.levels ?? []) {
            for (const t of lv.tags ?? []) recordName(t.id, t.name);
        }
        tagNames = [...nameMap.entries()];
        const chunkMap = new Map();
        if (result.captureChunkNames instanceof Map) {
            for (const [rawId, name] of result.captureChunkNames) {
                const mapped = aliases.chunk.get(rawId);
                if (mapped != null && typeof name === 'string' && name.trim()) chunkMap.set(mapped, name.trim());
            }
        }
        if (chunkMap.size) chunkNames = [...chunkMap.entries()];
        hitTexts = result.results
            .filter(row => typeof row.text === 'string' && row.text.trim())
            .map(row => [chunk(row.id), { file: row.file ?? null, text: row.text }]);
        if (typeof result.captureQueryText === 'string' && result.captureQueryText.trim()) {
            queryText = result.captureQueryText.trim();
        }
    }
    return {
        schema: 1,
        evidence: {
            seedTags, pyramid, distances: distancesByAlias,
            ...(exactDistances.size ? { exactDistances: [...exactDistances] } : {}),
            cutoff: ordered && Number.isFinite(cutoff) ? cutoff : null,
            bonuses, queryView,
            ...(scores.length ? { scores } : {}),
            ...(Number.isFinite(result.queryRadius) && result.queryRadius >= 0
                ? { queryRadius: result.queryRadius } : {}),
            ...(tagEnergy.length ? { tagEnergy } : {}),
            ...(tagNames ? { tagNames } : {}),
            ...(chunkNames ? { chunkNames } : {}),
            ...(hitTexts ? { hitTexts } : {}),
            ...(queryText ? { queryText } : {}),
        },
        inputMode: result.origin.mode,
        candidate, fields,
        tagTrace: { events, retainedTotal: trace?.retainedTotal ?? null,
            exportTruncated: trace?.exportTruncated === true, engineTruncated: trace?.engineTruncated === true,
            seeds: trace?.stopDiagnostics?.acceptedSeedStates ?? null,
            inspectedRounds: trace?.stopDiagnostics?.rounds?.length ?? null,
            ...(roundCounts ? { rounds: roundCounts } : {}),
            ...(Array.isArray(trace?.roundMass) ? { roundMass: trace.roundMass.map(v => Number(Number(v).toPrecision(4))) } : {}),
            ...(Number.isFinite(gates?.firingThreshold) ? { firingThreshold: gates.firingThreshold } : {}),
            ...(Number.isFinite(gates?.minimumCurrent) ? { minimumCurrent: gates.minimumCurrent } : {}),
            ...(Number.isSafeInteger(gates?.maxHops) ? { maxHops: gates.maxHops } : {}) },
    };
}
module.exports = { projectCapture };