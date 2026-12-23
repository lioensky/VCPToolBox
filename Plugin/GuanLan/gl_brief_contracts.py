"""Read-only helpers for daily judgment and follow-up requests.

These helpers do not load ledgers, authenticate screening results, register
a decision, publish an exit plan or retry an operation.
"""
from datetime import datetime, timedelta, timezone
import re

CHINA = timezone(timedelta(hours=8))
SELECTOR = ("domain", "event_id", "position_id", "work_kind")
PLAN_FIELDS = ("planned_entry", "stop_loss", "target")
RECOMMENDATION_FIELDS = (
    "tier", "valid_on", "screening_scope", "entry_low", "entry_high",
    "conditions", "previous_id", "change_reason",
)


def judgment_field_issues(symbol, params):
    """Bounded field paths only; never echo arbitrary user content."""
    issues = []
    if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}", symbol):
        issues.append({"field": "symbol", "reason": "six_digit_top_level_required"})
    if not isinstance(params, dict):
        return issues + [{"field": "params", "reason": "object_required"}]
    if "symbol" in params:
        issues.append({"field": "params.symbol", "expected": "symbol",
                       "reason": "wrong_level"})
    for key in ("request_id", "domain", "record_kind", "thesis",
                "invalidation", "evidence_dims"):
        if key not in params:
            issues.append({"field": "params." + key, "reason": "required"})
    for key in RECOMMENDATION_FIELDS:
        if key in params:
            issues.append({"field": "params." + key,
                           "expected": "params.recommendation." + key,
                           "reason": "wrong_level"})
    if "recommendation" not in params:
        return issues
    rec = params["recommendation"]
    prefix = "params.recommendation."
    if not isinstance(rec, dict):
        return issues + [{"field": "params.recommendation",
                          "reason": "object_required"}]
    if "symbol" in rec:
        issues.append({"field": prefix + "symbol", "expected": "symbol",
                       "reason": "wrong_level"})
    for key in PLAN_FIELDS:
        if key in rec:
            issues.append({"field": prefix + key, "expected": "params." + key,
                           "reason": "duplicate_level" if key in params
                           else "wrong_level"})
    for key in ("tier", "valid_on", "screening_scope", "conditions"):
        if key not in rec:
            issues.append({"field": prefix + key, "reason": "required"})
    if rec.get("tier") in ("formal", "conditional"):
        for key in ("entry_low", "entry_high"):
            if rec.get(key) is None and key not in params:
                issues.append({"field": prefix + key, "reason": "required"})
        for key in ("stop_loss", "target"):
            if params.get(key) is None and key not in rec:
                issues.append({"field": "params." + key, "reason": "required"})
    if "corrects" in params:
        issues.append({"field": "params.corrects",
                       "reason": "separate_correction_from_recommendation"})
    return issues


def judgment_preflight(symbol, params, *, now=None):
    """Validate as a prospective new request, never as a prior receipt."""
    from decision_audit import _prepare_judgment, _check_judgment_dates

    base = {
        "scope": "input_and_dates_only_not_registration",
        "ledger_checked": False,
        "screening_verified": False,
        "calendar_verified": False,
        "recorded": False,
    }
    issues = judgment_field_issues(symbol, params)
    if issues:
        return dict(base, status="rejected", reason="judgment_field_errors",
                    issues=issues)
    clock = datetime.now(CHINA) if now is None else now
    if (not isinstance(clock, datetime) or clock.tzinfo is None
            or clock.utcoffset() is None):
        return dict(base, status="blocked", reason="clock_unverified")
    today = clock.astimezone(CHINA).date().isoformat()
    try:
        request_id, arguments = _prepare_judgment(symbol, params)
        _check_judgment_dates(arguments, today)
        rec = arguments.get("recommendation")
        if rec is not None and rec["valid_on"] < today:
            return dict(base, status="rejected", reason="recommendation_backdated",
                        issues=[{"field": "params.recommendation.valid_on",
                                 "reason": "before_registration_date"}])
    except (ValueError, TypeError, KeyError, ArithmeticError, RecursionError) as exc:
        # Map only fixed, known messages. Never expose raw exceptions or evidence.
        known = {
            "invalid stop, entry range or target": (
                "params.recommendation", "require_stop_below_range_below_target"),
            "entry reference outside recommendation range": (
                "params.planned_entry", "outside_entry_range"),
            "future evidence date": ("params.evidence_dims", "future_evidence"),
            "forecast window must end after registration date": (
                "params.time_window_end", "must_end_after_registration"),
            "invalid request_id": ("params.request_id", "invalid_request_id"),
            "invalid forecast": ("params.probability", "check_direction_and_probability"),
            "invalid evidence dimensions": ("params.evidence_dims", "invalid_dimensions"),
            "invalid datum provenance": ("params.evidence_dims", "require_as_of_and_summary"),
            "invalid recommendation fields or domain": (
                "params.recommendation", "check_real_domain_and_allowed_fields"),
            "research-only or rejected screening cannot become an entry": (
                "params.recommendation.screening_scope", "screened_candidate_required"),
            "recommendation revision requires an explicit parent": (
                "params.recommendation.previous_id", "parent_required"),
        }
        for name in PLAN_FIELDS:
            known["invalid " + name] = ("params." + name, "positive_number_required")
        field, reason = known.get(str(exc), ("params", "invalid_input_or_evidence"))
        return dict(base, status="rejected", reason="judgment_validation_failed",
                    issues=[{"field": field, "reason": reason}])
    return dict(base, status="validated", symbol=symbol, request_id=request_id,
                checked_on=today, record_kind=arguments["record_kind"],
                domain=arguments["domain"],
                pending_checks=["receipt_identity", "ledger_consistency",
                                "correction_or_revision_chain"])


def with_submit_template(selector, report):
    """Called only with the local store's read result, never caller evidence."""
    from booking_followup_state import work_key

    if not isinstance(report, dict):
        return {"status": "unavailable", "reason": "invalid_review_response"}
    if report.get("status") != "evidence_ready":
        return report
    try:
        if not isinstance(selector, dict) or set(selector) != set(SELECTOR):
            raise ValueError("invalid_selector")
        key = work_key(selector)
        digest = report.get("basis_digest")
        if (key[0] != "real" or any(len(v) > 128 for v in key)
                or report.get("work_key") != list(key)
                or report.get("scope") != "evidence_not_final_decision"
                or not isinstance(report.get("evidence"), dict)
                or not report["evidence"]
                or not isinstance(digest, str)
                or not re.fullmatch(r"[0-9a-f]{64}", digest)
                or digest == key[1]):
            raise ValueError("unverified_evidence")
    except (ValueError, TypeError, AttributeError):
        return {"status": "blocked", "reason": "review_template_identity_unverified"}
    return dict(report, submit_template={
        "command": "booking_followup_review_submit",
        "params": {**dict(zip(SELECTOR, key)),
                   "basis_digest": digest, "decision": None},
    }, template_scope="decision_required_original_basis_only_no_plan_publication")