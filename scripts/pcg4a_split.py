import json,sys,pathlib
root=pathlib.Path(sys.argv[1]); peak=0; binds=0
for i,focus in enumerate([[10460,11220,4693],[8094,7343],[8094,9889,7343],[3698,12070],[12916,12917]],1):
 raw=[json.loads((root/f'{i}-{m}.json').read_text(encoding='utf8')) for m in range(9)]
 assert all(a['handleHashes']==raw[0]['handleHashes'] for a in raw)
 for track in ['river','warpedRiver']:
  aa=[a[track] for a in raw]; rows=[{x['id']:x['topologyV3'] for x in a['candidateDiagnostics']} for a in aa]
  assert all(len(r)==30 and r.keys()==rows[0].keys() for r in rows)
  assert all(a['parameters']['selectedChartSourceTargetOmegaAngle']==aa[0]['parameters']['selectedChartSourceTargetOmegaAngle'] for a in aa)
  scores={}
  for id,x in rows[6].items():
   t,d,g,f,s=[x[k] or 0 for k in ('transportedQueryScore','differentiaScore','genusGate','fieldScore','fieldSupport')]
   w=.5*aa[6]['parameters']['queryCalibration']['differentiaConfidence'] if x['genusMissingParentId'] is None else 0
   q=t+w*(g*d-t); u=t+w*(d-t)
   def b(y):return min(1-y,s*min(.03,.3*max(0,f-y)))
   p=x['pathBonus'];h=x['graphBonus'];binds+=p+x['requestedGraphBonus']>.080000001
   for arm in (4,5,6,7):
    z=rows[arm][id]; trace=z['wormholeUnified']; cap=.08; budget=max(0,cap-z['pathBonus'])
    base=min(budget,z['requestedGraphBonus']); proxy=cap*trace['proxyEvidence']
    assert not trace['wormhole']['eligible'] and abs(proxy-trace['transportRequested'])<1e-12
    assert abs(base-trace['previousGraphBonus'])<1e-12
    merged=min(budget,base+proxy-base*proxy/cap)
    assert abs(merged-z['graphBonus'])<1e-12,(i,track,id,arm)
    if proxy>0 and arm==6:
     before=z['finalScore']; after=before-merged+base
     rank=lambda score:1+sum(v['finalScore']>score for j,v in rows[arm].items() if j!=id)
     print('proxy',i,track,id,trace['proxyEdge'],merged-base,rank(before),rank(after))
   def pred(m):
    y=q if m&2 else t
    return min(1,y+(0 if m&1 else b(y))+(min(.08,p+h) if m&4 else 0))
   for m,r in enumerate(rows[:8]):
    assert all(r[id][k]==x[k] for k in ('transportedQueryScore','fieldScore','fieldSupport'))
    err=abs(pred(m)-r[id]['finalScore']);peak=max(peak,err);assert err<1e-7,(i,track,id,m,err)
   scores[id]=[t,t+b(t),q,q+b(q),q+b(q)+p,q+b(q)+h,pred(6),u+b(u),q+b(t),pred(4)]
  print(i,track,{j:[1+sum(y[k]>v for y in scores.values()) for k,v in enumerate(scores[j])] for j in focus if j in scores})
print('peak',peak,'binds',binds)