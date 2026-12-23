"""Pure confirmed-fill validation. No IO, networking or booking at import.

This is an unconnected input contract, not broker verification or approval.
v1 accepts actual total fees only. Historical ordering and ledger conflicts
must be checked by a future transactional importer.
"""
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from request_receipts import ReceiptError, request_key

CHINA = timezone(timedelta(hours=8))


class FillValidationError(ValueError):
    """Invalid input; messages never echo supplied evidence or account data."""


def _text(raw, key, limit=128):
    value = raw.get(key)
    if (not isinstance(value, str) or not value.strip()
            or len(value) > limit or value != value.strip()
            or any(ord(c) < 32 for c in value)):
        raise FillValidationError("invalid field: " + key)
    return value


def _number(raw, key, positive=False, integral=False, cents=False):
    value = raw.get(key)
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise FillValidationError("invalid number: " + key)
    try:
        text = str(value)
        if len(text) > 64 or text != text.strip():
            raise ValueError()
        number = Decimal(text)
        if (not number.is_finite() or number < 0
                or (positive and number == 0) or number > Decimal("1e15")):
            raise ValueError()
        if integral and number != number.to_integral_value():
            raise ValueError()
        if cents and number != number.quantize(Decimal("0.01")):
            raise ValueError()
        return number
    except (InvalidOperation, ValueError, TypeError, OverflowError):
        raise FillValidationError("invalid number: " + key) from None


def _hash(value):
    payload = json.dumps(value, sort_keys=True, ensure_ascii=False,
                         allow_nan=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def normalize_fill(raw, *, now):
    """Return a new whitelisted record; requires an explicit aware clock.

    execution_id is a caller-confirmed execution identifier scoped to this
    local account alias and China trading date, NOT an order identifier.
    No calendar, execution authenticity or account ownership is verified here.
    """
    if not isinstance(raw, dict):
        raise FillValidationError("fill must be an object")
    allowed = {
        "request_id", "account_alias", "execution_id", "symbol", "side",
        "executed_at", "price", "shares", "fee_mode", "total_fee",
        "evidence_type", "evidence_ref", "judgment_id",
        "name", "stop_loss", "target",
    }
    if set(raw) - allowed:
        raise FillValidationError("unsupported fill fields")
    try:
        rid = request_key(raw.get("request_id"))
    except ReceiptError:
        raise FillValidationError("invalid request_id") from None
    if rid is None:
        raise FillValidationError("request_id required")
    account = _text(raw, "account_alias")
    execution = _text(raw, "execution_id")
    symbol = _text(raw, "symbol", 6)
    if not re.fullmatch(r"[0-9]{6}", symbol):
        raise FillValidationError("invalid symbol")
    if raw.get("side") not in ("buy", "sell"):
        raise FillValidationError("invalid side")
    if raw.get("fee_mode") != "actual":
        raise FillValidationError("only actual total fees supported in v1")
    if raw.get("evidence_type") not in (
            "manual_confirmation", "broker_receipt_transcription"):
        raise FillValidationError("unsupported evidence type")
    evidence = _text(raw, "evidence_ref", 512)
    if not isinstance(now, datetime) or now.utcoffset() is None:
        raise FillValidationError("aware clock required")
    stamp = _text(raw, "executed_at", 40)
    try:
        if not re.fullmatch(
                r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+08:00",
                stamp):
            raise ValueError()
        executed = datetime.fromisoformat(stamp)
        if executed.utcoffset() != timedelta(hours=8) or executed > now:
            raise ValueError()
    except (ValueError, TypeError, OverflowError):
        raise FillValidationError("invalid or future executed_at") from None
    price = _number(raw, "price", positive=True)
    shares = _number(raw, "shares", positive=True, integral=True)
    fee = _number(raw, "total_fee", cents=True)
    extras = {}
    if raw.get("judgment_id") is not None:
        extras["judgment_id"] = raw["judgment_id"]
    if raw.get("name") not in (None, ""):
        extras["name"] = _text(raw, "name", 64)
    if raw.get("stop_loss") not in (None, ""):
        extras["stop_loss"] = format(_number(raw, "stop_loss", positive=True).normalize(), "f")
    if raw.get("target") not in (None, ""):
        extras["target"] = format(_number(raw, "target", positive=True).normalize(), "f")
    return {
        "request_id": rid, "account_alias": account,
        "execution_id": execution, "symbol": symbol, "side": raw["side"],
        "executed_at": executed.astimezone(CHINA).isoformat(timespec="seconds"),
        "price": format(price.normalize(), "f"),
        "shares": int(shares), "fee_mode": "actual",
        "total_fee": format(fee, ".2f"),
        "evidence_type": raw["evidence_type"], "evidence_ref": evidence,
        **extras,
    }


def normalize_dated_manual_fill(raw, *, now):
    """Normalize manual confirmations without inventing a broker ID or time."""
    if not isinstance(now, datetime) or now.utcoffset() is None:
        raise FillValidationError("aware clock required")
    day = _text(raw, "trade_date", 10)
    try:
        parsed = datetime.strptime(day, "%Y-%m-%d").date()
        if parsed.isoformat() != day or parsed > now.astimezone(CHINA).date():
            raise ValueError()
    except ValueError:
        raise FillValidationError("invalid or future trade_date") from None
    if raw.get("executed_at") not in (None, ""):
        raise FillValidationError("date-only mode does not accept executed_at")
    if raw.get("evidence_type") != "manual_confirmation":
        raise FillValidationError("date-only mode requires manual confirmation")
    if raw.get("fee_mode") != "estimated" or raw.get("total_fee") is not None:
        raise FillValidationError("date-only mode requires system fee estimation")
    allowed = {
        "request_id", "account_alias", "execution_id", "symbol", "side",
        "trade_date", "executed_at", "price", "shares", "fee_mode",
        "total_fee", "evidence_type", "evidence_ref", "judgment_id",
        "name", "stop_loss", "target",
    }
    if set(raw) - allowed:
        raise FillValidationError("unsupported fill fields")
    try:
        rid = request_key(raw.get("request_id"))
    except ReceiptError:
        raise FillValidationError("invalid request_id") from None
    if rid is None:
        raise FillValidationError("request_id required")
    symbol = _text(raw, "symbol", 6)
    if not re.fullmatch(r"[0-9]{6}", symbol):
        raise FillValidationError("invalid symbol")
    side = raw.get("side")
    if side not in ("buy", "sell"):
        raise FillValidationError("invalid side")
    execution = (_text(raw, "execution_id")
                 if raw.get("execution_id") not in (None, "") else None)
    extras = {}
    if raw.get("judgment_id") is not None:
        extras["judgment_id"] = raw["judgment_id"]
    if raw.get("name") not in (None, ""):
        extras["name"] = _text(raw, "name", 64)
    if raw.get("stop_loss") not in (None, ""):
        extras["stop_loss"] = format(_number(raw, "stop_loss", positive=True).normalize(), "f")
    if raw.get("target") not in (None, ""):
        extras["target"] = format(_number(raw, "target", positive=True).normalize(), "f")
    return {
        "request_id": rid, "account_alias": _text(raw, "account_alias"),
        "execution_id": execution, "symbol": symbol, "side": side,
        "trade_date": day, "executed_at": None,
        "price": format(_number(raw, "price", positive=True).normalize(), "f"),
        "shares": int(_number(raw, "shares", positive=True, integral=True)),
        "fee_mode": "estimated", "evidence_type": "manual_confirmation",
        "evidence_ref": _text(raw, "evidence_ref", 512),
        **extras,
    }


def _check_dated_history(trades, fill, debit, cash):
    """Allow only order-independent append; don't rely on same-day sales."""
    day = fill["trade_date"]
    proceeds_upper_bound = Decimal(0)
    for trade in trades:
        if not isinstance(trade, dict):
            return "invalid_trade_history"
        if trade.get("action") not in ("buy", "sell"):
            continue
        try:
            prior_day = _text(trade, "date", 10)
            if datetime.strptime(prior_day, "%Y-%m-%d").date().isoformat() != prior_day:
                raise ValueError()
            if trade.get("executed_at"):
                stamp = datetime.fromisoformat(trade["executed_at"])
                if stamp.utcoffset() is None or stamp.astimezone(CHINA).date().isoformat() != prior_day:
                    raise ValueError()
            if prior_day > day:
                return "historical_insert_requires_review"
            if prior_day != day:
                continue
            if trade.get("symbol") == fill["symbol"]:
                return "history_order_unknown"
            if fill["side"] == "buy" and trade["action"] == "sell":
                # Gross is an upper bound even when a legacy row has no net credit.
                proceeds_upper_bound += (
                    _number(trade, "price", positive=True)
                    * _number(trade, "shares", positive=True, integral=True))
        except (ValueError, TypeError, OverflowError):
            return "invalid_trade_history"
    if fill["side"] == "buy" and cash - proceeds_upper_bound < debit:
        return "same_day_cash_order_unknown"
    return None
def fill_identity(fill):
    """Identity only, not proof of an executed trade or duplicate lookup."""
    return _hash({
        "account_alias": fill["account_alias"],
        "trade_date": fill["executed_at"][:10],
        "execution_id": fill["execution_id"],
    })


def economic_digest(fill):
    """Canonical economic fields, excluding request/evidence-reference changes.

    Caller must pass a normalize_fill result. A future importer must compare
    this digest under the SAME transaction lock as the booking.
    """
    return _hash({key: fill[key] for key in (
        "account_alias", "execution_id", "symbol", "side",
        "executed_at", "price", "shares", "fee_mode", "total_fee")})


def import_confirmed_fill(raw, *, paths, lock, account_alias, now,
                          assessor=None, fee_estimator=None):
    """Unconnected confirmed-fill prototype; caller supplies isolated paths.

    No default production paths, no broker verification, no policy approval.
    Unsupported or ambiguous histories require reconciliation, not guessing.
    assessor is a trusted read-only callback, invoked under the ledger lock;
    it must not write ledgers, perform nested bookings or send notifications.
    The adapter does not sandbox callback side effects or impose IO deadlines.
    """
    import copy
    import math
    from pathlib import Path
    import real_ledger as ledger
    import request_receipts as receipts
    from booking_core import prepare_booking, sell_quantity, BookingConflict
    from ledger_batch import CommittedOutcomeError

    def pending(code):
        return {"booking_status": "needs_reconciliation",
                "policy_status": "UNKNOWN", "reason_code": code,
                "retry_safe": False}

    date_only = isinstance(raw, dict) and "trade_date" in raw
    fill = (normalize_dated_manual_fill(raw, now=now) if date_only
            else normalize_fill(raw, now=now))
    day = fill["trade_date"] if date_only else fill["executed_at"][:10]
    if fill["account_alias"] != account_alias:
        return pending("account_mismatch")
    if not isinstance(paths, dict) or set(paths) != {"account", "positions", "trades"}:
        raise FillValidationError("explicit three ledger paths required")
    targets = {key: Path(value) for key, value in paths.items()}
    if any(not path.is_absolute() or path.is_symlink()
           for path in targets.values()):
        raise FillValidationError("absolute nonsymlink ledger paths required")
    request_args = dict(fill)
    request_args.pop("request_id")
    if date_only:
        # A local request key is not a broker execution ID. When one was
        # supplied, share its dated identity with the exact-time path.
        identity = (_hash({"account_alias": account_alias, "trade_date": day,
                           "execution_id": fill["execution_id"]})
                    if fill["execution_id"] else
                    _hash({"account_alias": account_alias, "trade_date": day,
                           "manual_request_id": fill["request_id"]}))
        economics = _hash({k: v for k, v in request_args.items()
                           if k not in ("evidence_ref", "evidence_type", "judgment_id",
                                        "name", "stop_loss", "target")})
        request_digest = receipts.fingerprint("confirmed_fill_date_v1", request_args)
    else:
        identity, economics = fill_identity(fill), economic_digest(fill)
        request_digest = receipts.fingerprint("confirmed_fill_v1", request_args)

    def numeric(value, *, positive=False):
        if (isinstance(value, bool) or not isinstance(value, (int, float))
                or not math.isfinite(value) or (positive and value <= 0)):
            raise FillValidationError("invalid ledger numeric value")
        return Decimal(str(value))

    try:
        # Recovery, reads, duplicate checks and all writes share this lock.
        with ledger.access(list(targets.values()), lock):
            account = ledger.read_json(targets["account"], None)
            document = ledger.read_json(targets["positions"], None)
            trades = ledger.read_json(targets["trades"], None)
            if (not isinstance(account, dict)
                    or not isinstance(document, dict)
                    or not isinstance(document.get("positions"), list)
                    or not isinstance(trades, list)):
                return pending("ledger_missing_or_invalid")
            cash = numeric(account.get("available_cash"))
            capital = numeric(account.get("total_capital"))
            if capital < 0:
                return pending("invalid_capital")
            bound_alias = account.get("_confirmed_fill_account_alias")
            if bound_alias is not None and bound_alias != account_alias:
                return pending("ledger_account_mismatch")
            previous = receipts.lookup(account, fill["request_id"], request_digest)
            if previous is not None:
                return previous
            index = account.get("_confirmed_fills_v1", {})
            if not isinstance(index, dict):
                return pending("invalid_execution_index")
            if identity in index:
                entry = index[identity]
                if (not isinstance(entry, dict)
                        or not isinstance(entry.get("result"), dict)):
                    return pending("invalid_execution_index")
                if entry.get("economic_digest") != economics:
                    return pending("execution_conflict")
                return dict(copy.deepcopy(entry["result"]), booking_status="duplicate")
            # Cross-entry guard first: a same-day legacy row matching
            # side+symbol+price+shares is most specifically a possible
            # duplicate of this fill. Explicit human "distinct" confirmation
            # releases both the overlap and those verified rows' same-day
            # ordering ambiguity; all other checks stay unchanged.
            distinct_confirmed = (not date_only and
                                  "distinct" in fill["evidence_ref"].lower())
            def _same_facts(trade):
                if (not isinstance(trade, dict)
                        or (not date_only and trade.get("executed_at"))
                        or trade.get("action") != fill["side"]
                        or trade.get("symbol") != fill["symbol"]
                        or trade.get("date") != day
                        or trade.get("shares") != fill["shares"]
                        or not isinstance(trade.get("price"), (int, float))):
                    return False
                return round(float(trade["price"]), 2) == round(float(fill["price"]), 2)

            overlap_rows = [t for t in trades if _same_facts(t)]
            if overlap_rows and not distinct_confirmed:
                return pending("possible_duplicate_existing_entry")
            if date_only:
                if not callable(fee_estimator):
                    return pending("fee_estimation_unavailable")
                try:
                    estimate = fee_estimator(fill["symbol"], fill["price"],
                                             fill["shares"], fill["side"])
                    fee = _number(estimate, "total_fee", cents=True)
                except Exception:
                    return pending("fee_estimation_unavailable")
                debit = Decimal(fill["price"]) * fill["shares"] + fee
                issue = _check_dated_history(trades, fill, debit, cash)
                if issue:
                    return pending(issue)
                fill["total_fee"] = format(fee, ".2f")
            else:
                stamp = datetime.fromisoformat(fill["executed_at"])
                for trade in trades:
                    if distinct_confirmed and any(t is trade for t in overlap_rows):
                        continue
                    if not isinstance(trade, dict):
                        return pending("invalid_trade_history")
                    if trade.get("action") not in ("buy", "sell"):
                        continue
                    if not trade.get("executed_at"):
                        prior_day = trade.get("date")
                        if not isinstance(prior_day, str) or prior_day >= day:
                            return pending("history_order_unknown")
                        try:
                            datetime.strptime(prior_day, "%Y-%m-%d")
                        except ValueError:
                            return pending("invalid_trade_history")
                    else:
                        try:
                            prior = datetime.fromisoformat(trade["executed_at"])
                            if prior.utcoffset() is None or prior > stamp:
                                return pending("historical_insert_requires_review")
                        except (ValueError, TypeError):
                            return pending("invalid_trade_history")
            positions = document["positions"]
            if any(not isinstance(p, dict)
                   or p.get("status") not in ("active", "closed")
                   or not isinstance(p.get("symbol"), str)
                   for p in positions):
                return pending("invalid_positions")
            matches = [p for p in positions
                       if p["symbol"] == fill["symbol"] and p["status"] == "active"]
            if len(matches) > 1:
                return pending("position_not_unique")
            price, fee = Decimal(fill["price"]), Decimal(fill["total_fee"])
            amount = price * fill["shares"]
            if amount != amount.quantize(Decimal("0.01")):
                return pending("fractional_cent_amount")
            fee_field = "fees_estimated_total" if date_only else "fees_actual_total"
            event = {
                "symbol": fill["symbol"], "action": fill["side"],
                "price": float(price), "shares": fill["shares"], "date": day,
                "executed_at": fill["executed_at"], fee_field: float(fee),
                "fee_mode": fill["fee_mode"], "confirmed_fill": copy.deepcopy(fill),
                "policy_status": "UNKNOWN", "fill_identity": identity}
            result = {
                "booking_status": "booked", "policy_status": "UNKNOWN",
                "policy_note": "Not assessed; booking is not approval",
                "fill_identity": identity}
            if date_only:
                event["recorded_at"] = now.astimezone(CHINA).isoformat(timespec="seconds")
                result.update(trade_date=day, executed_at=None, fee_mode="estimated",
                              fees_estimated_total=float(fee), fee_reconciliation_pending=True)
            position = matches[0] if matches else None
            new_position = None
            if position is not None:
                quantity = position.get("shares")
                if isinstance(quantity, bool) or not isinstance(quantity, int) or quantity <= 0:
                    return pending("invalid_existing_quantity")
                numeric(position.get("cost"), positive=True)
            if fill["side"] == "buy":
                resolved_name = (
                    fill.get("name")
                    or (position.get("name") if position and position.get("name") else None)
                    or fill["symbol"])
                event["name"] = resolved_name
                if position is None:
                    new_position = {
                        "symbol": fill["symbol"], "name": resolved_name,
                        "status": "active", "entry_date": day, "added": day,
                        "stop_loss": float(Decimal(fill["stop_loss"])) if "stop_loss" in fill else None,
                        "target": float(Decimal(fill["target"])) if "target" in fill else None,
                        "entry_reason": ("Confirmed fill; initial risk plan provided"
                                         if "stop_loss" in fill
                                         else "Confirmed fill; policy not assessed")}
            else:
                if position is None:
                    return pending("position_missing")
                try:
                    sell_quantity(quantity, fill["shares"])
                except ValueError:
                    return pending("shares_conflict")
                try:
                    entry_day = datetime.strptime(position["entry_date"], "%Y-%m-%d")
                    if entry_day.strftime("%Y-%m-%d") != position["entry_date"]:
                        raise ValueError()
                    hold_days = (datetime.strptime(day, "%Y-%m-%d") - entry_day).days
                    if hold_days < 0:
                        raise ValueError()
                except (KeyError, ValueError, TypeError):
                    return pending("entry_date_conflict")
                event.update(name=position.get("name", fill["symbol"]),
                             hold_days=hold_days)
            risk_updates = None
            if fill["side"] == "buy" and position is not None:
                upd = {}
                if "stop_loss" in fill and not position.get("stop_loss"):
                    upd["stop_loss"] = float(Decimal(fill["stop_loss"]))
                if "target" in fill and not position.get("target"):
                    upd["target"] = float(Decimal(fill["target"]))
                if upd:
                    risk_updates = upd
            plan = prepare_booking(
                positions, trades, account, side=fill["side"], symbol=fill["symbol"],
                price=price, shares=fill["shares"], total_fee=fee,
                booking_date=day, event=event, position=position,
                new_position=new_position, risk_updates=risk_updates, require_cash=True)
            if (fill["side"] == "buy" and position is not None
                    and fill.get("name")
                    and plan["position"].get("name") in (None, "", fill["symbol"])):
                plan["position"]["name"] = resolved_name
            event = plan["event"]
            account = plan["account"]
            new_cash = account["available_cash"]
            calculation = plan["calculation"]
            if fill["side"] == "buy":
                result["cash_debit"] = float(calculation["cash_debit"])
            else:
                result.update(
                    cash_credit=float(calculation["cash_credit"]),
                    pnl=calculation["pnl"], pnl_pct=calculation["pnl_pct"],
                    remaining_shares=plan["remaining_shares"])
            # Evaluate only after duplicate/conflict checks. The callback gets
            # a copied fill, never mutable ledger objects. No external delivery.
            from fill_policy import assess_policy
            ledger_view = {"trades": trades, "capital": float(capital),
                           "positions": positions, "cleared_until": ""}
            assessment = assess_policy(
                fill, assessor=assessor, now=now, ledger_view=ledger_view)
            result["policy_status"] = assessment["state"]
            result["policy_assessment"] = copy.deepcopy(assessment)
            result["policy_note"] = (
                "Assessment-time existing-gate result only; "
                "not exhaustive or verified trade-time compliance")
            event["policy_status"] = assessment["state"]
            event["policy_assessment"] = copy.deepcopy(assessment)
            if assessment["state"] in ("FAIL", "UNKNOWN"):
                alert = {
                    "alert_id": "fill-policy:" + identity,
                    "state": assessment["state"],
                    "delivery_status": "not_sent",
                    "assessment_as_of": assessment["assessment_as_of"],
                    "scope": assessment["scope"],
                    "trade_time_verified": False}
                event["policy_alert"] = copy.deepcopy(alert)
                result["policy_alert"] = copy.deepcopy(alert)
            batch = ledger.current_batch()
            if ledger.REAL_LIFECYCLE_NAME in batch.store.allowed:
                from decision_audit import stage_real_booking_event

                # A possible match is evidence for review only. It must not
                # change explicit judgment linkage or create a scored forecast.
                if (fill["side"] == "buy" and position is None
                        and fill.get("judgment_id") is None):
                    try:
                        from gl_recommendations import entry_link_candidate
                        from ledger_recovery import RecoveryStore
                        import json as _candidate_json
                        source = batch.store.root / "judgments.jsonl"
                        marker = batch.store.root / RecoveryStore.JOURNAL
                        if (marker.exists() or marker.is_symlink()
                                or source.is_symlink() or not source.is_file()):
                            result["entry_candidate_status"] = "source_unavailable"
                        else:
                            with source.open("r", encoding="utf-8") as stream:
                                rows = [_candidate_json.loads(line)
                                        for line in stream if line.strip()]
                            candidate = entry_link_candidate(
                                rows, symbol=fill["symbol"], trade_date=day,
                                price=float(price), executed_at=fill.get("executed_at"))
                            if candidate is not None:
                                result["entry_candidate_status"] = "possible_match"
                                result["entry_candidate"] = copy.deepcopy(candidate)
                                event["entry_candidate"] = copy.deepcopy(candidate)
                            else:
                                result["entry_candidate_status"] = "no_unique_match"
                    except (OSError, ValueError, TypeError, KeyError, OverflowError,
                            RecursionError, ImportError):
                        result["entry_candidate_status"] = "unverified"

                lifecycle = stage_real_booking_event(
                    plan, position, imported=True, request_id=fill["request_id"],
                    judgment_id=fill.get("judgment_id"))
                result.update(position_id=lifecycle["position_id"],
                              event_id=lifecycle["event_id"],
                              judgment_link_status=lifecycle["judgment_link_status"])
                if "judgment_id" in lifecycle:
                    result.update(judgment_id=lifecycle["judgment_id"],
                                  timing_class=lifecycle["timing_class"])
            result["available_cash"] = new_cash
            account["updated"] = now.astimezone(CHINA).date().isoformat()
            account["_confirmed_fill_account_alias"] = account_alias
            index = copy.deepcopy(index)
            index[identity] = {"economic_digest": economics,
                               "result": copy.deepcopy(result)}
            account["_confirmed_fills_v1"] = index
            plan["account"] = receipts.record(
                account, fill["request_id"], request_digest, result)
            ledger.stage_booking(plan, writers={
                "positions": lambda rows: ledger.write_json(
                    targets["positions"], dict(document, positions=rows)),
                "trades": lambda rows: ledger.write_json(targets["trades"], rows),
                "account": lambda value: ledger.write_json(targets["account"], value)})
        return result
    except BookingConflict as exc:
        return pending(exc.code)
    except receipts.ReceiptConflict:
        return pending("request_conflict")
    except CommittedOutcomeError:
        return {"booking_status": "committed_needs_reconciliation",
                "policy_status": "UNKNOWN", "committed": True,
                "retry_safe": False}
