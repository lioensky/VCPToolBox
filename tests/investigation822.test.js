'use strict';
const test = require('node:test');
test.after(() => require.cache[require.resolve('../Plugin')]?.exports.toolApprovalManager.shutdown());
const assert = require('node:assert/strict');
const {setImmediate:tick} = require('node:timers/promises');
const {createMemoryThread} = require('../modules/memoryThread');
const {investigate,bindInvestigation} = require('../modules/lightMemoInvestigation');
const catalog = async()=>['A'];
const query = {command:'investigate',query:'topic',folder:'A'};
function fixture(hold, counts) {
    return createMemoryThread({concurrency:1, gate:()=> 'strong',
        embed:async()=>{counts.push('embed');return [[1]];},
        search:async()=>[1,2,3].map(id=>({id,engine:'river',rank:id,score:1})),
        hydrate:async ids=>ids.map(id=>({id,text:'text'+id,index:'A',documentId:id,vector:[1,2,3].map(x=>+(x===id))})),
        review:async({target})=>{counts.push(target.id);if(target.id===2) await hold;return {include:1,expand:0,inputTokens:15};}
    });
}
test('native geometry: SQLite -> retained FP32, greedy parity, export only one selected center', async()=>{
    const fs=require('node:fs'), path=require('node:path');
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'thread-'));
    const dbPath=path.join(root,'t.sqlite');
    const {NativeKnowledgeRuntime,VexusIndex}=require('../rust-vexus-lite');
    const runtime=new NativeKnowledgeRuntime(new VexusIndex(2,16));
    try {
        runtime.openAndInitStore(dbPath);
        const db=new (require('better-sqlite3'))(dbPath);
        const items=[];
        try {
            db.exec("INSERT INTO files(id,path,diary_name,checksum,mtime,size) VALUES(1,'A/a','A','v1',0,1)");
            const put=db.prepare('INSERT INTO chunks(id,file_id,chunk_index,content,vector) VALUES(?,1,?,?,?)');
            for (let i=0;i<100;i++) {
                const text='row'+(i%93), vector=new Float32Array([Math.cos(i*.11),Math.sin(i*.11)]);
                items.push({node:{row:{id:i+1,text,vector}}});
                put.run(i+1,i,text,Buffer.from(vector.buffer));
            }
        } finally { db.close(); }
        const g=require('../modules/threadGeometry').openGeometry({dbPath,nativeKnowledgeRuntime:runtime,config:{dimension:2}},true);
        const ids=items.map(i=>i.node.row.id);
        const rows=await g.hydrate(ids);
        assert.equal(rows.length,100); assert.ok(rows.every(r=>r.retained && r.vector===null));
        const {cluster,redundantCenter}=require('../modules/memoryThreadFrontier');
        assert.deepEqual(await g.group(items),cluster(items));
        const tuned=require('../modules/threadGeometry').openGeometry({dbPath,nativeKnowledgeRuntime:runtime,config:{dimension:2}},false,{clusterAt:.999,centerAt:.999});
        await tuned.hydrate(ids);
        assert.deepEqual(await tuned.group(items),cluster(items,.999));
        assert.notEqual(cluster(items,.999).length,cluster(items).length);
        assert.equal((await tuned.centers(rows.slice(0,2),[]))[1][0],null);
        const prior=[];
        const expected=items.map(({node:{row}})=>{const match=prior.find(r=>redundantCenter(r,row));if(!match)prior.push(row);return match?.id??null;});
        assert.deepEqual((await g.centers(rows,[])).map(([id])=>id),expected);
        assert.deepEqual(g.center(2),items[1].node.row.vector);
        const {createMemoryThreadBackend}=require('../modules/memoryThreadBackend');
        const vectors=[];
        const service=createMemoryThreadBackend({
            kbm:{dbPath,nativeKnowledgeRuntime:runtime,config:{dimension:2},async executeNativeRiverQuery({vector}){
                vectors.push([...vector]);return {results:[{id:vectors.length,score:.95}]};
            }},
            policy:Object.fromEntries(['chunk:river','query:river'].map(k=>[k,{default:{weak:.2,strong:.5}}])),
            getRagPlugin:()=>({getBatchEmbeddings:async()=>[[0,1]],_getBM25FileCandidates:async()=>({files:[]})}),
            getJevClient:()=>({decide:async()=>({answers:{include:{noul:1},expand:{noul:vectors.length===1?1:0}}})})
        });
        bindInvestigation(service);
        const report=await investigate(query,catalog,[]);
        assert.deepEqual(vectors,[[0,1],[1,0]]);
        assert.deepEqual(report.chunks.map(c=>c.id),[1,2]);
        vectors.length=0;
        const tuning=require('../modules/threadTuning');
        const web=await service.run({query:'topic',diaries:['A'],threadSnapshot:{values:{...tuning.defaults,experiment:'all'}}});
        assert.deepEqual(vectors,[[0,1],[1,0]]);
        assert.deepEqual(web.chunks,report.chunks);
        const order=[];
        const multi=createMemoryThreadBackend({
            kbm:{dbPath,nativeKnowledgeRuntime:runtime,config:{dimension:2},async executeNativeRiverQuery({text}){
                if(text==='seed') return {results:[1,11].map(id=>({id,score:.95}))};
                order.push(text);return {results:[]};
            }},
            policy:{'query:river':{default:{weak:.2,strong:.5}}},
            getRagPlugin:()=>({getBatchEmbeddings:async()=>[[0,1]],_getBM25FileCandidates:async()=>({files:[]})}),
            getJevClient:()=>({decide:async state=>({answers:{include:{noul:1},expand:{noul:state.target==='row0'?1:.99}}})})
        });
        for(const experiment of ['off','observe','gain','window','all']) {
            order.length=0;
            const result=await multi.run({query:'seed',diaries:['A'],threadSnapshot:{values:{...tuning.defaults,experiment}}});
            assert.deepEqual(order,['gain','all'].includes(experiment)?['row10','row0']:['row0','row10'],experiment);
            assert.equal(result.diagnostics.counts.noveltySamples??0,['off','window'].includes(experiment)?0:1,experiment);
        }
        assert.equal(JSON.parse(await runtime.hydrateChunksByIds(dbPath,[1]))[0].vector,Buffer.from(items[0].node.row.vector.buffer).toString('base64'));
    } finally {runtime.shutdown();fs.rmSync(root,{recursive:true,force:true});}
});
test('real direct timer -> draining -> paused -> one resume, no duplicate work', async()=>{
    const manager=require('../Plugin');
    const plugin=Object.create(require('../Plugin/LightMemo/LightMemo'));
    plugin.vectorDBManager={listDistinctDiaries:catalog};plugin.excludedFolders=[];
    const calls=[], latch=Promise.withResolvers();bindInvestigation(fixture(latch.promise,calls));
    const invoke=async(args,timeout=1000)=> (await manager._executeDirectToolCallWithTimeout({communication:{timeout}},'LightMemo',plugin,args,{})).result.content[0].text;
    const out=await invoke(query,50);
    assert.match(out,/收尾中/);const resume=/续取码：([\w-]+)/.exec(out)[1];
    const args={command:'investigate',resume};
    assert.match(await invoke(args),/收尾中/);assert.deepEqual(calls,['embed',1,2]);
    latch.resolve(); await tick();
    const paused=await invoke({...args,action:'status'});
    assert.match(paused,/暂停，可显式续取/);assert.match(paused,/text2/);
    await assert.rejects(investigate(args,catalog,[],undefined,{sourceNode:'other'}),/失效/);
    await assert.rejects(investigate(args,catalog,['A']),/失效/);
    const result=await Promise.all([invoke(args),invoke(args)]);
    assert.ok(result.some(r=>r.includes('text3')&&r.includes('45 Tokens')));
    assert.deepEqual(calls,['embed',1,2,3]);
    await assert.rejects(investigate(args,catalog,[]),/失效/);
    await assert.rejects(manager._executeDirectToolCallWithTimeout({communication:{timeout:10}},'normal',{processToolCall:()=>new Promise(()=>{})},{},{}),{code:'DIRECT_TOOL_TIMEOUT'});
});
test('soft budget supplies partial text, cancel is terminal',async()=>{
    const latch=Promise.withResolvers(), calls=[];bindInvestigation(fixture(latch.promise,calls));
    const result=await investigate(query,catalog,[],undefined,{investigationMs:25});
    assert.deepEqual(result.chunks.map(c=>c.id),[1]);
    assert.equal((await investigate({resume:result.resume,action:'cancel'},catalog,[])).status,'cancelled');
    latch.resolve();await tick();assert.deepEqual(calls,['embed',1,2]);
});
test('missing degraded gate never reports complete',async()=>{
    const {makeLocalGate}=require('../modules/memoryThread');
    const engine=createMemoryThread({gate:makeLocalGate({}),embed:async()=>[[1]],search:async()=>[{id:1,engine:'warped_ann',score:.9}],hydrate:async()=>[{id:1,index:'A',text:'test'}]});
    const result=await engine.run({query:'abc',diaries:['A']});
    assert.equal(result.status,'partial');assert.ok(result.reasons.includes('gate-unconfigured:query:warped_ann'));
});

test('direct timeout before catalog returns a handle, no embed until resumed',async()=>{
    const gate=Promise.withResolvers(), calls=[];
    bindInvestigation(fixture(Promise.resolve(),calls));
    const plugin=Object.create(require('../Plugin/LightMemo/LightMemo'));
    plugin.vectorDBManager={listDistinctDiaries:()=>gate.promise};plugin.excludedFolders=[];
    const result=await require('../Plugin')._executeDirectToolCallWithTimeout({communication:{timeout:15}},'LightMemo',plugin,query,{});
    const resume=/续取码：([\w-]+)/.exec(result.result.content[0].text)[1];
    gate.resolve(['A']);await tick();assert.deepEqual(calls,[]);
    await investigate({resume},catalog,[]);assert.deepEqual(calls,['embed',1,2,3]);
});
test('caller abort during embedding cancels without a continuation',async()=>{
    const ctrl=new AbortController(), latch=Promise.withResolvers();
    const result=investigate(query,catalog,[],async (_,opts)=>{await latch.promise;opts.signal.throwIfAborted();},{signal:ctrl.signal});
    await tick();ctrl.abort();latch.resolve();assert.equal((await result).status,'cancelled');
});
test('generation change refuses continuation and does not recreate job',async()=>{
    const latch=Promise.withResolvers();let valid=true;
    const job=await investigate(query,catalog,[],async (_,opts)=>{opts.control.guard(()=>valid);await latch.promise;await opts.control.checkpoint();},{investigationMs:10});
    latch.resolve();await tick();valid=false;
    await assert.rejects(investigate({resume:job.resume},catalog,[]),/代际/);
    await assert.rejects(investigate({resume:job.resume},catalog,[]),/失效/);
});
test('window refills before first slow item, consumes in dispatch order',async()=>{
    const first=Promise.withResolvers(), sequence=[], dispatch=[];
    const items=Array.from({length:12},(_,id)=>({node:{id,attempts:0}}));
    const work=require('../modules/threadSchedule').windowed(items,10,2,async({node})=>{
        node.attempts++;dispatch.push(node.id);if(!node.id) await first.promise;
    },node=>{sequence.push(node.id);return false;},async()=>{},()=>false);
    await tick();assert.deepEqual(dispatch,[0,1,2,3]);assert.deepEqual(sequence,[]);
    first.resolve();assert.equal(await work,10);assert.deepEqual(sequence,[0,1,2,3,4,5,6,7,8,9]);
});
test('three unknowns followed by successes in same batch still trip circuit',async()=>{
    const engine=createMemoryThread({concurrency:6,gate:()=> 'strong',embed:async()=>[[1]],
        search:async()=>Array.from({length:8},(_,i)=>({id:i+1,engine:'river',rank:i+1,score:1})),
        hydrate:async ids=>ids.map(id=>({id,index:'A',text:String(id)})),
        review:async({target})=>{if(target.id<=3) throw new Error('offline');return {include:1,expand:0};}});
    bindInvestigation(engine);const report=await investigate(query,catalog,[]);
    assert.ok(report.reasons.includes('unknown-circuit'));assert.equal(report.counts.unknown,3);
});
for (const reason of ['unknown-circuit','reject-early-stop']) test('Web latches '+reason+' before a later success',async()=>{
    const cfg={...require('../modules/threadTuning').defaults,rejectLimit:3,failureLimit:3};
    const engine=createMemoryThread({cfg,concurrency:6,gate:()=> 'strong',embed:async()=>[[1]],
        search:async()=>Array.from({length:8},(_,i)=>({id:i+1,engine:'river',rank:i+1,score:1})),
        hydrate:async ids=>ids.map(id=>({id,index:'A',text:String(id)})),
        review:async({target})=>({include:target.id>3?1:reason==='unknown-circuit'?null:0,expand:0})});
    const report=await engine.run({query:'topic',diaries:['A']});
    assert.ok(report.reasons.includes(reason));
    assert.equal(report.diagnostics.counts.reviews,6);
    assert.equal(report.chunks.length,3);
});
test('budget projection matches linear reference across mixed confidence ties',()=>{
    const {projectMemoryThread}=require('../modules/memoryThreadBackend');
    const chunks=Array.from({length:64},(_,id)=>({id,text:'文'.repeat(15+id)}));
    const nodes=chunks.map(({id})=>({id,confidence:(id*13)%29}));
    for(let budget=1;budget<4000;budget+=53){
        let expected=chunks;let calls=0;
        for(let i=0;i<29 && JSON.stringify(expected).length>budget;i++) expected=expected.filter(c=>nodes[c.id].confidence>i);
        const report=projectMemoryThread({chunks,diagnostics:{nodes}},budget,s=>{calls++;return s.length;});
        assert.deepEqual(report.chunks,expected);assert.ok(calls<=7);
    }
});
