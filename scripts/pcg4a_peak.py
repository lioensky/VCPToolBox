import numpy as np, json, gzip, sqlite3,sys
from pathlib import Path
from scipy.sparse import csr_matrix
root=Path(sys.argv[1]); c=sqlite3.connect((root.parent/'freeze.sqlite').as_uri()+'?mode=ro',uri=True)
a=json.loads(gzip.decompress(c.execute("select payload from rivermemo_artifacts where artifact_sig like '9ee1d79f58%' and status='ready'").fetchone()[0])); x=a['sharedTransport']; ix={v:k for k,v in enumerate(x['nodeIds'])};n=len(ix)
P=csr_matrix((x['weights'],x['targetIndices'],x['rowOffsets']),shape=(n,n))/.95
z=np.load(root/'scale-v1.npz'); assert np.array_equal(z['ids'],x['nodeIds']); Y=z['fields']; S=Y[0];assert z['beta'][0]==0
T=np.arange(0,2001)/1000;b=T/(1+T);K=(1-b[:,None])*b[:,None]**np.arange(90)
for k,(i,track,t) in enumerate(z['meta']):
 r=json.loads((root/f'{i}-6.json').read_text(encoding='utf8'))[track];u,v=r['parameters']['selectedChartSourceTargetOmegaAngle'][:2]; assert v==int(t); U,V=ix[u],ix[v]
 def curve(M):
  assert np.max(abs(M.sum(axis=1)-1))<1e-12
  y=S[:,k]; h=[]; A=M.T.tocsr()
  for _ in range(90):h.append(y[V]);y=A@y
  return K@h
 def cut():
  M=P.copy(); M[V,U]=0; sm=M[V].sum(); assert sm>0; M.data[M.indptr[V]:M.indptr[V+1]]/=sm;return M
 old=curve(P); new=curve(cut());assert abs(old[750]-Y[6,V,k])<1e-10
 print(i,track,u,v,'peak ms',old.argmax(),new.argmax(),'peak %',round(old.max()*100,5),round(new.max()*100,5),'delta@1.094 pp',round(100*(new[1094]-old[1094]),5))
 if track=='warpedRiver':
  for cid in [[10460,11220],[7343,8094],[9889,7343],[3698,12070],[12916,12917,4896]][int(i)-1]:
   tags={ix[j] for j, in c.execute('select tag_id from file_tags where file_id=(select file_id from chunks where id=?)',(cid,)) if j in ix}; print(cid,len(tags),np.round(Y[[0,3,6,7,10,12],:,k][:,list(tags)].sum(1)*100,3))
