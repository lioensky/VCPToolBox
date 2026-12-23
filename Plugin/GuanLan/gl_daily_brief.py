"""Structured completed-session facts for GuanLan daily reporting.

No notifications, trades, judgment submissions, or strategy recommendations.
Amounts ending in _cents are integer CNY cents. An incomplete observation
must never be interpreted as a fully valued account.
"""

from decimal import Decimal
import hashlib
import json
import math

from daily_reconcile import _evaluate as reconcile_real_documents
from paper_reconcile import reconcile_paper
from gl_brief_snapshot import SnapshotError, capture_snapshot
from gl_brief_ledgers import read_ledgers
from gl_brief_valuation import money_cents, value_snapshot


SCHEMA = "guanlan.daily_brief.v1"


def _whole_cents(value):
    cents = money_cents(value)
    if Decimal(str(value)) != Decimal(cents) / 100:
        raise SnapshotError("non_cent_account_amount")
    return cents


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def _fingerprint(value):
    encoded = json.dumps(
        value, ensure_ascii=False, sort_keys=True,
        separators=(",", ":"), allow_nan=False
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _real_evidence(ledger):
    result = reconcile_real_documents(
        ledger["account"],
        {"positions": ledger["positions"]},
        ledger["trades"],
    )
    checks = result.get("checks", {})
    triangle = checks.get("T1_triangle", {})
    replay = checks.get("T2_replay_sync", {})
    return {
        "status": result.get("status", "UNAVAILABLE"),
        "quantity_verified": replay.get("pass") is True,
        "funding_verified": triangle.get("pass") is True,
        "realized_pnl_cents": money_cents(triangle["realized_pnl"]),
        "net_dividends_cents": money_cents(triangle["net_dividends"]),
        "calibration_cents": money_cents(
            triangle["balance_calibration_total"]
        ),
        "book_cost_cents": money_cents(triangle["position_cost"]),
        "book_diff_cents": money_cents(triangle["diff"]),
        "legacy_basis_symbols": sorted(triangle.get("legacy_basis_symbols", [])),
        "reconciliation_scope": "internal_only_not_broker_statement",
    }


def _paper_evidence(ledger):
    result = reconcile_paper(
        ledger["account"], ledger["positions"], ledger["trades"]
    )
    status = result.get("status", "UNAVAILABLE")
    if status not in ("PASS", "WARN", "FAIL", "INCOMPLETE"):
        raise SnapshotError("paper_accounting_unavailable")
    replay = result.get("cash_replay_complete") is True
    issues = result.get("quantity_issues")
    cash_diff = result.get("cash_diff")
    triangle = result.get("capital_triangle_diff")
    residuals = result.get("basis_residuals")
    if not isinstance(issues, list) or not isinstance(residuals, list):
        raise SnapshotError("paper_accounting_evidence_incomplete")
    return {
        "status": status,
        "quantity_verified": not issues,
        "cash_replay_complete": replay,
        "funding_verified": (
            replay and _finite(cash_diff) and cash_diff == 0
        ),
        "cash_diff_cents": (
            money_cents(cash_diff) if cash_diff is not None else None
        ),
        "book_diff_cents": (
            money_cents(triangle) if triangle is not None else None
        ),
        "realized_pnl_cents": money_cents(result["recorded_realized"]),
        "book_cost_cents": money_cents(result["active_cost"]),
        "basis_residual_count": len(residuals),
        "legacy_basis_symbols": sorted(result.get("legacy_basis_symbols", [])),
        "performance_verified": result.get("performance_verified") is True,
        "reconciliation_scope": "paper_execution_only",
    }


def _account_facts(domain, ledger, valuation):
    account = ledger["account"]
    capital_key = "total_capital" if domain == "real" else "paper_capital"
    capital = _whole_cents(account[capital_key])
    cash = _whole_cents(account["available_cash"])
    if capital < 0:
        raise SnapshotError(domain + "_negative_capital")

    evidence = (
        _real_evidence(ledger) if domain == "real"
        else _paper_evidence(ledger)
    )
    issues = []
    status = evidence["status"]
    legacy = valuation["legacy_basis_symbols"]
    if status != "PASS":
        issues.append("reconciliation_" + status.lower())
    if legacy:
        issues.append("legacy_cost_estimate")
    if valuation["missing_names"]:
        issues.append("name_coverage_incomplete")
    if not valuation["valuation_complete"]:
        issues.append("valuation_incomplete")
    if valuation["display_rounding_cents"]:
        issues.append("display_rounding_difference")
    if sorted(legacy) != evidence["legacy_basis_symbols"]:
        issues.append("basis_provenance_mismatch")

    cost_gap = valuation["cost_cents"] - evidence["book_cost_cents"]
    if cost_gap:
        issues.append("position_cost_rounding_or_mismatch")

    books_verified = (
        status in ("PASS", "WARN")
        and evidence["quantity_verified"]
        and evidence["funding_verified"]
        and "basis_provenance_mismatch" not in issues
    )
    if not books_verified:
        issues.append("ledger_not_verified")

    complete = valuation["valuation_complete"]
    market = valuation["market_value_cents"]
    assets = cash + market if complete else None
    correction = evidence.get("calibration_cents", 0)
    cumulative = (
        assets - capital - correction
        if assets is not None and capital > 0 and books_verified else None
    )
    bridge = None
    if cumulative is not None:
        bridge = (
            cumulative
            - evidence["realized_pnl_cents"]
            - evidence.get("net_dividends_cents", 0)
            - valuation["unrealized_pnl_cents"]
        )
        if bridge:
            issues.append("pnl_bridge_difference")
    if capital == 0:
        issues.append("capital_anchor_zero")

    facts = {
        "capital_cents": capital,
        "available_cash_cents": cash,
        "total_assets_cents": assets,
        "total_pnl_cents": cumulative,
        "pnl_bridge_diff_cents": bridge,
        "position_cost_diff_cents": cost_gap,
        "inventory_verified": books_verified,
        "reconciliation": evidence,
        "issues": issues,
        "scope": (
            "recorded_positions_only" if not books_verified
            else "incomplete_valuation" if not complete
            else "internal_account_snapshot"
        ),
    }
    if domain == "paper":
        facts["performance_verified"] = (
            evidence["performance_verified"]
            and books_verified and complete
            and bridge == 0 and cost_gap == 0 and not legacy
            and not valuation["display_rounding_cents"]
        )
    facts["standard_report_eligible"] = (
        books_verified and complete and status == "PASS"
        and bridge == 0 and cost_gap == 0
        and not valuation["display_rounding_cents"]
    )
    return facts


def _benchmark(snapshot):
    evidence = snapshot.benchmark
    valid = (
        isinstance(evidence, dict)
        and evidence.get("status") == "ok"
        and evidence.get("calendar_verified") is True
        and evidence.get("verified_session") == snapshot.session
        and evidence.get("trade_date") == snapshot.session
        and evidence.get("mode") == "completed_session"
        and evidence.get("code") == "sh000300"
        and evidence.get("source") == "tushare.index_daily"
        and _finite(evidence.get("close")) and evidence["close"] > 0
        and _finite(evidence.get("pct_chg"))
    )
    return {
        "status": "ok" if valid else "unavailable",
        "code": "sh000300",
        "close": evidence["close"] if valid else None,
        "change_pct": evidence["pct_chg"] if valid else None,
        "source": evidence["source"] if valid else None,
        "trade_date": snapshot.session if valid else None,
    }


def build_brief(snapshot, *, resolve_code):
    """Return only projected facts, never the underlying raw ledgers."""
    values = value_snapshot(snapshot, resolve_code=resolve_code)
    benchmark = _benchmark(snapshot)
    result = {
        "schema": SCHEMA,
        "report_date": snapshot.session,
        "captured_at": snapshot.captured_at,
        "money_unit": "CNY_cent",
        "price_basis": values["price_basis"],
        "valuation_basis": values["valuation_basis"],
        "benchmark": benchmark,
        "daily_status": snapshot.daily_status,
        "daily_basic_status": snapshot.daily_basic_status,
        "missing_quotes": list(snapshot.missing_quotes),
        "scope": "account_facts_only_no_execution_or_delivery",
    }
    eligible = benchmark["status"] == "ok"
    for domain in ("real", "paper"):
        valuation = values[domain]
        try:
            facts = _account_facts(
                domain, snapshot.ledgers[domain], valuation
            )
        except (ValueError, TypeError, KeyError, ArithmeticError):
            facts = {
                "scope": "accounting_unavailable",
                "inventory_verified": False,
                "standard_report_eligible": False,
                "total_assets_cents": None,
                "total_pnl_cents": None,
                "issues": ["accounting_evidence_unavailable"],
            }
            if domain == "paper":
                facts["performance_verified"] = False
        result[domain] = {"account": facts, "valuation": valuation}
        eligible = eligible and facts["standard_report_eligible"]

    result["status"] = "ok" if eligible else "partial"
    result["account_data_complete"] = all(
        result[d]["account"]["standard_report_eligible"]
        for d in ("real", "paper")
    )
    result["facts_digest"] = _fingerprint(result)
    return result


def daily_brief(params, *, real_host, paper_host):
    """Strict read-only command adapter. No caller-supplied prices or ledgers."""
    if not isinstance(params, dict) or set(params) - {"report_date", "view"}:
        return {"status": "blocked", "reason": "invalid_brief_parameters",
                "account_data_complete": False}
    view = params.get("view", "facts")
    if view not in ("facts", "tables", "plain"):
        return {"status": "blocked", "reason": "invalid_brief_view",
                "account_data_complete": False}
    if "report_date" in params and not isinstance(params["report_date"], str):
        return {"status": "blocked", "reason": "invalid_report_date"}
    try:
        snapshot = capture_snapshot(
            read_ledgers=lambda: read_ledgers(
                real_host=real_host, paper_host=paper_host, timeout=5
            ),
            api=real_host._tushare_api,
            resolve_code=real_host._ts_code,
            report_date=params.get("report_date"),
        )
        facts = build_brief(snapshot, resolve_code=real_host._ts_code)
        if view == "facts":
            return facts

        if view == "plain":
            from gl_brief_plain import render_plain
            artifact = render_plain(facts)
        else:
            from gl_brief_tables import render_tables
            artifact = render_tables(facts)
        # Do not hash the enclosing status envelope as part of the table
        # artifact. A later verifier compares the exact artifact against
        # the original trusted facts, not against a caller-supplied digest.
        quality = {}
        for domain in ("real", "paper"):
            account = facts[domain]["account"]
            valuation = facts[domain]["valuation"]
            quality[domain] = {
                "standard_report_eligible": account["standard_report_eligible"],
                "inventory_verified": account["inventory_verified"],
                "reconciliation_status": account.get(
                    "reconciliation", {}).get("status", "UNAVAILABLE"),
                "valuation_complete": valuation["valuation_complete"],
                "missing_quotes": valuation["missing_quotes"],
                "missing_names": valuation["missing_names"],
                "legacy_basis_symbols": valuation["legacy_basis_symbols"],
                "issues": account["issues"],
            }
        quality["paper"]["performance_verified"] = (
            facts["paper"]["account"]["performance_verified"])
        return {
            "status": facts["status"],
            "view": view,
            "report_date": facts["report_date"],
            "captured_at": facts["captured_at"],
            "account_data_complete": facts["account_data_complete"],
            "benchmark": facts["benchmark"],
            "daily_status": facts["daily_status"],
            "daily_basic_status": facts["daily_basic_status"],
            "scope": facts["scope"],
            "quality": quality,
            view: artifact,
            **({"capture_digest": facts["facts_digest"]} if view == "plain" else {}),
        }
    except SnapshotError as exc:
        return {
            "status": "blocked",
            "reason": str(exc),
            "account_data_complete": False,
        }
    except Exception:
        return {
            "status": "unavailable",
            "reason": "brief_collection_or_validation_failed",
            "account_data_complete": False,
        }