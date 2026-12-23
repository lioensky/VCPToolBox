"""Evidence for a holding review, never a new exit signal."""
import math
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

from sell_market_evidence import _exchange, _table


def _missing(source, reason="source_unavailable"):
    return {"status": "unavailable", "source": source, "reason": reason}


def _day(value):
    if not isinstance(value, str):
        return None
    for pattern in ("%Y%m%d", "%Y-%m-%d"):
        try:
            return datetime.strptime(value, pattern).date()
        except ValueError:
            pass
    return None


def _num(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def recent_bars(api, code, *, today, include_today):
    fields = ("ts_code", "trade_date", "open", "high", "low", "close",
              "vol", "amount", "pct_chg")
    end = today if include_today else today - timedelta(days=1)
    rows = _table(api("daily", {
        "ts_code": code, "start_date": (end - timedelta(days=45)).strftime("%Y%m%d"),
        "end_date": end.strftime("%Y%m%d"),
    }, ",".join(fields)), fields)
    bars = {}
    for row in rows:
        stamp = _day(row["trade_date"])
        if row["ts_code"] != code or stamp is None or stamp > end or stamp in bars:
            raise ValueError("daily identity or date mismatch")
        values = {key: _num(row[key]) for key in fields[2:]}
        if (any(values[key] is None or values[key] <= 0
                for key in ("open", "high", "low", "close"))
                or not values["low"] <= min(values["open"], values["close"])
                <= max(values["open"], values["close"]) <= values["high"]):
            raise ValueError("invalid daily bar")
        for key in ("vol", "amount"):
            if values[key] is not None and values[key] < 0:
                values[key] = None
        bars[stamp] = dict(values, trade_date=stamp.isoformat())
    ordered = [bars[day] for day in sorted(bars)]
    selected = ordered[-5:]
    volatility = {"status": "unavailable", "reason": "insufficient_daily_bars"}
    if len(ordered) >= 16:
        # End the baseline before the latest observation. This is descriptive
        # ATR, not the production chandelier line or a new exit threshold.
        baseline = ordered[-16:-1]
        ranges = [
            max(cur["high"] - cur["low"], abs(cur["high"] - prev["close"]),
                abs(cur["low"] - prev["close"]))
            for prev, cur in zip(baseline, baseline[1:])
        ]
        atr = sum(ranges) / len(ranges)
        prior, last = ordered[-2:]
        move = last["close"] - prior["close"]
        volatility = {
            "status": "ok", "method": "mean_true_range_14_prior_sessions",
            "baseline_end": prior["trade_date"], "trade_date": last["trade_date"],
            "atr_cny": round(atr, 6), "close_move_cny": round(move, 6),
            "close_move_in_atr": round(move / atr, 4) if atr > 0 else None,
            "scope": "unadjusted_observation_corporate_actions_may_distort",
        }
    if not selected:
        return _missing("tushare.daily", "no_completed_daily_rows")
    return {"status": "ok" if len(selected) == 5 and all(
                row["vol"] is not None and row["amount"] is not None for row in selected
            ) else "partial",
            "source": "tushare.daily", "as_of_trade_date": selected[-1]["trade_date"],
            "price_basis": "unadjusted", "volume_unit": "lots", "amount_unit": "thousand_cny",
            "rows": selected, "volatility_reference": volatility}


def market_comparison(api, bars):
    source = "tushare.daily+tushare.index_daily"
    rows = bars.get("rows") or []
    if not rows or rows[-1].get("pct_chg") is None:
        return _missing(source, "stock_daily_return_unavailable")
    latest = rows[-1]
    key = latest["trade_date"].replace("-", "")
    fields = ("ts_code", "trade_date", "pct_chg")
    benchmark = "000300.SH"
    index_rows = _table(api("index_daily", {
        "ts_code": benchmark, "trade_date": key,
    }, ",".join(fields)), fields)
    if (len(index_rows) != 1 or index_rows[0]["ts_code"] != benchmark
            or index_rows[0]["trade_date"] != key):
        return _missing(source, "benchmark_same_date_unavailable")
    index_pct = _num(index_rows[0]["pct_chg"])
    if index_pct is None:
        return _missing(source, "benchmark_return_unavailable")
    stock_pct = latest["pct_chg"]
    return {"status": "ok", "source": source, "trade_date": latest["trade_date"],
            "benchmark": benchmark, "stock_return_pct": stock_pct,
            "benchmark_return_pct": index_pct,
            "difference_percentage_points": round(stock_pct - index_pct, 4),
            "scope": "same_day_relative_return_not_beta_or_attribution"}


def industry_comparison(api, code, bars):
    source = "tushare.daily+tushare.index_member_all+tushare.sw_daily"
    rows = bars.get("rows") or []
    if not rows or rows[-1].get("pct_chg") is None:
        return _missing(source, "stock_daily_return_unavailable")
    latest = rows[-1]
    day = _day(latest["trade_date"])
    key = day.strftime("%Y%m%d")
    fields = ("ts_code", "l1_code", "l1_name", "in_date", "out_date")
    membership = _table(api("index_member_all", {"ts_code": code},
                            ",".join(fields)), fields)
    matched = set()
    for row in membership:
        if row["ts_code"] != code:
            continue
        entered = _day(row["in_date"])
        left = _day(row["out_date"])
        industry_code, industry_name = row["l1_code"], row["l1_name"]
        if (entered is not None and entered <= day
                and (not row["out_date"] or (left is not None and day < left))
                and isinstance(industry_code, str) and industry_code
                and isinstance(industry_name, str) and industry_name):
            matched.add((industry_code, industry_name))
    if len(matched) != 1:
        return _missing(source, "industry_membership_on_date_unverified")
    industry_code, industry_name = matched.pop()
    fields = ("ts_code", "trade_date", "pct_change")
    index_rows = _table(api("sw_daily", {
        "ts_code": industry_code, "trade_date": key,
    }, ",".join(fields)), fields)
    if (len(index_rows) != 1 or index_rows[0]["ts_code"] != industry_code
            or index_rows[0]["trade_date"] != key):
        return _missing(source, "industry_same_date_unavailable")
    industry_pct = _num(index_rows[0]["pct_change"])
    if industry_pct is None:
        return _missing(source, "industry_return_unavailable")
    stock_pct = latest["pct_chg"]
    return {"status": "ok", "source": source, "trade_date": day.isoformat(),
            "industry": industry_name, "industry_code": industry_code,
            "stock_return_pct": stock_pct, "industry_return_pct": industry_pct,
            "difference_percentage_points": round(stock_pct - industry_pct, 4),
            "scope": "same_day_relative_return_not_beta_or_attribution"}


def recent_flows(fetch, symbol, *, today, include_today):
    raw = fetch(symbol)
    if not isinstance(raw, dict) or raw.get("error") or raw.get("symbol") != symbol:
        return _missing("capital_flow")
    if raw.get("_source") != "Tushare" or raw.get("flow_definition") != "large_plus_extra_large_net":
        return _missing("capital_flow", "dual_definition_not_verified")
    by_day = {}
    for row in raw.get("recent_flow") or []:
        day = _day(row.get("日期"))
        if day is None or day > today or (day == today and not include_today):
            continue
        if day in by_day:
            raise ValueError("duplicate moneyflow date")
        by_day[day] = {"trade_date": day.isoformat(),
                       "large_plus_extra_large_net": _num(row.get("主力净流入")),
                       "active_order_net": _num(row.get("主动买卖净流入"))}
    rows = [by_day[day] for day in sorted(by_day)[-5:]]
    if not rows:
        return _missing("tushare.moneyflow", "no_completed_flow_rows")
    return {"status": "ok" if len(rows) == 5 and all(
                row["large_plus_extra_large_net"] is not None and row["active_order_net"] is not None
                for row in rows) else "partial",
            "source": "tushare.moneyflow", "as_of_trade_date": rows[-1]["trade_date"],
            "unit": "ten_thousand_cny", "rows": rows,
            "scope": "two_distinct_flow_measures_not_institution_identity"}


def screen_review(screen, symbol, *, observed_at):
    raw = screen(symbol)
    if not isinstance(raw, dict) or raw.get("error"):
        return _missing("stock_screen")
    # Keep the underlying facts separate from the buy verdict. A buy-only
    # rejection (including an early return) cannot establish thesis failure.
    reasons = raw.get("rejected_by")
    details = raw.get("details")
    details = details if isinstance(details, dict) else {}
    reasons = [item for item in reasons[:12] if isinstance(item, str)] if isinstance(reasons, list) else []
    unknown = {"state": "UNKNOWN"}
    profitability = raw.get("Q2_能赚钱") or unknown
    safety = raw.get("Q5_安全垫") or unknown
    trend = raw.get("Q1_趋势向上") or unknown
    covered = (profitability.get("state") in ("PASS", "FAIL")
               and safety.get("state") in ("PASS", "FAIL")
               and type(trend.get("pass")) is bool)
    return {"status": "ok" if covered else "partial", "source": "stock_screen",
            "observed_at": observed_at, "framework_hash": raw.get("framework_hash"),
            "profitability": profitability, "safety_cushion": safety, "trend": trend,
            "entry_overheat_only": [item for item in reasons
                                    if "超买" in item or "布林上轨" in item],
            "details": {key: details[key] for key in (
                "ROE", "or_yoy", "roe_mode", "fina_period", "fina_ann_date",
                "debt_to_assets", "gpm", "RSI6", "MA_align", "PE_TTM", "PB",
                "close", "valuation_trade_date", "industry", "style_group",
            ) if key in details},
            "warnings": raw.get("warnings") or [],
            "scope": "holding_review_evidence_not_exit_rule"}


_EVENTS = {
    "disclosure_date": (("ann_date", "end_date", "pre_date", "actual_date", "modify_date"),
                        ("ann_date", "pre_date", "actual_date")),
    "dividend": (("ann_date", "imp_ann_date", "div_proc", "record_date", "ex_date", "pay_date"),
                 ("ann_date", "imp_ann_date", "record_date", "ex_date", "pay_date")),
    "share_float": (("ann_date", "float_date", "float_ratio"), ("ann_date", "float_date")),
    "forecast": (("ann_date", "end_date", "type", "summary"), ("ann_date",)),
}


def event_group(api, endpoint, code, *, today, observed_at):
    fields, dates = _EVENTS[endpoint]
    fields = ("ts_code", *fields)
    rows = _table(api(endpoint, {"ts_code": code}, ",".join(fields)), fields)
    output = []
    for row in rows:
        if row["ts_code"] != code:
            raise ValueError("event security mismatch")
        ann = _day(row.get("ann_date"))
        implementation = _day(row.get("imp_ann_date"))
        if ann is None or ann > today or (implementation and implementation > today):
            continue
        relevant = [_day(row.get(key)) for key in dates]
        relevant = [day for day in relevant if day is not None]
        if not any(today - timedelta(days=35) <= day <= today + timedelta(days=60)
                   for day in relevant):
            continue
        record = {key: value[:400] if isinstance(value, str) else (
            _num(value) if value is not None else None)
            for key, value in row.items()}
        if endpoint == "disclosure_date":
            actual = _day(row.get("actual_date"))
            state = "provider_reports_disclosed" if actual and actual <= today else "planned"
        elif endpoint == "dividend":
            state = ("implementation_announced" if implementation
                     and row.get("div_proc") == "实施" else "proposal_or_unconfirmed")
            # An ex-date or pay-date passing does not prove receipt of cash.
        elif endpoint == "share_float":
            state = "unlock_announced"
        else:
            state = "forecast_announced_not_final_result"
        output.append(dict(record, event_state=state))
    output.sort(key=lambda row: _day(row["ann_date"]), reverse=True)
    return {"status": "ok", "source": "tushare." + endpoint,
            "observed_at": observed_at, "rows": output[:5],
            "scope": "provider_subset; planned_dates_are_not_confirmed_execution"}


def suspension_evidence(api, code, *, today, observed_at):
    source = "tushare.suspend_d"
    key = today.strftime("%Y%m%d")
    fields = ("ts_code", "trade_date", "suspend_timing", "suspend_type")
    rows = _table(api("suspend_d", {"ts_code": code, "trade_date": key},
                      ",".join(fields)), fields)
    items = []
    for row in rows:
        if row["ts_code"] != code or _day(row["trade_date"]) != today:
            return _missing(source, "suspension_identity_mismatch")
        if row["suspend_type"] not in ("S", "R"):
            return _missing(source, "suspension_type_unverified")
        items.append({
            "type": "suspension_reported" if row["suspend_type"] == "S" else "resumption_reported",
            "timing": row["suspend_timing"],
        })
    return {"status": "reported" if items else "no_same_day_record_returned",
            "source": source, "trade_date": today.isoformat(), "observed_at": observed_at,
            "rows": items, "scope": "provider_records_not_current_broker_availability"}


def industry_concentration(positions, resolve_sector, *, observed_at, focus_symbol=None):
    """Use recorded cost, not market value; leave unclassified cost visible."""
    if not isinstance(positions, list) or not positions:
        return _missing("local_positions", "no_portfolio_snapshot")
    sectors = {}
    total = 0.0
    focus_cost = None
    invalid_cost_rows = 0
    for row in positions:
        cost, shares = _num(row.get("cost")), row.get("shares")
        if cost is None or cost <= 0 or type(shares) is not int or shares <= 0:
            invalid_cost_rows += 1
            continue
        amount = cost * shares
        if _num(amount) is None:
            invalid_cost_rows += 1
            continue
        try:
            sector = resolve_sector(row["symbol"])
        except Exception:
            sector = None
        sector = sector if isinstance(sector, str) and sector.strip() else "unclassified"
        sectors[sector] = sectors.get(sector, 0.0) + amount
        total += amount
        if row["symbol"] == focus_symbol:
            focus_cost = (focus_cost or 0.0) + amount
    if not total or _num(total) is None:
        return _missing("local_positions", "no_valid_cost_basis")
    return {"status": "partial" if "unclassified" in sectors or invalid_cost_rows else "ok",
            "source": "local_positions+SW_L1", "observed_at": observed_at,
            "basis": "recorded_cost_not_market_weight", "invalid_cost_rows": invalid_cost_rows,
            "focus_symbol": focus_symbol,
            "focus_fraction_of_known_cost": (
                round(focus_cost / total, 6) if focus_cost is not None else None),
            "sectors": [{"industry": key, "cost_cny": round(value, 2),
                         "fraction_of_known_cost": round(value / total, 6)}
                        for key, value in sorted(sectors.items(), key=lambda pair: -pair[1])]}


def collect_review(symbol, *, now, api, screen, flow, sector, portfolio):
    observed_at = now.isoformat()
    market = _exchange(symbol)
    if market is None:
        return {key: _missing(key, "unsupported_market") for key in (
            "fundamental_review", "recent_price_volume", "recent_moneyflow",
            "event_calendar", "industry_concentration", "market_comparison",
            "industry_comparison", "suspension_evidence",
        )}
    code = market[1]
    today = now.date()
    include_today = now.hour >= 15

    def collect(source, fn):
        try:
            return fn()
        except Exception:
            return _missing(source)

    def prices_and_market():
        bars = collect("tushare.daily",
                       lambda: recent_bars(api, code, today=today, include_today=include_today))
        comparison = collect("tushare.daily+tushare.index_daily",
                             lambda: market_comparison(api, bars))
        industry = collect("tushare.sw_daily",
                           lambda: industry_comparison(api, code, bars))
        return bars, comparison, industry

    with ThreadPoolExecutor(max_workers=4) as pool:
        prices = pool.submit(prices_and_market)
        fundamental = pool.submit(
            collect, "stock_screen", lambda: screen_review(screen, symbol, observed_at=observed_at))
        moneyflow = pool.submit(
            collect, "capital_flow",
            lambda: recent_flows(flow, symbol, today=today, include_today=include_today))
        calendar = {
            endpoint: pool.submit(
                collect, "tushare." + endpoint,
                lambda endpoint=endpoint: event_group(
                    api, endpoint, code, today=today, observed_at=observed_at))
            for endpoint in _EVENTS
        }
        concentration = pool.submit(
            collect, "local_positions+SW_L1",
            lambda: industry_concentration(
                portfolio, sector, observed_at=observed_at, focus_symbol=symbol))
        suspension = pool.submit(
            collect, "tushare.suspend_d",
            lambda: suspension_evidence(api, code, today=today, observed_at=observed_at))
        bars, comparison, industry = prices.result()
        return {
            "fundamental_review": fundamental.result(),
            "recent_price_volume": bars,
            "market_comparison": comparison,
            "industry_comparison": industry,
            "suspension_evidence": suspension.result(),
            "recent_moneyflow": moneyflow.result(),
            "event_calendar": {endpoint: future.result() for endpoint, future in calendar.items()},
            "industry_concentration": concentration.result(),
        }