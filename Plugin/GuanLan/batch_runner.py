# -*- coding: utf-8 -*-
"""M15 batch_screen async runner (2026-09-21). argv[1] = JSON {symbols, with_flow, with_exemption, out_path}.
Runs gm.batch_screen (single source of truth, zero logic fork) and writes result JSON to out_path."""
import sys, os, json, re
from pathlib import Path
from filelock import FileLock, Timeout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
req = json.loads(sys.argv[1])
if not isinstance(req, dict):
    raise ValueError("batch request must be an object")
root = Path(__file__).resolve().parent / "market_data"
target = Path(req["out_path"])
is_brief = "brief_context" in req
pattern = (r"batch_result_[0-9a-f]{64}\.json" if is_brief
           else r"batch_result_[0-9a-f]{10}\.json")
if (target.parent.resolve() != root.resolve()
        or not re.fullmatch(pattern, target.name)
        or target.is_symlink()):
    raise ValueError("invalid batch result destination")

batch_id = target.stem.replace("batch_result_", "", 1)
lock_path = root / f"batch_{batch_id}.lock"
lock = FileLock(str(lock_path), timeout=0)
try:
    lock.acquire()
except Timeout:
    print("[batch_runner] already running; exiting duplicate")
    sys.exit(0)

try:
    import main as gm
    from ledger_io import atomic_write_json
    from bank_provision import inputs_fingerprint

    expected = req["bank_inputs_fingerprint"]
    if inputs_fingerprint(root.parent) != expected:
        raise ValueError("bank inputs changed before batch start; rerun the request")
    if is_brief:
        from gl_brief_batch import cache_key, run_brief
        from gl_brief_screen import BatchEvidenceError
        import gl_screening
        if (not isinstance(req["brief_context"], dict)
                or cache_key(req["brief_context"]) != batch_id):
            raise ValueError("brief destination does not match request")
        try:
            r = run_brief(
                req, batch_id=batch_id, api=gm._tushare_api,
                screen=gl_screening.batch_screen,
                framework_hash=gm._generate_fv_hash, resolve_code=gm._ts_code)
        except BatchEvidenceError as exc:
            r = {"status": "unavailable", "reason": str(exc)}
        except Exception:
            r = {"status": "unavailable", "reason": "brief_runner_failed"}
    else:
        r = gm.batch_screen(
            req["symbols"], with_flow=req.get("with_flow", True),
            with_exemption=req.get("with_exemption", False))
    if not isinstance(r, dict):
        raise ValueError("batch result must be an object")
    if inputs_fingerprint(root.parent) != expected:
        raise ValueError("bank inputs changed during batch; result not published")
    r["source"] = "runner"
    atomic_write_json(target, r)
    print("[batch_runner] result persisted")
finally:
    try:
        lock.release()
    except Exception:
        pass
    try:
        (root / f"batch_{batch_id}.launching").unlink(missing_ok=True)
    except OSError:
        pass
    try:
        import time as _t
        cutoff = _t.time() - 604800
        pat = re.compile(
            r"batch_(?:result_[0-9a-f]{10,64}\.json|[0-9a-f]{10,64}(?:_err)?\.log|[0-9a-f]{10,64}\.(?:launching|lock))"
        )
        cur_names = {
            f"batch_result_{batch_id}.json",
            f"batch_{batch_id}.log",
            f"batch_{batch_id}_err.log",
            f"batch_{batch_id}.launching",
            f"batch_{batch_id}.lock",
        }
        for p in root.iterdir():
            if p.name in cur_names or not pat.fullmatch(p.name):
                continue
            try:
                if p.is_file() and not p.is_symlink() and p.stat().st_mtime < cutoff:
                    p.unlink(missing_ok=True)
            except OSError:
                pass
    except Exception:
        pass
