import numpy as np,json,sqlite3,gzip,sys
from pathlib import Path
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
root=Path(sys.argv[1]).resolve(); db=sqlite3.connect((root.parent/'freeze.sqlite').as_uri()+'?mode=ro',uri=True)
a=json.loads(gzip.decompress(db.execute("select payload from rivermemo_artifacts where artifact_sig like '9ee1d79f58%' and status='ready'").fetchone()[0]))
x=a['sharedTransport']; ix={v:k for k,v in enumerate(x['nodeIds'])}; n=len(ix); P=csr_matrix((x['weights'],x['targetIndices'],x['rowOffsets']),shape=(n,n))/.95
nc,L=connected_components(P);z=np.load(root/'scale-v1.npz');assert np.array_equal(z['ids'],x['nodeIds']);Y=z['fields'];S=Y[0];beta=z['beta'][7]
files={}
for f,t in db.execute('select file_id,tag_id from file_tags'):
 if t in ix:files.setdefault(f,set()).add(ix[t])
assert all(len(set(L[list(v)]))==1 for v in files.values());cnt=np.bincount([L[next(iter(v))] for v in files.values()],minlength=nc);print('components singleFile mainNodes mainFiles mappedFiles',nc,sum(cnt==1),max(np.bincount(L)),cnt[np.bincount(L).argmax()],len(files))
links=json.loads((root/'bridges-r50.json').read_text()); rng=np.random.default_rng(1329)
for k in range(1,10,2):
 src=np.flatnonzero(S[:,k]); dest=np.array([[ix[j] for j in links[str(x['nodeIds'][u])]] for u in src]);assert dest.shape==(len(src),16)
 focus=[[10460,11220],[8094,7343],[9889,7343],[3698,12070],[12916,12917,4896]][k//2];tags=[list(files[db.execute('select file_id from chunks where id=?',(i,)).fetchone()[0]]) for i in focus]; dark=~np.isin(L,L[src]);print(focus,'cross',np.mean(L[dest]!=L[src,None]),'dark',np.mean(dark[dest]))
 def solve(ds,eps):
  G=csr_matrix((np.full(ds.size,1/16),(np.repeat(src,16),ds.ravel())),shape=P.shape); M=(P+csr_matrix((np.full(len(src),eps),(src,src)),shape=P.shape)@(G-P)).T.tocsr();y=S[:,k]
  for _ in range(48):y=(1-beta)*S[:,k]+beta*(M@y)
  assert abs(y.sum()-1)<1e-10
  if not eps:assert np.max(abs(y-Y[7,:,k]))<1e-10
  return np.array([y[dark].sum()]+[y[t].sum() for t in tags])*100
 for e in [0,.1,.5]:print(e,solve(dest,e).round(6))
 print('shuffle',solve(rng.permutation(dest.ravel()).reshape(dest.shape),.1).round(6))
