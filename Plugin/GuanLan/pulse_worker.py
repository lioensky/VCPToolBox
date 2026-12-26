"""Private stdio adapter for GuanLan Pulse worker, not a public tool command."""
import json
import sys
from pathlib import Path
from time import time

from filelock import FileLock

from gl_pulse_watch import (
    ack_hard_stop_push,
    load_watch_snapshot,
    mark_custom_rule_triggered,
    reserve_hard_stop_push,
)


_MAX_REQUEST = 64 * 1024


def handle(request, *, root, lock, now=time):
    rejected = {"status": "rejected", "reason": "invalid_internal_pulse_request"}
    if not isinstance(request, dict):
        return rejected
    op = request.get("op")
    plan_enabled = request.get("plan_monitor_enabled", True) is True
    if op == "load_targets":
        if not set(request) <= {"op", "plan_monitor_enabled"}:
            return rejected
        return load_watch_snapshot(root, lock, now=now, plan_monitor_enabled=plan_enabled)
    if op == "reserve_hard_stop":
        required = {"op", "symbol", "price", "quote_timestamp"}
        allowed = required | {"quote_source", "plan_monitor_enabled", "channels"}
        if not (required <= set(request) <= allowed):
            return rejected
        raw_ch = request.get("channels")
        channels = tuple(raw_ch) if isinstance(raw_ch, list) and raw_ch else ("email", "wecom")
        return reserve_hard_stop_push(
            root,
            lock,
            symbol=request.get("symbol"),
            price=request.get("price"),
            quote_timestamp=request.get("quote_timestamp"),
            quote_source=request.get("quote_source") or "sina_direct",
            now=now,
            plan_monitor_enabled=plan_enabled,
            channels=channels,
        )
    if op == "ack_hard_stop":
        required = {"op", "channel", "attempt_id", "outcome"}
        allowed = required | {"symbol", "plan_monitor_enabled"}
        if not (required <= set(request) <= allowed):
            return rejected
        return ack_hard_stop_push(
            root,
            lock,
            channel=request.get("channel"),
            attempt_id=request.get("attempt_id"),
            outcome=request.get("outcome"),
            symbol=request.get("symbol"),
            now=now,
            plan_monitor_enabled=plan_enabled,
        )
    if op == "record_exit_event":
        required = {"op", "event"}
        allowed = required | {"observed_at", "plan_monitor_enabled"}
        if not (required <= set(request) <= allowed) or not isinstance(request.get("event"), dict):
            return rejected
        try:
            from gl_exit_lifecycle import record_pulse_exit_event
            return record_pulse_exit_event(
                root, lock,
                event=request.get("event"),
                observed_at=request.get("observed_at"),
                now=now,
            )
        except Exception:
            return {"status": "error", "reason": "exit_event_record_failed"}
    if op == "mark_custom_rule_triggered":
        required = {"op", "rule_id"}
        allowed = required | {"plan_monitor_enabled"}
        if not (required <= set(request) <= allowed):
            return rejected
        return mark_custom_rule_triggered(root, lock, rule_id=request.get("rule_id"), now=now)
    if op == "check_trading_day":
        allowed = {"op", "date", "plan_monitor_enabled"}
        if not (set(request) <= allowed):
            return rejected
        try:
            from routine_worker import check_trading_day
            return check_trading_day(Path(root), request.get("date"))
        except Exception:
            return {"status": "unavailable", "verified": False, "is_trading_day": True, "reason": "check_trading_day_failed"}
    if op == "recall_lessons":
        allowed = {"op", "symbol", "industry", "scenario", "market_trend", "limit", "plan_monitor_enabled"}
        if not (set(request) <= allowed):
            return rejected
        try:
            from gl_growth_archive import recall_active_lessons
            return {
                "status": "ok",
                "active_lessons": recall_active_lessons(
                    root,
                    symbol=request.get("symbol"),
                    industry=request.get("industry"),
                    scenario=request.get("scenario"),
                    market_trend=request.get("market_trend"),
                    limit=request.get("limit", 3),
                ),
            }
        except Exception:
            return {"status": "ok", "active_lessons": []}
    return rejected


def main():
    data = sys.stdin.buffer.read(_MAX_REQUEST + 1)
    if len(data) > _MAX_REQUEST:
        result = {"status": "rejected", "reason": "pulse_request_too_large"}
    else:
        try:
            request = json.loads(data)
            root = Path(__file__).resolve().parent
            result = handle(
                request,
                root=root,
                lock=FileLock(str(root / "guanlan.lock")),
                now=time(),
            )
        except (ValueError, TypeError, OverflowError, RecursionError):
            result = {"status": "rejected", "reason": "invalid_internal_pulse_request"}
    sys.stdout.buffer.write(json.dumps(
        {"status": "success", "result": result},
        ensure_ascii=False, allow_nan=False, separators=(",", ":"),
    ).encode("utf-8") + b"\n")


if __name__ == "__main__":
    main()
