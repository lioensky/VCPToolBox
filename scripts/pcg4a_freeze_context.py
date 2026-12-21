"""A0: vector inventory only, NOT a passive query suite."""
import hashlib, sqlite3, tempfile, json
from pathlib import Path
from contextlib import closing
import numpy as np

src = Path(__file__).resolve().parents[1] / 'Plugin/RAGDiaryPlugin/folding_store.db'
root = Path('H:/VCP/rm-pcg4a-01')
with closing(sqlite3.connect(src.as_uri()+'?mode=ro', uri=True)) as db:
    db.execute('BEGIN')
    if db.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
        raise ValueError('source integrity')
    rows = db.execute('SELECT content_hash,vector_input_hash,created_at,vector FROM folding_entries ORDER BY content_hash').fetchall()
if not rows or any(not a or not b or not t or not v or len(v)!=12288 for a,b,t,v in rows):
    raise ValueError('invalid record')
a,b,t,v = zip(*rows)
x = np.frombuffer(b''.join(v),dtype='<f4').reshape(len(rows),3072)
n = np.linalg.norm(x.astype(float),axis=1)
if not np.isfinite(n).all() or n.min()<=0:
    raise ValueError('invalid vector')
out = Path(tempfile.mkdtemp(dir=root,prefix='context-'))/'inventory.npz'
np.savez(out,content_hash=a,input_hash=b,created_at=t,vectors=x)
with np.load(out,allow_pickle=False) as z:
    if not np.array_equal(z['vectors'],x): raise ValueError('roundtrip')
print(json.dumps(dict(path=str(out),sha256=hashlib.sha256(out.read_bytes()).hexdigest(),rows=len(rows),unique_inputs=len(set(b)),unique_vectors=len(set(v)),norm=[n.min(),n.max()],model_verified=False)))
