import numpy as np, json, gzip, sqlite3,sys
from pathlib import Path
from scipy.sparse import csr_matrix
root=Path(sys.argv[1]); c=sqlite3.connect((root.parent/'freeze.sqlite').as_uri()+'?mode=ro',uri=True)
a=json.loads(gzip.decompress(c.execute("select payload from rivermemo_artifacts where artifact_sig like '9ee1d79f58%' and status='ready'").fetchone()[0])); x=a['sharedTransport']; ix={v:k for k,v in enumerate(x['nodeIds'])};n=len(ix)
W=csr_matrix((x['weights'],x['targetIndices'],x['rowOffsets']),shape=(n,n)).T.tocsr();assert np.max(abs(W.sum(axis=0)-.95))<1e-12
src=[]; meta=[];checks=[]
for i in range(1,6):
 f=json.loads((root/f'{i}-6.json').read_text(encoding='utf8'))
 for track,key in [('river','memoObservation'),('warpedRiver','warpedMemoObservation')]:
  r=f[track];g=r['queryRiverGraph']; assert len(g['nodes'])==g['totalNodes'] and r['artifactSig']==a['artifact']['artifactSig']
  s=np.zeros(n)
  for v in g['nodes']: s[ix[v['id']]]+=max(v['energy'],0)
  src.append(s/s.sum());checks.append(f[key]['diagnostics']['dualField']);meta.append((i,track,r['parameters']['selectedChartSourceTargetOmegaAngle'][1]))
S=np.stack(src,axis=1)
for name,alpha in [('local',.15),('transfer',.55)]:
 y=S.copy(); active=np.ones(len(src),bool)
 for step in range(1,81):
  z=(1-alpha)*S+alpha*(W@y); err=abs(z-y).sum(0);y[:,active]=z[:,active];done=active&(err<=1e-9)
  for k in np.flatnonzero(done):
   d=checks[k];assert abs(y[:,k].sum()-d[name+'Mass'])<1e-11 and abs(err[k]-d[name+'Residual'])<1e-12,(name,k,step,err[k],d[name+'Residual'])
  active &= ~done
  if not active.any():break
 assert not active.any(); print(name,'verified',step)
b=np.array([0,.05/1.05,.1/1.1,.1425,.2,1/3,.75/1.75,.5225,.6,2/3,.75,5/6,8/9]); P=W/.95
Y=np.zeros((len(b),*S.shape));v=S.copy()
for j in range(240):
 Y+=((1-b)*b**j)[:,None,None]*v;v=P@v
assert np.max(abs(Y.sum(axis=1)-1))<1e-10
for k,m in enumerate(meta):
 y=Y[:,:,k]; mask=S[:,k]>0; t=y[:,ix[m[2]]];print(*m,'target%',np.round(100*t[[0,3,7,10,12]],3),'outside%',np.round(100*y[:,~mask].sum(1)[[3,7,10,12]],2))
np.savez_compressed(root/'scale-v1.npz',beta=b,fields=Y,ids=x['nodeIds'],meta=meta)