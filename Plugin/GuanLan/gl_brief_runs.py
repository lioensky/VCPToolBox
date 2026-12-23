"""Internal daily report progress and one-shot channel reservations.

One journal per installation, provisioned explicitly before first use.
The caller verifies the trading calendar, underlying business receipts,
and actual report content. A checkpoint is not evidence of an individual
trade, review, or delivery. No channel or trading code is called here.
"""
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
from uuid import uuid4

from filelock import FileLock, Timeout

from gl_index_basis import _clock
from ledger_io import atomic_write_json


SCHEMA = "guanlan.daily_progress.v1"
STAGES = ("facts", "screening", "assessments", "prepared")
CHANNELS = ("email", "wecom")
OUTCOMES = ("delivered", "failed", "unknown")
FILENAME = "daily_brief_progress_v1.json"


class ProgressError(ValueError):
    pass


def fingerprint(value):
    raw = json.dumps(value, sort_keys=True, ensure_ascii=False,
                     separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _hex(value, length=64):
    return isinstance(value, str) and re.fullmatch(
        r"[0-9a-f]{" + str(length) + r"}", value) is not None


def _day(value):
    if (not isinstance(value, str)
            or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value)):
        raise ProgressError("invalid_report_date")
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except ValueError as exc:
        raise ProgressError("invalid_report_date") from exc


def _stamp(value):
    if not isinstance(value, str):
        raise ProgressError("invalid_progress_time")
    try:
        return _clock(datetime.fromisoformat(value))
    except (ValueError, OverflowError) as exc:
        raise ProgressError("invalid_progress_time") from exc


def _unique(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ProgressError("duplicate_progress_key")
        obj[key] = value
    return obj


def _validate_run(day, run):
    date = _day(day)
    if (not isinstance(run, dict)
            or set(run) - {"archive"} != {"run_id", "started_at", "stages", "channels"}
            or not _hex(run["run_id"], 32)
            or not isinstance(run["stages"], list)
            or len(run["stages"]) > len(STAGES)
            or not isinstance(run["channels"], dict)
            or set(run["channels"]) - set(CHANNELS)):
        raise ProgressError("invalid_progress_record")
    previous = _stamp(run["started_at"])
    if previous.date() != date or previous.hour < 15:
        raise ProgressError("invalid_progress_start")
    for expected, row in zip(STAGES, run["stages"]):
        if (not isinstance(row, dict)
                or set(row) != {"name", "digest", "at"}
                or row["name"] != expected or not _hex(row["digest"])):
            raise ProgressError("invalid_stage_record")
        stamp = _stamp(row["at"])
        if stamp < previous or stamp.date() != date:
            raise ProgressError("invalid_stage_time")
        previous = stamp
    attempts = set()
    for channel, row in run["channels"].items():
        if (len(run["stages"]) != len(STAGES)
                or not isinstance(row, dict)
                or set(row) - {"prior_unknown"} != {
                    "attempt_id", "reserved_at", "outcome",
                    "ack_at", "receipt_digest"}
                or not _hex(row["attempt_id"], 32)
                or row["attempt_id"] in attempts
                or row["outcome"] not in ("sending", *OUTCOMES)):
            raise ProgressError("invalid_channel_record")
        attempts.add(row["attempt_id"])
        reserved = _stamp(row["reserved_at"])
        if reserved < previous or reserved.date() != date:
            raise ProgressError("invalid_reservation_time")
        if row["outcome"] == "sending":
            if row["ack_at"] is not None or row["receipt_digest"] is not None:
                raise ProgressError("unexpected_channel_receipt")
        elif (not _hex(row["receipt_digest"])
              or _stamp(row["ack_at"]) < reserved):
            raise ProgressError("invalid_channel_receipt")
        if "prior_unknown" in row:
            old = row["prior_unknown"]
            if (row["outcome"] not in ("delivered", "failed")
                    or not isinstance(old, dict)
                    or set(old) != {"ack_at", "receipt_digest"}
                    or not _hex(old["receipt_digest"])
                    or old["receipt_digest"] == row["receipt_digest"]
                    or not reserved <= _stamp(old["ack_at"]) <= _stamp(row["ack_at"])):
                raise ProgressError("invalid_reconciliation_chain")
    if "archive" in run:
        archive = run["archive"]
        if (not isinstance(archive, dict)
                or set(archive) != {
                    "attempt_id", "content_digest", "prepared_digest",
                    "reserved_at", "outcome", "ack_at", "receipt_digest",
                    "channel_snapshot"}
                or not _hex(archive["attempt_id"], 32)
                or archive["attempt_id"] in attempts
                or not _hex(archive["content_digest"])
                or len(run["stages"]) != len(STAGES)
                or archive["prepared_digest"] != run["stages"][-1]["digest"]
                or archive["outcome"] not in (
                    "archiving", "archived", "failed", "unknown")):
            raise ProgressError("invalid_archive_record")
        reserved = _stamp(archive["reserved_at"])
        if reserved < previous or reserved.date() != date:
            raise ProgressError("invalid_archive_time")
        snapshot = archive["channel_snapshot"]
        if (not isinstance(snapshot, dict) or set(snapshot) != set(CHANNELS)
                or set(run["channels"]) != set(CHANNELS)):
            raise ProgressError("archive_channel_coverage_incomplete")
        for channel in CHANNELS:
            original = snapshot[channel]
            current = run["channels"][channel]
            if (not isinstance(original, dict)
                    or set(original) != {"attempt_id", "outcome", "receipt_digest"}
                    or original["attempt_id"] != current["attempt_id"]
                    or original["outcome"] not in OUTCOMES
                    or not _hex(original["receipt_digest"])):
                raise ProgressError("archive_channel_identity_invalid")
            if original["outcome"] == current["outcome"]:
                if (original["receipt_digest"] != current["receipt_digest"]
                        or _stamp(current["ack_at"]) > reserved):
                    raise ProgressError("archive_receipt_mismatch")
            else:
                prior = current.get("prior_unknown", {})
                if (original["outcome"] != "unknown"
                        or prior.get("receipt_digest") != original["receipt_digest"]
                        or _stamp(prior.get("ack_at")) > reserved
                        or _stamp(current["ack_at"]) < reserved):
                    raise ProgressError("archive_reconciliation_mismatch")
        if archive["outcome"] == "archiving":
            if archive["ack_at"] is not None or archive["receipt_digest"] is not None:
                raise ProgressError("unexpected_archive_receipt")
        elif (not _hex(archive["receipt_digest"])
              or _stamp(archive["ack_at"]) < reserved):
            raise ProgressError("invalid_archive_receipt")


def _read(path):
    if path.is_symlink() or not path.is_file():
        raise ProgressError("progress_store_missing_or_linked")
    obj = json.loads(path.read_bytes(), object_pairs_hook=_unique)
    if (not isinstance(obj, dict) or set(obj) != {"schema", "runs", "digest"}
            or obj["schema"] != SCHEMA or not isinstance(obj["runs"], dict)
            or obj["digest"] != fingerprint([SCHEMA, obj["runs"]])):
        raise ProgressError("progress_store_invalid")
    for day, run in obj["runs"].items():
        _validate_run(day, run)
    return obj["runs"]


def _write(path, runs):
    obj = {"schema": SCHEMA, "runs": runs,
           "digest": fingerprint([SCHEMA, runs])}
    atomic_write_json(path, obj)
    if _read(path) != runs:
        raise ProgressError("progress_readback_mismatch")


def _paths(root):
    folder = Path(root).resolve(strict=True)
    path = folder / FILENAME
    lock = folder / (FILENAME + ".lock")
    if not folder.is_dir() or path.is_symlink() or lock.is_symlink():
        raise ProgressError("progress_path_invalid")
    return path, FileLock(str(lock), timeout=2)


def provision_new_store(root):
    """Installation only. Never call during scheduled runs or as recovery."""
    path, lock = _paths(root)
    with lock:
        if path.exists() or path.is_symlink():
            raise ProgressError("progress_store_already_exists")
        _write(path, {})
    return {"status": "initialized"}


def _summary(day, run):
    states = {c: run["channels"].get(c, {}).get("outcome", "not_reserved")
              for c in CHANNELS}
    return {
        "report_date": day, "run_id": run["run_id"],
        "stages": deepcopy(run["stages"]),
        "channels": deepcopy(run["channels"]),
        "delivery_states": states,
        "delivery_complete": all(s == "delivered" for s in states.values()),
        "archive": deepcopy(run.get("archive")),
        "archive_complete": run.get("archive", {}).get("outcome") == "archived",
        "archive_needs_reconciliation": (
            run.get("archive", {}).get("outcome") in ("archiving", "unknown")) ,
        "needs_reconciliation": [
            c for c, s in states.items() if s in ("sending", "unknown")
        ],
    }


def _epoch_ms(stamp):
    """Floor the same aware journal timestamp to JavaScript milliseconds."""
    if stamp.tzinfo is None or stamp.utcoffset() is None:
        raise ProgressError("reservation_clock_unverified")
    delta = stamp.astimezone(timezone.utc) - datetime(
        1970, 1, 1, tzinfo=timezone.utc)
    return ((delta.days * 86400 + delta.seconds) * 1000
            + delta.microseconds // 1000)


def _transition(runs, day, operation, fields, now):
    run = runs.get(day)
    if operation == "inspect":
        if fields:
            raise ProgressError("unexpected_progress_fields")
        if run is None:
            return False, {"status": "not_found"}
        return False, dict(_summary(day, run), status="ok")
    if operation == "begin":
        if fields:
            raise ProgressError("unexpected_progress_fields")
        if run is not None:
            return False, dict(_summary(day, run), status="existing")
        run = {"run_id": uuid4().hex, "started_at": now.isoformat(),
               "stages": [], "channels": {}}
        runs[day] = run
        return True, dict(_summary(day, run), status="started")
    if run is None or fields.get("run_id") != run["run_id"]:
        raise ProgressError("report_run_mismatch")
    stages = run["stages"]
    if operation == "checkpoint":
        if (set(fields) != {"run_id", "stage", "digest"}
                or fields["stage"] not in STAGES or not _hex(fields["digest"])):
            raise ProgressError("invalid_stage_parameters")
        index = STAGES.index(fields["stage"])
        if index < len(stages):
            if stages[index]["digest"] != fields["digest"]:
                raise ProgressError("stage_evidence_changed")
            return False, {"status": "recorded", "replayed": True}
        if index != len(stages):
            raise ProgressError("prior_stage_missing")
        stages.append({"name": fields["stage"], "digest": fields["digest"],
                       "at": now.isoformat()})
        return True, {"status": "recorded", "replayed": False}

    if operation == "reserve_archive":
        if (set(fields) != {"run_id", "prepared_digest", "content_digest",
                            "channel_snapshot"}
                or len(stages) != len(STAGES)
                or fields["prepared_digest"] != stages[-1]["digest"]
                or not _hex(fields["content_digest"])):
            raise ProgressError("invalid_archive_request")
        prior_archive = run.get("archive")
        if prior_archive is not None:
            return False, {"status": "not_reserved",
                           "attempt_id": prior_archive["attempt_id"],
                           "outcome": prior_archive["outcome"],
                           "content_matches": (
                               fields["content_digest"] == prior_archive["content_digest"])}
        if (set(run["channels"]) != set(CHANNELS)
                or any(row["outcome"] not in OUTCOMES
                       for row in run["channels"].values())):
            raise ProgressError("delivery_receipts_incomplete")
        snapshot = {
            name: {k: row[k] for k in ("attempt_id", "outcome", "receipt_digest")}
            for name, row in run["channels"].items()
        }
        if fields["channel_snapshot"] != snapshot:
            raise ProgressError("archive_channel_snapshot_changed")
        attempt = uuid4().hex
        run["archive"] = {
            "attempt_id": attempt, "content_digest": fields["content_digest"],
            "prepared_digest": fields["prepared_digest"],
            "channel_snapshot": snapshot, "reserved_at": now.isoformat(),
            "outcome": "archiving", "ack_at": None, "receipt_digest": None,
        }
        return True, {
            "status": "reserved", "attempt_id": attempt,
            "channel": "archive", "report_date": day,
            "run_id": run["run_id"],
            "prepared_digest": fields["prepared_digest"],
            "content_digest": fields["content_digest"],
            "reserved_at_ms": _epoch_ms(now),
            "scope": "archive_only_no_delivery",
        }

    if operation == "archive_ack":
        archive = run.get("archive")
        if (set(fields) != {"run_id", "attempt_id", "outcome", "receipt_digest"}
                or archive is None or archive["attempt_id"] != fields["attempt_id"]
                or fields["outcome"] not in ("archived", "failed", "unknown")
                or not _hex(fields["receipt_digest"])):
            raise ProgressError("invalid_archive_ack")
        if archive["outcome"] != "archiving":
            if (archive["outcome"] == fields["outcome"]
                    and archive["receipt_digest"] == fields["receipt_digest"]):
                return False, {"status": "recorded", "replayed": True}
            raise ProgressError("archive_outcome_conflict")
        archive.update(outcome=fields["outcome"], ack_at=now.isoformat(),
                       receipt_digest=fields["receipt_digest"])
        return True, {"status": "recorded", "replayed": False}

    channel = fields.get("channel")
    if channel not in CHANNELS:
        raise ProgressError("invalid_report_channel")
    prior = run["channels"].get(channel)
    if operation == "reserve":
        if (set(fields) != {"run_id", "channel", "prepared_digest"}
                or len(stages) != len(STAGES)
                or fields["prepared_digest"] != stages[-1]["digest"]):
            raise ProgressError("prepared_report_unverified")
        if prior is not None:
            return False, {"status": "not_reserved", "channel": channel,
                           "attempt_id": prior["attempt_id"],
                           "outcome": prior["outcome"]}
        attempt = uuid4().hex
        run["channels"][channel] = {
            "attempt_id": attempt, "reserved_at": now.isoformat(),
            "outcome": "sending", "receipt_digest": None, "ack_at": None,
        }
        return True, {
            "status": "reserved", "channel": channel,
            "attempt_id": attempt, "report_date": day,
            "run_id": run["run_id"],
            "prepared_digest": fields["prepared_digest"],
            "reserved_at_ms": _epoch_ms(now),
        }
    if operation == "reconcile":
        # Internal only. The caller independently verifies the final receipt;
        # a hash is an identity check, not proof of delivery by itself.
        if (set(fields) != {"run_id", "channel", "attempt_id", "outcome",
                            "receipt_digest", "unknown_digest"}
                or prior is None or prior["attempt_id"] != fields["attempt_id"]
                or fields["outcome"] not in ("delivered", "failed")
                or not _hex(fields["unknown_digest"])
                or not _hex(fields["receipt_digest"])
                or fields["unknown_digest"] == fields["receipt_digest"]):
            raise ProgressError("invalid_reconciliation_request")
        if prior["outcome"] != "unknown":
            if (prior.get("prior_unknown", {}).get("receipt_digest")
                    == fields["unknown_digest"]
                    and prior["outcome"] == fields["outcome"]
                    and prior["receipt_digest"] == fields["receipt_digest"]):
                return False, {"status": "recorded", "replayed": True}
            raise ProgressError("channel_outcome_conflict")
        if prior["receipt_digest"] != fields["unknown_digest"]:
            raise ProgressError("unknown_receipt_mismatch")
        if now < _stamp(prior["ack_at"]):
            raise ProgressError("reconciliation_clock_reversed")
        prior["prior_unknown"] = {
            "receipt_digest": prior["receipt_digest"], "ack_at": prior["ack_at"],
        }
        prior.update(outcome=fields["outcome"], ack_at=now.isoformat(),
                     receipt_digest=fields["receipt_digest"])
        return True, {"status": "recorded", "replayed": False}
    if operation == "ack":
        if (set(fields) != {"run_id", "channel", "attempt_id", "outcome",
                            "receipt_digest"}
                or prior is None or prior["attempt_id"] != fields["attempt_id"]
                or fields["outcome"] not in OUTCOMES
                or not _hex(fields["receipt_digest"])):
            raise ProgressError("invalid_report_ack")
        if prior["outcome"] != "sending":
            if (prior["outcome"] == fields["outcome"]
                    and prior["receipt_digest"] == fields["receipt_digest"]):
                return False, {"status": "recorded", "replayed": True}
            raise ProgressError("channel_outcome_conflict")
        prior.update(outcome=fields["outcome"], ack_at=now.isoformat(),
                     receipt_digest=fields["receipt_digest"])
        return True, {"status": "recorded", "replayed": False}
    raise ProgressError("unknown_progress_operation")


def progress(root, day, operation, *, now=None, **fields):
    """Internal transition. Only a fresh, verified reserve may permit sending.

    A pending reservation is never released automatically, even after timeout
    or restart. A failed/unknown outcome never authorizes a new attempt.
    """
    changed = False
    try:
        report_day = _day(day)
        path, lock = _paths(root)
        with lock:
            clock = _clock(now)
            if operation not in ("inspect", "ack", "reconcile", "archive_ack") and (
                    clock.date() != report_day or clock.hour < 15):
                raise ProgressError("not_current_report_window")
            runs = _read(path)
            deadline = None
            if operation == "reserve" and (
                    "verified_at" in fields or "screening_valid_before" in fields):
                verified = _stamp(fields.pop("verified_at", None))
                deadline = _stamp(fields.pop("screening_valid_before", None))
                after_read = _clock(now)
                if (verified.date() != report_day or verified.hour < 15
                        or after_read.date() != report_day
                        or after_read < clock or not verified <= after_read < deadline):
                    raise ProgressError("reservation_screening_expired_or_clock_changed")
                clock = after_read
            changed, result = _transition(runs, day, operation, fields, clock)
            if changed:
                _validate_run(day, runs[day])
                if deadline is not None:
                    before_write = _clock(now)
                    if (before_write.date() != report_day
                            or not clock <= before_write < deadline):
                        # The transition has only changed the in-memory document.
                        changed = False
                        raise ProgressError("reservation_expired_before_journal_write")
                _write(path, runs)
            return result
    except Timeout:
        return {"status": "blocked", "reason": "progress_busy"}
    except ProgressError as exc:
        return {"status": "blocked", "reason": str(exc),
                "write_uncertain": changed, "retry_safe": False}
    except (OSError, TypeError, ValueError, ArithmeticError, RecursionError):
        return {"status": "unavailable", "reason": "progress_storage_unverified",
                "write_uncertain": changed, "retry_safe": False}