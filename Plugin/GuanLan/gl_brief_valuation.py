"""Deterministic position valuation for completed-session daily briefs.

All monetary totals exposed by this module are integer CNY cents.
Quote prices retain their source precision. No ledger or market IO.
"""
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN

from booking_core import position_basis
from gl_brief_snapshot import (
    DOMAINS, BriefSnapshot, SnapshotError, _active_symbols, _digest,
    _session, _verified_close,
)

CENT = Decimal("0.01")
ZERO = Decimal(0)
EXACT = "cash_debits_v1"
LEGACY = "legacy_unit_estimate_v1"


def money_cents(value):
    """Match existing Python Decimal round-to-cent accounting."""
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        raise SnapshotError("invalid_monetary_amount")
    try:
        number = Decimal(str(value))
        if not number.is_finite():
            raise SnapshotError("invalid_monetary_amount")
        return int(number.quantize(CENT, rounding=ROUND_HALF_EVEN) * 100)
    except (InvalidOperation, OverflowError) as exc:
        raise SnapshotError("invalid_monetary_amount") from exc


def _display_name(position):
    symbol = position["symbol"]
    name = position.get("name")
    if not isinstance(name, str) or not name.strip() or name.strip() == symbol:
        return None
    name = name.strip()
    if len(name) > 64 or not name.isprintable():
        return None
    return name


def _quote(snapshot, symbol, resolve_code):
    row = snapshot.quotes.get(symbol)
    if row is None:
        return None
    expected = resolve_code(symbol)
    checked = _verified_close(row, symbol, snapshot.session, expected)
    if checked is None:
        raise SnapshotError("snapshot_quote_identity_changed")
    return checked


def _trade_name_fallback(trades):
    """Extract latest valid display name per symbol from trade rows (read-only)."""
    names = {}
    if not isinstance(trades, list):
        return names
    for trade in reversed(trades):
        if not isinstance(trade, dict):
            continue
        symbol = trade.get("symbol")
        if not isinstance(symbol, str) or not symbol or symbol in names:
            continue
        candidate = _display_name(trade)
        if candidate is None:
            cf = trade.get("confirmed_fill")
            if isinstance(cf, dict) and cf.get("symbol") == symbol:
                candidate = _display_name(cf)
        if candidate is not None:
            names[symbol] = candidate
    return names


def _position_row(position, quote, domain, fallback_names=None):
    symbol = position["symbol"]
    shares = position["shares"]
    try:
        basis = position_basis(position)
    except (ValueError, TypeError, KeyError, ArithmeticError) as exc:
        raise SnapshotError(domain + "_position_basis_invalid") from exc
    if not isinstance(basis, Decimal) or not basis.is_finite() or basis <= ZERO:
        raise SnapshotError(domain + "_position_basis_invalid")

    origin = position.get("basis_source", LEGACY)
    if origin not in (EXACT, LEGACY):
        raise SnapshotError(domain + "_position_basis_unknown")
    name = _display_name(position)
    name_source = "ledger" if name is not None else "unavailable"
    if name is None and fallback_names:
        fb = fallback_names.get(symbol)
        if fb is not None:
            name = fb
            name_source = "trade_history_fallback"
    row = {
        "symbol": symbol,
        "name": name,
        "name_source": name_source,
        "position_id": position.get("position_id"),
        "shares": shares,
        "basis_source": origin,
        "cost_cents": money_cents(basis),
        "quote_available": quote is not None,
        "close": None,
        "market_value_cents": None,
        "unrealized_pnl_cents": None,
        "unrealized_pct": None,
        "change_pct": None,
        "quote_source": None,
        "quote_date": None,
        "issues": [],
    }
    if domain == "paper":
        group = position.get("group")
        if group not in ("exp", "ctrl_a", "ctrl_b"):
            raise SnapshotError("paper_group_unverified")
        row["group"] = group
        row["pending_action_present"] = bool(position.get("pending_action"))

    if name is None:
        row["issues"].append("name_unavailable")
    if origin == LEGACY:
        row["issues"].append("legacy_cost_estimate")
    if quote is None:
        row["issues"].append("official_close_unavailable")
        return row

    price = Decimal(str(quote["price"]))
    value = price * shares
    gain = value - basis
    change = quote.get("change_pct")
    if (type(change) not in (int, float)
            or not Decimal(str(change)).is_finite()):
        change = None
        row["issues"].append("daily_change_unavailable")
    row.update({
        "close": format(price, "f"),
        "market_value_cents": money_cents(value),
        "unrealized_pnl_cents": money_cents(gain),
        "unrealized_pct": format(
            (gain * 100 / basis).quantize(CENT, rounding=ROUND_HALF_EVEN), "f"
        ),
        "change_pct": change,
        "quote_source": quote["quote_source"],
        "quote_date": quote["trade_date"],
    })
    # Legacy unit costs may have fractional-cent precision. Never force
    # the book value to fit a rounded display by silently altering the P&L.
    rounding = (row["market_value_cents"] - row["cost_cents"]
                - row["unrealized_pnl_cents"])
    if rounding:
        row["display_rounding_cents"] = rounding
        row["issues"].append("display_rounding_difference")
    return row


def _domain_rows(snapshot, domain, quotes):
    active = [
        p for p in snapshot.ledgers[domain]["positions"]
        if p["status"] == "active"
    ]
    symbols = [p["symbol"] for p in active]
    if len(symbols) != len(set(symbols)):
        raise SnapshotError(domain + "_duplicate_active_symbol")

    fallback_names = _trade_name_fallback(snapshot.ledgers[domain].get("trades") or [])
    rows = [
        _position_row(p, quotes[p["symbol"]], domain, fallback_names=fallback_names)
        for p in sorted(active, key=lambda item: item["symbol"])
    ]
    missing = [r["symbol"] for r in rows if not r["quote_available"]]
    legacy = [r["symbol"] for r in rows if r["basis_source"] == LEGACY]
    unnamed = [r["symbol"] for r in rows if r["name"] is None]
    known_rows = [r for r in rows if r["quote_available"]]
    known_value = sum(r["market_value_cents"] for r in known_rows)
    known_gain = sum(r["unrealized_pnl_cents"] for r in known_rows)
    cost = sum(r["cost_cents"] for r in rows)
    return {
        "domain": domain,
        "position_count": len(rows),
        "valued_count": len(known_rows),
        "valuation_complete": not missing,
        "missing_quotes": missing,
        "missing_names": unnamed,
        "legacy_basis_symbols": legacy,
        "cost_cents": cost,
        "known_market_value_cents": known_value,
        "known_unrealized_pnl_cents": known_gain,
        "market_value_cents": known_value if not missing else None,
        "unrealized_pnl_cents": known_gain if not missing else None,
        "display_rounding_cents": sum(
            r.get("display_rounding_cents", 0) for r in known_rows
        ),
        "positions": rows,
    }


def value_snapshot(snapshot, *, resolve_code):
    """Project only the requested accounting facts from an internal snapshot."""
    if not isinstance(snapshot, BriefSnapshot):
        raise SnapshotError("brief_snapshot_required")
    _session(snapshot.session)
    if _digest(snapshot.ledgers) != snapshot.ledger_digest:
        raise SnapshotError("ledger_snapshot_changed")
    symbols = _active_symbols(snapshot.ledgers)
    if not isinstance(snapshot.quotes, dict):
        raise SnapshotError("invalid_snapshot_quotes")
    missing = set(snapshot.missing_quotes)
    available = set(snapshot.quotes)
    if (len(missing) != len(snapshot.missing_quotes)
            or missing & available
            or missing | available != set(symbols)):
        raise SnapshotError("snapshot_coverage_mismatch")

    quotes = {}
    for symbol in symbols:
        quotes[symbol] = _quote(snapshot, symbol, resolve_code)
        if quotes[symbol] is None and symbol not in missing:
            raise SnapshotError("snapshot_quote_missing_unreported")

    result = {
        "report_date": snapshot.session,
        "captured_at": snapshot.captured_at,
        "money_unit": "CNY_cent",
        "price_basis": "unadjusted",
        "valuation_basis": "verified_session_close",
    }
    for domain in DOMAINS:
        result[domain] = _domain_rows(snapshot, domain, quotes)
    return result