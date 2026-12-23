"""Record manually reconciled broker evidence, never execution or account data."""
from datetime import datetime
from pathlib import Path

from filelock import Timeout

from sell_checker import (
    _CHINA, _PLAN_FILES, _TRIGGER_FILES, _read_evidence_rows, _time,
    evaluate_price, read_position_snapshot, select_exit_plan,
)
from sell_execution_evidence import broker_availability, dividend_tax_estimate
from sell_exit_plan import _replace_history


_FILES = {
    "sellable": "real_sellable_evidence.jsonl",
    "dividend_lots": "real_dividend_lot_evidence.jsonl",
}


def record_sell_evidence(root, lock, *, symbol, params,
                         now=lambda: datetime.now(_CHINA)):
    if not isinstance(params, dict) or params.get("confirm") is not True:
        return {"status": "rejected", "reason": "explicit_evidence_confirmation_required"}
    kind = params.get("kind")
    if kind == "hard_trigger":
        return _record_hard_trigger(root, lock, symbol=symbol, params=params, now=now)
    if kind == "target_fill":
        return _record_target_fill(root, lock, symbol=symbol, params=params, now=now)
    if not isinstance(kind, str) or kind not in _FILES:
        return {"status": "rejected", "reason": "unsupported_evidence_kind"}
    required = {"confirm", "kind", "position_id", "evidence_ref"}
    fields = ({"observed_at", "sellable_shares"} if kind == "sellable"
              else {"as_of_sale_date", "lots"})
    reference = params.get("evidence_ref")
    if (set(params) != required | fields or not isinstance(reference, str)
            or not reference.strip() or len(reference) > 512):
        return {"status": "rejected", "reason": "invalid_evidence_parameters"}

    root = Path(root)
    try:
        with lock.acquire(timeout=2):
            snapshot = read_position_snapshot(root, lock, domain="real", symbol=symbol)
            if snapshot["status"] != "ok":
                return {key: snapshot[key] for key in ("status", "reason")}
            position = snapshot["position"]
            if (not snapshot["identity_known"]
                    or params["position_id"] != position["position_id"]):
                return {"status": "blocked", "reason": "position_identity_changed_or_unknown"}
            stamp = now().astimezone(_CHINA)
            row = {key: params[key] for key in fields}
            row.update(domain="real", symbol=symbol, position_id=position["position_id"],
                       evidence_ref=reference.strip(),
                       verification_basis="operator_confirmed_broker_record")
            if kind == "sellable":
                row["source"] = "broker_snapshot"
                detail = broker_availability(position, row, as_of=stamp)
                if detail["broker_sellable_status"] != "broker_confirmed":
                    return {"status": "rejected", "reason": "invalid_or_stale_broker_snapshot"}
            else:
                row["source"] = "broker_reconciled_fifo"
                detail = dividend_tax_estimate(
                    position, row, sale_date=stamp.date(), shares=position["shares"],
                )
                if detail["status"] != "estimate":
                    return {"status": "rejected", "reason": "dividend_lots_not_reconciled"}

            target = root / _FILES[kind]
            source = _read_evidence_rows(target, jsonl=True)
            if source["status"] == "unavailable":
                return {"status": "blocked", "reason": "sell_evidence_file_unreadable"}
            rows = source["rows"] or []
            key = "observed_at" if kind == "sellable" else "as_of_sale_date"
            matching = lambda item: (item.get("domain") == "real"
                                     and item.get("symbol") == symbol
                                     and item.get("position_id") == row["position_id"]
                                     and item.get(key) == row[key])
            existing = [item for item in rows if matching(item)]
            if kind == "sellable" and existing and any(item != row for item in existing):
                return {"status": "conflict", "reason": "conflicting_broker_snapshot"}
            if len(existing) == 1 and existing[0] == row:
                return {"status": "already_recorded", "kind": kind}
            _replace_history(target, [item for item in rows if not matching(item)] + [row])
            return {"status": "recorded", "kind": kind,
                    "position_id": row["position_id"], "scope": "sell_evidence_only"}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError):
        return {"status": "unavailable", "reason": "sell_evidence_not_recorded"}


def _record_hard_trigger(root, lock, *, symbol, params, now):
    required = {"confirm", "kind", "domain", "position_id", "plan_version",
                "observed_at", "observation_kind", "price", "evidence_ref"}
    if set(params) != required:
        return {"status": "rejected", "reason": "invalid_trigger_evidence_parameters"}
    domain = params["domain"]
    observed = _time(params["observed_at"])
    reference = params["evidence_ref"]
    version = params["plan_version"]
    if (domain not in ("real", "paper") or observed is None
            or type(version) is not int or version < 1
            or params["observation_kind"] not in ("intraday", "official_close")
            or not isinstance(reference, str) or not reference.strip() or len(reference) > 512):
        return {"status": "rejected", "reason": "invalid_trigger_evidence_parameters"}

    root = Path(root)
    try:
        with lock.acquire(timeout=2):
            stamp = now()
            if observed > stamp:
                return {"status": "rejected", "reason": "future_trigger_observation"}
            snapshot = read_position_snapshot(root, lock, domain=domain, symbol=symbol)
            if snapshot["status"] != "ok":
                return snapshot
            position = snapshot["position"]
            if not snapshot["identity_known"] or position["position_id"] != params["position_id"]:
                return {"status": "blocked", "reason": "position_identity_changed_or_unknown"}
            plans = _read_evidence_rows(root / _PLAN_FILES[domain], jsonl=True)
            if plans["status"] == "unavailable":
                return {"status": "blocked", "reason": "exit_plan_source_unreadable"}
            selected = select_exit_plan(plans["rows"] or [], position, as_of=observed)
            plan = selected.get("plan")
            if selected["status"] != "ok" or plan["version"] != version:
                return {"status": "conflict", "reason": "plan_not_effective_at_observation"}

            row = {
                "domain": domain, "symbol": symbol, "position_id": position["position_id"],
                "plan_version": version, "observed_at": observed.astimezone(_CHINA).isoformat(),
                "kind": params["observation_kind"], "price": params["price"],
                "evidence_ref": reference.strip(),
                "verification_basis": "operator_confirmed_observation",
            }
            decision = evaluate_price(position, plan, row, as_of=observed)
            if not decision["hard_trigger_confirmed"]:
                return {"status": "rejected", "reason": "observation_does_not_confirm_hard_stop"}

            target = root / _TRIGGER_FILES[domain]
            source = _read_evidence_rows(target, jsonl=True)
            if source["status"] == "unavailable":
                return {"status": "blocked", "reason": "trigger_evidence_file_unreadable"}
            rows = source["rows"] or []
            same_observation = [
                item for item in rows if item.get("domain") == domain
                and item.get("position_id") == position["position_id"]
                and item.get("plan_version") == version
                and _time(item.get("observed_at")) == observed
                and item.get("kind") == row["kind"]
            ]
            if same_observation:
                if all(item.get("price") == row["price"] for item in same_observation):
                    return {"status": "already_recorded", "kind": "hard_trigger"}
                return {"status": "conflict", "reason": "conflicting_trigger_observation"}
            _replace_history(target, rows + [dict(row, recorded_at=stamp.isoformat())])
            return {"status": "recorded", "kind": "hard_trigger",
                    "position_id": position["position_id"], "plan_version": version,
                    "scope": "trigger_evidence_only_no_order_or_fill"}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError):
        return {"status": "unavailable", "reason": "trigger_evidence_not_recorded"}


def _record_target_fill(root, lock, *, symbol, params, now):
    """Bind one booked sale to the reduction target of its historical plan."""
    import re
    from real_ledger import RealRecoveryStore

    required = {"confirm", "kind", "position_id", "event_id", "plan_version", "evidence_ref"}
    if (set(params) != required or not isinstance(symbol, str)
            or re.fullmatch(r"[0-9]{6}", symbol) is None
            or type(params["plan_version"]) is not int or params["plan_version"] < 1
            or any(not isinstance(params[k], str) or not params[k].strip()
                   or len(params[k]) > limit for k, limit in
                   (("position_id", 128), ("event_id", 128), ("evidence_ref", 512)))):
        return {"status": "rejected", "reason": "invalid_target_fill_parameters"}

    root = Path(root)
    try:
        with lock.acquire(timeout=2):
            if (root / RealRecoveryStore.JOURNAL).exists() or (root / RealRecoveryStore.JOURNAL).is_symlink():
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            stamp = now()
            trades = _read_evidence_rows(root / "trades.json", jsonl=False)
            if trades["status"] != "ok":
                return {"status": "blocked", "reason": "trade_source_unavailable"}
            matches = [row for row in trades["rows"] if row.get("event_id") == params["event_id"]]
            if len(matches) != 1:
                return {"status": "blocked", "reason": "booked_sale_identity_unverified"}
            sale = matches[0]
            executed_at = _time(sale.get("executed_at"))
            shares = sale.get("shares")
            if (sale.get("action") != "sell" or sale.get("domain", "real") != "real"
                    or sale.get("symbol") != symbol or sale.get("position_id") != params["position_id"]
                    or type(shares) is not int or shares <= 0 or executed_at is None
                    or executed_at > stamp
                    or sale.get("date") != executed_at.astimezone(_CHINA).date().isoformat()):
                return {"status": "blocked", "reason": "booked_sale_basis_unverified"}

            plans = _read_evidence_rows(root / _PLAN_FILES["real"], jsonl=True)
            selected = select_exit_plan(
                plans["rows"], {"domain": "real", "position_id": sale["position_id"]},
                as_of=executed_at)
            plan = selected.get("plan", {})
            if (selected["status"] != "ok" or plan.get("version") != params["plan_version"]
                    or plan.get("symbol") != symbol or plan.get("target_action") != "reduce"
                    or type(plan.get("target_shares")) is not int or plan["target_shares"] <= 0):
                return {"status": "blocked", "reason": "reduction_plan_at_execution_unverified"}

            row = {"domain": "real", "symbol": symbol, "position_id": sale["position_id"],
                   "event_id": sale["event_id"], "plan_version": plan["version"],
                   "shares": shares, "executed_at": executed_at.isoformat(),
                   "evidence_ref": params["evidence_ref"].strip(),
                   "verification_basis": "operator_confirmed_target_fill"}
            target = root / "real_target_fill_evidence.jsonl"
            source = _read_evidence_rows(target, jsonl=True)
            if source["status"] == "unavailable":
                return {"status": "blocked", "reason": "target_fill_evidence_unreadable"}
            rows = source["rows"] or []
            existing = [item for item in rows if item.get("event_id") == row["event_id"]]
            receipt = {"kind": "target_fill", "event_id": row["event_id"],
                       "plan_version": row["plan_version"], "shares": shares,
                       "scope": "attribution_only_no_trade_or_plan_change"}
            if existing:
                if len(existing) == 1 and all(existing[0].get(k) == v for k, v in row.items()):
                    return dict(receipt, status="already_recorded")
                return {"status": "conflict", "reason": "target_fill_attribution_conflict"}
            _replace_history(target, rows + [dict(row, recorded_at=stamp.isoformat())])
            return dict(receipt, status="recorded")
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError, OverflowError):
        return {"status": "unavailable", "reason": "target_fill_evidence_not_recorded"}