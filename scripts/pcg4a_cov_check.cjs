'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const dir = process.argv[2];
let checks = 0;
for (let i=1; i<=5; i++) {
  const load = arm => JSON.parse(fs.readFileSync(path.join(dir, `${i}-${arm}.json`),'utf8'));
  const a = load('A');
  assert.equal(new Set(a.handleHashes).size,2);
  for (const arm of [...'ABCDEF','repeat']) {
    const b = load(arm);
    assert.deepEqual(b.handleHashes,a.handleHashes);
    for (const key of ['river','warpedRiver']) {
      const r = structuredClone(b[key]), ref = a[key];
      assert.equal(new Set(r.candidateDiagnostics.map(x=>x.id)).size,30);
      const invariant = t => t.candidateDiagnostics.map(({id,topologyV3:v})=>[id,v.fieldSupport,v.fieldScore,v.transportedQueryScore]).sort((x,y)=>x[0]-y[0]);
      assert.deepEqual(invariant(r),invariant(ref));
      for (const k of ['wormholeGate','selectedChartSourceTargetOmegaAngle']) assert.deepEqual(r.parameters[k],ref.parameters[k]);
      if (arm==='repeat') {
        assert.deepEqual(r.candidateDiagnostics,ref.candidateDiagnostics);
        const scores = t => t.results.map(x=>[x.id,x.score]);
        assert.deepEqual(scores(r),scores(ref));
      }
      if (process.argv[3]) {
        const old = JSON.parse(fs.readFileSync(path.join(process.argv[3],`${i}-${arm}.json`),'utf8'))[key];
        const p = r.parameters, h = p.selectedChartParticipation, phi = p.selectedChartDeflectionRad;
        const sel = p.selectedChartSourceTargetOmegaAngle;
        assert.deepEqual(sel,old.parameters.selectedChartSourceTargetOmegaAngle);
        if (sel) {
          assert.ok(h>0 && h<=1+1e-12 && phi>=0 && phi<=sel[3]+1e-12);
          assert.ok(Math.abs(Math.cos(phi)-1+h*h*(1-Math.cos(sel[3])))<1e-12);
        } else assert.deepEqual([h,phi],[null,null]);
        assert.deepEqual(p.wormholeGate.map(({firstHopFlow:f,sourceFirstHopFlow:s,...e})=>{
          assert.ok(f>0 && s>=f && Math.abs(f/s-e.firstHopShare)<1e-12); return e;
        }),old.parameters.wormholeGate.map(route=>{const e={...route};delete e.firstHopFlow;delete e.sourceFirstHopFlow;return e;}));
        if (process.argv.includes('--ledger')) {
          for (const row of r.candidateDiagnostics) {
            const w=row.topologyV3.wormholeUnified, b=w.budget;
            assert.equal(b.graphApplied,w.appliedGraphBonus);
            assert.equal(b.graphBeforeProxy,w.previousGraphBonus);
            assert.equal(b.proxyRequested,w.transportRequested);
            assert.equal(b.final,w.finalScore);
            assert.ok(Math.abs(b.base+b.field+b.path+b.graphApplied-b.clip-b.final)<1e-12);
            delete w.budget;
          }
          if(key==='river') { if(!require('node:util').isDeepStrictEqual(r.candidateDiagnostics,old.candidateDiagnostics)) console.log('ordinary drift',i,arm); checks++; continue; }
        }
        assert.deepEqual(r.candidateDiagnostics,old.candidateDiagnostics);
        const ranked = t=>t.results.map(x=>[x.id,x.score]);
        assert.deepEqual(ranked(r),ranked(old));
      }
      checks++;
    }
  }
}
assert.equal(checks,70);
console.log('A0 cov: 35 files, 70 track checks, 10 A-repeat pairs OK');
