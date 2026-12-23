"""Execution evidence for sell_check, not a broker or a tax ledger."""
import math
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP


_CHINA = timezone(timedelta(hours=8))


def parse_sina_depth(fields):
    """Decode optional book fields; leave provider quantities in native units."""
    if len(fields) < 32 or not fields[30].strip() or not fields[31].strip():
        return {"status": "unavailable", "source": "sina"}
    sides = {}
    try:
        for side, start in (("bids", 10), ("asks", 20)):
            levels = []
            for i in range(5):
                size = int(fields[start + 2 * i].strip())
                price = float(fields[start + 2 * i + 1].strip())
                if size < 0 or not math.isfinite(price) or price < 0:
                    raise ValueError("invalid depth")
                if size > 0 and price > 0:
                    levels.append({"level": i + 1, "price": price, "source_quantity": size})
            sides[side] = levels
    except (TypeError, ValueError):
        return {"status": "unavailable", "source": "sina", "reason": "invalid_depth_fields"}
    bid = sides["bids"][0] if sides["bids"] and sides["bids"][0]["level"] == 1 else None
    ask = sides["asks"][0] if sides["asks"] and sides["asks"][0]["level"] == 1 else None
    spread = round(ask["price"] - bid["price"], 6) if bid and ask else None
    return {
        "status": "partial" if len(sides["bids"]) < 5 or len(sides["asks"]) < 5
        or spread is None or spread < 0 else "ok",
        "source": "sina",
        "source_timestamp": fields[30].strip() + " " + fields[31].strip(),
        **sides,
        "spread": spread if spread is not None and spread >= 0 else None,
        "quantity_unit": "provider_native_unverified",
        "scope": "displayed_book_not_guaranteed_execution",
    }


def _bound(row, position):
    return (isinstance(row, dict) and bool(position.get("position_id"))
            and row.get("domain") == position.get("domain")
            and row.get("position_id") == position.get("position_id")
            and row.get("symbol") == position.get("symbol"))


def broker_availability(position, receipt, *, as_of, max_age_seconds=120):
    """No broker connection: consume only a corroborated, fresh observation."""
    unknown = {"broker_sellable_status": "unknown", "broker_sellable_shares": None}
    if not _bound(receipt, position) or receipt.get("source") != "broker_snapshot":
        return unknown
    shares = receipt.get("sellable_shares")
    reference = receipt.get("evidence_ref")
    if (type(shares) is not int or shares < 0 or shares > position["shares"]
            or not isinstance(reference, str) or not reference.strip()):
        return unknown
    try:
        observed = datetime.fromisoformat(receipt["observed_at"])
        local = observed.astimezone(_CHINA)
        checked = as_of.astimezone(_CHINA)
        if (observed.utcoffset() is None or as_of.utcoffset() is None
                or local.date() != checked.date()
                or not 0 <= (checked - local).total_seconds() <= max_age_seconds):
            return unknown
    except (KeyError, ValueError, TypeError, OverflowError):
        return unknown
    return {"broker_sellable_status": "broker_confirmed", "broker_sellable_shares": shares,
            "broker_observed_at": observed.isoformat(), "evidence_ref": reference,
            "source": "broker_snapshot", "scope": "sellable_quantity_not_fill"}


def t_plus_1_estimate(position, evidence, *, sale_date, open_today):
    """Separate same-day acquisition limits from freezes and broker availability."""
    unknown = {"status": "unverified", "reason": "open_day_and_reconciled_lots_required"}
    symbol = position.get("symbol", "")
    if (position.get("domain") != "real" or not symbol.startswith(("60", "68", "00", "30"))
            or open_today is not True or not _bound(evidence, position)
            or evidence.get("source") != "broker_reconciled_fifo"
            or evidence.get("as_of_sale_date") != sale_date.isoformat()):
        return unknown
    lots = evidence.get("lots")
    if not isinstance(lots, list) or not lots:
        return unknown
    total = locked = 0
    for lot in lots:
        try:
            acquired = date.fromisoformat(lot["acquired_on"])
            quantity = lot["remaining_shares"]
        except (KeyError, TypeError, ValueError):
            return unknown
        if type(quantity) is not int or quantity <= 0 or acquired > sale_date:
            return unknown
        total += quantity
        if acquired == sale_date:
            locked += quantity
    if total != position["shares"]:
        return unknown
    return {
        "status": "rule_estimate",
        "source": "broker_reconciled_fifo",
        "trade_date": sale_date.isoformat(),
        "shares_locked_by_same_day_acquisition": locked,
        "shares_not_locked_by_same_day_acquisition": total - locked,
        "scope": "t_plus_1_only_excludes_freezes_and_pending_orders",
    }


def dividend_tax_estimate(position, evidence, *, sale_date, shares):
    """Estimate from a broker-aligned FIFO snapshot with verified tax dates.

    The snapshot must include every remaining lot, including non-entitled
    lots with an explicit empty dividends list. Tax transition dates are
    supplied by reconciled evidence, not guessed from average holding age.
    """
    unavailable = {"status": "unavailable", "reason": "reconciled_dividend_lots_required"}
    if position.get("domain") != "real":
        return {"status": "not_applicable", "reason": "not_real_account"}
    if (not _bound(evidence, position) or evidence.get("source") != "broker_reconciled_fifo"
            or evidence.get("as_of_sale_date") != sale_date.isoformat()
            or type(shares) is not int or shares <= 0 or shares > position["shares"]):
        return unavailable
    lots = evidence.get("lots")
    if not isinstance(lots, list) or not lots:
        return unavailable
    try:
        count = sum(lot["remaining_shares"] for lot in lots)
        if count != position["shares"]:
            return unavailable
        remaining, total = shares, Decimal("0")
        previous = date.min
        for lot in lots:
            quantity = lot["remaining_shares"]
            acquired = date.fromisoformat(lot["acquired_on"])
            dividends = lot["dividends"]
            if (type(quantity) is not int or quantity <= 0 or not previous <= acquired <= sale_date
                    or not isinstance(dividends, list)):
                return unavailable
            previous = acquired
            used = min(remaining, quantity)
            for dividend in dividends:
                entitled = date.fromisoformat(dividend["record_date"])
                rate10_from = date.fromisoformat(dividend["rate_10_from"])
                exempt_from = date.fromisoformat(dividend["exempt_from"])
                reference = dividend["evidence_ref"]
                gross = Decimal(str(dividend["gross_per_share_cny"]))
                if (not acquired <= entitled <= sale_date or not acquired < rate10_from < exempt_from
                        or not isinstance(reference, str) or not reference.strip()
                        or not gross.is_finite() or gross <= 0):
                    return unavailable
                rate = (Decimal("0") if sale_date >= exempt_from else
                        Decimal("0.10") if sale_date >= rate10_from else Decimal("0.20"))
                total += gross * used * rate
            remaining -= used
        tax = float(total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
        if remaining or not math.isfinite(tax):
            return unavailable
    except (AttributeError, KeyError, TypeError, ValueError, InvalidOperation, OverflowError):
        return unavailable
    return {"status": "estimate", "source": "broker_reconciled_fifo", "shares": shares,
            "sale_date": sale_date.isoformat(), "estimated_tax_cny": tax,
            "scope": "gross_dividends_times_applicable_rate; broker_actual_withholding_controls"}