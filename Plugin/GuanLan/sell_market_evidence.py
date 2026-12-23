"""Read-only market evidence adapters for sell_check.

Adapters take an explicit decision clock and the existing data-provider
callable. They neither recover a ledger nor infer broker availability.
"""
import math
import re
from datetime import date, datetime, time, timedelta, timezone


CHINA = timezone(timedelta(hours=8))
CONTINUOUS = ((time(9, 30), time(11, 30)), (time(13), time(14, 57)))
CLOSE = time(15)


def _clock(as_of):
    if not isinstance(as_of, datetime) or as_of.utcoffset() is None:
        raise ValueError("as_of must be an aware datetime")
    return as_of.astimezone(CHINA)


def _exchange(symbol):
    # Limit the session assumption to supported Shanghai/Shenzhen A-shares.
    if not isinstance(symbol, str) or re.fullmatch(r"[0-9]{6}", symbol) is None:
        return None
    if symbol.startswith(("60", "68")):
        return "SSE", symbol + ".SH"
    if symbol.startswith(("00", "30")):
        return "SZSE", symbol + ".SZ"
    return None


def _table(data, required):
    if not isinstance(data, dict):
        raise ValueError("provider table unavailable")
    fields, items = data.get("fields"), data.get("items")
    if (not isinstance(fields, list) or any(not isinstance(f, str) for f in fields)
            or len(set(fields)) != len(fields) or not set(required) <= set(fields)
            or not isinstance(items, list)):
        raise ValueError("invalid provider table")
    if any(not isinstance(row, (list, tuple)) or len(row) != len(fields) for row in items):
        raise ValueError("invalid provider row")
    return [dict(zip(fields, row)) for row in items]


def trade_calendar(api, symbol, *, as_of, lookahead_days=14):
    """Return a complete, exact-date calendar slice; gaps are not closures."""
    now = _clock(as_of)
    market = _exchange(symbol)
    if market is None:
        return {"status": "unknown", "reason": "unsupported_market"}
    if type(lookahead_days) is not int or not 0 <= lookahead_days <= 31:
        raise ValueError("invalid calendar lookahead")
    start = now.date()
    end = start + timedelta(days=lookahead_days)
    expected = {start + timedelta(days=i) for i in range(lookahead_days + 1)}
    flags = {}
    try:
        rows = _table(api(
            "trade_cal",
            {"exchange": market[0], "start_date": start.strftime("%Y%m%d"),
             "end_date": end.strftime("%Y%m%d")},
            "exchange,cal_date,is_open",
        ), ("exchange", "cal_date", "is_open"))
        for row in rows:
            text, flag = row["cal_date"], row["is_open"]
            if (row["exchange"] != market[0] or not isinstance(text, str)
                    or re.fullmatch(r"[0-9]{8}", text) is None
                    or type(flag) not in (str, int) or str(flag) not in ("0", "1")):
                raise ValueError("invalid calendar row")
            day = datetime.strptime(text, "%Y%m%d").date()
            if day not in expected or day in flags:
                raise ValueError("unexpected or duplicate calendar date")
            flags[day] = str(flag) == "1"
        if set(flags) != expected:
            raise ValueError("calendar coverage incomplete")
    except Exception:
        return {"status": "unknown", "reason": "calendar_unavailable_or_incomplete"}
    return {"status": "ok", "exchange": market[0], "as_of": now.isoformat(),
            "flags": flags, "source": "tushare.trade_cal"}


def official_close(api, symbol, *, session_date, as_of, calendar):
    """Use only the requested completed trading day's unadjusted daily close."""
    now = _clock(as_of)
    market = _exchange(symbol)
    if market is None:
        return {"status": "unknown", "reason": "unsupported_market"}
    if type(session_date) is not date or not isinstance(calendar, dict):
        return {"status": "unknown", "reason": "invalid_close_request"}
    close_at = datetime.combine(session_date, CLOSE, CHINA)
    if close_at > now:
        return {"status": "awaiting_close", "reason": "session_has_not_closed"}
    if (calendar.get("status") != "ok" or calendar.get("exchange") != market[0]
            or calendar.get("flags", {}).get(session_date) is not True):
        return {"status": "unknown", "reason": "trading_day_unconfirmed"}
    key = session_date.strftime("%Y%m%d")
    try:
        rows = _table(api(
            "daily", {"ts_code": market[1], "trade_date": key},
            "ts_code,trade_date,close",
        ), ("ts_code", "trade_date", "close"))
        if not rows:
            return {"status": "unknown", "reason": "exact_daily_close_missing"}
        if (len(rows) != 1 or rows[0]["ts_code"] != market[1]
                or rows[0]["trade_date"] != key):
            raise ValueError("close identity mismatch")
        value = rows[0]["close"]
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise ValueError("invalid close")
    except Exception:
        return {"status": "unknown", "reason": "daily_close_unavailable_or_invalid"}
    return {"status": "ok", "quote": {
        "kind": "official_close", "price": value,
        "observed_at": close_at.isoformat(), "trade_date": session_date.isoformat(),
        "source": "tushare.daily", "price_basis": "unadjusted",
    }}


def continuous_recheck_window(calendar, *, as_of):
    """An observation window, not a promise that the holding can be sold."""
    now = _clock(as_of)
    base = {"broker_sellable_shares": None, "broker_sellable_status": "unknown"}
    if not isinstance(calendar, dict) or calendar.get("status") != "ok":
        return dict(base, status="unknown", reason="calendar_unconfirmed")
    for day, is_open in sorted(calendar["flags"].items()):
        if not is_open or day < now.date():
            continue
        for start_clock, end_clock in CONTINUOUS:
            start = datetime.combine(day, start_clock, CHINA)
            end = datetime.combine(day, end_clock, CHINA)
            if now < end:
                return dict(base, status="in_window" if start <= now else "next_window",
                            window_start=start.isoformat(), window_end=end.isoformat(),
                            source=calendar.get("source"),
                            scope="continuous_quote_recheck_only")
    return dict(base, status="unknown", reason="no_open_window_in_calendar_slice")