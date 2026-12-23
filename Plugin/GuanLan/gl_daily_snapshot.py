"""Dated daily-report observations. No portfolio or notification access."""
import math
import re
from datetime import date


def number(v, *, positive=False, nonnegative=False):
    if type(v) not in (int, float) or not math.isfinite(v):
        return None
    if positive and v <= 0:
        return None
    if nonnegative and v < 0:
        return None
    return v


def _table(api, action, day, fields, wanted):
    try:
        data = api(action, {"trade_date": day}, ",".join(fields))
        if not isinstance(data, dict):
            raise ValueError("source unavailable")
        names = data.get("fields")
        values = data.get("items")
        if (not isinstance(names, list) or not isinstance(values, list)
                or not all(isinstance(n, str) for n in names)
                or len(names) != len(set(names))
                or not set(fields).issubset(names)):
            raise ValueError("invalid table schema")
        rows = {}
        conflicts = set()
        for value in values:
            if not isinstance(value, (list, tuple)) or len(value) != len(names):
                raise ValueError("invalid table row")
            row = dict(zip(names, value))
            code = row.get("ts_code")
            if not isinstance(code, str) or code not in wanted:
                continue
            if row.get("trade_date") != day or code in rows:
                conflicts.add(code)
                continue
            rows[code] = row
        for code in conflicts:
            rows.pop(code, None)
        return {
            "status": "ok" if set(rows) == wanted else "partial",
            "rows": rows,
            "conflicts": sorted(conflicts),
        }
    except Exception:
        return {"status": "unavailable", "rows": {}, "conflicts": []}


def collect(api, symbols, session, resolve_code):
    if (not isinstance(session, str)
            or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", session)
            or date.fromisoformat(session).isoformat() != session):
        raise ValueError("confirmed completed session required")
    day = session.replace("-", "")
    requested = list(dict.fromkeys(symbols))
    identities = {}
    for symbol in requested:
        if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}", symbol):
            raise ValueError("invalid security identity")
        code = resolve_code(symbol)
        if (not isinstance(code, str)
                or not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", code)
                or code[:6] != symbol):
            raise ValueError("invalid resolved identity")
        identities[symbol] = code
    wanted = set(identities.values())
    daily = _table(api, "daily", day,
                   ("ts_code", "trade_date", "close", "pct_chg"), wanted)
    basic = _table(api, "daily_basic", day,
                   ("ts_code", "trade_date", "close", "volume_ratio", "turnover_rate"),
                   wanted)
    rows = {}
    for symbol, code in identities.items():
        quote = daily["rows"].get(code) or {}
        metrics = basic["rows"].get(code) or {}
        px = number(quote.get("close"), positive=True)
        pct = number(quote.get("pct_chg"))
        basic_px = number(metrics.get("close"), positive=True)
        compatible = (px is not None and basic_px is not None
                      and abs(px - basic_px) < 0.000001)
        ratio = number(metrics.get("volume_ratio"), nonnegative=True) if compatible else None
        turnover = number(metrics.get("turnover_rate"), nonnegative=True) if compatible else None
        issues = []
        if code in daily["conflicts"]:
            issues.append("daily_identity_conflict")
        if code in basic["conflicts"]:
            issues.append("daily_basic_identity_conflict")
        if px is None:
            issues.append("official_close_unavailable")
        if pct is None:
            issues.append("daily_change_unavailable")
        if px is not None and basic_px is not None and not compatible:
            issues.append("daily_basic_close_conflict")
        if ratio is None:
            issues.append("volume_ratio_unavailable")
        if turnover is None:
            issues.append("turnover_unavailable")
        rows[symbol] = {
            "code": symbol, "ts_code": code,
            "trade_date": session,
            "price": px, "change_pct": pct if px is not None else None,
            "volume_ratio": ratio, "turnover": turnover,
            "quote_source": "tushare.daily" if px is not None else None,
            "metric_source": "tushare.daily_basic" if compatible else None,
            "price_basis": "unadjusted" if px is not None else None,
            "issues": issues,
        }
    return {"rows": rows, "daily_status": daily["status"],
            "daily_basic_status": basic["status"]}


def technical(symbol, day, close, kline):
    missing = {
        "technical_status": "unavailable",
        "ma_align": None, "macd_signal": None, "rsi": None,
        "ma5": None, "ma20": None, "ma60": None,
        "next_day_notes": ["目标交易日技术指标待核"],
    }
    if (not isinstance(kline, dict) or kline.get("symbol") != symbol
            or number(close, positive=True) is None):
        return missing
    latest = kline.get("latest")
    summary = kline.get("summary")
    if not isinstance(latest, dict) or not isinstance(summary, dict):
        return missing
    observed = number(latest.get("收盘"), positive=True)
    if (latest.get("日期") != day or observed is None
            or abs(observed - close) > 0.005001):
        return missing
    values = {f"ma{n}": number(latest.get(f"MA{n}"), positive=True)
              for n in (5, 20, 60)}
    rsi = number(latest.get("RSI"))
    if rsi is not None and not 0 <= rsi <= 100:
        rsi = None
    align = summary.get("均线排列")
    signal = summary.get("MACD信号")
    align = align if isinstance(align, str) and align.strip() else None
    signal = signal if isinstance(signal, str) and signal.strip() else None
    notes = []
    if values["ma5"] is not None:
        notes.append(f"MA5支撑/压力: {values['ma5']:.2f}")
    for n, threshold in ((20, 1.5), (60, 2.0)):
        ma = values[f"ma{n}"]
        if ma is not None and abs(close - ma) / ma * 100 < threshold:
            notes.append(f"接近MA{n}({ma:.2f})，待复核突破方向")
    if rsi is not None and rsi > 70:
        notes.append("RSI超买，复核回撤风险")
    elif rsi is not None and rsi < 30:
        notes.append("RSI超卖，不能单凭超卖判定反转")
    complete = all(v is not None for v in (*values.values(), rsi, align, signal))
    if not complete:
        notes.append("部分技术指标缺失")
    return {
        **values, "rsi": rsi, "ma_align": align, "macd_signal": signal,
        "technical_status": "ok" if complete else "partial",
        "technical_date": day, "next_day_notes": notes,
    }