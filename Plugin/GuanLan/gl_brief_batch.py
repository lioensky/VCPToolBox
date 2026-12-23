"""Dated, opt-in batch screening views. No production paths or IO on import."""
from datetime import datetime, timedelta
import hashlib
import json
import re
from uuid import uuid4

from gl_index_basis import _clock
from gl_brief_screen import (
    BatchEvidenceError, check_batch, completed_pair, project_batch,
    requested_symbols,
)

CONTRACT = "guanlan.batch_brief.v1"
TTL_SECONDS = 600


def _key(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"),
                         ensure_ascii=False, allow_nan=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _after_close(day, now):
    if now.hour < 15 or day != now.date().isoformat():
        raise BatchEvidenceError("current_closed_session_required")


def parse_view(params, cmd, *, now=None):
    view = params.get("view")
    if view not in ("brief", "evidence"):
        raise BatchEvidenceError("unknown_batch_view")
    allowed = {"view", "symbols", "report_date", "with_flow", "with_exemption"}
    if view == "evidence":
        allowed.update(("expand", "evidence_digest"))
    if set(params) - allowed or any(k in cmd for k in (
            "symbol", "symbols", "compact", "expand", "evidence_digest", "view")):
        raise BatchEvidenceError("ambiguous_batch_parameters")
    order = requested_symbols(params.get("symbols"))
    if (params.get("with_flow") is not True
            or type(params.get("with_exemption")) is not bool):
        raise BatchEvidenceError("explicit_flow_and_exemption_flags_required")
    day = params.get("report_date")
    _after_close(day, _clock(now))
    selected = digest = None
    if view == "evidence":
        selected = requested_symbols(params.get("expand"))
        digest = params.get("evidence_digest")
        if (len(selected) > 5 or not set(selected).issubset(order)
                or not isinstance(digest, str)
                or not re.fullmatch(r"[0-9a-f]{64}", digest)):
            raise BatchEvidenceError("invalid_evidence_selection")
    return {
        "view": view, "report_date": day, "symbols": list(order),
        "with_flow": True, "with_exemption": params["with_exemption"],
        "expand": selected, "digest": digest,
    }


def batch_context(view, bank_inputs, framework_hash):
    if (not isinstance(framework_hash, str)
            or not re.fullmatch(r"\[fv:[0-9a-f]{8}\]", framework_hash)
            or not isinstance(bank_inputs, str) or not bank_inputs):
        raise BatchEvidenceError("screen_framework_identity_unavailable")
    return {
        "contract": CONTRACT,
        "report_date": view["report_date"],
        "symbols": list(requested_symbols(view["symbols"])),
        "with_flow": True,
        "with_exemption": view["with_exemption"],
        "bank_inputs": bank_inputs,
        "framework_hash": framework_hash,
    }


def cache_key(context):
    return _key(context)


def _checked(raw, context):
    return check_batch(
        raw, symbols=context["symbols"],
        framework_hash=context["framework_hash"],
        with_flow=context["with_flow"],
        with_exemption=context["with_exemption"],
    )


def run_brief(req, *, batch_id, api, screen, framework_hash, resolve_code):
    """Called inside the existing runner lock and bank-input checks."""
    started = _clock()
    context = req.get("brief_context")
    if not isinstance(context, dict):
        raise BatchEvidenceError("runner_context_missing")
    view = parse_view({
        "view": "brief", "symbols": req.get("symbols"),
        "report_date": context.get("report_date"),
        "with_flow": req.get("with_flow"),
        "with_exemption": req.get("with_exemption"),
    }, {}, now=started)
    expected = batch_context(view, req.get("bank_inputs_fingerprint"),
                             framework_hash())
    if _key(context) != _key(expected) or cache_key(expected) != batch_id:
        raise BatchEvidenceError("runner_context_mismatch")
    dates = completed_pair(api, started)
    raw = screen(expected["symbols"], with_flow=True,
                 with_exemption=expected["with_exemption"], brief_evidence=True)
    batch = _checked(raw, expected)
    report = project_batch(batch, dates=dates, resolve_code=resolve_code)
    finished = _clock()
    _after_close(expected["report_date"], finished)
    if finished < started or framework_hash() != expected["framework_hash"]:
        raise BatchEvidenceError("batch_basis_changed")
    return {
        "context": expected,
        "run_id": uuid4().hex,
        "started_at": started.isoformat(),
        "finished_at": finished.isoformat(),
        "dates": list(dates),
        "original": raw,
        "content_digest": report["evidence_digest"],
    }


def project_cached(envelope, *, view, context, resolve_code, now=None):
    """Read a dated cache without starting another runner or querying markets."""
    clock = _clock(now)
    _after_close(view["report_date"], clock)
    if not isinstance(envelope, dict):
        raise BatchEvidenceError("brief_cache_invalid")
    if envelope.get("status") == "unavailable":
        raise BatchEvidenceError("screen_runner_unavailable")
    if (_key(envelope.get("context")) != cache_key(context)
            or context["symbols"] != view["symbols"]
            or context["report_date"] != view["report_date"]
            or context["with_flow"] is not view["with_flow"]
            or context["with_exemption"] is not view["with_exemption"]):
        raise BatchEvidenceError("brief_cache_context_mismatch")
    try:
        started = _clock(datetime.fromisoformat(envelope["started_at"]))
        finished = _clock(datetime.fromisoformat(envelope["finished_at"]))
    except (TypeError, ValueError, KeyError, OverflowError) as exc:
        raise BatchEvidenceError("brief_cache_clock_invalid") from exc
    _after_close(view["report_date"], started)
    _after_close(view["report_date"], finished)
    if not started <= finished <= clock or clock - finished >= timedelta(
            seconds=TTL_SECONDS):
        raise BatchEvidenceError("brief_cache_expired_or_future")
    dates = envelope.get("dates")
    if (not isinstance(dates, list) or len(dates) != 2
            or dates[1] != context["report_date"]):
        raise BatchEvidenceError("brief_cache_session_mismatch")
    run_id = envelope.get("run_id")
    content_digest = envelope.get("content_digest")
    if (not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{32}", run_id)
            or not isinstance(content_digest, str)
            or not re.fullmatch(r"[0-9a-f]{64}", content_digest)):
        raise BatchEvidenceError("brief_cache_identity_invalid")
    evidence_digest = _key({
        "batch_id": cache_key(context), "run_id": run_id,
        "started_at": started.isoformat(), "finished_at": finished.isoformat(),
        "content_digest": content_digest,
    })
    expanding = view["view"] == "evidence"
    if expanding and (view["digest"] != evidence_digest or not view["expand"]):
        raise BatchEvidenceError("batch_evidence_changed")
    if not expanding and (view["expand"] is not None or view["digest"] is not None):
        raise BatchEvidenceError("unexpected_evidence_selection")
    batch = _checked(envelope.get("original"), context)
    report = project_batch(
        batch, dates=dates, resolve_code=resolve_code,
        expand=view["expand"],
        expected_digest=content_digest if expanding else None)
    if report["evidence_digest"] != content_digest:
        raise BatchEvidenceError("brief_cache_digest_mismatch")
    report.update(view=view["view"], batch_id=cache_key(context),
                  evidence_digest=evidence_digest, run_id=run_id,
                  finished_at=finished.isoformat(), source="cache")
    return report


def blocked(reason):
    return {"status": "success", "result": {
        "status": "blocked", "reason": reason, "coverage_complete": False,
    }}