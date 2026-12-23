"""Bounded public full-market acquisition for intraday monitoring only."""
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from time import perf_counter

PRIMARY_TIMEOUT_SECONDS = 12
MAX_PAYLOAD_BYTES = 16 * 1024 * 1024
MAX_ROWS = 20000

_WORKER = r"""
import sys
import os
import json
if os.environ.get("GUANLAN_SPOT_OFFLINE_TEST") == "1":
    raise SystemExit(72)
import akshare as ak
from pathlib import Path

frame = ak.stock_zh_a_spot()
if frame is None or frame.empty or len(frame) > 20000:
    raise ValueError("No usable public market rows")
if not frame.columns.is_unique:
    raise ValueError("Duplicate source fields")
fields = [
    "代码", "名称", "最新价", "涨跌幅", "最高", "最低", "昨收",
    "量比", "换手率", "流通市值", "时间戳", "成交量", "成交额", "今开",
]
selected = [x for x in fields if x in frame.columns]
if not {"代码", "最新价", "最高", "最低", "昨收"}.issubset(selected):
    raise ValueError("Missing required source fields")
frame = frame.loc[:, selected].copy()
frame["代码"] = frame["代码"].astype(str).str.strip()
payload = frame.to_json(orient="split", force_ascii=False,
                        index=False, double_precision=12)
data = payload.encode("utf-8")
if len(data) > 16777216:
    raise ValueError("Public market payload too large")
with Path("spot.json").open("xb") as f:
    f.write(data)
"""


def _environment():
    allowed = {
        "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATH",
        "PATHEXT", "COMSPEC", "LOCALAPPDATA", "APPDATA", "USERPROFILE",
        "HOMEDRIVE", "HOMEPATH", "PROGRAMFILES", "PROGRAMFILES(X86)",
    }
    env = {k: v for k,v in os.environ.items() if k.upper() in allowed}
    if os.environ.get("GUANLAN_SPOT_OFFLINE_TEST") == "1":
        env["GUANLAN_SPOT_OFFLINE_TEST"] = "1"
    return env


def _decode(raw):
    if not isinstance(raw, bytes) or not raw or len(raw) > MAX_PAYLOAD_BYTES:
        raise ValueError("Invalid spot payload size")
    result = json.loads(raw.decode("utf-8"))
    if not isinstance(result, dict):
        raise ValueError("Invalid spot payload")
    columns, rows = result.get("columns"), result.get("data")
    if (not isinstance(columns, list)
            or not all(isinstance(x, str) for x in columns)
            or len(columns) != len(set(columns))
            or not {"代码", "最新价", "最高", "最低", "昨收"}.issubset(columns)
            or not isinstance(rows, list) or not 0 < len(rows) <= MAX_ROWS):
        raise ValueError("Invalid spot schema")
    if any(not isinstance(row, list) or len(row) != len(columns) for row in rows):
        raise ValueError("Invalid spot row width")
    import pandas as pd
    return pd.DataFrame(rows, columns=columns)


def fetch_public_spot(*, timeout=PRIMARY_TIMEOUT_SECONDS):
    """Limit the primary worker only; the scan has independent later stages."""
    if type(timeout) not in (int, float) or not math.isfinite(timeout) or not 0 < timeout <= 30:
        raise ValueError("Invalid primary acquisition budget")
    started = perf_counter()

    def finish(status, frame=None):
        return frame, {
            "status": status,
            "timeout_seconds": timeout,
            "elapsed_ms": round((perf_counter() - started) * 1000, 2),
            "rows": len(frame) if frame is not None else None,
            "scope": "public_spot_worker_only_not_total_scan_latency",
        }

    try:
        with tempfile.TemporaryDirectory(prefix="gl-public-spot-") as tmp:
            process = subprocess.run(
                [sys.executable, "-I", "-B", "-X", "utf8", "-c", _WORKER],
                cwd=tmp, env=_environment(), timeout=timeout,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, check=False,
            )
            if process.returncode != 0:
                return finish("worker_error")
            path = Path(tmp) / "spot.json"
            if not path.is_file() or path.is_symlink():
                return finish("missing_output")
            if path.stat().st_size > MAX_PAYLOAD_BYTES:
                return finish("payload_limit")
            frame = _decode(path.read_bytes())
            return finish("ok", frame)
    except subprocess.TimeoutExpired:
        return finish("timeout")
    except (OSError, ValueError, TypeError, OverflowError, ImportError):
        return finish("unavailable")