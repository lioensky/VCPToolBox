"""SW2021 daily history alignment. No account IO and no inferred trading days."""
from datetime import datetime, timedelta, timezone
import math

CHINA = timezone(timedelta(hours=8))
PERIODS = (1, 5, 10, 20)


def _day(value):
    if not isinstance(value, str) or len(value) != 8 or not value.isascii():
        raise ValueError("invalid session date")
    parsed = datetime.strptime(value, "%Y%m%d").date()
    if parsed.strftime("%Y%m%d") != value:
        raise ValueError("invalid session date")
    return parsed


def _calendar(fetch, end):
    start = end - timedelta(days=60)
    data = fetch("trade_cal", {
        "exchange": "SSE",
        "start_date": start.strftime("%Y%m%d"),
        "end_date": end.strftime("%Y%m%d"),
    }, "cal_date,is_open")
    if not isinstance(data, dict):
        raise ValueError("industry calendar unavailable")
    fields, items = data.get("fields"), data.get("items")
    if (not isinstance(fields, list) or not isinstance(items, list)
            or not all(isinstance(k, str) for k in fields)
            or len(set(fields)) != len(fields)
            or not {"cal_date", "is_open"}.issubset(fields)):
        raise ValueError("industry calendar schema invalid")
    flags = {}
    for item in items:
        if not isinstance(item, (list, tuple)) or len(item) != len(fields):
            raise ValueError("industry calendar row invalid")
        row = dict(zip(fields, item))
        d = _day(row["cal_date"])
        flag = row["is_open"]
        if (d < start or d > end or d in flags
                or isinstance(flag, bool) or str(flag) not in ("0", "1")):
            raise ValueError("industry calendar flag invalid")
        flags[d] = str(flag) == "1"
    if not flags.get(end):
        raise ValueError("industry end date is not a confirmed open session")
    expected = []
    cursor = end
    while cursor >= start and len(expected) < 21:
        if cursor not in flags:
            raise ValueError("industry calendar incomplete")
        if flags[cursor]:
            expected.append(cursor.strftime("%Y%m%d"))
        cursor -= timedelta(days=1)
    if len(expected) < 21:
        raise ValueError("industry calendar span insufficient")
    return expected


def session_matrix(industries, histories, fetch, *, now=None):
    """Build an exact-date matrix. A missing quote is never shifted or filled."""
    if (not isinstance(industries, list) or len(industries) != 31
            or not isinstance(histories, list) or len(histories) != 31):
        raise ValueError("industry universe incomplete")
    clock = datetime.now(CHINA) if now is None else now
    if clock.tzinfo is None or clock.utcoffset() is None:
        raise ValueError("timezone-aware clock required")
    clock = clock.astimezone(CHINA)
    latest = clock.date()
    if clock.hour < 15:
        latest -= timedelta(days=1)
    snapshots = []
    codes = set()
    names = set()
    endpoints = set()
    for identity, history in zip(industries, histories):
        if not isinstance(identity, (tuple, list)) or len(identity) != 2:
            raise ValueError("industry identity invalid")
        code, name = identity
        if (not isinstance(code, str) or not code.strip() or code in codes
                or not isinstance(name, str) or not name.strip() or name in names):
            raise ValueError("industry identity invalid")
        codes.add(code)
        names.add(name)
        if not isinstance(history, list) or len(history) < 21:
            raise ValueError("industry history coverage insufficient")
        prices = {}
        previous = None
        for row in history:
            if not isinstance(row, dict):
                raise ValueError("industry quote invalid")
            stamp = row.get("date")
            day = _day(stamp)
            close = row.get("close")
            if (day > latest or (previous is not None and day <= previous)
                    or isinstance(close, bool) or not isinstance(close, (int, float))
                    or not math.isfinite(close) or close <= 0):
                raise ValueError("industry price or date invalid")
            previous = day
            prices[stamp] = close
        endpoints.add(previous)
        snapshots.append((code, name, prices))
    if len(endpoints) != 1:
        raise ValueError("industry end dates do not align")
    end = endpoints.pop()
    expected = _calendar(fetch, end)
    expected_set = set(expected)
    finish = expected[0]
    bases = {str(n): expected[n] for n in PERIODS}
    rows = []
    missing = {}
    coverage = {str(n): 0 for n in PERIODS}
    for code, name, prices in snapshots:
        if any(expected[-1] <= d <= finish and d not in expected_set for d in prices):
            raise ValueError("industry observations on nontrading dates")
        gaps = [d for d in expected if d not in prices]
        if gaps:
            missing[code] = gaps
        row = {"code": code, "name": name, "data_as_of": finish}
        for n in PERIODS:
            key = str(n)
            base = prices.get(bases[key])
            value = None
            if base is not None:
                value = ((prices[finish] - base) / base) * 100
                if not math.isfinite(value):
                    raise ValueError("industry return invalid")
                value = round(value, 4 if n == 1 else 2)
                coverage[key] += 1
            row["pct_" + key + "d"] = value
        rows.append(row)
    return {
        "data_as_of": finish,
        "calendar_verified": True,
        "calendar_exchange": "SSE",
        "basis_dates": bases,
        "period_coverage": coverage,
        "missing_sessions": missing,
        "coverage_complete": not missing,
        "observation_count": len(rows),
        "rows": rows,
    }


def partial_rotation(matrix):
    """Research-only result. Do not expose the strategy's all_sectors contract."""
    if matrix["coverage_complete"]:
        raise ValueError("complete matrix is not a partial result")
    by_period = {}
    for n in PERIODS:
        key = str(n)
        field = "pct_" + key + "d"
        valid = [r for r in matrix["rows"] if r[field] is not None]
        valid.sort(key=lambda r: r[field], reverse=True)
        by_period[key] = {
            "basis_date": matrix["basis_dates"][key],
            "valid_count": len(valid),
            "universe_count": len(matrix["rows"]),
            "ranking_complete": len(valid) == len(matrix["rows"]),
            "top5": [{"code": r["code"], "name": r["name"],
                      "pct": r[field]} for r in valid[:5]],
            "bottom5": [{"code": r["code"], "name": r["name"],
                         "pct": r[field]} for r in reversed(valid[-5:])],
        }
    universe = len(matrix["rows"])
    coverage_text = "；".join(
        f"{n}日{by_period[str(n)]['valid_count']}/{universe}"
        f"（基准{by_period[str(n)]['basis_date']}）"
        for n in PERIODS)
    summary = (
        f"申万一级行业历史窗口不完整，模式partial_rotation。"
        f"行情截至{matrix['data_as_of']}，"
        f"{matrix['calendar_exchange']}交易日历已核验。"
        f"有效端点覆盖：{coverage_text}。"
        "缺失数据不填零，仅展示可核端点收益及样本排名；"
        "不生成完整动量信号，不用于弱市豁免。")
    return {
        "mode": "partial_rotation",
        "coverage_complete": False,
        "eligible_for_exemption": False,
        "calendar_verified": True,
        "calendar_exchange": matrix["calendar_exchange"],
        "data_as_of": matrix["data_as_of"],
        "data_source": "申万官网行情（AKShare）；名单及交易日历：Tushare",
        "total_sectors": len(matrix["rows"]),
        "period_coverage": matrix["period_coverage"],
        "basis_dates": matrix["basis_dates"],
        "missing_sessions": matrix["missing_sessions"],
        "by_period": by_period,
        "observations": matrix["rows"],
        "message": summary,
    }
