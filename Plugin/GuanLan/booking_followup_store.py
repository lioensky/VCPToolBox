"""Internal real booking follow-up store; no default root, dispatch or plan writes."""

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

from filelock import Timeout

from booking_followup_state import claim, finish, work_key
from ledger_io import atomic_write_json
from ledger_recovery import RecoveryError
from real_ledger import REAL_LIFECYCLE_NAME, RealRecoveryStore
from sell_checker import (
    _CHINA, _PLAN_FILES, _read_evidence_rows, _time,
    read_sell_snapshot, select_exit_plan,
)


_STATE = "real_booking_followup_state.json"
_CLOSE_WORK = "real_close_review_work.json"
_ACTIVE_WORK = frozenset({
    "initial_exit_plan_review", "increased_position_review",
    "remaining_position_review", "daily_position_review",
})
_HISTORY_WORK = frozenset({"sale_evaluation", "closed_position_review"})
_LEDGER_NAMES = {"positions.json", "trades.json", "account.json", _CLOSE_WORK}


def _canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False,
                      allow_nan=False, separators=(",", ":"))


def _objects(raw, *, lines=False, positions=False):
    if raw is None:
        raise ValueError("follow-up source missing")
    if lines:
        value = [json.loads(line) for line in raw.decode("utf-8").splitlines()
                 if line.strip()]
    else:
        value = json.loads(raw)
        if positions:
            value = value.get("positions") if isinstance(value, dict) else None
    if not isinstance(value, list) or any(not isinstance(row, dict) for row in value):
        raise ValueError("invalid follow-up source")
    return value


def _plan_at_sale(root, position, fill, execution, *, now):
    stamp = _time(fill.get("executed_at"))
    if stamp is None:
        return {"status": "unknown", "reason": "execution_time_unverified"}
    if (not isinstance(execution, dict)
            or _time(execution.get("executed_at")) != stamp
            or stamp > datetime.fromtimestamp(now, timezone.utc)
            or fill.get("date") != stamp.astimezone(_CHINA).date().isoformat()):
        return {"status": "unknown", "reason": "execution_time_conflict"}

    source = _read_evidence_rows(root / _PLAN_FILES["real"], jsonl=True)
    if source["status"] == "missing":
        return {"status": "unconfirmed", "reason": "no_exit_plan_source"}
    if source["status"] != "ok":
        return {"status": "unavailable", "reason": "exit_plan_source_unreadable"}
    selected = select_exit_plan(source["rows"], dict(position, domain="real"), as_of=stamp)
    if selected["status"] == "ok" and selected["plan"].get("symbol") != fill.get("symbol"):
        return {"status": "unavailable", "reason": "exit_plan_symbol_mismatch"}
    return selected


def _work_events(store):
    raw_events = store._read(REAL_LIFECYCLE_NAME)
    raw_close = store._read(_CLOSE_WORK)
    return (([] if raw_events is None else _objects(raw_events, lines=True))
            + ([] if raw_close is None else _objects(raw_close)))


def _basis(store, lock, key, *, now):
    domain, event_id, position_id, kind = key
    events = _work_events(store)
    matches = [event for event in events if event.get("event_id") == event_id]
    if not matches:
        return None, "no_committed_followup"
    if len(matches) != 1:
        raise ValueError("duplicate lifecycle identity")
    event = matches[0]
    intents = event.get("followup_intents", ())
    if (event.get("domain") != domain or event.get("position_id") != position_id
            or not isinstance(intents, list) or kind not in intents):
        return None, "no_committed_followup"
    symbol = event.get("symbol")
    positions = _objects(store._read("positions.json"), positions=True)
    matching = [row for row in positions if row.get("position_id") == position_id]
    trades = _objects(store._read("trades.json"))
    executions = [row for row in trades if row.get("position_id") == position_id
                  and row.get("action") in ("buy", "sell")]
    fills = [row for row in executions if row.get("event_id") == event_id]
    daily = kind == "daily_position_review"
    if (len(matching) != 1 or (not daily and len(fills) != 1)
            or (daily and event.get("event_type") != "DAILY_POSITION_REVIEW")
            or matching[0].get("symbol") != symbol
            or any(row.get("symbol") != symbol for row in executions)):
        return None, "position_or_execution_unverified"
    position, fill = matching[0], None if daily else fills[0]
    if kind in _ACTIVE_WORK:
        if position.get("status") != "active":
            return None, "position_no_longer_active"
        active = read_sell_snapshot(
            store.root, lock, domain=domain, symbol=symbol,
            as_of=datetime.fromtimestamp(now, timezone.utc))
        if (active.get("status") != "ok"
                or active.get("position", {}).get("position_id") != position_id
                or active.get("exit_plan", {}).get("status") not in ("ok", "unconfirmed")
                or active.get("trade_source_status") != "ok"
                or active.get("trigger_evidence", {}).get("status") not in ("ok", "missing")):
            return None, "active_basis_unverified"
        return {"event": event, "executions": executions,
                "position": active["position"], "exit_plan": active["exit_plan"],
                "trigger_evidence": active["trigger_evidence"],
                "portfolio_positions": active["portfolio_positions"]}, None
    if fill.get("action") != "sell":
        return None, "sale_evidence_unverified"
    if kind == "closed_position_review":
        if position.get("status") != "closed":
            return None, "position_not_closed"
        return {"event": event, "position": position, "executions": executions}, None
    # A later sale or reopening does not change which cycle this fill belongs to.
    plan_at_execution = _plan_at_sale(
        store.root, position, fill, event.get("execution"), now=now)
    return {"event": event, "execution": fill,
            "plan_at_execution": plan_at_execution}, None


def _ready_evidence_obsolete(store, lock, key, state, *, now):
    """Only proven basis changes or confirmed closure invalidate ready evidence."""
    if key[-1] not in _ACTIVE_WORK or "assessment" in state:
        return False
    basis, issue = _basis(store, lock, key, now=now)
    if issue:
        return issue == "position_no_longer_active"
    digest = state.get("basis_digest")
    if not isinstance(digest, str) or len(digest) != 64:
        raise ValueError("invalid ready evidence digest")
    return hashlib.sha256(_canonical(basis).encode("utf-8")).hexdigest() != digest


def _closing_retry_due(event, state, *, now):
    """Reserve later retry opportunities for delayed same-day daily data.

    The existing runner still owns discovery. These are earliest eligible
    times, not a promise to wake or complete at the exact minute.
    """
    import math
    attempt, finished = state.get("attempt"), state.get("finished_at")
    if (type(now) not in (int, float) or not math.isfinite(now)
            or type(attempt) is not int or not 1 <= attempt < 4
            or type(finished) not in (int, float) or not math.isfinite(finished)
            or not 0 <= finished <= now - 300
            or state.get("status") != "needs_review"
            or state.get("reason") != "target_day_official_close_unverified"
            or "assessment" in state
            or event.get("event_type") != "DAILY_POSITION_REVIEW"):
        return False
    local = datetime.fromtimestamp(now, _CHINA)
    if (event.get("trade_date") != local.date().isoformat()
            or datetime.fromtimestamp(finished, _CHINA).date() != local.date()):
        return False
    earliest = ((15, 35), (17, 30), (20, 0))[attempt - 1]
    return (local.hour, local.minute) >= earliest


def advance(root, lock, intent, *, now, lease_seconds=None, lease_token=None,
            outcome=None, reason=None, evidence=None):
    """Claim or finish under the shared lock. Only vetted internal callers use it."""
    key = work_key(intent)
    if key[0] != "real" or key[-1] not in (_ACTIVE_WORK | _HISTORY_WORK):
        return {"status": "rejected", "reason": "unsupported_followup"}
    finishing = outcome is not None
    if type(now) not in (int, float) or not 0 <= now < 253402300799:
        return {"status": "rejected", "reason": "invalid_followup_clock"}
    if finishing and outcome in ("completed", "evidence_ready"):
        try:
            if not isinstance(evidence, dict) or not evidence or len(_canonical(evidence).encode("utf-8")) > 262144:
                raise ValueError("invalid result payload")
        except (TypeError, ValueError, OverflowError):
            return {"status": "rejected", "reason": "invalid_followup_evidence"}
    root = Path(root)
    try:
        with lock.acquire(timeout=2):
            store = RealRecoveryStore(root, _LEDGER_NAMES | {_STATE})
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            raw = store._read(_STATE)
            states = {} if raw is None else json.loads(raw)
            if not isinstance(states, dict):
                raise ValueError("invalid follow-up state store")
            index = _canonical(key)
            state = states.get(index)
            if finishing:
                result = finish(intent, state, lease_token=lease_token, now=now,
                                status=outcome, reason=reason)
                if result is None:
                    return {"status": "conflict", "reason": "lease_no_longer_current"}
            else:
                if isinstance(state, dict) and state.get("status") == "not_applicable":
                    if state.get("work_key") != list(key):
                        raise ValueError("follow-up state identity mismatch")
                    return {"status": "not_applicable", "reason": "position_no_longer_active"}
                candidate = state
                if isinstance(state, dict) and state.get("status") == "evidence_ready":
                    if state.get("work_key") != list(key):
                        raise ValueError("follow-up state identity mismatch")
                    if _ready_evidence_obsolete(store, lock, key, state, now=now):
                        candidate = {"work_key": list(key), "status": "leased",
                                     "attempt": state.get("attempt"), "expires_at": now}
                if (key[-1] == "daily_position_review" and isinstance(state, dict)
                        and state.get("status") == "needs_review"):
                    if state.get("work_key") != list(key):
                        raise ValueError("follow-up state identity mismatch")
                    event_basis, issue = _basis(store, lock, key, now=now)
                    if not issue and _closing_retry_due(event_basis["event"], state, now=now):
                        candidate = {"work_key": list(key), "status": "leased",
                                     "attempt": state["attempt"], "expires_at": now}
                result = claim(intent, candidate, now=now, lease_seconds=lease_seconds)
                if result is None:
                    return {"status": state["status"], "reason": "already_claimed_or_terminal"}
            basis, issue = _basis(store, lock, key, now=now)
            if issue:
                if issue == "position_no_longer_active":
                    terminal = finish(
                        intent, result, lease_token=result["lease_token"], now=now,
                        status="needs_review", reason=issue) if not finishing else result
                    terminal.update(status="not_applicable", reason=issue)
                    states[index] = terminal
                    atomic_write_json(store._path(_STATE), states)
                    return {"status": "not_applicable", "reason": issue}
                return {"status": "blocked", "reason": issue}
            digest = hashlib.sha256(_canonical(basis).encode("utf-8")).hexdigest()
            if finishing and state.get("basis_digest") != digest:
                # Release only this validated lease. A fresh claimant gets a
                # new token and a fresh snapshot; this payload is not stored.
                states[index] = dict(state, expires_at=now)
                atomic_write_json(store._path(_STATE), states)
                return {"status": "conflict", "reason": "followup_basis_changed"}
            result["basis_digest"] = digest
            if finishing and outcome in ("completed", "evidence_ready"):
                result["evidence"] = evidence
            states[index] = result
            atomic_write_json(store._path(_STATE), states)
            return {"status": result["status"], "state": result,
                    **({} if finishing else {"basis": basis})}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError, RecoveryError):
        return {"status": "unavailable", "reason": "followup_store_unavailable"}

def discover(root, lock, *, now, limit=32):
    """List eligible committed work; advance() remains the only claim authority."""
    if (type(now) not in (int, float) or not 0 <= now < 253402300799
            or type(limit) is not int or not 1 <= limit <= 128):
        return {"status": "rejected", "reason": "invalid_followup_discovery_parameters"}
    try:
        with lock.acquire(timeout=2):
            store = RealRecoveryStore(Path(root), _LEDGER_NAMES | {_STATE})
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            events = _work_events(store)
            raw_states = store._read(_STATE)
            if not events and raw_states is not None:
                raise ValueError("follow-up state without work source")
            states = {} if raw_states is None else json.loads(raw_states)
            if not isinstance(states, dict):
                raise ValueError("invalid follow-up state store")
            seen = set()
            items = []
            has_more = False
            for event in events:
                if "followup_intents" not in event:
                    continue
                intents = event["followup_intents"]
                if not isinstance(intents, list) or not intents:
                    raise ValueError("invalid follow-up intents")
                for kind in intents:
                    if not isinstance(kind, str) or kind not in (_ACTIVE_WORK | _HISTORY_WORK):
                        raise ValueError("invalid follow-up kind")
                    intent = {k: event.get(k) for k in ("domain", "event_id", "position_id")}
                    intent["work_kind"] = kind
                    key = work_key(intent)
                    if key[0] != "real" or key in seen:
                        raise ValueError("invalid or duplicate committed follow-up")
                    seen.add(key)
                    index = _canonical(key)
                    if index in states:
                        state = states[index]
                        if not isinstance(state, dict) or state.get("work_key") != list(key):
                            raise ValueError("follow-up state identity mismatch")
                        status = state.get("status")
                        if status in ("completed", "not_applicable"):
                            continue
                        if status == "needs_review":
                            if kind != "daily_position_review" or not _closing_retry_due(event, state, now=now):
                                continue
                        elif status == "evidence_ready":
                            if not _ready_evidence_obsolete(store, lock, key, state, now=now):
                                continue
                        else:
                            expires = state.get("expires_at")
                            if (status != "leased" or type(expires) not in (int, float)
                                    or not 0 <= expires < 253402300799):
                                raise ValueError("invalid follow-up lease")
                            if expires > now:
                                continue
                    if len(items) < limit:
                        items.append(intent)
                    else:
                        has_more = True
            return {"status": "ok", "items": items, "has_more": has_more}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError):
        return {"status": "unavailable", "reason": "followup_discovery_unavailable"}

def read_for_review(root, lock, intent, *, now):
    """Read evidence for one committed intent without granting a write lease."""
    try:
        key = work_key(intent)
        if (key[0] != "real" or key[-1] not in (_ACTIVE_WORK | _HISTORY_WORK)
                or type(now) not in (int, float) or not 0 <= now < 253402300799):
            return {"status": "rejected", "reason": "invalid_review_selector"}
    except (AttributeError, ValueError, TypeError):
        return {"status": "rejected", "reason": "invalid_review_selector"}

    try:
        with lock.acquire(timeout=2):
            store = RealRecoveryStore(Path(root), _LEDGER_NAMES | {_STATE})
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            raw = store._read(_STATE)
            states = {} if raw is None else json.loads(raw)
            if not isinstance(states, dict):
                raise ValueError("invalid follow-up state store")
            index = _canonical(key)
            if index not in states:
                _, issue = _basis(store, lock, key, now=now)
                if issue:
                    return {"status": "blocked", "reason": issue}
                return {"status": "pending", "reason": "evidence_not_collected"}
            state = states[index]
            if not isinstance(state, dict) or state.get("work_key") != list(key):
                raise ValueError("follow-up state identity mismatch")
            status = state.get("status")
            if status not in ("leased", "needs_review", "not_applicable", "completed", "evidence_ready"):
                raise ValueError("invalid follow-up status")
            result = {"status": status, "work_key": list(key)}
            if status != "evidence_ready":
                if isinstance(state.get("reason"), str):
                    result["reason"] = state["reason"]
                assessment = state.get("assessment")
                if isinstance(assessment, dict) and status in ("completed", "needs_review"):
                    return dict(result, assessment=assessment, assessed_at=state.get("assessed_at"),
                                review_digest=state.get("review_digest"),
                                scope="recorded_assessment_not_plan_publication")
                return result
            basis, issue = _basis(store, lock, key, now=now)
            if issue:
                return {"status": "blocked", "reason": issue}
            digest = hashlib.sha256(_canonical(basis).encode("utf-8")).hexdigest()
            if digest != state.get("basis_digest"):
                return {"status": "stale", "reason": "followup_basis_changed"}
            evidence = state.get("evidence")
            if not isinstance(evidence, dict) or not evidence:
                raise ValueError("invalid follow-up evidence")
            return dict(result, evidence=evidence, basis_digest=digest,
                        collected_at=state.get("finished_at"), scope="evidence_not_final_decision")
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError):
        return {"status": "unavailable", "reason": "followup_review_evidence_unavailable"}

def _closed_review_params(decision, state, key):
    """Adapt a completed closed-position assessment to the existing review schema."""
    return {
        "request_id": "followup.closed." + hashlib.sha256(
            _canonical([list(key), state.get("review_digest")]).encode("utf-8")).hexdigest(),
        "domain": "real", "position_id": key[2],
        "plan_adherence": decision["plan_adherence"],
        "thesis_verification": decision["rationale"],
        "lesson_hypothesis": decision["lesson"],
        "competing_explanation": "followup_closed_position_review",
    }


def submit_review(root, lock, intent, *, now, basis_digest, decision):
    """Save a final assessment against collected evidence; never publish a plan.

    A completed closed-position assessment is archived into reviews.jsonl in the
    same call. Archival failure leaves the assessment recorded and is surfaced
    through list_review_work; it never blocks or rewrites a committed fill.
    """
    import re

    rejected = {"status": "rejected", "reason": "invalid_followup_decision"}
    try:
        key = work_key(intent)
        kind = key[-1]
        if (key[0] != "real" or kind not in (_ACTIVE_WORK | _HISTORY_WORK)
                or type(now) not in (int, float) or not 0 <= now < 253402300799
                or not isinstance(basis_digest, str)
                or re.fullmatch(r"[0-9a-f]{64}", basis_digest) is None
                or not isinstance(decision, dict)):
            return rejected

        def text(value, limit=2000):
            return isinstance(value, str) and 0 < len(value.strip()) <= limit

        verdict = decision.get("verdict")
        if kind in _ACTIVE_WORK:
            if verdict not in ("maintain", "propose_revision", "needs_review"):
                return rejected
            keys = {"verdict", "rationale"} | ({"proposal"} if verdict == "propose_revision" else set())
            if set(decision) != keys or not text(decision.get("rationale")):
                return rejected
            if verdict == "propose_revision":
                from sell_exit_plan import _validated

                proposal = _validated(decision["proposal"])
                if proposal is None or proposal["position_id"] != key[2]:
                    return rejected
        else:
            if (set(decision) != {"verdict", "rationale", "plan_adherence", "lesson"}
                    or verdict not in ("evaluated", "needs_review")
                    or decision["plan_adherence"] not in ("followed_plan", "broke_plan", "unknown")
                    or not text(decision["rationale"]) or not text(decision["lesson"])):
                return rejected

        encoded = _canonical(decision).encode("utf-8")
        if len(encoded) > 16384:
            return rejected
        review_digest = hashlib.sha256(encoded).hexdigest()
    except (AttributeError, TypeError, ValueError, OverflowError, RecursionError):
        return rejected

    try:
        with lock.acquire(timeout=2):
            store = RealRecoveryStore(Path(root), _LEDGER_NAMES | {_STATE})
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            raw = store._read(_STATE)
            states = {} if raw is None else json.loads(raw)
            if not isinstance(states, dict):
                raise ValueError("invalid follow-up state store")
            index = _canonical(key)
            state = states.get(index)
            if not isinstance(state, dict) or state.get("work_key") != list(key):
                return {"status": "blocked", "reason": "followup_evidence_not_ready"}
            if "assessment" in state:
                if (state.get("basis_digest") == basis_digest
                        and state.get("review_digest") == review_digest
                        and state["assessment"] == decision):
                    return {"status": "recorded", "replayed": True, "work_key": list(key),
                            "verdict": verdict, "scope": "assessment_only_no_plan_publication"}
                return {"status": "conflict", "reason": "followup_already_assessed"}
            if state.get("status") != "evidence_ready" or state.get("basis_digest") != basis_digest:
                return {"status": "conflict", "reason": "followup_evidence_not_current"}

            basis, issue = _basis(store, lock, key, now=now)
            if issue:
                return {"status": "blocked", "reason": issue}
            current_digest = hashlib.sha256(_canonical(basis).encode("utf-8")).hexdigest()
            if current_digest != basis_digest:
                return {"status": "stale", "reason": "followup_basis_changed"}
            if verdict == "maintain" and basis["exit_plan"]["status"] != "ok":
                return {"status": "rejected", "reason": "no_effective_plan_to_maintain"}
            if verdict == "propose_revision":
                from sell_exit_plan import validate_proposal_against_prev
                selected = basis["exit_plan"]
                prev_plan = selected["plan"] if selected["status"] == "ok" else None
                version = prev_plan["version"] if prev_plan is not None else 0
                if proposal["expected_version"] != version:
                    return {"status": "conflict", "reason": "exit_plan_revision_changed"}
                today_iso = datetime.fromtimestamp(now, _CHINA).date().isoformat()
                proposal_issue = validate_proposal_against_prev(
                    root, domain=key[0], position=basis["position"],
                    prev_plan=prev_plan, row=proposal, today_iso=today_iso,
                )
                if proposal_issue is not None:
                    return proposal_issue

            states[index] = dict(state,
                                 status="needs_review" if verdict == "needs_review" else "completed",
                                 assessment=decision, assessed_at=now, review_digest=review_digest)
            atomic_write_json(store._path(_STATE), states)
        result = {"status": "recorded", "replayed": False, "work_key": list(key),
                  "verdict": verdict, "scope": "assessment_only_no_plan_publication"}
        if kind == "closed_position_review" and verdict == "evaluated":
            result["archive"] = archive_closed_review(
                root, lock, key, state=states[index], decision=decision)
        return result
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError, RecursionError):
        return {"status": "unavailable", "reason": "followup_assessment_write_unconfirmed"}


def archive_closed_review(root, lock, key, *, state, decision):
    """Archive one completed closed-position review; idempotent per position cycle."""
    from decision_audit import review_submit

    if (key[-1] != "closed_position_review" or decision.get("verdict") != "evaluated"
            or state.get("assessment") != decision):
        return {"status": "rejected", "reason": "closed_review_not_assessed"}
    try:
        result = review_submit(root, lock, _closed_review_params(decision, state, key))
    except Exception:
        return {"status": "unavailable", "reason": "closed_review_archive_unconfirmed"}
    if isinstance(result, dict) and result.get("status") in ("recorded", "conflict"):
        # review_submit replays the first receipt for a repeated request_id, so a
        # replayed "recorded" must not be reported as a newly written archive.
        already = closed_review_archive_state(root, key[2])
        repeated = (already.get("status") == "recorded"
                    and (already.get("review_id") == (result.get("review") or {}).get("review_id")
                         or result["status"] == "conflict"))
        return {"status": "already_recorded" if repeated else "recorded",
                "archive_status": result["status"],
                "review_id": (result.get("review") or {}).get("review_id")}
    return {"status": "unavailable", "reason": "closed_review_archive_failed"}


def closed_review_archive_state(root, position_id):
    """Read-only archive state for one closed-position cycle."""
    rows = _read_evidence_rows(Path(root) / "reviews.jsonl", jsonl=True)
    if rows["status"] == "unavailable":
        return {"status": "unavailable"}
    if rows["status"] == "missing":
        return {"status": "missing"}
    matched = [row for row in rows["rows"] or []
               if row.get("domain") == "real" and row.get("position_id") == position_id]
    if not matched:
        return {"status": "missing"}
    return {"status": "recorded", "review_id": matched[0].get("review_id")}


def retry_closed_review_archive(root, lock, intent, *, now):
    """Retry an unconfirmed archive for an already assessed closed review."""
    try:
        key = work_key(intent)
        if key[0] != "real" or key[-1] != "closed_position_review":
            return {"status": "rejected", "reason": "not_a_closed_review"}
        if type(now) not in (int, float) or not 0 <= now < 253402300799:
            return {"status": "rejected", "reason": "invalid_archive_retry_clock"}
        with lock.acquire(timeout=2):
            store = RealRecoveryStore(Path(root), _LEDGER_NAMES | {_STATE})
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            raw = store._read(_STATE)
            states = {} if raw is None else json.loads(raw)
            state = states.get(_canonical(key))
            if (not isinstance(state, dict) or state.get("work_key") != list(key)
                    or state.get("status") != "completed"
                    or not isinstance(state.get("assessment"), dict)):
                return {"status": "blocked", "reason": "closed_review_not_assessed"}
            return archive_closed_review(
                root, lock, key, state=state, decision=state["assessment"])
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError):
        return {"status": "unavailable", "reason": "closed_review_archive_retry_failed"}


def seed_daily_reviews(root, lock, *, now, verified_days):
    """Enqueue today's closing review; caller must verify exchange calendars."""
    import re
    from datetime import time

    try:
        if type(now) not in (int, float) or not 0 <= now < 253402300799:
            raise ValueError("invalid closing review clock")
        stamp = datetime.fromtimestamp(now, _CHINA)
        day = stamp.date().isoformat()
        if (stamp.time() < time(15) or not isinstance(verified_days, dict)
                or set(verified_days) - {"SSE", "SZSE"}
                or any(value != day for value in verified_days.values())):
            return {"status": "rejected", "reason": "closing_session_not_verified"}

        with lock.acquire(timeout=2):
            store = RealRecoveryStore(Path(root), _LEDGER_NAMES)
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            positions = _objects(store._read("positions.json"), positions=True)
            raw = store._read(_CLOSE_WORK)
            rows = [] if raw is None else _objects(raw)
            previous = {row["event_id"]: row for row in rows}
            if len(previous) != len(rows):
                raise ValueError("duplicate closing review identity")
            items = []
            seen = set()
            for position in positions:
                if position.get("status") != "active":
                    continue
                symbol, identity = position.get("symbol"), position.get("position_id")
                summary = {"symbol": symbol, "position_id": identity}
                if not isinstance(symbol, str) or re.fullmatch(r"[0-9]{6}", symbol) is None:
                    items.append(dict(summary, status="needs_review", reason="invalid_position_symbol"))
                    continue
                exchange = ("SSE" if symbol.startswith(("60", "68")) else
                            "SZSE" if symbol.startswith(("00", "30")) else None)
                if exchange not in verified_days:
                    items.append(dict(summary, status="needs_review", reason="exchange_session_unverified"))
                    continue
                if not isinstance(identity, str) or not identity.strip() or len(identity) > 128:
                    items.append(dict(summary, status="needs_review", reason="position_identity_unverified"))
                    continue
                if identity in seen:
                    raise ValueError("duplicate active position identity")
                seen.add(identity)
                event_id = "daily.real." + hashlib.sha256(
                    _canonical([day, identity]).encode("utf-8")).hexdigest()
                intent = {"domain": "real", "event_id": event_id,
                          "position_id": identity, "work_kind": "daily_position_review"}
                old = previous.get(event_id)
                if old is not None and (old.get("position_id"), old.get("symbol"),
                                        old.get("trade_date")) != (identity, symbol, day):
                    raise ValueError("closing review identity conflict")
                if old is None:
                    rows.append({"event_id": event_id, "event_type": "DAILY_POSITION_REVIEW",
                                 "domain": "real", "position_id": identity, "symbol": symbol,
                                 "trade_date": day, "recorded_at": stamp.isoformat(),
                                 "followup_intents": ["daily_position_review"]})
                items.append(dict(summary, status="queued" if old is None else "already_queued",
                                  intent=intent))
            queued = sum(item["status"] == "queued" for item in items)
            if queued:
                atomic_write_json(store._path(_CLOSE_WORK), rows)
            return {"status": "ok", "trade_date": day, "queued": queued,
                    "active_count": len(items), "items": items,
                    "scope": "work_registered_not_review_completed"}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return {"status": "unavailable", "reason": "daily_review_seed_unavailable"}

def list_review_work(root, lock, *, now, statuses=None, offset=0, limit=32):
    """Read committed work and persisted state; never claim, recover or publish."""
    visible = {"pending", "leased", "needs_review", "not_applicable",
               "completed", "evidence_ready"}
    if (type(now) not in (int, float) or not 0 <= now < 253402300799
            or type(offset) is not int or offset < 0
            or type(limit) is not int or not 1 <= limit <= 128
            or (statuses is not None and
                (not isinstance(statuses, list) or not statuses
                 or any(not isinstance(item, str) or item not in visible for item in statuses)))):
        return {"status": "rejected", "reason": "invalid_followup_list_parameters"}
    wanted = visible if statuses is None else set(statuses)
    try:
        with lock.acquire(timeout=2):
            store = RealRecoveryStore(Path(root), _LEDGER_NAMES | {_STATE})
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            events = _work_events(store)
            raw = store._read(_STATE)
            states = {} if raw is None else json.loads(raw)
            if not isinstance(states, dict):
                raise ValueError("invalid follow-up state store")

            items, counts, seen = [], dict.fromkeys(sorted(visible), 0), set()
            matched = 0
            from datetime import date as calendar_date
            review_today = datetime.fromtimestamp(now, _CHINA).date()
            review_buckets = {
                "historical_daily": 0,
                "current_daily": 0,
                "other_work": 0,
                "date_unverified": 0,
            }
            historical_dates = []
            historical_assessed = 0
            historical_missing_close = 0
            for event in events:
                if "followup_intents" not in event:
                    continue
                kinds = event["followup_intents"]
                if not isinstance(kinds, list) or not kinds:
                    raise ValueError("invalid follow-up intents")
                for kind in kinds:
                    if not isinstance(kind, str) or kind not in (_ACTIVE_WORK | _HISTORY_WORK):
                        raise ValueError("invalid follow-up kind")
                    intent = {k: event.get(k) for k in ("domain", "event_id", "position_id")}
                    intent["work_kind"] = kind
                    key = work_key(intent)
                    index = _canonical(key)
                    if key[0] != "real" or index in seen:
                        raise ValueError("invalid or duplicate follow-up identity")
                    seen.add(index)
                    state = states.get(index, {})
                    if (not isinstance(state, dict) or
                            (index in states and state.get("work_key") != list(key))):
                        raise ValueError("follow-up state identity mismatch")
                    status = state.get("status", "pending")
                    if not isinstance(status, str) or status not in visible:
                        raise ValueError("invalid follow-up status")
                    if status == "leased":
                        expiry = state.get("expires_at")
                        if type(expiry) not in (int, float) or not 0 <= expiry < 253402300799:
                            raise ValueError("invalid follow-up lease")
                        if expiry <= now:
                            status = "pending"
                    counts[status] += 1
                    bucket = None
                    if status == "needs_review":
                        if kind != "daily_position_review":
                            bucket = "other_work"
                        else:
                            day_text = event.get("trade_date")
                            try:
                                day = calendar_date.fromisoformat(day_text)
                                if day.isoformat() != day_text or day > review_today:
                                    raise ValueError("invalid historical review date")
                            except (ValueError, TypeError):
                                day = None
                            if day is None:
                                bucket = "date_unverified"
                            elif day == review_today:
                                bucket = "current_daily"
                            else:
                                bucket = "historical_daily"
                                historical_dates.append(day_text)
                                if isinstance(state.get("assessment"), dict):
                                    historical_assessed += 1
                                elif state.get("reason") == "target_day_official_close_unverified":
                                    historical_missing_close += 1
                        review_buckets[bucket] += 1
                    if status not in wanted:
                        continue
                    if offset <= matched < offset + limit:
                        item = {"intent": intent, "symbol": event.get("symbol"),
                                "trade_date": event.get("trade_date")
                                or (event.get("execution") or {}).get("date"),
                                "recorded_at": event.get("recorded_at"), "status": status}
                        if isinstance(state.get("reason"), str):
                            item["reason"] = state["reason"]
                        if bucket is not None:
                            item["review_bucket"] = bucket
                            item["historical_only"] = bucket == "historical_daily"
                        assessment = state.get("assessment")
                        if isinstance(assessment, dict):
                            item["verdict"] = assessment.get("verdict")
                            if kind == "closed_position_review" and status == "completed":
                                item["archive"] = closed_review_archive_state(root, key[2])
                        items.append(item)
                    matched += 1
            if set(states) - seen:
                raise ValueError("follow-up state without committed work source")
            if sum(review_buckets.values()) != counts["needs_review"]:
                raise ValueError("review bucket count mismatch")
            return {"status": "ok", "items": items, "counts": counts,
                    "matched": matched,
                    "review_classification": {
                        "as_of_date": review_today.isoformat(),
                        "needs_review_by_bucket": review_buckets,
                        "historical_oldest_date": min(historical_dates) if historical_dates else None,
                        "historical_assessed": historical_assessed,
                        "historical_close_unverified": historical_missing_close,
                        "scope": "all_committed_work_classification_only_no_status_change",
                    },
                    "next_offset": offset + limit if matched > offset + limit else None,
                    "scope": "stored_status_read_again_before_assessment"}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError, AttributeError):
        return {"status": "unavailable", "reason": "followup_status_list_unavailable"}

def confirm_review_proposal(root, lock, intent, *, now, review_digest,
                            confirmed=False, autonomous=False,
                            reason_code=None, basis_summary=None):
    """Publish one specifically approved or ratchet-eligible proposal, never a caller-supplied price."""
    import re
    from sell_exit_plan import _validated, confirm_exit_plan

    try:
        key = work_key(intent)
        if ((confirmed is True) == (autonomous is True)
                or key[0] != "real" or key[-1] not in _ACTIVE_WORK
                or type(now) not in (int, float) or not 0 <= now < 253402300799
                or not isinstance(review_digest, str)
                or re.fullmatch(r"[0-9a-f]{64}", review_digest) is None):
            return {"status": "rejected", "reason": "explicit_proposal_confirmation_required"}
        effective_reason = ("daily_review_sync" if reason_code is None else reason_code) if autonomous else reason_code
        root = Path(root)
        with lock.acquire(timeout=2):
            store = RealRecoveryStore(root, _LEDGER_NAMES | {_STATE})
            if store.journal.exists() or store.journal.is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            raw = store._read(_STATE)
            states = {} if raw is None else json.loads(raw)
            if not isinstance(states, dict):
                raise ValueError("invalid follow-up state store")
            state = states.get(_canonical(key))
            if (not isinstance(state, dict) or state.get("work_key") != list(key)
                    or state.get("status") != "completed"):
                return {"status": "blocked", "reason": "review_proposal_not_recorded"}
            assessment = state.get("assessment")
            if (not isinstance(assessment, dict) or assessment.get("verdict") != "propose_revision"
                    or state.get("review_digest") != review_digest
                    or hashlib.sha256(_canonical(assessment).encode("utf-8")).hexdigest() != review_digest):
                return {"status": "conflict", "reason": "approved_proposal_does_not_match"}
            proposal = _validated(assessment.get("proposal"))
            if proposal is None or proposal["position_id"] != key[2]:
                return {"status": "blocked", "reason": "stored_proposal_invalid"}

            ref = "followup." + hashlib.sha256(
                _canonical([key, review_digest]).encode("utf-8")).hexdigest()
            source = _read_evidence_rows(root / _PLAN_FILES["real"], jsonl=True)
            if source["status"] not in ("ok", "missing"):
                return {"status": "blocked", "reason": "exit_plan_history_unreadable"}
            previous = [row for row in source["rows"] or [] if row.get("approval_ref") == ref]
            if previous:
                fields = {k: v for k, v in proposal.items() if k != "expected_version"}
                if (len(previous) != 1 or previous[0].get("domain") != "real"
                        or previous[0].get("state") != "confirmed"
                        or previous[0].get("version") != proposal["expected_version"] + 1
                        or any(previous[0].get(k) != v for k, v in fields.items())):
                    return {"status": "conflict", "reason": "plan_approval_reference_conflict"}
                return {"status": "confirmed", "plan": previous[0], "replayed": True,
                        "scope": "original_plan_receipt_not_current_monitoring_state"}

            basis, issue = _basis(store, lock, key, now=now)
            if issue:
                return {"status": "blocked", "reason": issue}
            current_digest = hashlib.sha256(_canonical(basis).encode("utf-8")).hexdigest()
            if current_digest != state.get("basis_digest"):
                return {"status": "stale", "reason": "followup_basis_changed"}
            effective_summary = (
                basis_summary
                if basis_summary is not None
                else (str(assessment.get("rationale") or "").strip()[:500] or None)
            ) if autonomous else basis_summary
            return confirm_exit_plan(
                root, lock, domain="real", symbol=basis["position"]["symbol"], params=proposal,
                now=lambda: datetime.fromtimestamp(now, _CHINA), approval_ref=ref,
                autonomous=(autonomous is True),
                reason_code=effective_reason,
                basis_summary=effective_summary)
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, AttributeError, OverflowError, RecursionError):
        return {"status": "unavailable", "reason": "followup_plan_publication_unconfirmed"}
