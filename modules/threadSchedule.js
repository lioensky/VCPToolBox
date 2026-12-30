'use strict';
// Keep at most 2C uncommitted positions, C in flight. Never hold a pool slot at pause.
async function windowed(items, limit, concurrency, worker, consume, checkpoint, stopped) {
    const active = new Map();
    let committed = 0, next = 0, halt = false, failure;
    const drain = () => Promise.allSettled([...active.values()]);
    try {
        while (committed < limit && !halt) {
            if (failure) throw failure;
            if (stopped()) {
                await drain();
                await checkpoint();
                next = committed;
                continue;
            }
            while (next < limit && active.size < concurrency && next < committed + 2*concurrency) {
                const i = next++;
                if (!items[i].node.attempts) active.set(i, worker(items[i]).catch(e=>{ failure = e; }).finally(()=>active.delete(i)));
            }
            while (committed < next && !active.has(committed) && items[committed].node.attempts) {
                if (consume(items[committed++].node)) { halt = true; break; }
            }
            if (!halt && active.size) await Promise.race(active.values());
        }
    } finally { await drain(); }
    if (failure) throw failure;
    await checkpoint();
    return items.slice(0,limit).filter(i=>i.node.attempts).length;
}
// Experimental only. Reorder existing centers, never relax inclusion/expansion gates.
function prioritize(probes, exploredDocs,cfg=require('./threadTuning').defaults) {
    const gain = p => p.expand * p.parent.confidence * (1 + cfg.noveltyWeight*(p.novelty ?? 0) +
        (exploredDocs.has(p.parent.row.documentId) ? 0 : cfg.docWeight));
    return probes.sort((a,b)=>gain(b)-gain(a));
}
module.exports = { windowed, prioritize };
