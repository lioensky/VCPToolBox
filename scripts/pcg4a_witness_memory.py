"""Windows / psutil. Pass the exact cargo test --lib --no-run executable."""
import os, sys, tempfile, subprocess as sp, psutil
from pathlib import Path

exe = Path(sys.argv[1]).resolve(strict=True)
cmd = [str(exe), '--ignored', '--nocapture', '--exact', 'riverfix::candidate::tests::dual_witness_memory']
for n in (1000, 5000, 10921):
    for shared in (False, True):
        with tempfile.TemporaryDirectory(dir='H:/VCP/rm-pcg4a-01') as d:
            env = {k:v for k,v in os.environ.items() if not k.startswith('RF_MEM_')}
            env.update(RF_MEM_N=str(n), RF_MEM_DIR=d)
            if shared:
                env['RF_MEM_SHARE'] = '1'
            prep = sp.run(cmd, env=dict(env, RF_MEM_PREP='1'), check=True, capture_output=True, timeout=60)
            if b'1 passed' not in prep.stdout:
                raise RuntimeError('memory probe not selected')
            with sp.Popen(cmd, env=env, stdout=sp.PIPE, stderr=sp.DEVNULL) as p:
                proc = psutil.Process(p.pid)
                stats = []
                for line in p.stdout:
                    if line.strip() in (b'before 0', b'before 1', b'held'):
                        m = proc.memory_info()
                        stats.append([round(x/1048576,2) for x in (m.rss,m.peak_wset,m.private)])
                if p.wait()!=0 or len(stats)!=3:
                    raise RuntimeError((n,shared,stats))
                print(n,shared,stats,flush=True)
