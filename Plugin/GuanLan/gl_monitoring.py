# -*- coding: utf-8 -*-
"""GuanLan 增强异动扫描与盘后日报模块（自 main.py 拆出，按需懒加载）。"""
import os
import sys
from datetime import datetime


def _host():
    m = sys.modules.get("main")
    if m is not None:
        return m
    m = sys.modules.get("__main__")
    if m is not None and hasattr(m, "PLUGIN_DIR"):
        return m
    import main as _m
    return _m


class _LazyProxy:
    __slots__ = ("_mod", "_loaded")

    def __init__(self, mod):
        self._mod = mod
        self._loaded = None

    def __getattr__(self, name):
        if self._loaded is None:
            import importlib
            self._loaded = importlib.import_module(self._mod)
        return getattr(self._loaded, name)


ak = _LazyProxy("akshare")
pd = _LazyProxy("pandas")

PLUGIN_DIR = _host().PLUGIN_DIR
DATA_LOCK = _host().DATA_LOCK


def log(msg):
    return _host().log(msg)


def safe_request(func, *args, retries=1, delay=0.5, **kwargs):
    return _host().safe_request(func, *args, retries=retries, delay=delay, **kwargs)


def read_watchlist():
    return _host().read_watchlist()


def read_positions():
    return _host().read_positions()


def _tushare_api(api_name, params, fields=""):
    return _host()._tushare_api(api_name, params, fields)


def _get_spot_data():
    """Get the bounded public primary snapshot; never retry it unbounded."""
    import pandas as pd_local
    from gl_spot_budget import fetch_public_spot
    from gl_datahub import _get_spot_data as normalize_spot
    raw, diagnostics = fetch_public_spot()
    frame = normalize_spot(fetch=lambda: raw) if raw is not None else None
    if frame is None:
        frame = pd_local.DataFrame()
        if diagnostics.get("status") == "ok":
            diagnostics = dict(diagnostics, status="normalization_failed")
    frame.attrs["primary_spot_budget"] = dict(diagnostics)
    return frame


def _sina_batch_quotes(symbols):
    return _host()._sina_batch_quotes(symbols)


def _tencent_batch_quotes(symbols):
    return _host()._tencent_batch_quotes(symbols)


def _get_daily_basic(symbol):
    return _host()._get_daily_basic(symbol)


def get_kline_with_indicators(symbol, days=60):
    return _host().get_kline_with_indicators(symbol, days=days)


def get_capital_flow(symbol):
    return _host().get_capital_flow(symbol)


# ========== 增强异动扫描 ==========

SEVERITY_ORDER = {"normal": 0, "medium": 1, "high": 2, "critical": 3}


def _max_severity(current, new):
    if SEVERITY_ORDER.get(new, 0) > SEVERITY_ORDER.get(current, 0):
        return new
    return current


def get_hs300_change():
    """Compatibility accessor: return a verified benchmark or None."""
    from datetime import timezone, timedelta, time as clock_time
    from gl_index_basis import intraday_basis, completed_basis
    now = datetime.now(timezone(timedelta(hours=8)))
    stamp = now.time().replace(tzinfo=None)
    if (clock_time(9, 30) <= stamp < clock_time(11, 30)
            or clock_time(13, 0) <= stamp < clock_time(15, 0)):
        observation = intraday_basis(lambda codes: _host().index_realtime(codes))
    else:
        observation = completed_basis(_tushare_api)
    return observation.get("pct_chg")


# #4: 冷却基础设施已独立 alert_cooldowns.py (n1271); 各调用点函数体内局部import


def scan_anomalies_enhanced(symbols_override=None):
    """增强版异动扫描 - 7类检测"""
    from time import perf_counter
    scan_started = perf_counter()
    timings = {
        "primary_spot_ms": None,
        "fallback_batch_ms": None,
        "supplement_ms": None,
        "index_ms": None,
    }

    def elapsed_ms(start):
        return round((perf_counter() - start) * 1000, 2)
    if symbols_override:
        watchlist = [{"code": s, "name": s} for s in symbols_override]
    else:
        watchlist = read_watchlist()

    scan_positions = [
        p for p in read_positions() if p.get("status") == "active"]
    from paper_monitor import active_snapshot, evaluate as evaluate_paper
    from datetime import timezone, timedelta
    paper_positions, paper_state = active_snapshot(PLUGIN_DIR, DATA_LOCK)
    paper_symbols = {p["symbol"] for p in paper_positions}
    scan_day = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
    if not watchlist and not scan_positions and not paper_symbols:
        return {
            **evaluate_paper([], paper_state, {}, scan_day),
            "scan_time": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "total": 0, "anomaly_count": 0, "normal_count": 0,
            "anomalies": [],
            "message": "自选股列表为空，请先通过 watchlist_add 添加自选股"
        }

    symbols = [s["code"] for s in watchlist]
    coverage_symbols = list(dict.fromkeys(
        symbols + [p["symbol"] for p in scan_positions]))

    # Paper coverage never changes the source choice for live real/watchlist scans.
    coverage_probe = coverage_symbols or sorted(paper_symbols)
    # 1. 批量实时行情（Batch 12: 默认定向腾讯批量快源，失败/超60只再回退全市场新浪表）
    spot_source = "sina(AKShare全市场)"
    quote_fetch_started_at = datetime.now().isoformat(timespec="seconds")
    target_codes = list(dict.fromkeys(coverage_symbols + sorted(paper_symbols)))
    direct_tencent_missing_metrics = set()
    df_all = None
    primary_report = {"status": "skipped_direct_tencent", "timeout_seconds": None}
    use_direct_tencent = (
        getattr(_get_spot_data, "__module__", None) == __name__
        and os.environ.get("GUANLAN_FORCE_FULL_SPOT") != "1"
        and 0 < len(target_codes) <= 60
    )
    if use_direct_tencent:
        fallback_started = perf_counter()
        try:
            tq_direct = _tencent_batch_quotes(target_codes)
        except Exception as exc:
            log(f"scan定向腾讯批量行情异常: {type(exc).__name__}")
            tq_direct = []
        finally:
            timings["fallback_batch_ms"] = elapsed_ms(fallback_started)
        if tq_direct and len({q.get("代码") for q in tq_direct}.intersection(target_codes)) >= max(1, len(target_codes) * 0.5):
            rows_direct = []
            for q in tq_direct:
                code_q = q.get("代码")
                vr_q = q.get("量比")
                to_q = q.get("换手率")
                mv_q = q.get("流通市值")
                if any(v is None for v in (vr_q, to_q, mv_q)) and code_q:
                    direct_tencent_missing_metrics.add(code_q)
                rows_direct.append({
                    "代码": code_q, "名称": q.get("名称"), "最新价": q.get("最新价", 0),
                    "涨跌幅": q.get("涨跌幅"), "最高": q.get("最高", 0),
                    "昨收": q.get("昨收", 0), "量比": vr_q, "换手率": to_q, "流通市值": mv_q,
                    "时间戳": q.get("时间戳"), "source": q.get("source"),
                })
            df_all = pd.DataFrame(rows_direct)
            spot_source = (
                "tencent(定向快源; 部分指标缺失降级)"
                if direct_tencent_missing_metrics
                else "tencent(定向快源)"
            )
    if df_all is None:
        primary_started = perf_counter()
        try:
            df_all = _get_spot_data()
        except Exception as e:
            df_all = None
            log(f"scan全市场行情异常(新浪源): {e}")
        finally:
            timings["primary_spot_ms"] = elapsed_ms(primary_started)
        primary_report = getattr(df_all, "attrs", {}).get("primary_spot_budget")
        if not isinstance(primary_report, dict):
            primary_report = {"status": "unverified", "timeout_seconds": None}
    # 35c补刀(16:42实弹反馈): 新浪"活着但数据不对"(非None但watchlist全miss)同降级——命中率<50%=隐性故障
    if (df_all is None or not hasattr(df_all, "columns")
            or not {"代码", "最新价"}.issubset(df_all.columns) or (
                coverage_probe
                and len(set(df_all['代码']).intersection(coverage_probe))
                    < len(coverage_probe) * 0.5)):
        pos_syms = [p["symbol"] for p in read_positions() if p.get("status") == "active"]
        fallback_started = perf_counter()
        try:
            tq = _tencent_batch_quotes(list(dict.fromkeys(
                coverage_symbols + pos_syms + sorted(paper_symbols))))
        except Exception as exc:
            log(f"scan腾讯批量行情异常: {type(exc).__name__}")
            tq = []
        finally:
            timings["fallback_batch_ms"] = elapsed_ms(fallback_started)
        if not tq:
            return {"error": "全市场行情获取失败: 新浪源故障且腾讯备胎无数据(35c双源全灭, 此error即哨兵)",
                    "_meta": {"data_quality": {
                        "degraded": True,
                        "source": "unavailable",
                        "primary_spot_budget": primary_report,
                        "positions_missing": len(scan_positions),
                        "watchlist_missing": list(symbols),
                        "freshness_verified": False,
                        "timings_ms": {**timings, "scan_total_ms": elapsed_ms(scan_started)},
                    }},
                    **evaluate_paper(paper_positions, paper_state, {}, scan_day)}
        direct_tencent_missing_metrics = set()
        rows_fb = []
        for q in tq:
            code_q = q.get("代码")
            vr_q = q.get("量比")
            to_q = q.get("换手率")
            mv_q = q.get("流通市值")
            if any(v is None for v in (vr_q, to_q, mv_q)) and code_q:
                direct_tencent_missing_metrics.add(code_q)
            rows_fb.append({
                "代码": code_q, "名称": q.get("名称"), "最新价": q.get("最新价", 0),
                "涨跌幅": q.get("涨跌幅"), "最高": q.get("最高", 0),
                "昨收": q.get("昨收", 0), "量比": vr_q, "换手率": to_q, "流通市值": mv_q,
                "时间戳": q.get("时间戳"), "source": q.get("source"),
            })
        df_all = pd.DataFrame(rows_fb)
        spot_source = (
            "tencent(备胎; 部分指标缺失降级)"
            if direct_tencent_missing_metrics
            else "tencent(备胎)"
        )

    from gl_index_basis import select_quote_refresh, _clock, _fresh, _stamp
    refresh = {"status": "not_requested", "requested": [], "replaced": [],
               "unresolved": [], "ambiguous": [], "quotes": {}}
    if coverage_symbols and not spot_source.startswith("tencent"):
        relevant = df_all[df_all["代码"].isin(coverage_symbols)]
        supplement_started = perf_counter()
        refresh = select_quote_refresh(
            coverage_symbols, relevant.to_dict("records"),
            lambda codes: _tencent_batch_quotes(codes))
        if refresh["requested"]:
            timings["supplement_ms"] = elapsed_ms(supplement_started)
        if refresh["quotes"]:
            # Replace the entire observation, not just its timestamp.
            replacements = pd.DataFrame(list(refresh["quotes"].values()))
            df_all = pd.concat([
                df_all[~df_all["代码"].isin(refresh["replaced"])],
                replacements,
            ], ignore_index=True, sort=False)
    quote_fetch_completed_at = datetime.now().isoformat(timespec="seconds")
    source_timestamps = {}
    source_names = {}
    duplicate_symbols = set()
    paper_quotes = {}
    for _, observation in df_all.iterrows():
        code = str(observation.get("代码"))
        if code in paper_symbols:
            # Ambiguous duplicates are missing evidence, not a choice of first/last.
            paper_quotes[code] = observation.to_dict() if code not in paper_quotes else None
        if code in source_timestamps:
            duplicate_symbols.add(code)
            source_timestamps[code] = None
            source_names[code] = None
            continue
        raw_stamp = observation.get("时间戳")
        source_timestamps[code] = (
            raw_stamp.strip() if isinstance(raw_stamp, str) and raw_stamp.strip()
            else None)
        raw_source = observation.get("source")
        source_names[code] = (
            raw_source if isinstance(raw_source, str) and raw_source.strip()
            else spot_source)
    # Never compare a live stock with an arbitrary daily index bar.
    from gl_index_basis import intraday_basis, relative_change
    index_started = perf_counter()
    benchmark = (intraday_basis(lambda codes: _host().index_realtime(codes))
                 if coverage_symbols else {
                     "status": "not_requested", "mode": "intraday",
                     "pct_chg": None, "reason": "no_real_or_watchlist_symbols"})
    if coverage_symbols:
        timings["index_ms"] = elapsed_ms(index_started)
    hs300_change = benchmark.get("pct_chg")
    relative_skipped = []
    relative_checked = 0
    unverified_quote_symbols = set()

    def usable_observation(symbol):
        stamp = _stamp(source_timestamps.get(symbol), local_source=True)
        return _fresh(stamp, _clock())

    anomalies = []
    normal_count = 0
    missing_watchlist = []  # 35b: watchlist行情缺失收集(不进anomalies防全源故障炸屏, 见_meta.data_quality)

    for item in watchlist:
        sym = item["code"]
        sym_name = item.get("name", sym)

        row = df_all[df_all['代码'] == sym]
        if len(row) != 1:
            missing_watchlist.append(sym)  # Missing or ambiguous observation.
            continue
        if not usable_observation(sym):
            unverified_quote_symbols.add(sym)
            missing_watchlist.append(sym)
            relative_skipped.append(sym)
            continue

        r = row.iloc[0]

        # Invalid prices must not appear as normal/no-anomaly observations.
        import math
        try:
            values = {}
            for field in ("涨跌幅", "最新价", "量比", "换手率",
                          "最高", "昨收", "流通市值"):
                raw_value = r.get(field)
                if sym in refresh["quotes"] and field in ("量比", "换手率", "流通市值"):
                    # These dimensions are unavailable in the replacement adapter.
                    values[field] = 0.0
                    continue
                if isinstance(raw_value, bool) or type(raw_value).__name__ == "bool_":
                    raise ValueError("boolean quote value")
                if field in ("涨跌幅", "最新价"):
                    if raw_value is None or (isinstance(raw_value, str) and not raw_value.strip()):
                        raise ValueError("missing critical quote field")
                    number = float(raw_value)
                else:
                    number = float(raw_value or 0)
                if (not math.isfinite(number)
                        or (field != "涨跌幅" and number < 0)):
                    raise ValueError("invalid quote numeric")
                values[field] = number
            if values["最新价"] <= 0:
                raise ValueError("price unavailable")
        except (TypeError, ValueError, OverflowError):
            missing_watchlist.append(sym)
            continue
        pct = values["涨跌幅"]
        price = round(values["最新价"], 2)
        vol_ratio, turnover = values["量比"], values["换手率"]
        high, prev_close = round(values["最高"], 2), round(values["昨收"], 2)
        flow_mv = values["流通市值"]

        alert = {
            "code": sym,
            "name": sym_name,
            "price": price,
            "change_pct": round(pct, 2),
            "volume_ratio": (None if sym in refresh["quotes"] or r.get("量比") is None
                             else round(vol_ratio, 1)),
            "turnover_rate": (None if sym in refresh["quotes"] or r.get("换手率") is None
                              else round(turnover, 1)),
            "anomaly_types": [],
            "severity": "normal",
            "details": []
        }

        # ===== Tier 1: 立即通知 =====

        # 涨跌停逼近 (≥±8%)
        if abs(pct) >= 8.0:
            alert["anomaly_types"].append("涨跌停逼近")
            alert["severity"] = "critical"
            d = "逼近涨停" if pct > 0 else "逼近跌停"
            alert["details"].append(f"{d}，涨跌幅{pct:+.2f}%")

        # 放量标记（后续结合MA判断）
        heavy_volume = vol_ratio >= 2.5  # V4.1: 突破确认级2.5-3倍(原2.0偏松)

        # ===== Tier 2: 盘中汇总 =====

        # A real 0% is valid, but an absent percentage is not 0%.
        raw_pct = r.get("涨跌幅")
        usable_pct = (raw_pct is not None and not isinstance(raw_pct, bool)
                      and not (isinstance(raw_pct, str) and not raw_pct.strip()))
        deviation = (relative_change(pct, source_timestamps.get(sym), benchmark)
                     if usable_pct and len(row) == 1 else None)
        if deviation is None:
            relative_skipped.append(sym)
        else:
            relative_checked += 1
        if deviation is not None and abs(deviation) >= 3.0:
            alert["anomaly_types"].append("独立走势")
            alert["severity"] = _max_severity(alert["severity"], "medium")
            alert["details"].append(f"偏离沪深300 {deviation:+.2f}个百分点")

        # 换手率异动 (>10%)
        if turnover >= 10.0:
            alert["anomaly_types"].append("高换手率")
            alert["severity"] = _max_severity(alert["severity"], "medium")
            alert["details"].append(f"换手率{turnover:.1f}%")

        # 量价背离 (创新高 + 量比<0.7)
        if prev_close > 0 and high > prev_close * 1.02 and 0 < vol_ratio < 0.7:
            alert["anomaly_types"].append("量价背离")
            alert["severity"] = _max_severity(alert["severity"], "medium")
            alert["details"].append(f"创盘中新高但量比仅{vol_ratio:.1f}，警惕诱多")

        # ===== 深度检查：仅对有异动的个股取K线+资金 =====
        need_deep = heavy_volume or alert["severity"] != "normal"

        if heavy_volume:
            alert["details"].append(f"量比{vol_ratio:.1f}倍")
            if alert["severity"] == "normal":
                alert["severity"] = "medium"

        if need_deep:
            # K线 → MA20/MA60破位
            kline = get_kline_with_indicators(sym, days=35)
            if "latest" in kline:
                ma20 = kline["latest"].get("MA20")
                ma60 = kline["latest"].get("MA60")

                if ma20 and price and prev_close:
                    if heavy_volume and price > ma20 and prev_close <= ma20:
                        alert["anomaly_types"].append("放量突破MA20")
                        alert["severity"] = _max_severity(alert["severity"], "high")
                        alert["details"].append(f"放量突破MA20({ma20:.2f})")
                    elif heavy_volume and price < ma20 and prev_close >= ma20:
                        alert["anomaly_types"].append("放量跌破MA20")
                        alert["severity"] = _max_severity(alert["severity"], "high")
                        alert["details"].append(f"放量跌破MA20({ma20:.2f})")

                if ma60 and price and prev_close:
                    if price > ma60 and prev_close <= ma60:
                        alert["anomaly_types"].append("突破MA60牛熊线")
                        alert["severity"] = _max_severity(alert["severity"], "high")
                        alert["details"].append(f"突破MA60({ma60:.2f})")
                    elif price < ma60 and prev_close >= ma60:
                        alert["anomaly_types"].append("跌破MA60牛熊线")
                        alert["severity"] = _max_severity(alert["severity"], "high")
                        alert["details"].append(f"跌破MA60({ma60:.2f})")

            # A dated daily supplement is not a live tick. Never borrow yesterday's ratio.
            from gl_index_basis import _stamp, _fresh, _clock
            try:
                basic = _get_daily_basic(sym)
            except Exception:
                basic = None
            basic = basic if isinstance(basic, dict) else {}
            basic_day = basic.get("trade_date")
            basic_as_of = basic.get("as_of_date")
            basic_code = basic.get("ts_code")
            raw_ratio = basic.get("volume_ratio")
            observed_quote = _stamp(source_timestamps.get(sym), local_source=True)
            volume_clock = _clock()
            expected_day = volume_clock.strftime("%Y%m%d")
            expected_exchange = (
                "SH" if sym.startswith(("5", "6", "9")) and not sym.startswith("92")
                else "BJ" if sym.startswith(("4", "8", "92"))
                else "SZ" if sym.startswith(("0", "1", "2", "3")) else None)
            ratio_valid = (
                basic.get("_source") == "Tushare daily_basic"
                and expected_exchange is not None
                and basic_code == sym + "." + expected_exchange
                and basic_day == expected_day == scan_day.replace("-", "")
                and basic_as_of == basic_day
                and _fresh(observed_quote, volume_clock)
                and type(raw_ratio) in (int, float)
                and math.isfinite(raw_ratio) and raw_ratio >= 0)
            alert["volume_supplement"] = {
                "status": "ok" if ratio_valid else "unavailable",
                "source": "tushare.daily_basic" if basic.get("_source") == "Tushare daily_basic" else None,
                "trade_date": basic_day if isinstance(basic_day, str) else None,
                "volume_ratio": raw_ratio if ratio_valid else None,
                "scope": "dated_daily_metric_not_realtime_tick",
            }
            if ratio_valid:
                real_vr = float(raw_ratio)
                if real_vr > vol_ratio:
                    vol_ratio = real_vr
                    alert["volume_ratio"] = round(real_vr, 1)
                    alert["volume_ratio_source"] = "tushare.daily_basic"
                    alert["volume_ratio_trade_date"] = basic_day
                    if real_vr >= 2.0 and not heavy_volume:
                        heavy_volume = True
                        alert["anomaly_types"].append("放量(Tushare)")
                        alert["severity"] = _max_severity(alert["severity"], "medium")
                        alert["details"].append(
                            f"同日补充量比{real_vr:.1f}倍(Tushare daily_basic，{basic_day})")

            # 资金流向 → 主力异动
            flow = get_capital_flow(sym)
            import math
            dated_flow = []
            if isinstance(flow, dict) and not flow.get("error"):
                for flow_row in flow.get("recent_flow") or []:
                    try:
                        if not isinstance(flow_row, dict):
                            continue
                        flow_date = datetime.strptime(
                            str(flow_row.get("日期", "")), "%Y-%m-%d").date()
                        raw_net = flow_row.get(
                            "主力净流入万", flow_row.get("主力净流入"))
                        if isinstance(raw_net, bool):
                            continue
                        net = float(raw_net)
                        if not math.isfinite(net) or flow_date > datetime.now().date():
                            continue
                        dated_flow.append((flow_date, net))
                    except (TypeError, ValueError, OverflowError):
                        continue
            dated_flow.sort(key=lambda pair: pair[0], reverse=True)
            current_flow = (
                bool(dated_flow)
                and dated_flow[0][0] == datetime.now().date())
            if dated_flow:
                alert["flow_as_of_date"] = dated_flow[0][0].isoformat()
            if current_flow:
                main_net = dated_flow[0][1]
                if abs(main_net) >= 2000:
                    alert["anomaly_types"].append("主力资金异动")
                    alert["severity"] = _max_severity(alert["severity"], "high")
                    alert["details"].append(f"主力净流入{main_net:+.0f}万")
                elif flow_mv > 0:
                    threshold_1pct = flow_mv * 0.01 / 10000
                    if abs(main_net) >= threshold_1pct:
                        alert["anomaly_types"].append("主力资金异动(占比)")
                        alert["severity"] = _max_severity(alert["severity"], "medium")
                        pct_flow = abs(main_net) * 10000 / flow_mv * 100
                        alert["details"].append(f"主力净流入占流通市值{pct_flow:.1f}%")
            # V4.2 T+1续流验证: 昨日大额流入今日复查, 区分建仓与游资快闪(9/7云铝课)
            if current_flow and len(dated_flow) >= 2:
                # Distinct dated observations, never Python object identity.
                if dated_flow[1][0] < dated_flow[0][0]:
                    prev_net = dated_flow[1][1]
                    today_net = dated_flow[0][1]
                    if prev_net >= 2000:
                        if today_net < 0 and abs(today_net) >= prev_net * 0.5:
                            alert["anomaly_types"].append("T+1快闪嫌疑")
                            alert["severity"] = _max_severity(alert["severity"], "high")
                            alert["details"].append(f"昨主力+{prev_net:.0f}万今回吐{today_net:.0f}万(>=50%)=游资快闪非建仓(V4.2)")
                        elif today_net >= 0:
                            alert["anomaly_types"].append("T+1续流确认")
                            alert["severity"] = _max_severity(alert["severity"], "medium")
                            alert["details"].append(f"昨+{prev_net:.0f}万今+{today_net:.0f}万续流, 建仓特征(V4.2)")

        # 汇总
        if alert["severity"] != "normal":
            anomalies.append(alert)
        else:
            normal_count += 1

    # ===== 持仓监控 =====
    from alert_cooldowns import alert_now
    from exit_plan_monitor import (
        monitoring_basis, observed_stop_kind, observed_structure_kind,
        observed_target_kind, plan_quote_order_issue, read_plan_source)
    plan_monitoring = os.environ.get("GUANLAN_EXIT_PLAN_MONITOR_ENABLED") == "1"
    if plan_monitoring:
        with DATA_LOCK:
            active_positions = [p for p in read_positions() if p.get("status") == "active"]
            observed_basis_at = alert_now()
            plan_source = read_plan_source(PLUGIN_DIR, "real")
            try:
                from gl_catalyst_review import fold_catalyst_reviews as _fold_cat, summarize_position_catalysts as _summarize_cat
                _cat_folded = _fold_cat(PLUGIN_DIR)
            except ImportError:
                _cat_folded, _summarize_cat = None, None
    else:
        active_positions = [p for p in read_positions() if p.get("status") == "active"]
        observed_basis_at, plan_source = None, None
        _cat_folded, _summarize_cat = None, None
    position_monitoring = []
    for pos in active_positions:
        sym = pos["symbol"]
        basis = (monitoring_basis(pos, plan_source, domain="real", as_of=observed_basis_at)
                 if plan_monitoring else None)
        if basis is not None:
            cat_date = basis.get("catalyst_review_date") if basis.get("status") == "effective_plan" else None
            _cat_extra = {}
            if basis.get("status") == "effective_plan":
                if _summarize_cat is not None and pos.get("position_id"):
                    _cat_sum = _summarize_cat(
                        PLUGIN_DIR, domain="real", position_id=pos.get("position_id"),
                        plan_catalyst_date=cat_date, as_of_date=scan_day,
                        folded=_cat_folded,
                    )
                    _cat_extra = {
                        "catalyst_review_date": _cat_sum["catalyst_review_date"],
                        "catalyst_due": _cat_sum["catalyst_due"],
                        "catalyst_open_count": _cat_sum["catalyst_open_count"],
                    }
                else:
                    _cat_extra = {"catalyst_due": bool(cat_date and str(cat_date) <= scan_day)}
            position_monitoring.append({
                "symbol": sym, "position_id": pos.get("position_id"),
                **basis,
                **_cat_extra,
            })
        levels = pos if basis is None else basis
        import math

        def known_risk_price(value):
            # Missing/zero/invalid prices are unknown, never trigger levels.
            if (isinstance(value, bool)
                    or not isinstance(value, (int, float))
                    or not math.isfinite(value) or value <= 0):
                return None
            return value

        stop_loss = known_risk_price(levels.get("stop_loss"))
        target = known_risk_price(levels.get("target"))
        structure_price = known_risk_price(levels.get("structure_price"))
        missing_risk = [
            label for label, value in (("止损", stop_loss), ("目标", target))
            if value is None and not (label == "目标" and basis is not None
                and basis["status"] == "effective_plan" and basis["target"] is None)]
        row_p = df_all[df_all['代码'] == sym]
        if len(row_p) != 1:
            # 35a(2026-09-30): 持仓行情缺失不再静默continue——最该响的哨位不响, 9/30川投16.65触发三档全哑事故主病灶
            missing_types = ["数据缺失"] + (["风控参数缺失"] if missing_risk else [])
            missing_details = [f"持仓行情获取失败，止损{levels.get('stop_loss')}/目标{levels.get('target')}本轮无报价可比较"]
            if missing_risk:
                missing_details.append(f"持仓缺少{'/'.join(missing_risk)}，请尽快补设风控线")
            anomalies.append({
                "code": sym, "name": pos.get("name", sym), "price": None,
                "change_pct": None, "position": True, "_alert_position": pos, "monitoring_basis": basis,
                "anomaly_types": missing_types,
                "severity": "high",
                "details": missing_details
            })
            continue
        quote_issue = plan_quote_order_issue(
            basis, source_timestamps.get(sym), as_of=observed_basis_at)
        if not usable_observation(sym):
            unverified_quote_symbols.add(sym)
            quote_issue = quote_issue or "quote_time_missing_stale_or_outside_session"
        if quote_issue:
            issue_types = ["数据缺失"] + (["风控参数缺失"] if missing_risk else [])
            issue_details = ["行情来源时间缺失、过期、未来、跨交易时段或早于计划生效；本轮止损与目标监控待核，不据此认定触线或解除历史确认。"]
            if missing_risk:
                issue_details.append(f"持仓缺少{'/'.join(missing_risk)}，请尽快补设风控线")
            anomalies.append({
                "code": sym, "name": pos.get("name", sym), "price": None,
                "change_pct": None, "position": True, "_alert_position": pos,
                "monitoring_basis": basis, "monitoring_quote_issue": quote_issue,
                "anomaly_types": issue_types, "severity": "high",
                "details": issue_details,
            })
            continue
        r = row_p.iloc[0]
        try:
            raw_price = r.get("最新价")
            if isinstance(raw_price, bool):
                raise ValueError("boolean price")
            price = round(float(raw_price), 2)
            if not math.isfinite(price):
                raise ValueError("nonfinite price")
        except (TypeError, ValueError, OverflowError):
            price = 0
        if price <= 0:
            anomalies.append({
                "code": sym, "name": pos.get("name", sym), "price": None,
                "change_pct": None, "position": True, "_alert_position": pos,
                "monitoring_basis": basis,
                "anomaly_types": ["数据缺失"] + (["风控参数缺失"] if missing_risk else []),
                "severity": "high",
                "details": ([f"行情价格无效({price}), 止损/目标监控失效, 请人工核查(35a)"]
                            + ([f"持仓缺少{'/'.join(missing_risk)}，请尽快补设风控线"] if missing_risk else []))
            })
            continue

        cost = pos["cost"]
        name = pos.get("name", sym)

        raw_change = r.get("涨跌幅")
        try:
            if isinstance(raw_change, bool) or type(raw_change).__name__ == "bool_":
                raise ValueError("invalid percentage")
            parsed_change = float(raw_change)
            change_pct = round(parsed_change, 2) if math.isfinite(parsed_change) else None
        except (ValueError, TypeError, OverflowError):
            change_pct = None
        p_alert = {
            "code": sym,
            "name": name,
            "price": price,
            "change_pct": change_pct,
            "position": True,
            "_alert_position": pos,
            "monitoring_basis": basis,
            "anomaly_types": [],
            "severity": "normal",
            "details": [f"持仓: 成本{cost} 数量{pos['shares']} 止损{stop_loss} 目标{target}"]
        }

        if basis is not None:
            if basis["status"] == "effective_plan":
                p_alert["details"].append(
                    f"退出计划第{basis['version']}版，"
                    + ("正式收盘确认" if basis["confirmation"] == "close" else "盘中确认"))
            elif basis["status"] == "legacy":
                p_alert["details"].append("未有可用的生效退出计划，沿用旧监控线")
            else:
                p_alert["details"].append("退出计划不可核验，不回退旧线")
        if missing_risk:
            p_alert["anomaly_types"].append("风控参数缺失")
            p_alert["severity"] = "high"
            p_alert["details"].append(
                "未设置或无效的" + "/".join(missing_risk)
                + "参数；对应触线监控不可用，已知参数仍继续检测")
        if stop_loss is not None and price <= stop_loss:
            p_alert["anomaly_types"].append(observed_stop_kind(basis))
            p_alert["severity"] = ("high" if basis is not None
                                    and basis.get("confirmation") == "close" else "critical")
            p_alert["details"].append(f"现价{price} <= 止损位{stop_loss}")
        elif target is not None and price >= target:
            p_alert["anomaly_types"].append(observed_target_kind(basis))
            p_alert["severity"] = ("high" if basis is not None
                                    and basis["status"] == "effective_plan" else "critical")
            p_alert["details"].append(f"现价{price} >= 目标位{target}")
        else:
            if stop_loss is not None:
                dist_stop = (price - stop_loss) / stop_loss * 100
                if dist_stop < 3:
                    p_alert["anomaly_types"].append("接近止损")
                    p_alert["severity"] = "high"
                    p_alert["details"].append(f"距止损仅{dist_stop:.1f}%")
            if target is not None:
                dist_target = (target - price) / target * 100
                if dist_target < 5:
                    p_alert["anomaly_types"].append("接近目标")
                    p_alert["severity"] = "high"
                    p_alert["details"].append(f"距目标仅{dist_target:.1f}%")
            if (basis is not None and basis.get("status") == "effective_plan"
                    and structure_price is not None and price <= structure_price):
                p_alert["anomaly_types"].append(observed_structure_kind(basis))
                p_alert["severity"] = _max_severity(p_alert["severity"], "high")
                p_alert["details"].append(
                    f"现价{price} <= 计划结构位{structure_price}（待复核，非硬止损）")

        if p_alert["severity"] != "normal":
            anomalies.append(p_alert)

    from alert_cooldowns import (
        alert_now, judge_alert_cooldown, plan_alert_events, read_alert_cooldowns)
    cooldown_ledger, cooldown_warning = read_alert_cooldowns()
    if cooldown_warning:
        log(cooldown_warning)
    observed_at = alert_now()
    for alert in anomalies:
        position = alert.pop("_alert_position", None)
        decision = judge_alert_cooldown(alert, cooldown_ledger)
        alert["should_notify"] = decision["should_notify"]
        alert["cooldown_reason"] = decision["cooldown_reason"]
        alert["quote_timestamp"] = source_timestamps.get(alert.get("code"))
        alert["quote_source"] = source_names.get(alert.get("code"))
        events = plan_alert_events(alert, cooldown_ledger, position=position,
                                   monitoring=alert.get("monitoring_basis"), now=observed_at)
        if cooldown_warning:
            for event in events:
                event["channels"] = dict.fromkeys(event["channels"], "reconcile")
        alert["delivery_events"] = events

    timestamp_unknown = [
        sym for sym in coverage_symbols if not source_timestamps.get(sym)]
    for alert in anomalies:
        stamp = source_timestamps.get(alert.get("code"))
        alert["quote_timestamp"] = stamp
        alert["quote_timestamp_status"] = "source_reported" if stamp else "unknown"
        alert["quote_fetch_completed_at"] = quote_fetch_completed_at
        alert["freshness_verified"] = False
    pos_missing = sum(1 for a in anomalies if a.get("position") and "数据缺失" in a.get("anomaly_types", []))
    limited_metrics = sorted(set(direct_tencent_missing_metrics) | set(refresh["replaced"]))
    result_payload = {
        "scan_time": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        **evaluate_paper(paper_positions, paper_state, paper_quotes, scan_day),
        "hs300_change": round(hs300_change, 2) if hs300_change is not None else None,
        "hs300_basis": benchmark,
        "total": len(symbols),
        "anomaly_count": len(anomalies),
        "normal_count": normal_count,
        "anomalies": anomalies,
        "position_monitoring": position_monitoring,
        # 35b(2026-09-30): 数据新鲜度位——降级/缺失必亮灯, "零异动"与"数据死了"从此可分辨(三宗罪之二根治)
        "_meta": {
            "alert_cooldowns_note": (
                "should_notify仅供参考，不代表送达；按delivery_events逐渠道alert_reserve占位，实际投递后使用alert_delivery_ack登记真实结果"),
            "alert_cooldowns_warning": cooldown_warning,
            "data_quality": {
                "source": spot_source,
                "primary_spot_budget": primary_report,
                "degraded": bool(
                    missing_watchlist or pos_missing or timestamp_unknown
                    or relative_skipped or refresh["requested"]
                    or bool(set(coverage_symbols) & duplicate_symbols)
                    or bool(unverified_quote_symbols)
                    or (bool(watchlist) and benchmark.get("status") != "ok")
                    or bool(direct_tencent_missing_metrics)),
                "benchmark_status": benchmark.get("status"),
                "timings_ms": {**timings, "scan_total_ms": elapsed_ms(scan_started)},
                "quote_refresh": {k: v for k, v in refresh.items() if k != "quotes"},
                "duplicate_quote_symbols": sorted(set(coverage_symbols) & duplicate_symbols),
                "unverified_quote_symbols": sorted(unverified_quote_symbols),
                "price_observation_max_age_seconds": 120,
                "limited_metric_symbols": limited_metrics,
                "benchmark_reason": benchmark.get("reason"),
                "relative_checked_count": relative_checked,
                "relative_skipped": sorted(set(relative_skipped)),
                "relative_coverage_complete": (
                    not missing_watchlist and not relative_skipped
                    and relative_checked == len(watchlist)),
                "quote_fetch_started_at": quote_fetch_started_at,
                "quote_fetch_completed_at": quote_fetch_completed_at,
                "source_timestamp_unknown": timestamp_unknown,
                "freshness_verified": False,
                "freshness_note": "采集时刻不是行情时刻；源时间未验证，扫描结果不能作为自动成交凭据",
                "watchlist_missing": missing_watchlist,
                "positions_missing": pos_missing,
                "note": "degraded=true时anomalies为空≠真无异动, 数据链有缺口"
            }
        }
    }
    try:
        from pathlib import Path as _Path
        from ledger_io import atomic_write_json as _atomic_write_json
        _health_path = _Path(PLUGIN_DIR) / "logs" / "last_scan_health.json"
        _health_path.parent.mkdir(parents=True, exist_ok=True)
        _atomic_write_json(_health_path, {
            "scan_time": result_payload["scan_time"],
            "source": spot_source,
            "degraded": result_payload["_meta"]["data_quality"]["degraded"],
            "watchlist_total": len(symbols),
            "watchlist_missing_count": len(missing_watchlist),
            "active_positions_count": len(active_positions),
            "positions_missing": pos_missing,
            "anomaly_count": len(anomalies),
            "timings_ms": result_payload["_meta"]["data_quality"]["timings_ms"],
            "position_monitoring": [
                {
                    "symbol": m.get("symbol"),
                    "status": m.get("status"),
                    "version": m.get("version"),
                    "stop_loss": m.get("stop_loss"),
                    "target": m.get("target"),
                    "structure_price": m.get("structure_price"),
                    "catalyst_review_date": m.get("catalyst_review_date"),
                    "catalyst_due": m.get("catalyst_due"),
                }
                for m in position_monitoring
            ],
        })
    except Exception:
        pass
    return result_payload


# ========== 盘后日报 ==========

def daily_report():
    """Build a dated report without mixing intraday and completed-session data."""
    from gl_index_basis import completed_basis, _clock
    from gl_daily_snapshot import collect, technical
    watchlist = read_watchlist()
    if not watchlist:
        return {"error": "自选股列表为空"}
    if (not isinstance(watchlist, list)
            or any(not isinstance(item, dict)
                   or not isinstance(item.get("code"), str)
                   or len(item["code"]) != 6 or not item["code"].isascii()
                   or not item["code"].isdigit() for item in watchlist)):
        return {"status": "unavailable", "error": "watchlist_identity_invalid",
                "total": None, "stocks": []}
    names = {}
    duplicate_codes = set()
    for item in watchlist:
        symbol = item["code"]
        if symbol in names:
            duplicate_codes.add(symbol)
        else:
            names[symbol] = item.get("name") or symbol
    symbols = list(names)
    started = _clock()
    benchmark = completed_basis(_tushare_api, now=started)
    session = benchmark.get("verified_session")
    if benchmark.get("calendar_verified") is not True or not session:
        return {
            "status": "unavailable", "reason": "report_session_unverified",
            "report_date": None, "generated_at": started.isoformat(),
            "hs300_change": None, "hs300_basis": benchmark,
            "requested": len(symbols), "total": None, "stocks": [],
            "coverage_complete": False,
            "missing_quotes": symbols,
            "scope": "no price comparison without a verified completed session",
        }
    try:
        observations = collect(_tushare_api, symbols, session,
                               lambda code: _host()._ts_code(code))
    except (ValueError, TypeError, OverflowError):
        return {
            "status": "unavailable", "reason": "daily_identity_unverified",
            "report_date": session, "generated_at": _clock().isoformat(),
            "hs300_change": benchmark.get("pct_chg"), "hs300_basis": benchmark,
            "requested": len(symbols), "total": None, "stocks": [],
            "coverage_complete": False,
            "missing_quotes": symbols,
        }
    report_items = []
    missing_quotes = []
    missing_changes = []
    missing_metrics = []
    incomplete_technical = []
    for symbol in symbols:
        entry = dict(observations["rows"][symbol])
        entry["name"] = names[symbol]
        entry["issues"] = list(entry["issues"])
        if symbol in duplicate_codes:
            entry["issues"].append("duplicate_watchlist_entry")
        if entry["price"] is None:
            missing_quotes.append(symbol)
        if entry["change_pct"] is None:
            missing_changes.append(symbol)
        if entry["volume_ratio"] is None or entry["turnover"] is None:
            missing_metrics.append(symbol)
        kline = None
        if entry["price"] is not None:
            try:
                kline = get_kline_with_indicators(symbol, days=70)
            except Exception as exc:
                log(f"日报K线读取失败 {symbol}: {type(exc).__name__}")
        detail = technical(symbol, session, entry["price"], kline)
        entry.update(detail)
        if detail["technical_status"] != "ok":
            incomplete_technical.append(symbol)
            entry["issues"].append("technical_" + detail["technical_status"])
        report_items.append(entry)
    change = benchmark.get("pct_chg")
    complete = not (
        missing_quotes or missing_changes or missing_metrics
        or incomplete_technical or duplicate_codes
        or benchmark.get("status") != "ok")
    return {
        "status": ("ok" if complete else
                   "unavailable" if len(missing_quotes) == len(symbols)
                   else "partial"),
        "report_date": session,
        "generated_at": _clock().isoformat(),
        "hs300_change": round(change, 2) if change is not None else None,
        "hs300_basis": benchmark,
        "requested": len(symbols),
        "total": len(report_items),
        "valid_quote_count": len(symbols) - len(missing_quotes),
        "coverage_complete": complete,
        "missing_quotes": missing_quotes,
        "missing_changes": missing_changes,
        "missing_metrics": missing_metrics,
        "incomplete_technical": incomplete_technical,
        "duplicate_watchlist_symbols": sorted(duplicate_codes),
        "daily_status": observations["daily_status"],
        "daily_basic_status": observations["daily_basic_status"],
        "scope": "confirmed completed session; missing fields remain unknown",
        "stocks": report_items,
    }
