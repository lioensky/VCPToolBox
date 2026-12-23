"""GL-JCL paper ledger reconciliation. Pure arithmetic, no IO or repairs."""
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN
import re

_CENT = Decimal("0.01")
_SYMBOL = re.compile(r"[0-9]{6}")
_INFORMATIONAL = frozenset({
    "buy_rejected", "sell_rejected", "update_params",
})


def _num(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        raise ValueError("invalid paper accounting number")
    try:
        result = Decimal(str(value))
        if not result.is_finite():
            raise ValueError("non-finite paper accounting number")
        return result
    except InvalidOperation:
        raise ValueError("invalid paper accounting value") from None


def _money(value):
    n = _num(value)
    if n != n.quantize(_CENT):
        raise ValueError("cash amount is not whole cents")
    return n


def _amount(value):
    return float(value.quantize(_CENT, rounding=ROUND_HALF_EVEN))


def _identity(row):
    sym = row.get("symbol")
    qty = row.get("shares")
    if (not isinstance(sym, str) or not _SYMBOL.fullmatch(sym)
            or type(qty) is not int or qty <= 0):
        raise ValueError("invalid paper transaction identity")
    return sym, qty


def _execution_amount(row, side, qty):
    name = "cash_debit" if side == "buy" else "cash_credit"
    explicit = _money(row[name]) if name in row else None
    fees = row.get("fees")
    derived = None
    if isinstance(fees, dict) and "total_fee" in fees and "price" in row:
        price = _num(row["price"])
        fee = _money(fees["total_fee"])
        if price <= 0 or fee < 0:
            raise ValueError("invalid paper execution economics")
        gross = (price * qty).quantize(_CENT, rounding=ROUND_HALF_EVEN)
        derived = gross + fee if side == "buy" else gross - fee
    if explicit is None and derived is None:
        raise ValueError("paper cash leg unavailable")
    if explicit is not None and derived is not None and explicit != derived:
        raise ValueError("recorded cash leg conflicts with fees")
    value = explicit if explicit is not None else derived
    if side == "buy" and value <= 0:
        raise ValueError("nonpositive paper buy debit")
    return value


def _remaining_basis(position, qty):
    cost = _num(position.get("cost"))
    if cost <= 0:
        raise ValueError("invalid remaining paper cost")
    if "cost_basis_cents" in position:
        cents = position["cost_basis_cents"]
        if type(cents) is not int or cents <= 0:
            raise ValueError("invalid paper basis cents")
        if position.get("basis_source") not in (
                "cash_debits_v1", "legacy_unit_estimate_v1"):
            raise ValueError("unknown paper basis provenance")
        return Decimal(cents) / 100, position["basis_source"]
    if "basis_source" in position:
        raise ValueError("incomplete basis fields")
    return cost * qty, "legacy_unit_estimate_v1"


def _evaluate(account, positions, trades):
    if not isinstance(account, dict) or not isinstance(positions, list) \
            or not isinstance(trades, list):
        raise ValueError("complete paper documents required")
    capital = _money(account.get("paper_capital"))
    cash = _money(account.get("available_cash"))
    if capital < 0:
        raise ValueError("negative capital")
    cash_events = account.get("cash_events", [])
    if not isinstance(cash_events, list):
        raise ValueError("invalid paper cash event container")
    rows = {}
    issues = []
    unknown_actions = []
    executed = 0
    legacy = set()

    def bucket(sym):
        return rows.setdefault(sym, {
            "net": 0, "held": 0, "buys": Decimal(0),
            "sales": Decimal(0), "realized": Decimal(0),
            "remaining": Decimal(0), "active_rows": 0,
        })

    for index, trade in enumerate(trades, 1):
        if not isinstance(trade, dict):
            raise ValueError("invalid paper transaction row")
        side = trade.get("action")
        if not isinstance(side, str):
            raise ValueError("invalid action")
        if side in _INFORMATIONAL:
            continue
        if side not in ("buy", "sell"):
            unknown_actions.append(index)
            continue
        sym, qty = _identity(trade)
        item = bucket(sym)
        movement = _execution_amount(trade, side, qty)
        executed += 1
        if side == "buy":
            item["net"] += qty
            item["buys"] += movement
        else:
            item["net"] -= qty
            item["sales"] += movement
            item["realized"] += _money(trade.get("pnl"))
            if item["net"] < 0:
                issues.append({"kind": "negative_replay_inventory",
                               "symbol": sym, "row": index})

    for position in positions:
        if not isinstance(position, dict) or position.get("status") not in (
                "active", "closed"):
            raise ValueError("unknown paper position status")
        if position["status"] != "active":
            continue
        sym, qty = _identity(position)
        item = bucket(sym)
        item["held"] += qty
        item["active_rows"] += 1
        basis, origin = _remaining_basis(position, qty)
        item["remaining"] += basis
        if origin == "legacy_unit_estimate_v1":
            legacy.add(sym)

    residuals = []
    for sym, item in sorted(rows.items()):
        if item["net"] != item["held"]:
            issues.append({
                "kind": "shares_mismatch", "symbol": sym,
                "replay_shares": item["net"],
                "active_shares": item["held"],
                "difference": item["net"] - item["held"],
            })
        if item["active_rows"] > 1:
            issues.append({"kind": "duplicate_active_positions", "symbol": sym})
        gap = (item["sales"] - item["buys"] + item["remaining"]
               - item["realized"])
        if gap != 0:
            residuals.append({"symbol": sym, "residual": _amount(gap),
                              "legacy_active_basis": sym in legacy})

    def total(key):
        return sum((item[key] for item in rows.values()), Decimal(0))

    incomplete = bool(unknown_actions or cash_events)
    implied = capital - total("buys") + total("sales")
    cash_diff = cash - implied
    triangle = cash + total("remaining") - capital - total("realized")
    if not incomplete and cash_diff != 0:
        issues.append({"kind": "cash_replay_mismatch",
                       "difference": _amount(cash_diff)})
    if issues:
        status = "FAIL"
    elif incomplete:
        status = "INCOMPLETE"
    elif residuals:
        status = ("WARN" if all(item["legacy_active_basis"] for item in residuals)
                  else "FAIL")
    else:
        status = "PASS"
    return {
        "status": status,
        "executed_rows": executed,
        "quantity_issues": [x for x in issues if x["kind"] != "cash_replay_mismatch"],
        "issues": issues,
        "unknown_action_rows": unknown_actions,
        "cash_event_count": len(cash_events),
        "cash_replay_complete": not incomplete,
        "recorded_cash": _amount(cash),
        "implied_cash": None if incomplete else _amount(implied),
        "cash_diff": None if incomplete else _amount(cash_diff),
        "buy_debits": _amount(total("buys")),
        "sell_credits": _amount(total("sales")),
        "recorded_realized": _amount(total("realized")),
        "active_cost": _amount(total("remaining")),
        "capital_triangle_diff": None if incomplete else _amount(triangle),
        "basis_residuals": residuals,
        "legacy_basis_symbols": sorted(legacy),
        "performance_verified": status == "PASS" and not legacy,
        "scope": "paper execution reconciliation only; no automatic correction",
    }


def reconcile_paper(account, positions, trades):
    """Return explicit uncertainty instead of manufacturing an empty account."""
    try:
        return _evaluate(account, positions, trades)
    except (ValueError, TypeError, KeyError, ArithmeticError, OverflowError):
        return {"status": "UNAVAILABLE", "performance_verified": False,
                "reason": "paper_accounting_evidence_invalid_or_incomplete"}