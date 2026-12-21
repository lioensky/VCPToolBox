"""Compare default-feature identityOnly against the archived two-pass C experiment."""
import gzip, json, sqlite3, sys
from pathlib import Path

root = Path('H:/VCP/rm-pcg4a-01')
old, new = root/'run-bCdUSr', root/sys.argv[1]

def read(p, i, mask):
    return json.loads((p/f'{i}-{mask}.json').read_bytes())['warpedRiver']

def asset(p):
    sig = read(p, 1, 6)['artifactSig']
    db = sqlite3.connect((p/'knowledge_base.sqlite').as_uri()+'?mode=ro', uri=True)
    try:
        blob, = db.execute("SELECT payload FROM rivermemo_artifacts WHERE artifact_sig=? AND status='ready'", (sig,)).fetchone()
        return sig, json.loads(gzip.decompress(blob))
    finally:
        db.close()

def snapshot(r):
    rows = r['candidateDiagnostics']
    assert len(rows) == len({x['id'] for x in rows}) == 30
    return (r['parameters']['selectedChartSourceTargetOmegaAngle'], [(x['id'], x['rank'], x['topologyV3']['finalScore']) for x in rows], [(x['id'],x['score']) for x in r['results']])

s0,a = asset(old)
s1,b = asset(new)
assert s0 != s1 and a['artifact']['effectiveConfig']['pcg4aArm'] == 'C'
cfg = b['artifact']['effectiveConfig']
assert 'pcg4aArm' not in cfg and cfg['orderedCooccurrence']['semanticGainMode'] == 'identityOnly'
for k in ('nodeIds','targetIndices','rowOffsets','weights'):
    assert a['sharedTransport'][k] == b['sharedTransport'][k], k
assert a['wormholeView'] == b['wormholeView'] and len(b['wormholeView']) == 10868
print('CSR and holes identical', s0[:12], s1[:12])
checks = 0
for i in range(1,6):
    for mask in range(8):
        x,y = read(old,i,mask),read(new,i,mask)
        assert x['artifactSig']==s0 and y['artifactSig']==s1
        assert snapshot(x)==snapshot(y), (i,mask)
        checks += 1
    assert snapshot(read(new,i,6))==snapshot(read(new,i,8)), i
print('warpedRiver matches:',checks,'repeat: 5')
