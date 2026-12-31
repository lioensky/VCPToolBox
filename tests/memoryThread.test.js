'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryThread, makeLocalGate } = require('../modules/memoryThread');

const gate = makeLocalGate(Object.fromEntries(['query:river', 'chunk:river'].map(mode => [mode, { default: { strong: 0.8, weak: 0.5 } }])));
const hit = (id, score = 0.9) => ({ id, score, rank: 1, engine: 'river' });
const row = (id, text, ordinal, index = 'allowed') => ({ id, text, ordinal, index, documentId: 41,
    revision: 'v1', recordedAt: '2026-01-15', timePrecision: 'day', vector: [id] });

test('keeps discovery edges but reviews unique chunks, recovers a correction by its parent vector', async () => {
    const rows = [row(1, '已切换。', 2), row(2, '昨天只切了测试节点。\r\n', 3), row(3, '别的项目', 1), row(4, 'secret', 0, 'other')];
    const calls = [];
    const engine = createMemoryThread({ gate,
        embed: async texts => texts.map((_, i) => [10 + i]),
        search: async ({ vector, diaries }) => {
            assert.deepEqual(diaries, ['allowed']);
            if (vector[0] === 1) return [hit(1), hit(2)];
            return [hit(1), hit(3, 0.15), hit(4)];
        },
        hydrate: async ids => rows.filter(r => ids.includes(r.id)),
        review: async ({ target, contexts }) => {
            calls.push(target.id);
            if (target.id === 2) assert.equal(contexts[0].parent, rows[0].text);
            return { include: 0.95, expand: target.id === 1 ? 0.99 : 0.1 };
        }
    });
    const result = await engine.run({ query: '完成切换', subqueries: [{ text: '测试迁移', weight: 0.4 }], diaries: ['allowed', '希夷星池簇', '工程_TIMELINE'] });
    assert.deepEqual(calls, [1, 2]);
    assert.deepEqual(result.chunks.map(c => c.text), rows.slice(0, 2).map(r => r.text));
    assert.equal(result.diagnostics.nodes.find(n => n.id === 1).edges.length, 2);
    assert.equal(result.diagnostics.nodes.find(n => n.id === 3).status, 'held');
    assert.equal(result.diagnostics.nodes.some(n => n.id === 4), false);
});

test('default Jev thresholds include at 0.35 and expand at 0.5', async () => {
    for (const [include, expand, expectedChunks, expectedExpansions] of [
        [0.34, 0.50, 0, 0],
        [0.35, 0.49, 1, 0],
        [0.35, 0.50, 1, 1]
    ]) {
        let expansions = 0;
        const engine = createMemoryThread({
            gate, embed: async () => [[100]],
            search: async ({ seed }) => {
                if (seed) return [hit(1)];
                expansions++;
                return [];
            },
            hydrate: async () => [row(1, 'raw', 0)],
            review: async () => ({ include, expand })
        });
        const result = await engine.run({ query: 'x', diaries: ['allowed'] });
        assert.equal(result.chunks.length, expectedChunks);
        assert.equal(expansions, expectedExpansions);
    }
});

test('invalid Jev output is unknown, not a rejection', async () => {
    const engine = createMemoryThread({ gate, embed: async () => [[100]], search: async () => [hit(1)],
        hydrate: async () => [row(1, 'raw', 0)], review: async () => ({ include: null }) });
    const result = await engine.run({ query: 'x', diaries: ['allowed'] });
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.chunks, []);
    assert.equal(result.diagnostics.nodes[0].status, 'unknown');
});

test('the concurrent Jev budget is shared across jobs', async () => {
    let active = 0, peak = 0;
    const engine = createMemoryThread({ gate, concurrency: 2, embed: async () => [[100]],
        search: async () => [hit(1), hit(2), hit(3)], hydrate: async ids => ids.map(id => row(id, 'raw', id)),
        review: async () => {
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setImmediate(resolve));
            active--;
            return { include: 0.9, expand: 0.1 };
        }
    });
    await Promise.all([engine.run({ query: 'a', diaries: ['allowed'] }), engine.run({ query: 'b', diaries: ['allowed'] })]);
    assert.equal(peak, 2);
});

test('small topic: five chunks survive a noisy plateau including a correction with no store name', async () => {
    const rows = Array.from({length: 128}, (_, i) => ({...row(i+1, i<4 ? `盛欣盒饭店记事 ${i}` : i===4 ? '后来搬到了街对面。' : '其它盒饭店菜单', i), documentId: i===4 ? 1 : i+1, ordinal: i===4 ? 1 : 0, vector: [1,0]}));
    const calls = [];
    const engine = createMemoryThread({ gate, embed: async () => [[0,1]],
        search: async ({vector}) => rows.filter(r => vector[0] || r.id!==5).map(r => hit(r.id,0.81)),
        hydrate: async ids => rows.filter(r => ids.includes(r.id)),
        review: async ({target}) => { calls.push(target.id); return {include:1,expand:1,inputTokens:100}; } });
    const result = await engine.run({query:'盛欣盒饭店发展史',diaries:['allowed']});
    assert.deepEqual(calls.sort((a,b)=>a-b), [1,2,3,4,5]);
    assert.equal(result.chunks.length,5);
    assert.equal(result.diagnostics.counts.centers,1);
    assert.equal(result.diagnostics.counts.inputTokensReported,500);
});

test('rejected and unknown nodes acquire new edges without a second review', async () => {
    const calls = [];
    const engine = createMemoryThread({gate,embed: async()=>[[100]],search:async()=>[1,2,3].map(id=>hit(id)),
        hydrate:async ids=>ids.map(id=>row(id,String(id),id)),review:async({target})=>{
            calls.push(target.id); return {include:[null,1,0,null][target.id],expand:1};
        }});
    const result=await engine.run({query:'q',diaries:['allowed']});
    assert.equal(calls.length,3);
    for (const id of [2,3]) { const n=result.diagnostics.nodes.find(n=>n.id===id); assert.equal(n.edges.length,2); assert.equal(n.attempts,1); }
});

test('sparse file hits across tiny indices do not promote unrelated sibling chunks', () => {
    const { screenProbe } = require('../modules/memoryThreadFrontier');
    const entries = Array.from({length:24}, (_, i) => ({row: {...row(i+1, i===0 ? '盛欣迁址' : '行业资料\nTag: 盛欣', i), index:`index-${i%4}`}, edge:{mode:'query:river',band:'strong',score:.9,baseScore:.55,fileSource:'bm25_body',tags:i===0?['盛欣']:[]}}));
    screenProbe(entries,'盛欣发展史');
    assert.equal(entries.filter(x=>x.edge.band==='strong').length,1);
    assert.equal(entries[0].edge.evidence.tag,'盛欣');
    assert.ok(entries[1].edge.evidence.fileHit);
});

for (const scenario of ['budget','cluster','unknown','reject']) test(`v4 admission: ${scenario}`, async () => {
    const engine = createMemoryThread({ gate, concurrency:3,
        embed: async qs => qs.map((_,i)=>[i]),
        search: async ({vector})=>Array.from({length:8},(_,j)=>hit(1+8*vector[0]+j)),
        hydrate: async ids=>ids.map(id=>({...row(id,`raw ${id}`,id),vector:scenario==='cluster'?[1]:Array.from({length:32},(_,i)=>Number(i+1===id))})),
        review: async ()=>{if(scenario==='unknown') throw Object.assign(new Error(),{status:429});return {include:scenario==='budget'?1:0,expand:0};} });
    const result=await engine.run({query:'q',subqueries:['a','b','c'].map(text=>({text,weight:1})),diaries:['allowed']});
    assert.equal(result.diagnostics.counts.reviews,{budget:24,cluster:1,unknown:3,reject:12}[scenario]);
    if(scenario==='cluster') assert.equal(result.diagnostics.nodes.filter(n=>n.status==='cluster-held').length,31);
    else assert.ok(result.reasons.includes({budget:'wave-budget',unknown:'unknown-circuit',reject:'reject-early-stop'}[scenario]));
    if(scenario==='unknown') assert.equal(result.diagnostics.nodes.find(n=>n.attempts).unknownReason,'HTTP_429');
});

test('single-path gray evidence gets a bounded diverse sample', async () => {
    const engine = createMemoryThread({gate,embed:async()=>[[1]],search:async()=>Array.from({length:10},(_,i)=>hit(i+1,.6)),
        hydrate:async ids=>ids.map(id=>({...row(id,`text ${id}`,id),vector:Array.from({length:10},(_,i)=>Number(i+1===id))})),
        review:async()=>({include:1,expand:0})});
    const result=await engine.run({query:'q',diaries:['allowed']});
    assert.equal(result.chunks.length,6);
    assert.equal(result.diagnostics.nodes.filter(n=>n.grayRescue && n.attempts===1).length,6);
});

test('semantic second hop without lexical overlap survives; near phases stay separate', () => {
    const { screenProbe, cluster } = require('../modules/memoryThreadFrontier');
    const entries = Array.from({length:16}, (_,i)=>({row:{...row(i+1,'换了经营方式',0),documentId:i+1},edge:{mode:'chunk:river',band:'gray',score:i===15?.57:.42,rank:16-i}}));
    screenProbe(entries,'盛欣',null,row(90,'盛欣',4));
    assert.equal(entries[15].edge.band,'strong');
    assert.ok(entries[15].edge.quality > entries[0].edge.quality);
    const items=[[1,0],[.90,Math.sqrt(.19)]].map((vector,i)=>({node:{row:{text:String(i),vector}}}));
    assert.equal(cluster(items).length,2);
});

test('unknown representative offers one distinct follower, without retrying original', async () => {
    const calls=[];
    const engine=createMemoryThread({gate,embed:async()=>[[1]],search:async()=>[hit(1),hit(2),hit(3)],hydrate:async ids=>ids.map(id=>row(id,String(id),id)),review:async({target})=>{calls.push(target.id);return {include:target.id===1?null:1,expand:0};}});
    const result=await engine.run({query:'q',diaries:['allowed']});
    assert.deepEqual(calls,[1,2]);
    assert.deepEqual(result.chunks.map(c=>c.id),[2]);
    assert.equal(result.diagnostics.counts.unknown,1);
});

test('LightMemo investigation skips hard-excluded suffixes and Root in all and selected scopes', async () => {
    const { investigate } = require('../modules/lightMemoInvestigation');
    const catalog = async () => ['日记', 'Root', '希夷星池簇', '工程_Timeline', 'timeline草稿', '插件排除'];
    const seen = [];
    const run = async ({ diaries }, { scope }) => {
        assert.deepEqual([...scope], ['日记', 'timeline草稿']);
        seen.push(diaries);
    };
    const invoke = args => investigate({ query: 'q', ...args }, catalog, ['插件排除'], run);
    await invoke({ search_all_knowledge_bases: true });
    await invoke({ folder: '日记|Root|希夷星池簇|工程_Timeline' });
    await assert.rejects(invoke({ folder: 'Root|希夷星池簇|工程_Timeline' }), /没有可检索的索引/);
    await assert.rejects(invoke({ folder: '日记|插件排除' }), /不存在或已排除/);
    assert.deepEqual(seen, [['日记', 'timeline草稿'], ['日记']]);
});

test('LightMemo investigate returns Markdown in the standard tool text envelope', async t => {
    const plugin = Object.create(require('../Plugin/LightMemo/LightMemo'));
    const investigation = require('../modules/lightMemoInvestigation');
    const chunks = [
        { id: 9, index: '日记', path: '日记/2026-01-15.md', recordedAt: '2026-01-15', ordinal: 0, text: '第一行\r\n第二行' },
        { id: 3, index: '日记', recordedAt: null, ordinal: 1, text: '日期未标注的原文' }
    ];
    const investigate = t.mock.method(investigation, 'investigate', async () => ({
        status: 'partial', reasons: ['wave-budget'], chunks, truncated: true, confidenceExclusiveFloor: 0.8
    }));
    const output = await plugin.processToolCall({ command: 'investigate' });
    assert.equal(output.status, 'success');
    assert.equal(output.result.content.length, 1);
    const [entry] = output.result.content;
    assert.equal(entry.type, 'text');
    assert.match(entry.text, /^# LightMemo 调查报告\n/);
    assert.match(entry.text, /部分完成[\s\S]*wave-budget[\s\S]*Token 预算/);
    assert.match(entry.text, /2026-01-15 · 片段 9[\s\S]*来源：日记\/2026-01-15\.md/);
    assert.match(entry.text, /第一行\r\n第二行[\s\S]*日期未知 · 片段 3[\s\S]*日期未标注的原文/);

    investigate.mock.mockImplementation(async () => ({
        status: 'complete', reasons: [], chunks: [], truncated: false, confidenceExclusiveFloor: null
    }));
    const empty = await plugin.processToolCall({ mode: '调查' });
    assert.match(empty.result.content[0].text, /没有可返回的原文片段/);
});

test('seed probe without parent computes finite quality and prioritizes high-quality newer chunk IDs before reject early-stop', async () => {
    const { screenProbe } = require('../modules/memoryThreadFrontier');
    const sample = [
        { row: row(10, '泛谈日志记录', 0), edge: { mode: 'query:river', band: 'strong', score: 0.85, rank: 2 } },
        { row: row(999, 'ProjectForge 读写双账本解耦与流式搜索实现', 0), edge: { mode: 'query:river', band: 'strong', score: 0.86, rank: 1, tags: ['双账本'] } }
    ];
    screenProbe(sample, 'ProjectForge 双账本解耦');
    assert.ok(Number.isFinite(sample[0].edge.quality));
    assert.ok(Number.isFinite(sample[1].edge.quality));
    assert.ok(sample[1].edge.quality > sample[0].edge.quality);

    const rows = Array.from({ length: 16 }, (_, i) => ({
        ...row(i + 1, i === 15 ? 'ProjectForge 读写双账本解耦核心记录' : `无关旧日记 ${i}`, 0),
        documentId: i + 1,
        vector: Array.from({ length: 16 }, (_, j) => Number(j === i))
    }));
    const calls = [];
    const engine = createMemoryThread({
        gate,
        concurrency: 3,
        embed: async () => [[1]],
        search: async () => rows.map((r, i) => ({ id: r.id, score: i === 15 ? 0.91 : 0.81, rank: i === 15 ? 1 : i + 2, engine: 'river' })),
        hydrate: async ids => rows.filter(r => ids.includes(r.id)),
        review: async ({ target }) => {
            calls.push(target.id);
            return { include: target.id === 16 ? 0.95 : 0.1, expand: 0 };
        }
    });
    const result = await engine.run({ query: 'ProjectForge 双账本解耦', diaries: ['allowed'] });
    assert.equal(calls[0], 16);
    assert.deepEqual(result.chunks.map(c => c.id), [16]);
});

test('getBM25DiaryCandidates tolerates missing diary directories while propagating non-ENOENT errors', async () => {
    const DirectDiaryTextProcessor = require('../Plugin/RAGDiaryPlugin/DirectDiaryTextProcessor');
    const processor = new DirectDiaryTextProcessor({ dailyNoteRootPath: __dirname, logger: { log() {}, warn() {}, error() {} } });
    processor.tryDailyNoteSearcherKeywordPrefilterViaHttp = async () => null;

    const missing = await processor.getBM25DiaryCandidates('__missing_virtual_root__', '测试脉络查询', 4, 'body');
    assert.equal(missing.matched, false);
    assert.deepEqual(missing.entries, []);
    assert.equal(missing.reason, 'empty');

    processor.getRecentDiaryFileMetas = async () => {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
    };
    await assert.rejects(
        processor.getBM25DiaryCandidates('__denied_dir__', '测试脉络查询', 4, 'body'),
        { code: 'EACCES' }
    );
});


test('LightMemo investigation defaults to 32000 tokens and accepts up to 200000', async () => {
    const { investigate } = require('../modules/lightMemoInvestigation');
    const { createMemoryThreadTool } = require('../modules/memoryThreadBackend');
    const run = createMemoryThreadTool({
        service: { run: async () => ({ status: 'complete', reasons: [], chunks: [], diagnostics: { nodes: [] } }) },
        countTokens: () => 40_000
    });
    const invoke = args => investigate({ query: 'q', folder: '日记', ...args }, async () => ['日记'], [],
        (input, options) => run(input, options).then(() => input.tokenBudget));
    assert.equal(await invoke({}), 32_000);
    assert.equal(await invoke({ tokenBudget: '200000' }), 200_000);
    await assert.rejects(invoke({ tokenBudget: 200_001 }), /tokenBudget/);
});
