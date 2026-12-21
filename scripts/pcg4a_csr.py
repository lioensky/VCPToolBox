import gzip,json,sqlite3,sys
from pathlib import Path
import numpy as np
with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=ro',uri=True) as c:
    d=json.loads(gzip.decompress(c.execute("select payload from rivermemo_artifacts where artifact_sig like '9ee1d79f58%' and status='ready'").fetchone()[0]))
a=d['artifact']; assert int(a['databaseGeneration'])==1329
cfg=a['effectiveConfig']; print(cfg.get('orderedCooccurrence'),cfg.get('localField'),cfg.get('transferField'))
x=d['sharedTransport']; ids=np.array(x['nodeIds']); n=len(ids); deg=np.diff(x['rowOffsets']); i=np.repeat(np.arange(n),deg); j=np.array(x['targetIndices']); w=np.array(x['weights']); assert len(w)==640718 and np.all(w>0)
r=np.bincount(i,w,minlength=n); print('rows',n,'empty',sum(deg==0),'range',r.min(),r.max()); assert np.allclose(r,.95,atol=1e-6,rtol=0)
keys=i*n+j; order=np.argsort(keys); rev=order[np.searchsorted(keys[order],j*n+i)]; assert np.array_equal(keys[rev],j*n+i)
holes=set(d['wormholeView']); h=np.array([f'{u}:{v}' in holes for u,v in zip(ids[i],ids[j])]); assert h.sum()==len(holes)
print('directed holes',h.sum(),'asymmetric flags',sum(h!=h[rev]),'rows with holes',len(set(i[h])),'mean hole mass',w[h].sum()/n)
for u,v in [(40770,39492),(26649,26650),(28244,28245),(29031,5111),(49519,44513)]:
    k,=np.flatnonzero((ids[i]==u)&(ids[j]==v));print(u,v,'w,wrev,H,Hrev',w[k],w[rev[k]],h[k],h[rev[k]])
for alpha in (.15,.55):
    s=np.ones(n)/n; y=s.copy()
    for step in range(100):
        z=(1-alpha)*s+alpha*np.bincount(j,y[i]*w,minlength=n); err=abs(z-y).sum(); y=z
        if err<1e-11:break
    print(alpha,step+1,'mass',y.sum(),'L1',err,'top1% share',sum(np.sort(y)[-n//100:])/y.sum())
    assert abs(y.sum()-(1-alpha)/(1-.95*alpha))<1e-6
    p=y/y.sum(); y=s.copy(); beta=.95*alpha
    for _ in range(100):y=(1-beta)*s+beta*np.bincount(j,y[i]*w/.95,minlength=n)
    print('normalized equivalence L1',abs(y-p).sum())