"""Private stdio adapter for the GuanLan host, not a public tool command."""
import json
import sys
from pathlib import Path
from time import time

from filelock import FileLock

from booking_followup_store import advance, discover, seed_daily_reviews


_MAX_REQUEST = 512 * 1024
_LEASE_SECONDS = 300
_MAX_DISCOVERY_ITEMS = 16
_INTENT_KEYS = {"domain", "event_id", "position_id", "work_kind"}


def seed_today(root, lock, *, now, calendar):
    from datetime import datetime, time as wall_time
    from sell_market_evidence import CHINA

    stamp = datetime.fromtimestamp(now, CHINA)
    if stamp.weekday() >= 5 or stamp.time() < wall_time(15):
        return {"status": "not_applicable", "reason": "outside_close_review_window"}
    day = stamp.date()
    verified = {}
    for exchange, symbol in (("SSE", "600000"), ("SZSE", "000001")):
        result = calendar(symbol, as_of=stamp, lookahead_days=0)
        if (result.get("status") == "ok" and result.get("exchange") == exchange
                and result.get("flags", {}).get(day) is True):
            verified[exchange] = day.isoformat()
    return seed_daily_reviews(root, lock, now=now, verified_days=verified)


def handle(request, *, root, lock, now, calendar=None):
    rejected = {"status": "rejected", "reason": "invalid_internal_followup_request"}
    if not isinstance(request, dict):
        return rejected
    op = request.get("op")
    if op == "seed_close":
        if set(request) != {"op"}:
            return rejected
        if calendar is None:
            from functools import partial
            from main import _tushare_api
            from sell_market_evidence import trade_calendar

            calendar = partial(trade_calendar, _tushare_api)
        return seed_today(root, lock, now=now, calendar=calendar)
    if op == "discover":
        if set(request) != {"op"}:
            return rejected
        return discover(root, lock, now=now, limit=_MAX_DISCOVERY_ITEMS)
    if op not in ("claim", "finish"):
        return rejected
    intent = request.get("intent")
    if (not isinstance(intent, dict) or set(intent) != _INTENT_KEYS
            or any(not isinstance(v, str) or not 1 <= len(v) <= 128
                   for v in intent.values())):
        return rejected
    if op == "claim":
        if set(request) != {"op", "intent"}:
            return rejected
        return advance(root, lock, intent, now=now, lease_seconds=_LEASE_SECONDS)
    if not {"op", "intent", "lease_token", "outcome"} <= set(request) <= {
        "op", "intent", "lease_token", "outcome", "reason", "evidence",
    }:
        return rejected
    outcome = request["outcome"]
    token = request["lease_token"]
    if outcome not in ("completed", "needs_review", "evidence_ready") or not isinstance(token, str) or len(token) != 32:
        return rejected
    if outcome == "needs_review" and "evidence" in request:
        return rejected
    return advance(root, lock, intent, now=now, lease_token=token,
                   outcome=outcome, reason=request.get("reason"),
                   evidence=request.get("evidence"))


def main():
    data = sys.stdin.buffer.read(_MAX_REQUEST + 1)
    if len(data) > _MAX_REQUEST:
        result = {"status": "rejected", "reason": "followup_request_too_large"}
    else:
        try:
            request = json.loads(data)
            root = Path(__file__).resolve().parent
            result = handle(request, root=root,
                            lock=FileLock(str(root / "guanlan.lock")), now=time())
        except (ValueError, TypeError, OverflowError, RecursionError):
            result = {"status": "rejected", "reason": "invalid_internal_followup_request"}
    sys.stdout.buffer.write(json.dumps(
        {"status": "success", "result": result},
        ensure_ascii=False, allow_nan=False, separators=(",", ":"),
    ).encode("utf-8") + b"\n")


if __name__ == "__main__":
    main()