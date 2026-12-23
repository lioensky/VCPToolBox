"""Validate unprojected batch results before building daily screening briefs.

A ledger of program verdicts is not a trading recommendation. This layer
checks identity and accounting only; it does not certify session freshness.
"""
from copy import deepcopy
from dataclasses import dataclass
from datetime import date, timedelta, datetime
import hashlib
import json
import math
import re


class BatchEvidenceError(ValueError):
    """Only fixed diagnostic codes belong in public error responses."""


def requested_symbols(value):
    if isinstance(value, str):
        value = [s.strip() for s in value.split(",")]
    if not isinstance(value, (tuple, list)) or not 1 <= len(value) <= 30:
        raise BatchEvidenceError("batch_size_invalid")
    if any(not isinstance(s, str) or not re.fullmatch(r"[0-9]{6}", s)
           for s in value):
        raise BatchEvidenceError("batch_symbol_invalid")
    if len(set(value)) != len(value):
        raise BatchEvidenceError("duplicate_requested_symbol")
    return tuple(value)


def _index(rows, allowed, label):
    if not isinstance(rows, list):
        raise BatchEvidenceError(label + "_invalid")
    indexed = {}
    for row in rows:
        if not isinstance(row, dict):
            raise BatchEvidenceError(label + "_row_invalid")
        symbol = row.get("symbol")
        if not isinstance(symbol, str) or symbol not in allowed:
            raise BatchEvidenceError(label + "_identity_mismatch")
        if symbol in indexed:
            raise BatchEvidenceError(label + "_duplicate_symbol")
        indexed[symbol] = row
    return indexed


@dataclass(frozen=True)
class CheckedBatch:
    """Internal only. Do not serialize the original evidence into a brief."""
    symbols: tuple
    summary: dict
    errors: tuple
    details: dict
    framework_hash: str
    with_flow: bool
    with_exemption: bool

    def expand(self, symbols):
        requested = requested_symbols(symbols)
        if any(s not in self.details for s in requested):
            raise BatchEvidenceError("candidate_not_in_checked_batch")
        return [
            {"symbol": s, "summary": deepcopy(self.summary[s]),
             "full": deepcopy(self.details[s])}
            for s in requested
        ]

    def counts(self):
        passed = len(self.details)
        return {
            "requested": len(self.symbols),
            "program_pass": passed,
            "program_reject": len(self.summary) - passed,
            "query_errors": len(self.errors),
        }


def check_batch(raw, *, symbols, framework_hash, with_flow, with_exemption):
    """Check the original result before compact projection removes fields."""
    order = requested_symbols(symbols)
    allowed = set(order)
    if type(with_flow) is not bool or type(with_exemption) is not bool:
        raise BatchEvidenceError("batch_options_invalid")
    if not isinstance(raw, dict) or raw.get("status") != "success":
        raise BatchEvidenceError("batch_not_completed")
    if raw.get("compact") is True:
        raise BatchEvidenceError("original_batch_required")
    meta = raw.get("meta")
    if not isinstance(meta, dict):
        raise BatchEvidenceError("batch_metadata_missing")
    if (not isinstance(framework_hash, str)
            or not re.fullmatch(r"\[fv:[0-9a-f]{8}\]", framework_hash)
            or meta.get("framework_hash") != framework_hash):
        raise BatchEvidenceError("framework_mismatch")
    if (meta.get("with_flow") is not with_flow
            or meta.get("with_exemption") is not with_exemption):
        raise BatchEvidenceError("batch_options_mismatch")

    summary = _index(raw.get("summary"), allowed, "summary")
    failures = _index(raw.get("errors"), allowed, "errors")
    if set(summary) & set(failures):
        raise BatchEvidenceError("conflicting_batch_outcomes")
    if set(summary) | set(failures) != allowed:
        raise BatchEvidenceError("batch_coverage_incomplete")
    passed = set()
    for symbol, row in summary.items():
        verdict = row.get("verdict")
        if verdict not in ("PASS", "REJECT"):
            raise BatchEvidenceError("batch_verdict_unknown")
        if verdict == "PASS":
            passed.add(symbol)
    expected = {
        "count": len(order), "passed": len(passed),
        "rejected": len(summary) - len(passed), "errors": len(failures),
    }
    for name, count in expected.items():
        if type(meta.get(name)) is not int or meta[name] != count:
            raise BatchEvidenceError("batch_count_mismatch")

    entries = raw.get("details_pass")
    if not isinstance(entries, list):
        raise BatchEvidenceError("candidate_details_invalid")
    details = {}
    for item in entries:
        if not isinstance(item, dict) or not isinstance(item.get("full"), dict):
            raise BatchEvidenceError("candidate_detail_invalid")
        full = item["full"]
        symbol = full.get("symbol")
        if (not isinstance(symbol, str) or symbol not in passed
                or item.get("symbol", symbol) != symbol
                or symbol in details):
            raise BatchEvidenceError("candidate_identity_mismatch")
        if (full.get("pass") is not True or full.get("verdict") != "PASS"
                or full.get("framework_hash") != framework_hash
                or full.get("screening_scope") != summary[symbol].get("screening_scope")
                or item.get("summary") != summary[symbol]):
            raise BatchEvidenceError("candidate_evidence_conflict")
        details[symbol] = full
    if set(details) != passed:
        raise BatchEvidenceError("candidate_details_missing")
    return CheckedBatch(
        symbols=order, summary=deepcopy(summary),
        errors=tuple(s for s in order if s in failures),
        details=deepcopy(details), framework_hash=framework_hash,
        with_flow=with_flow, with_exemption=with_exemption,
    )


def classify_program_rows(batch):
    """Separate explicit program outcomes from missing decision evidence.

    Counts are disjoint. A completed REJECT still needs date verification
    before being used as evidence for a particular trading session.
    """
    groups = {
        "pass_review": [], "research_only": [], "rejected_with_checks": [],
        "insufficient_evidence": [], "query_errors": list(batch.errors),
    }
    for symbol in batch.symbols:
        if symbol not in batch.summary:
            continue
        row = batch.summary[symbol]
        if row["verdict"] == "PASS":
            safety = batch.details[symbol].get("Q5_安全垫")
            if row.get("screening_scope") == "research_only":
                group = "research_only"
            elif (row.get("screening_scope") == "screened_candidate"
                  and row.get("q2_state") == "PASS"
                  and row.get("q5_verified_pass") is True
                  and row.get("q5_state") == "PASS"
                  and isinstance(safety, dict)
                  and safety.get("verified_pass") is True
                  and safety.get("state") == "PASS"
                  and not row.get("missing_financial_inputs")):
                group = "pass_review"
            else:
                group = "insufficient_evidence"
        elif (row.get("q2_state") in ("PASS", "FAIL")
              and row.get("q5_state") in ("PASS", "FAIL")
              and not row.get("missing_financial_inputs")
              and row.get("screening_contract") == "q5-corrective-v1"
              and isinstance(row.get("reason"), str)
              and row["reason"].strip()):
            group = "rejected_with_checks"
        else:
            group = "insufficient_evidence"
        groups[group].append(symbol)
    return groups

def _day(value):
    if not isinstance(value, str):
        return None
    try:
        if re.fullmatch(r"[0-9]{8}", value):
            return datetime.strptime(value, "%Y%m%d").date()
        if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
            return date.fromisoformat(value)
    except ValueError:
        return None
    return None


def completed_pair(api, now):
    """Verify both sessions using a single dated SSE calendar response."""
    from gl_index_basis import _clock, _table
    clock = _clock(now)
    if clock.hour < 15:
        raise BatchEvidenceError("screen_session_not_closed")
    end = clock.date()
    start = end - timedelta(days=40)
    try:
        rows = _table(api("trade_cal", {
            "exchange": "SSE", "start_date": start.strftime("%Y%m%d"),
            "end_date": end.strftime("%Y%m%d"),
        }, "cal_date,is_open"), ("cal_date", "is_open"))
        flags = {}
        for row in rows:
            day = _day(row["cal_date"])
            flag = row["is_open"]
            if (day is None or not start <= day <= end or day in flags
                    or type(flag) not in (int, str) or str(flag) not in ("0", "1")):
                raise ValueError("invalid_calendar")
            flags[day] = str(flag) == "1"
        if flags.get(end) is not True:
            raise BatchEvidenceError("current_session_not_verified_open")
        cursor = end - timedelta(days=1)
        while cursor >= start:
            if cursor not in flags:
                raise BatchEvidenceError("screen_calendar_gap")
            if flags[cursor]:
                return cursor.isoformat(), end.isoformat()
            cursor -= timedelta(days=1)
    except BatchEvidenceError:
        raise
    except Exception as exc:
        raise BatchEvidenceError("screen_calendar_unavailable") from exc
    raise BatchEvidenceError("previous_session_unverified")


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def _basis_issues(row, session, resolve_code):
    basis = row.get("screen_basis")
    if not isinstance(basis, dict):
        return ["screen_basis_missing"]
    stage = basis.get("stage")
    if stage != "checks_completed":
        if stage in ("basic_unavailable", "technical_unavailable"):
            return [stage]
        return ["screen_checks_incomplete"]
    issues = []
    symbol = row["symbol"]
    code = resolve_code(symbol)
    if (not isinstance(code, str)
            or not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", code)
            or code[:6] != symbol or basis.get("valuation_code") != code
            or basis.get("technical_symbol") != symbol):
        issues.append("screen_identity_unverified")
    if _day(basis.get("valuation_trade_date")) != session:
        issues.append("valuation_date_unverified")
    if _day(basis.get("technical_date")) != session:
        issues.append("technical_date_unverified")
    if basis.get("valuation_source") != "Tushare daily_basic":
        issues.append("valuation_source_unverified")
    if (basis.get("missing_basic") != [] or not _finite(row.get("close"))
            or row["close"] <= 0):
        issues.append("basic_inputs_incomplete")
    if basis.get("missing_technical") != []:
        issues.append("technical_inputs_incomplete")
    period = _day(basis.get("fina_period"))
    announced = _day(basis.get("fina_ann_date"))
    if (period is None or announced is None or not period <= announced < session
            or period.strftime("%m%d") not in ("0331", "0630", "0930", "1231")):
        issues.append("financial_disclosure_unverified")
    return issues


def _flow_valid(row, dates):
    return (row.get("flow_dates") == list(dates)
            and row.get("flow_source") == "Tushare"
            and _finite(row.get("flow_2d_sum"))
            and not row.get("flow_err"))


def _exemption_state(row, dates):
    """Only report the engine decision when evidence coverage supports it."""
    proof = row.get("exemption_proofs")
    if not isinstance(proof, dict) or type(row.get("exempt")) is not bool:
        return "unknown"
    if (proof.get("sector_coverage_mode") != "full_rotation"
            or proof.get("sector_coverage_complete") is not True
            or proof.get("sector_evidence_state") not in ("PASS", "FAIL")
            or _day(proof.get("sector_data_as_of")) != _day(dates[1])
            or proof.get("flow_prev1_date") != dates[0]
            or proof.get("flow_latest_date") != dates[1]
            or proof.get("flow_source") != "Tushare"
            or not all(_finite(proof.get(k)) for k in (
                "flow_prev1_wan", "flow_latest_wan",
                "stock_20d_pct", "hs300_20d_pct"))
            or any(proof.get(k) for k in ("err", "sector_err", "flow_err"))):
        return "unknown"
    flags = [proof.get(k) for k in (
        "p1_sector_shelter", "p2_independence", "p3_flow_continuity")]
    if (not all(type(flag) is bool for flag in flags)
            or flags[0] != (proof["sector_evidence_state"] == "PASS")
            or row["exempt"] != all(flags)):
        return "unknown"
    return "passed" if row["exempt"] else "failed"


def _checked_digest(batch, dates):
    try:
        raw = json.dumps({
            "schema": "guanlan.screen_evidence.v1",
            "dates": dates, "symbols": batch.symbols,
            "framework_hash": batch.framework_hash,
            "with_flow": batch.with_flow,
            "with_exemption": batch.with_exemption,
            "summary": batch.summary, "details": batch.details,
            "error_symbols": batch.errors,
        }, sort_keys=True, ensure_ascii=False, separators=(",", ":"),
            allow_nan=False).encode("utf-8")
    except (TypeError, ValueError, OverflowError) as exc:
        raise BatchEvidenceError("batch_not_canonical") from exc
    return hashlib.sha256(raw).hexdigest()


def project_batch(batch, *, dates, resolve_code, expand=None,
                  expected_digest=None):
    """Project a checked batch. dates is the runner's verified session pair."""
    if not isinstance(batch, CheckedBatch):
        raise BatchEvidenceError("checked_batch_required")
    if not isinstance(dates, (tuple, list)) or len(dates) != 2:
        raise BatchEvidenceError("session_pair_invalid")
    previous, session = map(_day, dates)
    if (not previous or not session or previous >= session
            or list(dates) != [previous.isoformat(), session.isoformat()]):
        raise BatchEvidenceError("session_pair_invalid")
    digest = _checked_digest(batch, dates)
    if expand is not None:
        if not isinstance(expected_digest, str) or expected_digest != digest:
            raise BatchEvidenceError("batch_evidence_changed")
        selected = requested_symbols(expand)
        if len(selected) > 5:
            raise BatchEvidenceError("expand_at_most_five")
    elif expected_digest is not None:
        raise BatchEvidenceError("unexpected_evidence_digest")

    groups = classify_program_rows(batch)
    classifications = {
        symbol: group for group, members in groups.items() for symbol in members
    }
    candidates, uncertain, rejected = [], [], []
    flow_missing, warnings = [], []
    flow_skipped_rejected = 0
    for symbol in batch.symbols:
        row = batch.summary.get(symbol)
        if row is None:
            continue
        issues = _basis_issues(row, session, resolve_code)
        classification = classifications[symbol]
        if classification == "insufficient_evidence":
            issues.append("decision_evidence_incomplete")
        if row.get("warnings"):
            warnings.append(symbol)
        flow_ok = batch.with_flow and _flow_valid(row, dates)
        is_short_circuit_reject = (
            row["verdict"] == "REJECT"
            and row.get("flow_skipped_reason") == "rejected_short_circuit"
        )
        if batch.with_flow and not flow_ok:
            if is_short_circuit_reject:
                flow_skipped_rejected += 1
            else:
                flow_missing.append(symbol)
        if row["verdict"] == "REJECT":
            if issues:
                uncertain.append({"symbol": symbol, "issues": issues})
            else:
                rejected.append(symbol)
            continue

        exemption = (_exemption_state(row, dates)
                     if batch.with_exemption else "not_requested")
        if batch.with_flow and not flow_ok:
            issues.append("flow_unverified")
        if exemption == "unknown":
            issues.append("exemption_unverified")
        candidates.append({
            "symbol": symbol,
            "program_scope": row.get("screening_scope"),
            "classification": classification,
            "q2_state": row.get("q2_state"),
            "q5_state": row.get("q5_state"),
            "q5_verified_pass": row.get("q5_verified_pass") is True,
            "flow_2d_wan": row["flow_2d_sum"] if flow_ok else None,
            "exemption": exemption,
            "issues": issues,
        })

    incomplete = bool(batch.errors or uncertain or flow_missing
                      or any(r["issues"] for r in candidates))
    result = {
        "schema": "guanlan.screen_brief.v1",
        "status": "partial" if incomplete else "ok",
        "scope": "program_screen_only_not_a_recommendation",
        "session": session.isoformat(),
        "flow_sessions": list(dates) if batch.with_flow else None,
        "framework_hash": batch.framework_hash,
        "with_flow": batch.with_flow,
        "with_exemption": batch.with_exemption,
        "evidence_digest": digest,
        "counts": {
            **batch.counts(),
            "reject_with_dated_checks": len(rejected),
            "reject_evidence_incomplete": len(uncertain),
            "flow_skipped_rejected": flow_skipped_rejected,
        },
        "candidates": candidates,
        "unverified_rejections": uncertain,
        "error_symbols": list(batch.errors),
        "flow_missing_symbols": flow_missing,
        "warning_symbols": warnings,
    }
    if expand is not None:
        result["details"] = batch.expand(selected)
    return result