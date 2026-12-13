'use strict';

const { chunkTitle } = require('./chunkTitle');

function projectField(field, ids) {
    const active = new Set(ids);
    return {
        maxRadius: field.index.config.radiusMax,
        points: Array.from(field.index.ids, (id, i) =>
            [field.layout.angle[i], field.index.radius[i], active.has(id) ? id : null]),
    };
}

function replayContext(atlas, { folder, tagIds, chunkIds, artifactSig, model, vector, queryRadius, observed }) {
    const tag = atlas.fieldOf('tag');
    if (!artifactSig || tag.located.artifact?.sig !== artifactSig) {
        throw Object.assign(new Error('没有与本次标签观测匹配的底图。'), { status: 409 });
    }
    const chunk = atlas.fieldOf('chunk');
    if (chunk.snapshot.model !== model || chunk.index.dimension !== vector.length) {
        throw Object.assign(new Error('片段底图与查询的嵌入模型或维度不符。'), { status: 409 });
    }
    const fields = { tag: projectField(tag, tagIds), chunk: projectField(chunk, chunkIds) };
    const captureChunkNames = new Map(atlas.replayChunkMetadata(chunkIds, folder)
        .map(row => [row.id, chunkTitle(row.path, row.content)]));
    let captureDistances;
    if (Number.isFinite(queryRadius) && observed.length && chunk.geometry.supported && atlas.canLoadExact(chunk)) {
        const radius = atlas.chunkQueryRadius(chunk, vector);
        if (Math.abs(radius - queryRadius) < 1e-6) {
            const rows = atlas.rankVector('chunk', vector, radius);
            if (rows.exact?.all) {
                const distances = new Map(rows.map(row => [row.id, row.distance]));
                if (observed.every(([id, distance]) => Math.abs(distances.get(id) - distance) < 1e-5)) {
                    captureDistances = new Map(chunkIds.filter(id => distances.has(id))
                        .map(id => [id, distances.get(id)]));
                }
            }
        }
    }
    return { fields, captureChunkNames, captureDistances };
}

module.exports = { replayContext };