'use strict';

// Term support is local evidence, never a prerequisite for a semantic outlier.
function terms(text) {
    const out = new Set();
    for (const [word] of String(text).toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z0-9_-]{3,}/gu)) {
        if (!/\p{Script=Han}/u.test(word)) out.add(word);
        else for (let i = 0; i + 2 <= word.length; i++) out.add(word.slice(i, i + 2));
    }
    return out;
}
const median = sorted => sorted[Math.floor(sorted.length / 2)];
function screenProbe(entries, query, seedText, parent, cfg = require('./threadTuning').defaults) {
    const groups = new Map();
    for (const item of entries) {
        const key = JSON.stringify([item.row.index, item.edge.mode]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }
    const anchors = terms([query, seedText].filter(Boolean).join(' '));
    const evidence = new Map();
    const bodyDf = new Map(), tagDf = new Map();
    for (const { row, edge } of entries) {
        // Diary Tag: tail is metadata, not a second occurrence in the narrative.
        const body = row.text.replace(/(?:^|\n)\s*Tags?\s*[:：][^\n]*\s*$/iu, '').toLowerCase();
        const bodyTerms = [...anchors].filter(t => body.includes(t));
        const tags = (edge.tags || []).filter(t => typeof t === 'string' && t.length >= 2 && [query, seedText].some(q => q?.toLowerCase().includes(t.toLowerCase())));
        for (const t of bodyTerms) bodyDf.set(t, (bodyDf.get(t) || 0) + 1);
        for (const t of new Set(tags)) tagDf.set(t, (tagDf.get(t) || 0) + 1);
        evidence.set(edge, {bodyTerms, tags});
    }
    const rareLimit = Math.ceil(entries.length / cfg.rareDivisor);
    for (const group of groups.values()) {
        const scores = group.map(x => x.edge.baseScore ?? x.edge.score).filter(Number.isFinite).sort((a,b) => a-b);
        const mid = median(scores);
        const mad = median(scores.map(x => Math.abs(x-mid)).sort((a,b) => a-b));
        group.forEach(({ row, edge }) => {
            if (edge.band !== 'strong' && edge.band !== 'gray') return;
            const {bodyTerms, tags} = evidence.get(edge);
            const rare = bodyTerms.filter(t => bodyDf.get(t) <= rareLimit && !/[的了]/u.test(t));
            const bodyAnchor = rare[0];
            const tag = tags.find(t => tagDf.get(t) <= rareLimit);
            const adjacent = Boolean(parent && parent.documentId === row.documentId && parent.index === row.index && parent.revision === row.revision && Number.isInteger(parent.ordinal) && Number.isInteger(row.ordinal) && Math.abs(parent.ordinal-row.ordinal) === 1);
            const semantic = (edge.baseScore ?? edge.score) > mid + cfg.mad * mad && scores.length >= cfg.minSamples;
            const fileHit = edge.fileSource === 'bm25_body';
            const raw = edge.baseScore ?? edge.score;
            const z = Math.min(4, Math.max(0, (raw-mid) / Math.max(.03, 1.4826*mad)));
            const coverage = rare.length / Math.max(1, anchors.size);
            const continuity = Boolean(adjacent && edge.band === 'strong' && raw >= mid);
            edge.quality = raw + 1 / (1 + Math.max(1, edge.rank || 1)) + z + 2*coverage + Math.min(3, rare.length)*.6 + Number(Boolean(tag)) + Number(continuity);
            edge.evidence = { bodyAnchor, rareCount: rare.length, coverage, tag, fileHit, adjacent, semantic, quality: edge.quality };
            if ((rare.length >= cfg.rareHits && coverage >= cfg.coverage) || (bodyAnchor && (tag || semantic)) || continuity || (tag && semantic)) edge.band = 'strong';
            else if (parent || entries.length >= cfg.minSamples) {
                if (semantic) { edge.band = 'strong'; return; }
                edge.band = edge.band === 'strong' || bodyTerms.length || tag ? 'gray' : 'background';
            }
        });
    }
}
function cosine(row, prior) {
    const a = row.vector, b = prior.vector;
    if (!a?.length || a.length !== b?.length) return false;
    let ab=0, aa=0, bb=0;
    for (let i=0;i<a.length;i++) { ab+=a[i]*b[i]; aa+=a[i]*a[i]; bb+=b[i]*b[i]; }
    // A merely similar stage may have its own leads. Suppress only near-identical directions.
    return aa > 0 && bb > 0 ? ab / Math.sqrt(aa*bb) : 0;
}
function redundantCenter(row, prior, threshold=.97) { return row.text === prior.text || cosine(row, prior) >= threshold; }
function cluster(items,threshold=.92) {
    const groups = [];
    for (const item of items) {
        const group = groups.find(g => g.rep.node.row.text === item.node.row.text || cosine(g.rep.node.row,item.node.row) >= threshold);
        if (group) group.followers.push(item);
        else groups.push({rep:item, followers:[]});
    }
    return groups;
}
module.exports = { screenProbe, redundantCenter, cluster };
