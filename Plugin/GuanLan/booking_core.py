"""Shared real-booking arithmetic; no IO, policy, fee estimation or defaults.

Callers own authorization, quantities available, fee source, transaction,
idempotency and metadata. Negative cash is not silently clamped here.
Legacy initial buys do not pre-round their debit; increases do. The explicit
round_debit option preserves that distinction during consolidation.
"""
import math
from decimal import Decimal, InvalidOperation


def _number(value, *, positive=False, nonnegative=False):
    if isinstance(value, bool):
        raise ValueError("boolean accounting number")
    try:
        number = value if isinstance(value, Decimal) else float(value)
        finite = number.is_finite() if isinstance(number, Decimal) else math.isfinite(number)
        if (not finite or (positive and number <= 0)
                or (nonnegative and number < 0)):
            raise ValueError()
        return number
    except (ValueError, TypeError, OverflowError):
        raise ValueError("invalid accounting number") from None


def _quantity(value, *, allow_zero=False):
    if isinstance(value, bool):
        raise ValueError("boolean accounting quantity")
    try:
        number = Decimal(str(value))
        if (not number.is_finite() or number < 0
                or (not allow_zero and number == 0)
                or number != number.to_integral_value()):
            raise ValueError()
        return int(number)
    except (InvalidOperation, ValueError, TypeError, OverflowError):
        raise ValueError("invalid accounting quantity") from None


_CENT = Decimal("0.01")
_BASIS_EXACT = "cash_debits_v1"
_BASIS_LEGACY = "legacy_unit_estimate_v1"


def _decimal_amount(value):
    """Finite decimal conversion; booleans are never accounting amounts."""
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        raise ValueError("invalid accounting amount")
    try:
        result = Decimal(str(value))
        if not result.is_finite():
            raise ValueError("non-finite accounting amount")
        return result
    except (InvalidOperation, OverflowError):
        raise ValueError("invalid accounting amount") from None


def _cent_amount(value):
    """Round a monetary allocation, never a display unit price."""
    from decimal import ROUND_HALF_EVEN
    try:
        return _decimal_amount(value).quantize(_CENT, rounding=ROUND_HALF_EVEN)
    except InvalidOperation:
        raise ValueError("amount exceeds accounting precision") from None


def _stored_cents(value):
    amount = _cent_amount(value)
    if amount <= 0:
        raise ValueError("active total basis must be positive")
    return int(amount * 100)


def position_basis(position):
    """Return remaining total debit; old unit-cost estimates stay identifiable."""
    if not isinstance(position, dict) or position.get("status") != "active":
        raise ValueError("active position required for basis")
    shares = _quantity(position.get("shares"))
    cost = _decimal_amount(position.get("cost"))
    if cost <= 0:
        raise ValueError("invalid unit cost")
    if "cost_basis_cents" not in position:
        if "basis_source" in position:
            raise ValueError("incomplete position basis")
        # Read-only legacy fallback: no history migration or invented precision.
        return cost * shares
    raw = position["cost_basis_cents"]
    if type(raw) is not int or raw <= 0:
        raise ValueError("invalid stored position basis")
    if position.get("basis_source") not in (_BASIS_EXACT, _BASIS_LEGACY):
        raise ValueError("unknown position basis source")
    return Decimal(raw) / 100


def _basis_origin(position):
    if position is None:
        return _BASIS_EXACT
    position_basis(position)
    return position.get("basis_source", _BASIS_LEGACY)


def allocate_sale_basis(position, quantity):
    """Allocate integer cents by held quantity; final sale consumes the remainder."""
    held = _quantity(position.get("shares"))
    sold = sell_quantity(held, quantity)
    cents = _stored_cents(position_basis(position))
    if sold == held:
        return cents, 0
    quotient, remainder = divmod(cents * sold, held)
    if remainder * 2 > held or (remainder * 2 == held and quotient % 2):
        quotient += 1
    if not 0 < quotient < cents:
        raise ValueError("sale cost allocation below monetary resolution")
    return quotient, cents - quotient

def buy_math(price, shares, total_fee, *,
             current_cost=None, current_shares=0, round_debit=False,
             current_basis=None):
    """Compute one buy's debit and merged cost; never estimate a fee."""
    price = _number(price, positive=True)
    shares = _quantity(shares)
    total_fee = _number(total_fee, nonnegative=True)
    old_shares = _quantity(current_shares, allow_zero=True)
    if not isinstance(round_debit, bool):
        raise ValueError("round_debit must be boolean")
    if old_shares:
        old_cost = _number(current_cost, positive=True)
    else:
        if current_cost is not None:
            raise ValueError("cost without existing shares")
        old_cost = price * 0
    try:
        debit = _number(price * shares + total_fee, positive=True)
        if round_debit:
            debit = round(debit, 2)
        if current_basis is not None:
            if not old_shares:
                raise ValueError("aggregate basis without existing shares")
            prior = _decimal_amount(current_basis)
            if prior <= 0:
                raise ValueError("invalid existing basis")
        else:
            prior = _decimal_amount(old_cost) * old_shares
        total = _cent_amount(prior) + _cent_amount(debit)
        quantity = old_shares + shares
        basis = total if isinstance(debit, Decimal) else float(total)
        cost = round(_number(float(total / quantity), positive=True), 4)
        if cost <= 0:
            raise ValueError("rounded cost is not positive")
    except OverflowError:
        raise ValueError("accounting overflow") from None
    return {"cash_debit": debit, "shares": quantity, "cost": cost,
            "cost_basis_total": basis}


def sell_math(price, shares, total_fee, *, cost, allocated_basis=None):
    """Compute net sale proceeds and PnL; remaining unit cost is unchanged."""
    price = _number(price, positive=True)
    shares = _quantity(shares)
    fee = _number(total_fee, nonnegative=True)
    cost = _number(cost, positive=True)
    try:
        amount = _number(price * shares, positive=True)
        credit = _number(amount - fee)
        if allocated_basis is None:
            basis = _number(cost * shares, positive=True)
            net = _number(credit - basis)
            pct = _number(net / basis * 100)
        else:
            allocated = _decimal_amount(allocated_basis)
            if allocated <= 0 or allocated != _cent_amount(allocated):
                raise ValueError("invalid sale basis")
            basis = allocated if isinstance(credit, Decimal) else float(allocated)
            net = _cent_amount(credit) - allocated
            pct = net / allocated * 100
    except OverflowError:
        raise ValueError("accounting overflow") from None
    return {"raw_amount": amount, "cash_credit": credit,
            "cost_basis_total": basis,
            "pnl": round(float(net), 2), "pnl_pct": round(float(pct), 2)}


def cash_after(cash, *, cash_debit=0, cash_credit=0):
    """Return cent-rounded cash; caller decides whether a deficit is acceptable."""
    cash = _number(cash)
    debit = _number(cash_debit, nonnegative=True)
    credit = _number(cash_credit)
    if any(isinstance(value, Decimal) for value in (cash, debit, credit)):
        cash, debit, credit = (
            value if isinstance(value, Decimal) else Decimal(str(value))
            for value in (cash, debit, credit))
    return float(round(_number(cash - debit + credit), 2))

def sell_quantity(held, requested, *, allow_all=False):
    """Resolve an explicit sale; only legacy callers may opt into omitted=all."""
    available = _quantity(held)
    if not isinstance(allow_all, bool):
        raise ValueError("allow_all must be boolean")
    if requested is None and allow_all:
        return available
    quantity = _quantity(requested)
    if quantity > available:
        raise ValueError("sale exceeds held quantity")
    return quantity

def position_after_sale(position, shares, *, closed_date, sell_price, pnl):
    """Return updated position; partial sales preserve unit cost and metadata."""
    import copy
    from datetime import datetime
    if not isinstance(position, dict) or position.get("status") != "active":
        raise ValueError("active position required")
    quantity = sell_quantity(position.get("shares"), shares)
    _number(position.get("cost"), positive=True)
    price = _number(sell_price, positive=True)
    realized = _number(pnl)
    if (not isinstance(closed_date, str)
            or datetime.strptime(closed_date, "%Y-%m-%d").strftime("%Y-%m-%d")
            != closed_date):
        raise ValueError("invalid closing date")
    updated = copy.deepcopy(position)
    remaining = position["shares"] - quantity
    if remaining:
        updated["shares"] = remaining
    else:
        updated.update(status="closed", closed=closed_date,
                       sell_price=float(price), pnl=float(realized))
    return updated

class BookingConflict(ValueError):
    """A ledger conflict; no input document has been changed."""
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def prepare_booking(positions, trades, account, *, side, symbol, price,
                    shares, total_fee, booking_date, event, position=None,
                    new_position=None, risk_updates=None, round_debit=False,
                    require_cash=False, maintain_cash=True):
    """Build the sole real-booking state transition; caller owns the transaction.

    Legacy adapters retain policy checks and fee estimation. Confirmed-fill
    adapters retain identity/evidence and history checks. Both use this plan.
    Explicit compatibility flags preserve old rounding/zero-capital behavior.
    Calculations are recomputed here; callers may preview buy_math for a gate.
    """
    import copy
    from datetime import datetime
    if (not isinstance(positions, list) or not isinstance(trades, list)
            or not isinstance(account, dict) or not isinstance(event, dict)):
        raise ValueError("explicit booking documents required")
    if side not in ("buy", "sell") or not isinstance(symbol, str) or not symbol:
        raise ValueError("invalid booking identity")
    if not all(isinstance(flag, bool) for flag in (require_cash, maintain_cash)):
        raise ValueError("booking flags must be boolean")
    if (not isinstance(booking_date, str)
            or datetime.strptime(booking_date, "%Y-%m-%d").strftime("%Y-%m-%d")
            != booking_date):
        raise ValueError("invalid booking date")
    quantity = _quantity(shares)
    selected = None
    if position is not None:
        if not isinstance(position, dict):
            raise ValueError("position must be an object")
        indexes = [i for i, row in enumerate(positions) if row is position]
        if (len(indexes) != 1 or position.get("status") != "active"
                or position.get("symbol") != symbol):
            raise BookingConflict("position_not_unique")
        selected = indexes[0]
    updates = {} if risk_updates is None else risk_updates
    if (not isinstance(updates, dict)
            or set(updates) - {"stop_loss", "target", "atr_stop_loss"}):
        raise ValueError("unsupported risk metadata update")
    for value in updates.values():
        _number(value, positive=True)
    if side == "sell" and (updates or new_position is not None):
        raise ValueError("sale cannot reset risk or create a position")

    cash = _number(account.get("available_cash"))
    if side == "buy":
        if position is None:
            if (not isinstance(new_position, dict)
                    or new_position.get("symbol") != symbol
                    or new_position.get("status") != "active"):
                raise ValueError("explicit new-position metadata required")
            old_shares, old_cost = 0, None
        else:
            if new_position is not None:
                raise ValueError("cannot replace existing position metadata")
            old_shares = _quantity(position.get("shares"))
            old_cost = _number(position.get("cost"), positive=True)
            if isinstance(price, Decimal):
                old_cost = Decimal(str(old_cost))
        calculation = buy_math(
            price, quantity, total_fee, current_cost=old_cost,
            current_shares=old_shares, round_debit=round_debit,
            current_basis=position_basis(position) if position is not None else None)
        debit = calculation["cash_debit"]
        comparison_cash = Decimal(str(cash)) if isinstance(debit, Decimal) else cash
        if require_cash and comparison_cash < debit:
            raise BookingConflict("cash_conflict")
        final_position = copy.deepcopy(position if position is not None else new_position)
        final_position.update(
            shares=calculation["shares"], cost=calculation["cost"],
            cost_basis_cents=_stored_cents(calculation["cost_basis_total"]),
            basis_source=_basis_origin(position))
        final_position.update(copy.deepcopy(updates))
        delta = {"cash_debit": debit}
        remaining = None
    else:
        if position is None:
            raise BookingConflict("position_missing")
        try:
            sold = sell_quantity(position.get("shares"), quantity)
        except ValueError:
            raise BookingConflict("shares_conflict") from None
        unit_cost = _number(position.get("cost"), positive=True)
        if isinstance(price, Decimal):
            unit_cost = Decimal(str(unit_cost))
        sold_cents, remaining_cents = allocate_sale_basis(position, sold)
        calculation = sell_math(
            price, sold, total_fee, cost=unit_cost,
            allocated_basis=Decimal(sold_cents) / 100)
        credit = calculation["cash_credit"]
        comparison_cash = Decimal(str(cash)) if isinstance(credit, Decimal) else cash
        if require_cash and (credit < 0 or comparison_cash + credit < 0):
            raise BookingConflict("cash_conflict")
        final_position = position_after_sale(
            position, sold, closed_date=booking_date,
            sell_price=price, pnl=calculation["pnl"])
        delta = {"cash_credit": credit}
        remaining = position["shares"] - sold
        final_position.update(cost_basis_cents=remaining_cents,
                              basis_source=_basis_origin(position))

    # Build independent output documents only after all checks and arithmetic.
    planned_positions = copy.deepcopy(positions)
    if selected is None:
        planned_positions.append(final_position)
    else:
        planned_positions[selected] = final_position
    planned_account = copy.deepcopy(account)
    if maintain_cash:
        planned_account["available_cash"] = cash_after(cash, **delta)
        planned_account["updated"] = booking_date
    planned_event = copy.deepcopy(event)
    planned_event.update(symbol=symbol, action=side, price=float(price),
                         shares=quantity, date=booking_date)
    planned_event.update({key: float(value) for key, value in delta.items()})
    if side == "sell":
        planned_event.update(cost_basis=float(unit_cost),
                             allocated_cost_cents=sold_cents,
                             remaining_cost_cents=remaining_cents,
                             basis_source=final_position["basis_source"],
                             pnl=calculation["pnl"], pnl_pct=calculation["pnl_pct"])
    planned_trades = copy.deepcopy(trades)
    planned_trades.append(planned_event)
    return {
        "positions": planned_positions, "trades": planned_trades,
        "account": planned_account, "position": final_position,
        "calculation": calculation, "event": planned_trades[-1],
        "remaining_shares": remaining,
    }
