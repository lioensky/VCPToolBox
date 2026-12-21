'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const [dir,baseline]=process.argv.slice(2);
const arms=['A','Drop0','Drop1','B','T','Plus','repeat'];
const load=(d,i,j)=>JSON.parse(fs.readFileSync(path.join(d,`${i}-${j}.json`),'utf8'));
const scores=r=>r.results.map(x=>[x.id,x.score]);
const rows=r=>[...r.candidateDiagnostics].sort((a,b)=>a.id-b.id);
for(const [k,ids] of [[10460,11129,11220,4693,11203],[9002],[9889,8094],[3698],[12916,12917]].entries()){
 const i=k+1,a=load(dir,i,'A'),ref=a.warpedRiver,old=load(baseline,i,'A').warpedRiver;
 assert.deepEqual(ref.candidateDiagnostics,old.candidateDiagnostics);assert.deepEqual(scores(ref),scores(old));
 const ranks=[];
 for(const arm of arms){
  const x=load(dir,i,arm),r=x.warpedRiver;
  assert.deepEqual(x.handleHashes,a.handleHashes);
  for(const key of ['queryCalibration','wormholeGate','selectedChartSourceTargetOmegaAngle'])assert.deepEqual(r.parameters[key],ref.parameters[key]);
  const invariant=t=>rows(t).map(({id,topologyV3:v})=>[id,v.differentiaScore,v.fieldScore,v.fieldSupport,v.transportedQueryScore,v.pathBonus,v.wormholeUnified.budget.graphApplied]);
  assert.deepEqual(invariant(r),invariant(ref));
  if(arm==='repeat'||!ref.parameters.queryCalibration.supersededIds.length)assert.deepEqual(r.candidateDiagnostics,ref.candidateDiagnostics);
  for(const row of rows(r)){
   const b=row.topologyV3.wormholeUnified.budget;
   assert.ok(Math.abs(b.base+b.field+b.path+b.graphApplied-b.clip-b.final)<1e-12);
  }
  ranks.push(ids.map(id=>r.candidateDiagnostics.find(x=>x.id===id).rank).join('/'));
 }
 console.log(i,ref.parameters.queryCalibration.supersededIds,ids,ranks.join(' '));
}
console.log('warpedRiver OK',arms.join(' '));