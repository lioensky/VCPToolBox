"""Pure follow-up transitions; callers serialize and persist writes under lock.

A lease token identifies one attempt, not a trade, plan approval or execution.
These transitions do not acquire locks, call tools or publish plans.
"""
import math
from uuid import uuid4


def work_key(intent):
    """Identify work by the committed booking event, never by ticker alone."""
    fields = ("domain", "event_id", "position_id", "work_kind")
    values = [intent.get(name) for name in fields]
    if any(not isinstance(value, str) or not value.strip() for value in values):
        raise ValueError("incomplete booking follow-up identity")
    if values[0] not in ("real", "paper"):
        raise ValueError("invalid booking follow-up domain")
    return tuple(values)


def _time(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("invalid follow-up clock")
    return value


def claim(intent, state, *, now, lease_seconds):
    """Return a new leased state, or None if busy or already terminal."""
    key = work_key(intent)
    now, lease_seconds = _time(now), _time(lease_seconds)
    if not lease_seconds:
        raise ValueError("lease duration must be positive")
    expires_at = _time(now + lease_seconds)
    attempt = 1
    if state is not None:
        if not isinstance(state, dict) or state.get("work_key") != list(key):
            raise ValueError("follow-up state identity mismatch")
        if state.get("status") in ("completed", "needs_review", "evidence_ready"):
            return None
        if state.get("status") != "leased":
            raise ValueError("invalid follow-up state")
        if _time(state.get("expires_at")) > now:
            return None
        previous = state.get("attempt")
        if type(previous) is not int or previous < 1:
            raise ValueError("invalid follow-up attempt")
        attempt = previous + 1
    return {"work_key": list(key), "status": "leased", "attempt": attempt,
            "lease_token": uuid4().hex, "claimed_at": now,
            "expires_at": expires_at}


def finish(intent, state, *, lease_token, now, status, reason=None):
    """Accept only the currently leased attempt. None means no write."""
    key = work_key(intent)
    now = _time(now)
    if status not in ("completed", "needs_review", "evidence_ready"):
        raise ValueError("invalid follow-up outcome")
    if status == "needs_review" and (not isinstance(reason, str) or not reason.strip()):
        raise ValueError("review reason required")
    if reason is not None and (not isinstance(reason, str) or len(reason) > 256):
        raise ValueError("invalid follow-up reason")
    if (not isinstance(state, dict) or state.get("work_key") != list(key)
            or state.get("status") != "leased"
            or not isinstance(lease_token, str) or not lease_token
            or state.get("lease_token") != lease_token
            or _time(state.get("expires_at")) <= now
            or _time(state.get("claimed_at")) > now):
        return None
    result = {k: v for k, v in state.items() if k not in ("lease_token", "expires_at")}
    result.update(status=status, finished_at=now)
    if reason is not None:
        result["reason"] = reason
    return result