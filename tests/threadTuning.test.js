'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const tuning=require('../modules/threadTuning');
function setup(t,start=tuning.open){
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'tuning-'));
    const file=path.join(root,'ToolConfigs/memory_thread.json');
    fs.mkdirSync(path.dirname(file));
    fs.copyFileSync(path.resolve(__dirname,'../ToolConfigs/memory_thread.json'),file);
    const store=start(root);
    t.after(()=>{store.close();fs.rmSync(root,{recursive:true,force:true});});
    return {file,store};
}
async function until(fn){for(let i=0;i<80;i++){if(fn())return;await delay(50);}assert.fail('watch timeout');}
test('external JSON: reject partial file, publish corrected version, isolate counters',async t=>{
    const {file,store}=setup(t), old=store.get();
    const raw=JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file,'{');await until(()=>store.view().error);
    assert.equal(store.get(),old);
    raw.includeAt=.47;fs.writeFileSync(file,JSON.stringify(raw));
    await until(()=>store.get()!==old);
    assert.equal(store.get().values.includeAt,.47);assert.equal(store.view().error,null);
    old.record('query:river',.71);assert.equal(old.bins['query:river'][15],1);
    assert.equal(store.view().bins['query:river'][15],0);
    assert.notEqual(store.get().cacheNamespace,old.cacheNamespace);
});
test('HTTP commit, stale writer and invalid pair; suspended direct keeps original settings',async t=>{
    const {store,file}=setup(t,tuning.start);
    const express=require('express'),app=express();
    app.use(express.json(),require('../routes/admin/rag')({}));
    const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    t.after(()=>server.close());
    const url=`http://127.0.0.1:${server.address().port}/memory-thread-params`;
    const before=await (await fetch(url)).json();
    const post=values=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version:before.version,values})});
    const sess=require('../modules/investigationSessions');
    const latch=Promise.withResolvers();
    const paused=await sess.execute({diaries:[]},{investigationMs:15},async job=>{await latch.promise;await job.control.checkpoint();return job.cfg.includeAt;});
    latch.resolve();await delay(5);
    assert.equal((await post({...before.values,'query:river.strong':.2})).status,400);
    assert.equal((await post({...before.values,includeAt:.42,experiment:'gain'})).status,200);
    assert.equal((await post(before.values)).status,409);
    assert.equal(JSON.parse(fs.readFileSync(file)).includeAt,.42);
    assert.equal(await sess.resume({resume:paused.resume},new Set(),{}),before.values.includeAt);
    assert.equal(await sess.execute({diaries:[]},{},job=>job.cfg.includeAt),.42);
    const {createMemoryThreadBackend}=require('../modules/memoryThreadBackend');
    const service=createMemoryThreadBackend({tuning:store,concurrency:6,kbm:{config:{dimension:2},executeNativeRiverQuery:async()=>({results:[{id:1,score:.85}]}),hydrateChunksByIds:async()=>[{id:1,text:'one',revision:'A',chunkOrdinal:0,diaryName:'A'}]},getRagPlugin:()=>({getBatchEmbeddings:async()=>[[1,0]],_getBM25FileCandidates:async()=>({files:[]})}),getJevClient:()=>({decide:async()=>({answers:{include:{noul:.5},expand:{noul:0}}})})});
    const run=()=>service.run({query:'topic',diaries:['A']});
    assert.equal((await run()).chunks.length,1);
    store.save({version:store.get().version,values:before.values});
    assert.equal((await run()).chunks.length,0);
});
test('shrinking the shared pool drains occupied slots before admitting tasks', async()=>{
    const pool=require('../modules/memoryThread').createReviewPool(2),a=Promise.withResolvers(),b=Promise.withResolvers();
    let ran=false;const tasks=[pool(1,()=>a.promise),pool(2,()=>b.promise)];
    pool.resize(1);tasks.push(pool(3,()=>{ran=true;}));a.resolve();await delay(5);assert.equal(ran,false);
    b.resolve();await Promise.all(tasks);assert.equal(ran,true);
});
