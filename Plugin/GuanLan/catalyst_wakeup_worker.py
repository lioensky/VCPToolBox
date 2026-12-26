"""Private stdio adapter for the GuanLan catalyst wakeup scheduler, not a public tool command."""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from time import time

from filelock import FileLock

from gl_catalyst_review import ack_due_wakeup, claim_due_wakeup


_MAX_REQUEST = 64 * 1024
_CHINA = timezone(timedelta(hours=8))


def _quiet_auto_settle_before_claim(root: Path, lock, *, check_time: str, now_val) -> dict:
    """Fail-soft quiet ledger settlement before claiming 19:30 evening homework.

    Runs strictly OUTSIDE `claim_due_wakeup`'s lock acquisition to prevent non-reentrant
    FileLock deadlocks on Windows.
    """
    summary = {"exit_quality_settled": 0, "settle_results_ran": False}
    try:
        epoch = now_val() if callable(now_val) else float(now_val)
        stamp = datetime.fromtimestamp(epoch, _CHINA)
        if stamp.strftime("%H:%M") < check_time:
            return summary
    except Exception:
        return summary

    # 1. Local exit_quality_ledger.jsonl settlement (pure local kline SQLite, zero network)
    if (root / "exit_quality_ledger.jsonl").exists():
        try:
            from gl_exit_quality import settle_quality_records
            res = settle_quality_records(root, lock, now=stamp)
            if isinstance(res, dict):
                summary["exit_quality_settled"] = int(res.get("settled_now") or 0)
        except Exception:
            pass

    # 2. Optional bounded settle_results subprocess only when due unsettled judgments exist
    #    (uses a daily marker file inside logs/ to avoid repeating on retries)
    marker = root / "logs" / "evening_auto_settle_date.txt"
    today_iso = stamp.date().isoformat()
    already_done = False
    try:
        if marker.exists() and marker.read_text(encoding="utf-8").strip() == today_iso:
            already_done = True
    except OSError:
        already_done = False
    if not already_done and (root / "judgments.jsonl").exists() and (root / "settle_results.py").exists():
        has_due_unsettled = False
        try:
            from gl_growth_archive import _pair_judgments_and_results, _read_jsonl_safe
            from judgment_identity import is_scoreable_forecast
            j_rows = _read_jsonl_safe(root / "judgments.jsonl", skip_meta=True)
            r_rows = _read_jsonl_safe(root / "results.jsonl", skip_meta=True)
            pairs, _ = _pair_judgments_and_results(j_rows, r_rows)
            for j, r, _outcome, _mode in pairs:
                win_end = str(j.get("time_window_end") or "")[:10]
                if win_end and win_end <= today_iso and r is None and is_scoreable_forecast(j):
                    has_due_unsettled = True
                    break
        except Exception:
            has_due_unsettled = True
        if not has_due_unsettled:
            summary["settle_results_skipped"] = "no_due_unsettled"
        else:
            try:
                import subprocess
                proc = subprocess.run(
                    [sys.executable, "-B", str(root / "settle_results.py")],
                    cwd=str(root),
                    capture_output=True,
                    timeout=20,
                    check=False,
                )
                summary["settle_results_ran"] = True
                summary["settle_results_rc"] = proc.returncode
                if proc.returncode == 0:
                    try:
                        marker.parent.mkdir(parents=True, exist_ok=True)
                        marker.write_text(today_iso, encoding="utf-8")
                    except OSError:
                        pass
            except Exception:
                pass
    return summary


def handle(request, *, root, lock, now=time):
    rejected = {"status": "rejected", "reason": "invalid_internal_catalyst_wakeup_request"}
    if not isinstance(request, dict):
        return rejected
    op = request.get("op")
    if op == "claim_due":
        if not set(request) <= {"op", "check_time", "include_growth_reviews", "auto_settle", "catalysts_only"}:
            return rejected
        check_time = request.get("check_time", "19:30")
        cat_only = request.get("catalysts_only") is True
        include_reviews = False if cat_only else (request.get("include_growth_reviews", True) is not False)
        do_settle = False if cat_only else (request.get("auto_settle", True) is not False)
        settle_summary = None
        if do_settle and isinstance(check_time, str):
            settle_summary = _quiet_auto_settle_before_claim(Path(root), lock, check_time=check_time, now_val=now)
        res = claim_due_wakeup(
            root, lock, now=now, check_time=check_time, include_growth_reviews=include_reviews,
        )
        if isinstance(res, dict) and settle_summary is not None:
            res["auto_settle_summary"] = settle_summary
        return res
    if op == "ack_due":
        if not {"op", "dispatch_id", "outcome"} <= set(request) <= {
            "op", "dispatch_id", "outcome", "error_summary",
        }:
            return rejected
        return ack_due_wakeup(
            root,
            lock,
            dispatch_id=request.get("dispatch_id"),
            outcome=request.get("outcome"),
            now=now,
            error_summary=request.get("error_summary"),
        )
    return rejected


def main():
    data = sys.stdin.buffer.read(_MAX_REQUEST + 1)
    if len(data) > _MAX_REQUEST:
        result = {"status": "rejected", "reason": "catalyst_wakeup_request_too_large"}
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
            result = {"status": "rejected", "reason": "invalid_internal_catalyst_wakeup_request"}
    sys.stdout.buffer.write(json.dumps(
        {"status": "success", "result": result},
        ensure_ascii=False, allow_nan=False, separators=(",", ":"),
    ).encode("utf-8") + b"\n")


if __name__ == "__main__":
    main()
