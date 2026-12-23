"""Disposable market-data worker for sell_check; no ledger reads or writes."""
import json
import os
import re
import subprocess
import sys
from datetime import date, datetime
from pathlib import Path
from time import monotonic

from sell_market_evidence import (
    CHINA, CLOSE, _exchange, _table, official_close, trade_calendar,
)


_WORKER = Path(__file__).resolve()
_CLEANUP_RESERVE = 1.0
_ALLOWED_ENV = frozenset({
    "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATH",
    "TUSHARE_TOKEN",
})


def _valid_symbol(symbol):
    return isinstance(symbol, str) and re.fullmatch(r"[0-9]{6}", symbol) is not None


def _worker_result(symbol, need_close, *, quote_fn, api, now, include_limit=False):
    calendar = trade_calendar(api, symbol, as_of=now)
    close = None
    if need_close:
        if now.time() < CLOSE:
            close = {"status": "awaiting_close", "reason": "session_has_not_closed"}
        else:
            close = official_close(
                api, symbol, session_date=now.date(), as_of=now, calendar=calendar,
            )
    try:
        quote = quote_fn(symbol)
    except Exception:
        quote = None
    if not isinstance(quote, dict) or quote.get("error"):
        quote = None
    if include_limit and quote is not None:
        # Optional provider evidence, never a substitute for a valid quote.
        market = _exchange(symbol)
        today = now.strftime("%Y%m%d")
        if (market and calendar.get("status") == "ok"
                and calendar["flags"].get(now.date()) is True
                and str(quote.get("时间戳") or "")[:10] == now.date().isoformat()):
            import math

            try:
                rows = _table(api("stk_limit", {"ts_code": market[1], "trade_date": today},
                                  "ts_code,trade_date,down_limit"),
                              ("ts_code", "trade_date", "down_limit"))
                if (len(rows) == 1 and rows[0]["ts_code"] == market[1]
                        and rows[0]["trade_date"] == today):
                    limit = rows[0]["down_limit"]
                    if type(limit) in (int, float) and math.isfinite(limit) and limit > 0:
                        quote = dict(quote, sell_limit_evidence={
                            "down_limit": limit, "trade_date": now.date().isoformat(),
                            "source": "tushare.stk_limit",
                        })
            except Exception:
                pass
    # Keep the transport JSON-safe without changing the internal calendar API.
    wire_calendar = dict(calendar)
    if calendar.get("status") == "ok":
        wire_calendar["flags"] = {
            day.isoformat(): flag for day, flag in calendar["flags"].items()
        }
    return {
        "status": "ok" if quote is not None and calendar.get("status") == "ok" else "partial",
        "quote": quote, "calendar": wire_calendar, "close": close,
    }


def fetch_market(symbol, snapshot, *, deadline, clock=monotonic):
    """Run only the fixed worker entry; terminate and wait on timeout."""
    if not _valid_symbol(symbol):
        return {"status": "unavailable", "reason": "invalid_market_symbol"}
    selected = snapshot.get("exit_plan") or {}
    plan = selected.get("plan") or {}
    need_close = snapshot.get("require_official_close") is True or (
        selected.get("status") == "ok" and (
            plan.get("confirmation") == "close"
            or plan.get("structure_price") is not None
            or plan.get("target") is not None
        )
    )
    remaining = deadline - clock() - _CLEANUP_RESERVE
    if remaining <= 0:
        return {"status": "unavailable", "reason": "no_market_budget"}
    env = {key: value for key, value in os.environ.items() if key.upper() in _ALLOWED_ENV}
    env["PYTHONIOENCODING"] = "utf-8"
    try:
        process = subprocess.run(
            [sys.executable, "-B", str(_WORKER), "--collect", symbol,
             "close" if need_close else "live",
             "with_limit" if snapshot.get("include_sell_limit") else "no_limit"],
            cwd=str(_WORKER.parent), env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, shell=False,
            timeout=remaining, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired:
        return {"status": "unavailable", "reason": "market_worker_timed_out"}
    except (OSError, ValueError):
        return {"status": "unavailable", "reason": "market_worker_start_failed"}
    if clock() >= deadline:
        return {"status": "unavailable", "reason": "market_result_late"}
    try:
        if process.returncode != 0 or len(process.stdout) > 65536:
            raise ValueError("invalid worker response")
        result = json.loads(process.stdout)
        if not isinstance(result, dict) or result.get("status") not in ("ok", "partial"):
            raise ValueError("invalid worker result")
        cal = result["calendar"]
        if not isinstance(cal, dict):
            raise ValueError("invalid calendar")
        if cal.get("status") == "ok":
            flags = cal.get("flags")
            if (not isinstance(flags, dict) or not flags
                    or any(type(flag) is not bool for flag in flags.values())):
                raise ValueError("invalid calendar flags")
            cal["flags"] = {date.fromisoformat(day): flag for day, flag in flags.items()}
        return result
    except (TypeError, ValueError, KeyError):
        return {"status": "unavailable", "reason": "market_worker_invalid_response"}


def fetch_review(symbol, snapshot, *, deadline, clock=monotonic):
    """Collect background review independently of price and event checks."""
    remaining = min(90.0, deadline - clock() - _CLEANUP_RESERVE)
    if not _valid_symbol(symbol) or remaining <= 0:
        return {"status": "unavailable", "reason": "no_review_budget"}
    env = {key: value for key, value in os.environ.items() if key.upper() in _ALLOWED_ENV}
    env["PYTHONIOENCODING"] = "utf-8"
    try:
        data = json.dumps(snapshot.get("portfolio_positions") or [],
                          allow_nan=False).encode("utf-8")
        completed = subprocess.run(
            [sys.executable, "-B", str(_WORKER), "--review", symbol],
            cwd=str(_WORKER.parent), env=env, input=data,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, shell=False,
            timeout=remaining, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if completed.returncode or clock() >= deadline or len(completed.stdout) > 65536:
            return {"status": "unavailable", "reason": "review_worker_unavailable"}
        groups = json.loads(completed.stdout)
        if not isinstance(groups, dict):
            raise ValueError("invalid review output")
        return {"status": "collected", "groups": groups}
    except subprocess.TimeoutExpired:
        return {"status": "unavailable", "reason": "review_worker_timed_out"}
    except (OSError, TypeError, ValueError):
        return {"status": "unavailable", "reason": "review_worker_failed"}


def _main(argv):
    if len(argv) == 2 and argv[0] == "--review" and _valid_symbol(argv[1]):
        from main import _tushare_api, stock_screen, get_capital_flow, _real_sector
        from sell_review_evidence import collect_review

        portfolio = json.load(sys.stdin)
        result = collect_review(
            argv[1], now=datetime.now(CHINA), api=_tushare_api,
            screen=lambda symbol: stock_screen(symbol, holding_review=True),
            flow=get_capital_flow, sector=_real_sector,
            portfolio=portfolio,
        )
        sys.stdout.write(json.dumps(result, ensure_ascii=False, allow_nan=False))
        return 0
    if (len(argv) != 4 or argv[0] != "--collect" or not _valid_symbol(argv[1])
            or argv[2] not in ("close", "live") or argv[3] not in ("with_limit", "no_limit")):
        return 2
    # Importing main does not enter its command dispatcher.
    from main import _sina_realtime, _tushare_api

    result = _worker_result(
        argv[1], argv[2] == "close",
        quote_fn=lambda symbol: _sina_realtime(symbol, with_depth=True),
        api=_tushare_api, now=datetime.now(CHINA), include_limit=argv[3] == "with_limit",
    )
    sys.stdout.write(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))