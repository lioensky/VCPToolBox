'use strict';
function openGeometry(kbm, observe = false,cfg=require('./threadTuning').defaults) {
    const native = kbm.nativeKnowledgeRuntime;
    if (!native?.openThreadVectors || !native.compareThread || !native.hydrateThread) throw new Error('THREAD_NATIVE_UPGRADE_REQUIRED');
    const ws = native.openThreadVectors(kbm.config.dimension);
    if (!ws.supportsThreshold?.()) throw new Error('THREAD_NATIVE_UPGRADE_REQUIRED');
    async function compare(rows, prior, centers) {
        if (!rows.length) return [];
        const keys = new Map();
        const encode = row => {
            if (!keys.has(row.text)) keys.set(row.text, keys.size);
            return [row.id, keys.get(row.text)];
        };
        const plan = { items: rows.map(encode), prior: prior.map(encode), centers, observe, threshold:centers?cfg.centerAt:cfg.clusterAt };
        return JSON.parse(await native.compareThread(ws, JSON.stringify(plan)));
    }
    return {
        async hydrate(ids) { return JSON.parse(await native.hydrateThread(kbm.dbPath, ids, ws)); },
        center(id) {
            const bytes = ws.center(id);
            return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
        },
        async group(items) {
            const matches = await compare(items.map(i=>i.node.row), [], false);
            const groups = new Map();
            items.forEach((item,i) => {
                const [id] = matches[i];
                if (id == null) groups.set(item.node.row.id, {rep:item, followers:[]});
                else groups.get(id).followers.push(item);
            });
            return [...groups.values()];
        },
        centers: (rows, prior) => compare(rows, prior, true)
    };
}
module.exports = { openGeometry };
