import numpy as np,json,sqlite3,gzip,sys
from pathlib import Path
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.special import rel_entr
r=Path(sys.argv[1]).resolve()
db=sqlite3.connect((r.parent/'freeze.sqlite').as_uri()+'?mode=ro',uri=True)
a=json.loads(gzip.decompress(db.execute("select payload from rivermemo_artifacts where artifact_sig like '9ee1d79f58%' and status='ready'").fetchone()[0]))
x=a['sharedTransport']; ids=x['nodeIds']; n=len(ids); ix=dict(zip(ids,range(n)))
P=csr_matrix((x['weights'],x['targetIndices'],x['rowOffsets']),shape=(n,n))/.95
nc,L=connected_components(P); z=np.load(r/'scale-v1.npz');assert np.array_equal(z['ids'],ids) and z['beta'][0]==0
Y=z['fields']; assert np.max(abs(P.sum(1)-1))<1e-11
for m in [3,7]:
 b=z['beta'][m]; bg=np.ones(n)/n
 for _ in range(60):bg=(1-b)/n+b*(P.T@bg)
 assert bg.min()>0 and abs(bg.sum()-1)<1e-12
 mass=lambda y:np.bincount(L,y,minlength=nc)
 for k,(i,track,_) in enumerate(z['meta']):
  doc=json.loads((r/f'{i}-6.json').read_bytes())[track];assert doc['artifactSig']==a['artifact']['artifactSig']
  s=Y[0,:,k]; y=Y[m,:,k];assert np.linalg.norm(y-(1-b)*s-b*(P.T@y),1)<1e-10
  assert max(abs(mass(y)-mass(s)))<1e-10
  lift=rel_entr(y,bg); expected=bg*(mass(y)/mass(bg))[L]; cond=rel_entr(y,expected)
  assert abs(lift.sum()-cond.sum()-rel_entr(mass(y),mass(bg)).sum())<1e-10
  rows={}
  for c in doc['candidateDiagnostics']:
   t=[ix[j] for j, in db.execute('select tag_id from file_tags where file_id=? order by position,tag_id',(c['fileId'],)) if j in ix]; assert len(set(t))==len(t)
   flow=lambda tags:sum(y[u]*P[u,v] for u,v in zip(tags,tags[1:]))
   rows[c['id']]=[y[t].sum(),lift[t].sum(),cond[t].sum(),(y[t]-s[t]).sum(),flow(t),flow(t[::-1])]
  assert len(rows)==30
  if track!='warpedRiver':continue
  pool=np.array(list(rows.values()));print(i,round(b,4),'KL total/within',round(lift.sum(),3),round(cond.sum(),3))
  for j in [[10460,11220],[9002,7343,8094],[9889,7343],[3698,12070],[12916,12917,4896]][int(i)-1]:
   v=np.array(rows[j]);lo=1+(pool>v+1e-12).sum(0);hi=(pool>=v-1e-12).sum(0)
   print(j,' '.join(str(l) if l==h else f'{l}-{h}' for l,h in zip(lo,hi)),np.round(v,5))
