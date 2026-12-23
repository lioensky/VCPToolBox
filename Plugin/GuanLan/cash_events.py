"""Confirmed external cash events. No network or implicit account initialization."""
import math
import re
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

import request_receipts as receipts
import real_ledger as ledger

_CENT = Decimal("0.01")
_CHINA = timezone(timedelta(hours=8))
_TYPES = {"deposit", "withdraw", "dividend", "tax_adjust"}


def _money(value):
    if type(value) not in (str, int, float):
        raise ValueError("invalid amount type")
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or amount != amount.quantize(_CENT):
            raise ValueError("amount must be finite whole cents")
        return amount.quantize(_CENT)
    except InvalidOperation:
        raise ValueError("invalid amount") from None


def _stored(value):
    number = float(value)
    if not math.isfinite(number) or Decimal(str(number)) != value:
        raise ValueError("account cannot represent amount to cents")
    return number


def register(paths, lock, params):
    if isinstance(params, dict) and params.get("event_type") == "balance_calibration":
        return _record_calibration(paths, lock, params)
    if not isinstance(params, dict) or set(params) - {
            "request_id", "event_type", "amount", "effective_date", "note", "symbol"}:
        raise ValueError("unsupported cash event fields")
    key = receipts.request_key(params.get("request_id"))
    kind = params.get("event_type")
    if key is None or not isinstance(kind, str) or kind not in _TYPES:
        raise ValueError("valid request ID and event type required")
    amount = _money(params.get("amount"))
    note, symbol = params.get("note"), params.get("symbol")
    if amount <= 0 or not isinstance(note, str) or not note.strip() or len(note) > 512:
        raise ValueError("positive amount and voucher description required")
    if kind in ("dividend", "tax_adjust") or symbol is not None:
        if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}", symbol):
            raise ValueError("six-digit associated symbol required")
    effective = params.get("effective_date")
    if not isinstance(effective, str) or date.fromisoformat(effective).isoformat() != effective:
        raise ValueError("invalid effective date")
    args = dict(event_type=kind, amount=str(amount), note=note.strip(),
                effective_date=effective, symbol=symbol)
    digest = receipts.fingerprint("account_cash_event", args)
    positions, trades, account_path = paths
    with ledger.access((positions, trades, account_path), lock):
        account = ledger.read_json(account_path, None)
        if not isinstance(account, dict):
            raise ValueError("existing account required")
        previous = receipts.lookup(account, key, digest)
        if previous is not None:
            return previous
        now = datetime.now(_CHINA)
        if effective > now.date().isoformat():
            raise ValueError("future effective date")
        capital = _money(account["total_capital"])
        cash = _money(account["available_cash"])
        net = _money(account.get("cumulative_dividends", 0))
        events = account.get("cash_events", [])
        if not isinstance(events, list) or any(not isinstance(e, dict) for e in events):
            raise ValueError("invalid cash event ledger")
        if any(e.get("request_id") == key for e in events):
            raise ValueError("event exists without matching receipt; reconcile first")
        if capital < 0:
            raise ValueError("invalid capital anchor")
        sign = -1 if kind in ("withdraw", "tax_adjust") else 1
        if sign < 0 and cash < amount:
            return {"status": "rejected", "reason": "insufficient_cash"}
        if kind == "withdraw" and capital < amount:
            return {"status": "rejected", "reason": "withdrawal_exceeds_capital_anchor"}
        delta = sign * amount
        cash += delta
        if kind in ("deposit", "withdraw"):
            capital += delta
        else:
            net += delta
        event = dict(args, request_id=key, recorded_at=now.isoformat(timespec="seconds"),
                     amount=_stored(amount), cash_delta=_stored(delta))
        account.update(total_capital=_stored(capital), available_cash=_stored(cash),
                       cumulative_dividends=_stored(net), updated=now.date().isoformat(),
                       cash_events=[*events, event])
        result = {"status": "recorded", "event": event, "total_capital": account["total_capital"],
                  "available_cash": account["available_cash"],
                  "net_dividends": account["cumulative_dividends"]}
        ledger.write_json(account_path, receipts.record(account, key, digest, result))
        return result

# Historical corrections are annotations of cash already present, not cash flows.
_CALIBRATIONS = "balance_calibrations_v1"


def _calibration_args(params):
    required = {"request_id", "event_type", "confirm", "effective_date",
                "cash_before", "cash_after", "expected_cash", "evidence_ref", "note"}
    if (not isinstance(params, dict) or set(params) != required
            or params["event_type"] != "balance_calibration"
            or params["confirm"] is not True):
        raise ValueError("explicit calibration evidence and confirmation required")
    key = receipts.request_key(params["request_id"])
    if key is None:
        raise ValueError("missing calibration request ID")
    effective = params["effective_date"]
    if (not isinstance(effective, str)
            or date.fromisoformat(effective).isoformat() != effective):
        raise ValueError("invalid calibration date")
    ref = params["evidence_ref"]
    note = params["note"]
    if (not isinstance(ref, str) or not ref.strip() or len(ref) > 256
            or not isinstance(note, str) or not note.strip() or len(note) > 512):
        raise ValueError("calibration voucher required")
    before = _money(params["cash_before"])
    after = _money(params["cash_after"])
    expected = _money(params["expected_cash"])
    if before == after:
        raise ValueError("zero calibration not permitted")
    for value in (before, after, expected, after - before):
        _stored(value)
    return {
        "request_id": key, "event_type": "balance_calibration",
        "confirm": True, "effective_date": effective,
        "cash_before": format(before, ".2f"), "cash_after": format(after, ".2f"),
        "expected_cash": format(expected, ".2f"),
        "evidence_ref": ref.strip(), "note": note.strip(),
    }


def calibration_total(account):
    """Read only independently evidenced, idempotently recorded adjustments."""
    if not isinstance(account, dict):
        raise ValueError("invalid account")
    rows = account.get(_CALIBRATIONS, [])
    if not isinstance(rows, list):
        raise ValueError("invalid calibration ledger")
    total = Decimal("0.00")
    keys, refs, identities = set(), set(), set()
    for row in rows:
        if (not isinstance(row, dict)
                or set(row) != {"arguments", "delta_cents", "recorded_at"}):
            raise ValueError("invalid calibration entry")
        args = _calibration_args(row["arguments"])
        if args != row["arguments"]:
            raise ValueError("noncanonical calibration evidence")
        key, ref = args["request_id"], args["evidence_ref"]
        identity = (args["effective_date"], args["cash_before"], args["cash_after"])
        if key in keys or ref in refs or identity in identities:
            raise ValueError("duplicate calibration evidence")
        keys.add(key)
        refs.add(ref)
        identities.add(identity)
        stamp = datetime.fromisoformat(row["recorded_at"])
        if (stamp.utcoffset() is None
                or args["effective_date"] > stamp.astimezone(_CHINA).date().isoformat()
                or stamp > datetime.now(_CHINA)):
            raise ValueError("invalid calibration chronology")
        delta = _money(args["cash_after"]) - _money(args["cash_before"])
        if type(row["delta_cents"]) is not int or row["delta_cents"] != int(delta * 100):
            raise ValueError("calibration delta mismatch")
        digest = receipts.fingerprint("balance_calibration_v1", args)
        receipt = receipts.lookup(account, key, digest)
        if (receipt is None or receipt.get("status") != "recorded"
                or receipt.get("event") != row
                or receipt.get("cash_changed") is not False):
            raise ValueError("calibration receipt missing or inconsistent")
        total += delta
    return _money(format(total, ".2f"))


def _record_calibration(paths, lock, params):
    """Annotate a documented prior balance correction. Never post cash twice."""
    args = _calibration_args(params)
    key = args["request_id"]
    digest = receipts.fingerprint("balance_calibration_v1", args)
    positions, trades, account_path = paths
    with ledger.access((positions, trades, account_path), lock):
        account = ledger.read_json(account_path, None)
        if not isinstance(account, dict):
            raise ValueError("existing account required")
        previous = receipts.lookup(account, key, digest)
        running = calibration_total(account)
        rows = account.get(_CALIBRATIONS, [])
        if previous is not None:
            if not any(r["arguments"]["request_id"] == key for r in rows):
                raise ValueError("calibration receipt without evidence")
            return previous
        stamp = datetime.now(_CHINA)
        if args["effective_date"] > stamp.date().isoformat():
            raise ValueError("future calibration")
        cash = _money(account["available_cash"])
        capital = _money(account["total_capital"])
        if capital < 0:
            raise ValueError("invalid capital anchor")
        if cash != _money(args["expected_cash"]):
            return {"status": "rejected", "reason": "calibration_cash_changed"}
        for row in rows:
            old = row["arguments"]
            if (old["evidence_ref"] == args["evidence_ref"]
                    or all(old[k] == args[k] for k in (
                        "effective_date", "cash_before", "cash_after"))):
                return {"status": "rejected", "reason": "calibration_already_documented"}
        delta = _money(args["cash_after"]) - _money(args["cash_before"])
        event = {"arguments": args, "delta_cents": int(delta * 100),
                 "recorded_at": stamp.isoformat(timespec="microseconds")}
        result = {
            "status": "recorded", "event": event,
            "cash_changed": False, "capital_changed": False,
            "available_cash": _stored(cash), "total_capital": _stored(capital),
            "balance_calibration_total": _stored(running + delta),
            "scope": "documented_prior_balance_correction_only",
        }
        updated = dict(account)
        updated[_CALIBRATIONS] = [*rows, event]
        updated = receipts.record(updated, key, digest, result)
        if calibration_total(updated) != running + delta:
            raise ValueError("calibration verification failed")
        ledger.write_json(account_path, updated)
        return result
