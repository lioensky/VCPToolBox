import json, pathlib, numpy as np
root=pathlib.Path('H:/VCP/rm-pcg4a-01')
def read(i,m,track):
 d='zwrlNB' if i==5 else '16vudW' if not m else 'aSv4gU' if i<=2 else 'nj08D3'
 p=root/('run-'+d)/f'{i}-{m if m or i==5 else "a"}.json'
 return json.loads(p.read_text(encoding='utf8'))[track]
def z(x): return (x-x.mean())/max(1e-10,x.std())
for i,focus in enumerate([[10460,11129,11220,4693,11203],[8094,7343],[8094,7343],[3698,12070],[12916,12917,4896,4898]],1):
 for track in ['warpedRiver','river']:
  data=[read(i,m,track) for m in [0,2,4,6]]
  assert len({str(a['parameters']['selectedChartSourceTargetOmegaAngle']) for a in data})==1
  rows=[sorted(a['candidateDiagnostics'],key=lambda r:r['id']) for a in data]
  ids=[r['id'] for r in rows[0]];assert len(set(ids))==30 and all([r['id'] for r in b]==ids for b in rows)
  def v(j,k):return np.array([r['topologyV3'][k] or 0. for r in rows[j]])
  T,D,G,F,S=[v(1,k) for k in ['transportedQueryScore','differentiaScore','genusGate','fieldScore','fieldSupport']]
  m=.5*data[1]['parameters']['queryCalibration']['differentiaConfidence']*np.array([r['topologyV3']['genusMissingParentId'] is None for r in rows[1]])
  def B(q):return np.minimum(1-q,S*np.clip(.3*(F-q),0,.03))
  Q=T+m*(G*D-T); U=T+m*(D-T); H=v(3,'graphBonus')+v(3,'pathBonus')+v(3,'anchorBonus')
  for j,q in enumerate([T,Q,T,Q]):
   if any(not np.allclose(v(j,key),v(1,key),atol=1e-9,rtol=0) for key in ['fieldScore','fieldSupport','transportedQueryScore']):
    print('DRIFT',i,track,j);assert j==2;continue
   err=np.max(abs(q+B(q)+(H if j>=2 else 0)-v(j,'finalScore')));assert err<1e-7,(i,track,j,err)
  Z=np.clip(T+m*(T.mean()+T.std()*z(G*D)-T),0,1)
  arms=[T+B(T),Q+B(Q),Q+B(T),U+B(U),Z+B(Z),Q+B(Q)+H,Q+B(T)+H]
  X=np.stack([np.ones(30),T,Q-T,B(Q)],axis=1);res=H-X@np.linalg.lstsq(X,H,rcond=None)[0]
  print(i,track,round(np.linalg.norm(res)/max(1e-10,np.linalg.norm(H-H.mean())),3),{x:[int(1+(a>a[ids.index(x)]).sum()) for a in arms] for x in focus if x in ids})
