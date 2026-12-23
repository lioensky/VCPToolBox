"""Internal report composition and pre-reservation checks.

The host must supply freshly collected facts and independently reviewed
commentary. This module does not authenticate arbitrary analyst claims,
perform channel lookup, choose recipients, or send any message.
"""
from copy import deepcopy

from gl_brief_plain import render_plain
from gl_brief_runs import CHANNELS, fingerprint, progress
from gl_brief_snapshot import SnapshotError

SCHEMA = "guanlan.daily_copy.v1"
DISCLAIMER = "观澜分析仅供翔个人参考，请勿转发。"
SECTIONS = ("market", "real", "paper", "selection", "notes")
HEADINGS = (
    "一、大盘与自选",
    "二、实盘持仓与下一交易日操作",
    "三、GL-JCL模拟盘自主管理",
    "四、下一交易日双轨研究与推荐",
    "系统备注",
)
SHORT_SECTIONS = ("risk", "pending", "paper", "selection")
SHORT_LABELS = ("实盘风险", "待确认", "模拟盘待办", "选股结论")


def _text(value, limit, *, single_line=False):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise SnapshotError("report_text_invalid")
    text = value.replace("\r\n", "\n").strip()
    if (any(not c.isprintable() and c != "\n" for c in text)
            or (single_line and "\n" in text)
            or any(marker in text for marker in (
                "|", "【实盘账户", "【模拟盘账户", "【观澜日报】",
                DISCLAIMER, "<<<[", "```"))):
        raise SnapshotError("report_text_boundary_invalid")
    return text


def _sections(values, keys, *, short=False):
    if not isinstance(values, dict) or set(values) != set(keys):
        raise SnapshotError("report_sections_incomplete")
    return {k: _text(values[k], 180 if short else 6000, single_line=short)
            for k in keys}


def compose_copy(trusted_facts, reviewed_sections, reviewed_summary):
    """Produce the two exact channel texts. This is not a send permit."""
    plain = render_plain(trusted_facts)
    day = plain["report_date"]
    sections = _sections(reviewed_sections, SECTIONS)
    short = _sections(reviewed_summary, SHORT_SECTIONS, short=True)
    blocks = plain["blocks"]
    partial = (trusted_facts["status"] != "ok"
               or trusted_facts["account_data_complete"] is not True)
    label = "（数据有缺项）" if partial else ""
    parts = [f"观澜日报 · {day}{label}"]
    for key, heading in zip(SECTIONS, HEADINGS):
        body = sections[key]
        if key in ("real", "paper"):
            body = blocks[key] + "\n\n" + body
        parts.append(heading + "\n" + body)
    parts.append(DISCLAIMER)
    mail = {
        "subject": f"【观澜日报】{day} 自选股盘点",
        "body": "\n\n".join(parts),
        "priority": "low",
        "senderName": "观澜",
    }
    summary = [f"观澜日报 · {day}{label}"]
    for key, title in zip(SHORT_SECTIONS, SHORT_LABELS):
        summary.append(title + "：" + short[key])
    if not trusted_facts["paper"]["account"].get("performance_verified", False):
        summary.append("模拟盘绩效未完整核验。")
    wecom = {"body": "\n".join(summary)}
    if len(wecom["body"].encode("utf-8")) > 1800:
        raise SnapshotError("report_summary_too_long")
    return {
        "schema": SCHEMA, "report_date": day,
        "business_digest": plain["business_digest"],
        "channels": {"email": mail, "wecom": wecom},
        "account_data_complete": trusted_facts["account_data_complete"],
        "scope": "account_arithmetic_and_exact_copy_not_analyst_claims",
    }


def verify_copy(trusted_facts, reviewed_sections, reviewed_summary, candidate):
    """Rebuild both channels rather than checking a caller-supplied hash."""
    try:
        canonical = compose_copy(trusted_facts, reviewed_sections, reviewed_summary)
        if (not isinstance(candidate, dict) or candidate != canonical
                or fingerprint(candidate) != fingerprint(canonical)):
            return {"status": "blocked", "reason": "report_copy_changed"}
        return {
            "status": "verified", "report_date": canonical["report_date"],
            "business_digest": canonical["business_digest"],
            "prepared_digest": fingerprint(canonical),
            "scope": canonical["scope"],
        }
    except (ValueError, TypeError, KeyError, ArithmeticError, RecursionError):
        return {"status": "blocked", "reason": "report_source_unverified"}


def reserve_checked_copy(root, *, run_id, channel, trusted_facts,
                         reviewed_sections, reviewed_summary, candidate,
                         screening_digest, assessments_digest,
                         authorization_check, duplicate_check, now=None):
    """Internal only. Neither checker may originate in a command payload.

    authorization_check(day, channel) must return True.
    duplicate_check(day, channel) must return the literal 'clear' based on
    channel history; errors and absence of a reliable check block sending.
    The final journal reservation serializes competing cooperating runs.
    """
    if channel not in CHANNELS:
        return {"status": "blocked", "reason": "invalid_report_channel"}
    try:
        copy = deepcopy(candidate)
        verified = verify_copy(
            trusted_facts, reviewed_sections, reviewed_summary, copy)
        if verified["status"] != "verified":
            return verified
    except Exception:
        return {"status": "blocked", "reason": "report_preflight_unavailable"}
    return _reserve_verified_copy(
        root, run_id=run_id, channel=channel, copy=copy, verified=verified,
        screening_digest=screening_digest, assessments_digest=assessments_digest,
        authorization_check=authorization_check, duplicate_check=duplicate_check,
        now=now)


def _reserve_verified_copy(root, *, run_id, channel, copy, verified,
                           screening_digest, assessments_digest,
                           authorization_check, duplicate_check, now=None,
                           reservation_window=None):
    """Private common transition, following reconstruction of the exact copy."""
    try:
        day = verified["report_date"]
        state = progress(root, day, "inspect", now=now)
        if state.get("status") != "ok" or state.get("run_id") != run_id:
            return {"status": "blocked", "reason": "report_run_unverified"}
        expected = [
            ("facts", verified["business_digest"]),
            ("screening", screening_digest),
            ("assessments", assessments_digest),
            ("prepared", verified["prepared_digest"]),
        ]
        recorded = [(s["name"], s["digest"]) for s in state["stages"]]
        if recorded != expected:
            return {"status": "blocked", "reason": "report_checkpoint_mismatch"}
        if state["delivery_states"].get(channel) != "not_reserved":
            prior = state["channels"][channel]
            return {"status": "not_reserved", "channel": channel,
                    "attempt_id": prior["attempt_id"], "outcome": prior["outcome"]}
        if authorization_check(day, channel) is not True:
            return {"status": "blocked", "reason": "report_not_authorized"}
        if duplicate_check(day, channel) != "clear":
            return {"status": "blocked", "reason": "report_delivery_history_unverified"}
    except Exception:
        return {"status": "blocked", "reason": "report_preflight_unavailable"}

    # Never retry the reservation after a lost or uncertain result.
    window = {} if reservation_window is None else reservation_window
    receipt = progress(
        root, day, "reserve", now=now, run_id=run_id, channel=channel,
        prepared_digest=verified["prepared_digest"], **window)
    if receipt.get("status") != "reserved":
        return receipt
    return {**receipt, "report_date": day, "run_id": run_id,
            "prepared_digest": verified["prepared_digest"],
            "payload": copy["channels"][channel]}

def prepare_current(params, *, real_host, paper_host):
    """Read-only composition from a newly acquired business snapshot.

    The expected business digest binds an earlier analytical observation.
    It cannot replace current ledger acquisition or authorize delivery.
    """
    import re
    from gl_daily_brief import daily_brief
    from gl_brief_snapshot import _session

    def stop(reason, status="blocked"):
        return {
            "status": status, "reason": reason,
            "send_permitted": False, "archived": False,
        }

    required = {"report_date", "expected_business_digest",
                "sections", "summary"}
    if not isinstance(params, dict) or set(params) != required:
        return stop("invalid_prepare_parameters")
    expected = params["expected_business_digest"]
    if (not isinstance(expected, str)
            or not re.fullmatch(r"[0-9a-f]{64}", expected)):
        return stop("invalid_expected_business_digest")
    try:
        day = _session(params["report_date"])
        sections = _sections(params["sections"], SECTIONS)
        summary = _sections(params["summary"], SHORT_SECTIONS, short=True)
    except (ValueError, TypeError, KeyError, RecursionError):
        return stop("invalid_report_sections_or_date")

    try:
        facts = daily_brief(
            {"view": "facts", "report_date": day},
            real_host=real_host, paper_host=paper_host)
        if not isinstance(facts, dict):
            return stop("current_facts_unavailable", "unavailable")
        if facts.get("status") not in ("ok", "partial"):
            reason = facts.get("reason")
            allowed = {
                "ledger_busy", "ledger_snapshot_changed",
                "real_recovery_pending", "paper_recovery_pending",
                "session_not_closed", "report_session_unverified",
                "not_current_completed_session", "report_day_changed",
                "historical_ledger_snapshot_required",
                "real_ledger_file_missing", "paper_ledger_file_missing",
            }
            return stop(reason if reason in allowed else "current_facts_unavailable")
        if facts.get("report_date") != day:
            return stop("current_report_date_mismatch")

        plain = render_plain(facts)
        if plain["business_digest"] != expected:
            return stop("business_facts_changed_reassessment_required")

        valuations = [facts[d]["valuation"] for d in ("real", "paper")]
        held = sum(v["position_count"] for v in valuations)
        valued = sum(v["valued_count"] for v in valuations)
        if (held > 0 and valued == 0
                and facts["benchmark"]["status"] != "ok"):
            return stop("core_account_market_data_unavailable_notice_required")

        prepared = compose_copy(facts, sections, summary)
        verified = verify_copy(facts, sections, summary, prepared)
        if verified.get("status") != "verified":
            return stop("prepared_copy_unverified")

        return {
            "status": "prepared",
            "report_date": day,
            "captured_at": facts["captured_at"],
            "capture_digest": facts["facts_digest"],
            "business_digest": plain["business_digest"],
            "prepared_digest": verified["prepared_digest"],
            "data_status": facts["status"],
            "account_data_complete": facts["account_data_complete"],
            "copy": prepared,
            "scope": "current_account_facts_and_copy_only",
            "send_permitted": False,
            "archived": False,
            "delivery_note": "prepare仅核验账户事实与双渠道文案，不代发不代查重；send_permitted=false不构成禁发，请按任务书常设授权经ToolCallRecordQuery查重后独立外发",
            "remaining_checks": [
                "analyst_claims_and_recommendations",
                "screening_and_assessment_receipts",
                "channel_authorization",
                "channel_history",
                "duplicate_check_via_tcr",
            ],
        }
    except Exception:
        return stop("current_report_preparation_unavailable", "unavailable")

def reserve_current_copy(root, *, report_date, run_id, channel,
                         real_host, paper_host, load_verified_review,
                         authorization_check, duplicate_check, now=None):
    """Private host adapter for a normal, reviewed report, never a public command.

    The host supplies the review loader, authorization and independent
    history check. The loader must validate original business receipts,
    not simply return the digests stored in the progress journal.
    No caller-supplied body, account snapshot, recipient or permission.
    """
    import re
    from datetime import datetime
    from gl_brief_runs import _epoch_ms, _stamp
    from gl_index_basis import _clock
    from datetime import timedelta

    def reject(reason):
        return {"status": "blocked", "reason": reason, "retry_safe": False}

    def uncertain():
        return {"status": "unavailable", "reason": "reservation_readback_unverified",
                "write_uncertain": True, "retry_safe": False}

    if (channel not in CHANNELS
            or not isinstance(report_date, str)
            or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", report_date)
            or not isinstance(run_id, str)
            or not re.fullmatch(r"[0-9a-f]{32}", run_id)
            or not all(callable(fn) for fn in (
                load_verified_review, authorization_check, duplicate_check))):
        return reject("invalid_current_reservation_contract")

    try:
        review = deepcopy(load_verified_review(report_date, run_id))
        fields = {"status", "report_date", "run_id", "sections", "summary",
                  "business_digest", "screening_digest", "assessments_digest",
                  "prepared_digest", "verified_at", "screening_valid_before"}
        if (not isinstance(review, dict) or set(review) != fields
                or review["status"] != "verified"
                or review["report_date"] != report_date
                or review["run_id"] != run_id):
            return reject("reviewed_report_identity_unverified")
        for name in ("business_digest", "screening_digest",
                     "assessments_digest", "prepared_digest"):
            if (not isinstance(review[name], str)
                    or not re.fullmatch(r"[0-9a-f]{64}", review[name])):
                return reject("reviewed_report_digest_unverified")

        verified_at = _stamp(review["verified_at"])
        deadline = _stamp(review["screening_valid_before"])
        started = _clock(now)
        midnight = started.replace(hour=0, minute=0, second=0,
                                   microsecond=0) + timedelta(days=1)
        if (started.date().isoformat() != report_date
                or verified_at.date() != started.date() or verified_at.hour < 15
                or not verified_at <= started < deadline <= midnight):
            return reject("current_screening_window_unverified")

        fresh = prepare_current({
            "report_date": report_date,
            "expected_business_digest": review["business_digest"],
            "sections": review["sections"], "summary": review["summary"],
        }, real_host=real_host, paper_host=paper_host)
        if fresh.get("status") != "prepared":
            return reject(fresh.get("reason", "fresh_report_unavailable"))
        copy = fresh["copy"]
        if (fresh.get("send_permitted") is not False
                or fresh["report_date"] != report_date
                or copy["report_date"] != report_date
                or fresh["business_digest"] != review["business_digest"]
                or copy["business_digest"] != review["business_digest"]
                or fresh["prepared_digest"] != review["prepared_digest"]
                or fingerprint(copy) != review["prepared_digest"]):
            return reject("reviewed_copy_changed")
        preflight_at = _clock(now)
        if not started <= preflight_at < deadline:
            return reject("screening_expired_during_fact_collection")
        window = {
            "verified_at": preflight_at.isoformat(),
            "screening_valid_before": deadline.isoformat(),
        }
    except Exception:
        return reject("current_report_preflight_unavailable")

    try:
        receipt = _reserve_verified_copy(
            root, run_id=run_id, channel=channel, copy=copy, verified=fresh,
            screening_digest=review["screening_digest"],
            assessments_digest=review["assessments_digest"],
            authorization_check=authorization_check,
            duplicate_check=duplicate_check, now=now,
            reservation_window=window)
        if receipt.get("status") != "reserved":
            return receipt
        saved = progress(root, report_date, "inspect", now=now)
        if (saved.get("status") != "ok" or saved.get("run_id") != run_id
                or saved.get("report_date") != report_date):
            return uncertain()
        row = saved["channels"][channel]
        if (receipt["report_date"] != report_date
                or receipt["run_id"] != run_id or receipt["channel"] != channel
                or receipt["prepared_digest"] != review["prepared_digest"]
                or row["attempt_id"] != receipt["attempt_id"]
                or row["outcome"] != "sending"
                or row["receipt_digest"] is not None
                or row["ack_at"] is not None
                or _epoch_ms(datetime.fromisoformat(row["reserved_at"]))
                != receipt["reserved_at_ms"]
                or [(s["name"], s["digest"]) for s in saved["stages"]] != [
                    ("facts", review["business_digest"]),
                    ("screening", review["screening_digest"]),
                    ("assessments", review["assessments_digest"]),
                    ("prepared", review["prepared_digest"])]):
            return uncertain()
        final_clock = _clock(now)
        reserved = _stamp(row["reserved_at"])
        if (not preflight_at <= reserved <= final_clock < deadline
                or _epoch_ms(final_clock) >= _epoch_ms(deadline)):
            return {
                **uncertain(), "reason": "screening_expired_after_reservation",
                "report_date": report_date, "run_id": run_id,
                "channel": channel, "attempt_id": row["attempt_id"],
                "needs_reconciliation": True,
            }
        return {**receipt, "verified_readback": True,
                "screening_valid_before_ms": _epoch_ms(deadline)}
    except Exception:
        # A write may have completed. Never disclose a usable payload here.
        return uncertain()