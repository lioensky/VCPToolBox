import gzip,json,sqlite3,sys,numpy as np
from pathlib import Path
from scipy.sparse import csr_matrix
root=Path(sys.argv[1]).resolve();db=sqlite3.connect((root.parent/'freeze.sqlite').as_uri()+'?mode=ro',uri=True)
a=json.loads(gzip.decompress(db.execute("select payload from rivermemo_artifacts where artifact_sig like '9ee1d79f58%' and status='ready'").fetchone()[0]));x=a['sharedTransport'];ids=x['nodeIds'];ix={i:k for k,i in enumerate(ids)};n=len(ids)
z=np.load(root/'scale-v1.npz');assert np.array_equal(ids,z['ids']);Y=z['fields'];S=Y[0];P=csr_matrix((x['weights'],x['targetIndices'],x['rowOffsets']),shape=(n,n));P.sort_indices()
A=dict(a['anchorGainView']);gain=np.array([A.get(i,1.) for i in ids]);V=np.zeros((n,3072))
for i,b in db.execute('select id,vector from tags'):
 if i in ix:V[ix[i]]=np.frombuffer(b,'<f4')
V/=np.linalg.norm(V,axis=1)[:,None]
f={}
for fid,t,pos in db.execute('select file_id,tag_id,position from file_tags order by file_id,position,tag_id'):f.setdefault(fid,[]).append((t,pos))
g=[v for v in f.values() if 2<=len(v)<=100];size=np.array(list(map(len,g)));starts=np.cumsum(size)-size;tags,pos=np.array([(ix[t],p) for v in g for t,p in v]).T
l,r=np.concatenate([np.array(np.triu_indices(m,1))+b for m,b in zip(size,starts)],axis=1);phi=.9-.4*(pos-1)/np.repeat(size-1,size);decay=np.exp(-.08*np.maximum(pos[r]-pos[l]-1,0));base=phi[l]*phi[r]
u=np.repeat(np.arange(n),np.diff(P.indptr));v=P.indices;keys=u*n+v;cs=np.empty(len(u))
for b in range(0,len(u),1024):
 sl=slice(b,b+1024);cs[sl]=np.einsum('ij,ij->i',V[u[sl]],V[v[sl]])
sem=np.where(cs<.15,.4+cs,.5+.8*np.exp(-.5*((cs-.65)/.25)**2));del V
probe=[(k,c,[ix[t] for t,p in f[db.execute('select file_id from chunks where id=?',(c,)).fetchone()[0]]]) for k,cc in enumerate([[10460,11220],[8094,7343],[9889,7343],[3698,12070],[12916,12917,4896]]) for c in cc];print([c for k,c,t in probe]);rng=np.random.default_rng(641)
def run(mode,cos=True):
 t=tags.copy()
 if mode in ('shuffle','reverse'):
  for b,m in zip(starts,size):
   h=t[b:b+m]
   if mode=='shuffle':rng.shuffle(h)
   else:h[:]=h[::-1].copy()
 i,j=t[l],t[r];w=base*(1 if mode=='flat' else decay);rev=np.clip(.35*np.minimum(gain[i],1.35),.25,.70)
 if mode=='sym':w=w*(1+rev)/2;rev=1
 M=csr_matrix((np.r_[w,w*rev],(np.r_[i,j],np.r_[j,i])),shape=P.shape);assert np.array_equal(M.indices,v) and np.array_equal(M.indptr,P.indptr)
 e=np.log1p(M.data*(1 if not cos else sem));h=e*gain[v]>=1;d=e*(1+.35*h);inflow=np.bincount(v,d,minlength=n);p=inflow[inflow>0];med=np.partition(p,len(p)//2)[len(p)//2];d*=np.clip((np.maximum(inflow[v]/(1.1*med),1e-9))**(-.3),.55,1.8);tot=np.bincount(u,d);holes=np.bincount(u,d*h);M.data=(.95-.05*(holes[u]>0))*d/tot[u]+.05*d*h/np.maximum(holes[u],1e-30)
 if mode=='real':
  err=np.max(abs(M.data-P.data));print('err',err,'holes',h.sum());assert err<1e-8
 assert np.max(abs(M.sum(1)-.95))<1e-10
 y=S[:,1::2];src=y;B=M.T.tocsr()
 for _ in range(45):y=.4775*src+.55*(B@y)
 if mode=='real':assert np.max(abs(y-Y[7,:,1::2]))<1e-10
 return np.array([100*y[t,k].sum() for k,c,t in probe])
for m in ('real','reverse','sym','flat'):print(m,np.round(run(m),5))
samples=np.stack([run('shuffle') for _ in range(int(sys.argv[2]))]);print('shuffle p10/50/90',np.round(np.percentile(samples,[10,50,90],axis=0),5))

rng=np.random.default_rng(641)
plain=np.stack([run('shuffle',False) for _ in range(len(samples))])
def ratio(y):return y[..., [0,6,8,9]]/y[..., [1,7,10,10]]
on=ratio(run('real'));off=ratio(run('original',False));print('on/off',on,off)
for ref,arr in [(on,samples),(off,plain)]:print('median/count below',np.median(ratio(arr),0),(ratio(arr)<ref).sum(0))
print('log interaction p10/50/90',np.percentile(np.log(on/ratio(samples))-np.log(off/ratio(plain)),[10,50,90],axis=0))