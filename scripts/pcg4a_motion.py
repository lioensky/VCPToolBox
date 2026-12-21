import json,sqlite3,numpy as np
from pathlib import Path
root=Path('H:/VCP/rm-pcg4a-01');db=sqlite3.connect((root/'freeze.sqlite').as_uri()+'?mode=ro',uri=True)
def unit(x):return x/np.linalg.norm(x)
def vec(i,table='tags'):return unit(np.frombuffer(db.execute(f'select vector from {table} where id=?',(i,)).fetchone()[0],'<f4').astype(float))
for folder in ['run-hy1e1q','run-eoIvu3']:
 for p in sorted((root/folder).glob('*-auto.json')):
  i=int(p.name[0]);q=unit(np.array(json.loads((root/f'q{6 if i==5 else i}.json').read_bytes())['embedding'],np.float32).astype(float));doc=json.loads(p.read_bytes());identity=json.loads(p.with_name(f'{i}-identity.json').read_bytes())
  for track in ['warpedRiver','river']:
   r=doc[track];a,b,_,theta=r['parameters']['selectedChartSourceTargetOmegaAngle'];axes=[]
   def strip(x):
    for _ in range(2):
     for u in axes:x=x-u*(u@x)
    return unit(x)
   for j in sorted(n['id'] for n in r['queryRiverGraph']['nodes'] if n['hop']==0 and n['sourceType'] in ('core','lexical_seed') and n['id']!=a):axes.append(strip(vec(j)))
   x=strip(vec(a));axes.append(x);z=strip(vec(b));h=(q@x)*x+(q@z)*z;v=(q@x)*z-(q@z)*x
   rows=sorted(r['candidateDiagnostics'],key=lambda t:t['id']);ids=[t['id'] for t in rows];C=np.stack([vec(j,'chunks') for j in ids]);t=C@q;H=C@h;V=C@v
   def score(u):return t+H*(np.cos(u)-1)+V*np.sin(u)
   y=score(theta);rho=1+(h@h)*(np.cos(theta)-1);g=lambda k:np.array([t['topologyV3'][k] or 0 for t in rows]);err=max(abs(y-g('transportedQueryScore')));assert err<1e-6,(p,track,err);assert max(abs(t-np.array([j['topologyV3']['transportedQueryScore'] for j in sorted(identity[track]['candidateDiagnostics'],key=lambda t:t['id'])])))<1e-6
   avg=t+H*(np.sin(theta)/theta-1)+V*(1-np.cos(theta))/theta
   scores=[t,y,y-t,y-rho*t,g('differentiaScore')*g('genusGate'),avg,V,g('finalScore')];assert len(ids)==30
   if track=='warpedRiver':
    print(i,b,'angle',round(theta,3),round(np.arccos(rho),3),'err',round(err,9))
    for j in [[10460,11129,11220,4693,11203],[8094,7343,9002],[9889,8094,7343],[3698,12070],[12916,12917,4898]][i-1]:
     if j in ids:print(j,[int(1+sum(s>s[ids.index(j)])) if np.ptp(s)>1e-10 else '-' for s in scores])