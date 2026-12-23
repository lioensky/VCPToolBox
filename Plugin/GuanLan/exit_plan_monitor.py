"""Read-only exit-plan basis for scans and alert admission.

Callers read holdings and plan sources under the same ledger lock. This
module does not confirm triggers, recover ledgers, or change risk parameters.
"""
from pathlib import Path

from sell_checker import _PLAN_FILES, _read_evidence_rows, select_exit_plan


def read_plan_source(root, domain):
    if domain not in _PLAN_FILES:
        raise ValueError("invalid monitoring domain")
    return _read_evidence_rows(Path(root) / _PLAN_FILES[domain], jsonl=True)


def monitoring_basis(position, source, *, domain, as_of):
    """Resolve the plan in effect as_of; never hide an unreadable source."""
    if domain not in _PLAN_FILES or position.get("status") != "active":
        raise ValueError("active position and valid domain required")
    source_status = source.get("status")
    if source_status == "ok":
        selected = select_exit_plan(source.get("rows"), dict(position, domain=domain),
                                   as_of=as_of)
    elif source_status == "missing":
        selected = {"status": "unconfirmed", "reason": "no_exit_plan_source"}
    else:
        selected = {"status": "unavailable", "reason": "exit_plan_source_unreadable"}

    status = selected["status"]
    if status == "unconfirmed":
        return {"status": "legacy", "reason": selected["reason"],
                "stop_loss": position.get("stop_loss"), "target": position.get("target")}
    if status != "ok":
        return {"status": "unavailable", "reason": selected["reason"],
                "stop_loss": None, "target": None}

    plan = selected["plan"]
    if plan.get("symbol") != position.get("symbol"):
        return {"status": "unavailable", "reason": "exit_plan_symbol_mismatch",
                "stop_loss": None, "target": None}
    return {"status": "effective_plan", "position_id": plan["position_id"],
            "version": plan["version"], "effective_at": plan["effective_at"],
            "stop_loss": plan["hard_stop"], "target": plan.get("target"),
            "structure_price": plan.get("structure_price"),
            "structure_review": plan.get("structure_review"),
            "catalyst_review_date": plan.get("catalyst_review_date"),
            "confirmation": plan["confirmation"],
            "target_action": plan.get("target_action")}

def monitoring_scope(position, basis=None):
    """Bind new alerts to the plan actually read; preserve legacy scope."""
    from alert_cooldowns import position_scope

    legacy = position_scope(position)
    if basis is None or basis["status"] == "legacy":
        return legacy
    if basis["status"] == "unavailable":
        return [*legacy, {"monitoring": "unavailable"}]
    if basis["status"] != "effective_plan":
        raise ValueError("invalid monitoring basis")
    return [*legacy, {"monitoring": "effective_plan", "version": basis["version"],
                      "effective_at": basis["effective_at"],
                      "confirmation": basis["confirmation"],
                      "stop_loss": basis["stop_loss"], "target": basis["target"],
                      "structure_price": basis.get("structure_price"),
                      "target_action": basis["target_action"]}]


def observed_stop_kind(basis):
    """Name a scan observation without claiming freshness or execution."""
    if basis is None or basis["status"] == "legacy":
        return "触发止损"
    if basis["status"] != "effective_plan":
        raise ValueError("no effective stop to observe")
    return ("触及计划止损线（待收盘确认）"
            if basis["confirmation"] == "close" else "触及计划止损线（待核价）")


def observed_target_kind(basis):
    if basis is None or basis["status"] == "legacy":
        return "触发目标"
    if basis["status"] != "effective_plan":
        raise ValueError("no effective target to observe")
    return "触及计划目标线（待复核）"


def observed_structure_kind(basis):
    if basis is None or basis["status"] != "effective_plan":
        raise ValueError("no effective structure level to observe")
    return "触及计划结构位（待复核）"

def plan_quote_order_issue(basis, source_stamp, *, as_of):
    """Reject old observations for a new plan; this is not a freshness check."""
    from datetime import datetime
    from sell_checker import _CHINA, _time

    if basis is None or basis.get("status") != "effective_plan":
        return None
    observed = None
    if isinstance(source_stamp, str):
        text = source_stamp.strip()
        for form in ("%Y-%m-%d %H:%M:%S", "%Y%m%d%H%M%S"):
            try:
                parsed = datetime.strptime(text, form)
                if parsed.strftime(form) == text:
                    observed = parsed.replace(tzinfo=_CHINA)
                    break
            except ValueError:
                continue
        if observed is None:
            observed = _time(text)
    effective = _time(basis.get("effective_at"))
    if observed is None or effective is None:
        return "quote_or_plan_time_unverified"
    if observed > as_of or observed.astimezone(_CHINA).date() != as_of.astimezone(_CHINA).date():
        return "quote_not_in_current_trade_date"
    if observed < effective:
        return "quote_precedes_plan"
    return None