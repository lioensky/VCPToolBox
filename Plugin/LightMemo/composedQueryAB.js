'use strict';

const RRF_K = 60;
const MAX_PARTS = 99; // reserve one input for the directly embedded AB baseline

function dot(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
}

function unit(vector, expectedDimension = vector?.length) {
    if (!vector?.length || vector.length !== expectedDimension) throw new Error('向量缺失或维度不匹配');
    const norm = Math.sqrt(dot(vector, vector));
    if (!(norm > 0) || !Number.isFinite(norm)) throw new Error('向量模长无效');
    return Float64Array.from(vector, value => value / norm);
}

function compose(terms, weights) {
    const combined = new Float64Array(terms[0].length);
    terms.forEach((term, i) => {
        for (let d = 0; d < term.length; d++) combined[d] += term[d] * weights[i];
    });
    return new Float32Array(unit(combined));
}

async function prepare(plugin, request, args, deps) {
    if (!plugin._parseBoolean(args.compare_composed, true)) return null;
    const explicit = args.query_parts != null;
    const parts = explicit ? plugin._parseStringArray(args.query_parts) : plugin._tokenize(request.text);
    if (new Set(parts).size < 2) return { skipped: '有效的不同分词不足两项' };
    if (parts.length > MAX_PARTS) return { skipped: `分词超过单批上限 ${MAX_PARTS}` };
    if (!deps) {
        const { upstream } = require('../../modules/trustRuntime');
        deps = {
            count: require('../../TextChunker').getTokenCount,
            batch: texts => require('../../EmbeddingUtils').getEmbeddingsBatch(texts, {
                ...upstream(), singleBatchOnly: true
            })
        };
    }
    const provided = args.query_part_token_counts == null ? null :
        plugin._parseStringArray(args.query_part_token_counts).map(Number);
    if (provided && (!explicit || provided.length !== parts.length ||
        provided.some(n => !Number.isSafeInteger(n) || n <= 0 || n > 1_000_000))) {
        throw new RangeError('query_part_token_counts 需与显式 query_parts 一一对应（正整数）');
    }
    const counts = provided || parts.map(deps.count);
    const total = counts.reduce((a, b) => a + b, 0);
    const weights = counts.map(n => n / total);
    const inputs = [...new Set([request.text, ...parts])];
    let vectors;
    try {
        vectors = await deps.batch(inputs);
    } catch (error) {
        if (error.code === 'EMBEDDING_SINGLE_BATCH_BUDGET') return { skipped: '超出单批预算；仅运行原 AB 对照' };
        throw error;
    }
    const baseline = vectors?.[0];
    if (!baseline) throw new Error('LightMemo AB 单批向量化失败；未追加单条请求');
    unit(baseline);
    try {
        const terms = parts.map(part => unit(vectors[inputs.indexOf(part)], baseline.length));
        return { baseline, terms, parts, counts, weights, vector: compose(terms, weights),
            tokenSource: provided ? '调用方提供' : 'cl100k_base 估算（非上游实测）' };
    } catch (error) {
        return { baseline, skipped: error.message };
    }
}

async function rank(pool, terms, weights, getVector) {
    const rows = [];
    const seen = new Set();
    for (const [i, item] of pool.entries()) {
        const id = Number(item.chunkId ?? item.id ?? item.label);
        if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) throw new Error('粗榜 Chunk ID 无效或重复');
        seen.add(id);
        const raw = await getVector(id);
        let vector;
        try { vector = unit(raw, terms[0].length); }
        catch (error) { throw new Error(`Chunk ${id}: ${error.message}；未发布不完整榜单`); }
        rows.push({ id, item, coarseRank: i + 1, scores: terms.map(term => dot(term, vector)), ranks: [], score: 0 });
    }
    terms.forEach((_, col) => {
        const ordered = [...rows].sort((a, b) => b.scores[col] - a.scores[col] || a.id - b.id);
        ordered.forEach((row, i) => {
            row.ranks[col] = i + 1;
            row.score += weights[col] / (RRF_K + i + 1);
        });
    });
    return rows.sort((a, b) => b.score - a.score || a.coarseRank - b.coarseRank);
}

function format(plugin, plan, rows, poolK, topK, baselinePool = [], verbose = false) {
    let output = '\n## 分词合成 · 固定池 RRF（实验）\n\n';
    if (plan.skipped) return output + `- 未执行：${plugin._escapeMarkdownCell(plan.skipped)}。\n`;
    const escape = text => plugin._escapeMarkdownCell(String(text));
    const baselineRanks = new Map(baselinePool.map((item, i) => [Number(item.chunkId ?? item.id ?? item.label), i + 1]));
    output += `- 输入权重（${plan.tokenSource}）：${plan.parts.map((part, i) => `${escape(part)}:${plan.counts[i]}`).join('、')}\n`;
    output += `- 双曲粗池 ${rows.length}/${poolK}；逐词余弦重排后加权 RRF，粗榜不投票。\n`;
    if (verbose) output += `- RRF 常数 ${RRF_K}；同分按 ID；回表不与粗召回共用 SQL 快照。\n`;
    output += '\n';
    const columns = ['Chunk', '摘要', '整词粗排', '合成粗排', ...(verbose ? plan.parts.map(escape) : ['逐词名次']), 'RRF'];
    output += `| ${columns.join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |\n`;
    for (const [i, row] of (verbose ? rows : rows.slice(0, topK)).entries()) {
        const text = escape(String(row.item.text || '').replace(/\s+/g, ' ').slice(0, 80));
        const cells = verbose ? row.ranks.map((r, j) => `#${r} / ${row.scores[j].toFixed(4)}`) : [row.ranks.join(' / ')];
        const fused = verbose ? `#${i + 1} / ${row.score.toFixed(6)}` : `#${i + 1}`;
        output += `| ${row.id} | ${text} | ${baselineRanks.get(row.id) ?? '—'} | ${row.coarseRank} | ${cells.join(' | ')} | ${fused} |\n`;
    }
    if (verbose) {
        const ids = new Set(rows.map(row => row.id));
        const baselineOnly = [...baselineRanks.keys()].filter(id => !ids.has(id));
        if (baselineOnly.length) output += `\n- 只进整词粗池的 Chunk：${baselineOnly.join(', ')}\n`;
    }
    return output;
}

module.exports = { prepare, rank, format };
