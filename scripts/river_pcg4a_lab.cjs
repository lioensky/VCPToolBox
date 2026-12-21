'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const cov=process.argv.includes('--cov'),arm=process.env.PCG_ARM, sweep=cov||process.argv.includes('--routes');
if(sweep)assert.ok(arm&&process.argv.includes('--freeze'));
if(arm){assert.match(arm,/^[ABCD]$/);const mod=require.resolve('../rust-vexus-lite/vexus-lite.win32-x64-msvc.node');const exp=require.resolve('H:/VCP/rm-pcg4a-01/'+(cov?'cov':sweep?'route':'exp')+'.node');require(exp);require.cache[mod]=require.cache[exp];console.log(arm,crypto.createHash('sha256').update(fs.readFileSync(exp)).digest('hex'));}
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
 if(arm==='C'||arm==='D')frozen.effectiveConfig.pcg4aArm=arm;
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
 if(noBell||arm==='C'||arm==='D'){const a=await t.rebuildMemoArtifact(db,JSON.stringify({modelSig:k.tagMemoEngine.modelSig,effectiveConfig:frozen.effectiveConfig}));assert.ok(a.success&&a.persisted&&a.resident);expected=a.artifactSig;assert.notEqual(expected,frozen.artifactSig);console.log('rebuilt',expected);}
 console.log('config',k._computeNativeMemoConfigHash(k._buildNativeMemoEffectiveConfig()));assert.ok(await k._restoreNativeMemoControlHandles(),'no matching manifest');
 const {artifact}=k._resolveUnifiedMemoRuntime();console.log(artifact.artifactSig);assert.equal(artifact.artifactSig,expected);
 const plugin=require('../Plugin/LightMemo/LightMemo');const {buildQueryTokens}=require('../Plugin/LightMemo/queryTokens');
 for(const [i,text] of texts.entries()){
 if(process.argv[3]&&!process.argv[3].includes(String(i+1)))continue;
 const q=require(base+`/q${i===4?6:i+1}.json`);assert.equal(q.input_sha256,hash(text));assert.equal(q.embedding.length,3072);assert.ok(q.embedding.every(Number.isFinite));
 const maid=['小克','小吉','小吉','','小冰'][i],query={text,vector:Float32Array.from(q.embedding)};
 const opts={scope:{searchAll:!maid,folders:[],maid,excludedFolders:['已整理','夜伽','MusicDiary'],includeMusic:false},engineMode:'rivermemo',k:10,candidateK:30,abMode:true,warpedAb:true,useBm25:true,queryTokens:buildQueryTokens(plugin,text,true).queryTokens,coreTags:[],sourceObservationConfig:{baseTagBoost:0.5,coreBoostFactor:1.33}};
 const freeze=process.argv.includes('--freeze');
 const handles=new Map(),prepare=k.prepareUnifiedMemoObservation.bind(k);
 const old=k.prepareUnifiedMemoObservation;
 if(freeze)k.prepareUnifiedMemoObservation=async(...args)=>{const a=await prepare(...args),mode=args[1].tagRoutingMode;assert.ok(a.observationHandle);if(handles.has(mode))assert.equal(handles.get(mode),a.observationHandle);handles.set(mode,a.observationHandle);return a};
 const scope=freeze?fn=>k.withMemoObservationScope(fn):fn=>fn();
 try{await scope(async()=>{
 let ref,baseline;
 const jobs=cov?[...'ABCDEF','repeat']:['auto','identity'];
 for(const j of (sweep?jobs:freeze?[6,0,1,2,3,4,5,7,8]:process.argv.includes('--td')?[0,2,4,6]:process.argv.includes('--factorial')?[1,2,3,4,5,6,7]:['a','b','c'])){
 if(cov){process.env.PCG_ROUTE='auto';process.env.PCG_COV=j==='repeat'?'A':j;}else if(sweep)process.env.PCG_ROUTE=j==='repeat'?'auto':j;
 const mask=sweep||j===8?6:typeof j==='number'?j:0;
 opts.topology={topologyBonusCap:mask&4?0.08:0,differentiaMixingCap:mask&2?0.5:0,fieldResonanceCap:mask&1?0:0.03};
 const start=performance.now(),out=await k._executeLightMemoQueryAdmitted(query,opts);
 const pair=[out.river,out.warpedRiver];for(const a of pair){for(const [key,val] of Object.entries(opts.topology))assert.equal(a.parameters.parsedConfig[key],val,key);assert.equal(a.candidateDiagnostics.length,30);}
 const digest=hash(JSON.stringify(pair.map(a=>[a.candidateDiagnostics,a.parameters.selectedChartSourceTargetOmegaAngle,a.results.map(x=>[x.id,x.score])])));
 if(sweep){
 const invariant=JSON.stringify(pair.map(a=>[a.parameters.wormholeGate,a.candidateDiagnostics.map(x=>[x.id,x.fieldScore,x.topologyV3.fieldSupport]).sort()]));baseline??=invariant;assert.equal(invariant,baseline);
 if(cov){if(j==='A')ref=digest;const focus=[[10460,11129,11220,4693,11203],[9002],[9889,8094],[3698],[12916,12917]][i];console.log('cov',i+1,j,...pair.map(a=>focus.map(id=>{const r=a.candidateDiagnostics.find(x=>x.id===id);return r?`${r.rank}/${r.topologyV3.genusGate.toFixed(3)}`:'-'}).join(',')));}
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