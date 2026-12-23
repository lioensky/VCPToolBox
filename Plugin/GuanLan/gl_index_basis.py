"""R6 benchmark provenance. No account IO, no inferred market prices."""
from datetime import datetime, timedelta, timezone, time
import math
import re

CHINA = timezone(timedelta(hours=8))
INDEX_CODE = "sh000300"
DAILY_CODE = "000300.SH"
MAX_AGE = 120

def _clock(now=None):
    value = datetime.now(CHINA) if now is None else now
    if not isinstance(value, datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("timezone-aware clock required")
    return value.astimezone(CHINA)

def _number(value):
    return type(value) in (int, float) and math.isfinite(value)

def _period(clock):
    t = clock.time().replace(tzinfo=None)
    if clock.weekday() >= 5:
        return None
    if time(9, 30) <= t < time(11, 30):
        return "morning"
    if time(13, 0) <= t < time(15, 0):
        return "afternoon"
    return None

def _stamp(value, *, local_source=False):
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    try:
        if local_source and re.fullmatch(r"[0-9]{14}", raw):
            return datetime.strptime(raw, "%Y%m%d%H%M%S").replace(tzinfo=CHINA)
        if not re.fullmatch(
                r"[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}"
                r"(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:?[0-9]{2})?", raw):
            return None
        stamp = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            if not local_source:
                return None
            stamp = stamp.replace(tzinfo=CHINA)
        return stamp.astimezone(CHINA)
    except (ValueError, TypeError, OverflowError):
        return None

def _missing(mode, reason):
    return {"status": "unavailable", "mode": mode,
            "code": INDEX_CODE, "pct_chg": None, "source": None,
            "source_timestamp": None, "trade_date": None,
            "reason": reason}

def _fresh(stamp, clock):
    if stamp is None or stamp.date() != clock.date():
        return False
    return (_period(clock) is not None
            and _period(stamp) == _period(clock)
            and 0 <= (clock - stamp).total_seconds() <= MAX_AGE)

def intraday_basis(fetch, *, now=None):
    """One index observation per scan. Never fall back to a daily bar."""
    try:
        clock = _clock(now)
        if _period(clock) is None:
            return _missing("intraday", "outside_monitoring_window")
        data = fetch([INDEX_CODE])
        clock = _clock(now)
        if (not isinstance(data, dict) or data.get("status") != "ok"
                or data.get("coverage_complete") is not True
                or data.get("all_today") is not True):
            return _missing("intraday", "index_snapshot_unverified")
        rows = data.get("indices")
        if not isinstance(rows, list) or len(rows) != 1:
            return _missing("intraday", "index_identity_ambiguous")
        row = rows[0]
        if (not isinstance(row, dict) or row.get("code") != INDEX_CODE
                or row.get("is_today") is not True
                or row.get("source") not in ("tencent", "sina")):
            return _missing("intraday", "index_identity_unverified")
        stamp = _stamp(row.get("source_timestamp"))
        if not _fresh(stamp, clock):
            return _missing("intraday", "index_quote_not_fresh")
        pct, px, previous = (row.get(k) for k in ("pct_chg", "price", "prev_close"))
        if (not all(_number(v) for v in (pct, px, previous))
                or px <= 0 or previous <= 0):
            return _missing("intraday", "index_quote_invalid")
        reference = (px / previous - 1) * 100
        if not math.isfinite(reference) or abs(reference - pct) > 0.011:
            return _missing("intraday", "index_return_inconsistent")
        return {"status": "ok", "mode": "intraday", "code": INDEX_CODE,
                "pct_chg": pct, "source": row["source"],
                "source_timestamp": stamp.isoformat(),
                "trade_date": stamp.date().isoformat(),
                "age_seconds": round((clock - stamp).total_seconds(), 3),
                "calendar_verified": False,
                "scope": "same-day fresh index observation; not execution authorization"}
    except Exception:
        return _missing("intraday", "index_fetch_or_validation_failed")

def relative_change(stock_pct, stock_timestamp, basis, *, now=None):
    """Return percentage-point deviation only for compatible live observations."""
    try:
        clock = _clock(now)
        if (not _number(stock_pct) or not isinstance(basis, dict)
                or basis.get("status") != "ok"
                or basis.get("mode") != "intraday"
                or basis.get("code") != INDEX_CODE
                or not _number(basis.get("pct_chg"))):
            return None
        index_time = _stamp(basis.get("source_timestamp"))
        stock_time = _stamp(stock_timestamp, local_source=True)
        if (not _fresh(index_time, clock) or not _fresh(stock_time, clock)
                or basis.get("trade_date") != clock.date().isoformat()
                or abs((index_time - stock_time).total_seconds()) > MAX_AGE):
            return None
        delta = stock_pct - basis["pct_chg"]
        return round(delta, 8) if math.isfinite(delta) else None
    except (TypeError, ValueError, OverflowError):
        return None

def _table(data, fields):
    if not isinstance(data, dict):
        raise ValueError("missing data")
    names, items = data.get("fields"), data.get("items")
    if (not isinstance(names, list) or not isinstance(items, list)
            or not all(isinstance(n, str) for n in names)
            or len(names) != len(set(names)) or not set(fields).issubset(names)):
        raise ValueError("invalid table")
    output = []
    for item in items:
        if not isinstance(item, (list, tuple)) or len(item) != len(names):
            raise ValueError("invalid row")
        output.append(dict(zip(names, item)))
    return output

def completed_basis(api, *, now=None):
    """Fetch the exact last completed SSE session; never shift a missing open day."""
    verified_session = None

    def unavailable(reason):
        result = _missing("completed_session", reason)
        result["calendar_verified"] = verified_session is not None
        result["verified_session"] = verified_session
        return result

    try:
        clock = _clock(now)
        end = clock.date()
        if clock.hour < 15:
            end -= timedelta(days=1)
        start = end - timedelta(days=40)
        calendar = _table(api("trade_cal", {
            "exchange": "SSE", "start_date": start.strftime("%Y%m%d"),
            "end_date": end.strftime("%Y%m%d")},
            "cal_date,is_open"), ("cal_date", "is_open"))
        flags = {}
        for row in calendar:
            day = row["cal_date"]
            if not isinstance(day, str) or not re.fullmatch(r"[0-9]{8}", day):
                raise ValueError("invalid calendar date")
            parsed = datetime.strptime(day, "%Y%m%d").date()
            flag = row["is_open"]
            if (not start <= parsed <= end or parsed in flags
                    or type(flag) not in (str, int) or str(flag) not in ("0", "1")):
                raise ValueError("invalid calendar entry")
            flags[parsed] = str(flag) == "1"
        cursor = end
        while cursor >= start:
            if cursor not in flags:
                return _missing("completed_session", "calendar_gap")
            if flags[cursor]:
                break
            cursor -= timedelta(days=1)
        else:
            return _missing("completed_session", "no_confirmed_session")
        verified_session = cursor.isoformat()
        key = cursor.strftime("%Y%m%d")
        rows = _table(api("index_daily", {
            "ts_code": DAILY_CODE, "trade_date": key},
            "ts_code,trade_date,close,pct_chg"),
            ("ts_code", "trade_date", "close", "pct_chg"))
        if len(rows) != 1:
            return unavailable("daily_index_missing_or_duplicate")
        row = rows[0]
        if (row["ts_code"] != DAILY_CODE or row["trade_date"] != key
                or not _number(row["close"]) or row["close"] <= 0
                or not _number(row["pct_chg"])):
            return unavailable("daily_index_identity_or_price_invalid")
        return {"status": "ok", "mode": "completed_session",
                "code": INDEX_CODE, "source": "tushare.index_daily",
                "trade_date": verified_session, "calendar_verified": True,
                "verified_session": verified_session,
                "source_timestamp": None, "pct_chg": row["pct_chg"],
                "close": row["close"]}
    except Exception:
        return unavailable("daily_index_or_calendar_unavailable")

def select_quote_refresh(symbols, observations, fetch, *, now=None):
    """Select complete timestamped replacement quotes for the monitoring set.

    The returned observations are independent rows, never patches to old prices.
    Existing ambiguous primary rows are not silently resolved by taking one.
    """
    clock = _clock(now)
    requested = list(dict.fromkeys(
        s for s in symbols if isinstance(s, str) and re.fullmatch(r"[0-9]{6}", s)))
    source = {}
    duplicates = set()
    requested_set = set(requested)
    for row in observations:
        if not isinstance(row, dict):
            continue
        symbol = row.get("代码")
        if not isinstance(symbol, str) or symbol not in requested_set:
            continue
        if symbol in source:
            duplicates.add(symbol)
        else:
            source[symbol] = row

    needed = []
    for symbol in requested:
        if symbol in duplicates:
            continue
        row = source.get(symbol, {})
        stamp = _stamp(row.get("时间戳"), local_source=True)
        price = row.get("最新价")
        pct = row.get("涨跌幅")
        if (not _fresh(stamp, clock) or not _number(price)
                or price <= 0 or not _number(pct)):
            needed.append(symbol)

    result = {
        "requested": [], "replaced": [], "unresolved": [],
        "ambiguous": sorted(duplicates), "quotes": {},
        "status": "not_needed",
    }
    if not needed:
        return result
    if _period(clock) is None:
        result.update(status="outside_monitoring_window", unresolved=needed)
        return result

    # One adapter invocation. Its existing HTTP batching remains in force.
    result["requested"] = needed
    try:
        reply = fetch(needed)
    except Exception:
        result.update(status="source_unavailable", unresolved=needed)
        return result
    if not isinstance(reply, list):
        result.update(status="source_unavailable", unresolved=needed)
        return result

    end_clock = _clock(now)
    if end_clock.date() != clock.date() or _period(end_clock) != _period(clock):
        result.update(status="window_changed", unresolved=needed)
        return result

    requested_set = set(needed)
    candidates = {}
    conflicts = set()
    for row in reply:
        if not isinstance(row, dict):
            continue
        symbol = row.get("代码")
        if not isinstance(symbol, str) or symbol not in requested_set:
            continue
        if symbol in candidates:
            conflicts.add(symbol)
        else:
            candidates[symbol] = row

    for symbol in needed:
        row = candidates.get(symbol)
        if row is None or symbol in conflicts or row.get("source") != "tencent":
            continue
        timestamp = _stamp(row.get("时间戳"), local_source=True)
        if not _fresh(timestamp, end_clock):
            continue
        price, pct, previous, high = (
            row.get(k) for k in ("最新价", "涨跌幅", "昨收", "最高"))
        if (not all(_number(v) for v in (price, pct, previous, high))
                or price <= 0 or previous <= 0 or high < price):
            continue
        expected = (price / previous - 1) * 100
        if not math.isfinite(expected) or abs(expected - pct) > 0.011:
            continue
        result["quotes"][symbol] = {
            "代码": symbol,
            "名称": row.get("名称") or symbol,
            "最新价": price,
            "涨跌幅": pct,
            "昨收": previous,
            "最高": high,
            "时间戳": timestamp.isoformat(),
            "source": "tencent",
        }
    result["replaced"] = [s for s in needed if s in result["quotes"]]
    result["unresolved"] = [s for s in needed if s not in result["quotes"]]
    result["ambiguous"] = sorted(duplicates | conflicts)
    result["status"] = ("ok" if not result["unresolved"]
                        else "partial" if result["replaced"] else "unavailable")
    return result