# -*- coding: utf-8 -*-
"""GuanLan 综合分析模块（自 main.py 拆出：舆情 / 压力测试 / 板块轮动 / 市场温度计 / 月度复盘）。"""
import sys
import time
from datetime import datetime
import requests as _req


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
np = _LazyProxy("numpy")


def log(msg):
    return _host().log(msg)


def safe_request(func, *args, retries=1, delay=0.5, **kwargs):
    return _host().safe_request(func, *args, retries=retries, delay=delay, **kwargs)


def _ts_code(symbol):
    return _host()._ts_code(symbol)


def _tushare_api(api_name, params, fields=""):
    return _host()._tushare_api(api_name, params, fields)


def _sina_batch_quotes(symbols):
    return _host()._sina_batch_quotes(symbols)


def _ak_sector_ranking():
    return _host()._ak_sector_ranking()


def _prefetch_sw_histories(industries):
    return _host()._prefetch_sw_histories(industries)


def _sw_hist(code_si, tail_n=2):
    return _host()._sw_hist(code_si, tail_n=tail_n)


def _get_name(symbol):
    return _host()._get_name(symbol)


def read_watchlist():
    return _host().read_watchlist()


def read_positions():
    return _host().read_positions()


def read_account():
    return _host().read_account()


def read_trades():
    return _host().read_trades()


# ========== 舆情分析 v3.1 ==========

def _ak_sentiment_detail(symbol):
    """AKShare: 个股舆情聚合（机构参与度+综合评分+关注度+买入欲望+关键词）"""
    result = {'symbol': symbol, 'data_source': 'AKShare(东财)'}

    # 1. 机构参与度 (1-5分)
    try:
        df = safe_request(ak.stock_comment_detail_zlkp_jgcyd_em, symbol=symbol)
        if df is not None and not df.empty:
            latest = df.iloc[-1]
            result['机构参与度'] = {
                '评分': str(latest.iloc[1]) if pd.notna(latest.iloc[1]) else '',
                '日期': str(latest.iloc[0]) if pd.notna(latest.iloc[0]) else '',
            }
    except Exception:
        pass

    # 2. 综合评价历史评分
    try:
        df = safe_request(ak.stock_comment_detail_zhpj_lspf_em, symbol=symbol)
        if df is not None and not df.empty:
            latest = df.iloc[-1]
            result['综合评价'] = {
                '评分': round(float(latest.iloc[1]), 2) if pd.notna(latest.iloc[1]) and str(latest.iloc[1]).replace('.', '', 1).replace('-', '', 1).isdigit() else str(latest.iloc[1]),
                '日期': str(latest.iloc[0]) if pd.notna(latest.iloc[0]) else '',
            }
    except Exception:
        pass

    # 3. 关注度
    try:
        df = safe_request(ak.stock_comment_detail_scrd_focus_em, symbol=symbol)
        if df is not None and not df.empty:
            latest = df.iloc[-1]
            result['关注度'] = {
                '评分': round(float(latest.iloc[1]), 2) if pd.notna(latest.iloc[1]) and str(latest.iloc[1]).replace('.', '', 1).replace('-', '', 1).isdigit() else str(latest.iloc[1]),
                '日期': str(latest.iloc[0]) if pd.notna(latest.iloc[0]) else '',
            }
    except Exception:
        pass

    # 4. 买入欲望
    try:
        df = safe_request(ak.stock_comment_detail_scrd_desire_em, symbol=symbol)
        if df is not None and not df.empty:
            latest = df.iloc[-1]
            desire = latest.get('参与意愿', 0)
            result['买入欲望'] = {
                '参与意愿': round(float(desire), 2) if pd.notna(desire) else 0,
                '5日均值': round(float(latest.get('5日平均参与意愿', 0) or 0), 2),
                '变化': round(float(latest.get('参与意愿变化', 0) or 0), 2),
                '日期': str(latest.get('交易日期', '')),
            }
    except Exception:
        pass

    # 5. 热门概念（东财概念热度，替代关键词）
    try:
        ak_symbol = f"{'SH' if symbol.startswith('6') else 'SZ'}{symbol}"
        df = safe_request(ak.stock_hot_keyword_em, symbol=ak_symbol)
        if df is not None and not df.empty:
            concepts = []
            for _, row in df.head(8).iterrows():
                concepts.append({
                    '概念': str(row.get('概念名称', '')),
                    '热度': int(row.get('热度', 0)) if pd.notna(row.get('热度')) else 0
                })
            result['热门概念'] = concepts
    except Exception:
        pass

    return result


def _ak_sentiment_market_rank():
    """Eastmoney popularity ranks with optional code-matched Sina/Tencent quotes."""
    try:
        response = _req.post(
            "https://emappdata.eastmoney.com/stockrank/getAllCurrentList",
            json={"appId": "appId01",
                  "globalId": "786e4c21-70dc-435a-93bb-38",
                  "marketType": "", "pageNo": 1, "pageSize": 100},
            timeout=(5, 10))
        response.raise_for_status()
        payload = response.json()
        rows = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise ValueError("invalid rank response")
        results, codes, ranks = [], set(), set()
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid rank row")
            code, rank = row.get("sc"), row.get("rk")
            if (not isinstance(code, str) or len(code) != 8
                    or code[:2] not in ("SH", "SZ", "BJ")
                    or not code[2:].isascii() or not code[2:].isdigit()
                    or isinstance(rank, bool) or not isinstance(rank, int)
                    or not 1 <= rank <= 100 or code in codes or rank in ranks):
                raise ValueError("invalid rank identity")
            codes.add(code)
            ranks.add(rank)
            results.append({
                "当前排名": rank, "代码": code, "股票名称": None,
                "最新价": None, "涨跌额": None, "涨跌幅": None,
                "排名数据源": "东方财富人气榜",
                "报价状态": "缺失；停牌状态未知",
                "报价源": None, "报价时间": None})
        if results and ranks != set(range(1, len(results) + 1)):
            raise ValueError("rank sequence incomplete")
        results.sort(key=lambda row: row["当前排名"])
    except Exception:
        raise ValueError("全市场人气排名取数或解析失败，不能确认榜单") from None

    # Quote enrichment must not invalidate a successfully retrieved ranking.
    try:
        quotes = _sina_batch_quotes([row["代码"][2:] for row in results]) if results else []
        quote_map = {}
        for quote in quotes:
            code = quote.get("代码")
            if code not in quote_map:
                quote_map[code] = quote
        for row in results:
            quote = quote_map.get(row["代码"][2:])
            if not quote:
                continue
            price, change = quote.get("最新价"), quote.get("涨跌幅")
            if (isinstance(price, bool) or isinstance(change, bool)
                    or not isinstance(price, (int, float))
                    or not isinstance(change, (int, float))
                    or not np.isfinite(price) or not np.isfinite(change)
                    or price <= 0):
                continue
            row.update({
                "股票名称": quote.get("名称"), "最新价": price,
                "涨跌幅": change, "报价状态": "已取得报价；时效请核对源时间",
                "报价源": quote.get("source"), "报价时间": quote.get("时间戳")})
            # Rounded percent changes cannot reconstruct an exact price change.
    except Exception:
        pass
    return results


def sentiment_scan(symbol=None, symbols=None):
    """舆情分析主入口 — 个股或批量"""
    if not symbol and not symbols:
        return {'error': '请提供symbol(单个)或symbols(批量)'}

    target_symbols = [symbol] if symbol else symbols
    results = []
    rank_warning = None

    for sym in target_symbols:
        detail = _ak_sentiment_detail(str(sym))
        results.append(detail)

    # 如果是批量，额外附加人气排名交叉匹配
    if len(target_symbols) > 1:
        try:
            rank_all = _ak_sentiment_market_rank()
            if rank_all:
                rank_map = {}
                for item in rank_all:
                    code = str(item.get('代码', item.get('股票代码', ''))).strip()
                    if len(code) == 8 and code[:2] in ('SH', 'SZ', 'BJ'):
                        code = code[2:]
                    if len(code) == 6 and code.isascii() and code.isdigit():
                        rank_map[code] = item

                for r in results:
                    sym = r.get('symbol', '')
                    if sym in rank_map:
                        r['市场人气排名'] = rank_map[sym]
        except Exception:
            rank_warning = '市场人气排名补充取数失败；个股结果保留，未确认市场排名'

    response = {
        'scan_time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'count': len(results),
        'results': results
    }
    if rank_warning is not None:
        response['market_rank_available'] = False
        response['market_rank_warning'] = rank_warning
    return response


# ========== 组合压力测试 v3.1 ==========

def _get_sector_betas():
    """获取申万一级行业相对沪深300的近似Beta值"""
    return {
        '银行': 0.85, '非银金融': 1.35, '食品饮料': 0.95, '医药生物': 0.90,
        '电子': 1.25, '计算机': 1.30, '通信': 1.15, '传媒': 1.20,
        '汽车': 1.15, '机械设备': 1.20, '电力设备': 1.25, '国防军工': 1.30,
        '化工': 1.10, '钢铁': 1.15, '有色金属': 1.40, '建筑材料': 1.05,
        '建筑装饰': 0.95, '农林牧渔': 1.05, '家用电器': 0.90, '纺织服饰': 0.95,
        '轻工制造': 1.00, '房地产': 1.35, '商贸零售': 1.05, '社会服务': 1.10,
        '综合': 1.00, '公用事业': 0.70, '交通运输': 0.95, '环保': 1.05,
        '美容护理': 0.95, '石油石化': 1.10, '煤炭': 1.20
    }


_SECTOR_CACHE = {}


def _real_sector(symbol):
    """M14-2026-09-21: SW L1 truth route -- index_member_all runtime query + process cache."""
    if symbol in _SECTOR_CACHE:
        return _SECTOR_CACHE[symbol]
    try:
        data = _tushare_api('index_member_all',
            {'ts_code': _ts_code(symbol)}, 'ts_code,name,l1_code,l1_name')
        if data and data.get('items'):
            for row in data['items']:
                if len(row) > 3 and row[3]:
                    _SECTOR_CACHE[symbol] = row[3]
                    return row[3]
    except Exception:
        pass
    return None


def _guess_sector(symbol):
    """M14-2026-09-21: 真值优先四级路由 -- _real_sector -> name关键词 -> watchlist行业真值 -> 综合兜底。"""
    real = _real_sector(symbol)
    if real:
        return real
    name = _get_name(symbol)
    hints = {
        '银行': ['银行', '商行'], '非银金融': ['证券', '中信', '保险', '人寿', '期货'],
        '食品饮料': ['酒', '茅台', '五粮液', '食品', '乳业', '饮料'],
        '医药生物': ['药', '医疗', '生物', '健康', '制药'],
        '电子': ['半导体', '芯片', '电子', '科技', '光', '晶'],
        '计算机': ['软件', '信息', '数据', '计算机', '智能'],
        '通信': ['通信', '通讯', '网络', '电信'],
        '传媒': ['传媒', '影视', '文化', '出版', '游戏'],
        '汽车': ['汽车', '车', '长安', '比亚迪', '赛力斯'],
        '机械设备': ['机械', '设备', '重工', '精密'],
        '电力设备': ['电力设备', '电池', '光伏', '风电', '储能', '宁德'],
        '国防军工': ['军工', '国防', '航空', '航天', '兵器'],
        '基础化工': ['化工', '化学', '氟', '硅'],
        '钢铁': ['钢', '铁', '冶金'],
        '有色金属': ['有色', '铝', '铜', '金', '银', '锂', '钼', '锌', '镍', '稀土', '矿'],
        '建筑材料': ['建材', '水泥', '玻璃', '石膏'],
        '建筑装饰': ['建筑', '装饰', '建设', '工程'],
        '农林牧渔': ['农业', '牧', '渔', '种业', '养殖', '饲料', '猪', '牧原'],
        '家用电器': ['家电', '电器', '格力', '美的', '海尔'],
        '纺织服饰': ['纺织', '服饰', '服装', '布', '纤'],
        '轻工制造': ['轻工', '家居', '造纸', '包装', '文具'],
        '房地产': ['地产', '万科', '保利', '置业'],
        '商贸零售': ['商贸', '零售', '百货', '超市', '商城'],
        '社会服务': ['服务', '旅游', '酒店', '教育', '餐饮'],
        '公用事业': ['电力', '水务', '燃气', '环保', '环境'],
        '交通运输': ['运输', '物流', '航空', '港口', '铁路', '海运', '远洋'],
        '环保': ['环保', '环境', '节能', '治污'],
        '美容护理': ['美容', '护理', '化妆'],
        '石油石化': ['石油', '石化', '油', '油田'],
        '煤炭': ['煤炭', '煤', '焦', '神华'],
        '综合': ['综合', '控股', '集团', '投资'],
    }
    for sector, keywords in hints.items():
        if any(kw in name for kw in keywords):
            return sector
    try:
        wl = read_watchlist()
        for s in wl:
            if s.get('code') == symbol and s.get('industry'):
                return s['industry']
    except Exception:
        pass
    return '综合'


def stress_test(scenario='crash_2015', drop_pct=None, custom_drop=None):
    """组合压力测试 — 历史极端行情模拟"""
    scenarios = {
        'crash_2015': {'name': '2015股灾', 'hs300_drop': -35, 'days': 21, 'desc': '3周暴跌35%'},
        'crash_2024': {'name': '2024年1月', 'hs300_drop': -12, 'days': 7, 'desc': '单周跌12%'},
        'trade_war': {'name': '2018贸易战', 'hs300_drop': -25, 'days': 120, 'desc': '6个月跌25%'},
        'covid_2020': {'name': '2020疫情', 'hs300_drop': -16, 'days': 14, 'desc': '2周跌16%'},
        '924_surge': {'name': '924行情', 'hs300_drop': 25, 'days': 5, 'desc': '单周暴涨25%'},
    }

    if scenario not in scenarios and not custom_drop:
        return {'error': f'未知场景: {scenario}。支持: {", ".join(scenarios.keys())}'}

    if custom_drop is not None:
        scenarios['custom'] = {'name': '自定义', 'hs300_drop': float(custom_drop), 'days': 30, 'desc': f'沪深300跌/涨{custom_drop}%'}
        scenario = 'custom'

    sc = scenarios[scenario]
    hs300_drop = sc['hs300_drop']

    positions = read_positions()
    active = [p for p in positions if p.get('status') == 'active']
    if not active:
        return {'error': '当前无活跃持仓，无法进行压力测试'}

    symbols = [p['symbol'] for p in active]
    quotes = _sina_batch_quotes(symbols)
    quote_map = {q.get('代码'): q for q in quotes}

    import math
    missing_quotes = []
    for position in active:
        code = position["symbol"]
        observation = quote_map.get(code)
        try:
            raw_price = observation.get("最新价") if isinstance(observation, dict) else None
            if isinstance(raw_price, bool):
                raise ValueError("boolean quote")
            price = float(raw_price)
            if not math.isfinite(price) or price <= 0:
                raise ValueError("invalid quote")
        except (TypeError, ValueError, OverflowError):
            missing_quotes.append(code)
    if missing_quotes:
        return {
            "error": "持仓报价缺失或非法，不能计算完整组合压力估值",
            "error_code": "stress_quotes_incomplete",
            "valuation_complete": False,
            "missing_quotes": missing_quotes,
            "summary": {"current_assets": None, "stressed_assets": None}}
    betas = _host()._get_sector_betas()
    results = []

    for pos in active:
        sym = pos['symbol']
        cost = pos['cost']
        shares = pos['shares']

        q = quote_map.get(sym, {})
        current_price = float(q.get('最新价', 0) or 0)
        if current_price <= 0:
            continue

        current_value = current_price * shares
        sector = _host()._guess_sector(sym)
        beta = betas.get(sector, 1.0)

        stock_drop = hs300_drop * beta
        stressed_price = current_price * (1 + stock_drop / 100)
        stressed_value = stressed_price * shares

        loss = stressed_value - current_value
        loss_pct = round((stressed_price - current_price) / current_price * 100, 2)

        total_pnl = stressed_value - cost * shares
        total_pnl_pct = round((stressed_price - cost) / cost * 100, 2) if cost > 0 else 0

        results.append({
            'symbol': sym,
            'name': pos.get('name', sym),
            'sector': sector,
            'beta': beta,
            'current_price': round(current_price, 2),
            'stressed_price': round(stressed_price, 2),
            'current_value': round(current_value, 2),
            'stressed_value': round(stressed_value, 2),
            'change': round(loss, 2),
            'change_pct': loss_pct,
            'vs_cost_pct': total_pnl_pct,
        })

    total_current = sum(r['current_value'] for r in results)
    total_stressed = sum(r['stressed_value'] for r in results)
    total_change = total_stressed - total_current
    total_change_pct = round(total_change / total_current * 100, 2) if total_current > 0 else 0

    acct = read_account()
    available_cash = acct.get('available_cash', 0)
    total_capital = acct.get('total_capital', 0)
    current_total_assets = total_current + available_cash
    stressed_total_assets = total_stressed + available_cash
    current_pnl = round(current_total_assets - total_capital, 2) if total_capital > 0 else 0
    stressed_pnl = round(stressed_total_assets - total_capital, 2) if total_capital > 0 else 0

    weighted_beta = round(sum(r['beta'] * r['current_value'] for r in results) / total_current, 2) if total_current > 0 else 1.0

    return {
        'scenario': sc['name'],
        'description': sc['desc'],
        'hs300_change_pct': hs300_drop,
        'portfolio_beta': weighted_beta,
        'positions': results,
        'summary': {
            'total_current_value': round(total_current, 2),
            'total_stressed_value': round(total_stressed, 2),
            'total_change': round(total_change, 2),
            'total_change_pct': total_change_pct,
            'current_assets': round(current_total_assets, 2),
            'stressed_assets': round(stressed_total_assets, 2),
            'current_pnl': current_pnl,
            'stressed_pnl': stressed_pnl,
            'available_cash': round(available_cash, 2),
        }
    }


# ========== 板块轮动追踪 v3.1 ==========

def sector_rotation():
    """板块轮动追踪 — 31个申万行业5日/10日/20日动量分析"""
    try:
        ind_data = _tushare_api('index_classify',
            {'level': 'L1', 'src': 'SW2021'},
            'index_code,industry_name')

        if not ind_data or not ind_data.get('items'):
            log("板块轮动: Tushare行业列表获取失败，尝试AKShare")
            ak_result = _ak_sector_ranking()
            if ak_result:
                return {
                    'mode': 'snapshot_only',
                    'coverage_complete': False,
                    'eligible_for_exemption': False,
                    'calendar_verified': False,
                    'message': '历史数据获取失败，仅返回当日快照',
                    'today_ranking': ak_result
                }
            return {'error': '板块数据获取失败'}

        industries = ind_data.get('items', [])
        results = []

        from sw_sessions import session_matrix, partial_rotation
        source_mode = 'akshare_sw_hist'
        data_source = '申万官网行情（AKShare）；行业名单：Tushare SW2021'
        upstream_sw_issue = None
        matrix = None
        try:
            histories = _prefetch_sw_histories(industries)
            matrix = session_matrix(industries, histories, _tushare_api)
            if not matrix["coverage_complete"]:
                upstream_sw_issue = 'upstream_coverage_incomplete'
        except Exception as sw_exc:
            upstream_sw_issue = type(sw_exc).__name__

        if upstream_sw_issue is not None:
            try:
                from pathlib import Path
                from sw_composite import load_sw_members, build_sw_composite_histories
                _plugin_dir = Path(__file__).resolve().parent
                _members = load_sw_members(_plugin_dir, _tushare_api)
                _comp_histories = build_sw_composite_histories(
                    _plugin_dir / 'market_data', industries, _members, tail_n=22
                )
                _comp_matrix = session_matrix(industries, _comp_histories, _tushare_api)
                if _comp_matrix["coverage_complete"]:
                    matrix = _comp_matrix
                    source_mode = 'sw2021_constituent_composite'
                    data_source = '申万SW2021成分股等权合成指数（本地日线归档；行业/成分：Tushare SW2021）'
            except Exception as comp_exc:
                log(f"板块轮动合成容灾失败: {type(comp_exc).__name__}")

        if matrix is None:
            return {'error': '板块轮动取数、日历或窗口校验失败',
                    'error_type': upstream_sw_issue or 'UnknownError', 'mode': 'unavailable',
                    'coverage_complete': False, 'eligible_for_exemption': False}
        if not matrix["coverage_complete"]:
            res = partial_rotation(matrix)
            if upstream_sw_issue:
                res['upstream_sw_issue'] = upstream_sw_issue
            return res
        as_of = matrix["data_as_of"]
        for row in matrix["rows"]:
            code, name = row["code"], row["name"]
            pct_1d = row["pct_1d"]
            pct_5d = row["pct_5d"]
            pct_10d = row["pct_10d"]
            pct_20d = row["pct_20d"]
            if any(v is None for v in (pct_1d, pct_5d, pct_10d, pct_20d)):
                return {"error": "行业动量基准日缺失", "mode": "unavailable",
                        "coverage_complete": False, "eligible_for_exemption": False}

            momentum = 'neutral'
            if pct_5d > pct_10d > pct_20d and pct_5d > 0:
                momentum = 'accelerating'
            elif pct_5d < pct_10d < pct_20d and pct_5d < 0:
                momentum = 'decelerating'
            elif pct_5d > 0 and pct_10d > 0 and pct_20d > 0:
                momentum = 'uptrend'
            elif pct_5d < 0 and pct_10d < 0 and pct_20d < 0:
                momentum = 'downtrend'
            elif pct_5d > 0 and pct_20d < 0:
                momentum = 'rebounding'
            elif pct_5d < 0 and pct_20d > 0:
                momentum = 'pulling_back'

            results.append({
                'name': name,
                'code': code,
                'data_as_of': as_of,
                'pct_1d': pct_1d,
                'pct_5d': pct_5d,
                'pct_10d': pct_10d,
                'pct_20d': pct_20d,
                'momentum': momentum
            })

        if not results:
            return {'error': '板块历史数据获取失败'}

        results.sort(key=lambda x: x['pct_5d'], reverse=True)

        accelerating = [r for r in results if r['momentum'] == 'accelerating']
        decelerating = [r for r in results if r['momentum'] == 'decelerating']
        uptrend = [r for r in results if r['momentum'] == 'uptrend']
        downtrend = [r for r in results if r['momentum'] == 'downtrend']
        rebounding = [r for r in results if r['momentum'] == 'rebounding']
        pulling_back = [r for r in results if r['momentum'] == 'pulling_back']

        top5 = results[:5]
        bot5 = results[-5:][::-1]

        return {
            'mode': 'full_rotation',
            'data_as_of': as_of,
            'coverage_complete': len(results) == 31,
            'calendar_verified': matrix['calendar_verified'],
            'calendar_exchange': matrix['calendar_exchange'],
            'basis_dates': matrix['basis_dates'],
            'period_coverage': matrix['period_coverage'],
            'eligible_for_exemption': len(results) == 31,
            'freshness_note': '仅证明所列截止日窗口完整，不代表最新交易日已发布。',
            'data_note': '申万行业日线按实际共同截止日计算，扫描时间不代表行情日期。',
            'scan_time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
            'data_source': data_source,
            'source_mode': source_mode,
            **({'upstream_sw_issue': upstream_sw_issue} if upstream_sw_issue else {}),
            'total_sectors': len(results),
            'top5_5d': top5,
            'bot5_5d': bot5,
            'signals': {
                'accelerating': accelerating,
                'decelerating': decelerating,
                'uptrend': uptrend,
                'downtrend': downtrend,
                'rebounding': rebounding,
                'pulling_back': pulling_back,
            },
            'all_sectors': results
        }
    except Exception as e:
        return {'error': '板块轮动取数、日历或窗口校验失败',
                'error_type': type(e).__name__, 'mode': 'unavailable',
                'coverage_complete': False, 'eligible_for_exemption': False}


# ========== 市场温度计 v3.2 ==========

def market_temperature():
    """最近已收盘交易日温度；非盘中实时指标。"""
    try:
        from temperature_data import load_inputs
        inputs = load_inputs(
            _tushare_api,
            lambda **kw: safe_request(ak.stock_zt_pool_em, **kw),
            lambda **kw: safe_request(ak.stock_zt_pool_dtgc_em, **kw))
        today = inputs["date"]
        up, down, flat = inputs["advance"], inputs["decline"], inputs["flat"]
        up_down_ratio = inputs["up_down_ratio"]
        turnover_median = inputs["turnover_median"]
        total_amount_yi = inputs["total_amount_yi"]
        zt_count, dt_count = inputs["limit_up"], inputs["limit_down"]
        zt_sectors = inputs["hot_sectors"]

        score = 50.0
        score += (up_down_ratio - 1.0) * 20
        score += (zt_count - dt_count) * 0.3
        score += (total_amount_yi - 8000) / 500
        score += (turnover_median - 2.5) / 0.5
        score = max(0, min(100, round(score, 1)))

        if score >= 75:
            sentiment = "🔥 极热（情绪亢奋，警惕高位分歧）"
        elif score >= 60:
            sentiment = "☀️ 偏热（多头占优，可正常操作）"
        elif score >= 40:
            sentiment = "☁️ 中性（多空均衡，半仓观望）"
        elif score >= 25:
            sentiment = "❄️ 偏冷（空头占优，收紧止损）"
        else:
            sentiment = "🧊 极冷（恐慌蔓延，观望或逆向思考）"

        return {
            "date": today,
            "score": score,
            "sentiment": sentiment,
            "limit_up": zt_count,
            "limit_down": dt_count,
            "advance": up,
            "decline": down,
            "flat": flat,
            "up_down_ratio": up_down_ratio,
            "turnover_median": turnover_median,
            "total_amount_yi": total_amount_yi,
            "hot_sectors": zt_sectors,
            "mode": inputs["mode"],
            "sample_count": inputs["sample_count"],
            "sample_scope": inputs["sample_scope"],
            "data_source": inputs["data_source"],
            "date_verification": inputs["date_verification"],
            "coverage_note": inputs["coverage_note"],
            "usage_note": "日终描述性评分，不是实时行情或自动下单授权"
        }
    except Exception:
        return {
            "error": "日终温度必要数据缺失、日期或样本校验失败；未评分",
            "error_code": "temperature_inputs_unavailable",
            "score": None, "sentiment": None,
            "turnover_median": None, "coverage_complete": False}


# ========== 月度复盘 v3.2 ==========

def trade_stats_monthly():
    """月度复盘 — 按月/胜率/盈亏比统计"""
    trades = read_trades()
    sells = [t for t in trades if t.get("action") == "sell"]

    if not sells:
        return {"total_trades": 0, "message": "暂无已平仓交易"}

    monthly = {}
    for t in sells:
        date = t.get("date", "")
        month_key = date[:7] if len(date) >= 7 else "unknown"
        if month_key not in monthly:
            monthly[month_key] = {
                "month": month_key,
                "trades": 0, "wins": 0, "losses": 0,
                "total_pnl": 0, "win_pnls": [], "loss_pnls": []
            }
        m = monthly[month_key]
        m["trades"] += 1
        pnl = t.get("pnl", 0)
        m["total_pnl"] += pnl
        if pnl > 0:
            m["wins"] += 1
            m["win_pnls"].append(pnl)
        elif pnl < 0:
            m["losses"] += 1
            m["loss_pnls"].append(pnl)

    monthly_stats = []
    for month_key in sorted(monthly.keys()):
        m = monthly[month_key]
        win_rate = round(m["wins"] / m["trades"] * 100, 1) if m["trades"] > 0 else 0
        avg_win = round(sum(m["win_pnls"]) / len(m["win_pnls"]), 2) if m["win_pnls"] else 0
        avg_loss = round(sum(m["loss_pnls"]) / len(m["loss_pnls"]), 2) if m["loss_pnls"] else 0
        profit_ratio = round(abs(avg_win / avg_loss), 2) if avg_loss != 0 else 0

        monthly_stats.append({
            "month": month_key,
            "trades": m["trades"],
            "wins": m["wins"],
            "losses": m["losses"],
            "win_rate": win_rate,
            "total_pnl": round(m["total_pnl"], 2),
            "avg_win": avg_win,
            "avg_loss": avg_loss,
            "profit_ratio": profit_ratio
        })

    total_pnl = sum(t.get("pnl", 0) for t in sells)
    all_wins = [t for t in sells if t.get("pnl", 0) > 0]
    all_losses = [t for t in sells if t.get("pnl", 0) < 0]
    avg_win = round(sum(t.get("pnl", 0) for t in all_wins) / len(all_wins), 2) if all_wins else 0
    avg_loss = round(sum(t.get("pnl", 0) for t in all_losses) / len(all_losses), 2) if all_losses else 0

    return {
        "total_summary": {
            "total_sells": len(sells),
            "win_rate": round(len(all_wins) / len(sells) * 100, 1),
            "total_pnl": round(total_pnl, 2),
            "avg_win": avg_win,
            "avg_loss": avg_loss,
            "profit_ratio": round(abs(avg_win / avg_loss), 2) if avg_loss != 0 else 0
        },
        "monthly": monthly_stats
    }
