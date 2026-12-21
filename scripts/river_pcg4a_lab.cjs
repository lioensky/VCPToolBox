'use strict';
// Diagnostic control only: set before loading any native module. Not a latency baseline.
if (process.argv.includes('--serial-rayon')) process.env.RAYON_NUM_THREADS = '1';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const stress=process.argv.includes('--stress');
const rf=process.env.PCG_RF,eventProbe=process.argv.includes('--event');
assert.ok(!process.env.PCG_EVENT);
if(eventProbe)assert.ok(rf==='base'&&process.argv[3]==='1'&&!process.env.PCG_RF_TEXT&&process.argv.includes('--rf-main'));
const h=40783,z=40789,m=40784,v=38611;
const links={base:[],zero:[[h,z]],gate:[[h,z]],flow:[[h,z]],direct:[[h,z]],both:[[h,z],[z,h]],chain:[[h,m],[m,z]],model:[[h,v]],loop:[[h,m],[m,z],[z,h]],open:[[h,m],[m,z],[z,v]],ring:[[h,z],[z,v],[v,h]]};
const weighted=process.argv.includes('--weighted');
const witness=weighted||process.argv.includes('--witness');
assert.ok(!process.env.PCG_FIX_WEIGHT);
if(weighted)assert.ok(rf==='base'&&process.argv[3]==='1');
const sources=[38623,38966],concepts=[2985,40783,38968,40770];
if(witness){assert.ok(['base','flow','direct'].includes(rf)&&!eventProbe&&!process.env.PCG_WITNESS&&!process.argv.includes('--rf-main'));if(rf!=='base')links[rf]=sources.flatMap(s=>concepts.map(t=>[s,t]));}
const a2=process.argv.includes('--a2'),identityOnly=process.argv.includes('--identity-only');
const cov=a2||process.argv.includes('--cov'),arm=process.env.PCG_ARM, sweep=cov||process.argv.includes('--routes');
if(rf)assert.ok(Object.hasOwn(links,rf)&&arm==='A'&&!sweep&&!stress&&!identityOnly&&process.argv.includes('--freeze')&&!process.env.PCG_ROUTE&&!process.env.PCG_COV&&!process.env.PCG_READOUT);
if(sweep)assert.ok(arm&&process.argv.includes('--freeze'));
if(stress)assert.ok(!sweep && arm===(identityOnly?'C':'A') && !process.argv.includes('--no-bell'));
if(identityOnly)assert.ok(!sweep&&arm==='C'&&process.argv.includes('--freeze'));
if(arm){assert.match(arm,/^[ABCD]$/);const mod=require.resolve('../rust-vexus-lite/vexus-lite.win32-x64-msvc.node');const exp=require.resolve('H:/VCP/rm-pcg4a-01/'+(weighted?'rfw2':witness?'rfw':eventProbe?'rfe':rf?'rfb':(stress||identityOnly)?'a2-identity':a2?'a2-readout':cov?(process.argv.includes('--ledger')?'a1-ledger':process.argv.includes('--a1')?'a1-motion':'cov-release'):sweep?'route':'exp')+'.node');require(exp);require.cache[mod]=require.cache[exp];console.log(arm,crypto.createHash('sha256').update(fs.readFileSync(exp)).digest('hex'));}
const k=require('../KnowledgeBaseManager'),{VexusIndex,NativeKnowledgeRuntime}=require('../rust-vexus-lite');
const base='H:/VCP/rm-pcg4a-01', dir=fs.mkdtempSync(base+'/run-'), db=path.join(dir,'knowledge_base.sqlite');
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const texts=['华为汽车的幽默操作','美国在美伊战争里的军事损失','在今年的美伊战争里中，美军实际在中东的军事损失','虚无平板的原始定义','dota2里的相位臂章鞋'];
async function main(){
 console.log(dir);assert.equal(fs.statSync(base+'/freeze.sqlite-wal',{throwIfNoEntry:false})?.size||0,0);
 fs.copyFileSync(base+'/freeze.sqlite',db);
 for(const src of [base+'/raw',path.resolve(__dirname,'../VectorStore')])for(const f of fs.readdirSync(src))if(src.endsWith('/raw')?/\.vcpw[cf]$/.test(f):/^index_global_.*\.vec$/.test(f))fs.copyFileSync(path.join(src,f),path.join(dir,f));
 k.dbPath=db;Object.assign(k.config,{storePath:dir,dimension:3072,modelSig:'gemini-embedding-2-preview'});
 const frozen=JSON.parse(require('node:child_process').execFileSync('python',['-c',`import gzip,json,sqlite3,sys
c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
print(json.dumps(json.loads(gzip.decompress(c.execute("select payload from rivermemo_artifacts where artifact_sig like '9ee1d79f58%' and status='ready'").fetchone()[0]))['artifact']))`,base+'/freeze.sqlite']));
 assert.equal(k._computeNativeMemoConfigHash(frozen.effectiveConfig),frozen.configHash);assert.equal(+frozen.databaseGeneration,1329);
 const noBell=arm?arm==='B':process.argv.includes('--no-bell');
 if(rf&&rf!=='base')frozen.effectiveConfig.pcg4aFix=[['gate','zero'].includes(rf)?0:Number(process.env.PCG_LAMBDA??0.25),!['flow','zero'].includes(rf),links[rf]];
 if(identityOnly)frozen.effectiveConfig.orderedCooccurrence.semanticGainMode='identityOnly';
 else if(arm==='C'||arm==='D')frozen.effectiveConfig.pcg4aArm=arm;
 if(noBell){const o=frozen.effectiveConfig.orderedCooccurrence;assert.ok(o.semanticGainEnabled&&!o.semanticGain?.enabled);o.semanticGainEnabled=0;}
 k._buildNativeMemoEffectiveConfig=()=>structuredClone(frozen.effectiveConfig);
 k.ragParams={KnowledgeBaseManager:structuredClone(frozen.effectiveConfig)};const cfg=k.ragParams.KnowledgeBaseManager.riverMemo;
 console.log('caps',cfg.topology.topologyBonusCap,cfg.topology.differentiaMixingCap,cfg.topology.fieldResonanceCap);
 const t=k.tagIndex=new VexusIndex(3072,50000),r=k.nativeKnowledgeRuntime=new NativeKnowledgeRuntime(t);
 r.openAndInitStore(db,JSON.stringify({schemaVersion:2,readPoolSize:4}));
 console.log(String(JSON.stringify(await r.restoreGlobalTagIndex(db,path.join(dir,'index_global_tags_a.vec'),k.config.modelSig,50000,true))).slice(0,320));
 k.tagMemoEngine=new(require('../TagMemoEngine'))(null,t,k.config,k.ragParams,k);
 k.tagMemoV10Engine=new(require('../TagMemoV10Engine'))(null,t,k.config,k.ragParams,{v9Engine:k.tagMemoEngine,getNativeRuntime:()=>r});
 k.riverMemoEngine=new(require('../RiverMemoEngine'))(k.tagMemoV10Engine,{config:cfg});
 let expected=frozen.artifactSig;
 if(rf||stress||noBell||arm==='C'||arm==='D'){
 const start=performance.now();
 const a=await t.rebuildMemoArtifact(db,JSON.stringify({modelSig:k.tagMemoEngine.modelSig,effectiveConfig:frozen.effectiveConfig}));
 assert.ok(a.success&&a.persisted&&a.resident);expected=a.artifactSig;
 if(stress)assert.ok(arm==='A'?expected==='8036b57ef433c2a4689280bb635d87c5b301e50324ee6741':expected.startsWith('fa08ce30e676'),expected);
 else assert.notEqual(expected,frozen.artifactSig);
 console.log('rebuilt',expected,Math.round(performance.now()-start),process.resourceUsage().maxRSS);
}
 console.log('config',k._computeNativeMemoConfigHash(k._buildNativeMemoEffectiveConfig()));assert.ok(await k._restoreNativeMemoControlHandles(),'no matching manifest');
 const {artifact}=k._resolveUnifiedMemoRuntime();console.log(artifact.artifactSig);assert.equal(artifact.artifactSig,expected);
 const plugin=require('../Plugin/LightMemo/LightMemo');const {buildQueryTokens}=require('../Plugin/LightMemo/queryTokens');
 if(stress){
  const src=base+'/context-933famh4/inventory.npz';
  assert.equal(hash(fs.readFileSync(src)),'b30a9add7bb07794b44423ac237c476460d44a2bb7d2b52b912b2af2fa7581db');
  const raw=require('node:child_process').execFileSync('python',['-c',`import numpy as np,sys
x=np.load(sys.argv[1],allow_pickle=False)['vectors']; assert x.shape==(398,3072)
sys.stdout.buffer.write(x[np.linspace(0,397,64,dtype=int)].astype('<f4').tobytes())`,src]);
  assert.equal(raw.length,64*12288);
  const opts={scope:{searchAll:true,folders:[],maid:'',excludedFolders:['已整理','夜伽','MusicDiary'],includeMusic:false},engineMode:'rivermemo',k:10,candidateK:30,abMode:false,useBm25:false,queryTokens:[],coreTags:[],sourceObservationConfig:{baseTagBoost:0.5,coreBoostFactor:1.33}};
  const rows=[];
  for(let i=0;i<=64;i++){
   const bytes=raw.subarray((i%64)*12288,(i%64+1)*12288),vector=new Float32Array(Uint8Array.from(bytes).buffer);
   const start=performance.now();
   const out=await k._executeLightMemoQueryAdmitted({text:'',vector},structuredClone(opts));
   const ms=performance.now()-start, w=out.warpedRiver;
   assert.equal(w?.artifactSig,expected);assert.equal(w.diagnostics.tagRouting.used,'warped_ags');
   const top=out.results.map(x=>[x.id,x.score]);assert.equal(new Set(top.map(x=>x[0])).size,10);assert.ok(top.every(([id,s])=>Number.isSafeInteger(id)&&Number.isFinite(s)));
   const row={key:hash(bytes),top,route:w.parameters.selectedChartSourceTargetOmegaAngle};
   if(i===64)assert.deepEqual(row,rows[0].row);else rows.push({row,ms});
  }
  fs.writeFileSync(path.join(dir,'stress.json'),JSON.stringify({expected,arm,rows}));console.log('stress OK',arm,rows.length);return;
 }
 const override=process.env.PCG_RF_TEXT;
 if(override){assert.ok(rf&&process.argv[3]==='1');texts[0]=override;}
 for(const [i,text] of texts.entries()){
 if(process.argv[3]&&!process.argv[3].includes(String(i+1)))continue;
 const q=require(base+`/q${override?7:i===4?6:i+1}.json`);if(override)assert.equal(q.response_model,'gemini-embedding-2');assert.equal(q.input_sha256,hash(text));assert.equal(q.embedding.length,3072);assert.ok(q.embedding.every(Number.isFinite));
 const maid=['小克','小吉','小吉','','小冰'][i],query={text,vector:Float32Array.from(q.embedding)};
 const opts={scope:{searchAll:!maid,folders:[],maid,excludedFolders:['已整理','夜伽','MusicDiary'],includeMusic:false},engineMode:'rivermemo',k:10,candidateK:30,abMode:true,warpedAb:true,useBm25:true,queryTokens:buildQueryTokens(plugin,text,true).queryTokens,coreTags:[],sourceObservationConfig:{baseTagBoost:0.5,coreBoostFactor:1.33}};
 if(rf){
  if(process.argv.includes('--rf-main'))Object.assign(opts,{abMode:false,warpedAb:false,k:30});
  opts.topology={topologyBonusCap:0.08,differentiaMixingCap:0.5,fieldResonanceCap:0.03};
  await k.withMemoObservationScope(async()=>{
   if(witness){
    const vec=JSON.parse(require('node:child_process').execFileSync('python',['-c',`import sqlite3,sys,json,struct
c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
print(json.dumps({i:struct.unpack('<3072f',v) for i,v in c.execute('select id,vector from tags where id in (2985,40783,38968,40770)')}))`,db]));
    const stats={};const file=path.join(dir,'witness.json');
    const arms=weighted?{none:[],w0:[40783],w0_25:[40783],w0_5:[40783],car:[40783],w1_5:[40783],w2:[40783],repeat:[]}:{none:[],brand:[2985],car:[40783],pr:[38968],humor:[40770],all:concepts,repeat:[]};
    if(weighted)assert.throws(()=>r.previewRiverFix('Title:x\nLink:a → b [2.1]'),/RF_INVALID/);
    for(const [key,targets] of Object.entries(arms)){
     if(weighted&&targets.length){const weight=key==='car'?1:Number(key.slice(1).replace('_','.'));const doc=JSON.parse(r.previewRiverFix(`Title:x\nLink:a → b [${weight}]`));assert.equal(doc.edges[0].weight,weight);process.env.PCG_FIX_WEIGHT=String(doc.edges[0].weight);}
     if(targets.length){fs.writeFileSync(file,JSON.stringify(sources.flatMap(s=>targets.map(t=>[s,t,vec[t]]))));process.env.PCG_WITNESS=file;}
     let w;try{w=(await k._executeLightMemoQueryAdmitted(query,structuredClone(opts))).warpedRiver;}finally{delete process.env.PCG_WITNESS;delete process.env.PCG_FIX_WEIGHT;}
     assert.equal(w.artifactSig,expected);assert.equal(w.diagnostics.tagRouting.used,'warped_ags');assert.equal(w.parameters.parsedConfig.differentiaMixingCap,0.5);
     const rows=w.candidateDiagnostics.map(x=>[x.id,x.rank,x.score,x.topologyV3.genusGate]);assert.equal(rows.length,30);
     const route=w.parameters.selectedChartSourceTargetOmegaAngle;stats[key]={rows,route};if(key==='repeat'||key==='w0')assert.deepEqual(stats.none,stats[key]);
     if(weighted){
      const prev=JSON.parse(fs.readFileSync(path.join(base,override?'run-ZTnAnW':'run-FmGrQD','wstats.json')));
      if(key==='car'||key==='none')assert.deepEqual(stats[key],prev[key]);
      if(targets.length&&key!=='w0')assert.equal(w.candidateDiagnostics.filter(x=>x.topologyV3.fixWitnesses?.length).length,2);
      assert.deepEqual(route,stats.none.route);
      for(const [id,,score] of rows)if(![10460,11124].includes(id))assert.equal(score,stats.none.rows.find(x=>x[0]===id)[2]);
     }
     console.log('W',rf,key,JSON.stringify(route?.slice(0,2)),[10460,11124,11129,11220].map(id=>{const x=rows.find(y=>y[0]===id);return x?`${x[1]}:${x[2].toFixed(6)}:${x[3]?.toFixed(4)}`:'-'}).join(' '));
    }
    fs.writeFileSync(path.join(dir,'wstats.json'),JSON.stringify(stats));return;
   }
   if(eventProbe){
    const dst=require(base+'/q8.json');assert.equal(dst.input_sha256,hash('尊界踏板洗地公关'));assert.equal(dst.response_model,q.response_model);assert.equal(dst.embedding.length,3072);assert.ok(dst.embedding.every(Number.isFinite));
    let ref,pool;const results={};
    for(const label of ['base','source','target','both','0.25','0.75','1','repeat']){
     const spec=path.join(dir,'event.json');
     if(!['base','repeat'].includes(label)){
      fs.writeFileSync(spec,JSON.stringify([40770,39492,label==='target'?[]:q.embedding,label==='source'?[]:dst.embedding,Number(label)||0]));process.env.PCG_EVENT=spec;
     }
     let w;try{w=(await k._executeLightMemoQueryAdmitted(query,structuredClone(opts))).warpedRiver;}finally{delete process.env.PCG_EVENT;}
     assert.equal(w.artifactSig,expected);assert.equal(w.diagnostics.tagRouting.used,'warped_ags');const p=w.parameters,route=p.selectedChartSourceTargetOmegaAngle;
     assert.deepEqual(route.slice(0,2),[40770,39492]);assert.equal(route[2],Number(label)||0.42488759258163816);
     const rows=w.results.map((x,j)=>[x.id,j+1,x.score]);assert.equal(rows.length,30);assert.ok(rows.every(x=>Number.isFinite(x[2])));
     const ids=rows.map(x=>x[0]).sort();pool??=ids;assert.deepEqual(ids,pool);const digest=hash(JSON.stringify([route,rows]));ref??=digest;if(label==='repeat')assert.equal(ref,digest);
     results[label]={route,rows,digest};console.log('EVENT',label,digest.slice(0,12),(p.selectedChartDeflectionRad*180/Math.PI).toFixed(2),[11124,11129,10460,11220].map(id=>{const x=rows.find(y=>y[0]===id);return x[1]+':'+x[2].toFixed(6)}).join(' '));
    }
    fs.writeFileSync(path.join(dir,'events.json'),JSON.stringify(results));return;
   }
   let digest;
   for(let j=0;j<2;j++){
    const out=await k._executeLightMemoQueryAdmitted(query,structuredClone(opts)),w=out.warpedRiver;
    assert.equal(w.artifactSig,expected);assert.equal(w.diagnostics.tagRouting.used,'warped_ags');if(!opts.abMode)w.candidateDiagnostics=w.results;
    assert.equal(w.candidateDiagnostics.length,30);
    const route=w.parameters.selectedChartSourceTargetOmegaAngle, rows=w.candidateDiagnostics.map((x,index)=>[x.id,index+1,x.score]);
    assert.ok(rows.every(([id,,s])=>Number.isSafeInteger(id)&&Number.isFinite(s)));
    const d=hash(JSON.stringify([route,rows]));digest??=d;assert.equal(d,digest);
    if(!j){fs.writeFileSync(path.join(dir,`rf-${i+1}.json`),JSON.stringify(w));console.log('RF',rf,i+1,d.slice(0,12),JSON.stringify(route),[10460,11129,10640,11220,4693,11203,9002,9889,3698,12916].map(id=>rows.find(r=>r[0]===id)?.[1]??'-').join('/'));}
   }
  });continue;
 }
 const freeze=process.argv.includes('--freeze');
 const handles=new Map(),prepare=k.prepareUnifiedMemoObservation.bind(k);
 const old=k.prepareUnifiedMemoObservation;
 if(freeze)k.prepareUnifiedMemoObservation=async(...args)=>{const a=await prepare(...args),mode=args[1].tagRoutingMode;assert.ok(a.observationHandle);if(handles.has(mode))assert.equal(handles.get(mode),a.observationHandle);handles.set(mode,a.observationHandle);return a};
 const scope=freeze?fn=>k.withMemoObservationScope(fn):fn=>fn();
 try{await scope(async()=>{
 let ref,baseline;
 const jobs=a2?['A','Drop0','Drop1','B','T','Plus','repeat']:cov?[...'ABCDEF','repeat']:['auto','identity'];
 for(const j of (sweep?jobs:freeze?[6,0,1,2,3,4,5,7,8]:process.argv.includes('--td')?[0,2,4,6]:process.argv.includes('--factorial')?[1,2,3,4,5,6,7]:['a','b','c'])){
 if(cov){process.env.PCG_ROUTE='auto';process.env.PCG_COV=j==='repeat'?'A':j;}else if(sweep)process.env.PCG_ROUTE=j==='repeat'?'auto':j;
 const mask=sweep||j===8?6:typeof j==='number'?j:0;
 opts.topology={topologyBonusCap:mask&4?0.08:0,differentiaMixingCap:mask&2?0.5:0,fieldResonanceCap:mask&1?0:0.03};
 const start=performance.now(),out=await k._executeLightMemoQueryAdmitted(query,opts);
 const pair=[out.river,out.warpedRiver];for(const a of pair){for(const [key,val] of Object.entries(opts.topology))assert.equal(a.parameters.parsedConfig[key],val,key);assert.equal(a.candidateDiagnostics.length,30);if(cov)for(const x of a.candidateDiagnostics)for(const key of ['fieldScore','fieldSupport','transportedQueryScore'])assert.ok(Number.isFinite(x.topologyV3[key]),key);}
 const digest=hash(JSON.stringify(pair.map(a=>[a.candidateDiagnostics,a.parameters.selectedChartSourceTargetOmegaAngle,a.results.map(x=>[x.id,x.score])])));
 if(sweep){
 const invariant=JSON.stringify(pair.map(a=>[a.parameters.wormholeGate,cov?a.parameters.selectedChartSourceTargetOmegaAngle:null,a.candidateDiagnostics.map(x=>[x.id,x.topologyV3.fieldScore,x.topologyV3.fieldSupport,cov ? x.topologyV3.transportedQueryScore : null]).sort()]));baseline??=invariant;assert.equal(invariant,baseline);
 if(cov){if(j==='A')ref=digest;const focus=[[10460,11129,11220,4693,11203],[9002],[9889,8094],[3698],[12916,12917]][i];console.log('cov',i+1,j,...pair.map(a=>focus.map(id=>{const r=a.candidateDiagnostics.find(x=>x.id===id);return r?`${r.rank}/${r.topologyV3.genusGate?.toFixed(3)??'NA'}`:'-'}).join(',')));}
 if(j==='auto'){ref=digest;jobs.push(...new Set(pair.flatMap(a=>a.parameters.wormholeGate.filter(e=>e.routeOmega>0).map(e=>e.sourceId+':'+e.targetId))),'repeat');}
 if(j==='repeat')assert.equal(ref,digest);
 if(j==='identity')assert.ok(pair.every(a=>!a.parameters.selectedChartSourceTargetOmegaAngle));
 }else if(freeze?mask===6:!mask){ref??=digest;assert.equal(digest,ref);}
 if(freeze){assert.equal(new Set(handles.values()).size,2);out.handleHashes=Array.from(handles.values(),hash);}
 console.log(i+1,j,Math.round(performance.now()-start),out.diagnostics.scope?.afterMaidChunks,digest.slice(0,10),pair[1].results.map(x=>x.id).join(','),pair[1].results[0].score);
 fs.writeFileSync(path.join(dir,`${i+1}-${String(j).replace(':','_')}.json`),JSON.stringify(out));
 }
 });}finally{k.prepareUnifiedMemoObservation=old;}
 }
}
main().then(()=>process.exit(0),e=>{console.error(e);process.exit(1)});