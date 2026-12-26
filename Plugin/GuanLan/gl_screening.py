# -*- coding: utf-8 -*-
"""GuanLan 选股框架 v4.1 / 弱市豁免 / 批量三问模块（自 main.py 拆出，已清废弃的 stock_screen_v3）。"""
import hashlib as _hashlib
import json
import os
import sys
from datetime import datetime, timedelta

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
_ABLATION_CACHE: dict | None = None


def _load_ablation_summary() -> dict:
    """Read docs/ablation_summary_v1.json once (returns {} if absent or unreadable)."""
    global _ABLATION_CACHE
    if _ABLATION_CACHE is not None:
        return _ABLATION_CACHE
    p = os.path.join(PLUGIN_DIR, "docs", "ablation_summary_v1.json")
    try:
        with open(p, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
        _ABLATION_CACHE = doc if isinstance(doc, dict) else {}
    except (OSError, ValueError, TypeError):
        _ABLATION_CACHE = {}
    return _ABLATION_CACHE


def _bear_gate_empirical_note() -> str:
    doc = _load_ablation_summary()
    cal_id = doc.get("calibration_id") or "2026-12-23-causality-t1-slots"
    c1 = ((doc.get("ablation") or {}).get("c1_bear_gate")) or {}
    pctile = c1.get("proof_all_3_pctile", 53)
    rows = {r.get("key"): r.get("return_pct") for r in (c1.get("rows") or []) if isinstance(r, dict)}
    proof3 = rows.get("proof_all_3", -53.49)
    stop_new = rows.get("stop_new", -19.62)
    return (
        f"2024-2026三年跨周期实证({cal_id}): proof_all_3({proof3:.2f}%)仅处随机P{pctile}，"
        f"显著劣于空头严停新stop_new({stop_new:.2f}%)；空头期趋势突破轨默认优先严停新，"
        "机会研究转向左侧双轨(oversold_screen mode=both)"
    )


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
np = _LazyProxy("numpy")


def log(msg):
    return _host().log(msg)


def safe_request(func, *args, retries=1, delay=0.5, **kwargs):
    return _host().safe_request(func, *args, retries=retries, delay=delay, **kwargs)


def _ts_code(symbol):
    return _host()._ts_code(symbol)


def _tushare_api(api_name, params, fields=""):
    return _host()._tushare_api(api_name, params, fields)


def _sina_kline(symbol, datalen=120):
    return _host()._sina_kline(symbol, datalen=datalen)


def _ak_index_daily(ts_code="000300.SH", limit=1):
    return _host()._ak_index_daily(ts_code=ts_code, limit=limit)


def _get_daily_basic(symbol):
    return _host()._get_daily_basic(symbol)


def _get_valuation_percentile(symbol, years=5):
    return _host()._get_valuation_percentile(symbol, years=years)


def _guess_sector(symbol):
    return _host()._guess_sector(symbol)


def sector_rotation():
    return _host().sector_rotation()


def get_capital_flow(symbol):
    return _host().get_capital_flow(symbol)


def get_kline_with_indicators(symbol, days=60, *, _brief_provenance=False):
    if _brief_provenance is True:
        return _host().get_kline_with_indicators(
            symbol, days=days, _brief_provenance=True)
    return _host().get_kline_with_indicators(symbol, days=days)


# ========== 选股框架 v4.0 常量与辅助函数 ==========

# Tushare stock_basic.industry -> 风格组映射（110个细分行业全覆盖）
INDUSTRY_STYLE_MAP = {
    # A 周期资源
    '铜': 'A', '铝': 'A', '铅锌': 'A', '黄金': 'A', '小金属': 'A', '矿物制品': 'A',
    '煤炭开采': 'A', '焦炭加工': 'A',
    '石油开采': 'A', '石油加工': 'A', '石油贸易': 'A',
    '普钢': 'A', '特种钢': 'A', '钢加工': 'A',
    '化工原料': 'A', '化纤': 'A', '农药化肥': 'A', '染料涂料': 'A', '塑料': 'A', '橡胶': 'A',
    '水泥': 'A', '玻璃': 'A', '其他建材': 'A', '陶瓷': 'A',
    '建筑工程': 'A', '装修装饰': 'A',
    '专用机械': 'A', '工程机械': 'A', '机床制造': 'A', '机械基件': 'A', '化工机械': 'A', '轻工机械': 'A',
    # B 金融杠杆
    '银行': 'B', '保险': 'B', '证券': 'B', '多元金融': 'B',
    # C 成长科技
    '半导体': 'C', '元器件': 'C', 'IT设备': 'C',
    '软件服务': 'C',
    '通信设备': 'C', '电信运营': 'C',
    '影视音像': 'C', '互联网': 'C', '广告包装': 'C', '出版业': 'C',
    '电气设备': 'C', '电器仪表': 'C',
    '航空': 'C', '船舶': 'C',
    # D 消费稳定
    '白酒': 'D', '啤酒': 'D', '红黄酒': 'D', '软饮料': 'D', '食品': 'D', '乳制品': 'D', '饲料': 'D',
    '中成药': 'D', '化学制药': 'D', '生物制药': 'D', '医疗保健': 'D', '医药商业': 'D',
    '农业综合': 'D', '种植业': 'D', '渔业': 'D', '林业': 'D',
    '纺织': 'D', '服饰': 'D',
    '家用电器': 'D', '电器连锁': 'D',
    '汽车整车': 'D', '汽车配件': 'D', '汽车服务': 'D', '摩托车': 'D',
    '旅游景点': 'D', '旅游服务': 'D', '酒店餐饮': 'D', '公共交通': 'D',
    '百货': 'D', '超市连锁': 'D', '商贸代理': 'D', '商品城': 'D', '其他商业': 'D', '批发业': 'D',
    '日用化工': 'D', '家居用品': 'D',
    '造纸': 'D', '文教休闲': 'D',
    '纺织机械': 'D', '农用机械': 'D',
    # E 基建公用
    '水力发电': 'E', '火力发电': 'E', '新型电力': 'E', '供气供热': 'E', '水务': 'E',
    '机场': 'E', '港口': 'E', '公路': 'E', '路桥': 'E', '水运': 'E', '空运': 'E', '铁路': 'E',
    '仓储物流': 'E',
    '环境保护': 'E',
    '综合类': 'E',
    '全国地产': 'E', '区域地产': 'E', '房产服务': 'E', '园区开发': 'E',
}

FRAMEWORK_V4_PARAMS = {
    'version': '4.1',
    'calibration_20260908': {
        'rsi6_max': 60,
        'vol_confirm_ratio': 2.5,
        'monthly_risk_cap_pct': 6.0,
        'source': '翔批准: RSI周期阈值配套+量比确认级+2/6法则月度闸 | 溯源链: RSI6配6日短周期原70→65(V4.1校准9/8)→60(2026-12-19观澜裁定，依据docs/ablation_summary_v1.json 2026-12-23-causality-t1-slots三年样本外检验: rsi_60 -43.17%优于rsi_65 -53.49%且远优于70+); 量比确认级2.0→2.5; 月度6%=单笔2%上限的月度扩展',
    },
    'calibration_20261211_r43': {
        'rsi6_max_keep': 60,
        'rsi6_keep_source': 'Wilder 1978 + 本机A股R4(2026-05~12, n=19388) + 三年跨周期3折OOS(2024-04~2026-12, docs/ablation_summary_v1.json 2026-12-23-causality-t1-slots): rsi_60(-43.17%, 2024 +17.14%/2025 -26.44%/2026 -23.18%)全窗优于rsi_65(-53.49%)及rsi_70+(-85.21%~-90.02%), 2026-12-19观澜拍板收紧至60',
        'band_walk_calm': {'amp_max_pct': 3.5, 'vol_ratio20_max': 1.5, 'rsi6_max': 60},
        'band_walk_calm_source': 'Bollinger Band Rules #6-7(上轨非单独卖点) + 开源证券魏建榕《A股市场中如何构造动量因子》(低振幅呈动量/高振幅呈反转) + 本机A股R1回测(n=5625): 拥挤破轨20d -9.72%(胜率21.6%), 低振幅温和沿轨(n=1111)20d -2.47%跑赢基准+2.14%',
        'crowded_spike_reject': {'pct_min': 3.0, 'vol_ratio20_min': 2.0, 'amp_min_pct': 6.0},
        'crowded_spike_source': 'Kudryavtsev 2019 Economic Annals(DOI:10.2298/EKA1920085K 放量大涨易反转) + Liu, Stambaugh & Yuan 2019 JFE(高换手反转) + 开源证券魏建榕 + 本机A股R7回测(n=1808): 20d -8.51%(胜率21.1%), 跑输基准-3.90%',
        'oversold_orbit_b': {
            'min_mv_yi': 100, 'pe_max': 25, 'bias20_max': -10.0, 'rsi6_max': 20.0,
            'vol_dry60_max': 0.70, 'stop_atr_mult': 3.5, 'time_stop_days': 15,
            'target_rule': 'MA20_or_BOLL_MID', 'risk_budget_pct': 1.0,
        },
        'oversold_orbit_b_source': 'Brandes Institute Falling Knives(质量防价值陷阱) + LSY 2019 JFE(避壳股+E/P) + 中信/华泰/申万A股超跌地量实证 + Kaminski & Lo 2014 JFM(紧止损伤害均值回归) + 本机A股R8回测(n=129): 紧止损-5%胜率21.7%, 宽止损3.5ATR+15日时间止损+MA20回归胜率62.0%/中位+1.43%/超额+4.53%',
    },
    'industry_map': INDUSTRY_STYLE_MAP,
    'Q2': {'A': 8, 'B': 10, 'C': 8, 'D': 12, 'E': 8},
    'Q3': {
        'A': {'pe_pct': 40, 'pb_pct': 50, 'logic': 'OR'},
        'B': {'bank_pb_max': 1.0, 'broker_pb_pct': 50, 'brokerage': ['证券']},
        'C': {'peg_max': 1.0, 'growth_cap': 50},
        'D': {'pe_pct': 50, 'pb_pct': 65, 'logic': 'AND'},
        'E': {'div_min': 3.0, 'pb_pct': 40, 'logic': 'OR'},
    },
    'Q5': {'A': {'debt_max': 60}, 'C': {'rd_ratio_min': 5}, 'D': {'gpm_min': 20}, 'E': {'ocf_min': 0.05}},
    'screening_contract': 'q5-corrective-v1',
    'financial_selection_contract': 'disclosed-prior-day-annualized-v1',
    'profitability_input_contract': 'roe-growth-unknown-v1',
    'safety_coverage_contract': 'bank-disclosure-policy-v3',
    'min_samples': 250,
    'special': {'医药生物': 'use_PEG'},
}

STYLE_NAMES = {'A': '周期资源', 'B': '金融杠杆', 'C': '成长科技', 'D': '消费稳定', 'E': '基建公用'}


def _generate_fv_hash():
    params_str = json.dumps(FRAMEWORK_V4_PARAMS, sort_keys=True, ensure_ascii=False)
    return f"[fv:{_hashlib.md5(params_str.encode()).hexdigest()[:8]}]"


def _get_industry(symbol):
    ts_code = _ts_code(symbol)
    data = _tushare_api('stock_basic', {'ts_code': ts_code}, 'ts_code,name,industry')
    if not data or not data.get('items'):
        log(f"industry fetch failed for {symbol}")
        return None
    fields = data.get('fields', [])
    row = dict(zip(fields, data['items'][0]))
    return row.get('industry', '')


def _select_latest_fina_v2(rows, today_text):
    """Select a confirmed prior-day disclosure; never substitute future data.

    Interim ROE uses roe_yearly, not cumulative roe. Annual fallback is
    explicitly labelled and limited to the preceding two calendar years.
    Missing usable ROE remains unknown; strategy thresholds are unchanged.
    """
    import math

    def parse_day(value):
        if (not isinstance(value, str) or len(value) != 8
                or not value.isascii() or not value.isdigit()):
            raise ValueError("invalid financial date")
        parsed = datetime.strptime(value, "%Y%m%d").date()
        if parsed.strftime("%Y%m%d") != value:
            raise ValueError("noncanonical financial date")
        return parsed

    def number(value):
        if value is None or isinstance(value, bool):
            return None
        try:
            parsed = float(value)
            return parsed if math.isfinite(parsed) else None
        except (ValueError, TypeError, OverflowError):
            return None

    cutoff = parse_day(today_text)
    by_period = {}
    for row in rows or []:
        if not isinstance(row, dict):
            return None
        try:
            announced = parse_day(row.get("ann_date"))
            period = parse_day(row.get("end_date"))
        except (ValueError, TypeError, OverflowError):
            return None
        if announced < period:
            return None
        if announced >= cutoff or period > cutoff:
            continue
        if period.strftime("%m%d") not in ("0331", "0630", "0930", "1231"):
            return None
        previous = by_period.get(period)
        if previous is None or row["ann_date"] > previous["ann_date"]:
            by_period[period] = row
        elif row["ann_date"] == previous["ann_date"] and row != previous:
            return None
    if not by_period:
        return None
    latest_period = max(by_period)
    latest = by_period[latest_period]
    out = dict(latest)
    out.update(fina_period=latest["end_date"], roe_used=None, roe_mode="unknown")
    if latest_period.strftime("%m%d") == "1231":
        out["roe_used"] = number(latest.get("roe"))
        if out["roe_used"] is not None:
            out["roe_mode"] = "annual"
        return out
    annualized = number(latest.get("roe_yearly"))
    if annualized is not None:
        out.update(roe_used=annualized, roe_mode="annualized")
        return out
    annuals = sorted(
        (period for period in by_period
         if period.strftime("%m%d") == "1231"
         and cutoff.year - 2 <= period.year <= cutoff.year - 1),
        reverse=True)
    for period in annuals:
        value = number(by_period[period].get("roe"))
        if value is not None:
            out.update(
                roe_used=value, roe_mode="annual_fallback",
                roe_fallback_period=by_period[period]["end_date"])
            break
    return out


def _get_fina_indicator_v4(symbol):
    ts_code = _ts_code(symbol)
    data = _tushare_api('fina_indicator', {'ts_code': ts_code},
        'ts_code,ann_date,end_date,roe,roe_yearly,or_yoy,netprofit_yoy,debt_to_assets,grossprofit_margin,ocf_to_debt,ocf_to_or')
    if not data or not data.get('items'):
        log(f"fina_indicator fetch failed for {symbol}")
        return None
    fields = data.get('fields', [])
    rows = [dict(zip(fields, item)) for item in data['items']]
    selected = _select_latest_fina_v2(rows, datetime.now().strftime('%Y%m%d'))
    if selected is None:
        return None
    return selected


def market_check():
    """大盘环境判断 — 沪深300趋势"""
    try:
        ts_data = _tushare_api('index_daily',
            {'ts_code': '000300.SH'},
            'ts_code,trade_date,close,pct_chg')
        if not ts_data or not ts_data.get('items'):
            log("Tushare沪深300数据失败(market_check)，尝试AKShare容灾")
            try:
                df_idx = safe_request(ak.stock_zh_index_daily, symbol='sh000300')
                if df_idx is not None and len(df_idx) >= 60:
                    closes = [round(float(x), 2) for x in df_idx['close'].tail(60).tolist()]
                    prev_c = closes[-2]
                    pct = round((closes[-1] - prev_c) / prev_c * 100, 2) if prev_c > 0 else 0.0
                else:
                    return {"error": "沪深300数据获取失败（Tushare+AKShare均无数据）"}
            except Exception as e2:
                return {"error": f"沪深300数据获取失败: {str(e2)[:60]}"}
        else:
            items = ts_data.get('items', [])
            fields = ts_data.get('fields', [])
            closes = [dict(zip(fields, item)).get('close', 0) for item in items[:60]]
            closes.reverse()
            pct = round(float(dict(zip(fields, items[0])).get('pct_chg', 0)), 2)

        if len(closes) < 60:
            return {"error": "沪深300数据不足"}

        arr = np.array(closes, dtype=float)
        ma5 = round(float(arr[-5:].mean()), 2)
        ma20 = round(float(arr[-20:].mean()), 2)
        ma60 = round(float(arr[-60:].mean()), 2)
        close = round(float(arr[-1]), 2)

        if ma5 > ma20 > ma60:
            trend = "多头排列"
            action = "正常仓位，可以建仓"
            risk_factor = 1.0
        elif ma5 < ma20 < ma60:
            trend = "空头排列"
            action = "趋势轨优先严停新，收紧止损；研究转向左侧双轨(oversold_screen mode=both)；三证明豁免仅作极低频研究参考"
            risk_factor = 0.5
        else:
            trend = "交叉缠绕/震荡"
            action = "半仓观望，只买确定性高的"
            risk_factor = 0.7

        out = {
            "index": "沪深300",
            "close": close,
            "pct_chg": pct,
            "trend": trend,
            "action": action,
            "ma5": ma5,
            "ma20": ma20,
            "ma60": ma60,
            "risk_factor": risk_factor
        }
        try:
            from pathlib import Path as _Path
            import gl_breadth as _glb
            out["market_breadth"] = _glb.compute_market_breadth(_Path(__file__).resolve().parent)
        except Exception as _bexc:
            out["market_breadth"] = {"status": "unavailable", "reason": type(_bexc).__name__}
        return out
    except Exception as e:
        return {"error": str(e)[:60]}


def _flow_completed_days_confirmed(observed_days):
    """Confirm the latest two COMPLETED sessions, not two arbitrary old dates."""
    from datetime import timezone, time as clock_time
    now = datetime.now(timezone(timedelta(hours=8)))
    end = now.date()
    if now.time().replace(tzinfo=None) < clock_time(15, 0):
        end -= timedelta(days=1)
    start = end - timedelta(days=40)
    try:
        calendar = _tushare_api(
            "trade_cal",
            {"exchange": "SSE", "start_date": start.strftime("%Y%m%d"),
             "end_date": end.strftime("%Y%m%d")},
            "cal_date,is_open")
        if not isinstance(calendar, dict):
            return False
        fields, items = calendar.get("fields"), calendar.get("items")
        if (not isinstance(fields, list)
                or any(not isinstance(f, str) for f in fields)
                or len(set(fields)) != len(fields)
                or not {"cal_date", "is_open"}.issubset(fields)
                or not isinstance(items, list)):
            return False
        flags = {}
        for item in items:
            if not isinstance(item, (list, tuple)) or len(item) != len(fields):
                return False
            row = dict(zip(fields, item))
            day = datetime.strptime(str(row.get("cal_date")), "%Y%m%d").date()
            flag = str(row.get("is_open"))
            if day < start or day > end or day in flags or flag not in ("0", "1"):
                return False
            flags[day] = flag == "1"
        cursor, expected = end, []
        while cursor >= start and len(expected) < 2:
            if cursor not in flags:
                return False
            if flags[cursor]:
                expected.append(cursor)
            cursor -= timedelta(days=1)
        actual = sorted(set(day for day in observed_days if day <= end), reverse=True)
        return len(expected) == 2 and actual[:2] == expected
    except Exception:
        return False


def _exemption_check(symbol):
    """V4.2.2 豁免通道三证明 (板块庇护 + 个股独立 + T+1资金续流)"""
    proofs = {}
    sector_ok = False
    try:
        sector = _guess_sector(symbol)
        proofs["sector"] = sector
        rot = sector_rotation()
        if not isinstance(rot, dict):
            raise ValueError("industry response unavailable")
        proofs["sector_data_as_of"] = rot.get("data_as_of")
        proofs["sector_coverage_mode"] = rot.get("mode")
        proofs["sector_coverage_complete"] = rot.get("coverage_complete") is True
        allsec = rot.get("all_sectors")
        if (rot.get("mode") != "full_rotation"
                or rot.get("calendar_verified") is not True
                or rot.get("coverage_complete") is not True
                or rot.get("eligible_for_exemption") is not True
                or not isinstance(allsec, list) or len(allsec) != 31
                or not isinstance(rot.get("data_as_of"), str)):
            raise ValueError("industry coverage unverified")
        import math as _sector_math
        allowed_momentum = {"neutral", "uptrend", "downtrend", "accelerating",
                            "decelerating", "rebounding", "pulling_back"}
        for row in allsec:
            if (not isinstance(row, dict)
                    or not isinstance(row.get("code"), str) or not row["code"].strip()
                    or not isinstance(row.get("name"), str) or not row["name"].strip()
                    or row.get("data_as_of") != rot.get("data_as_of")
                    or row.get("momentum") not in allowed_momentum):
                raise ValueError("industry row unverified")
            for field in ("pct_1d", "pct_5d", "pct_10d", "pct_20d"):
                value = row.get(field)
                if (isinstance(value, bool) or not isinstance(value, (int, float))
                        or not _sector_math.isfinite(value)):
                    raise ValueError("industry return unverified")
        if (len({row["code"] for row in allsec}) != 31
                or len({row["name"] for row in allsec}) != 31
                or any(a["pct_5d"] < b["pct_5d"]
                       for a, b in zip(allsec, allsec[1:]))):
            raise ValueError("industry ranking unverified")
        mom = next((s.get("momentum") for s in allsec if s.get("name") == sector), None)
        proofs["sector_momentum"] = mom
        n_sec = len(allsec)
        idx_sec = next((i for i, s in enumerate(allsec) if s.get("name") == sector), None)
        if idx_sec is not None and n_sec > 0:
            proofs["sector_rs_rank"] = f"{idx_sec + 1}/{n_sec}"
            proofs["sector_rs_pctile"] = round((idx_sec + 1) / n_sec * 100, 1)
            sector_ok = (idx_sec + 1) <= max(3, n_sec // 3) and mom != "downtrend"
            proofs["sector_evidence_state"] = "PASS" if sector_ok else "FAIL"
        else:
            proofs["sector_evidence_state"] = "UNKNOWN"
            proofs["sector_err"] = "行业映射未命中完整排名"
    except Exception:
        proofs["sector_evidence_state"] = "UNKNOWN"
        proofs["sector_err"] = "行业覆盖、日历或排名证明不可核实"
    proofs["p1_sector_shelter"] = sector_ok
    indep_ok = False
    try:
        kdf = _sina_kline(symbol, 26)
        idx = _ak_index_daily("000300.SH", 21)
        if kdf is not None and hasattr(kdf, "iloc") and len(kdf) >= 21 and idx and idx.get("closes") and len(idx["closes"]) >= 21:
            _cc = "收盘" if "收盘" in kdf.columns else ("close" if "close" in kdf.columns else None)
            stk_ret = (float(kdf[_cc].iloc[-1]) / float(kdf[_cc].iloc[-21]) - 1) if _cc else None
            idx_ret = idx["closes"][-1] / idx["closes"][-21] - 1
            kl = get_kline_with_indicators(symbol, days=30)
            bull_ma = "多头排列" in str(kl.get("summary", {}).get("均线排列", ""))
            proofs["stock_20d_pct"] = round(stk_ret * 100, 2) if stk_ret is not None else None
            proofs["hs300_20d_pct"] = round(idx_ret * 100, 2)
            proofs["ma_bull"] = bull_ma
            indep_ok = (stk_ret is not None and stk_ret > idx_ret) and bull_ma
    except Exception as e:
        proofs["indep_err"] = str(e)[:40]
    proofs["p2_independence"] = indep_ok
    flow_ok = False
    try:
        import math
        fl = get_capital_flow(symbol)
        if not isinstance(fl, dict) or fl.get("error"):
            raise ValueError("flow unavailable")
        rf = fl.get("recent_flow") or []
        observations = {}
        for row in rf:
            if not isinstance(row, dict):
                raise ValueError("invalid flow row")
            flow_day = datetime.strptime(str(row.get("日期", "")), "%Y-%m-%d").date()
            if flow_day > datetime.now().date() or flow_day in observations:
                raise ValueError("future or duplicate flow date")
            raw_net = row.get("主力净流入万", row.get("主力净流入"))
            if raw_net is None or isinstance(raw_net, bool):
                raise ValueError("missing flow amount")
            net = float(raw_net)
            if not math.isfinite(net):
                raise ValueError("nonfinite flow amount")
            observations[flow_day] = net
        if len(observations) >= 2:
            if not _flow_completed_days_confirmed(observations):
                raise ValueError("latest completed-session flow unconfirmed")
            from datetime import timezone, time as clock_time
            flow_now = datetime.now(timezone(timedelta(hours=8)))
            eligible_end = flow_now.date()
            if flow_now.time().replace(tzinfo=None) < clock_time(15, 0):
                eligible_end -= timedelta(days=1)
            days = sorted(day for day in observations if day <= eligible_end)
            n1, n0 = observations[days[-2]], observations[days[-1]]
            proofs["flow_prev1_date"] = days[-2].isoformat()
            proofs["flow_latest_date"] = days[-1].isoformat()
            proofs["flow_source"] = fl.get("_source")
            proofs["flow_prev1_wan"] = round(n1, 0)
            proofs["flow_latest_wan"] = round(n0, 0)
            flow_ok = (n1 + n0) > 0 and n0 >= 0
    except Exception:
        proofs["flow_err"] = "资金数据缺失或校验失败"
        flow_ok = False
    proofs["p3_flow_continuity"] = flow_ok
    exempt = sector_ok and indep_ok and flow_ok
    return {"exempt": exempt, "proofs": proofs,
            "authority": "V4.2.2豁免通道: 板块庇护(M17:RS前1/3+非downtrend)+个股独立+资金续流 (翔批2026-09-10/09-22)",
            "empirical_note": _bear_gate_empirical_note()}


def batch_screen(symbols, with_flow=True, with_exemption=False, *,
                 brief_evidence=False):
    """#27 batch_screen 批量三问（循环调用 stock_screen v4.1 五风格内核本体）。"""
    import time as _time
    MAX_BATCH = 30
    if isinstance(symbols, int):
        symbols = str(symbols)
    if isinstance(symbols, str):
        syms = [s.strip() for s in symbols.split(",") if s.strip()]
    else:
        syms = [str(s).strip() for s in (symbols or []) if str(s).strip()]
    syms = [s for s in syms if s.isdigit() and len(s) == 6]
    if len(syms) > MAX_BATCH:
        return {"status": "error", "message": "每批最多30只，请拆批；未执行任何筛选",
                "requested_count": len(syms), "max_batch": MAX_BATCH}
    if not syms:
        return {"status": "error", "message": "symbols为空或格式无效(需六位代码, 逗号分隔或数组)"}
    summary, details_pass, errors = [], [], []
    flow_alive = 0
    for i, sym in enumerate(syms):
        row = {"symbol": sym}
        try:
            if brief_evidence is True:
                basis = {}
                r = stock_screen(sym, _brief_basis=basis)
                row["screen_basis"] = basis
            else:
                r = stock_screen(sym)
            if i < len(syms) - 1:
                _time.sleep(0.35)
            if not isinstance(r, dict):
                raise ValueError(f"stock_screen返回非dict: {type(r).__name__}")
            _d = r.get("details", {})
            row["verdict"] = "PASS" if r.get("pass") else "REJECT"
            safety = r.get("Q5_安全垫") or {}
            row["q5_state"] = safety.get("state", "UNKNOWN")
            row["q5_required"] = safety.get("required")
            row["q5_reasons"] = safety.get("reasons", [])
            row["q5_coverage_status"] = safety.get("coverage_status", "not_evaluated")
            row["q5_verified_pass"] = safety.get("verified_pass") is True
            row["bank_provision_check"] = safety.get("bank_provision_check")
            row["screening_scope"] = r.get("screening_scope", "not_eligible")
            profitability = r.get("Q2_能赚钱") or {}
            row["q2_state"] = profitability.get("state", "UNKNOWN")
            row["missing_financial_inputs"] = list(r.get("missing_financial_inputs") or [])
            row["roe"] = _d.get("ROE")
            row["or_yoy"] = _d.get("or_yoy")
            row["screening_contract"] = "q5-corrective-v1"
            row["warnings"] = list(r.get("warnings") or [])
            row["rejected_by"] = r.get("rejected_by", [])
            row["reason"] = (r.get("reason") or ";".join(r.get("rejected_by", [])[:3]) or "")[:60]
            row["pe"] = _d.get("PE_TTM", _d.get("pe"))
            row["pb"] = _d.get("PB", _d.get("pb"))
            row["rsi6"] = _d.get("RSI6", _d.get("rsi6"))
            row["close"] = _d.get("close")
            row["style_group"] = _d.get("style_group")
            if with_flow:
                if not r.get("pass"):
                    row["flow_2d_sum"] = None
                    row["flow_skipped_reason"] = "rejected_short_circuit"
                else:
                    try:
                        import math
                        from datetime import date
                        fl = get_capital_flow(sym)
                        if not isinstance(fl, dict) or fl.get("error"):
                            raise ValueError("flow unavailable")
                        observations = {}
                        for observation in fl.get("recent_flow") or []:
                            if not isinstance(observation, dict):
                                raise ValueError("invalid flow row")
                            day = date.fromisoformat(str(observation.get("日期", "")))
                            if day > date.today() or day in observations:
                                raise ValueError("future or duplicate flow date")
                            raw_net = observation.get(
                                "主力净流入万", observation.get("主力净流入"))
                            if raw_net is None or isinstance(raw_net, bool):
                                raise ValueError("missing flow amount")
                            net = float(raw_net)
                            if not math.isfinite(net):
                                raise ValueError("nonfinite flow amount")
                            observations[day] = net
                        if len(observations) >= 2:
                            if not _flow_completed_days_confirmed(observations):
                                raise ValueError("latest completed-session flow unconfirmed")
                            from datetime import timezone, time as clock_time
                            flow_now = datetime.now(timezone(timedelta(hours=8)))
                            eligible_end = flow_now.date()
                            if flow_now.time().replace(tzinfo=None) < clock_time(15, 0):
                                eligible_end -= timedelta(days=1)
                            days = sorted(day for day in observations if day <= eligible_end)
                            total = observations[days[-2]] + observations[days[-1]]
                            if not math.isfinite(total):
                                raise ValueError("flow sum overflow")
                            row["flow_2d_sum"] = round(total, 0)
                            row["flow_dates"] = [d.isoformat() for d in days[-2:]]
                            row["flow_source"] = fl.get("_source")
                            flow_alive += 1
                        else:
                            row["flow_2d_sum"] = None
                    except Exception:
                        row["flow_2d_sum"] = None
                        row["flow_err"] = "资金数据缺失或校验失败"
            if with_exemption and r.get("pass"):
                try:
                    ex = _exemption_check(sym)
                    row["exemption_proofs"] = ex.get("proofs", {})
                    row["exempt"] = ex.get("exempt", False)
                except Exception as e:
                    row["exemption_proofs"] = {"err": str(e)[:40]}
            summary.append(row)
            if r.get("pass"):
                details_pass.append({"summary": row, "full": r})
        except Exception as e:
            errors.append({"symbol": sym, "error": str(e)[:60]})
    passed = sum(1 for r in summary if r.get("verdict") == "PASS")
    out = {"status": "success",
           "meta": {"count": len(syms), "passed": passed, "rejected": len(syms) - passed - len(errors),
                     "errors": len(errors), "with_flow": with_flow, "with_exemption": with_exemption,
                     "flow_mode": "pass_only" if with_flow else "disabled",
                     "framework_version": "4.1",
                     "framework_hash": _generate_fv_hash(),
                     "authority": "#27三方会审2026-09-13(瑶序五笔+Nova三增量+翔两裁决), A方案同步30只; 34a换绑v4.1内核(2026-09-29)"},
           "summary": summary, "details_pass": details_pass, "errors": errors}
    dq = []
    if with_flow and passed > 0 and flow_alive == 0:
        dq.append("⚠ data_quality: 全部标的缺少有效双日资金数据；本轮资金列不可用于筛选。合法零净额不属于数据故障。")
    if errors and len(errors) >= len(syms) / 2:
        dq.append(f"⚠ data_quality: 单票错误率{len(errors)}/{len(syms)}过半——大面积失败, 结果不完整")
    if dq:
        out["data_quality"] = dq
    return out


def _market_factor(symbol=None, full_check=False, bear_policy="proof_all_3"):
    """V4.2.1+: 大盘状态→风险预算系数. 多头1.0 / 确认震荡0.7 / 空头0.5(完整检查按bear_policy执行stop_new或proof_all_3) / 数据缺失或未知返回None"""
    mk = None
    try:
        mk = market_check()
        t = mk.get("trend") if isinstance(mk, dict) else None
    except Exception as e:
        return None, None, {"error": f"market_check_exception: {str(e)[:60]}"}
    if t == "多头排列":
        return 1.0, t, None
    if t == "交叉缠绕/震荡":
        return 0.7, t, None
    if t == "空头排列":
        if full_check:
            if bear_policy == "stop_new":
                return None, t, {
                    "exempt": False,
                    "bear_policy": "stop_new",
                    "proofs": {},
                    "authority": "risk_config.bear_policy=stop_new (空头期趋势轨默认严停新仓)",
                }
            if symbol:
                ex = _exemption_check(symbol)
                if isinstance(ex, dict):
                    ex = {**ex, "bear_policy": "proof_all_3"}
                if ex.get("exempt"):
                    return 0.5, t, ex
                return None, t, ex
            return None, t, {"exempt": False, "bear_policy": str(bear_policy), "proofs": {}}
        return 0.5, t, None
    err = mk.get("error") if isinstance(mk, dict) and mk.get("error") else "market_regime_unavailable"
    return None, t, {"error": err}


# ========== 选股框架 v4.0 主函数 ==========

def _get_rd_ratio(symbol):
    """从income接口获取研发费用率(年报口径)"""
    ts_code = _ts_code(symbol)
    data = _tushare_api('income', {'ts_code': ts_code},
        'ts_code,end_date,revenue,rd_exp')
    if not data or not data.get('items'):
        return None
    fields = data.get('fields', [])
    rows = [dict(zip(fields, item)) for item in data['items']]
    annual = [r for r in rows if str(r.get('end_date', '')).endswith('1231')]
    row = annual[0] if annual else (rows[0] if rows else None)
    if not row:
        return None
    import math
    try:
        raw_rd, raw_rev = row.get('rd_exp'), row.get('revenue')
        if (raw_rd is None or raw_rev is None
                or isinstance(raw_rd, bool) or isinstance(raw_rev, bool)):
            return None
        rd, rev = float(raw_rd), float(raw_rev)
        if not math.isfinite(rd) or not math.isfinite(rev) or rev <= 0:
            return None
        ratio = rd / rev * 100
        return round(ratio, 4) if math.isfinite(ratio) else None
    except (ValueError, TypeError, OverflowError):
        return None


def stock_screen(symbol, *, holding_review=False, _brief_basis=None):
    """五风格组筛选；内部持仓复核尽量返回独立财务分项，不出买入判决。"""
    fv_hash = _generate_fv_hash()
    result = {
        "symbol": symbol,
        "entry_mode": "trend",
        "framework_version": "4.1",
        "framework_hash": fv_hash,
        "pass": True,
        "rejected_by": [],
        "details": {},
        "warnings": []
    }

    # --- Step 0: daily_basic ---
    basic = _get_daily_basic(symbol)
    if _brief_basis is not None:
        _brief_basis["stage"] = "basic_unavailable"
        if isinstance(basic, dict) and basic:
            _brief_basis.update(
                stage="basic_observed",
                valuation_trade_date=basic.get("trade_date"),
                valuation_code=basic.get("ts_code"),
                valuation_source=basic.get("_source"),
            )
            # Capture missing evidence before legacy numeric defaults.
            _brief_basis["missing_basic"] = [
                key for key in ("close", "total_mv", "pe_ttm", "pb")
                if basic.get(key) is None or isinstance(basic.get(key), bool)
            ]
    if not basic:
        if not holding_review:
            result["pass"] = False
            result["verdict"] = "REJECT"
            result["reason"] = "无法获取基本面数据"
            return result
        basic = {}
        result["warnings"].append("估值快照缺失；仅复核可取得的持仓证据")

    pe_ttm = float(basic.get("pe_ttm", 0) or 0)
    pb = float(basic.get("pb", 0) or 0)
    total_mv = float(basic.get("total_mv", 0) or 0)
    close = float(basic.get("close", 0) or 0)
    dv_ttm = float(basic.get("dv_ratio", 0) or 0)

    result["details"]["PE_TTM"] = round(pe_ttm, 1)
    result["details"]["PB"] = round(pb, 2)
    result["details"]["total_mv_yi"] = round(total_mv / 10000, 1) if total_mv else None
    result["details"]["dv_ttm"] = round(dv_ttm, 2)
    result["details"]["close"] = close

    # --- Step 1: industry -> style group ---
    industry = _get_industry(symbol)
    result["details"]["industry"] = industry or "未知"
    style_group = INDUSTRY_STYLE_MAP.get(industry, 'D')
    if industry not in INDUSTRY_STYLE_MAP:
        result["warnings"].append(f"[industry_fallback] '{industry}' not in map, default D")
    result["details"]["style_group"] = style_group
    result["details"]["style_name"] = STYLE_NAMES.get(style_group, '?')

    # --- Step 2: fina_indicator ---
    fina = _get_fina_indicator_v4(symbol)
    if _brief_basis is not None:
        financial = fina if isinstance(fina, dict) else {}
        _brief_basis.update(
            fina_period=financial.get("fina_period"),
            fina_ann_date=financial.get("ann_date"),
        )

    def q5_number(value):
        """Preserve unknowns and observed zero; never accept boolean numbers."""
        import math
        try:
            if value is None or isinstance(value, bool):
                return None
            number = float(value)
            return number if math.isfinite(number) else None
        except (ValueError, TypeError, OverflowError):
            return None

    q5_fina = fina if isinstance(fina, dict) else {}
    debt_to_assets = q5_number(q5_fina.get('debt_to_assets'))
    gpm = q5_number(q5_fina.get('grossprofit_margin'))

    roe = q5_number(q5_fina.get("roe_used"))
    or_yoy = q5_number(q5_fina.get("or_yoy"))
    pharma_industries = {'中成药', '化学制药', '生物制药', '医疗保健', '医药商业'}
    use_peg = industry in pharma_industries or style_group == 'C'
    missing = []
    if roe is None:
        missing.append("ROE")
    if use_peg and or_yoy is None:
        missing.append("or_yoy")
    result["missing_financial_inputs"] = missing
    if missing:
        result["warnings"].append("[FINANCIAL_INPUT_UNKNOWN] " + ", ".join(missing))
    result["details"]["ROE"] = round(roe, 2) if roe is not None else None
    result["details"]["or_yoy"] = round(or_yoy, 2) if or_yoy is not None else None
    result["details"]["fina_period"] = fina.get('fina_period') if fina else None
    result["details"]["roe_mode"] = fina.get('roe_mode') if fina else None
    result["details"]["debt_to_assets"] = (
        round(debt_to_assets, 2) if debt_to_assets is not None else None)
    result["details"]["gpm"] = round(gpm, 2) if gpm is not None else None

    if fina and basic.get('trade_date') and fina.get('ann_date'):
        try:
            d1 = datetime.strptime(str(basic['trade_date']), '%Y%m%d')
            d2 = datetime.strptime(str(fina['ann_date']), '%Y%m%d')
            diff = abs((d1 - d2).days)
            if diff > 90:
                result["warnings"].append(f"[stale_data] basic {basic['trade_date']} vs fina {fina['ann_date']} diff={diff}d")
        except Exception:
            pass

    # --- Step 3: technicals ---
    kline = get_kline_with_indicators(symbol, days=70)
    technical_available = "latest" in kline and "error" not in kline
    if _brief_basis is not None:
        _brief_basis["stage"] = "technical_unavailable"
        if technical_available and isinstance(kline.get("latest"), dict):
            import math as _brief_math
            observed = kline["latest"]
            _brief_basis.update(
                stage="technical_observed",
                technical_symbol=kline.get("symbol"),
                technical_date=observed.get("日期"),
                missing_technical=[
                    key for key in ("收盘", "RSI", "MA5", "MA20", "MA60",
                                    "MACD柱", "BOLL上")
                    if type(observed.get(key)) not in (int, float)
                    or not _brief_math.isfinite(observed[key])
                ],
            )
    if not technical_available:
        if not holding_review:
            result["pass"] = False
            result["verdict"] = "REJECT"
            result["reason"] = "技术面数据不足"
            return result
        result["warnings"].append("K线缺失；趋势未核验，财务分项继续复核")
        kline = {"latest": {}, "summary": {}}

    latest = kline["latest"]
    rsi6 = latest.get("RSI6") if "RSI6" in latest else latest.get("RSI")
    if isinstance(rsi6, bool) or not isinstance(rsi6, (int, float)):
        rsi6 = None
    ma5 = latest.get("MA5", 0)
    ma20 = latest.get("MA20", 0)
    ma60 = latest.get("MA60", 0)
    macd_bar = latest.get("MACD柱", 0)
    boll_up = latest.get("BOLL上", 0)
    amp_pct = latest.get("振幅")
    vol_ratio20 = latest.get("量比20")
    pct_chg = latest.get("涨跌幅")

    result["details"]["RSI6"] = rsi6
    result["details"]["MA_align"] = kline["summary"].get("均线排列", "")
    if amp_pct is not None:
        result["details"]["amplitude_pct"] = amp_pct
    if vol_ratio20 is not None:
        result["details"]["vol_ratio20"] = vol_ratio20

    # --- Forbidden list (#43 2026-12-11 A股实证升级) ---
    if total_mv and total_mv / 10000 < 100:
        result["pass"] = False
        result["rejected_by"].append(f"市值{round(total_mv/10000,1)}亿<100亿")
    # 三年跨周期3折样本外实证(2024-2026, 2026-12-23-causality-t1-slots): RSI6<=60(-43.17%)全窗优于<=65(-53.49%)与70+(-85.21%~-90.02%)
    if rsi6 is None:
        result["warnings"].append("RSI6数据不足（短样本或全平盘），超买拦截未触发且禁止温和沿轨放行")
    elif rsi6 > 60:
        result["pass"] = False
        result["rejected_by"].append(f"RSI6={rsi6}>60超买(v3.0)")
    # R1实证(n=5625): 拥挤破轨20d -9.72%继续拦截; 低振幅温和沿轨(振幅<=3.5%且量比20<=1.5且RSI6<=60)放行并预警
    # 出处: Bollinger Band Rules #6-7 + 开源证券魏建榕振幅切割 + 本机R1回测 + 三年OOS(b5226)
    if close and boll_up and close > boll_up:
        calm_walk = (
            amp_pct is not None and vol_ratio20 is not None
            and rsi6 is not None
            and amp_pct <= 3.5 and vol_ratio20 <= 1.5 and rsi6 <= 60
        )
        if calm_walk:
            result["warnings"].append(
                f"[band_walk_calm] 价格{close}>布林上轨{boll_up}但属低振幅温和沿轨(振幅{amp_pct}%/量比{vol_ratio20}), "
                "按#43 R1实证放行(建议轻仓或等回踩)"
            )
        else:
            result["pass"] = False
            result["rejected_by"].append(f"价格{close}>布林上轨{boll_up}")
    # R7实证(n=1808): 单日大涨>=3%且放量高振幅(量比20>2.0且振幅>6%)20d -8.51%(胜率21.1%), 强制拦截
    # 出处: Kudryavtsev 2019 Economic Annals + LSY 2019 JFE + 开源证券魏建榕 + 本机R7回测
    if (pct_chg is not None and vol_ratio20 is not None and amp_pct is not None
            and pct_chg >= 3.0 and vol_ratio20 > 2.0 and amp_pct > 6.0):
        result["pass"] = False
        result["rejected_by"].append(
            f"放量高振幅拥挤暴涨(涨{pct_chg}%/振幅{amp_pct}%/量比{vol_ratio20}, #43 R7)"
        )
    if ma5 and ma20 and ma60 and ma5 < ma20 < ma60:
        result["pass"] = False
        result["rejected_by"].append("均线空头排列")

    # === Q2: profitability (per-style ROE threshold) ===
    q2_unknown = []
    q2_failed = []
    roe_min_map = {'A': 8, 'B': 10, 'C': 8, 'D': 12, 'E': 8}
    roe_min = roe_min_map.get(style_group, 12)

    if roe is None:
        q2_unknown.append("ROE缺失或非法，无法确认盈利能力")
    elif roe <= 0:
        q2_failed.append(f"ROE={roe}%<=0")
    elif roe < roe_min:
        q2_failed.append(f"ROE={roe}%<{roe_min}%({style_group}组)")

    if style_group == 'C':
        if or_yoy is None:
            q2_unknown.append("成长组营收增速缺失或非法")
        elif or_yoy < 15:
            q2_failed.append(f"营收增速{or_yoy}%<15%(成长组)")

    q2_state = "FAIL" if q2_failed else ("UNKNOWN" if q2_unknown else "PASS")
    result["Q2_能赚钱"] = {
        "pass": q2_state == "PASS", "state": q2_state,
        "reasons": (q2_failed + q2_unknown) or [f"ROE={roe}%达标"],
    }

    # === Q3: valuation (5 routes) ===
    q3_pass = False
    q3_reasons = []
    q3_details = {}
    BROKERAGE_INDUSTRIES = {'证券'}

    if holding_review:
        q3_reasons.append("持仓复核不运行买入估值门槛")
    elif use_peg:
        if or_yoy is None:
            q3_reasons.append("营收增速缺失或非法，PEG无法计算")
        elif or_yoy <= 0:
            q3_reasons.append(f"营收增速{or_yoy}%<=0, PEG无法计算")
        elif pe_ttm <= 0:
            q3_reasons.append(f"PE={pe_ttm}<=0, PEG无法计算")
        else:
            g_capped = min(or_yoy, 50)
            peg = round(pe_ttm / g_capped, 2)
            q3_details["PEG"] = peg
            q3_details["G_capped"] = f"{g_capped}%(raw={or_yoy}%,cap=50%)"
            if peg <= 1.0:
                q3_pass = True
                q3_reasons.append(f"PEG={peg}<=1.0")
            else:
                q3_reasons.append(f"PEG={peg}>1.0")

    elif style_group == 'A':
        pct = _get_valuation_percentile(symbol, 5)
        if not pct:
            q3_reasons.append("无法获取分位数")
        elif pct['data_points'] < 250:
            q3_reasons.append(f"样本{pct['data_points']}<250")
            result["warnings"].append(f"[INSUFFICIENT_DATA] {pct['data_points']}pts")
        else:
            pe_pct = pct.get('pe_ttm', {}).get('percentile')
            pb_pct = pct.get('pb', {}).get('percentile')
            q3_details["PE_pct"] = pe_pct
            q3_details["PB_pct"] = pb_pct
            pe_ok = pe_pct is not None and pe_pct <= 40
            pb_ok = pb_pct is not None and pb_pct <= 50
            if pe_ok or pb_ok:
                q3_pass = True
                by = []
                if pe_ok: by.append(f"PE分位{pe_pct}%<=40%")
                if pb_ok: by.append(f"PB分位{pb_pct}%<=50%")
                q3_reasons.append(f"周期OR: {', '.join(by)}")
            else:
                q3_reasons.append(f"PE分位{pe_pct}%>40% 且 PB分位{pb_pct}%>50%")

    elif style_group == 'B':
        q3_details["PB"] = pb
        if industry in BROKERAGE_INDUSTRIES:
            pct_b = _get_valuation_percentile(symbol, 5)
            if not pct_b:
                q3_reasons.append("无法获取分位数")
            elif pct_b['data_points'] < 250:
                q3_reasons.append(f"样本量{pct_b['data_points']}<250不足")
            else:
                pb_pct_b = pct_b.get('pb', {}).get('percentile')
                q3_details["PB分位"] = f"{pb_pct_b}%"
                if pb_pct_b is not None and pb_pct_b <= 50:
                    q3_pass = True
                    q3_reasons.append(f"券商PB分位{pb_pct_b}%<=50%")
                else:
                    q3_reasons.append(f"券商PB分位{pb_pct_b}%>50%")
        else:
            if 0 < pb <= 1.0:
                q3_pass = True
                q3_reasons.append(f"PB={pb}<=1.0破净")
            else:
                q3_reasons.append(f"PB={pb}>1.0未破净")

    elif style_group == 'D':
        pct = _get_valuation_percentile(symbol, 5)
        if not pct:
            q3_reasons.append("无法获取分位数")
        elif pct['data_points'] < 250:
            q3_reasons.append(f"样本{pct['data_points']}<250")
            result["warnings"].append(f"[INSUFFICIENT_DATA] {pct['data_points']}pts")
        else:
            pe_pct = pct.get('pe_ttm', {}).get('percentile')
            pb_pct = pct.get('pb', {}).get('percentile')
            q3_details["PE_pct"] = pe_pct
            q3_details["PB_pct"] = pb_pct
            pe_ok = pe_pct is not None and pe_pct <= 50
            pb_ok = pb_pct is not None and pb_pct <= 65
            if pe_ok and pb_ok:
                q3_pass = True
                q3_reasons.append(f"PE分位{pe_pct}%<=50% 且 PB分位{pb_pct}%<=65%")
            else:
                fails = []
                if not pe_ok and pe_pct is not None: fails.append(f"PE分位{pe_pct}%>50%")
                if not pb_ok and pb_pct is not None: fails.append(f"PB分位{pb_pct}%>65%")
                q3_reasons.append(f"消费AND未通过: {', '.join(fails)}")

    elif style_group == 'E':
        q3_details["div_yield"] = dv_ttm
        div_ok = dv_ttm >= 3.0
        pct = _get_valuation_percentile(symbol, 5)
        pb_pct = pct.get('pb', {}).get('percentile') if pct else None
        if pb_pct is not None:
            q3_details["PB_pct"] = pb_pct
        pb_ok = pb_pct is not None and pb_pct <= 40
        if div_ok or pb_ok:
            q3_pass = True
            by = []
            if div_ok: by.append(f"股息率{dv_ttm}%>=3%")
            if pb_ok: by.append(f"PB分位{pb_pct}%<=40%")
            q3_reasons.append(f"稳定OR: {', '.join(by)}")
        else:
            q3_reasons.append(f"股息率{dv_ttm}%<3% 且 PB分位{pb_pct}>40%")

    result["Q3_价格合理"] = {"pass": q3_pass, "reasons": q3_reasons, "details": q3_details}

    # Q5 corrective contract v1: numeric thresholds unchanged.
    q5_state = "UNKNOWN"
    q5_reasons = []
    q5_required = True
    q5_value = None
    bank_check = None
    if style_group == 'A':
        q5_value = debt_to_assets
        if q5_value is None or q5_value < 0:
            q5_reasons.append("[UNKNOWN] 资产负债率缺失或非法，不能确认安全垫")
        else:
            q5_state = "PASS" if q5_value <= 60 else "FAIL"
            q5_reasons.append(
                f"[{q5_state}] 资产负债率{q5_value}%"
                + ("<=60%" if q5_state == "PASS" else ">60%"))
    elif style_group == 'B':
        q5_required = False
        if industry == "银行" and globals().get("PLUGIN_DIR"):
            from bank_provision import evaluate as evaluate_bank
            from datetime import timezone, timedelta as _bank_delta
            bank_check = evaluate_bank(
                globals()["PLUGIN_DIR"], symbol,
                result["details"].get("fina_period"),
                as_of=datetime.now(timezone(_bank_delta(hours=8))).strftime("%Y%m%d"))
            q5_required = bank_check["configured"] or bank_check.get("policy_error", False)
            q5_state = bank_check["state"]
            q5_value = bank_check["value_pct"]
            q5_reasons.append(f"[{q5_state}] 银行贷款拨备覆盖率：{bank_check['reason']}")
        elif industry in ("证券", "保险"):
            q5_reasons.append("[NOT_APPLICABLE] 银行贷款拨备覆盖率不用于此行业；该行业自身安全垫仍未覆盖")
        else:
            q5_reasons.append("[UNKNOWN] 无可核验的适用拨备检查结果；不以贷款拨备率或行业汇总替代")
        if not q5_required:
            result["warnings"].append(
                "[Q5_UNCOVERED] 金融组安全垫未验证；保留研究候选资格")
    elif style_group == 'C':
        q5_value = q5_number(_get_rd_ratio(symbol))
        if q5_value is None:
            q5_reasons.append("[UNKNOWN] 研发费率缺失或非法")
        else:
            q5_state = "PASS" if q5_value >= 5 else "FAIL"
            q5_reasons.append(
                f"[{q5_state}] 研发费率{q5_value:.4g}%"
                + (">=5%" if q5_state == "PASS" else "<5%"))
    elif style_group == 'D':
        q5_value = gpm
        if q5_value is None:
            q5_reasons.append("[UNKNOWN] 毛利率缺失或非法")
        else:
            q5_state = "PASS" if q5_value >= 20 else "FAIL"
            q5_reasons.append(
                f"[{q5_state}] 毛利率{q5_value}%"
                + (">=20%" if q5_state == "PASS" else "<20%"))
    elif style_group == 'E':
        q5_value = q5_number(q5_fina.get('ocf_to_or'))
        if q5_value is None:
            q5_reasons.append("[UNKNOWN] 经营现金流/营收缺失或非法")
        else:
            q5_state = "PASS" if q5_value >= 0.05 else "FAIL"
            q5_reasons.append(
                f"[{q5_state}] 经营现金流/营收{q5_value * 100:.4g}%"
                + (">=5%" if q5_state == "PASS" else "<5%"))
    else:
        q5_reasons.append("[UNKNOWN] 未定义的安全垫路由")
    q5_pass = q5_state == "PASS" or not q5_required
    result["Q5_安全垫"] = {
        "pass": q5_pass, "state": q5_state, "required": q5_required,
        "value": q5_value, "reasons": q5_reasons,
        "contract_version": "q5-corrective-v1"}
    safety = result["Q5_安全垫"]
    if style_group == "B":
        bank_state = "NOT_APPLICABLE" if industry in ("证券", "保险") else "UNKNOWN"
        safety["bank_provision_check"] = bank_check if bank_check is not None else {
            "state": bank_state, "value_pct": None, "threshold_pct": None,
            "reason": ("银行贷款口径不用于该行业" if bank_state == "NOT_APPLICABLE"
                       else "单家银行指标、披露时点与适用标准未核实"
                       if industry == "银行" else "金融子行业适用范围未核实")}
    safety["coverage_status"] = ("uncovered" if not q5_required else
                                 "unknown_input" if q5_state == "UNKNOWN" else "evaluated")
    safety["verified_pass"] = q5_state == "PASS"

    # === Q1: trend ===
    q1_pass = True
    q1_reasons = []
    if ma5 and ma20 and not (ma5 > ma20):
        q1_pass = False
        q1_reasons.append("MA5<MA20趋势偏弱")
    if macd_bar < 0:
        q1_pass = False
        q1_reasons.append("MACD柱为负")
    result["Q1_趋势向上"] = {"pass": q1_pass, "reasons": q1_reasons if q1_reasons else ["趋势偏多"]}

    if holding_review:
        if not technical_available:
            result["Q1_趋势向上"] = {
                "pass": None, "state": "UNKNOWN", "reasons": ["K线证据不足"],
            }
            result["details"]["RSI6"] = None
        if not basic:
            for key in ("PE_TTM", "PB", "dv_ttm", "close"):
                result["details"][key] = None
        result["details"]["fina_ann_date"] = fina.get("ann_date") if fina else None
        result["details"]["valuation_trade_date"] = basic.get("trade_date")
        result.pop("pass", None)
        result.pop("Q3_价格合理", None)
        return result

    # --- Final verdict ---
    if _brief_basis is not None:
        _brief_basis["stage"] = "checks_completed"
    result["three_questions"] = {
        "Q1": result["Q1_趋势向上"],
        "Q2": result["Q2_能赚钱"],
        "Q3": result["Q3_价格合理"],
        "Q5": result["Q5_安全垫"]
    }

    if not result["pass"]:
        result["verdict"] = "REJECT"
        result["reason"] = "；".join(result["rejected_by"])
    elif not all(result["three_questions"][q]["pass"] for q in result["three_questions"]):
        result["verdict"] = "REJECT"
        all_r = []
        for qn, qr in result["three_questions"].items():
            if not qr["pass"]:
                all_r.extend(qr["reasons"])
        result["reason"] = "；".join(all_r)
        result["pass"] = False
    else:
        result["verdict"] = "PASS"
        result["screening_scope"] = ("screened_candidate" if safety["verified_pass"]
                                     else "research_only")
        result["reason"] = (f"通过v4.1五风格组筛选 {fv_hash}" if safety["verified_pass"]
                            else f"仅保留研究候选资格；安全垫未验证 {fv_hash}")

    return result


_OVERSOLD_PROVENANCE = {
    "mv_and_quality": "Liu, Stambaugh & Yuan (2019, JFE, Size and Value in China): 剔除小市值壳股(>=100亿) + E/P估值锚; Brandes Institute Falling Knives: 仅质量过关标的超跌才具正期望",
    "oversold_signal": "中信/华泰/申万A股超跌均值回归研报: BIAS20<-10% 或 RSI<20 或触及布林下轨",
    "exhaustion_confirm": "A股地量见地价实证: 5日均量/60日均量<0.70(浮筹洗净) + 收盘>=开盘(止跌阳线, 绝不在瀑布首日接飞刀)",
    "exit_template": "Kaminski & Lo (2014, JFM) + 隆德大学止损研究(紧止损伤害均值回归) + 本机A股R8回测(n=129): 紧止损-5%胜率21.7%, 宽止损3.5ATR+15日时间止损+MA20回归胜率62.0%/中位+1.43%/跑赢同期基准+4.53%",
}


def _oversold_base_row(sym, entry_mode, basic, kline):
    row = {
        "symbol": sym,
        "entry_mode": entry_mode,
        "verdict": "REJECT",
        "failed_gates": [],
        "metrics": {},
        "exit_plan_template": None,
    }
    if not basic or "latest" not in kline or "error" in kline:
        row["failed_gates"].append("行情或基本面数据缺失")
        return row, None
    latest = kline["latest"]
    total_mv = basic.get("total_mv") or 0
    mv_yi = round(total_mv / 10000.0, 1) if total_mv else 0.0
    pe_ttm = basic.get("pe_ttm")
    close = latest.get("收盘")
    open_px = latest.get("开盘")
    ma20 = latest.get("MA20")
    boll_mid = latest.get("BOLL中") or ma20
    boll_dn = latest.get("BOLL下")
    rsi = latest.get("RSI6") if "RSI6" in latest else latest.get("RSI")
    if isinstance(rsi, bool) or not isinstance(rsi, (int, float)):
        rsi = None
    atr = latest.get("ATR")
    bias20 = latest.get("BIAS20")
    vol_dry60 = latest.get("地量比60")
    parsed = {
        "mv_yi": mv_yi, "pe_ttm": pe_ttm, "close": close, "open_px": open_px,
        "ma20": ma20, "boll_mid": boll_mid, "boll_dn": boll_dn, "rsi": rsi,
        "atr": atr, "bias20": bias20, "vol_dry60": vol_dry60,
    }
    row["metrics"] = {
        "date": latest.get("日期"),
        "close": close, "open": open_px, "mv_yi": mv_yi, "pe_ttm": pe_ttm,
        "bias20": bias20, "rsi": rsi, "boll_dn": boll_dn, "ma20": ma20,
        "vol_dry60": vol_dry60, "atr14": atr,
    }
    return row, parsed


def _eval_oversold_short_rebound(sym, basic, kline):
    row, parsed = _oversold_base_row(sym, "mean_reversion", basic, kline)
    if parsed is None:
        return row
    mv_yi = parsed["mv_yi"]
    pe_ttm = parsed["pe_ttm"]
    close = parsed["close"]
    open_px = parsed["open_px"]
    boll_mid = parsed["boll_mid"]
    boll_dn = parsed["boll_dn"]
    rsi = parsed["rsi"]
    atr = parsed["atr"]
    bias20 = parsed["bias20"]
    vol_dry60 = parsed["vol_dry60"]

    from gl_signal_kernel import eval_short_rebound_gates

    gate_res = eval_short_rebound_gates(
        mv_yi=mv_yi,
        pe_ttm=pe_ttm,
        close=close,
        open_px=open_px,
        bias20=bias20,
        rsi6=rsi,
        boll_dn=boll_dn,
        vol_dry60=vol_dry60,
    )
    row["failed_gates"].extend(gate_res["failed_gates"])

    if not row["failed_gates"]:
        row["verdict"] = "PASS"
        wide_stop = round(close - 3.5 * atr, 2) if (close and atr and atr > 0) else None
        row["exit_plan_template"] = {
            "entry_mode": "mean_reversion",
            "suggested_risk_budget_pct": 1.0,
            "wide_stop_loss": wide_stop,
            "stop_rule": "3.5×ATR宽结构止损(防洗在最低点)",
            "time_stop_days": 15,
            "mean_reversion_target": boll_mid,
            "target_rule": "回归MA20/布林中轨分批落袋至少50%",
            "event_exclusion_required": True,
            "event_note": "建仓前必须核查公告与热点新闻，排除财务暴雷或行业永久衰退(大盘涨而个股独跌不抄)",
        }
    return row


def _eval_oversold_quality_mispriced(sym, basic, kline):
    row, parsed = _oversold_base_row(sym, "quality_mispriced", basic, kline)
    if parsed is None:
        return row
    mv_yi = parsed["mv_yi"]
    close = parsed["close"]
    ma20 = parsed["ma20"]
    bias20 = parsed["bias20"]
    rsi = parsed["rsi"]
    atr = parsed["atr"]

    from gl_signal_kernel import (
        eval_quality_mispriced_pullback_gates,
        eval_quality_mispriced_valuation_gate,
    )

    # 先用本地已取得的字段做硬门禁短路，避免给必然淘汰的标的发起高耗时估值/财报联网请求
    pb_gate = eval_quality_mispriced_pullback_gates(
        mv_yi=mv_yi, close=close, ma20=ma20, bias20=bias20, rsi6=rsi,
    )
    row["failed_gates"].extend(pb_gate["failed_gates"])
    if row["failed_gates"]:
        row["metrics"]["skipped_expensive_fetch"] = True
        return row

    val_pct = None
    try:
        val_pct = _get_valuation_percentile(sym, years=5)
    except Exception:
        val_pct = None
    pe_pct_5y = None
    pb_pct_5y = None
    if isinstance(val_pct, dict) and "error" not in val_pct:
        pe_pct_5y = ((val_pct.get("pe_ttm") or {}).get("percentile")
                     if isinstance(val_pct.get("pe_ttm"), dict) else None)
        if pe_pct_5y is None and isinstance(val_pct.get("pe"), dict):
            pe_pct_5y = val_pct["pe"].get("percentile")
        pb_pct_5y = (val_pct.get("pb") or {}).get("percentile") if isinstance(val_pct.get("pb"), dict) else None

    fina = None
    try:
        fina = _get_fina_indicator_v4(sym)
    except Exception:
        fina = None
    roe = None
    roe_mode = "unknown"
    ocf_to_or = None
    if isinstance(fina, dict):
        import math as _m_roe
        raw_roe_used = fina.get("roe_used")
        if not isinstance(raw_roe_used, bool) and isinstance(raw_roe_used, (int, float)) and _m_roe.isfinite(raw_roe_used):
            roe = float(raw_roe_used)
        roe_mode = str(fina.get("roe_mode") or "unknown")
        ocf_to_or = fina.get("ocf_to_or")

    industry_name = ""
    try:
        industry_name = str(_get_industry(sym) or "")
    except Exception:
        industry_name = ""
    is_bank = "银行" in industry_name

    missing_ev = []
    if pe_pct_5y is None and pb_pct_5y is None:
        missing_ev.append("valuation_percentile_5y")
    if roe is None:
        missing_ev.append("roe")
    if not is_bank and ocf_to_or is None:
        missing_ev.append("ocf_to_or")

    row["metrics"].update({
        "pe_pct_5y": pe_pct_5y,
        "pb_pct_5y": pb_pct_5y,
        "roe": roe,
        "roe_mode": roe_mode,
        "ocf_to_or": ocf_to_or,
        "industry": industry_name or None,
        "missing_evidence": missing_ev,
    })

    val_gate = eval_quality_mispriced_valuation_gate(
        pe_pct=pe_pct_5y,
        pb_pct=pb_pct_5y,
        allow_absolute_fallback=False,
        pct_label="5年",
    )
    row["failed_gates"].extend(val_gate["failed_gates"])

    if roe is None:
        row["failed_gates"].append("ROE数据缺失")
    elif roe < 8.0:
        row["failed_gates"].append(f"ROE={roe}%<8%")

    if not is_bank:
        if ocf_to_or is None:
            row["failed_gates"].append("经营现金流比率(ocf_to_or)数据缺失")
        elif ocf_to_or < 0.05:
            row["failed_gates"].append(f"ocf_to_or={ocf_to_or}<0.05")

    if not row["failed_gates"]:
        row["verdict"] = "PASS"
        wide_stop = round(close - 3.5 * atr, 2) if (close and atr and atr > 0) else None
        row["exit_plan_template"] = {
            "entry_mode": "quality_mispriced",
            "suggested_risk_budget_pct": 1.0,
            "wide_stop_loss": wide_stop,
            "stop_rule": "3.5×ATR宽结构止损或基本面/ROE证伪提前退出",
            "time_stop_days": 60,
            "mean_reversion_target": None,
            "target_rule": "估值分位修复至5年中位以上分批复核，结合财报验证",
            "event_exclusion_required": True,
            "event_note": "须人工核查最新公告与行业周期，区分暂时错杀与竞争力永久恶化",
        }
    return row


def oversold_screen(symbols, *, _brief_basis=None, mode="short_rebound", max_seconds=120):
    """#43 轨道B：左侧主轨筛选（与趋势轨分槽不互挤）。
    - mode="short_rebound" (默认): 短期超跌均值回归（完全兼容既有契约）
    - mode="quality_mispriced": 核心二乙「优质企业错杀」（接通5年历史估值分位+财务质量；先硬门禁短路）
    - mode="both": 单次拉数并行输出短期超跌与优质错杀两轨及去重passed_symbols
    - max_seconds: 软超时护栏（默认120秒），避免撞爆宿主300秒强杀
    """
    import time as _time
    if mode not in ("short_rebound", "quality_mispriced", "both"):
        return {"status": "error", "message": f"不支持的mode: {mode} (可选 short_rebound / quality_mispriced / both)"}
    if mode == "both" and _brief_basis is not None:
        raise ValueError("mode=both does not support single _brief_basis")
    if isinstance(symbols, str):
        sym_list = [s.strip() for s in symbols.split(",") if s.strip()]
    elif isinstance(symbols, (list, tuple)):
        sym_list = [str(s).strip() for s in symbols if str(s).strip()]
    else:
        sym_list = []
    sym_list = [s for s in sym_list if s.isdigit() and len(s) == 6]
    if not sym_list:
        return {"status": "error", "message": "symbols为空或格式无效(需六位代码, 最多30只)"}
    if len(sym_list) > 30:
        return {"status": "error", "message": "每次最多筛选30只，请分批"}

    started = _time.monotonic()
    budget = float(max_seconds) if (not isinstance(max_seconds, bool) and isinstance(max_seconds, (int, float)) and max_seconds > 0) else 0.0
    truncated = False
    remaining_symbols = []

    if mode == "both":
        sr_items, sr_passed = [], []
        qm_items, qm_passed = [], []
        for idx, sym in enumerate(sym_list):
            if budget > 0 and idx > 0 and (_time.monotonic() - started) >= budget:
                truncated = True
                remaining_symbols = list(sym_list[idx:])
                break
            basic = _get_daily_basic(sym)
            kline = get_kline_with_indicators(sym, days=80)
            sr_row = _eval_oversold_short_rebound(sym, basic, kline)
            qm_row = _eval_oversold_quality_mispriced(sym, basic, kline)
            sr_items.append(sr_row)
            if sr_row["verdict"] == "PASS":
                sr_passed.append(sr_row)
            qm_items.append(qm_row)
            if qm_row["verdict"] == "PASS":
                qm_passed.append(qm_row)
        elapsed_sec = round(_time.monotonic() - started, 2)
        sr = {
            "status": "ok",
            "entry_mode": "mean_reversion",
            "mode": "short_rebound",
            "total": len(sr_items),
            "pass_count": len(sr_passed),
            "passed": sr_passed,
            "items": sr_items,
            "truncated": truncated,
            "remaining_symbols": remaining_symbols,
            "elapsed_sec": elapsed_sec,
            "provenance": _OVERSOLD_PROVENANCE,
        }
        qm = {
            "status": "ok",
            "entry_mode": "quality_mispriced",
            "mode": "quality_mispriced",
            "total": len(qm_items),
            "pass_count": len(qm_passed),
            "passed": qm_passed,
            "items": qm_items,
            "truncated": truncated,
            "remaining_symbols": remaining_symbols,
            "elapsed_sec": elapsed_sec,
            "provenance": _OVERSOLD_PROVENANCE,
        }
        seen_syms = set()
        passed_symbols = []
        for bucket in (sr_passed, qm_passed):
            for item in bucket:
                sym_code = item.get("symbol")
                if sym_code and sym_code not in seen_syms:
                    seen_syms.add(sym_code)
                    passed_symbols.append(sym_code)
        return {
            "status": "ok",
            "entry_mode": "left_side_dual",
            "mode": "both",
            "total": len(sym_list),
            "checked": len(sr_items),
            "truncated": truncated,
            "remaining_symbols": remaining_symbols,
            "elapsed_sec": elapsed_sec,
            "short_rebound": sr,
            "quality_mispriced": qm,
            "passed_symbols": passed_symbols,
            "pass_count": len(passed_symbols),
            "provenance": _OVERSOLD_PROVENANCE,
        }

    items = []
    passed = []
    for idx, sym in enumerate(sym_list):
        if budget > 0 and idx > 0 and (_time.monotonic() - started) >= budget:
            truncated = True
            remaining_symbols = list(sym_list[idx:])
            break
        basic = _get_daily_basic(sym)
        if _brief_basis is not None:
            kline = get_kline_with_indicators(
                sym, days=80, _brief_provenance=True)
        else:
            kline = get_kline_with_indicators(sym, days=80)
        if _brief_basis is not None:
            if not isinstance(_brief_basis, dict) or sym in _brief_basis:
                raise ValueError("invalid or duplicate oversold evidence selector")
            valuation = basic if isinstance(basic, dict) else {}
            technical = kline if isinstance(kline, dict) else {}
            observed = technical.get("latest")
            observed = observed if isinstance(observed, dict) else {}
            _brief_basis[sym] = {
                "symbol": sym,
                "valuation_code": valuation.get("ts_code"),
                "valuation_trade_date": valuation.get("trade_date"),
                "valuation_source": valuation.get("_source"),
                "valuation_close": valuation.get("close"),
                "valuation_total_mv": valuation.get("total_mv"),
                "valuation_pe_ttm": valuation.get("pe_ttm"),
                "technical_symbol": technical.get("symbol"),
                "technical_date": observed.get("日期"),
                "technical_close": observed.get("收盘"),
                "technical_source": technical.get("_source"),
                "technical_adjustment": technical.get("_adjustment"),
                "technical_error": "error" in technical,
                "missing_basic": [
                    key for key in ("close", "total_mv", "pe_ttm")
                    if valuation.get(key) is None
                    or isinstance(valuation.get(key), bool)
                ],
                "missing_technical": [
                    key for key in ("收盘", "开盘", "地量比60", "ATR")
                    if observed.get(key) is None
                    or isinstance(observed.get(key), bool)
                ],
            }
        if mode == "quality_mispriced":
            row = _eval_oversold_quality_mispriced(sym, basic, kline)
        else:
            row = _eval_oversold_short_rebound(sym, basic, kline)
        if row["verdict"] == "PASS":
            passed.append(row)
        items.append(row)

    elapsed_sec = round(_time.monotonic() - started, 2)
    return {
        "status": "ok",
        "entry_mode": "quality_mispriced" if mode == "quality_mispriced" else "mean_reversion",
        "mode": mode,
        "total": len(items),
        "pass_count": len(passed),
        "passed": passed,
        "items": items,
        "truncated": truncated,
        "remaining_symbols": remaining_symbols,
        "elapsed_sec": elapsed_sec,
        "provenance": _OVERSOLD_PROVENANCE,
    }
