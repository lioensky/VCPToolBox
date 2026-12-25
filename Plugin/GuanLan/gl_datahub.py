# -*- coding: utf-8 -*-
"""GuanLan 数据源适配层（新浪/腾讯/Tushare/AKShare）与行情指标/资金流/板块排名模块（自 main.py 拆出，按需懒加载）。"""
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta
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

PLUGIN_DIR = _host().PLUGIN_DIR
TUSHARE_TOKEN = _host().TUSHARE_TOKEN


def log(msg):
    return _host().log(msg)


def safe_request(func, *args, retries=1, delay=0.5, **kwargs):
    return _host().safe_request(func, *args, retries=retries, delay=delay, **kwargs)


def read_watchlist():
    return _host().read_watchlist()


# ========== 新浪数据源适配层 ==========

def _sina_prefix(symbol):
    """根据股票代码返回新浪前缀"""
    if symbol.startswith(('sh', 'sz', 'bj')):
        return symbol
    if symbol.startswith(('920', '4', '8')):
        return f"bj{symbol}"
    if symbol.startswith(('6', '9', '5')):
        return f"sh{symbol}"
    if symbol.startswith(('0', '3')):
        return f"sz{symbol}"
    return f"sh{symbol}"


def _sina_realtime(symbol, *, with_depth=False):
    """新浪API获取单只股票实时行情；五档仅在内部显式请求时返回。"""
    headers = {'Referer': 'https://finance.sina.com.cn', 'User-Agent': 'Mozilla/5.0'}
    code = _sina_prefix(symbol)
    r = _req.get(f'https://hq.sinajs.cn/list={code}', headers=headers, timeout=10)
    r.encoding = 'gbk'
    data = r.text.split('"')[1].split(',')
    if len(data) < 10:
        return None
    name = data[0]
    open_p = float(data[1]) if data[1] else 0
    prev_close = float(data[2]) if data[2] else 0
    price = float(data[3]) if data[3] else 0
    high = float(data[4]) if data[4] else 0
    low = float(data[5]) if data[5] else 0
    volume = float(data[8]) if data[8] else 0
    amount = float(data[9]) if data[9] else 0
    import math
    if (any(not math.isfinite(value) or value < 0 for value in
            (open_p, prev_close, price, high, low, volume, amount))
            or price <= 0 or prev_close <= 0):
        return None
    pct_chg = round((price - prev_close) / prev_close * 100, 2) if prev_close > 0 else 0
    amplitude = round((high - low) / prev_close * 100, 2) if prev_close > 0 else 0
    result = {
        "代码": symbol,
        "名称": name,
        "最新价": price,
        "涨跌幅": pct_chg,
        "成交额": amount,
        "振幅": amplitude,
        "最高": high,
        "最低": low,
        "昨收": prev_close,
        "今开": open_p,
        "成交量": volume,
        "时间戳": (
            data[30].strip() + " " + data[31].strip()
            if len(data) > 31 and data[30].strip() and data[31].strip()
            else None),
        "source": "sina",
    }
    if with_depth:
        from sell_execution_evidence import parse_sina_depth
        result["depth"] = parse_sina_depth(data)
    return result


def _sina_batch_quotes(symbols):
    """新浪API批量获取实时行情"""
    # 修复：兼容字符串格式的symbols（逗号分隔 → 列表）
    if isinstance(symbols, str):
        symbols = [s.strip() for s in symbols.split(',') if s.strip()]
    elif not isinstance(symbols, list):
        symbols = list(symbols) if symbols else []
    headers = {'Referer': 'https://finance.sina.com.cn', 'User-Agent': 'Mozilla/5.0'}
    results = []
    batch_size = 80
    for i in range(0, len(symbols), batch_size):
        batch_syms = symbols[i:i+batch_size]
        codes = [_sina_prefix(s) for s in batch_syms]
        query = ','.join(codes)
        try:
            r = _req.get(f'https://hq.sinajs.cn/list={query}', headers=headers, timeout=15)
            r.encoding = 'gbk'
            lines = r.text.strip().split('\n')
            requested = {_sina_prefix(s): s for s in batch_syms}
            seen = set()
            for line in lines:
                try:
                    response_key = line.split("=", 1)[0].strip()
                    prefix = "var hq_str_"
                    if not response_key.startswith(prefix):
                        continue
                    response_code = response_key[len(prefix):]
                    if response_code not in requested or response_code in seen:
                        continue
                    sym = requested[response_code]
                    seen.add(response_code)
                    parts = line.split('"')
                    if len(parts) < 2:
                        continue
                    data = parts[1].split(',')
                    if len(data) < 10:
                        continue
                    name = data[0]
                    prev_close = float(data[2]) if data[2] else 0
                    price = float(data[3]) if data[3] else 0
                    import math
                    if (not math.isfinite(price) or not math.isfinite(prev_close)
                            or price <= 0 or prev_close <= 0):
                        continue
                    pct_chg = round((price - prev_close) / prev_close * 100, 2) if prev_close > 0 else 0
                    results.append({
                        "代码": sym,
                        "名称": name,
                        "最新价": round(price, 2),
                        "涨跌幅": pct_chg,
                        "时间戳": (
                            data[30].strip() + " " + data[31].strip()
                            if len(data) > 31 and data[30].strip()
                            and data[31].strip() else None),
                        "source": "sina",
                    })
                except:
                    continue
        except:
            continue
        time.sleep(0.3)
    # 35c(2026-09-30): 新浪命中率<50%视为源故障, 腾讯备胎顶替——持仓更新/查询/压力测试/batch_quotes/日报六调用方同时受益
    if symbols and len(results) < len(symbols) * 0.5:
        t = _tencent_batch_quotes(symbols)
        if t and len(t) > len(results):
            return t
    return results


def _tencent_batch_quotes(symbols):
    """[35c 2026-09-30] 腾讯批量行情备胎(qt.gtimg.cn)——新浪hq.sinajs.cn全天空响应事故产物
    返回与_sina_batch_quotes同构列表(代码/名称/最新价/涨跌幅)+扩展键(昨收/最高/时间戳)
    关键价格字段非法则整票跳过(宁缺勿假); 量比/换手/流通市值腾讯路径不提供, 不硬造"""
    if isinstance(symbols, str):
        symbols = [s.strip() for s in symbols.split(',') if s.strip()]
    results = []
    batch_size = 60
    for i in range(0, len(symbols), batch_size):
        batch = symbols[i:i+batch_size]
        codes = ','.join(_sina_prefix(s) for s in batch)
        try:
            r = _req.get(f'https://qt.gtimg.cn/q={codes}', timeout=10)
            r.encoding = 'gbk'
            requested = {_sina_prefix(s): s for s in batch}
            seen = set()
            for line in r.text.strip().split(';'):
                line = line.strip()
                if '=' not in line:
                    continue
                try:
                    response_key, payload = line.split('=', 1)
                    response_key = response_key.strip()
                    if not response_key.startswith("v_"):
                        continue
                    response_code = response_key[2:]
                    if response_code not in requested or response_code in seen:
                        continue
                    sym = requested[response_code]
                    f = payload.strip().strip('"').split('~')
                    if len(f) < 35 or f[2] != str(sym):
                        continue
                    import math
                    price = float(f[3]) if f[3] else 0
                    prev_close = float(f[4]) if f[4] else 0
                    high = float(f[33]) if f[33] else 0
                    if (any(not math.isfinite(value) for value in
                            (price, prev_close, high))
                            or price <= 0 or prev_close <= 0 or high < 0):
                        continue
                    def _opt_pos(index, scale=1.0):
                        if index >= len(f) or not f[index]:
                            return None
                        try:
                            val = float(f[index])
                        except (ValueError, TypeError):
                            return None
                        if not math.isfinite(val) or val < 0:
                            return None
                        return round(val * scale, 2)

                    seen.add(response_code)
                    results.append({
                        "代码": sym,
                        "名称": f[1],
                        "最新价": round(price, 2),
                        "涨跌幅": round((price - prev_close) / prev_close * 100, 2),
                        "昨收": round(prev_close, 2),
                        "最高": round(high, 2),
                        "换手率": _opt_pos(38),
                        "流通市值": _opt_pos(44, 1e8),
                        "量比": _opt_pos(49),
                        "时间戳": f[30] or None,
                        "source": "tencent",
                    })
                except (ValueError, IndexError):
                    continue
        except Exception:
            continue
    return results


# ========== #40 盘中大盘实时读数（纯 requests，零重型依赖，双源兜底） ==========

_INDEX_WHITELIST = {
    "sh000300": "沪深300",
    "sh000001": "上证指数",
    "sz399001": "深证成指",
    "sz399006": "创业板指",
    "sh000905": "中证500",
    "sh000688": "科创50",
    "sh000016": "上证50",
    "sh000852": "中证1000",
}

_INDEX_ALIASES = {
    "hs300": "sh000300",
    "000300.sh": "sh000300",
    "sh000300": "sh000300",
    "沪深300": "sh000300",
    "ssec": "sh000001",
    "000001.sh": "sh000001",
    "sh000001": "sh000001",
    "上证指数": "sh000001",
    "上证": "sh000001",
    "szci": "sz399001",
    "399001.sz": "sz399001",
    "sz399001": "sz399001",
    "深证成指": "sz399001",
    "深成指": "sz399001",
    "cyb": "sz399006",
    "399006.sz": "sz399006",
    "sz399006": "sz399006",
    "创业板指": "sz399006",
    "创业板": "sz399006",
    "zz500": "sh000905",
    "000905.sh": "sh000905",
    "sh000905": "sh000905",
    "中证500": "sh000905",
    "kc50": "sh000688",
    "000688.sh": "sh000688",
    "sh000688": "sh000688",
    "科创50": "sh000688",
    "sz50": "sh000016",
    "000016.sh": "sh000016",
    "sh000016": "sh000016",
    "上证50": "sh000016",
    "zz1000": "sh000852",
    "000852.sh": "sh000852",
    "sh000852": "sh000852",
    "中证1000": "sh000852",
}

_DEFAULT_INDEX_CODES = ("sh000300", "sh000001", "sz399001", "sz399006")


def _normalize_index_codes(indices):
    """校验并规范化大盘指数代码列表；拒绝无市场前缀的裸六位代码以防与个股（如000001平安银行）混淆。"""
    if indices is None or indices == "" or indices == []:
        return list(_DEFAULT_INDEX_CODES), []
    if isinstance(indices, str):
        raw_items = [s.strip() for s in indices.split(",") if s.strip()]
    elif isinstance(indices, (list, tuple)):
        raw_items = [str(s).strip() for s in indices if str(s).strip()]
    else:
        return [], [str(indices)]
    if not raw_items:
        return list(_DEFAULT_INDEX_CODES), []
    normalized = []
    invalid = []
    seen = set()
    for item in raw_items:
        key = item.lower()
        code = _INDEX_ALIASES.get(key) or _INDEX_ALIASES.get(item)
        if code and code in _INDEX_WHITELIST:
            if code not in seen:
                seen.add(code)
                normalized.append(code)
        else:
            invalid.append(item)
    return normalized, invalid


def _format_tencent_timestamp(raw):
    """将腾讯 14 位时间戳 YYYYMMDDHHMMSS 规范为 YYYY-MM-DD HH:MM:SS+08:00。"""
    s = str(raw or "").strip()
    if len(s) == 14 and s.isdigit():
        try:
            dt = datetime.strptime(s, "%Y%m%d%H%M%S")
            return dt.strftime("%Y-%m-%d %H:%M:%S+08:00"), dt.strftime("%Y-%m-%d")
        except ValueError:
            return None, None
    return None, None


def _format_sina_timestamp(date_str, time_str):
    """将新浪日期与时间字段规范为 YYYY-MM-DD HH:MM:SS+08:00。"""
    d = str(date_str or "").strip()
    t = str(time_str or "").strip()
    if not d or not t:
        return None, None
    try:
        dt = datetime.strptime(f"{d} {t}", "%Y-%m-%d %H:%M:%S")
        return dt.strftime("%Y-%m-%d %H:%M:%S+08:00"), dt.strftime("%Y-%m-%d")
    except ValueError:
        return None, None


def _fetch_index_realtime_tencent(codes, today_str):
    """通过腾讯 qt.gtimg.cn 批量直取指数实时快照（纯 requests，不触碰 pandas/akshare）。"""
    import math
    if not codes:
        return {}
    query = ",".join(codes)
    requested = set(codes)
    out = {}
    try:
        r = _req.get(f"https://qt.gtimg.cn/q={query}", timeout=8)
        r.encoding = "gbk"
    except Exception as exc:
        log(f"index_realtime 腾讯接口请求失败: {str(exc)[:80]}")
        return {}
    for line in r.text.strip().split(";"):
        line = line.strip()
        if "=" not in line:
            continue
        try:
            response_key, payload = line.split("=", 1)
            response_key = response_key.strip()
            if not response_key.startswith("v_"):
                continue
            code = response_key[2:]
            if code not in requested or code in out:
                continue
            f = payload.strip().strip('"').split("~")
            if len(f) < 38 or f[2] != code[2:]:
                continue
            price = float(f[3]) if f[3] else 0.0
            prev_close = float(f[4]) if f[4] else 0.0
            open_p = float(f[5]) if f[5] else 0.0
            high = float(f[33]) if f[33] else 0.0
            low = float(f[34]) if f[34] else 0.0
            if (any(not math.isfinite(v) for v in (price, prev_close, open_p, high, low))
                    or price <= 0 or prev_close <= 0 or open_p < 0 or high < 0 or low < 0):
                continue
            if high > 0 and low > 0 and high < low:
                continue
            amount_yi = None
            if f[37]:
                try:
                    amt_wan = float(f[37])
                    if math.isfinite(amt_wan) and amt_wan >= 0:
                        amount_yi = round(amt_wan / 10000.0, 2)
                except ValueError:
                    amount_yi = None
            ts_iso, ts_date = _format_tencent_timestamp(f[30])
            out[code] = {
                "code": code,
                "name": f[1].strip() or _INDEX_WHITELIST.get(code, code),
                "price": round(price, 2),
                "prev_close": round(prev_close, 2),
                "open": round(open_p, 2),
                "high": round(high, 2),
                "low": round(low, 2),
                "change": round(price - prev_close, 2),
                "pct_chg": round((price - prev_close) / prev_close * 100.0, 2),
                "amount_yi": amount_yi,
                "source_timestamp": ts_iso,
                "is_today": bool(ts_date and ts_date == today_str),
                "source": "tencent",
            }
        except (ValueError, IndexError):
            continue
    return out


def _fetch_index_realtime_sina(codes, today_str):
    """新浪 hq.sinajs.cn 指数实时快照兜底（仅当腾讯缺失部分或全部指数时触发）。"""
    import math
    if not codes:
        return {}
    headers = {"Referer": "https://finance.sina.com.cn", "User-Agent": "Mozilla/5.0"}
    query = ",".join(codes)
    requested = set(codes)
    out = {}
    try:
        r = _req.get(f"https://hq.sinajs.cn/list={query}", headers=headers, timeout=8)
        r.encoding = "gbk"
    except Exception as exc:
        log(f"index_realtime 新浪兜底请求失败: {str(exc)[:80]}")
        return {}
    for line in r.text.strip().split("\n"):
        line = line.strip()
        if "=" not in line:
            continue
        try:
            response_key = line.split("=", 1)[0].strip()
            prefix = "var hq_str_"
            if not response_key.startswith(prefix):
                continue
            code = response_key[len(prefix):]
            if code not in requested or code in out:
                continue
            parts = line.split('"')
            if len(parts) < 2:
                continue
            data = parts[1].split(",")
            if len(data) < 32:
                continue
            open_p = float(data[1]) if data[1] else 0.0
            prev_close = float(data[2]) if data[2] else 0.0
            price = float(data[3]) if data[3] else 0.0
            high = float(data[4]) if data[4] else 0.0
            low = float(data[5]) if data[5] else 0.0
            if (any(not math.isfinite(v) for v in (price, prev_close, open_p, high, low))
                    or price <= 0 or prev_close <= 0 or open_p < 0 or high < 0 or low < 0):
                continue
            if high > 0 and low > 0 and high < low:
                continue
            amount_yi = None
            if data[9]:
                try:
                    amt_yuan = float(data[9])
                    if math.isfinite(amt_yuan) and amt_yuan >= 0:
                        amount_yi = round(amt_yuan / 1e8, 2)
                except ValueError:
                    amount_yi = None
            ts_iso, ts_date = _format_sina_timestamp(data[30], data[31])
            out[code] = {
                "code": code,
                "name": data[0].strip() or _INDEX_WHITELIST.get(code, code),
                "price": round(price, 2),
                "prev_close": round(prev_close, 2),
                "open": round(open_p, 2),
                "high": round(high, 2),
                "low": round(low, 2),
                "change": round(price - prev_close, 2),
                "pct_chg": round((price - prev_close) / prev_close * 100.0, 2),
                "amount_yi": amount_yi,
                "source_timestamp": ts_iso,
                "is_today": bool(ts_date and ts_date == today_str),
                "source": "sina",
            }
        except (ValueError, IndexError):
            continue
    return out


def index_realtime(indices=None, *, now=None):
    """盘中大盘实时读数（#40）：腾讯主源 + 新浪只读兜底；绝不回落日频旧数据。"""
    from datetime import timezone
    tz_cn = timezone(timedelta(hours=8))
    cur = now.astimezone(tz_cn) if now is not None else datetime.now(tz_cn)
    fetched_at = cur.strftime("%Y-%m-%d %H:%M:%S+08:00")
    today_str = cur.strftime("%Y-%m-%d")

    codes, invalid = _normalize_index_codes(indices)
    if invalid:
        return {
            "status": "error",
            "error_code": "invalid_index_code",
            "error": f"不支持的指数代码或别名: {invalid}；请使用白名单代码（如 sh000300、sh000001、sz399001、sz399006）",
            "allowed_indices": dict(_INDEX_WHITELIST),
            "fetched_at": fetched_at,
        }

    records_by_code = _fetch_index_realtime_tencent(codes, today_str)
    missing = [c for c in codes if c not in records_by_code]
    degraded = False
    if missing:
        sina_records = _fetch_index_realtime_sina(missing, today_str)
        if sina_records:
            records_by_code.update(sina_records)
            degraded = True
        missing = [c for c in codes if c not in records_by_code]

    ordered = [records_by_code[c] for c in codes if c in records_by_code]
    if not ordered:
        return {
            "status": "unavailable",
            "error_code": "index_realtime_unavailable",
            "error": "大盘实时行情不可用（腾讯与新浪均未返回有效快照），未回落日频旧数据",
            "fetched_at": fetched_at,
            "requested": codes,
            "indices": [],
            "missing": codes,
            "coverage_complete": False,
            "all_today": False,
            "source": None,
        }

    sources_used = sorted({item["source"] for item in ordered})
    all_today = all(item["is_today"] for item in ordered)
    coverage_complete = len(missing) == 0
    result = {
        "status": "ok" if coverage_complete else "partial",
        "fetched_at": fetched_at,
        "requested": codes,
        "indices": ordered,
        "missing": missing,
        "coverage_complete": coverage_complete,
        "all_today": all_today,
        "source": sources_used[0] if len(sources_used) == 1 else "+".join(sources_used),
        "degraded": degraded,
    }
    if not all_today:
        result["stale_warning"] = (
            "部分或全部指数源时间戳非今日日期（可能为休市/盘前昨日收盘残留），请勿当作今日盘中实时读数"
        )
    return result


def _sina_kline(symbol, datalen=120):
    """新浪API获取日K线数据（秒级响应，替代AKShare盘中卡死问题）"""
    headers = {'Referer': 'https://finance.sina.com.cn', 'User-Agent': 'Mozilla/5.0'}
    code = _sina_prefix(symbol)
    url = f'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol={code}&scale=240&ma=no&datalen={datalen}'
    r = _req.get(url, headers=headers, timeout=10)
    data = json.loads(r.text)
    if not data:
        return None
    df = pd.DataFrame(data)
    for col in ['open', 'high', 'low', 'close', 'volume']:
        df[col] = pd.to_numeric(df[col], errors='coerce')
    df.rename(columns={'day': 'date'}, inplace=True)
    return df


def _get_spot_data(*, fetch=None):
    """Normalize a full-market snapshot; callers may supply a bounded source."""
    try:
        df = safe_request(ak.stock_zh_a_spot) if fetch is None else fetch()
        if df is None or df.empty:
            return None
        df = df.copy()
        df['代码'] = df['代码'].astype(str).str.strip()
        for col in ['最高', '最低', '昨收', '最新价']:
            if col in df.columns:
                df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0)
        prev_close = df['昨收'].replace(0, float('nan'))
        df['振幅'] = ((df['最高'] - df['最低']) / prev_close * 100).round(2).fillna(0)
        if '量比' not in df.columns:
            df['量比'] = 0
        df.attrs['turnover_source_available'] = '换手率' in df.columns
        if '换手率' not in df.columns:
            df['换手率'] = 0
        if '流通市值' not in df.columns:
            df['流通市值'] = 0
        return df
    except Exception as e:
        log(f"全市场行情获取失败(新浪源): {e}")
        return None


# ========== Tushare HTTP API适配层 ==========

def _tushare_api(api_name, params, fields=''):
    """Tushare HTTP API封装（不依赖tushare包）"""
    if not TUSHARE_TOKEN:
        log("Tushare unavailable: missing TUSHARE_TOKEN configuration")
        return None
    try:
        r = _req.post('https://api.tushare.pro', json={
            'api_name': api_name,
            'token': TUSHARE_TOKEN,
            'params': params,
            'fields': fields
        }, timeout=15)
        r.raise_for_status()
        d = r.json()
        if not isinstance(d, dict):
            log("Tushare unavailable: invalid response structure")
            return None
        if d.get("code") == 0:
            data = d.get("data")
            if isinstance(data, dict):
                return data
            log("Tushare unavailable: invalid data structure")
            return None
        log("Tushare unavailable: upstream business rejection")
        return None
    except Exception:
        # Never echo upstream bodies, URLs or exception text containing secrets.
        log("Tushare unavailable: transport or response failure")
        return None


def _ts_code(symbol):
    """股票代码转Tushare格式"""
    if symbol.startswith(('sh', 'sz', 'bj')) and len(symbol) == 8 and symbol[2:].isdigit():
        return f"{symbol[2:]}.{symbol[:2].upper()}"
    if symbol.startswith(('920', '4', '8')):
        return f"{symbol}.BJ"
    if symbol.startswith(('6', '9', '5')):
        return f"{symbol}.SH"
    return f"{symbol}.SZ"


def _get_daily_basic(symbol):
    """Return the newest dated daily_basic row, never a future-dated row."""
    from datetime import date, timedelta
    today = date.today()
    ts_code = _ts_code(symbol)
    data = _tushare_api(
        'daily_basic',
        {'ts_code': ts_code,
         'start_date': (today - timedelta(days=370)).strftime('%Y%m%d'),
         'end_date': today.strftime('%Y%m%d')},
        'ts_code,trade_date,close,pe,pe_ttm,pb,ps,ps_ttm,dv_ratio,total_mv,circ_mv,turnover_rate,volume_ratio')
    if not data or not data.get('items'):
        log("Tushare daily_basic unavailable; attempting fallback")
        return _ak_daily_basic(symbol)
    fields = data.get('fields')
    if (not isinstance(fields, list)
            or any(not isinstance(field, str) for field in fields)
            or len(set(fields)) != len(fields)
            or not {'ts_code', 'trade_date'}.issubset(fields)):
        return {}
    candidates = []
    for item in data['items']:
        if not isinstance(item, (list, tuple)) or len(item) != len(fields):
            return {}
        row = dict(zip(fields, item))
        raw_date = row.get('trade_date')
        if not isinstance(raw_date, str) or len(raw_date) != 8:
            return {}
        try:
            trade_day = datetime.strptime(raw_date, '%Y%m%d').date()
        except ValueError:
            return {}
        if row.get('ts_code') == ts_code and trade_day <= today:
            candidates.append(row)
    if not candidates:
        return {}
    result = max(candidates, key=lambda row: row['trade_date'])
    result['_source'] = 'Tushare daily_basic'
    result['as_of_date'] = result['trade_date']
    # Source date is disclosed; recency against a trading calendar is separate.
    return result


def _get_valuation_percentile(symbol, years=5):
    """获取PE/PB历史分位数（默认5年）"""
    ts_code = _ts_code(symbol)
    from datetime import datetime, timedelta
    end_date = datetime.now().strftime('%Y%m%d')
    start_date = (datetime.now() - timedelta(days=365 * years)).strftime('%Y%m%d')
    data = _tushare_api('daily_basic',
        {'ts_code': ts_code, 'start_date': start_date, 'end_date': end_date},
        'ts_code,trade_date,close,pe,pe_ttm,pb')
    if not data or not data.get('items'):
        log(f"valuation_percentile: Tushare daily_basic无数据({symbol})")
        return None
    fields = data.get('fields', [])
    items = data.get('items', [])
    if len(items) < 30:
        log(f"valuation_percentile: 样本不足({symbol}), 仅{len(items)}条")
        return None
    pe_list, pb_list, pe_ttm_list, dates = [], [], [], []
    for item in items:
        row = dict(zip(fields, item))
        dates.append(row.get('trade_date', ''))
        pe_list.append(row.get('pe'))
        pe_ttm_list.append(row.get('pe_ttm'))
        pb_list.append(row.get('pb'))
    latest = dict(zip(fields, items[0]))
    latest_pe = latest.get('pe')
    latest_pe_ttm = latest.get('pe_ttm')
    latest_pb = latest.get('pb')
    def percentile(value, arr):
        valid = [x for x in arr if x is not None and x > 0]
        if not valid or value is None or value <= 0:
            return None
        below = sum(1 for x in valid if x < value)
        return round(below / len(valid) * 100, 1)
    def safe_min(arr):
        valid = [x for x in arr if x is not None and x > 0]
        return round(min(valid), 2) if valid else None
    def safe_max(arr):
        valid = [x for x in arr if x is not None and x > 0]
        return round(max(valid), 2) if valid else None
    def safe_avg(arr):
        valid = [x for x in arr if x is not None and x > 0]
        return round(sum(valid) / len(valid), 2) if valid else None
    return {
        'symbol': symbol,
        'trade_date': dates[0] if dates else '',
        'data_points': len(items),
        'period': f"{dates[-1]}~{dates[0]}" if len(dates) >= 2 else '',
        'pe': {
            'current': round(latest_pe, 2) if latest_pe and latest_pe > 0 else None,
            'percentile': percentile(latest_pe, pe_list),
            'min': safe_min(pe_list), 'max': safe_max(pe_list), 'avg': safe_avg(pe_list)
        },
        'pe_ttm': {
            'current': round(latest_pe_ttm, 2) if latest_pe_ttm and latest_pe_ttm > 0 else None,
            'percentile': percentile(latest_pe_ttm, pe_ttm_list),
            'min': safe_min(pe_ttm_list), 'max': safe_max(pe_ttm_list), 'avg': safe_avg(pe_ttm_list)
        },
        'pb': {
            'current': round(latest_pb, 2) if latest_pb and latest_pb > 0 else None,
            'percentile': percentile(latest_pb, pb_list),
            'min': safe_min(pb_list), 'max': safe_max(pb_list), 'avg': safe_avg(pb_list)
        }
    }


# ========== AKShare 容灾数据层 (DataHub v3.1) ==========

def _ak_daily_basic(symbol):
    """AKShare容灾: 获取PE/PB/市值等基本面数据(替代Tushare daily_basic)"""
    try:
        result = {}
        # 方法1: 东财个股指标
        try:
            df_ind = safe_request(ak.stock_a_indicator_lg, symbol=symbol)
            if df_ind is not None and not df_ind.empty:
                latest = df_ind.iloc[-1]
                result['pe_ttm'] = round(float(latest.get('pe_ttm', 0) or 0), 1)
                result['pb'] = round(float(latest.get('pb', 0) or 0), 2)
                result['dv_ratio'] = round(float(latest.get('dv_ratio', 0) or 0), 2)
                result['turnover_rate'] = round(float(latest.get('turnover_rate', 0) or 0), 2)
        except Exception:
            pass

        # 方法2: 东财个股信息(市值)
        try:
            df_info = safe_request(ak.stock_individual_info_em, symbol=symbol)
            if df_info is not None and not df_info.empty:
                for _, row in df_info.iterrows():
                    item = str(row.iloc[0]).strip() if len(row) > 0 else ''
                    value = row.iloc[1] if len(row) > 1 else ''
                    if '总市值' in item:
                        try:
                            mv = float(str(value).replace(',', '').replace('亿', ''))
                            result['total_mv'] = mv * 10000  # 转万元
                        except:
                            pass
                    elif '流通市值' in item:
                        try:
                            mv = float(str(value).replace(',', '').replace('亿', ''))
                            result['circ_mv'] = mv * 10000
                        except:
                            pass
                    elif '量比' in item:
                        try:
                            result['volume_ratio'] = round(float(value), 2)
                        except:
                            pass
        except Exception:
            pass

        if result:
            result['trade_date'] = datetime.now().strftime('%Y%m%d')
            result['close'] = 0
            return result
    except Exception as e:
        log(f'AKShare daily_basic容灾失败: {e}')
    return None


def _ak_capital_flow(symbol):
    """AKShare容灾: 获取个股资金流向(替代Tushare moneyflow)"""
    try:
        df = safe_request(ak.stock_individual_fund_flow, stock=symbol, market='sh' if symbol.startswith('6') else 'sz')
        if df is None or df.empty:
            return None

        import math
        from datetime import date
        recent_flow = []
        seen_dates = set()
        for _, row in df.iterrows():
            trade_date = str(row.get('日期', '')).replace('-', '')
            if (len(trade_date) != 8 or not trade_date.isascii()
                    or not trade_date.isdigit()):
                raise ValueError("invalid flow date")
            trade_day = datetime.strptime(trade_date, '%Y%m%d').date()
            if trade_day > date.today() or trade_date in seen_dates:
                raise ValueError("future or duplicate flow date")
            seen_dates.add(trade_date)
            amounts = {}
            for field in (
                    '主力净流入-净额', '小单净流入-净额', '中单净流入-净额',
                    '大单净流入-净额', '超大单净流入-净额'):
                raw = row.get(field)
                if raw is None or isinstance(raw, bool):
                    raise ValueError("missing flow amount")
                value = float(raw)
                if not math.isfinite(value):
                    raise ValueError("nonfinite flow amount")
                amounts[field] = value / 10000
            lg_net = amounts['大单净流入-净额']
            elg_net = amounts['超大单净流入-净额']
            recent_flow.append({
                '日期': trade_day.isoformat(),
                '主力净流入': round(lg_net + elg_net, 2),
                '上游主力净流入': round(amounts['主力净流入-净额'], 2),
                '小单净流入': round(amounts['小单净流入-净额'], 2),
                '中单净流入': round(amounts['中单净流入-净额'], 2),
                '大单净流入': round(lg_net, 2),
                '超大单净流入': round(elg_net, 2),
            })
        recent_flow.sort(key=lambda item: item['日期'], reverse=True)
        recent_flow = recent_flow[:5]

        if not recent_flow:
            return None

        latest = recent_flow[0]
        return {
            'symbol': symbol,
            'latest_flow': latest,
            'recent_flow': recent_flow,
            'summary': {
                '主力净流入万': latest.get('主力净流入', 0),
                '超大单净流入万': latest.get('超大单净流入', 0),
                '大单净流入万': latest.get('大单净流入', 0),
                '方向': '主力流入' if latest.get('主力净流入', 0) > 0 else '主力流出'
            },
            '_source': 'AKShare',
            'flow_definition': 'large_plus_extra_large_net',
            'flow_definition_version': 2,
            'as_of_date': latest['日期'],
            'flow_note': '主力为大单加特大单策略代理；备用源分单标准不保证与主源完全等价，上游主力另列'
        }
    except Exception:
        log('AKShare capital_flow unavailable: transport or data validation failure')
    return None


_SW_HIST_CACHE = {}


def _sw_hist(code_si, tail_n=2):
    """申万行业指数历史日线 (M9: 2026-09-07修复).
    病根: index_daily对申万代码(801xxx.SI)静默返回0行(覆盖面外), sw_daily无权限(积分墙),
    东财容灾被封(9/4实证RemoteDisconnected)——三路全断.
    正解: AKShare index_hist_sw(申万官网). 限制: 数据滞后约2个交易日(9/7查询最新到9/2),
    调用方必须向用户标注数据日期.
    返回: 按日期正序的tail_n行[{'date','close'}], 失败None. 进程内缓存(31行业×2函数复用)."""
    try:
        if code_si not in _SW_HIST_CACHE:
            import akshare as ak
            sym = code_si.split('.')[0]
            df = safe_request(lambda: ak.index_hist_sw(symbol=sym, period='day'))
            if df is None or (hasattr(df, 'empty') and df.empty):
                return None
            rows = sorted(
                ({'date': str(r['日期']).replace('-', ''), 'close': float(r['收盘'])}
                 for _, r in df.iterrows()),
                key=lambda x: x['date'])
            _SW_HIST_CACHE[code_si] = rows
        rows = _SW_HIST_CACHE[code_si]
        if not rows or len(rows) < tail_n:
            return rows if rows else None
        return rows[-tail_n:]
    except Exception as e:
        log(f'_sw_hist {code_si} 失败: {e}')
        return None


def _ak_sector_ranking():
    """AKShare容灾: 获取行业板块涨跌排名(东财优先，同花顺THS兜底)"""
    def _pack(results, source_label):
        results.sort(key=lambda x: x['涨跌幅'], reverse=True)
        return {
            '涨幅前3': results[:3],
            '跌幅前3': results[-3:],
            '数据源': source_label,
        }

    try:
        df = safe_request(ak.stock_board_industry_name_em)
        if df is not None and not df.empty:
            results = []
            for _, row in df.iterrows():
                name = str(row.get('板块名称', '')).strip()
                pct = float(row.get('涨跌幅', 0) or 0)
                if name:
                    results.append({'板块名称': name, '涨跌幅': round(pct, 2)})
            if results:
                return _pack(results, 'AKShare(东财行业)')
    except Exception as e:
        log(f'AKShare sector_ranking(东财)容灾失败: {e}')

    try:
        df_ths = safe_request(ak.stock_board_industry_summary_ths)
        if df_ths is not None and not df_ths.empty:
            results = []
            for _, row in df_ths.iterrows():
                name = str(row.get('板块', '')).strip()
                pct = _sf(row.get('涨跌幅'))
                if name and pct is not None:
                    results.append({'板块名称': name, '涨跌幅': round(pct, 2)})
            if results:
                return _pack(results, 'AKShare(同花顺行业)')
    except Exception as e:
        log(f'AKShare sector_ranking(同花顺THS)容灾失败: {e}')
    return None


def _ak_index_daily(ts_code='000300.SH', limit=1):
    """AKShare容灾: 获取指数数据(替代Tushare index_daily)"""
    try:
        symbol_map = {
            '000300.SH': 'sh000300',
            '000001.SH': 'sh000001',
            '399001.SZ': 'sz399001',
            '399006.SZ': 'sz399006',
        }
        ak_symbol = symbol_map.get(ts_code, f'sh{ts_code[:6]}')
        df = safe_request(ak.stock_zh_index_daily, symbol=ak_symbol)
        if df is None or df.empty:
            return None

        df = df.tail(int(limit)).copy()
        if limit == 1:
            latest = df.iloc[-1]
            return {
                'close': round(float(latest.get('close', 0) or 0), 2),
                'pct_chg': 0,  # 需要计算
                'items': [[latest.get('date', ''), round(float(latest.get('close', 0) or 0), 2)]]
            }

        # 多条数据
        closes = [round(float(x), 2) for x in df['close'].tolist()]
        return {'closes': closes, 'items': df.values.tolist()}
    except Exception as e:
        log(f'AKShare index_daily容灾失败: {e}')
    return None


def _ak_lhb_detail(symbol, days=5):
    """AKShare: 获取个股龙虎榜明细（先拉全市场再过滤个股）"""
    try:
        start_date = (datetime.now() - timedelta(days=int(days))).strftime('%Y%m%d')
        end_date = datetime.now().strftime('%Y%m%d')

        df = safe_request(ak.stock_lhb_detail_em,
                         start_date=start_date,
                         end_date=end_date)
        if df is None or df.empty:
            return {'symbol': symbol, 'message': f'近{days}天全市场无龙虎榜数据'}

        # 过滤目标个股（__all__ 标记跳过过滤返回全量）
        if symbol == '__all__':
            df_filtered = df
        elif '代码' in df.columns:
            df_filtered = df[df['代码'].astype(str) == str(symbol)]
        elif '股票代码' in df.columns:
            df_filtered = df[df['股票代码'].astype(str) == str(symbol)]
        else:
            return {'symbol': symbol, 'message': '龙虎榜列名未识别', 'columns': list(df.columns)}

        if df_filtered.empty:
            return {'symbol': symbol, 'message': f'近{days}天该股无龙虎榜记录'}

        results = []
        for _, row in df_filtered.iterrows():
            entry = {}
            for col in df_filtered.columns:
                val = row[col]
                if pd.api.types.is_numeric_dtype(df_filtered[col]):
                    entry[col] = round(float(val), 2) if pd.notna(val) else 0
                else:
                    entry[col] = str(val) if pd.notna(val) else ''
            results.append(entry)

        return {
            'symbol': symbol,
            'count': len(results),
            'records': results,
            'data_source': 'AKShare'
        }
    except Exception as e:
        return {'error': f'龙虎榜数据获取失败: {str(e)[:80]}'}


def _ak_block_trade(symbol, days=5):
    """AKShare: 获取个股大宗交易明细"""
    try:
        start_date = (datetime.now() - timedelta(days=int(days))).strftime('%Y%m%d')
        end_date = datetime.now().strftime('%Y%m%d')

        try:
            df = safe_request(ak.stock_dzjy_mrmx, symbol='A股', start_date=start_date, end_date=end_date)
        except Exception:
            return {'symbol': symbol, 'error': '大宗交易取数或解析失败，不能确认有无记录',
                    'error_code': 'block_trade_source_unavailable'}
        if df is None:
            return {'symbol': symbol, 'error': '大宗交易数据源未返回有效表格',
                    'error_code': 'block_trade_source_unavailable'}
        if df.empty:
            return {'symbol': symbol, 'count': 0, 'records': [],
                    'message': f'近{days}天数据源返回空表'}

        if symbol == '__all__':
            df_filtered = df
        else:
            code_col = None
            for col in ['证券代码', '股票代码', '代码']:
                if col in df.columns:
                    code_col = col
                    break
            if not code_col:
                return {'symbol': symbol, 'error': '大宗交易代码列未识别',
                        'error_code': 'block_trade_schema_invalid'}
            df_filtered = df[df[code_col].astype(str) == str(symbol)]
            
        if df_filtered.empty:
            return {'symbol': symbol, 'message': f'近{days}天该股无大宗交易'}

        results = []
        for _, row in df_filtered.iterrows():
            entry = {}
            for col in df_filtered.columns:
                val = row[col]
                if pd.api.types.is_numeric_dtype(df_filtered[col]):
                    entry[col] = round(float(val), 2) if pd.notna(val) else 0
                else:
                    entry[col] = str(val) if pd.notna(val) else ''
            results.append(entry)

        return {
            'symbol': symbol,
            'count': len(results),
            'records': results,
            'data_source': 'AKShare'
        }
    except Exception as e:
        return {'error': f'大宗交易数据获取失败: {str(e)[:80]}'}


def _ak_share_unlock():
    """Recent 30-calendar-day release details, not a volume-contraction ranking."""
    from datetime import timezone
    try:
        today = datetime.now(timezone(timedelta(hours=8))).date()
        start = today - timedelta(days=30)
        df = safe_request(
            ak.stock_restricted_release_detail_em,
            start_date=start.strftime('%Y%m%d'),
            end_date=today.strftime('%Y%m%d'))
        if not isinstance(df, pd.DataFrame):
            raise ValueError("invalid release response")
        required = {'股票代码', '解禁时间', '解禁数量', '限售股类型'}
        if not required.issubset(df.columns):
            raise ValueError("invalid release schema")
        results = []
        for _, row in df.iterrows():
            code = str(row['股票代码']).strip()
            if len(code) != 6 or not code.isascii() or not code.isdigit():
                raise ValueError("invalid release identity")
            day = datetime.fromisoformat(str(row['解禁时间']).strip()).date()
            if not start <= day <= today:
                raise ValueError("release date outside requested window")
            entry = {}
            for col in df.columns:
                if col == '解禁后20日涨跌幅':
                    continue
                val = row[col]
                if pd.api.types.is_numeric_dtype(df[col]):
                    if pd.isna(val):
                        entry[col] = None
                    else:
                        number = float(val)
                        if not np.isfinite(number):
                            raise ValueError("invalid release numeric value")
                        entry[col] = number
                else:
                    entry[col] = str(val) if pd.notna(val) else ''
            entry['股票代码'] = code
            entry['解禁时间'] = day.isoformat()
            results.append(entry)
        return results
    except Exception:
        raise ValueError("限售解禁取数或数据校验失败，不能确认有无解禁") from None


def _ak_earnings_forecast(date=None):
    """AKShare: 获取业绩预告（按报告期）"""
    try:
        if not date:
            from datetime import timezone
            now = datetime.now(timezone(timedelta(hours=8)))
            y, m = now.year, now.month
            if m <= 3:
                date = f'{y-1}1231'
            elif m <= 6:
                date = f'{y}0331'
            elif m <= 9:
                date = f'{y}0630'
            else:
                date = f'{y}0930'

        df = safe_request(ak.stock_yjyg_em, date=date)
        if df is None or df.empty:
            return [], date

        from datetime import timezone
        cutoff = datetime.now(timezone(timedelta(hours=8))).date()
        results = []
        excluded_dates = 0
        for _, row in df.iterrows():
            # Report period is not an announcement cutoff. An upstream
            # future-dated record is not evidence of information available now.
            raw_ann = row.get("公告日期")
            try:
                stamp = str(raw_ann).strip()
                announced = (
                    datetime.strptime(stamp, "%Y%m%d").date()
                    if len(stamp) == 8 and stamp.isascii() and stamp.isdigit()
                    else datetime.fromisoformat(stamp).date())
                if announced > cutoff:
                    raise ValueError("future announcement")
            except (ValueError, TypeError, OverflowError):
                excluded_dates += 1
                continue
            entry = {}
            for col in df.columns:
                val = row[col]
                # Missing numeric data stays unknown, never zero.
                if pd.api.types.is_numeric_dtype(df[col]):
                    entry[col] = round(float(val), 2) if pd.notna(val) else None
                else:
                    entry[col] = str(val) if pd.notna(val) else ''
            if "最新价" in df.columns and entry.get("最新价") is None:
                entry["报价状态"] = "缺失；停牌状态未知"
            results.append(entry)
        if excluded_dates:
            log("业绩预告已排除未来或无效公告日期记录: %d" % excluded_dates)
        return results, date
    except Exception as e:
        log(f'业绩预告数据获取失败: {e}')
        return [], date if date else ''


def scan_events(symbols=None, days=5):
    """事件型异动扫描 - 4类检测（盘后/非实时）"""
    if isinstance(symbols, str):
        text = symbols.strip()
        if text.startswith('['):
            try:
                symbols = json.loads(text)
            except (ValueError, TypeError):
                return {'error': 'symbols数组格式无效',
                        'error_code': 'invalid_event_symbols'}
            if not isinstance(symbols, list):
                return {'error': 'symbols必须为股票代码数组',
                        'error_code': 'invalid_event_symbols'}
        else:
            symbols = [value.strip() for value in text.split(',')] if text else []
    if symbols is not None and (
            not isinstance(symbols, list)
            or any(not isinstance(value, str)
                   or len(value.strip()) != 6
                   or not value.strip().isascii()
                   or not value.strip().isdigit() for value in symbols)):
        return {'error': 'symbols须包含六位股票代码',
                'error_code': 'invalid_event_symbols'}
    if not symbols:
        wl = read_watchlist()
        symbols = [s['code'] for s in wl]

    if not symbols:
        return {'scan_time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'), 'message': '自选股为空'}

    symbols = list(dict.fromkeys(str(value).strip() for value in symbols))
    results = {}
    symbols_str = symbols

    # 1. 龙虎榜异动
    try:
        lhb_data = _ak_lhb_detail('__all__', days)
        if 'records' in lhb_data:
            lhb_filtered = [r for r in lhb_data['records'] if str(r.get('代码', r.get('股票代码', ''))) in symbols_str]
            results['龙虎榜'] = {'count': len(lhb_filtered), 'records': lhb_filtered}
        else:
            results['龙虎榜'] = {'count': 0, 'message': f'近{days}天无龙虎榜记录'}
    except Exception as e:
        results['龙虎榜'] = {'error': str(e)[:80]}

    # 2. 大宗交易
    try:
        bt_data = _ak_block_trade('__all__', days)
        if bt_data.get('error'):
            results['大宗交易'] = {
                'error': '大宗交易数据不可用，不能确认有无事件',
                'error_code': bt_data.get('error_code', 'block_trade_source_unavailable')}
        elif 'records' in bt_data:
            bt_filtered = [r for r in bt_data['records'] if str(
                r.get('证券代码', r.get('股票代码', r.get('代码', '')))) in symbols_str]
            results['大宗交易'] = {'count': len(bt_filtered), 'records': bt_filtered}
        else:
            results['大宗交易'] = {'error': '大宗交易返回结构未确认',
                                  'error_code': 'block_trade_schema_invalid'}
    except Exception as e:
        results['大宗交易'] = {'error': str(e)[:80]}

    # 3. 限售解禁
    try:
        unlock_all = _ak_share_unlock()
        unlock_filtered = [r for r in unlock_all if str(r.get('代码', r.get('股票代码', ''))) in symbols_str]
        results['限售解禁'] = {'count': len(unlock_filtered), 'records': unlock_filtered}
    except Exception as e:
        results['限售解禁'] = {'error': str(e)[:80]}

    # 4. 业绩预告
    try:
        forecast_all, report_date = _ak_earnings_forecast()
        forecast_filtered = [r for r in forecast_all if str(r.get('代码', r.get('股票代码', ''))) in symbols_str]
        results['业绩预告'] = {'count': len(forecast_filtered), 'report_date': report_date, 'records': forecast_filtered}
    except Exception as e:
        results['业绩预告'] = {'error': str(e)[:80]}

    return {
        'scan_time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'symbols': symbols,
        'days': days,
        'results': results
    }


# ========== 行情与指标 ==========

def get_realtime_quote(symbol):
    try:
        result = _sina_realtime(symbol)
        if result:
            return result
        return {"error": "未获取到有效行情", "error_code": "quote_unavailable"}
    except Exception:
        return {"error": "行情请求或解析失败",
                "error_code": "quote_transport_or_parse_failure"}


def get_batch_quotes(symbols):
    try:
        results = _sina_batch_quotes(symbols)
        return {"stocks": results, "count": len(results)}
    except Exception as e:
        return {"error": str(e)[:80]}


def _sf(val):
    if val is None or (isinstance(val, float) and (val != val)):
        return None
    return round(float(val), 2)


def _ma_align(latest):
    ma5, ma10, ma20 = latest.get('MA5'), latest.get('MA10'), latest.get('MA20')
    if any(v is None or (isinstance(v, float) and (v != v)) for v in [ma5, ma10, ma20]):
        return "数据不足"
    if ma5 > ma10 > ma20:
        return "多头排列"
    elif ma5 < ma10 < ma20:
        return "空头排列"
    return "交叉缠绕"


def get_kline_with_indicators(symbol, days=120, include_bars=False, *,
                              _brief_provenance=False):
    try:
        _h = _host()
        # 优先用新浪K线API（秒级响应，经 _host() 兼容测试 patch.object(gl, "_sina_kline")）
        df = _h._sina_kline(symbol, datalen=days)
        _brief_source = "sina.kline"
        _brief_adjustment = "provider_default_unverified"
        
        # 新浪失败时降级到AKShare
        if df is None or df.empty:
            sz_code = f"sz{symbol}" if symbol.startswith(('0', '3')) else f"sh{symbol}"
            df = safe_request(ak.stock_zh_a_daily, symbol=sz_code, adjust="qfq")
            _brief_source = "akshare.stock_zh_a_daily"
            _brief_adjustment = "qfq"
        
        if df is None or df.empty:
            return {"error": f"未获取到 {symbol} K线"}

        df = df.tail(days).copy()
        df['date'] = df['date'].astype(str)
        close = df['close'].astype(float)
        high = df['high'].astype(float) if 'high' in df.columns else close
        low = df['low'].astype(float) if 'low' in df.columns else close
        volume = df['volume'].astype(float) if 'volume' in df.columns else pd.Series([0]*len(df))

        for w in [5, 10, 20, 60]:
            df[f'MA{w}'] = close.rolling(window=w).mean().round(2)

        ema12 = close.ewm(span=12, adjust=False).mean()
        ema26 = close.ewm(span=26, adjust=False).mean()
        dif = (ema12 - ema26).round(3)
        dea = dif.ewm(span=9, adjust=False).mean().round(3)
        df['MACD_DIF'] = dif
        df['MACD_DEA'] = dea
        df['MACD'] = ((dif - dea) * 2).round(3)

        from gl_rsi import calc_rsi_wilder, calc_rsi_series_wilder
        close_list = close.tolist()
        rsi6_series = calc_rsi_series_wilder(close_list, period=6)
        rsi14_series = calc_rsi_series_wilder(close_list, period=14)
        df['RSI6'] = pd.Series(rsi6_series, index=df.index, dtype='float64')
        df['RSI14'] = pd.Series(rsi14_series, index=df.index, dtype='float64')
        df['RSI'] = df['RSI6']

        bb_mid = close.rolling(window=20).mean()
        bb_std = close.rolling(window=20).std()
        df['BOLL_UP'] = (bb_mid + 2 * bb_std).round(2)
        df['BOLL_MID'] = bb_mid.round(2)
        df['BOLL_DN'] = (bb_mid - 2 * bb_std).round(2)

        _pta_avail = getattr(_h, "_PTA_AVAILABLE", None)
        if _pta_avail is None:
            try:
                import pandas_ta as _ta_mod
                _h.ta = _ta_mod
                _h._PTA_AVAILABLE = True
                _pta_avail = True
            except ImportError:
                _h._PTA_AVAILABLE = False
                _pta_avail = False
        _ta = getattr(_h, "ta", None)
        if _pta_avail:
            # pandas-ta 模式：计算 KDJ, OBV, ATR, WR, CCI
            stoch_df = _ta.stoch(high, low, close, k=9, d=3, smooth_k=3)
            if stoch_df is not None and not stoch_df.empty:
                df['KDJ_K'] = stoch_df.iloc[:, 0].round(2)
                df['KDJ_D'] = stoch_df.iloc[:, 1].round(2)
                df['KDJ_J'] = (3 * df['KDJ_K'] - 2 * df['KDJ_D']).round(2)
            else:
                df['KDJ_K'] = np.nan; df['KDJ_D'] = np.nan; df['KDJ_J'] = np.nan

            obv_s = _ta.obv(close, volume)
            df['OBV'] = obv_s.round(0) if obv_s is not None else np.nan

            atr_s = _ta.atr(high, low, close, length=14)
            df['ATR'] = atr_s.round(2) if atr_s is not None else np.nan

            wr_s = _ta.willr(high, low, close, length=14)
            df['WR'] = wr_s.round(2) if wr_s is not None else np.nan

            # Avoid the installed pandas-ta fallback's missing-parentheses bug.
            typical_price = (high + low + close) / 3.0
            typical_mean = typical_price.rolling(14).mean()
            mean_deviation = typical_price.rolling(14).apply(
                lambda values: np.mean(np.abs(values - np.mean(values))),
                raw=True)
            df['CCI'] = (
                (typical_price - typical_mean)
                / (0.015 * mean_deviation.replace(0, np.nan))
            ).round(2)
        else:
            # 纯 Python 兜底（零 numba / pandas-ta 依赖，兼容 NumPy 2.3+）
            from gl_indicators import (
                calc_atr_series_wilder,
                calc_cci_series,
                calc_kdj_series,
                calc_obv_series,
                calc_willr_series,
            )
            _h_list = high.tolist()
            _l_list = low.tolist()
            _c_list = close.tolist()
            _v_list = volume.tolist()
            _kdj_k, _kdj_d, _kdj_j = calc_kdj_series(_h_list, _l_list, _c_list, k_period=9, d_period=3, smooth_k=3)
            df['KDJ_K'] = pd.Series(_kdj_k, index=df.index, dtype='float64')
            df['KDJ_D'] = pd.Series(_kdj_d, index=df.index, dtype='float64')
            df['KDJ_J'] = pd.Series(_kdj_j, index=df.index, dtype='float64')
            df['OBV'] = pd.Series(calc_obv_series(_c_list, _v_list), index=df.index, dtype='float64')
            _atr_s = pd.Series(calc_atr_series_wilder(_h_list, _l_list, _c_list, period=14), index=df.index, dtype='float64')
            df['ATR'] = _atr_s.round(2)
            df['WR'] = pd.Series(calc_willr_series(_h_list, _l_list, _c_list, length=14), index=df.index, dtype='float64')
            df['CCI'] = pd.Series(calc_cci_series(_h_list, _l_list, _c_list, length=14), index=df.index, dtype='float64')

        latest = df.iloc[-1]
        rsi6_val = calc_rsi_wilder(close_list, period=6)
        rsi14_val = calc_rsi_wilder(close_list, period=14)
        rsi_val = round(rsi6_val, 1) if rsi6_val is not None else None
        rsi14_out = round(rsi14_val, 1) if rsi14_val is not None else None

        macd_signal = "无明显信号"
        if len(df) >= 3:
            h1 = df['MACD'].iloc[-1]
            h2 = df['MACD'].iloc[-2]
            if h2 < 0 and h1 > 0:
                macd_signal = "金叉（偏多）"
            elif h2 > 0 and h1 < 0:
                macd_signal = "死叉（偏空）"

        rsi_judge = "数据不足" if rsi_val is None else ("超买区" if rsi_val > 70 else ("超卖区" if rsi_val < 30 else "中性区"))

        # 新增指标判断 (pandas-ta 与纯 Python 兜底均有效)
        kdj_k = _sf(latest.get('KDJ_K'))
        kdj_d = _sf(latest.get('KDJ_D'))
        kdj_j = _sf(latest.get('KDJ_J'))
        kdj_judge = "数据不足"
        if kdj_j is not None and kdj_k is not None and kdj_d is not None:
            if kdj_j > 100: kdj_judge = "超买区(J>100)"
            elif kdj_j < 0: kdj_judge = "超卖区(J<0)"
            elif kdj_k > 80 and kdj_d > 80: kdj_judge = "高位区"
            elif kdj_k < 20 and kdj_d < 20: kdj_judge = "低位区"
            else: kdj_judge = "中性区"

        wr_val = _sf(latest.get('WR'))
        wr_judge = "数据不足"
        if wr_val is not None:
            wr_judge = "超买区" if wr_val > -20 else ("超卖区" if wr_val < -80 else "中性区")

        cci_val = _sf(latest.get('CCI'))
        cci_judge = "数据不足"
        if cci_val is not None:
            cci_judge = "超买区" if cci_val > 100 else ("超卖区" if cci_val < -100 else "中性区")

        recent = []
        for _, row in df.tail(3).iterrows():
            recent.append({
                "日期": str(row['date']),
                "收盘": round(float(row['close']), 2),
                "成交量": int(row['volume']) if row.get('volume') is not None else 0,
            })

        # #43 衍生量价拥挤度与超跌字段（纯只读增补，不改变既有字段）
        _open_val = _sf(latest.get('open')) if 'open' in df.columns else None
        _high_val = _sf(latest.get('high')) if 'high' in df.columns else None
        _low_val = _sf(latest.get('low')) if 'low' in df.columns else None
        _pre_close = float(df.iloc[-2]['close']) if len(df) >= 2 else None
        _pct_chg = round((float(latest['close']) - _pre_close) / _pre_close * 100, 2) if _pre_close and _pre_close > 0 else None
        _amp_pct = round((_high_val - _low_val) / _pre_close * 100, 2) if (_pre_close and _pre_close > 0 and _high_val is not None and _low_val is not None) else None
        _vol_ma20 = float(volume.tail(20).mean()) if len(volume) >= 20 else (float(volume.mean()) if len(volume) > 0 else 0.0)
        _vol_ratio20 = round(float(latest['volume']) / _vol_ma20, 2) if (_vol_ma20 > 0 and latest.get('volume') is not None) else None
        _vol_ma5 = float(volume.tail(5).mean()) if len(volume) >= 5 else 0.0
        _vol_ma60 = float(volume.tail(60).mean()) if len(volume) >= 60 else 0.0
        _vol_dry60 = round(_vol_ma5 / _vol_ma60, 2) if (_vol_ma60 > 0 and _vol_ma5 > 0) else None
        _ma20_val = _sf(latest.get('MA20'))
        _bias20 = round((float(latest['close']) - _ma20_val) / _ma20_val * 100, 2) if (_ma20_val and _ma20_val > 0) else None

        return {
            "symbol": symbol,
            **({
                "_source": _brief_source,
                "_adjustment": _brief_adjustment,
            } if _brief_provenance is True else {}),
            "latest": {
                "日期": str(latest['date']),
                "开盘": _open_val,
                "收盘": round(float(latest['close']), 2),
                "涨跌幅": _pct_chg,
                "振幅": _amp_pct,
                "量比20": _vol_ratio20,
                "地量比60": _vol_dry60,
                "BIAS20": _bias20,
                "MA5": _sf(latest.get('MA5')),
                "MA10": _sf(latest.get('MA10')),
                "MA20": _sf(latest.get('MA20')),
                "MA60": _sf(latest.get('MA60')),
                "MACD_DIF": _sf(latest.get('MACD_DIF')),
                "MACD_DEA": _sf(latest.get('MACD_DEA')),
                "MACD柱": _sf(latest.get('MACD')),
                "RSI": rsi_val,
                "RSI6": rsi_val,
                "RSI14": rsi14_out,
                "BOLL上": _sf(latest.get('BOLL_UP')),
                "BOLL中": _sf(latest.get('BOLL_MID')),
                "BOLL下": _sf(latest.get('BOLL_DN')),
                "ATR": _sf(latest.get('ATR')),  # M5 fix 2026-09-03 (Nova audit r5): ATR computed in df since v3.x but never boxed - sizer & trailing-stop both read None
                "KDJ_K": _sf(latest.get('KDJ_K')),  # col verified 2026-09-04 L2128
                "KDJ_D": _sf(latest.get('KDJ_D')),  # L2129
                "KDJ_J": _sf(latest.get('KDJ_J')),  # L2130
                "OBV": _sf(latest.get('OBV')),  # L2135
                "WR": _sf(latest.get('WR')),  # L2141 willr range -100~0
                "CCI": _sf(latest.get('CCI'))   # L2144
            },
            "summary": {
                "MACD信号": macd_signal,
                "RSI状态": rsi_judge,
                "RSI口径": "Wilder6/Wilder14",
                "均线排列": _ma_align(latest),
            },
            "recent_3days": recent,
            **(
                {
                    "bars": [
                        {
                            "time": str(r.get('date', ''))[:10],
                            "open": _sf(r.get('open')),
                            "high": _sf(r.get('high')),
                            "low": _sf(r.get('low')),
                            "close": _sf(r.get('close')),
                            "volume": _sf(r.get('volume')),
                            "ma5": _sf(r.get('MA5')),
                            "ma20": _sf(r.get('MA20')),
                            "ma60": _sf(r.get('MA60')),
                            "boll_up": _sf(r.get('BOLL_UP')),
                            "boll_mid": _sf(r.get('BOLL_MID')),
                            "boll_dn": _sf(r.get('BOLL_DN')),
                        }
                        for _, r in df.iterrows()
                        if _sf(r.get('close')) is not None and str(r.get('date', ''))[:10]
                    ]
                }
                if include_bars else {}
            )
        }
    except Exception as e:
        return {"error": str(e)[:80]}


def get_stock_info(symbol):
    try:
        result = {}
        # Tushare daily_basic
        basic = _get_daily_basic(symbol)
        if basic:
            total_mv = basic.get('total_mv')
            circ_mv = basic.get('circ_mv')
            result.update({
                "股票简称": symbol,
                "PE(TTM)": round(basic.get('pe_ttm', 0) or 0, 1),
                "PB": round(basic.get('pb', 0) or 0, 2),
                "总市值(亿)": round(total_mv / 10000, 1) if total_mv else None,
                "流通市值(亿)": round(circ_mv / 10000, 1) if circ_mv else None,
                "换手率": round(basic.get('turnover_rate', 0) or 0, 2),
                "量比": round(basic.get('volume_ratio', 0) or 0, 2),
                "股息率": round(basic.get('dv_ratio', 0) or 0, 2),
                "数据日期": basic.get('trade_date', ''),
                "数据源": "Tushare"
            })
        # 新浪实时行情补充
        quote = _sina_realtime(symbol)
        if quote:
            result["股票简称"] = quote.get("名称", symbol)
            result["最新价"] = quote.get("最新价", 0)
            result["涨跌幅"] = quote.get("涨跌幅", 0)
            result["成交额"] = quote.get("成交额", 0)
        return result if result else {"error": f"未找到 {symbol}"}
    except Exception as e:
        return {"error": str(e)[:60]}


def _get_etf_flow(symbol):
    """ETF资金流向（AKShare fund_etf_spot_em实时快照）"""
    try:
        df = safe_request(ak.fund_etf_spot_em)
        if df is None or df.empty:
            return None
        row = df[df['代码'].astype(str) == str(symbol)]
        if row.empty:
            return None
        r = row.iloc[0]

        def _safe_float(val, divide=1):
            try:
                return round(float(val or 0) / divide, 2)
            except:
                return 0

        return {
            "symbol": symbol,
            "name": str(r.get('名称', symbol)),
            "latest_flow": {
                "日期": str(r.get('数据日期', ''))[:10],
                "主力净流入": _safe_float(r.get('主力净流入-净额'), 10000),
                "超大单净流入": _safe_float(r.get('超大单净流入-净额'), 10000),
                "大单净流入": _safe_float(r.get('大单净流入-净额'), 10000),
                "中单净流入": _safe_float(r.get('中单净流入-净额'), 10000),
                "小单净流入": _safe_float(r.get('小单净流入-净额'), 10000),
            },
            "recent_flow": [{
                "日期": str(r.get('数据日期', ''))[:10],
                "主力净流入": _safe_float(r.get('主力净流入-净额'), 10000),
                "超大单净流入": _safe_float(r.get('超大单净流入-净额'), 10000),
                "大单净流入": _safe_float(r.get('大单净流入-净额'), 10000),
                "中单净流入": _safe_float(r.get('中单净流入-净额'), 10000),
                "小单净流入": _safe_float(r.get('小单净流入-净额'), 10000),
            }],
            "summary": {
                "主力净流入万": _safe_float(r.get('主力净流入-净额'), 10000),
                "超大单净流入万": _safe_float(r.get('超大单净流入-净额'), 10000),
                "大单净流入万": _safe_float(r.get('大单净流入-净额'), 10000),
                "方向": "主力流入" if _safe_float(r.get('主力净流入-净额')) > 0 else "主力流出",
                "换手率": _safe_float(r.get('换手率')),
                "折价率": _safe_float(r.get('基金折价率')),
                "净份额(亿)": _safe_float(r.get('最新份额'), 100000000),
            },
            "_source": "AKShare(ETF现货)"
        }
    except Exception as e:
        log(f"ETF资金流向获取失败: {e}")
        return None


def get_capital_flow(symbol):
    """资金流向 — ETF走fund_etf_spot_em，个股走Tushare moneyflow"""
    # ETF代码检测：5开头(沪市ETF)或159开头(深市ETF)
    if symbol.startswith('5') or symbol.startswith('159'):
        etf_result = _get_etf_flow(symbol)
        if etf_result:
            return etf_result
        return {"error": f"ETF {symbol} 资金流向获取失败（fund_etf_spot_em无数据）"}
    try:
        ts_code = _ts_code(symbol)
        data = _tushare_api('moneyflow',
            {'ts_code': ts_code, 'limit': '5'},
            'ts_code,trade_date,buy_sm_amount,sell_sm_amount,buy_md_amount,sell_md_amount,buy_lg_amount,sell_lg_amount,buy_elg_amount,sell_elg_amount,net_mf_amount')
        if not data or not data.get('items'):
            log(f"Tushare moneyflow无数据({symbol})，尝试AKShare容灾")
            ak_result = _ak_capital_flow(symbol)
            if ak_result:
                return ak_result
            return {"error": f"未获取到 {symbol} 资金流向（Tushare+AKShare均无数据，ETF可能不覆盖）"}
        fields = data.get('fields', [])
        recent_flow = []
        required = ('buy_lg_amount', 'sell_lg_amount',
                    'buy_elg_amount', 'sell_elg_amount')
        import math
        from datetime import date
        seen_dates = set()
        amount_fields = (
            'buy_sm_amount', 'sell_sm_amount',
            'buy_md_amount', 'sell_md_amount',
            'buy_lg_amount', 'sell_lg_amount',
            'buy_elg_amount', 'sell_elg_amount', 'net_mf_amount')
        if (not isinstance(fields, list)
                or any(not isinstance(field, str) for field in fields)
                or len(set(fields)) != len(fields)
                or not {'ts_code', 'trade_date', *required}.issubset(fields)):
            return {"error": "资金流响应结构非法", "error_code": "invalid_flow_schema"}
        for item in data['items']:
            if not isinstance(item, (list, tuple)) or len(item) != len(fields):
                return {"error": "资金流行结构非法", "error_code": "invalid_flow_schema"}
            row = dict(zip(fields, item))
            raw_date = row.get('trade_date')
            if (row.get('ts_code') != ts_code
                    or not isinstance(raw_date, str)
                    or len(raw_date) != 8 or not raw_date.isascii()
                    or not raw_date.isdigit()):
                return {"error": "资金流标的或日期非法", "error_code": "invalid_flow_identity"}
            trade_day = datetime.strptime(raw_date, '%Y%m%d').date()
            if trade_day > date.today() or raw_date in seen_dates:
                return {"error": "资金流含未来或重复日期", "error_code": "invalid_flow_date"}
            seen_dates.add(raw_date)
            for field in amount_fields:
                value = row.get(field)
                if value is None:
                    continue
                if isinstance(value, bool):
                    return {"error": "资金流金额非法", "error_code": "invalid_flow_numeric"}
                number = float(value)
                if (not math.isfinite(number)
                        or (field != 'net_mf_amount' and number < 0)):
                    return {"error": "资金流金额非法", "error_code": "invalid_flow_numeric"}
                row[field] = number
            if any(row.get(k) is None for k in required):
                return {"error": "资金流大单/特大单字段缺失，不能计算策略资金指标",
                        "_source": "Tushare",
                        "flow_definition": "large_plus_extra_large_net"}
            trade_date = row.get('trade_date', '')
            formatted_date = f"{trade_date[:4]}-{trade_date[4:6]}-{trade_date[6:]}" if len(trade_date) == 8 else trade_date
            sm_net = round(float(row.get('buy_sm_amount', 0) or 0) - float(row.get('sell_sm_amount', 0) or 0), 2)
            md_net = round(float(row.get('buy_md_amount', 0) or 0) - float(row.get('sell_md_amount', 0) or 0), 2)
            lg_net = round(float(row.get('buy_lg_amount', 0) or 0) - float(row.get('sell_lg_amount', 0) or 0), 2)
            elg_net = round(float(row.get('buy_elg_amount', 0) or 0) - float(row.get('sell_elg_amount', 0) or 0), 2)
            # Strategy proxy, not identification of institutional investors.
            # Tushare net_mf_amount is a DISTINCT L2 active-order metric.
            main_net = round(lg_net + elg_net, 2)
            active_raw = row.get('net_mf_amount')
            active_net = (round(float(active_raw), 2)
                          if active_raw is not None else None)
            entry = {
                "日期": formatted_date,
                "主力净流入": main_net,
                "主动买卖净流入": active_net,
                "小单净流入": sm_net,
                "中单净流入": md_net,
                "大单净流入": lg_net,
                "超大单净流入": elg_net,
            }
            recent_flow.append(entry)
        recent_flow.sort(key=lambda r: str(r.get("日期", "")), reverse=True)
        latest = recent_flow[0] if recent_flow else {}
        return {
            "symbol": symbol,
            "_source": "Tushare",
            "flow_definition": "large_plus_extra_large_net",
            "flow_definition_version": 2,
            "flow_note": "主力为大单加特大单净额的策略代理；主动买卖净流入为上游L2指标，二者不可混用或视为机构身份",
            "latest_flow": latest,
            "recent_flow": recent_flow,
            "summary": {
                "主力净流入万": latest.get("主力净流入", 0),
                "超大单净流入万": latest.get("超大单净流入", 0),
                "大单净流入万": latest.get("大单净流入", 0),
                "方向": "主力流入" if latest.get("主力净流入", 0) > 0 else "主力流出"
            }
        }
    except Exception:
        return {"error": "资金流请求或数据校验失败",
                "error_code": "flow_transport_or_validation_failure"}


def _prefetch_sw_histories(industries):
    """Fetch the same SW2021 histories with at most six concurrent requests."""
    import math
    from concurrent.futures import ThreadPoolExecutor
    if (not isinstance(industries, list) or len(industries) != 31
            or any(not isinstance(item, (list, tuple)) or len(item) != 2
                   for item in industries)):
        raise ValueError("SW2021 industry universe incomplete")
    codes = [item[0] for item in industries]
    if (any(not isinstance(code, str) for code in codes)
            or len(set(codes)) != 31):
        raise ValueError("invalid industry identities")
    with ThreadPoolExecutor(max_workers=6) as executor:
        histories = list(executor.map(
            lambda code: _sw_hist(code, tail_n=22), codes))
    end_dates = set()
    today = datetime.now().strftime("%Y%m%d")
    for rows in histories:
        if not isinstance(rows, list) or len(rows) < 21:
            raise ValueError("industry history coverage incomplete")
        dates = []
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid industry row")
            day, close = row.get("date"), row.get("close")
            if not isinstance(day, str):
                raise ValueError("industry date missing")
            parsed = datetime.strptime(day, "%Y%m%d")
            if parsed.strftime("%Y%m%d") != day or day > today:
                raise ValueError("invalid industry date")
            if (isinstance(close, bool) or not isinstance(close, (int, float))
                    or not math.isfinite(close) or close <= 0):
                raise ValueError("invalid industry close")
            dates.append(day)
        if dates != sorted(set(dates)):
            raise ValueError("industry dates duplicate or unsorted")
        end_dates.add(dates[-1])
    if len(end_dates) != 1:
        raise ValueError("industry end dates do not align")
    # Internal holes are checked by session_matrix before any calculation.
    return histories


def get_sector_ranking():
    """Bound ranking IO in a disposable process; never leave a hung thread."""
    worker = (
        "import socket; socket.setdefaulttimeout(10); "
        "import json; import main as gl; "
        "result = gl._sector_ranking_unbounded(); "
        "print(json.dumps(result, ensure_ascii=False, allow_nan=False))")
    try:
        completed = subprocess.run(
            [sys.executable, "-B", "-c", worker],
            cwd=PLUGIN_DIR,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
            capture_output=True, text=True, encoding="utf-8",
            timeout=90)
        if completed.returncode != 0:
            raise ValueError("sector worker failed")
        result = json.loads(completed.stdout)
        if not isinstance(result, dict):
            raise ValueError("invalid sector worker response")
        if result.get("error"):
            raw_err = str(result.get("error"))
            if "行业列表" in raw_err or "板块排名获取失败（Tushare+AKShare" in raw_err or "universe" in raw_err:
                diag = "industry_list_unavailable"
            elif "coverage" in raw_err or "覆盖不完整" in raw_err or "insufficient" in raw_err:
                diag = "history_coverage_incomplete"
            elif "align" in raw_err:
                diag = "end_dates_unaligned"
            elif "calendar" in raw_err:
                diag = "calendar_unavailable"
            elif "前一交易日" in raw_err:
                diag = "previous_session_missing"
            else:
                diag = "source_error"
            return {
                "error": "行业排名数据源未返回可用结果",
                "error_code": "sector_source_unavailable",
                "diagnostic_reason": diag,
                "coverage_complete": False}
        return result
    except subprocess.TimeoutExpired:
        return {
            "error": "行业排名查询超过90秒，子进程已终止并回收；未返回排名",
            "error_code": "sector_ranking_timeout",
            "coverage_complete": False}
    except Exception:
        return {
            "error": "行业排名子进程或返回格式异常；未返回排名",
            "error_code": "sector_worker_failed",
            "coverage_complete": False}


def _sector_ranking_unbounded():
    """Industry ranking calculation; called only by the bounded worker."""
    try:
        # Step1: 拿31个申万一级行业
        ind_data = _tushare_api('index_classify',
            {'level': 'L1', 'src': 'SW2021'},
            'index_code,industry_name')
        if not ind_data or not ind_data.get('items'):
            log("Tushare申万行业列表获取失败，尝试AKShare容灾")
            ak_result = _ak_sector_ranking()
            if ak_result:
                return ak_result
            return {"error": "板块排名获取失败（Tushare+AKShare均无数据）"}
        
        industries = ind_data.get('items', [])
        
        # Consume exactly the histories that passed validation; fall back to local SW2021 composite when upstream fails or drops sessions.
        from sw_sessions import session_matrix
        source_mode = "akshare_sw_hist"
        data_source = "申万官网行情（AKShare）；行业名单：Tushare SW2021"
        upstream_sw_issue = None
        matrix = None
        try:
            histories = _prefetch_sw_histories(industries)
            if (not isinstance(histories, list) or len(histories) != len(industries)
                    or len(industries) != 31):
                upstream_sw_issue = "upstream_history_incomplete"
            else:
                matrix = session_matrix(industries, histories, _tushare_api)
                if matrix["period_coverage"]["1"] != 31:
                    upstream_sw_issue = "upstream_previous_session_missing"
        except Exception as sw_exc:
            upstream_sw_issue = type(sw_exc).__name__

        if upstream_sw_issue is not None and len(industries) == 31:
            try:
                from pathlib import Path
                from sw_composite import load_sw_members, build_sw_composite_histories
                _plugin_dir = Path(__file__).resolve().parent
                _members = load_sw_members(_plugin_dir, _tushare_api)
                _comp_histories = build_sw_composite_histories(
                    _plugin_dir / "market_data", industries, _members, tail_n=22
                )
                _comp_matrix = session_matrix(industries, _comp_histories, _tushare_api)
                if _comp_matrix["period_coverage"]["1"] == 31:
                    matrix = _comp_matrix
                    source_mode = "sw2021_constituent_composite"
                    data_source = "申万SW2021成分股等权合成指数（本地日线归档；行业/成分：Tushare SW2021）"
            except Exception as comp_exc:
                log(f"行业排名合成容灾失败: {type(comp_exc).__name__}")

        if matrix is None:
            if upstream_sw_issue == "upstream_history_incomplete":
                return {"error": "行业排名历史覆盖不完整", "mode": "unavailable"}
            return {"error": "行业排名缺少可用行情或前一交易日价格",
                    "mode": "unavailable", "coverage_complete": False}
        if matrix["period_coverage"]["1"] != 31:
            return {"error": "行业排名缺少前一交易日价格",
                    "mode": "unavailable", "coverage_complete": False}
        results = [
            {"板块名称": row["name"], "涨跌幅": round(row["pct_1d"], 2),
             "数据日期": matrix["data_as_of"]}
            for row in matrix["rows"]
        ]
        
        results.sort(key=lambda x: x["涨跌幅"], reverse=True)
        top3 = results[:3]
        bot3 = results[-3:]
        payload = {"涨幅前3": top3, "跌幅前3": bot3,
                "数据源": data_source,
                "source_mode": source_mode,
                "data_as_of": matrix["data_as_of"],
                "previous_session": matrix["basis_dates"]["1"],
                "calendar_verified": True,
                "coverage_complete": len(results) == 31,
                "coverage_scope": "one_session_return",
                "full_window_complete": matrix["coverage_complete"]}
        if upstream_sw_issue:
            payload["upstream_sw_issue"] = upstream_sw_issue
        return payload
    except Exception as e:
        return {"error": f"板块排名获取失败: {str(e)[:60]}"}
