import sys,json,sqlite3,gzip,pathlib
root=pathlib.Path('H:/VCP/rm-pcg4a-01'); holes={}; pools={}
assert len(sys.argv)==5
for arm,run in zip('ABCD',sys.argv[1:]):
 p=root/run
 with sqlite3.connect((p/'knowledge_base.sqlite').as_uri()+'?mode=ro',uri=True) as db:
  for i,c in enumerate([10460,8094,9889,3698,12916],1):
   def get(m):return json.loads((p/f'{i}-{m}.json').read_bytes())['warpedRiver']
   a=get(6);sig=a['artifactSig'];r=a['parameters']['selectedChartSourceTargetOmegaAngle']
   if i==1:
    h=holes[arm]=set(json.loads(gzip.decompress(db.execute('select payload from rivermemo_artifacts where artifact_sig=?',(sig,)).fetchone()[0]))['wormholeView']);print(arm,sig[:10],len(h))
   ranks=[]
   for m in [1,0,6]:
    b=get(m); rows=b['candidateDiagnostics'];ids={x['id'] for x in rows};assert ids==pools.setdefault(i,ids) and len(ids)==30 and b['artifactSig']==sig
    ranks.append(next(x['rank'] for x in rows if x['id']==c))
   print(i,r[:2] if r else '-',round(a['omega']['omega'],4),ranks)
assert holes['A']==holes['C'] and holes['B']==holes['D']
print('lost,new',len(holes['A']-holes['B']),len(holes['B']-holes['A']))