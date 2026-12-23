"""Internal completed-session snapshot coordinator for GuanLan daily briefs.

The caller supplies a short, guarded ledger reader. No lock is held by this
module during network acquisition. Raw ledgers are private intermediate
values, never a public command response.
"""

from copy import deepcopy
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, InvalidOperation
import hashlib
import json
import re

from gl_daily_snapshot import collect
from gl_index_basis import completed_basis, _clock


DOMAINS = ("real", "paper")


class SnapshotError(ValueError):
    """A bounded, safe diagnostic code, not the raw underlying exception."""


@dataclass(frozen=True)
class BriefSnapshot:
    session: str
    captured_at: str
    ledger_digest: str
    ledgers: dict
    benchmark: dict
    quotes: dict
    missing_quotes: tuple
    daily_status: object
    daily_basic_status: object


def _digest(value):
    try:
        raw = json.dumps(
            value, ensure_ascii=False, sort_keys=True,
            separators=(",", ":"), allow_nan=False
        ).encode("utf-8")
    except (TypeError, ValueError, OverflowError) as exc:
        raise SnapshotError("ledger_not_canonical") from exc
    return hashlib.sha256(raw).hexdigest()


def _session(value):
    if not isinstance(value, str) or not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise SnapshotError("invalid_report_date")
    try:
        parsed = date.fromisoformat(value)
    except ValueError as exc:
        raise SnapshotError("invalid_report_date") from exc
    if parsed.isoformat() != value:
        raise SnapshotError("invalid_report_date")
    return value


def _symbol(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{6}", value):
        raise SnapshotError("invalid_security_identity")
    return value


def _active_symbols(ledgers):
    if not isinstance(ledgers, dict) or set(ledgers) != set(DOMAINS):
        raise SnapshotError("ledger_domains_incomplete")
    symbols = set()
    for domain in DOMAINS:
        ledger = ledgers[domain]
        if not isinstance(ledger, dict):
            raise SnapshotError(domain + "_ledger_invalid")
        if not isinstance(ledger.get("account"), dict) or not ledger["account"]:
            raise SnapshotError(domain + "_account_unavailable")
        if not isinstance(ledger.get("positions"), list):
            raise SnapshotError(domain + "_positions_unavailable")
        if not isinstance(ledger.get("trades"), list):
            raise SnapshotError(domain + "_trades_unavailable")
        seen = set()
        for position in ledger["positions"]:
            if not isinstance(position, dict):
                raise SnapshotError(domain + "_position_invalid")
            state = position.get("status")
            if state == "closed":
                continue
            if state != "active":
                raise SnapshotError(domain + "_position_state_unknown")
            symbol = _symbol(position.get("symbol"))
            shares = position.get("shares")
            if type(shares) is not int or shares <= 0:
                raise SnapshotError(domain + "_quantity_invalid")
            identity = position.get("position_id")
            if identity is not None:
                if not isinstance(identity, str) or not identity.strip():
                    raise SnapshotError(domain + "_position_identity_invalid")
                if identity in seen:
                    raise SnapshotError(domain + "_position_identity_duplicate")
                seen.add(identity)
            symbols.add(symbol)
    return sorted(symbols)


def _valid_price(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return False
    try:
        amount = Decimal(str(value))
        return amount.is_finite() and amount > 0
    except (InvalidOperation, ValueError, OverflowError):
        return False


def _verified_close(row, symbol, session, expected_code):
    if not isinstance(row, dict):
        return None
    if (row.get("code") != symbol or row.get("ts_code") != expected_code
            or row.get("trade_date") != session
            or row.get("quote_source") != "tushare.daily"
            or row.get("price_basis") != "unadjusted"
            or not _valid_price(row.get("price"))):
        return None
    issues = row.get("issues", [])
    if not isinstance(issues, list) or "daily_identity_conflict" in issues:
        return None
    return deepcopy(row)


def capture_snapshot(*, read_ledgers, api, resolve_code,
                     report_date=None, now=None):
    """Capture today's completed-session holdings, or fail explicitly.

    No historical reconstruction is attempted with today's live ledgers.
    read_ledgers() must finish and release its shared lock before returning.
    The reader returns real/paper account, positions, and trades documents.
    """
    clock = _clock(now)
    requested = _session(report_date) if report_date is not None else None
    if clock.hour < 15:
        raise SnapshotError("session_not_closed")
    if requested is not None and requested != clock.date().isoformat():
        raise SnapshotError("historical_ledger_snapshot_required")

    benchmark = completed_basis(api, now=clock)
    if (not isinstance(benchmark, dict)
            or benchmark.get("calendar_verified") is not True
            or not benchmark.get("verified_session")):
        raise SnapshotError("report_session_unverified")
    session = _session(benchmark["verified_session"])
    if session != clock.date().isoformat():
        raise SnapshotError("not_current_completed_session")
    if requested is not None and requested != session:
        raise SnapshotError("report_session_mismatch")

    first = deepcopy(read_ledgers())
    symbols = _active_symbols(first)
    fingerprint = _digest(first)

    codes = {}
    for symbol in symbols:
        code = resolve_code(symbol)
        if (not isinstance(code, str)
                or not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", code)
                or code[:6] != symbol):
            raise SnapshotError("security_code_resolution_failed")
        codes[symbol] = code

    if symbols:
        observations = collect(api, symbols, session, codes.__getitem__)
    else:
        observations = {
            "rows": {}, "daily_status": "not_required",
            "daily_basic_status": "not_required",
        }
    if (not isinstance(observations, dict)
            or not isinstance(observations.get("rows"), dict)):
        raise SnapshotError("daily_collection_invalid")

    quotes = {}
    missing = []
    for symbol in symbols:
        row = _verified_close(
            observations["rows"].get(symbol), symbol, session, codes[symbol]
        )
        if row is None:
            missing.append(symbol)
        else:
            quotes[symbol] = row

    second = deepcopy(read_ledgers())
    if _digest(second) != fingerprint:
        raise SnapshotError("ledger_snapshot_changed")

    finished = _clock(now)
    if finished.date() != clock.date():
        raise SnapshotError("report_day_changed")
    return BriefSnapshot(
        session=session,
        captured_at=finished.isoformat(),
        ledger_digest=fingerprint,
        ledgers=first,
        benchmark=deepcopy(benchmark),
        quotes=quotes,
        missing_quotes=tuple(missing),
        daily_status=observations.get("daily_status"),
        daily_basic_status=observations.get("daily_basic_status"),
    )