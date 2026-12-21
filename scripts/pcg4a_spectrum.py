import json,sys,numpy as np
from pathlib import Path
for folder in sys.argv[1:]:
 p=Path(folder)
 for file in sorted(p.glob('*-auto.json')):
  i=int(file.name.split('-')[0]); target,peer=[(10460,11220),(8094,7343),(9889,7343),(3698,12070),(12916,4898)][i-1]
  for track in ['warpedRiver','river']:
   def load(key):return json.loads((p/f'{i}-{key}.json').read_bytes())
   a=load('auto'); r=a[track]; ids=sorted(x['id'] for x in r['candidateDiagnostics']); assert len(set(ids))==30
   if target not in ids or peer not in ids: print('missing',track,i);continue
   t,c=map(ids.index,(target,peer));gate=r['parameters']['wormholeGate']
   def read(k):
    f=load(k);q=f[track];assert a['handleHashes']==f['handleHashes'] and q['parameters']['wormholeGate']==gate
    rows=sorted(q['candidateDiagnostics'],key=lambda x:x['id']);assert [x['id'] for x in rows]==ids
    sel=q['parameters']['selectedChartSourceTargetOmegaAngle'];return sel,np.array([[x['topologyV3'][key] for x in rows] for key in ['transportedQueryScore','finalScore','fieldResonanceBonus','graphBonus','pathBonus']])
   sel,b=read('identity');assert not sel
   auto,y=read('auto');assert np.array_equal(y,read('repeat')[1]);xs=[];ws=[];names=[]
   for e in gate:
    if e['routeOmega']<=0:continue
    key=(e['sourceId'],e['targetId']); s,x=read('%s_%s'%key)
    if not s:print('rejected',key);continue
    assert tuple(s[:2])==key and s[2]==e['routeOmega'];xs.append(x);ws.append(s[2]);names.append(key[1])
   if not xs:continue
   assert np.array_equal(xs[np.argmax(ws)],y)
   gap=lambda x:x[...,t]-x[...,c]
   rank=lambda x:1+int((x>x[t]).sum())
   avg=np.mean(xs,axis=0);weighted=np.average(xs,axis=0,weights=ws)
   print(i,track,names,'T/F ranks id,auto,avg,w,id+avg',[(rank(x[0]),rank(x[1])) for x in (b,y,avg,weighted,np.mean([b,*xs],axis=0))])
   if track=='warpedRiver':
    print('gap x1e4 id, routes, w',np.round(1e4*np.array([gap(x)[:2] for x in [b,*xs,weighted]])).astype(int).tolist())
    for x in xs:
     d=x[0]-b[0];print('delta x1e4 target,peer,mean,centered rank',np.round(1e4*np.array([d[t],d[c],d.mean()])).astype(int),rank(d))
    print('auto gap T,F,field,graph,path',np.round(1e4*gap(y)).astype(int))