'use strict';
const { isThreadIndex } = require('./memoryThread');
let tool;
function bindInvestigation(service) {
    const { createMemoryThreadTool } = require('./memoryThreadBackend');
    tool = createMemoryThreadTool({ service, countTokens: require('../TextChunker').getTokenCount });
}
async function investigate(args, catalog, excluded, run = tool, ctx = {}) {
    if (!run) throw new Error('MemoryThread 服务未初始化');
    const sessions = require('./investigationSessions');
    const list = async () => new Set((await catalog()).filter(name => isThreadIndex(name) && !excluded.includes(name)));
    if (args.resume != null) {
        if (['folder','query','subqueries','tokenBudget','search_all_knowledge_bases'].some(k=>args[k]!=null)) throw new Error('续取不能修改原调查参数');
        const allowed = await list();
        ctx.signal?.throwIfAborted();
        return sessions.resume(args, allowed, ctx);
    }
    if (args.action != null) throw new Error('操作调查必须提供续取码');
    const all = args.search_all_knowledge_bases ?? false;
    if (![true,false,'true','false'].includes(all)) throw new Error('search_all_knowledge_bases 必须为 true 或 false');
    const full = all === true || all === 'true';
    const selected = typeof args.folder === 'string' ? args.folder.split('|').map(s=>s.trim()).filter(Boolean) : [];
    if (full === Boolean(selected.length)) throw new Error('请选择 folder 或全库，二者只能选一');
    let subs = args.subqueries ?? [];
    if (typeof subs === 'string') { try { subs = JSON.parse(subs); } catch { throw new Error('subqueries 必须为 JSON 数组'); } }
    if (!Array.isArray(subs)) throw new Error('subqueries 必须为数组');
    const subqueries = subs.map(s=>typeof s === 'string' ? {text:s,weight:0.7} : s);
    return sessions.execute({diaries:[]},ctx, async job => {
        const scope = await list();
        const diaries = full ? [...scope] : [...new Set(selected.filter(isThreadIndex))];
        if (!diaries.length) throw new Error('没有可检索的索引');
        if (diaries.some(name => !scope.has(name))) throw new Error('指定的调查范围不存在或已排除');
        job.diaries = diaries;
        await job.control.checkpoint();
        const input = {query:args.query, diaries, subqueries, tokenBudget:Number(args.tokenBudget ?? job.cfg.tokenBudget)};
        return run(input,{scope,signal:job.controller.signal,control:job.control});
    });
}
module.exports = { bindInvestigation, investigate };
