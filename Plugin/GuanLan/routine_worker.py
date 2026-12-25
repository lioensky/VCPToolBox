# -*- coding: utf-8 -*-
"""GL-SCHEDULER: Pure-Python backend helper worker for built-in GuanLan routines.

Operations (stdin JSON -> stdout JSON):
- check_trading_day: weekend short-circuit + cached Tushare trade_cal lookup + safe weekday fallback.
- run_funnel_preheat: 0-Token pool_show check + funnel_daily launch/build (skips confirmed holidays).
- prepare_blind_eval: 0-Token trading-day check + list_pending + optional seal_from_pool so empty days spend 0 LLM tokens.
"""
from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from filelock import FileLock, Timeout

BASE = Path(__file__).resolve().parent
_CHINA = timezone(timedelta(hours=8))
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_CACHE_TTL_SEC = 12 * 3600


def _today_cst() -> str:
    return datetime.now(_CHINA).strftime("%Y-%m-%d")


def _norm_date(raw: object) -> str:
    s = str(raw or "").strip()
    if _DATE_RE.fullmatch(s):
        return s
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return _today_cst()


def _read_json_regular(path: Path, default):
    try:
        if not path.exists():
            return default
        st = path.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_size > 256 * 1024:
            return default
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _write_json_atomic(path: Path, payload: dict) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists():
            st = path.lstat()
            if not stat.S_ISREG(st.st_mode):
                return
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def check_trading_day(
    root: Path,
    date_str: str | None = None,
    *,
    api_fn=None,
    now_ts: float | None = None,
) -> dict:
    iso = _norm_date(date_str)
    ymd = iso.replace("-", "")
    try:
        dt = datetime.strptime(iso, "%Y-%m-%d")
    except ValueError:
        iso = _today_cst()
        ymd = iso.replace("-", "")
        dt = datetime.strptime(iso, "%Y-%m-%d")

    if dt.weekday() >= 5:
        return {
            "status": "ok",
            "date": iso,
            "ymd": ymd,
            "is_trading_day": False,
            "verified": True,
            "source": "weekend",
        }

    now_val = time.time() if now_ts is None else float(now_ts)
    cache_path = Path(root) / "logs" / "trade_cal_cache.json"
    cache = _read_json_regular(cache_path, {})
    if not isinstance(cache, dict):
        cache = {}
    cached = cache.get(ymd)
    if isinstance(cached, dict) and isinstance(cached.get("is_open"), bool):
        ts = cached.get("cached_at")
        if isinstance(ts, (int, float)) and (now_val - ts) < _CACHE_TTL_SEC:
            return {
                "status": "ok",
                "date": iso,
                "ymd": ymd,
                "is_trading_day": cached["is_open"],
                "verified": True,
                "source": "trade_cal_cache",
            }

    if api_fn is None:
        token = (os.environ.get("TUSHARE_TOKEN") or "").strip()
        if not token:
            return {
                "status": "ok",
                "date": iso,
                "ymd": ymd,
                "is_trading_day": True,
                "verified": False,
                "source": "weekday_fallback_no_token",
            }
        try:
            if str(Path(root)) not in sys.path:
                sys.path.insert(0, str(Path(root)))
            import gl_datahub
            api_fn = gl_datahub._tushare_api
        except Exception:
            return {
                "status": "ok",
                "date": iso,
                "ymd": ymd,
                "is_trading_day": True,
                "verified": False,
                "source": "weekday_fallback_import_error",
            }

    try:
        res = api_fn("trade_cal", {"exchange": "SSE", "start_date": ymd, "end_date": ymd}, "cal_date,is_open")
        fields = res.get("fields") if isinstance(res, dict) else None
        items = res.get("items") if isinstance(res, dict) else None
        if isinstance(fields, list) and isinstance(items, list) and items and "cal_date" in fields and "is_open" in fields:
            idx_d = fields.index("cal_date")
            idx_o = fields.index("is_open")
            for row in items:
                if str(row[idx_d]) == ymd:
                    flag_raw = str(row[idx_o]).strip()
                    if flag_raw in ("0", "1"):
                        is_open = flag_raw == "1"
                        pruned = {
                            k: v for k, v in cache.items()
                            if isinstance(v, dict) and isinstance(v.get("cached_at"), (int, float))
                            and (now_val - v["cached_at"]) < 400 * 86400
                        }
                        pruned[ymd] = {"is_open": is_open, "cached_at": now_val}
                        _write_json_atomic(cache_path, pruned)
                        return {
                            "status": "ok",
                            "date": iso,
                            "ymd": ymd,
                            "is_trading_day": is_open,
                            "verified": True,
                            "source": "tushare.trade_cal",
                        }
    except Exception:
        pass

    return {
        "status": "ok",
        "date": iso,
        "ymd": ymd,
        "is_trading_day": True,
        "verified": False,
        "source": "weekday_fallback_api_error",
    }


def _call_main_command(root: Path, payload: dict, timeout_s: int = 120) -> dict:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.run(
        [sys.executable, "-B", str(Path(root) / "main.py")],
        input=json.dumps(payload, ensure_ascii=False),
        cwd=str(Path(root)),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_s,
    )
    lines = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
    if not lines:
        return {"status": "error", "reason": "empty_main_output", "returncode": proc.returncode}
    try:
        parsed = json.loads(lines[-1])
        return parsed if isinstance(parsed, dict) else {"status": "error", "reason": "non_object_output"}
    except ValueError:
        return {"status": "error", "reason": "invalid_json_output", "returncode": proc.returncode}


def run_funnel_preheat(
    root: Path,
    date_str: str | None = None,
    *,
    force: bool = False,
    cal_fn=None,
    cmd_fn=None,
) -> dict:
    iso = _norm_date(date_str)
    ymd = iso.replace("-", "")
    cal = (cal_fn or check_trading_day)(root, iso)
    if not force and cal.get("verified") and not cal.get("is_trading_day"):
        return {
            "status": "skipped_holiday",
            "date": iso,
            "ymd": ymd,
            "calendar": cal,
            "summary": f"{iso} 非交易日（{cal.get('source')}），0-Token 跳过漏斗预热",
        }

    call = cmd_fn or _call_main_command
    pool_reply = call(root, {"command": "pool_show", "params": {"date": ymd}}, 45)
    pool_res = pool_reply.get("result") if isinstance(pool_reply, dict) and isinstance(pool_reply.get("result"), dict) else {}
    usable = bool(pool_res.get("usable_for_selection") is True and not pool_res.get("requires_rebuild"))
    same_date = str(pool_res.get("trade_date") or "").replace("-", "") == ymd
    has_left = isinstance(pool_res.get("left_pool"), dict) and pool_res["left_pool"].get("status") not in ("missing", "not_built_yet")
    if usable and same_date and has_left:
        return {
            "status": "already_ready",
            "date": iso,
            "ymd": ymd,
            "calendar": cal,
            "summary": f"{iso} final_pool 与 left_pool 已就绪，无需重复建池",
        }

    funnel_reply = call(root, {"command": "funnel_daily", "params": {"date": ymd}}, 150)
    fres = funnel_reply.get("result") if isinstance(funnel_reply, dict) and isinstance(funnel_reply.get("result"), dict) else funnel_reply
    fst = str((fres or {}).get("status") or funnel_reply.get("status") or "unknown")
    return {
        "status": "ok" if funnel_reply.get("status") == "success" else "error",
        "date": iso,
        "ymd": ymd,
        "calendar": cal,
        "funnel_status": fst,
        "summary": f"{iso} 已触发纯 Python 漏斗预热（status={fst}，0 LLM Token）",
    }


def prepare_blind_eval(
    root: Path,
    date_str: str | None = None,
    *,
    force: bool = False,
    cal_fn=None,
    blind_fn=None,
) -> dict:
    iso = _norm_date(date_str)
    ymd = iso.replace("-", "")
    cal = (cal_fn or check_trading_day)(root, iso)
    if not force and cal.get("verified") and not cal.get("is_trading_day"):
        return {
            "status": "skipped_holiday",
            "date": iso,
            "ymd": ymd,
            "active_count": 0,
            "sealed_attempted": False,
            "calendar": cal,
            "summary": f"{iso} 非交易日（{cal.get('source')}），0-Token 跳过盲评",
        }

    lock = FileLock(str(Path(root) / "guanlan.lock"), timeout=30)

    def _default_blind(params: dict) -> dict:
        if str(Path(root)) not in sys.path:
            sys.path.insert(0, str(Path(root)))
        from gl_blind_eval import blind_eval_dispatch
        with lock.acquire(timeout=30):
            return blind_eval_dispatch(Path(root), params)

    call_blind = blind_fn or _default_blind
    try:
        lp = call_blind({"action": "list_pending"})
        active_count = int((lp or {}).get("active_count") or 0)
        sealed_attempted = False
        seal_status = None
        if active_count == 0:
            sealed_attempted = True
            sr = call_blind({"action": "seal_from_pool", "as_of_date": ymd})
            seal_status = str((sr or {}).get("status") or "unknown")
            lp2 = call_blind({"action": "list_pending"})
            active_count = int((lp2 or {}).get("active_count") or 0)
        return {
            "status": "ok",
            "date": iso,
            "ymd": ymd,
            "active_count": active_count,
            "sealed_attempted": sealed_attempted,
            "seal_status": seal_status,
            "calendar": cal,
            "summary": (
                f"{iso} 盲评就绪（active_count={active_count}，准备唤醒隔离会话）"
                if active_count > 0
                else f"{iso} 无待评盲评样本（seal={seal_status or 'skipped'}），0-Token 跳过"
            ),
        }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy", "date": iso, "active_count": 0}
    except Exception as exc:
        return {"status": "error", "reason": str(exc)[:180], "date": iso, "active_count": 0}


def handle(req: dict, *, root: Path = BASE) -> dict:
    if not isinstance(req, dict):
        return {"status": "error", "reason": "invalid_request"}
    op = str(req.get("op") or "").strip()
    date_str = req.get("date")
    force = bool(req.get("force") is True)
    if op == "check_trading_day":
        return check_trading_day(root, date_str)
    if op == "run_funnel_preheat":
        return run_funnel_preheat(root, date_str, force=force)
    if op == "prepare_blind_eval":
        return prepare_blind_eval(root, date_str, force=force)
    return {"status": "error", "reason": "unknown_routine_op"}


def main() -> int:
    try:
        raw = sys.stdin.read()
        req = json.loads(raw) if raw.strip() else {}
        out = handle(req, root=BASE)
    except Exception as exc:
        out = {"status": "error", "reason": str(exc)[:180]}
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
