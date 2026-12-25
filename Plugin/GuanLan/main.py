# -*- coding: utf-8 -*-
"""
观澜 Plugin A - A股数据引擎 (v5.3.0)
v5.3.0: 三端同权 9 页签工作台 + Pulse 脉冲盯盘 + 全内置日程 + 六路径退出实证 + 四级成长档案库 (2026-12-26)
v5.0.0: #41 GuanLan Terminal 独立只读可视化投研终端(127.0.0.1:6088/guanlan/) + 五层选股池全景 + 72ms本地行业轮动 (2026-12-13)
v4.8.1: #42 judgment_list官方读入口 + #43 双轨买卖(oversold_screen/target_crowding_review) + #40 index_realtime + 日报瘦身 (2026-12-10/11)
v4.8.0: 五刀模块化拆分 + 成交后联动(booking_followup) + 逐通道告警回执(alert_reserve/ack) + 卖出参考(sell_check) (2026-12-06)
v4.5: 决策层批量batch_screen+豁免查询exemption_check+settle_results日清 (2026-09-13/20, #27三方会审)
v4.3: 判断账本收割+风控四闸+四层漏斗+每日例行 (2026-09-06, #22)
v3.2: 市场温度计+月度复盘+ATR跟踪止损+ETF适配+filelock跨进程锁
v3.1: DataHub双源容灾+回测引擎+事件异动+舆情分析+压力测试+板块轮动
v2.x: 新浪源+Tushare API+异动扫描+自选股+持仓管理+选股框架
"""

class _LazyModule:
    """Defer heavy analytics imports until first attribute access."""
    __slots__ = ("_module_name", "_global_name", "_loaded")

    def __init__(self, module_name, global_name):
        self._module_name = module_name
        self._global_name = global_name
        self._loaded = None

    def _load(self):
        mod = self._loaded
        if mod is None:
            import importlib
            mod = importlib.import_module(self._module_name)
            self._loaded = mod
            globals()[self._global_name] = mod
        return mod

    def __getattr__(self, name):
        return getattr(self._load(), name)


_PTA_AVAILABLE = None
ta = _LazyModule("pandas_ta", "ta")

import sys
import json
import time
import os
import traceback
import subprocess
from datetime import datetime, timedelta
from filelock import FileLock
from gl_config import read_fee_config, read_tushare_token
import real_ledger as _real_ledger
from ledger_batch import CommittedOutcomeError
from functools import wraps

ak = _LazyModule("akshare", "ak")
pd = _LazyModule("pandas", "pd")
np = _LazyModule("numpy", "np")

sys.stdout.reconfigure(encoding='utf-8')

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_LOCK = FileLock(os.path.join(PLUGIN_DIR, "guanlan.lock"))

def synchronized_data(func):
    """跨进程文件锁装饰器：防止并发调用导致的JSON读写竞态"""
    @wraps(func)
    def wrapper(*args, **kwargs):
        with DATA_LOCK:
            return func(*args, **kwargs)
    return wrapper

WATCHLIST_PATH = os.path.join(PLUGIN_DIR, "watchlist.json")
POSITIONS_PATH = os.path.join(PLUGIN_DIR, "positions.json")
TRADES_PATH = os.path.join(PLUGIN_DIR, "trades.json")
ACCOUNT_PATH = os.path.join(PLUGIN_DIR, "account.json")

def real_ledger_transaction(func):
    """Guard real booking reads/writes; nested operations share one batch."""
    @wraps(func)
    def wrapper(*args, **kwargs):
        import inspect
        import request_receipts as receipts
        try:
            request_id, digest = None, None
            if func.__name__ in ("position_add", "position_close", "position_increase", "position_update"):
                bound = inspect.signature(func).bind(*args, **kwargs)
                bound.apply_defaults()
                arguments = dict(bound.arguments)
                request_id = receipts.request_key(
                    arguments.pop("request_id", None))
                if request_id is not None:
                    for field in ("judgment_id", "exit_intent"):
                        if arguments.get(field) is None:
                            arguments.pop(field, None)
                    digest = receipts.fingerprint(func.__name__, arguments)
            with _real_ledger.access(
                    (POSITIONS_PATH, TRADES_PATH, ACCOUNT_PATH), DATA_LOCK):
                if request_id is not None:
                    previous = receipts.lookup(
                        _real_ledger.read_json(ACCOUNT_PATH, {}),
                        request_id, digest)
                    if previous is not None:
                        return previous
                if (func.__name__ in ("position_add", "position_close", "position_increase")
                        or (func.__name__ == "position_update" and request_id is not None)):
                    batch = _real_ledger.current_batch()
                    if batch.read_bytes(os.path.basename(ACCOUNT_PATH)) is None:
                        return {
                            "status": "error",
                            "error_code": "booking_account_missing",
                            "message": "账户文件缺失；请先核对并设置本金及实际可用资金，未登记买卖"}
                result = func(*args, **kwargs)
                if isinstance(result, dict) and result.get("status") == "error":
                    batch = _real_ledger.current_batch()
                    if batch.changes:
                        raise ValueError("real operation failed after staging")
                elif request_id is not None:
                    if not isinstance(result, dict):
                        raise ValueError("booking result must be an object")
                    account = receipts.record(
                        _real_ledger.read_json(ACCOUNT_PATH, {}),
                        request_id, digest, result)
                    _real_ledger.write_json(ACCOUNT_PATH, account)
                return result
        except receipts.ReceiptConflict:
            return {
                "status": "error", "error_code": "request_id_conflict",
                "retry_safe": False,
                "message": "request_id已用于不同记账请求；本次未执行",
            }
        except CommittedOutcomeError:
            return {
                "status": "committed_needs_reconciliation",
                "committed": True, "retry_safe": False,
                "message": "真实盘账本已提交但回执或清理异常；禁止直接重试",
            }
    return wrapper


def _booking_request_id(params, cmd):
    """Resolve only the idempotency key, never copy raw command metadata."""
    import request_receipts as receipts
    left = params.get("request_id")
    right = cmd.get("request_id")
    if left is not None and right is not None and left != right:
        raise receipts.ReceiptError("request_id fields disagree")
    return receipts.request_key(left if left is not None else right)

def log(msg):
    print(f"[GuanLan] {msg}", file=sys.stderr, flush=True)


def safe_request(func, *args, retries=1, delay=0.5, **kwargs):
    for attempt in range(retries + 1):
        try:
            time.sleep(0.5)
            result = func(*args, **kwargs)
            return result
        except Exception as e:
            if attempt < retries:
                log(f"重试{attempt+1}: {e}")
                time.sleep(delay)
            else:
                raise e


# ========== 数据源适配层：新浪 / 腾讯 / Tushare / AKShare (已拆出至 gl_datahub.py，按需懒加载) ==========

import requests as _req

TUSHARE_TOKEN = read_tushare_token()


def _sina_prefix(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh._sina_prefix(symbol)


def _sina_realtime(symbol, *, with_depth=False):
    import gl_datahub as _gl_dh
    return _gl_dh._sina_realtime(symbol, with_depth=with_depth)


def _sina_batch_quotes(symbols):
    import gl_datahub as _gl_dh
    return _gl_dh._sina_batch_quotes(symbols)


def _tencent_batch_quotes(symbols):
    import gl_datahub as _gl_dh
    return _gl_dh._tencent_batch_quotes(symbols)


def index_realtime(indices=None, *, now=None):
    """盘中大盘实时读数（转发至 gl_datahub.index_realtime，纯 requests 零重型依赖）。"""
    import gl_datahub as _gl_dh
    return _gl_dh.index_realtime(indices, now=now)


def _sina_kline(symbol, datalen=120):
    import gl_datahub as _gl_dh
    return _gl_dh._sina_kline(symbol, datalen=datalen)


def _get_spot_data():
    import gl_datahub as _gl_dh
    return _gl_dh._get_spot_data()


def _tushare_api(api_name, params, fields=''):
    import gl_datahub as _gl_dh
    return _gl_dh._tushare_api(api_name, params, fields=fields)


def _ts_code(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh._ts_code(symbol)


def _get_daily_basic(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh._get_daily_basic(symbol)


def _get_valuation_percentile(symbol, years=5):
    import gl_datahub as _gl_dh
    return _gl_dh._get_valuation_percentile(symbol, years=years)


def _ak_daily_basic(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh._ak_daily_basic(symbol)


def _ak_capital_flow(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh._ak_capital_flow(symbol)


def _sw_hist(code_si, tail_n=2):
    import gl_datahub as _gl_dh
    return _gl_dh._sw_hist(code_si, tail_n=tail_n)


def _ak_sector_ranking():
    import gl_datahub as _gl_dh
    return _gl_dh._ak_sector_ranking()


def _ak_index_daily(ts_code='000300.SH', limit=1):
    import gl_datahub as _gl_dh
    return _gl_dh._ak_index_daily(ts_code=ts_code, limit=limit)


def _ak_lhb_detail(symbol, days=5):
    import gl_datahub as _gl_dh
    return _gl_dh._ak_lhb_detail(symbol, days=days)


def _ak_block_trade(symbol, days=5):
    import gl_datahub as _gl_dh
    return _gl_dh._ak_block_trade(symbol, days=days)


def _ak_share_unlock():
    import gl_datahub as _gl_dh
    return _gl_dh._ak_share_unlock()


def _ak_earnings_forecast(date=None):
    import gl_datahub as _gl_dh
    return _gl_dh._ak_earnings_forecast(date=date)


def scan_events(symbols=None, days=5):
    """事件型异动扫描 - 4类检测（转发至 gl_datahub.scan_events）。"""
    import gl_datahub as _gl_dh
    return _gl_dh.scan_events(symbols=symbols, days=days)



# ========== 舆情 / 压力测试 / 板块轮动 / 市场温度计 / 月度复盘 (已拆出至 gl_analytics.py，按需懒加载) ==========

def _ak_sentiment_detail(symbol):
    import gl_analytics as _ga
    return _ga._ak_sentiment_detail(symbol)


def _ak_sentiment_market_rank():
    import gl_analytics as _ga
    return _ga._ak_sentiment_market_rank()


def sentiment_scan(symbol=None, symbols=None):
    import gl_analytics as _ga
    return _ga.sentiment_scan(symbol=symbol, symbols=symbols)


def _get_sector_betas():
    import gl_analytics as _ga
    return _ga._get_sector_betas()


def _real_sector(symbol):
    import gl_analytics as _ga
    return _ga._real_sector(symbol)


def _guess_sector(symbol):
    import gl_analytics as _ga
    return _ga._guess_sector(symbol)


def stress_test(scenario='crash_2015', drop_pct=None, custom_drop=None):
    import gl_analytics as _ga
    return _ga.stress_test(scenario=scenario, drop_pct=drop_pct, custom_drop=custom_drop)


def sector_rotation():
    import gl_analytics as _ga
    return _ga.sector_rotation()


def market_temperature():
    import gl_analytics as _ga
    return _ga.market_temperature()


def trade_stats_monthly():
    import gl_analytics as _ga
    return _ga.trade_stats_monthly()


# ========== 自选股管理 ==========

def read_watchlist():
    if not os.path.exists(WATCHLIST_PATH):
        return []
    try:
        with open(WATCHLIST_PATH, 'r', encoding='utf-8') as f:
            data = json.load(f)
            return data.get("stocks", [])
    except Exception:
        return []


def save_watchlist(stocks):
    data = {
        "updated": datetime.now().strftime("%Y-%m-%d"),
        "stocks": stocks
    }
    with open(WATCHLIST_PATH, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


@synchronized_data
def watchlist_add(code, name=""):
    stocks = read_watchlist()
    for s in stocks:
        if s["code"] == code:
            return {"status": "exists", "message": f"{code}已在自选股中"}
    if not name or name == code:
        name = _get_name(code) or code  # 主动获取真名，失败则用代码兜底
    stocks.append({
        "code": code,
        "name": name,
        "added": datetime.now().strftime("%Y-%m-%d")
    })
    save_watchlist(stocks)
    return {"status": "added", "message": f"已添加 {name}({code})"}


@synchronized_data
def watchlist_remove(code):
    stocks = read_watchlist()
    new_stocks = [s for s in stocks if s["code"] != code]
    if len(new_stocks) == len(stocks):
        return {"status": "not_found", "message": f"{code}不在自选股中"}
    removed_name = next((s["name"] for s in stocks if s["code"] == code), code)
    save_watchlist(new_stocks)
    return {"status": "removed", "message": f"已移除 {removed_name}({code})"}


@synchronized_data
def watchlist_show():
    stocks = read_watchlist()
    # 自动修复乱码名称
    changed = False
    for s in stocks:
        # 修复：名称含?或等于代码时，自动从新浪获取真名
        current_name = str(s.get('name', ''))
        if '?' in current_name or current_name == s.get('code', ''):
            new_name = _get_name(s['code'])
            if new_name and '?' not in new_name:
                s['name'] = new_name
                changed = True
    if changed:
        save_watchlist(stocks)
    return {"count": len(stocks), "stocks": stocks}


# ========== 持仓监控管理 ==========

@real_ledger_transaction
def read_positions():
    try:
        if _real_ledger.current_batch() is not None:
            data = _real_ledger.read_json(POSITIONS_PATH, {"positions": []})
        else:
            if not os.path.exists(POSITIONS_PATH):
                return []
            with open(POSITIONS_PATH, 'r', encoding='utf-8') as f:
                data = json.load(f)
        if not isinstance(data, dict) or not isinstance(data.get("positions"), list):
            raise ValueError("positions must be an explicit list")
        import math
        for row in data["positions"]:
            if (not isinstance(row, dict)
                    or not isinstance(row.get("symbol"), str)
                    or not row["symbol"]
                    or row.get("status") not in ("active", "closed")):
                raise ValueError("invalid position identity or status")
            if row["status"] != "active":
                continue
            quantity, cost = row.get("shares"), row.get("cost")
            if (isinstance(quantity, bool) or not isinstance(quantity, int)
                    or quantity <= 0):
                raise ValueError("active position requires positive integer shares")
            if (isinstance(cost, bool) or not isinstance(cost, (int, float))
                    or not math.isfinite(cost) or cost <= 0):
                raise ValueError("active position requires finite positive cost")
            for field in ("stop_loss", "target", "atr_stop_loss", "hwm"):
                if field not in row:
                    continue
                value = row[field]
                # Unknown planned exit levels are facts, not zero-risk approval.
                # Consumers must disclose missing coverage; the risk gate
                # rejects new proposals when existing stop exposure is unknown.
                if field in ("stop_loss", "target") and value is None:
                    continue
                if (isinstance(value, bool) or not isinstance(value, (int, float))
                        or not math.isfinite(value) or value < 0):
                    raise ValueError("invalid position risk field")
        return data["positions"]
    except Exception as exc:
        raise ValueError("real positions unreadable; refusing operation") from exc


@real_ledger_transaction
def save_positions(positions):
    data = {
        "updated": datetime.now().strftime("%Y-%m-%d"),
        "positions": positions
    }
    if _real_ledger.current_batch() is not None:
        _real_ledger.write_json(POSITIONS_PATH, data)
        return
    with open(POSITIONS_PATH, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)



# ========== 交易记录管理 ==========

@real_ledger_transaction
def read_trades():
    try:
        if _real_ledger.current_batch() is not None:
            data = _real_ledger.read_json(TRADES_PATH, [])
        else:
            if not os.path.exists(TRADES_PATH):
                return []
            with open(TRADES_PATH, 'r', encoding='utf-8') as f:
                data = json.load(f)
        if not isinstance(data, list) or any(
                not isinstance(row, dict) for row in data):
            raise ValueError("trades must be a list of objects")
        import math
        for row in data:
            if row.get("action") not in ("buy", "sell"):
                continue
            if not isinstance(row.get("symbol"), str) or not row["symbol"]:
                raise ValueError("trade symbol required")
            trade_date = row.get("date")
            if not isinstance(trade_date, str):
                raise ValueError("trade date required")
            if datetime.strptime(trade_date, "%Y-%m-%d").strftime("%Y-%m-%d") != trade_date:
                raise ValueError("invalid trade date")
            quantity = row.get("shares")
            if (isinstance(quantity, bool) or not isinstance(quantity, int)
                    or quantity <= 0):
                raise ValueError("invalid trade quantity")
            for field in ("price", "pnl") if row["action"] == "sell" else ("price",):
                value = row.get(field)
                if (isinstance(value, bool) or not isinstance(value, (int, float))
                        or not math.isfinite(value)
                        or (field == "price" and value <= 0)):
                    raise ValueError("invalid trade numeric field")
        return data
    except Exception as exc:
        raise ValueError("real trades unreadable; refusing operation") from exc


@real_ledger_transaction
def save_trades(trades):
    if _real_ledger.current_batch() is not None:
        _real_ledger.write_json(TRADES_PATH, trades)
        return
    with open(TRADES_PATH, 'w', encoding='utf-8') as f:
        json.dump(trades, f, ensure_ascii=False, indent=2)

@real_ledger_transaction
def read_account():
    """读取指定账户；损坏时拒绝操作，禁止回退其他账户路径。"""
    missing = {"total_capital": 0, "available_cash": 0, "updated": ""}
    try:
        if _real_ledger.current_batch() is not None:
            data = _real_ledger.read_json(ACCOUNT_PATH, missing)
        else:
            if not os.path.exists(ACCOUNT_PATH):
                return missing
            with open(ACCOUNT_PATH, 'r', encoding='utf-8') as f:
                data = json.load(f)
        if not isinstance(data, dict) or any(
                key not in data for key in ("total_capital", "available_cash")):
            raise ValueError("account requires explicit capital and cash")
        import math
        for key in ("total_capital", "available_cash"):
            value = data[key]
            if (isinstance(value, bool) or not isinstance(value, (int, float))
                    or not math.isfinite(value)):
                raise ValueError("account amount must be a finite number")
        if data["total_capital"] < 0:
            raise ValueError("account capital cannot be negative")
        if ("_booking_receipts_v1" in data
                and not isinstance(data["_booking_receipts_v1"], dict)):
            raise ValueError("account receipt ledger invalid")
        return data
    except Exception as exc:
        raise ValueError("real account unreadable; refusing operation") from exc


@real_ledger_transaction
def save_account(data):
    # A missing destination directory must fail, never redirect another ledger.
    if _real_ledger.current_batch() is not None:
        _real_ledger.write_json(ACCOUNT_PATH, data)
        return
    with open(ACCOUNT_PATH, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


@real_ledger_transaction
@synchronized_data
def account_set(total_capital, available_cash=None):
    """设置账户总资金和可用资金"""
    import math
    try:
        if isinstance(total_capital, bool) or isinstance(available_cash, bool):
            raise ValueError("boolean account input")
        total_capital = float(total_capital)
        if not math.isfinite(total_capital) or total_capital < 0:
            raise ValueError("invalid capital")
        if available_cash is not None:
            available_cash = float(available_cash)
            if not math.isfinite(available_cash):
                raise ValueError("invalid cash")
    except (ValueError, TypeError, OverflowError):
        return {"status": "error", "message": "本金须为有限非负数，可用资金须为有限数值"}
    acct = read_account()
    old_capital = acct.get("total_capital", 0)
    if available_cash is None and old_capital == 0:
        if (any(p.get("status") == "active" for p in read_positions())
                or any(t.get("action") in ("buy", "sell") for t in read_trades())):
            return {
                "status": "error", "error_code": "explicit_cash_required",
                "message": "已有持仓或成交记录；首次设置本金须显式提供实际available_cash，不自动推算"}
    acct["total_capital"] = float(total_capital)
    if available_cash is not None:
        acct["available_cash"] = float(available_cash)
    elif old_capital == 0:
        acct["available_cash"] = float(total_capital)
    acct["updated"] = datetime.now().strftime("%Y-%m-%d")
    save_account(acct)
    return {"status": "set", "total_capital": acct["total_capital"], "available_cash": acct["available_cash"]}




def _get_name(symbol):
    """从新浪行情获取股票名称（解决中文乱码问题）。
    注意：失败时返回空字符串''，不要返回symbol本身，否则上层无法判断是否真的修复了。
    """
    try:
        q = _sina_realtime(symbol)
        if q and q.get("名称"):
            return q["名称"]
    except Exception:
        pass
    return ''


# ===================== 22c Risk Stack =====================
# added 2026-09-03 | design 瑶序 | params: 2026-08-27 调研 (瑶序 生存体系 + Nova 测量有效性)
# fail-safe: config file is override layer, embedded defaults are the floor.
_RISK_DEFAULTS = {
    "single_trade_risk_pct": 0.02,
    "daily_circuit_breaker_pct": 0.03,
    "monthly_risk_cap_pct": 0.06,
    "consecutive_loss_halt": 3,
    "min_lot_threshold": 0.5,
    "bear_policy": "stop_new",
}

def _load_risk_config():
    """Merge override file onto embedded defaults. Missing/corrupt file -> defaults (gate never silently off)."""
    import math
    cfg = dict(_RISK_DEFAULTS)
    try:
        with open(os.path.join(PLUGIN_DIR, "risk_config.json"), encoding="utf-8") as _rf:
            _override = json.load(_rf)
        if isinstance(_override, dict):
            for _k, _v in _override.items():
                if not str(_k).startswith("_") and _k in cfg:
                    if _k == "bear_policy":
                        if isinstance(_v, str) and _v in ("stop_new", "proof_all_3"):
                            cfg[_k] = _v
                        else:
                            sys.stderr.write("[risk_config] REJECT bear_policy (need 'stop_new' or 'proof_all_3') - default kept\n")
                        continue
                    # Reject malformed values before any threshold arithmetic.
                    if (isinstance(_v, bool) or not isinstance(_v, (int, float))
                            or not math.isfinite(_v)):
                        sys.stderr.write("[risk_config] invalid numeric field: " + _k + "; default kept\n")
                        continue
                    if _k == "monthly_risk_cap_pct" and not 0 < _v <= 1:
                        sys.stderr.write("[risk_config] invalid monthly risk cap; default kept\n")
                        continue
                    # 22c C-fix: config must be sane, not just present.
                    if _k in ("single_trade_risk_pct", "daily_circuit_breaker_pct"):
                        if not (isinstance(_v, (int, float)) and not isinstance(_v, bool) and 0 < float(_v) <= 0.1):
                            sys.stderr.write(f"[risk_config] REJECT {_k} outside (0, 0.1] - default kept\n")
                            continue
                        if float(_v) > 0.03:
                            sys.stderr.write(f"[risk_config] NOTE {_k}={_v} above recommended 2-3% band - risk loosening is a behavior event, logged\n")
                    elif _k == "consecutive_loss_halt":
                        if not (isinstance(_v, int) and not isinstance(_v, bool) and _v >= 1):
                            sys.stderr.write(f"[risk_config] REJECT {_k} (need int>=1) - default kept\n")
                            continue
                    elif _k == "min_lot_threshold":
                        if not (isinstance(_v, (int, float)) and not isinstance(_v, bool) and 0 < float(_v) <= 1):
                            sys.stderr.write(f"[risk_config] REJECT {_k} outside (0, 1] - default kept\n")
                            continue
                    cfg[_k] = _v
    except Exception:
        pass  # fail-safe: defaults hold
    return cfg

def _mk_ex_proof_override(ov):
    return {"proofs": {"p1_sector_shelter": "overridden",
                       "p2_independence": "overridden",
                       "p3_flow_continuity": "overridden"},
            "authority": f"人工终裁override by {ov.get('override_by','?')}: {ov.get('override_reason','')[:80]}"}

def _planned_buy_costs(symbol, entry, shares, stop, *, buy_fee=None, basis_total=None):
    """Return exact planned debit and stop loss using the existing fee engine.

    A supplied buy_fee replaces the estimate; pass zero only when the basis
    passed as entry already includes the buy fees.
    """
    from decimal import Decimal

    def amount(value):
        if isinstance(value, bool):
            raise ValueError("boolean fee or price")
        number = Decimal(str(value))
        if not number.is_finite() or number < 0:
            raise ValueError("invalid fee or price")
        return number

    if type(shares) is not int or shares <= 0:
        raise ValueError("positive integer shares required")
    if buy_fee is None:
        buy_fee = _calc_fees(symbol, entry, shares, "buy")["total_fee"]
    sell_fee = amount(_calc_fees(symbol, stop, shares, "sell")["total_fee"])
    buy_fee = amount(buy_fee)
    if basis_total is not None:
        debit = amount(basis_total)
        if debit <= 0 or buy_fee != 0:
            raise ValueError("invalid fee-inclusive aggregate basis")
    else:
        debit = amount(entry) * shares + buy_fee
    risk = max(Decimal(0), debit - amount(stop) * shares + sell_fee)
    return debit, risk, buy_fee, sell_fee


def _risk_gate_check(symbol, entry, shares, stop_loss, cfg, override=None,
                     ledger=None, *, buy_fee=None, basis_total=None):
    """Pre-trade gate. Returns rejection dict (with full calculation for diary citation) or None to pass.
    ledger=None -> real账本原路径(行为不变); 注入态必须全键携带 trades/capital/positions(cleared_until可选默认""),
    缺键=契约错误显式拒单(宁拒勿默)——Nova P1判例: 键缺失≠值为零; 补默认会静默美化(positions缺→敞口0放行月度闸),
    与capital缺→拒单可见不对称, 故统一缺键即拒 (洛书升级 2026-10-14).
    capital=0(耗尽)是合法状态拒单可见; 注入判断一律is not None——or会静默穿透回real (洛书 2026-10-14).
    Rule6市场闸不参数化: 市场状态是环境非账本属性 (瑶序裁决2026-10-14)."""
    if ledger is not None:
        _missing = [k for k in ("trades", "capital", "positions") if k not in ledger]
        if _missing:
            return {"status": "error", "gate": "ledger_contract",
                    "message": f"ledger注入契约错误: 缺键{_missing}. 注入态必须全键携带(trades/capital/positions, cleared_until可选), 宁拒勿默 (P1 2026-10-14)",
                    "calc": {"missing_keys": _missing}}
        _lg = ledger
    else:
        _lg = {}
    # Rule 1: stop_loss must be a valid number below entry
    try:
        _stop = float(stop_loss)
        _valid_stop = 0 < _stop < entry
    except (TypeError, ValueError):
        _valid_stop = False
    if not _valid_stop:
        return {"status": "rejected", "gate": "pre_trade_risk",
                "message": f"拒单: 无有效止损位 (stop_loss={stop_loss}). 止损是风险预算的分母, 无止损不开仓.",
                "calc": {"symbol": symbol, "entry": entry, "shares": shares, "stop_loss": stop_loss}}
    # Rule 6 (V4.2.1): market regime - 大盘状态系数闸 (翔批 2026-09-10)
    _ov = override or {}
    # Only the confirmed-fill adapter supplies the internal assessment marker.
    # No approval is ever returned from this branch.
    _offline_fill = (
        ledger is not None
        and _ov.get("_assessment_only") is True
        and _ov.get("override_market") is True
        and _ov.get("override_by") == "fill_assessment"
        and _ov.get("override_reason") == "skip_network_market_gate"
    )
    _bear_policy = cfg.get("bear_policy", "stop_new") if isinstance(cfg, dict) else "stop_new"
    if _offline_fill:
        _mf, _mk_trend, _mk_ex = None, None, None
    elif _ov.get("override_market"):
        _mf, _mk_trend, _mk_ex = (
            0.5, "空头排列(人工override)", _mk_ex_proof_override(_ov))
    else:
        _mf, _mk_trend, _mk_ex = _market_factor(symbol, full_check=True, bear_policy=_bear_policy)
    if _mf is None and not _offline_fill:
        if _mk_trend in ("空头排列", "bear"):
            if _bear_policy == "stop_new":
                _mk_msg = "拒单: 大盘空头排列且当前 bear_policy=stop_new（趋势轨默认严停新仓）。左侧机会请走独立轨研究；如需人工override: params带override_market/override_budget(视越闸类型)+override_by+override_reason."
            else:
                _mk_msg = "拒单: 大盘空头排列且未过豁免三证明(板块庇护/个股独立/资金续流). 弱市建仓需交三份证明. 如需人工override: params带override_market/override_budget(视越闸类型)+override_by+override_reason."
            return {"status": "rejected", "gate": "market_regime",
                    "message": _mk_msg,
                    "calc": {"trend": _mk_trend, "bear_policy": _bear_policy,
                             "exemption": _mk_ex.get("proofs", {}) if _mk_ex else {},
                             "authority": "risk_config.bear_policy 单一权威源 (Batch 14: stop_new | proof_all_3)"}}
        return {"status": "rejected", "gate": "market_regime_unavailable",
                "message": "拒单: 大盘行情或趋势不可用，无法确认市场风险系数；缺证不放行新仓。如需人工override: params带override_market+override_by+override_reason.",
                "calc": {"trend": _mk_trend,
                         "error": _mk_ex.get("error") if isinstance(_mk_ex, dict) else "market_regime_unavailable",
                         "authority": "GL-R01/GL-P03 缺证不放行"}}
    # Rule 3 (gate-2): consecutive-loss halt - 连亏停手, 冷静期只平不建
    # 只平不建语义由接线自动满足: 闸仅挂 position_add, position_close 不过闸
    _streak = (_consecutive_loss_count() if ledger is None
               else _consecutive_loss_count(_lg["trades"], _lg.get("cleared_until", "")))
    _halt_line = int(cfg.get("consecutive_loss_halt", 3))
    if _streak >= _halt_line:
        return {"status": "rejected", "gate": "pre_trade_risk",
                "message": f"拒单: 连亏停手冷静期 - 已连亏{_streak}笔 ≥ 上限{_halt_line}笔. 只平不建(position_close可用). 解除双路径: 盈利平仓自动清零 或 复盘后人工解除(risk_halt_reset, 需evidence).",
                "calc": {"consecutive_losses": _streak, "halt_line": _halt_line,
                         "authority": "行业共识2-3次 + Barber & Odean 2000 (第3次连亏后决策降级)",
                         "note": "仅已实现亏损计数, 浮亏不计 (口径: 观澜 2026-09-03裁定)"}}
    # Rule 4 (gate-2): daily circuit breaker - 日熔断, 次日自愈无需解除
    # 分母用当前total_capital (精确版需当日开盘快照, 过度设计; 误差=当日盈亏量级, 已披露)
    _today_loss = _today_realized_loss(_lg["trades"] if ledger is not None else None)
    if _today_loss < 0:
        _day_cap = _lg["capital"] if ledger is not None else read_account().get("total_capital", 0)
        _day_limit = round(cfg["daily_circuit_breaker_pct"] * _day_cap, 2)
        if abs(_today_loss) >= _day_limit:
            return {"status": "rejected", "gate": "pre_trade_risk",
                    "message": f"拒单: 日熔断 - 今日已实现亏损 {abs(_today_loss):.2f}元 ≥ 限额 {_day_limit:.2f}元 ({cfg['daily_circuit_breaker_pct']:.1%}×{_day_cap:.2f}). 明日自动解除.",
                    "calc": {"today_realized_loss": round(_today_loss, 2), "daily_limit": _day_limit,
                             "authority": "Prop Trading 行业准入 3-5% 取下沿",
                             "note": "收盘结算口径浮亏不计(偏松版), 补救=日报浮亏提示行(提醒制)"}}

    # Rule 2: risk budget
    _capital = _lg["capital"] if ledger is not None else read_account().get("total_capital", 0)
    if _capital <= 0:
        return {"status": "rejected", "gate": "pre_trade_risk",
                "message": "拒单: 账户总资本未知或为0, 无法计算风险预算. 先用 account_set 校准.",
                "calc": {"total_capital": _capital}}
    from decimal import Decimal, InvalidOperation
    try:
        _, _risk_exact, _buy_fee, _sell_fee = _planned_buy_costs(
            symbol, entry, shares, _stop, buy_fee=buy_fee,
            **({"basis_total": basis_total} if basis_total is not None else {}))
    except (ValueError, TypeError, OverflowError, InvalidOperation, KeyError):
        return {"status": "rejected", "gate": "fee_estimate_unavailable",
                "message": "无法确认含费计划止损风险；未批准新仓。"}
    _risk_amt = float(_risk_exact)
    _base_budget = cfg["single_trade_risk_pct"] * _capital
    _limit = None if _offline_fill else round(_base_budget * _mf, 2)
    if (not _offline_fill and _risk_exact > Decimal(str(_limit))
            and not _ov.get("override_budget")):
        return {"status": "rejected", "gate": "pre_trade_risk",
                "message": f"拒单: 单笔风险 {_risk_amt:.2f} 元 > 限额 {_limit:.2f} 元 (基准{cfg['single_trade_risk_pct']:.1%}×市场系数{_mf:.2f}×{_capital:.2f}——空头时收紧, L1598文案修复Nova r11)",
                "calc": {"symbol": symbol, "entry": entry, "stop_loss": _stop, "shares": shares,
                         "risk_amount": round(_risk_amt, 2), "risk_limit": _limit,
                         "buy_fee_added": float(_buy_fee),
                         "estimated_stop_sell_fee": float(_sell_fee),
                         "risk_pct_of_capital": round(_risk_amt / _capital, 4),
                         "rule": "single_trade_risk 2% floor"}}

    # Rule 5 (V4.1 2026-09-08): monthly risk cap - 月度风险总闸 (2/6法则下半句)
    # 活跃敞口 + 本单风险 <= 6%：止损卖出净回款足以覆盖含费成本时，敞口才归零。
    _month_cap = round(cfg.get("monthly_risk_cap_pct", 0.06) * _capital, 2)
    # P3统一契约: 注入态positions同样在函数内过滤active——调用方传全量不背锅 (Nova 2026-10-14)
    _active_ps = ([p for p in _lg["positions"] if p.get('status') == 'active'] if ledger is not None
                  else [p for p in read_positions() if p.get('status') == 'active'])
    import math
    _open_risk = Decimal(0)
    _unknown_positions = []
    _plan_monitoring_on = (
        ledger is None
        and os.environ.get("GUANLAN_EXIT_PLAN_MONITOR_ENABLED") == "1"
    )
    _plan_source = None
    _plan_as_of = None
    if _plan_monitoring_on:
        from alert_cooldowns import alert_now
        from exit_plan_monitor import monitoring_basis, read_plan_source
        _plan_source = read_plan_source(PLUGIN_DIR, "real")
        _plan_as_of = alert_now()
    for p in _active_ps:
        _stop_existing = p.get("stop_loss")
        if _plan_monitoring_on:
            _basis = monitoring_basis(p, _plan_source, domain="real", as_of=_plan_as_of)
            if _basis["status"] == "effective_plan":
                _stop_existing = _basis["stop_loss"]
            elif _basis["status"] == "unavailable":
                _unknown_positions.append(p.get("symbol"))
                continue
        _cost, _qty = p.get("cost"), p.get("shares")
        _prices_valid = all(
            not isinstance(value, bool)
            and isinstance(value, (int, float))
            and math.isfinite(value) and value > 0
            for value in (_cost, _stop_existing))
        _quantity_valid = (
            not isinstance(_qty, bool) and isinstance(_qty, int) and _qty > 0)
        if not _prices_valid or not _quantity_valid:
            _unknown_positions.append(p.get("symbol"))
            continue
        try:
            from booking_core import position_basis
            basis_args = {}
            if "cost_basis_cents" in p or "basis_source" in p:
                basis_args["basis_total"] = position_basis(p)
            _, _position_risk, _, _ = _planned_buy_costs(
                p["symbol"], _cost, _qty, _stop_existing, buy_fee=0,
                **basis_args)
            _open_risk += _position_risk
        except (ValueError, TypeError, OverflowError, InvalidOperation, KeyError):
            _unknown_positions.append(p.get("symbol"))
    if _unknown_positions:
        return {
            "status": "rejected", "gate": "open_risk_unknown",
            "message": "活跃持仓风险参数缺失或非法，无法完整核算计划止损敞口；暂停批准新仓，不将未知风险视为零。",
            "calc": {"risk_complete": False,
                     "unknown_positions": _unknown_positions,
                     "open_risk": None}}
    _total_exact = _open_risk + _risk_exact
    _open_risk, _total_risk = float(_open_risk), float(_total_exact)
    if _total_exact > Decimal(str(_month_cap)):
        return {"status": "rejected", "gate": "pre_trade_risk",
                "message": f"拒单: 月度风险总闸 - 活跃敞口{_open_risk:.2f} + 本单{_risk_amt:.2f} = {_total_risk:.2f}元 > 月限{_month_cap:.2f}元 ({cfg.get('monthly_risk_cap_pct', 0.06):.0%} x {_capital:.2f}). 平掉部分仓位释放预算后可再建.",
                "calc": {"open_risk": round(_open_risk, 2), "this_trade_risk": round(_risk_amt, 2),
                         "total_risk": round(_total_risk, 2), "monthly_cap": _month_cap,
                         "buy_fee_added": float(_buy_fee),
                         "estimated_stop_sell_fee": float(_sell_fee),
                         "active_positions": len(_active_ps),
                         "authority": "2/6法则 (Elder) 月度总敞口<=6% | 翔批准 2026-09-08"}}
    if _offline_fill:
        # Counterfactual budgets only: no claim about the execution-time market.
        _scenarios = []
        for _factor in (0.5, 0.7, 1.0):
            _scenario_limit = round(_base_budget * _factor, 2)
            _scenarios.append({
                "market_factor": _factor,
                "risk_limit": _scenario_limit,
                "within_budget": _risk_exact <= Decimal(str(_scenario_limit)),
            })
        _market_review = {
            "symbol": symbol, "entry": entry, "shares": shares,
            "stop_loss": _stop,
            "risk_amount": round(_risk_amt, 2),
            "buy_fee_added": float(_buy_fee),
            "estimated_stop_sell_fee": float(_sell_fee),
            "risk_pct_of_capital": round(_risk_amt / _capital, 4),
            "market_factor": None, "market_evidence": "unverified",
            "market_gate_checked": False,
            "budget_scenarios": _scenarios,
            "scope": "assessment_time_budget_scenarios_only",
            "monthly_cap": _month_cap,
            "open_risk": round(_open_risk, 2),
            "total_risk": round(_total_risk, 2),
            "monthly_budget_checked": True,
        }
        if not any(item["within_budget"] for item in _scenarios):
            return {
                "status": "rejected", "gate": "pre_trade_risk",
                "message": "登记时含费风险超过所有现行市场档位的单笔预算；成交时市场环境未验证。",
                "calc": _market_review,
            }
        return {
            "status": "unknown", "gate": "market_regime",
            "reason_code": "fill_market_evidence_unverified",
            "message": "成交已登记；成交时市场环境未验证，分档预算仅供复核，不据此认定违规或完整合规。",
            "calc": _market_review,
        }
    return None

def _make_fill_assessor():
    """Assessment adapter for confirmed fills: reuse the existing gate, no new rules.

    Sell fills return None (closing never passes the entry gate; consistent with
    close-only during loss halt). Buys reuse the gate on the merged position:
    an increase is judged as the whole holding, not the increment. Rule 6 market
    gate is unavailable in assessment-only mode: no network under the ledger
    lock and no claim that today's regime was known at execution time.
    The manual override budget is not an observed market regime.
    A missing stop stays stop=0 so Rule 1 rejection is recorded, never invented.
    """
    def assessor(fill, ledger_view):
        if fill["side"] == "sell":
            return None
        held = next((p for p in ledger_view.get("positions", [])
                     if p.get("symbol") == fill["symbol"]
                     and p.get("status") == "active"), None)
        from booking_core import buy_math
        from decimal import Decimal

        raw_stop = fill.get("stop_loss")
        fill_stop = float(raw_stop) if raw_stop not in (None, "") else 0
        entry, shares, stop = float(fill["price"]), fill["shares"], fill_stop
        buy_fee = Decimal(fill["total_fee"])
        basis_args = {}
        if held is not None:
            from booking_core import position_basis
            merged = buy_math(
                Decimal(fill["price"]), shares, buy_fee,
                current_cost=Decimal(str(held["cost"])),
                current_shares=held["shares"],
                current_basis=position_basis(held))
            basis_args["basis_total"] = merged["cost_basis_total"]
            entry, shares = merged["cost"], merged["shares"]
            stop = held.get("stop_loss") or fill_stop
            buy_fee = 0  # Already included in the merged unit cost.
            ledger_view = {**ledger_view, "positions": [
                p for p in ledger_view["positions"] if p is not held]}
        return _risk_gate_check(
            fill["symbol"], entry, shares, stop, _load_risk_config(),
            override={"override_market": True,
                      "_assessment_only": True,
                      "override_by": "fill_assessment",
                      "override_reason": "skip_network_market_gate"},
            ledger=ledger_view, buy_fee=buy_fee, **basis_args)
    return assessor

def _load_risk_state():
    """22c gate-2: manual lift override record. Missing/corrupt file -> no lift (fail-safe: halt STAYS).
    风控默认态是'在' - 解除凭据丢失时停手保持, 与 gate-1 配置默认同哲学."""
    try:
        with open(os.path.join(PLUGIN_DIR, "risk_state.json"), encoding="utf-8") as _sf:
            state = json.load(_sf)
        return state if isinstance(state, dict) else {}
    except Exception:
        return {}

_LIFT_UNSET = object()  # 哨兵: 区分"读real risk_state"(real默认)与"显式传入值含空串"(paper注入) — Nova P2判例, None语义碰撞不可用

def _consecutive_loss_count(trades=None, cleared_until=_LIFT_UNSET):
    """Trailing consecutive realized losses, chronological by date. Profit close resets to 0.
    口径 (观澜裁定): 仅已实现亏损 - 止损离场计数, 浮亏永不计入.
    Manual lift: only sells strictly AFTER loss_halt_cleared_until count - lift covers the past
    streak only; new losses after that date re-trigger (解除不是免死金牌).
    cleared_until: 哨兵_LIFT_UNSET=读real risk_state.json(real默认路径); 显式传入(含"")=用传入值不读real state
    (GL-JCL批1 P2隔离: paper连亏不被real的lift日期过滤, Nova 2026-10-14审查)."""
    if trades is None:
        trades = read_trades()
    if cleared_until is _LIFT_UNSET:
        cleared_until = _load_risk_state()
    if isinstance(cleared_until, dict):
        from hashlib import sha256
        from datetime import timedelta, timezone

        state = cleared_until
        cutoff = state.get("loss_halt_cleared_until")
        count = state.get("trade_prefix_count")
        eligible = 0
        today = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
        if (type(count) is int and 0 <= count <= len(trades)
                and isinstance(cutoff, str) and len(cutoff) == 10 and cutoff <= today):
            try:
                if datetime.strptime(cutoff, "%Y-%m-%d").date().isoformat() == cutoff:
                    payload = json.dumps(trades[:count], sort_keys=True, allow_nan=False,
                                         separators=(",", ":")).encode("utf-8")
                    if sha256(payload).hexdigest() == state.get("trade_prefix_sha256"):
                        eligible = count
            except (TypeError, ValueError, OverflowError):
                pass
        rows = (row for index, row in enumerate(trades)
                if index >= eligible or str(row.get("date", "")) > cutoff)
    else:
        # Explicit string remains the separate paper-account contract.
        cutoff = str(cleared_until or "")
        rows = (row for row in trades if str(row.get("date", "")) > cutoff)
    sells = sorted((t for t in rows if t.get("action") == "sell" and "pnl" in t),
                   key=lambda t: str(t.get("date", "")))
    count = 0
    for t in reversed(sells):
        if float(t.get("pnl", 0)) < 0:
            count += 1
        else:
            break
    return count

def _today_realized_loss(trades=None):
    """Sum of today's realized losses (negative part only) for daily circuit breaker.
    收盘结算口径, 浮亏不计 - 偏松版已披露, 补救为日报浮亏提示行 (提醒制)."""
    if trades is None:
        trades = read_trades()
    _today = datetime.now().strftime("%Y-%m-%d")
    return sum(float(t.get("pnl", 0)) for t in trades
               if t.get("action") == "sell" and t.get("date") == _today
               and float(t.get("pnl", 0)) < 0)

def _risk_halt_reset(cleared_until, reset_by, evidence):
    """Manual lift of loss-halt. Writes override WITH evidence - no evidence, no lift.
    Daily breaker self-heals at date rollover - no reset path by design.
    NOTE: 不进日报白名单 - designed for supervised sessions with 翔 present."""
    from datetime import timedelta, timezone
    from hashlib import sha256
    from pathlib import Path
    from filelock import Timeout
    from ledger_io import atomic_write_json

    try:
        if not isinstance(cleared_until, str):
            raise ValueError("date must be a string")
        cutoff = datetime.strptime(cleared_until, "%Y-%m-%d").date().isoformat()
        if cutoff != cleared_until:
            raise ValueError("date must be canonical")
        if not all(isinstance(value, str) and value.strip() for value in (reset_by, evidence)):
            raise ValueError("actor and evidence required")
        with DATA_LOCK.acquire(timeout=5):
            now = datetime.now(timezone(timedelta(hours=8)))
            if cutoff > now.date().isoformat():
                raise ValueError("future cutoff")
            trades = read_trades()
            payload = json.dumps(trades, sort_keys=True, allow_nan=False,
                                 separators=(",", ":")).encode("utf-8")
            state = {"loss_halt_cleared_until": cutoff, "reset_by": reset_by.strip(),
                     "evidence": evidence.strip()[:500], "reset_at": now.isoformat(),
                     "trade_prefix_count": len(trades),
                     "trade_prefix_sha256": sha256(payload).hexdigest()}
            atomic_write_json(Path(PLUGIN_DIR) / "risk_state.json", state)
    except (Timeout, OSError, ValueError, TypeError, OverflowError):
        return {"status": "error",
                "message": "未确认解除。须提供不晚于今日的标准日期、终裁人和依据，且流水可核验。"}
    return {"status": "success", "result": state,
            "message": "只解除当时已入账且不晚于截止日的连亏；之后入账的流水照常计数。"}

def _position_size(symbol, entry=None, cfg=None, *, entry_high=None, stop_loss=None,
                   capital_override=None, cash_override=None, capital_tiers=None):
    """22c: ATR-based position sizer (3/4) + Batch 5 scale/zone upgrades.
    Supports optional fixed `stop_loss`, hypothetical `capital_override`/`cash_override`,
    `entry_high` upper-edge risk check, and `capital_tiers` multi-scale comparison.
    """
    if cfg is None:
        cfg = _load_risk_config()
    kline = get_kline_with_indicators(symbol, days=35)
    if "latest" not in kline:
        return {"status": "error", "message": "K线数据不可用, 无法计算ATR"}
    import math
    from decimal import Decimal, InvalidOperation

    atr = kline["latest"].get("ATR")
    close = kline["latest"].get("收盘", 0)
    try:
        if any(isinstance(x, bool) for x in (atr, entry, entry_high, stop_loss, capital_override, cash_override)):
            raise ValueError("boolean numeric input")
        price = float(entry) if entry not in (None, "", 0) else float(close)
        mult = float(cfg.get("atr_stop_multiplier", 2.0))
        if stop_loss not in (None, "", 0):
            stop_price = round(float(stop_loss), 2)
            distance = price - stop_price
            stop_source = "planned"
        else:
            distance = float(atr) * mult
            stop_price = round(price - distance, 2)
            stop_source = "atr"
        if (not all(math.isfinite(x) for x in (price, mult, distance, stop_price))
                or distance <= 0 or not 0 < stop_price < price):
            raise ValueError("invalid ATR, entry or stop")
        stop_dist = Decimal(str(price)) - Decimal(str(stop_price))
        if capital_override not in (None, "", 0):
            capital = float(capital_override)
            cash = float(cash_override) if cash_override not in (None, "") else capital
            account_domain = "hypothetical"
        else:
            acct = read_account()
            capital = acct.get("total_capital", 0)
            cash = float(cash_override) if cash_override not in (None, "") else acct.get("available_cash", 0)
            account_domain = "hypothetical" if cash_override not in (None, "") else "real"
        _mf_ps, _trend_ps, _mk_err_ps = _market_factor(symbol, full_check=False)
        if _mf_ps is None:
            return {"status": "error", "error_code": "market_regime_unavailable",
                    "message": "大盘行情或趋势不可用，无法确认市场风险系数，未生成仓位上限"}
        budget = round(cfg["single_trade_risk_pct"] * capital * _mf_ps, 2)
        if (isinstance(cash, bool) or isinstance(capital, bool)
                or not all(math.isfinite(x) for x in (cash, capital, budget))
                or budget < 0 or capital <= 0):
            raise ValueError("invalid budget or cash")
        min_lot = int(round(float(cfg.get("min_lot_threshold", 0.5)) * 100))

        def _solve_for(ref_price, cap_val, cash_val):
            ref_stop_dist = Decimal(str(ref_price)) - Decimal(str(stop_price))
            if ref_stop_dist <= 0:
                raise ValueError("entry must exceed stop")
            b_val = round(cfg["single_trade_risk_pct"] * cap_val * _mf_ps, 2)
            b_dec, c_dec = Decimal(str(b_val)), Decimal(str(cash_val))
            r_shares = int(b_dec // ref_stop_dist)

            def _costs(lots_n):
                return _planned_buy_costs(symbol, ref_price, lots_n * 100, stop_price)

            def _largest(high, fits):
                low = 0
                while low < high:
                    mid = (low + high + 1) // 2
                    if fits(_costs(mid)):
                        low = mid
                    else:
                        high = mid - 1
                return low

            r_lots = _largest(r_shares // 100, lambda c: c[1] <= b_dec)
            if not r_lots or r_lots * 100 < min_lot:
                v, l_n = "SKIP_SIGNAL", 0
            else:
                l_n = _largest(r_lots, lambda c: c[0] <= c_dec)
                if not l_n or l_n * 100 < min_lot:
                    v, l_n = "SKIP_CASH", 0
                else:
                    v = "OK" if l_n == r_lots else "DOWNSIZE_CASH"
            debit_v, risk_v, bf_v, sf_v = _costs(l_n) if l_n else (0, 0, 0, 0)
            one_lot_d = _costs(1)[0]
            return {
                "budget": b_val, "raw_shares": r_shares, "risk_lots": r_lots,
                "lots": l_n, "shares": l_n * 100, "debit": debit_v, "risk": risk_v,
                "buy_fee": bf_v, "sell_fee": sf_v, "verdict": v, "one_lot_debit": one_lot_d,
                "cash_dec": c_dec,
            }

        base = _solve_for(price, capital, cash)
        budget = base["budget"]
        raw_shares = base["raw_shares"]
        risk_lots = base["risk_lots"]
        lots = base["lots"]
        shares = base["shares"]
        debit, risk, buy_fee, sell_fee = base["debit"], base["risk"], base["buy_fee"], base["sell_fee"]
        verdict = base["verdict"]
        cash_decimal = base["cash_dec"]
        cash_needed, risk_amt = round(float(debit), 2), round(float(risk), 2)
        if verdict == "SKIP_CASH":
            one_lot_debit = base["one_lot_debit"]
            min_lot_cash_needed = round(float(one_lot_debit), 2)
            cash_shortfall = round(float(max(Decimal(0), one_lot_debit - cash_decimal)), 2)
            opportunity_preserved = True
        else:
            min_lot_cash_needed = None
            cash_shortfall = 0.0
            opportunity_preserved = verdict in ("OK", "DOWNSIZE_CASH")

        entry_high_sizing = None
        upper_edge_risk_exceeded = None
        conservative_zone_shares = shares
        if entry_high not in (None, "", 0):
            eh_price = float(entry_high)
            if not math.isfinite(eh_price) or eh_price < price:
                raise ValueError("entry_high must be >= entry")
            if eh_price > price:
                eh = _solve_for(eh_price, capital, cash)
                entry_high_sizing = {
                    "price_ref": eh_price,
                    "shares_final": eh["shares"],
                    "lots": eh["lots"],
                    "cash_needed": round(float(eh["debit"]), 2),
                    "final_risk_amount": round(float(eh["risk"]), 2),
                    "verdict": eh["verdict"],
                }
                upper_edge_risk_exceeded = eh["shares"] < shares
                conservative_zone_shares = min(shares, eh["shares"])
            else:
                upper_edge_risk_exceeded = False

        scale_comparison = None
        if isinstance(capital_tiers, (list, tuple)) and capital_tiers:
            scale_comparison = []
            for tier_raw in list(capital_tiers)[:6]:
                if isinstance(tier_raw, bool):
                    continue
                t_cap = float(tier_raw)
                if not math.isfinite(t_cap) or t_cap <= 0:
                    continue
                ts = _solve_for(price, t_cap, t_cap)
                t_debit = round(float(ts["debit"]), 2)
                t_bf = float(ts["buy_fee"])
                t_short = round(float(max(Decimal(0), ts["one_lot_debit"] - ts["cash_dec"])), 2) if ts["verdict"] == "SKIP_CASH" else 0.0
                scale_comparison.append({
                    "capital": t_cap,
                    "risk_budget": ts["budget"],
                    "shares_final": ts["shares"],
                    "lots": ts["lots"],
                    "cash_needed": t_debit,
                    "estimated_buy_fee": round(t_bf, 2),
                    "fee_ratio_pct": round(t_bf / t_debit * 100.0, 4) if t_debit > 0 else None,
                    "cash_shortfall": t_short,
                    "verdict": ts["verdict"],
                })

        requires_weak_ex = _trend_ps == "空头排列"
        exemption_verified = False if requires_weak_ex else None
    except (ValueError, TypeError, OverflowError, InvalidOperation, KeyError):
        return {"status": "error", "message": "行情、止损、预算或费用无法核算，未生成仓位建议"}
    result_payload = {
        "symbol": symbol, "price_ref": price, "ATR": round(float(atr), 4), "multiplier": mult,
        "stop_distance": round(float(stop_dist), 3), "stop_price": stop_price,
        "stop_source": stop_source,
        "account_domain": account_domain,
        "risk_budget": budget, "raw_shares": raw_shares,
        "shares_final": shares, "lots": shares // 100, "min_lot": min_lot,
        "cash_needed": cash_needed, "cash_available": cash,
        "projected_position_pct": round(cash_needed / capital * 100.0, 2) if capital else None,
        "min_lot_cash_needed": min_lot_cash_needed,
        "cash_shortfall": cash_shortfall,
        "opportunity_preserved": opportunity_preserved,
        "requires_weak_market_exemption": requires_weak_ex,
        "exemption_verified": exemption_verified,
        "estimated_buy_fee": float(buy_fee), "estimated_stop_sell_fee": float(sell_fee),
        "risk_limited_shares": risk_lots * 100,
        "max_affordable_risk_shares": shares,
        "sizing_scope": "single_trade_risk_and_cash_upper_bound",
        "projected_cash_after_buy": round(float(cash_decimal - Decimal(str(cash_needed))), 2),
        "final_risk_amount": risk_amt,
        "market_factor": _mf_ps,
        "market_trend": _trend_ps,
        "final_risk_pct": round(risk_amt / capital, 4) if capital else None,
        "verdict": verdict,
        "authority": "Wilder 1978 ATR 2-3x波段下沿 | 2%预算 Van Tharp | 攒样期ATR版判据 Nova 2026-08-27",
        "note": "shares_final是参考价及本次ATR止损下单笔风险与现金允许的整手上限，不是推荐买入量。仍须结合组合仓位、行业集中度及月度风险预算决定实际数量。OK不等于风控放行或下单；SKIP_SIGNAL风险预算不足；DOWNSIZE_CASH含费降仓；SKIP_CASH含费现金不足。费用为估算，不含跳空或滑点。"}
    if entry_high_sizing is not None:
        result_payload["entry_high_sizing"] = entry_high_sizing
    if upper_edge_risk_exceeded is not None:
        result_payload["upper_edge_risk_exceeded"] = upper_edge_risk_exceeded
        result_payload["conservative_zone_shares"] = conservative_zone_shares
    if scale_comparison is not None:
        result_payload["scale_comparison"] = scale_comparison
    return {"status": "success", "result": result_payload}

# === GL-JCL批1转发壳 (瑶序架构裁决 2026-10-14; 2026-12-06升级为显式8键PaperHost契约) ===
# paper_trading零import main, 循环import根除; importlib因插件目录不在sys.path (settle判例)
_PAPER = None

def _load_paper_module():
    """Load the existing paper module once; never cache a failed import."""
    global _PAPER
    if _PAPER is None:
        import importlib.util as _ilu
        _spec = _ilu.spec_from_file_location(
            "paper_trading", os.path.join(PLUGIN_DIR, "paper_trading.py"))
        module = _ilu.module_from_spec(_spec)
        _spec.loader.exec_module(module)
        _PAPER = module
    return _PAPER


def _daily_brief_dispatch(params):
    """Inject read-only host capabilities; no main-module re-import."""
    from types import SimpleNamespace
    from gl_daily_brief import daily_brief
    host = SimpleNamespace(
        PLUGIN_DIR=PLUGIN_DIR,
        DATA_LOCK=DATA_LOCK,
        POSITIONS_PATH=POSITIONS_PATH,
        TRADES_PATH=TRADES_PATH,
        ACCOUNT_PATH=ACCOUNT_PATH,
        read_account=read_account,
        read_positions=read_positions,
        read_trades=read_trades,
        _tushare_api=_tushare_api,
        _ts_code=_ts_code,
    )
    if isinstance(params, dict) and params.get("view") == "missing_notice":
        from gl_brief_outage import prepare_missing_notice
        return prepare_missing_notice(
            {key: value for key, value in params.items() if key != "view"},
            real_host=host, paper_host=_load_paper_module(),
            read_watchlist_report=daily_report)
    if isinstance(params, dict) and params.get("view") == "prepare":
        from gl_brief_delivery import prepare_current
        return prepare_current(
            {key: value for key, value in params.items() if key != "view"},
            real_host=host, paper_host=_load_paper_module())
    return daily_brief(
        params, real_host=host, paper_host=_load_paper_module()
    )


def _daily_pack_host():
    """Inject read-only capabilities for compact daily research fact pack."""
    from types import SimpleNamespace
    return SimpleNamespace(
        DATA_LOCK=DATA_LOCK,
        market_check=market_check,
        index_realtime=index_realtime,
        market_temperature=market_temperature,
        sector_rotation=sector_rotation,
        _sina_batch_quotes=_sina_batch_quotes,
    )


def _paper_dispatch(action, params, symbol, cmd):
    """paper_*命令转发壳；复用现有模块级单例和PaperHost契约。"""
    _load_paper_module()
    paper_host = _PAPER.PaperHost(
        DATA_LOCK=DATA_LOCK,
        _tushare_api=_tushare_api,
        _load_risk_config=_load_risk_config,
        _calc_fees=_calc_fees,
        _risk_gate_check=_risk_gate_check,
        _get_name=_get_name,
        get_realtime_quote=get_realtime_quote,
        read_positions=read_positions,
    )
    return _PAPER.handle(action, params, symbol, cmd, host=paper_host)


def _calc_fees(symbol, price, shares, side):
    """真实A股费率引擎 v3.2.1 —— buy/sell双侧归一 (GL-JCL批1方案A提取, 34a/#36b双源禁令: 费率只允许存在一份)
    佣金: 股票万2.854, ETF万2.5, 最低5元 | 印花税: 万5仅股票卖出 (#36b 2023-08-28减半政策对齐) | 过户费: 沪市万0.1双边"""
    import math
    from decimal import Decimal, InvalidOperation
    try:
        if side not in ("buy", "sell"):
            raise ValueError("invalid fee side")
        if isinstance(price, bool) or isinstance(shares, bool):
            raise ValueError("boolean fee input")
        quantity = Decimal(str(shares))
        price = float(price)
        if (not quantity.is_finite() or quantity <= 0
                or quantity != quantity.to_integral_value()
                or not math.isfinite(price) or price <= 0):
            raise ValueError("invalid fee input")
        shares = int(quantity)
        _amt = price * shares
        if not math.isfinite(_amt):
            raise ValueError("fee amount overflow")
    except (ValueError, TypeError, OverflowError, InvalidOperation):
        raise ValueError("invalid fee calculation input") from None
    fee_config = read_fee_config()
    _etf = str(symbol).startswith(('5', '159'))
    rate = fee_config["etf_rate"] if _etf else fee_config["stock_rate"]
    comm_fee = max(_amt * rate, fee_config["minimum"])
    stamp_tax = (_amt * 0.0005 if not _etf else 0) if side == "sell" else 0
    transfer_fee = _amt * 0.00001 if str(symbol).startswith(('6', '5', '9', '11', '13')) else 0
    return {"comm_fee": round(comm_fee, 2), "stamp_tax": round(stamp_tax, 2),
            "transfer_fee": round(transfer_fee, 2), "total_fee": round(comm_fee + stamp_tax + transfer_fee, 2)}

@real_ledger_transaction
@synchronized_data
def position_add(symbol, name, cost, shares, stop_loss, target, reason="", override_market=None, override_budget=None, override_by=None, override_reason=None, request_id=None, *, judgment_id=None):
    # Validate all booking inputs before risk checks or staging.
    from booking_core import prepare_booking
    import math
    from decimal import Decimal, InvalidOperation
    try:
        if any(isinstance(v, bool) for v in (cost, shares, stop_loss, target)):
            raise ValueError("boolean booking input")
        quantity = Decimal(str(shares))
        if (not quantity.is_finite() or quantity <= 0
                or quantity != quantity.to_integral_value()):
            raise ValueError("invalid quantity")
        shares = int(quantity)
        cost, stop_loss, target = map(float, (cost, stop_loss, target))
        if any(not math.isfinite(v) or v <= 0
               for v in (cost, stop_loss, target)):
            raise ValueError("invalid price")
        if not isinstance(symbol, str) or not symbol:
            raise ValueError("symbol required")
    except (ValueError, TypeError, OverflowError, InvalidOperation):
        return {"status": "error", "error_code": "invalid_booking_input",
                "message": "价格、止损和目标须为有限正数，股数须为正整数"}
    if any(value is not None and type(value) is not bool
           for value in (override_market, override_budget)):
        return {"status": "error", "error_code": "invalid_override_type",
                "message": "override_market/override_budget 必须为 JSON 布尔值，不接受字符串或数字"}
    read_fee_config()
    positions = read_positions()
    for p in positions:
        if p["symbol"] == symbol and p.get("status") == "active":
            return {"status": "exists", "message": f"{symbol}已有活跃持仓"}

    # === Pre-trade Risk Gate (22c) | 风控闸 | added 2026-09-03 ===
    # Rule 1: no valid stop_loss -> no trade. Rule 2: (entry-stop)*shares <= risk_pct * capital.
    _rc = _load_risk_config()
    _ov_p = {}
    if override_market or override_budget:
        _ov_p = {"override_market": bool(override_market),
                 "override_budget": bool(override_budget),
                 "override_by": str(override_by or ""),
                 "override_reason": str(override_reason or "")}
        if (not isinstance(override_by, str) or not override_by.strip()
                or not isinstance(override_reason, str) or not override_reason.strip()):
            return {"status": "rejected", "gate": "override_invalid",
                    "message": "拒单: override需完整四键(override_market/override_budget/override_by/override_reason), 终裁人和理由不得为空."}
    total_fee = _calc_fees(symbol, cost, shares, "buy")["total_fee"]
    _gate = _risk_gate_check(
        symbol, cost, shares, stop_loss, _rc, override=_ov_p, buy_fee=total_fee)
    if _gate is not None:
        return _gate
    if _ov_p:
        reason = (reason or "") + f" [OVERRIDE:{_ov_p['override_by']}: {_ov_p['override_reason']}]"
    
    if not name or name == symbol or '?' in str(name):
        name = _get_name(symbol) or symbol  # 获取失败时用代码兜底
    
    today = datetime.now().strftime("%Y-%m-%d")
    acct, trades = read_account(), read_trades()
    maintain_cash = acct.get("total_capital", 0) > 0
    plan = prepare_booking(
        positions, trades, acct, side="buy", symbol=symbol,
        price=cost, shares=shares, total_fee=total_fee,
        booking_date=today, event={"name": name, "reason": reason},
        new_position={
            "symbol": symbol, "name": name, "status": "active",
            "stop_loss": stop_loss, "target": target,
            "entry_date": today, "added": today, "entry_reason": reason},
        maintain_cash=maintain_cash)
    from decision_audit import stage_real_booking_event
    stage_real_booking_event(plan, None, reason=reason, request_id=request_id,
                             judgment_id=judgment_id)
    _real_ledger.stage_booking(plan, writers={
        "positions": save_positions, "trades": save_trades,
        "account": save_account if maintain_cash else lambda data: None})
    
    return {"status": "added", "message": f"已添加持仓 {name}({symbol}) 成本{cost} 数量{shares} 止损{stop_loss} 目标{target}", "trades_updated": True}


@real_ledger_transaction
@synchronized_data
def position_increase(symbol, cost, shares, stop_loss=None, target=None,
                      reason="", override_market=False, override_budget=False,
                      override_by=None, override_reason=None, request_id=None, *,
                      judgment_id=None):
    """Book one additional confirmed fill; cost is the RAW fill price."""
    from booking_core import buy_math, prepare_booking
    import math
    import copy
    from decimal import Decimal, InvalidOperation
    import request_receipts as receipts
    try:
        if receipts.request_key(request_id) is None:
            raise ValueError("request_id required")
        if (not isinstance(symbol, str) or len(symbol) != 6
                or not symbol.isascii() or not symbol.isdigit()):
            raise ValueError("invalid symbol")
        if isinstance(cost, bool) or isinstance(shares, bool):
            raise ValueError("boolean input")
        quantity = Decimal(str(shares))
        if (not quantity.is_finite() or quantity <= 0
                or quantity != quantity.to_integral_value()):
            raise ValueError("invalid shares")
        shares, cost = int(quantity), float(cost)
        if not math.isfinite(cost) or cost <= 0:
            raise ValueError("invalid price")
        if not isinstance(reason, str):
            raise ValueError("invalid reason")
        if not isinstance(override_market, bool) or not isinstance(override_budget, bool):
            raise ValueError("override flags require JSON booleans")
    except (ValueError, TypeError, OverflowError, InvalidOperation):
        return {"status": "error", "error_code": "invalid_increase_input",
                "message": "加仓须提供稳定request_id、六位代码、裸成交价及正整数股数"}
    positions = read_positions()
    matches = [p for p in positions
               if p["symbol"] == symbol and p["status"] == "active"]
    if len(matches) != 1:
        return {"status": "error", "error_code": "increase_position_not_unique",
                "message": "加仓要求恰好一条活跃持仓；未修改账本"}
    pos = matches[0]
    try:
        stop = pos.get("stop_loss") if stop_loss is None else stop_loss
        goal = pos.get("target") if target is None else target
        if isinstance(stop, bool) or isinstance(goal, bool):
            raise ValueError("boolean risk price")
        stop, goal = float(stop), float(goal)
        if any(not math.isfinite(v) or v <= 0 for v in (stop, goal)):
            raise ValueError("invalid risk price")
        if stop < pos.get("stop_loss", 0):
            raise ValueError("stop cannot be lowered during increase")
        fees = _calc_fees(symbol, cost, shares, "buy")
        from booking_core import position_basis
        booking = buy_math(
            cost, shares, fees["total_fee"],
            current_cost=pos["cost"], current_shares=pos["shares"],
            round_debit=True, current_basis=position_basis(pos))
        debit = booking["cash_debit"]
        total_shares = booking["shares"]
        merged_cost = booking["cost"]
    except (ValueError, TypeError, OverflowError):
        return {"status": "error", "error_code": "invalid_increase_risk",
                "message": "加仓风险参数非法或试图下移止损；未修改账本"}
    account = read_account()
    trades = read_trades()
    override = {}
    if override_market or override_budget:
        if (not isinstance(override_by, str) or not override_by.strip()
                or not isinstance(override_reason, str) or not override_reason.strip()):
            return {"status": "rejected", "gate": "override_invalid",
                    "message": "override须有终裁人和明确理由"}
        override = {"override_market": override_market,
                    "override_budget": override_budget,
                    "override_by": override_by, "override_reason": override_reason}
    ledger = {"trades": trades, "capital": account["total_capital"],
              "positions": [p for p in positions if p is not pos],
              "cleared_until": _load_risk_state()}
    rejection = _risk_gate_check(symbol, merged_cost, total_shares, stop,
                                 _load_risk_config(), override=override, ledger=ledger,
                                 buy_fee=0, basis_total=booking["cost_basis_total"])
    if rejection is not None:
        return rejection
    today = datetime.now().strftime("%Y-%m-%d")
    old_shares, old_cost = pos["shares"], pos["cost"]
    event = {"symbol": symbol, "name": pos.get("name", symbol),
             "action": "buy", "booking_type": "increase",
             "price": cost, "shares": shares, "date": today,
             "fees": copy.deepcopy(fees), "cash_debit": debit,
             "request_id": request_id, "reason": reason}
    if override:
        event["override"] = override
    risk_updates = {"stop_loss": stop, "target": goal}
    if "atr_stop_loss" in pos:
        risk_updates["atr_stop_loss"] = max(pos["atr_stop_loss"], stop)
    plan = prepare_booking(
        positions, trades, account, side="buy", symbol=symbol,
        price=cost, shares=shares, total_fee=fees["total_fee"],
        booking_date=today, event=event, position=pos,
        risk_updates=risk_updates, round_debit=True)
    from decision_audit import stage_real_booking_event
    stage_real_booking_event(plan, pos, reason=reason, request_id=request_id,
                             judgment_id=judgment_id)
    _real_ledger.stage_booking(plan, writers={
        "positions": save_positions, "trades": save_trades,
        "account": save_account})
    account = plan["account"]
    debit = plan["calculation"]["cash_debit"]
    total_shares, merged_cost = plan["position"]["shares"], plan["position"]["cost"]
    return {"status": "increased", "symbol": symbol,
            "previous_shares": old_shares, "previous_cost": old_cost,
            "added_shares": shares, "fill_price": cost,
            "shares": total_shares, "cost": merged_cost,
            "fees": fees, "cash_debit": debit,
            "available_cash": account["available_cash"],
            "stop_loss": stop, "target": goal, "trades_updated": True}

@real_ledger_transaction
@synchronized_data
def position_close(symbol, sell_price, shares=None, reason="", commission=5, request_id=None, *, judgment_id=None, exit_intent=None):
    from booking_core import prepare_booking, sell_quantity
    import math
    from decimal import Decimal, InvalidOperation
    try:
        if isinstance(sell_price, bool) or isinstance(commission, bool):
            raise ValueError("boolean price or commission")
        sell_price, commission = float(sell_price), float(commission)
        if (not math.isfinite(sell_price) or sell_price <= 0
                or not math.isfinite(commission) or commission < 0):
            raise ValueError("invalid price or commission")
        if shares is not None:
            if isinstance(shares, bool):
                raise ValueError("boolean quantity")
            quantity = Decimal(str(shares))
            if (not quantity.is_finite() or quantity <= 0
                    or quantity != quantity.to_integral_value()):
                raise ValueError("invalid quantity")
            shares = int(quantity)
    except (ValueError, TypeError, OverflowError, InvalidOperation):
        return {"status": "error", "error_code": "invalid_booking_input",
                "message": "卖出价须为有限正数，显式股数须为正整数，佣金须为有限非负数"}
    positions = read_positions()
    pos = None
    for p in positions:
        if p["symbol"] == symbol and p.get("status") == "active":
            pos = p
            break
    
    if not pos:
        return {"status": "not_found", "message": f"{symbol}无活跃持仓"}
    
    sell_price = float(sell_price)
    cost = pos["cost"]
    try:
        close_shares = sell_quantity(pos["shares"], shares, allow_all=True)
    except ValueError:
        return {"status": "error", "error_code": "shares_conflict",
                "message": "卖出股数与持仓不符；未截量、未修改账本，请核对成交"}
    today = datetime.now().strftime("%Y-%m-%d")
    
    # === 真实A股费率计算引擎 v3.2.1 → 批1提取: _calc_fees单一事实源 (#36b税率在函数内) ===
    total_fee = _calc_fees(symbol, sell_price, close_shares, "sell")["total_fee"]
    entry_date = pos.get("entry_date", pos.get("added", today))
    try:
        d1 = datetime.strptime(entry_date, "%Y-%m-%d")
        d2 = datetime.strptime(today, "%Y-%m-%d")
        hold_days = (d2 - d1).days
    except Exception:
        hold_days = 0
    
    trades, acct = read_trades(), read_account()
    maintain_cash = acct.get("total_capital", 0) > 0
    plan = prepare_booking(
        positions, trades, acct, side="sell", symbol=symbol,
        price=sell_price, shares=close_shares, total_fee=total_fee,
        booking_date=today, position=pos,
        event={"name": pos.get("name", symbol), "commission": commission,
               "hold_days": hold_days, "reason": reason},
        maintain_cash=maintain_cash)
    from decision_audit import stage_real_booking_event
    if isinstance(exit_intent, str) and exit_intent.strip():
        plan["event"]["exit_intent"] = exit_intent.strip()
    lifecycle = stage_real_booking_event(
        plan, pos, reason=reason, request_id=request_id, judgment_id=judgment_id)
    _real_ledger.stage_booking(plan, writers={
        "positions": save_positions, "trades": save_trades,
        "account": save_account if maintain_cash else lambda data: None})
    pos = plan["position"]
    pnl, pnl_pct = plan["calculation"]["pnl"], plan["calculation"]["pnl_pct"]
    remaining_shares = plan["remaining_shares"]
    result_str = "盈利" if pnl > 0 else "亏损"
    if remaining_shares:
        return {
            "status": "partial_closed",
            "message": f"部分减仓 {pos.get('name', symbol)}({symbol}) 卖出价{sell_price} 卖出{close_shares}股 {result_str}{abs(pnl)}元({pnl_pct}%) 持仓{hold_days}天。剩余{pos['shares']}股",
            "pnl": pnl, "pnl_pct": pnl_pct, "hold_days": hold_days,
            "remaining_shares": remaining_shares}

    from alert_cooldowns import invalidate_symbol_cooldowns
    _cd_removed = invalidate_symbol_cooldowns(symbol)
    return {
        "status": "closed",
        "position_id": lifecycle["position_id"], "review_required": True,
        "cooldowns_invalidated": _cd_removed,
        "message": f"已平仓 {pos.get('name', symbol)}({symbol}) 卖出价{sell_price} {result_str}{abs(pnl)}元({pnl_pct}%) 持仓{hold_days}天",
        "pnl": pnl,
        "pnl_pct": pnl_pct,
        "hold_days": hold_days
    }


@real_ledger_transaction
@synchronized_data
def position_update(symbol, stop_loss=None, target=None, *, request_id=None,
                    reason=None, judgment_id=None):
    """更新活跃持仓的风控参数（止损/目标价）"""
    # #4: 改线即时失效该symbol持仓类冷却键——移损后旧"接近止损"告警不得再推
    from alert_cooldowns import invalidate_symbol_cooldowns
    invalidate_symbol_cooldowns(symbol, domain="position")
    import math
    try:
        for value in (stop_loss, target):
            if value is not None and (
                    isinstance(value, bool)
                    or not math.isfinite(float(value)) or float(value) <= 0):
                raise ValueError("invalid risk price")
    except (ValueError, TypeError, OverflowError):
        return {"status": "error", "message": "止损及目标须为有限正数；未修改持仓"}
    positions = read_positions()
    found = False
    for pos in positions:
        if pos.get("symbol") == symbol and pos.get("status") == "active":
            before = dict(pos)
            if stop_loss is not None:
                pos["stop_loss"] = float(stop_loss)
                pos["atr_stop_loss"] = float(stop_loss)
            if target is not None:
                pos["target"] = float(target)
            found = True
            break
    if not found:
        return {"status": "not_found", "message": f"{symbol}无活跃持仓"}
    if pos != before:
        from decision_audit import stage_real_event

        if any(pos.get(k) != before.get(k) for k in ("stop_loss", "atr_stop_loss")):
            stage_real_event("STOP_AMENDED", before, pos, reason=reason,
                             actor_type="manual_command", request_id=request_id,
                             judgment_id=judgment_id)
        if pos.get("target") != before.get("target"):
            stage_real_event("TARGET_AMENDED", before, pos, reason=reason,
                             actor_type="manual_command", request_id=request_id,
                             judgment_id=judgment_id)
        save_positions(positions)
    return {"status": "success", "message": f"{symbol} 风控参数已更新", "position": pos}




@real_ledger_transaction
@synchronized_data
def position_show():
    positions = read_positions()
    active = [p for p in positions if p.get("status") == "active"]
    # 自动修复乱码名称
    changed = False
    for p in active:
        if '?' in str(p.get('name', '')):
            new_name = _get_name(p['symbol'])
            if new_name and '?' not in new_name:
                p['name'] = new_name
                changed = True
    if changed:
        save_positions(positions)
    return {"count": len(active), "positions": active}


def trade_history(symbol=None):
    trades = read_trades()
    if symbol:
        trades = [t for t in trades if t.get("symbol") == symbol]
    return {"count": len(trades), "trades": trades}


def trade_stats():
    trades = read_trades()
    sells = [t for t in trades if t.get("action") == "sell"]
    
    if not sells:
        return {"total_trades": 0, "message": "暂无已平仓交易"}
    
    total_pnl = sum(t.get("pnl", 0) for t in sells)
    wins = [t for t in sells if t.get("pnl", 0) > 0]
    losses = [t for t in sells if t.get("pnl", 0) < 0]
    win_rate = round(len(wins) / len(sells) * 100, 1) if sells else 0
    avg_hold = round(sum(t.get("hold_days", 0) for t in sells) / len(sells), 1) if sells else 0
    
    best = max(sells, key=lambda x: x.get("pnl", 0)) if sells else None
    worst = min(sells, key=lambda x: x.get("pnl", 0)) if sells else None
    
    return {
        "total_sells": len(sells),
        "win_rate": win_rate,
        "wins": len(wins),
        "losses": len(losses),
        "total_pnl": round(total_pnl, 2),
        "avg_hold_days": avg_hold,
        "best": {"name": best.get("name"), "pnl": best.get("pnl"), "pct": best.get("pnl_pct")} if best else None,
        "worst": {"name": worst.get("name"), "pnl": worst.get("pnl"), "pct": worst.get("pnl_pct")} if worst else None,
    }



def _calc_atr_trailing_stop(symbol, current_stop, price, multiplier=2.5, hwm=None):
    """V4.2吊灯止损+渐进收紧(2026-09-08): hwm=持仓期最高价(LeBeau吊灯锚). 回撤<1xATR用3.0倍/1-2x用2.5/>2x用2.0(经典3->2->1的A股波段宽版, 1.0x对深盈单=即时死刑). hwm空->回退现价锚定旧逻辑. 棘轮只上移"""
    try:
        kline = get_kline_with_indicators(symbol, days=35)
        if "latest" not in kline:
            return current_stop
        atr = kline["latest"].get("ATR")
        if _PTA_AVAILABLE is None:
            try:
                import pandas_ta as _ta_mod
                globals()["ta"] = _ta_mod
                globals()["_PTA_AVAILABLE"] = True
            except ImportError:
                globals()["_PTA_AVAILABLE"] = False
        if not atr or atr <= 0:
            return current_stop
        if hwm and hwm > 0:
            anchor = max(hwm, price)
            dd_atr = (anchor - price) / atr
            mult = 3.0 if dd_atr < 1 else (2.5 if dd_atr < 2 else 2.0)
            atr_stop = round(anchor - mult * atr, 2)
        else:
            atr_stop = round(price - multiplier * atr, 2)
        # 只上移不下移
        if atr_stop > current_stop:
            return atr_stop
        return current_stop
    except Exception:
        return current_stop


@real_ledger_transaction
@synchronized_data
def update_trailing_stops():
    """批量更新所有活跃持仓的ATR跟踪止损线"""
    positions = read_positions()
    active = [p for p in positions if p.get("status") == "active"]
    if not active:
        return {"updated": 0, "message": "无活跃持仓"}
    
    symbols = [p["symbol"] for p in active]
    quotes = _sina_batch_quotes(symbols)
    quote_map = {q.get("代码"): q for q in quotes}
    
    import math
    updated = 0
    changes = []
    risk_parameters_missing = []
    maintained = False
    for p in active:
        sym = p["symbol"]
        old_stop = p.get("stop_loss")
        if (isinstance(old_stop, bool)
                or not isinstance(old_stop, (int, float))
                or not math.isfinite(old_stop) or old_stop <= 0):
            risk_parameters_missing.append(sym)
            continue
        q = quote_map.get(sym, {})
        price = float(q.get("最新价", 0) or 0)
        if price <= 0:
            continue
        # V4.2: HWM回填(首次K线回溯, 失败兜底当日高) + 每日维护
        day_high = float(q.get("最高", 0) or 0)
        hwm = p.get("hwm", 0)
        if not hwm:
            try:
                kdf = _sina_kline(sym, 120)
                entry_dt = str(p.get("entry_date", ""))
                if kdf is not None and hasattr(kdf, "columns") and len(kdf) > 0 and entry_dt:
                    hi_col = "最高" if "最高" in kdf.columns else ("high" if "high" in kdf.columns else None)
                    dt_col = "日期" if "日期" in kdf.columns else ("date" if "date" in kdf.columns else None)
                    if hi_col and dt_col:
                        after = kdf[kdf[dt_col].astype(str) >= entry_dt]
                        if len(after) > 0:
                            hwm = float(after[hi_col].max())
            except Exception:
                hwm = 0
            if not hwm or hwm <= 0:
                hwm = day_high if day_high > 0 else price
        hwm = max(hwm, day_high, price)
        p["hwm"] = hwm
        maintained = True
        new_stop = _calc_atr_trailing_stop(sym, old_stop, price, hwm=hwm)
        if new_stop != old_stop:
            from decision_audit import stage_real_event

            before = dict(p)
            p["stop_loss"] = new_stop
            stage_real_event("TRAILING_STOP_RATCHETED", before, p,
                             reason="ATR 吊灯止损巡检", actor_type="atr_ratchet_engine")
            updated += 1
            changes.append({
                "symbol": sym,
                "name": p.get("name", sym),
                "old_stop": old_stop,
                "new_stop": new_stop,
                "change_pct": round((new_stop - old_stop) / old_stop * 100, 2)
            })
    
    if maintained:
        save_positions(positions)  # Only positions with known stops were maintained.
    
    return {
        "updated": updated,
        "total": len(active),
        "risk_parameters_missing": risk_parameters_missing,
        "changes": changes
    }


@real_ledger_transaction
def _portfolio_snapshot():
    """Read positions and account from one recovered, short-lived ledger view."""
    return {
        "active": [p for p in read_positions() if p.get("status") == "active"],
        "account": read_account(),
    }


def portfolio_summary():
    """组合概览：网络行情与ATR计算在账本事务外，返回前核对持仓快照。"""
    positions = read_positions()
    active = [p for p in positions if p.get("status") == "active"]
    import math
    from alert_cooldowns import alert_now
    from exit_plan_monitor import monitoring_basis, read_plan_source
    plan_monitoring = os.environ.get("GUANLAN_EXIT_PLAN_MONITOR_ENABLED") == "1"
    plan_source = read_plan_source(PLUGIN_DIR, "real") if plan_monitoring else None
    observed_basis_at = alert_now() if plan_monitoring else None
    today_str = alert_now().date().isoformat()
    _cat_folded = None
    _summarize_cat = None
    try:
        from gl_catalyst_review import fold_catalyst_reviews as _fold_cat, summarize_position_catalysts as _summarize_cat
        _cat_folded = _fold_cat(PLUGIN_DIR)
    except ImportError:
        _cat_folded = None
        _summarize_cat = None
    symbols = [p["symbol"] for p in active]
    quotes = _sina_batch_quotes(symbols) if symbols else []
    quote_map = {q.get("代码"): q for q in quotes}
    results = []
    for p in active:
        sym = p["symbol"]
        cost = p["cost"]
        ledger_stop = p.get("stop_loss")
        ledger_target = p.get("target")
        basis = (monitoring_basis(p, plan_source, domain="real", as_of=observed_basis_at)
                 if plan_monitoring else None)
        basis_status = basis["status"] if basis is not None else "disabled"
        if basis_status == "effective_plan":
            raw_stop = basis["stop_loss"]
            raw_target = basis.get("target")
            plan_version = basis.get("version")
            plan_confirmation = basis.get("confirmation")
            structure_price = basis.get("structure_price")
            catalyst_review_date = basis.get("catalyst_review_date")
        elif basis_status == "unavailable":
            raw_stop = None
            raw_target = None
            plan_version = None
            plan_confirmation = None
            structure_price = None
            catalyst_review_date = None
        else:
            raw_stop = ledger_stop
            raw_target = ledger_target
            plan_version = None
            plan_confirmation = None
            structure_price = None
            catalyst_review_date = None
        if _summarize_cat is not None and p.get("position_id"):
            _cat_sum = _summarize_cat(
                PLUGIN_DIR, domain="real", position_id=p.get("position_id"),
                plan_catalyst_date=catalyst_review_date, as_of_date=today_str,
                folded=_cat_folded,
            )
            catalyst_review_date = _cat_sum["catalyst_review_date"]
            catalyst_due = _cat_sum["catalyst_due"]
            catalyst_open_count = _cat_sum["catalyst_open_count"]
        else:
            catalyst_due = bool(catalyst_review_date and str(catalyst_review_date) <= today_str)
            catalyst_open_count = 1 if catalyst_review_date else 0
        stop = raw_stop
        target = raw_target
        stop_known = (not isinstance(stop, bool)
                      and isinstance(stop, (int, float))
                      and math.isfinite(stop) and stop > 0)
        target_known = (not isinstance(target, bool)
                        and isinstance(target, (int, float))
                        and math.isfinite(target) and target > 0)
        target_optional_missing = (
            basis_status == "effective_plan" and raw_target is None
        )
        stop = stop if stop_known else None
        target = target if target_known else None
        q = quote_map.get(sym, {})
        try:
            raw_price = q.get("最新价")
            if isinstance(raw_price, bool) or q.get("error"):
                raise ValueError("invalid quote")
            price = float(raw_price)
            if not math.isfinite(price) or price <= 0:
                raise ValueError("unavailable price")
        except (TypeError, ValueError, OverflowError):
            price = 0
        try:
            change = q.get("涨跌幅")
            if isinstance(change, bool):
                raise ValueError("invalid change")
            change = float(change)
            if not math.isfinite(change):
                raise ValueError("invalid change")
        except (TypeError, ValueError, OverflowError):
            change = None
        # ATR动态止损参考（只读不写）
        atr_stop = _calc_atr_trailing_stop(sym, stop, price) if price > 0 and stop_known else stop
        from booking_core import position_basis
        from decimal import Decimal
        total_basis = position_basis(p)
        unrealized = None
        if price > 0 and cost > 0:
            observed_value = Decimal(str(price)) * p["shares"]
            unrealized = float(round(observed_value - total_basis, 2))
            pnl_pct = float(round((observed_value - total_basis) / total_basis * 100, 2))
            dist_stop = round((price - stop) / stop * 100, 2) if stop_known else None
            dist_atr_stop = round((price - atr_stop) / atr_stop * 100, 2) if atr_stop is not None and atr_stop > 0 else None
            dist_target = round((target - price) / target * 100, 2) if target_known else None
        else:
            pnl_pct = None
            dist_stop = None
            dist_atr_stop = None
            dist_target = None
        warning_parts = []
        if basis_status == "unavailable":
            warning_parts.append("正式退出计划不可核验，未回退旧止损")
        elif not stop_known or (not target_known and not target_optional_missing):
            warning_parts.append("风控参数缺失："
                                 + "/".join(label for label, known in
                                            (("止损", stop_known), ("目标", target_known or target_optional_missing))
                                            if not known))
        if dist_stop is not None and dist_stop < 3:
            warning_parts.append(f"距止损仅{dist_stop}%")
        warning = "；".join(warning_parts)
        results.append({
            "symbol": sym, "name": p.get("name", sym), "cost": cost, "price": price,
            "shares": p["shares"], "pnl_pct": pnl_pct, "stop_loss": stop, "target": target,
            "effective_stop": stop, "effective_target": target,
            "ledger_stop_loss": ledger_stop, "ledger_target": ledger_target,
            "plan_version": plan_version, "plan_confirmation": plan_confirmation,
            "structure_price": structure_price,
            "catalyst_review_date": catalyst_review_date,
            "catalyst_due": catalyst_due,
            "catalyst_open_count": catalyst_open_count,
            "monitoring_basis_status": basis_status,
            "cost_value": float(round(total_basis, 2)),
            "basis_source": p.get("basis_source", "legacy_unit_estimate_v1"),
            "unrealized_pnl": unrealized,
            "atr_stop_loss": atr_stop, "dist_stop_pct": dist_stop, "dist_atr_stop_pct": dist_atr_stop,
            "dist_target_pct": dist_target,
            "warning": warning, "change_pct": change,
            "risk_parameters_complete": stop_known and (target_known or target_optional_missing),
            "quote_available": price > 0,
            "quote_timestamp": q.get("时间戳"),
            "quote_source": q.get("source")
        })
    # Unknown quotes must not masquerade as a zero-valued position.
    missing_quotes = [r["symbol"] for r in results if not r["quote_available"]]
    valuation_complete = not missing_quotes
    known_market_value = sum(
        r["price"] * r["shares"] for r in results if r["quote_available"])
    total_market_value = known_market_value if valuation_complete else None
    snapshot = _portfolio_snapshot()
    if snapshot["active"] != active:
        return {
            "status": "blocked",
            "reason": "portfolio_snapshot_changed",
            "message": "查询期间持仓或风控参数发生变化，本次不提供混合估值，请重新查询。",
            "valuation_complete": False,
            "retry_safe": True,
        }
    acct = snapshot["account"]
    available_cash = acct.get("available_cash", 0)
    total_capital = acct.get("total_capital", 0)
    total_assets = (
        round(total_market_value + available_cash, 2)
        if valuation_complete else None)
    from cash_events import calibration_total
    from decimal import Decimal
    adjustment = calibration_total(acct)
    total_pnl = (
        float(round(Decimal(str(total_assets)) - Decimal(str(total_capital))
                    - adjustment, 2))
        if valuation_complete and total_capital > 0 else None)
    total_pnl_pct = (
        round(total_pnl / total_capital * 100, 2)
        if total_pnl is not None and total_capital > 0 else None)
    
    return {
        "count": len(results),
        "positions": results,
        "account": {
            "total_capital": total_capital,
            "available_cash": round(available_cash, 2),
            "market_value": (
                round(total_market_value, 2) if valuation_complete else None),
            "known_market_value": round(known_market_value, 2),
            "balance_calibration_total": float(adjustment),
            "valuation_complete": valuation_complete,
            "risk_parameters_complete": all(
                r["risk_parameters_complete"] for r in results),
            "risk_parameters_missing": [
                r["symbol"] for r in results if not r["risk_parameters_complete"]],
            "missing_quotes": missing_quotes,
            "total_assets": total_assets,
            "total_pnl": total_pnl,
            "total_pnl_pct": total_pnl_pct
        }
    }


# ========== 行情与指标 / 资金流 / 板块排名 (已拆出至 gl_datahub.py，按需懒加载) ==========

def get_realtime_quote(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh.get_realtime_quote(symbol)


def get_batch_quotes(symbols):
    import gl_datahub as _gl_dh
    return _gl_dh.get_batch_quotes(symbols)


def _sf(val):
    import gl_datahub as _gl_dh
    return _gl_dh._sf(val)


def _ma_align(latest):
    import gl_datahub as _gl_dh
    return _gl_dh._ma_align(latest)


def get_kline_with_indicators(symbol, days=120, include_bars=False, *,
                              _brief_provenance=False):
    """Forward the complete indicator contract without eager analytics imports."""
    if type(include_bars) is not bool or type(_brief_provenance) is not bool:
        raise ValueError("indicator flags must be boolean")
    import gl_datahub as _gl_dh
    if _brief_provenance:
        return _gl_dh.get_kline_with_indicators(
            symbol, days=days, include_bars=include_bars,
            _brief_provenance=True)
    return _gl_dh.get_kline_with_indicators(
        symbol, days=days, include_bars=include_bars)


def get_stock_info(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh.get_stock_info(symbol)


def _get_etf_flow(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh._get_etf_flow(symbol)


def get_capital_flow(symbol):
    import gl_datahub as _gl_dh
    return _gl_dh.get_capital_flow(symbol)


def _prefetch_sw_histories(industries):
    import gl_datahub as _gl_dh
    return _gl_dh._prefetch_sw_histories(industries)


def get_sector_ranking():
    import gl_datahub as _gl_dh
    return _gl_dh.get_sector_ranking()


def _sector_ranking_unbounded():
    import gl_datahub as _gl_dh
    return _gl_dh._sector_ranking_unbounded()


# ========== 增强异动扫描与盘后日报 (已拆出至 gl_monitoring.py，按需懒加载) ==========

SEVERITY_ORDER = {"normal": 0, "medium": 1, "high": 2, "critical": 3}


def _max_severity(current, new):
    import gl_monitoring as _gl_mon
    return _gl_mon._max_severity(current, new)


def get_hs300_change():
    """沪深300今日涨跌幅（转发至 gl_monitoring.get_hs300_change）。"""
    import gl_monitoring as _gl_mon
    return _gl_mon.get_hs300_change()


def scan_anomalies_enhanced(symbols_override=None):
    """增强版异动扫描 - 7类检测（转发至 gl_monitoring.scan_anomalies_enhanced）。"""
    import gl_monitoring as _gl_mon
    return _gl_mon.scan_anomalies_enhanced(symbols_override=symbols_override)


def daily_report():
    """盘后日报（转发至 gl_monitoring.daily_report）。"""
    import gl_monitoring as _gl_mon
    return _gl_mon.daily_report()


# ========== 主入口 ==========

# ========== 回测引擎 v3.1 (已拆出至 gl_backtest.py，按需懒加载) ==========

def backtest(symbol, start_date, end_date, strategy="ma_cross", initial_capital=100000):
    """回测主入口（转发至 gl_backtest.backtest）。"""
    import gl_backtest as _gl_bt
    return _gl_bt.backtest(symbol, start_date, end_date, strategy=strategy, initial_capital=initial_capital)



# ========== 选股框架 v4.1 / 弱市豁免 / 批量三问 (已拆出至 gl_screening.py，按需懒加载) ==========

def _generate_fv_hash():
    import gl_screening as _gl_sc
    return _gl_sc._generate_fv_hash()


def _get_industry(symbol):
    import gl_screening as _gl_sc
    return _gl_sc._get_industry(symbol)


def _select_latest_fina_v2(rows, today_text):
    import gl_screening as _gl_sc
    return _gl_sc._select_latest_fina_v2(rows, today_text)


def _get_fina_indicator_v4(symbol):
    import gl_screening as _gl_sc
    return _gl_sc._get_fina_indicator_v4(symbol)


def market_check():
    """大盘环境判断 — 沪深300趋势（转发至 gl_screening.market_check）。"""
    import gl_screening as _gl_sc
    return _gl_sc.market_check()


def _flow_completed_days_confirmed(observed_days):
    import gl_screening as _gl_sc
    return _gl_sc._flow_completed_days_confirmed(observed_days)


def _exemption_check(symbol):
    """V4.2.2 豁免通道三证明（转发至 gl_screening._exemption_check）。"""
    import gl_screening as _gl_sc
    return _gl_sc._exemption_check(symbol)


def batch_screen(symbols, with_flow=True, with_exemption=False):
    """#27 batch_screen 批量三问（转发至 gl_screening.batch_screen）。"""
    import gl_screening as _gl_sc
    return _gl_sc.batch_screen(symbols, with_flow=with_flow, with_exemption=with_exemption)


def _market_factor(symbol=None, full_check=False, bear_policy=None):
    """V4.2.1+ 大盘状态→风险预算系数（转发至 gl_screening._market_factor）。"""
    import gl_screening as _gl_sc
    if bear_policy is None:
        bear_policy = _load_risk_config().get("bear_policy", "stop_new")
    return _gl_sc._market_factor(symbol=symbol, full_check=full_check, bear_policy=bear_policy)


def _get_rd_ratio(symbol):
    import gl_screening as _gl_sc
    return _gl_sc._get_rd_ratio(symbol)


def stock_screen(symbol, *, holding_review=False):
    """五风格组筛选 v4.1（转发至 gl_screening.stock_screen）。"""
    import gl_screening as _gl_sc
    return _gl_sc.stock_screen(symbol, holding_review=holding_review)





def _declared_manifest_version():
    """#32-2: lightweight manifest version read for error context."""
    try:
        with open(os.path.join(PLUGIN_DIR, "plugin-manifest.json"), "r", encoding="utf-8") as _f:
            return str((json.load(_f) or {}).get("version") or "unknown")
    except (OSError, ValueError):
        return "manifest_unreadable"


def self_check():
    """#32-1 (2026-11-16): read-only dispatcher/manifest consistency probe.

    Born from the 11-16 rollback incident: manifest said v4.7 while main.py
    was reverted to August era - every new command died as 'unspecified
    error'. This check makes that mismatch visible in seconds. Never writes,
    never networks; stdout JSON only.
    """
    import hashlib as _sc_hash
    import re as _sc_re

    manifest_path = os.path.join(PLUGIN_DIR, "plugin-manifest.json")
    declared_version = _declared_manifest_version()
    manifest_commands = set()
    if declared_version != "manifest_unreadable":
        try:
            with open(manifest_path, "r", encoding="utf-8") as _sc_f:
                _sc_m = json.load(_sc_f)
            for _sc_entry in ((_sc_m.get("capabilities") or {}).get("invocationCommands") or []):
                if isinstance(_sc_entry, dict):
                    _sc_id = _sc_entry.get("commandIdentifier")
                    if isinstance(_sc_id, str) and _sc_id:
                        manifest_commands.add(_sc_id)
        except (OSError, ValueError):
            return {"status": "error", "error_code": "manifest_invalid"}

    main_path = os.path.join(PLUGIN_DIR, "main.py")
    try:
        with open(main_path, "rb") as _sc_f:
            _sc_raw = _sc_f.read()
    except OSError:
        return {"status": "error", "error_code": "main_unreadable"}
    try:
        _sc_text = _sc_raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return {"status": "error", "error_code": "main_not_utf8"}

    code_commands = set(_sc_re.findall(r'elif action == "([a-z_0-9]+)"', _sc_text))
    for group in _sc_re.findall(r'elif action in \(((?:"[a-z_0-9]+"\s*,\s*)+"[a-z_0-9]+"\s*,?)\):', _sc_text):
        code_commands.update(_sc_re.findall(r'"([a-z_0-9]+)"', group))
    if _sc_re.search(r'action\.startswith\("paper_"\)', _sc_text):
        code_commands.update({"paper_buy", "paper_sell", "paper_portfolio"})
        try:
            from pathlib import Path
            paper_source = (Path(PLUGIN_DIR) / "paper_trading.py").read_text(
                encoding="utf-8-sig")
            if _sc_re.search(r'"paper_update"\s*:\s*_paper_update\b', paper_source):
                code_commands.add("paper_update")
            # Inspect the actual dispatch structure, not incidental whitespace
            # or an obsolete spelling of the sampler entry point.
            import ast as _sc_ast
            paper_tree = _sc_ast.parse(paper_source, filename="paper_trading.py")
            sample_path = Path(PLUGIN_DIR) / "weekly_baseline.py"
            if sample_path.is_symlink() or not sample_path.is_file():
                raise OSError("weekly sampler source unavailable")
            sample_tree = _sc_ast.parse(
                sample_path.read_text(encoding="utf-8-sig"),
                filename="weekly_baseline.py")
            sampler_defs = {
                n.name for n in sample_tree.body
                if isinstance(n, _sc_ast.FunctionDef)
            }
            handlers = [n for n in paper_tree.body
                        if isinstance(n, _sc_ast.FunctionDef) and n.name == "handle"]
            if len(handlers) == 1 and "issue_weekly" in sampler_defs:
                for branch in _sc_ast.walk(handlers[0]):
                    if not isinstance(branch, _sc_ast.If):
                        continue
                    condition = branch.test
                    if not (isinstance(condition, _sc_ast.Compare)
                            and isinstance(condition.left, _sc_ast.Name)
                            and condition.left.id == "action"
                            and len(condition.ops) == 1
                            and isinstance(condition.ops[0], _sc_ast.Eq)
                            and len(condition.comparators) == 1
                            and isinstance(condition.comparators[0], _sc_ast.Constant)
                            and condition.comparators[0].value == "paper_sample_weekly"):
                        continue
                    # This branch must route through the receipt-issuing
                    # operation, not directly to the former proposal-only API.
                    bindings = set()
                    for statement in branch.body:
                        if (isinstance(statement, _sc_ast.ImportFrom)
                                and statement.module == "weekly_baseline"
                                and statement.level == 0):
                            bindings.update(
                                alias.asname or alias.name for alias in statement.names
                                if alias.name == "issue_weekly")
                        elif isinstance(statement, _sc_ast.Return):
                            call = statement.value
                            if (isinstance(call, _sc_ast.Call)
                                    and isinstance(call.func, _sc_ast.Name)
                                    and call.func.id in bindings):
                                code_commands.add("paper_sample_weekly")
                            break
                        else:
                            # Unknown control flow is not proof of a live route.
                            break
        except (OSError, UnicodeError, SyntaxError, ValueError):
            pass

    missing_in_code = sorted(manifest_commands - code_commands)

    return {
        "status": "success",
        "declared_version": declared_version,
        "main_py_sha256": _sc_hash.sha256(_sc_raw).hexdigest(),
        "main_py_size": len(_sc_raw),
        "main_py_line_count": _sc_text.count("\n") + 1,
        "manifest_registered": len(manifest_commands),
        "code_branches": len(code_commands),
        "missing_in_code": missing_in_code,
        "missing_in_manifest_note": (
            "invocationCommands为注册说明非全集（29a普查判例），代码有而manifest未登记属常态"),
        "missing_in_manifest_count": len(code_commands - manifest_commands),
        "verdict": "MATCH" if not missing_in_code else "CODE_MISSING_COMMANDS",
        "hint": "" if not missing_in_code else (
            "manifest登记的命令在main.py中无分支——疑似版本回退或部分文件损坏，"
            "对照 ProjectForge 工程快照与 VCPBackup 外部备份核查"),
    }

def main():
    def _normalize_error_payload(payload):
        normalized = dict(payload)
        err_text = normalized.get("error")
        msg = normalized.get("message")
        code = normalized.get("error_code")
        reason = normalized.get("reason")
        hint = normalized.get("hint")
        if not isinstance(err_text, str) or not err_text.strip():
            parts = []
            if isinstance(msg, str) and msg.strip():
                parts.append(msg.strip())
            elif isinstance(reason, str) and reason.strip():
                parts.append(reason.strip())
            elif isinstance(code, str) and code.strip():
                parts.append(code.strip())
            if isinstance(hint, str) and hint.strip() and hint.strip() not in " ".join(parts):
                parts.append(hint.strip())
            normalized["error"] = " | ".join(parts) if parts else "operation_failed"
        if (not isinstance(msg, str) or not msg.strip()) and isinstance(normalized.get("error"), str):
            normalized["message"] = normalized["error"]
        if "code" not in normalized or normalized.get("code") is None:
            if isinstance(code, str) and code.strip():
                normalized["code"] = code.strip()
            elif isinstance(reason, str) and reason.strip():
                normalized["code"] = reason.strip()
        if "result" not in normalized or normalized.get("result") is None:
            details = {
                k: v for k, v in normalized.items()
                if k not in ("status", "error", "result") and v is not None
            }
            if details:
                normalized["result"] = details
        return normalized

    def _emit_stdio_output(out):
        if isinstance(out, dict):
            if out.get("status") == "error":
                out = _normalize_error_payload(out)
            elif (out.get("status") == "success"
                  and isinstance(out.get("result"), dict)
                  and out["result"].get("status") == "error"):
                out = dict(out, result=_normalize_error_payload(out["result"]))
        print(json.dumps(out, ensure_ascii=False, default=str, allow_nan=False))

    try:
        raw = sys.stdin.read().strip()
        if not raw:
            _emit_stdio_output({"status": "error", "error": "无输入", "message": "无输入"})
            return

        cmd = json.loads(raw)
        if not isinstance(cmd, dict):
            raise ValueError("command must be an object")
        # Raw requests may contain personal data or credentials. Do not persist.
        action = cmd.get("action", "") or cmd.get("command", "")
        symbol = cmd.get("symbol", "")
        symbols = cmd.get("symbols", [])
        # M10b-2026-09-08: symbols单复数容错 -- symbol含逗号且symbols缺省时自动路由
        if not symbols and isinstance(symbol, str) and "," in symbol:
            symbols = [s.strip() for s in symbol.split(",") if s.strip()]

        params = cmd.get("params", {})
        if isinstance(params, str):
            params_text = params
            try:
                params = json.loads(params)
                if not isinstance(params, dict):
                    raise ValueError("params JSON必须为对象")
            except Exception:
                # M10-2026-09-08: params静默降级总闸修复
                # 先试k=v逗号串解析, 仍失败则报错拒绝执行(不再静默吞成{})
                parsed = {}
                in_quote = False
                cur_key = ""
                cur_val = ""
                on_key = True
                saw_eq = False
                bad_seg = False
                for ch in params_text:
                    if ch == chr(34):
                        in_quote = not in_quote
                        continue
                    if ch == "=" and not in_quote and on_key:
                        on_key = False
                        saw_eq = True
                        continue
                    if ch == "," and not in_quote:
                        if cur_key.strip() and saw_eq:
                            parsed[cur_key.strip()] = cur_val.strip()
                        elif cur_key.strip():
                            bad_seg = True
                        cur_key = ""
                        cur_val = ""
                        on_key = True
                        saw_eq = False
                        continue
                    if on_key:
                        cur_key += ch
                    else:
                        cur_val += ch
                if cur_key.strip():
                    if saw_eq:
                        parsed[cur_key.strip()] = cur_val.strip()
                    else:
                        bad_seg = True
                if parsed and not bad_seg and not in_quote:
                    def _auto_type(s):
                        try:
                            return int(s)
                        except ValueError:
                            try:
                                return float(s)
                            except ValueError:
                                return s
                    params = {
                        k: (v if k == "request_id" else _auto_type(v))
                        for k, v in parsed.items()}
                else:
                    out = {"status": "error", "message": "params格式无效，须为JSON对象或合法k=v参数串"}
                    _emit_stdio_output(out)
                    return

        if not isinstance(params, dict):
            raise ValueError("params must be an object")
        if not isinstance(action, str) or not isinstance(symbol, str):
            raise ValueError("action and symbol must be strings")
        log("command received")

        if action == "realtime_quote":
            out = {"status": "success", "result": get_realtime_quote(symbol)}

        elif action == "batch_quotes":
            if not symbols:
                out = {"status": "success", "result": {"error": "batch_quotes需要symbols参数(逗号分隔,如: 601899,000807)"}}
            else:
                out = {"status": "success", "result": get_batch_quotes(symbols)}

        elif action == "kline_indicators":
            days = params.get("days", 120)
            include_bars = params.get("include_bars", False)
            if isinstance(include_bars, str):
                flag = include_bars.strip().lower()
                if flag not in ("true", "false", "1", "0"):
                    raise ValueError("invalid include_bars value")
                include_bars = flag in ("true", "1")
            if type(include_bars) is not bool:
                raise ValueError("include_bars must be a boolean")
            out = {"status": "success", "result": get_kline_with_indicators(
                symbol, days=days, include_bars=include_bars)}

        elif action == "risk_halt_reset":
            # 22c gate-2 manual lift - supervised use only (不进日报白名单)
            out = _risk_halt_reset(params.get("cleared_until"), params.get("reset_by"), params.get("evidence"))

        elif action == "position_size":
            # 22c 3/4 ATR sizer - entry可选, 支持区间上沿/固定止损/假设本金/多档对比
            out = _position_size(
                symbol,
                params.get("entry"),
                entry_high=params.get("entry_high"),
                stop_loss=params.get("stop_loss"),
                capital_override=params.get("capital_override"),
                cash_override=params.get("cash_override"),
                capital_tiers=params.get("capital_tiers"),
            )

        elif action == "stock_info":
            out = {"status": "success", "result": get_stock_info(symbol)}

        elif action == "capital_flow":
            out = {"status": "success", "result": get_capital_flow(symbol)}

        elif action == "sector_ranking":
            out = {"status": "success", "result": get_sector_ranking()}

        elif action == "full_analysis":
            kline = get_kline_with_indicators(symbol)
            quote = get_realtime_quote(symbol)

            if "error" in quote and "latest" in kline:
                recent = kline.get("recent_3days", [])
                lk = kline["latest"]
                quote = {"代码": symbol, "最新价": lk.get("收盘", 0), "涨跌幅": 0, "数据来源": "K线降级"}
                if len(recent) >= 2:
                    tc = recent[-1].get("收盘", 0)
                    yc = recent[-2].get("收盘", 0)
                    if yc > 0:
                        quote["涨跌幅"] = round((tc - yc) / yc * 100, 2)

            info = get_stock_info(symbol)
            flow = get_capital_flow(symbol)

            # 附加daily_basic到技术面（PE/PB/换手率/量比）
            basic = _get_daily_basic(symbol)
            if basic and "latest" in kline:
                kline["latest"]["PE_TTM"] = round(basic.get('pe_ttm', 0) or 0, 1)
                kline["latest"]["PB"] = round(basic.get('pb', 0) or 0, 2)
                kline["latest"]["换手率"] = round(basic.get('turnover_rate', 0) or 0, 2)
                kline["latest"]["量比"] = round(basic.get('volume_ratio', 0) or 0, 2)

            _fa_res = {"行情": quote, "技术面": kline, "基本面": info, "资金面": flow}
            try:
                from gl_growth_archive import recall_active_lessons
                _fa_ind = info.get("行业") if isinstance(info, dict) else None
                _fa_lessons = recall_active_lessons(PLUGIN_DIR, symbol=symbol, industry=_fa_ind, scenario="entry", limit=3)
                if _fa_lessons:
                    _fa_res["active_lessons"] = _fa_lessons
            except Exception:
                pass
            out = {"status": "success", "result": _fa_res}

        # ===== 新增命令 =====

        elif action == "scan_anomalies":
            out = {"status": "success", "result": scan_anomalies_enhanced(symbols if symbols else None)}

        elif action == "daily_report":
            out = {"status": "success", "result": daily_report()}

        elif action == "daily_brief":
            if symbol or symbols:
                out = {"status": "success", "result": {
                    "status": "blocked",
                    "reason": "daily_brief_uses_ledger_holdings_only",
                    "account_data_complete": False,
                }}
            else:
                out = {"status": "success",
                       "result": _daily_brief_dispatch(params)}

        elif action == "daily_pack":
            from gl_daily_pack import build_daily_pack
            out = {
                "status": "success",
                "result": build_daily_pack(PLUGIN_DIR, params, host=_daily_pack_host()),
            }

        elif action == "watchlist_add":
            name = cmd.get("name", "") or params.get("name", "")
            if not symbol:
                out = {"status": "error", "message": "缺少symbol参数"}
            else:
                out = {"status": "success", "result": watchlist_add(symbol, name)}

        elif action == "watchlist_remove":
            if not symbol:
                out = {"status": "error", "message": "缺少symbol参数"}
            else:
                out = {"status": "success", "result": watchlist_remove(symbol)}

        elif action == "pool_show":
            # 34c终池名单查询(卫星转发壳, 2026-10-19激活): funnel_daily只报diff统计, 全名单曾需FileOperator绕路——
            # 盘中任务禁FileOperator背景下ctrl_b采样断链, 挂壳修复. 本体pool_show.py(9/28), 零API零写纯读.
            p_date = params.get("date") or cmd.get("date", "")
            try:
                _r = subprocess.run([sys.executable, os.path.join(PLUGIN_DIR, "pool_show.py")] + ([str(p_date)] if p_date else []),
                                    capture_output=True, text=True, encoding="utf-8", timeout=30)
                out = ({"status": "success", "result": json.loads(_r.stdout)}
                       if _r.returncode == 0 else {"status": "error", "message": _r.stderr.strip()[-200:] or "pool_show failed"})
            except Exception as _e:
                out = {"status": "error", "message": "pool_show exec error: %s" % _e}
        elif action == "watchlist_show":
            out = {"status": "success", "result": watchlist_show()}

        elif action == "position_add":
            p_name = params.get("name") or cmd.get("name", "")
            p_cost = params.get("cost", cmd.get("cost", 0))
            p_shares = params.get("shares", cmd.get("shares", 0))
            p_stop = params.get("stop_loss", cmd.get("stop_loss", 0))
            p_target = params.get("target", cmd.get("target", 0))
            p_reason = params.get("reason") or cmd.get("reason", "")
            if not symbol or not p_cost or not p_shares:
                out = {"status": "error", "message": "缺少必要参数: symbol/cost/shares"}
            else:
                out = {"status": "success", "result": position_add(
                    symbol, p_name, p_cost, p_shares, p_stop, p_target, p_reason,
                    params.get("override_market"), params.get("override_budget"),
                    params.get("override_by"), params.get("override_reason"),
                    request_id=_booking_request_id(params, cmd),
                    judgment_id=params.get("judgment_id"))}

        elif action == "position_increase":
            out = {"status": "success", "result": position_increase(
                symbol,
                params.get("cost", cmd.get("cost")),
                params.get("shares", cmd.get("shares")),
                stop_loss=params.get("stop_loss", cmd.get("stop_loss")),
                target=params.get("target", cmd.get("target")),
                reason=params.get("reason", cmd.get("reason", "")),
                override_market=params.get("override_market", False),
                override_budget=params.get("override_budget", False),
                override_by=params.get("override_by"),
                override_reason=params.get("override_reason"),
                request_id=_booking_request_id(params, cmd),
                judgment_id=params.get("judgment_id"))}

        elif action == "position_close":
            p_price = params.get("sell_price", cmd.get("sell_price", 0))
            p_shares = params.get("shares", cmd.get("shares"))
            p_reason = params.get("reason") or cmd.get("reason", "")
            p_commission = params.get("commission", cmd.get("commission", 5))
            if not symbol or not p_price:
                out = {"status": "error", "message": "缺少必要参数: symbol/sell_price"}
            else:
                out = {"status": "success", "result": position_close(
                    symbol, p_price, p_shares, p_reason, p_commission,
                    request_id=_booking_request_id(params, cmd),
                    judgment_id=params.get("judgment_id"), exit_intent=params.get("exit_intent"))}

        elif action == "import_fill":
            # 已成交登记与策略评价分离；params对象，symbol顶层，request_id必填。
            # 明确 trade_date 且无成交时刻的人工确认走估算费用；旧精确时刻契约不变。
            from confirmed_fill import import_confirmed_fill
            _dated_fill = "trade_date" in params or "trade_date" in cmd
            _fill = {
                "request_id": _booking_request_id(params, cmd),
                "account_alias": "real",
                "execution_id": params.get("execution_id") or cmd.get("execution_id", ""),
                "symbol": symbol,
                "side": params.get("side") or cmd.get("side", ""),
                "executed_at": params.get("executed_at") or cmd.get("executed_at", ""),
                "price": params.get("price", cmd.get("price")),
                "shares": params.get("shares", cmd.get("shares")),
                "fee_mode": params.get("fee_mode", cmd.get("fee_mode", "estimated" if _dated_fill else "actual")),
                "total_fee": params.get("total_fee", cmd.get("total_fee")),
                "evidence_type": params.get("evidence_type") or cmd.get("evidence_type", "manual_confirmation"),
                "evidence_ref": params.get("evidence_ref") or cmd.get("evidence_ref", ""),
            }
            if _dated_fill:
                _fill["trade_date"] = params.get("trade_date", cmd.get("trade_date"))
            if params.get("judgment_id") is not None:
                _fill["judgment_id"] = params["judgment_id"]
            for _opt_key in ("name", "stop_loss", "target"):
                _opt_val = params.get(_opt_key, cmd.get(_opt_key))
                if _opt_val not in (None, ""):
                    _fill[_opt_key] = _opt_val
            if not symbol or not _fill["request_id"] or not _fill["side"]:
                out = {"status": "error", "message": "缺少必要参数: symbol/request_id/side"}
            else:
                out = {"status": "success", "result": import_confirmed_fill(
                    _fill,
                    paths={"positions": POSITIONS_PATH, "trades": TRADES_PATH, "account": ACCOUNT_PATH},
                    lock=DATA_LOCK, account_alias="real",
                    now=datetime.now().astimezone(),
                    assessor=_make_fill_assessor(), fee_estimator=_calc_fees)}

        elif action == "position_update":
            p_stop = params.get("stop_loss", cmd.get("stop_loss"))
            p_target = params.get("target", cmd.get("target"))
            if not symbol:
                out = {"status": "error", "message": "缺少symbol参数"}
            else:
                out = {"status": "success", "result": position_update(
                    symbol, p_stop, p_target, request_id=_booking_request_id(params, cmd),
                    reason=params.get("reason"), judgment_id=params.get("judgment_id"))}

        elif action == "position_show":
            out = {"status": "success", "result": position_show()}

        elif action == "trade_history":
            out = {"status": "success", "result": trade_history(symbol if symbol else None)}

        elif action == "trade_stats":
            out = {"status": "success", "result": trade_stats()}

        elif action == "portfolio_summary":
            out = {"status": "success", "result": portfolio_summary()}

        elif action == "account_set":
            p_capital = params.get("total_capital", 0)
            p_cash = params.get("available_cash")
            if not p_capital:
                out = {"status": "error", "message": "缺少参数: total_capital"}
            else:
                out = {"status": "success", "result": account_set(p_capital, p_cash)}

        elif action == "account_show":
            out = {"status": "success", "result": read_account()}

        elif action == "stock_screen":
            _ss_res = stock_screen(symbol)
            if isinstance(_ss_res, dict):
                try:
                    from gl_growth_archive import recall_active_lessons
                    _ss_ind = _ss_res.get("industry") or _ss_res.get("行业")
                    _ss_lessons = recall_active_lessons(PLUGIN_DIR, symbol=symbol, industry=_ss_ind, scenario="entry", limit=3)
                    if _ss_lessons:
                        _ss_res["active_lessons"] = _ss_lessons
                except Exception:
                    pass
            out = {"status": "success", "result": _ss_res}

        elif action == "market_check":
            out = {"status": "success", "result": market_check()}

        elif action == "index_realtime":
            p_indices = params.get("indices")
            if p_indices is None and symbols:
                p_indices = symbols
            out = {"status": "success", "result": index_realtime(p_indices)}

        elif action == "lhb_detail":
            p_days = params.get("days", 5)
            out = {"status": "success", "result": _ak_lhb_detail(symbol, p_days)}

        elif action == "block_trade":
            p_days = params.get("days", 5)
            out = {"status": "success", "result": _ak_block_trade(symbol, p_days)}

        elif action == "share_unlock":
            out = {"status": "success", "result": _ak_share_unlock()}

        elif action == "earnings_forecast":
            p_date = params.get("date", "")
            forecast_data, report_date = _ak_earnings_forecast(p_date if p_date else None)
            out = {"status": "success", "result": {"report_date": report_date, "count": len(forecast_data), "records": forecast_data}}

        elif action == "scan_events":
            p_days = params.get("days", 5)
            out = {"status": "success", "result": scan_events(symbols if symbols else None, p_days)}

        elif action == "sentiment_scan":
            out = {"status": "success", "result": sentiment_scan(symbol if symbol else None, symbols if symbols else None)}

        elif action == "sentiment_rank":
            try:
                rank_records = _ak_sentiment_market_rank()
                out = {"status": "success", "result": {
                    "count": len(rank_records), "records": rank_records}}
            except Exception:
                out = {"status": "success", "result": {
                    "status": "error",
                    "error": "全市场人气排名数据不可用，不能确认榜单",
                    "error_code": "sentiment_rank_unavailable",
                    "coverage_complete": False}}

        elif action == "stress_test":
            p_scenario = params.get("scenario", "crash_2015")
            p_custom = params.get("custom_drop")
            out = {"status": "success", "result": stress_test(p_scenario, None, p_custom)}

        elif action == "sector_rotation":
            out = {"status": "success", "result": sector_rotation()}

        elif action == "market_temperature":
            out = {"status": "success", "result": market_temperature()}

        elif action == "trade_stats_monthly":
            out = {"status": "success", "result": trade_stats_monthly()}

        elif action == "update_trailing_stops":
            out = {"status": "success", "result": update_trailing_stops()}

        elif action == "backtest":
            p_start = params.get("start_date", "20240101")
            p_end = params.get("end_date", "20241231")
            p_strategy = params.get("strategy", "ma_cross")
            p_capital = params.get("initial_capital", 100000)
            out = {"status": "success", "result": backtest(symbol, p_start, p_end, p_strategy, p_capital)}

        elif action == "valuation_percentile":
            p_years = int(params.get("years", 5))
            result = _get_valuation_percentile(symbol, p_years)
            if result:
                out = {"status": "success", "result": result}
            else:
                out = {"status": "error", "message": f"无法获取{symbol}的历史估值数据"}

        elif action == "harvest_judgments":
            # 22a: judgment ledger harvest wrapper (决策: 翔 2026-09-03 "能用插件实现的需求尽量用插件")
            # subprocess keeps harvest_judgments.py independently runnable; PYTHONIOENCODING guards
            # CJK filenames on Windows pipes (GBK default); 110s timeout guards stuck scans (L7: 10s below plugin comm timeout).
            import subprocess as _sp
            try:
                _env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
                _p = _sp.run(
                    [sys.executable, os.path.join(PLUGIN_DIR, "harvest_judgments.py")],
                    capture_output=True, text=True, encoding="utf-8",
                    timeout=110, cwd=PLUGIN_DIR, env=_env)  # L7: 10s headroom below plugin comm timeout so subprocess timeout error returns intact (Nova audit round 3)
                _raw = (_p.stdout or "").strip()
                try:
                    _rpt = json.loads(_raw)
                    if not isinstance(_rpt, dict):
                        raise ValueError("harvest report must be an object")
                except (ValueError, TypeError):
                    _rpt = {"status": "error", "error_code": "invalid_harvest_report",
                            "message": "收割子进程未返回有效对象报告；请核对账本及水位线"}
                _rpt["exit_code"] = _p.returncode
                _rpt["stderr_present"] = bool(_p.stderr)
                _failed = (
                    _p.returncode != 0 or bool(_rpt.get("error"))
                    or _rpt.get("status") in ("error", "fail", "failed", "blocked"))
                out = {"status": "error" if _failed else "success", "result": _rpt}
            except Exception:
                out = {"status": "error", "error_code": "harvest_execution_failed",
                       "message": "收割执行失败或超时；可能已有部分产物，请核对状态后再重试"}

        elif action == "exemption_check":
            # #27-③ (2026-09-13 观澜): _exemption_check本为模块级函数(L3278), 本分支仅暴露为可独立调用
            # 单票弱市豁免三证明查询: 板块庇护/个股独立/资金续流 —— batch_screen与单票共用此函数(单一事实源)
            # 闸内调用链 position_add→_market_factor→_exemption_check 零改动
            _sym_exp = str(cmd.get("symbol", "") or params.get("symbol", "")).strip()
            if not (_sym_exp.isdigit() and len(_sym_exp) == 6):
                out = {"status": "error", "message": "exemption_check需要symbol参数(六位代码, 如601899)"}
            else:
                out = {"status": "success", "result": _exemption_check(_sym_exp),
                       "note": "弱市豁免三证明查询; rotation数据滞后约2交易日, 结果带时点性; 仅空头市场有意义(多头全场1.0系数)"}

        elif action == "oversold_screen":
            import gl_screening as _gl_os
            _os_syms = params.get("symbols", cmd.get("symbols", symbol))
            _os_mode = params.get("mode", "short_rebound")
            _os_res = _gl_os.oversold_screen(_os_syms, mode=_os_mode)
            if isinstance(_os_res, dict) and _os_res.get("status") != "error":
                try:
                    from gl_growth_archive import recall_active_lessons
                    _os_sym_list = _os_syms if isinstance(_os_syms, list) else ([_os_syms] if isinstance(_os_syms, str) else None)
                    _os_lessons = recall_active_lessons(PLUGIN_DIR, symbols=_os_sym_list, scenario="entry", limit=3)
                    if _os_lessons:
                        _os_res["active_lessons"] = _os_lessons
                except Exception:
                    pass
            out = ({"status": "error", "message": _os_res.get("message", "oversold_screen失败"), "result": _os_res}
                   if _os_res.get("status") == "error"
                   else {"status": "success", "result": _os_res})

        elif action == "blind_eval":
            import gl_blind_eval as _be
            out = {"status": "success", "result": _be.blind_eval_dispatch(PLUGIN_DIR, params)}

        elif action == "swap_compare":
            import gl_swap_compare as _sc
            if params.get("mode") == "equal_cash_release":
                out = _sc.compare_equal_cash_release(
                    params.get("holdings"),
                    params.get("target_cash_cny"),
                    horizon_days=params.get("horizon_days", 20),
                    cash_yield_ann=params.get("cash_yield_ann", 0.015),
                    slippage_bps=params.get("slippage_bps", 10.0),
                )
            else:
                out = _sc.compare_swap(
                    params.get("current_holding"),
                    params.get("candidate"),
                    horizon_days=params.get("horizon_days", 20),
                    cash_yield_ann=params.get("cash_yield_ann", 0.015),
                    slippage_bps=params.get("slippage_bps", 10.0),
                    no_trade_buffer_pct=params.get("no_trade_buffer_pct", 1.5),
                    trim_shares=params.get("trim_shares"),
                    trim_ratio=params.get("trim_ratio"),
                )

        elif action == "batch_screen":
            # #27 批量三问 (2026-09-13): symbols支持数组(JSON)与逗号串(k=v)双形态
            _brief_view = None
            _brief_context = None
            if any(k in params or k in cmd for k in (
                    "view", "expand", "evidence_digest", "report_date")):
                import gl_brief_batch as _brief_batch
                from gl_brief_screen import BatchEvidenceError
                try:
                    _brief_view = _brief_batch.parse_view(params, cmd)
                except BatchEvidenceError as exc:
                    _emit_stdio_output(_brief_batch.blocked(str(exc)))
                    return
            _syms = params.get("symbols", cmd.get("symbols", ""))
            _wf = params.get("with_flow", True)
            _we = params.get("with_exemption", False)  # 会审裁决②: 默认false要开显式传
            _compact = params.get("compact", cmd.get("compact", False))
            # M13 fix (Nova r12): M10的auto_type对k=v布尔留字符串, "false"在Python是truthy——
            # 显式转换防语义反转(想关的人传false实际开着, 与裁决②精神相反的暗门)
            if isinstance(_wf, str):
                _wf = _wf.lower() not in ("false", "0", "no")
            if isinstance(_we, str):
                _we = _we.lower() not in ("false", "0", "no")
            if isinstance(_compact, str):
                _compact = _compact.lower() not in ("false", "0", "no", "")
            else:
                _compact = bool(_compact)
            # M15-2026-09-21 (翔批21:27授权): 批量三问框架路径异步化(funnel_daily同款模式)
            # 根治裸壳: 十连验证main.py清白, 病灶在框架收割层, 同步stdout单发慢回必死.
            # 毫秒级回running+后台runner跑真身+同参数批号缓存, 原函数本体零改动.
            import hashlib as _h15, subprocess as _sp15
            if isinstance(_syms, int) and not isinstance(_syms, bool):
                _syms = str(_syms)
            if isinstance(_syms, str):
                _symlist = [s.strip() for s in _syms.split(",") if s.strip()]
            else:
                _symlist = [str(s).strip() for s in (_syms or []) if str(s).strip()]
            _symlist = [s for s in _symlist if s.isdigit() and len(s) == 6]
            if len(_symlist) > 30:
                _msg15 = "每批最多30只，请拆批；未启动后台筛选"
                out = {"status": "error", "error": _msg15,
                       "message": _msg15,
                       "requested_count": len(_symlist), "max_batch": 30,
                       "result": {"message": _msg15, "requested_count": len(_symlist), "max_batch": 30}}
                _emit_stdio_output(out)
                return
            if not _symlist:
                out = {"status": "error", "message": "symbols为空或格式无效(需六位代码, 逗号分隔或数组)"}
            else:
                from bank_provision import inputs_fingerprint
                try:
                    _bank_inputs15 = inputs_fingerprint(PLUGIN_DIR)
                except (OSError, ValueError):
                    _msg15b = "银行拨备输入无法读取；未复用缓存或启动批量筛选"
                    _emit_stdio_output({"status": "error", "error": _msg15b,
                                        "message": _msg15b, "result": {"message": _msg15b}})
                    return
                _key15 = _h15.md5(("flow-v2-batch-v8-q5-bank-inputs-v1-fina-disclosed-v1-roe-growth-unknown-v1|" + _bank_inputs15 + "|" + "|".join(_symlist) + "|" + str(bool(_wf)) + "|" + str(bool(_we))).encode("utf-8")).hexdigest()[:10]
                if _brief_view is not None:
                    try:
                        _brief_context = _brief_batch.batch_context(
                            _brief_view, _bank_inputs15, _generate_fv_hash())
                        _key15 = _brief_batch.cache_key(_brief_context)
                    except BatchEvidenceError as exc:
                        _emit_stdio_output(_brief_batch.blocked(str(exc)))
                        return
                _rpath = os.path.join(PLUGIN_DIR, "market_data", "batch_result_" + _key15 + ".json")
                _res15 = None
                if os.path.exists(_rpath):
                    try:
                        if time.time() - os.path.getmtime(_rpath) < 600:
                            with open(_rpath, "r", encoding="utf-8") as _f15:
                                _res15 = json.load(_f15)
                            _res15["source"] = "cache"
                    except Exception:
                        _res15 = None
                # M17b + 2026-12-08 根治: 用 OS 文件锁判定 runner 存活，避免 170s 死等与超时后重复 spawn 叠加
                _mdir15 = os.path.join(PLUGIN_DIR, "market_data")
                _lock15_path = os.path.join(_mdir15, "batch_" + _key15 + ".lock")
                _launch15_path = os.path.join(_mdir15, "batch_" + _key15 + ".launching")
                _runner_alive15 = False
                if _res15 is None and os.path.isdir(_mdir15):
                    from filelock import FileLock as _FL15, Timeout as _FLT15
                    _probe15 = _FL15(_lock15_path, timeout=0)
                    try:
                        _probe15.acquire()
                        _probe15.release()
                    except _FLT15:
                        _runner_alive15 = True
                    if (not _runner_alive15 and os.path.exists(_launch15_path)
                            and (time.time() - os.path.getmtime(_launch15_path)) < 15):
                        _runner_alive15 = True
                    if _runner_alive15:
                        for _w15 in range(5):
                            time.sleep(5)
                            if (os.path.exists(_rpath)
                                    and time.time() - os.path.getmtime(_rpath) < 600):
                                try:
                                    with open(_rpath, "r", encoding="utf-8") as _f15:
                                        _res15 = json.load(_f15)
                                    _res15["source"] = "cache"
                                except Exception:
                                    _res15 = None
                                break
                            try:
                                _probe15.acquire()
                                _probe15.release()
                                if (not os.path.exists(_launch15_path)
                                        or (time.time() - os.path.getmtime(_launch15_path)) >= 15):
                                    _runner_alive15 = False
                                    break
                            except _FLT15:
                                pass
                if _res15 is not None:
                    if _brief_view is not None:
                        try:
                            if inputs_fingerprint(PLUGIN_DIR) != _bank_inputs15:
                                raise BatchEvidenceError("bank_inputs_changed")
                            _screen_report = _brief_batch.project_cached(
                                _res15, view=_brief_view, context=_brief_context,
                                resolve_code=_ts_code)
                            out = {"status": "success", "result": _screen_report}
                        except BatchEvidenceError as exc:
                            out = _brief_batch.blocked(str(exc))
                        except (KeyError, TypeError, ValueError, OSError, ArithmeticError):
                            out = _brief_batch.blocked("invalid_brief_cache")
                    elif _compact and isinstance(_res15, dict):
                        _reject_keys = (
                            "symbol", "verdict", "reason", "screening_scope", "q5_state",
                            "close", "pe", "pb", "rsi6", "roe", "or_yoy", "style_group", "flow_2d_sum",
                        )
                        _proj = dict(_res15)
                        if isinstance(_res15.get("summary"), list):
                            _csum = []
                            for _it in _res15["summary"]:
                                if not isinstance(_it, dict):
                                    _csum.append(_it)
                                elif _it.get("verdict") == "PASS":
                                    _csum.append({
                                        _k: _v for _k, _v in _it.items()
                                        if _k != "screening_contract"
                                        and not (_k in ("warnings", "missing_financial_inputs") and _v == [])
                                        and not (_k == "bank_provision_check" and _v is None)
                                    })
                                else:
                                    _row = {
                                        _k: _it[_k] for _k in _reject_keys
                                        if _k in _it and (_k in ("symbol", "verdict", "reason") or _it[_k] is not None)
                                    }
                                    if _it.get("warnings"):
                                        _row["warnings"] = _it["warnings"]
                                    _csum.append(_row)
                            _proj["summary"] = _csum
                        if isinstance(_res15.get("details_pass"), list):
                            _cdet = []
                            for _it in _res15["details_pass"]:
                                if not isinstance(_it, dict):
                                    _cdet.append(_it)
                                    continue
                                _ent = {_k: _v for _k, _v in _it.items() if _k != "summary"}
                                if "symbol" not in _ent:
                                    _sym0 = (_it.get("summary") or {}).get("symbol") if isinstance(_it.get("summary"), dict) else None
                                    if not _sym0 and isinstance(_it.get("full"), dict):
                                        _sym0 = _it["full"].get("symbol")
                                    if _sym0:
                                        _ent["symbol"] = _sym0
                                _cdet.append(_ent)
                            _proj["details_pass"] = _cdet
                        _proj["compact"] = True
                        out = {"status": "success", "result": _proj}
                    else:
                        out = {"status": "success", "result": _res15}
                elif _runner_alive15:
                    out = {"status": "success", "result": {
                        "status": "running", "already_running": True,
                        "batch_id": _key15, "count": len(_symlist),
                        "note": "后台runner仍在运行中，未重复启动；请稍后同参数再取缓存结果"}}
                elif _brief_view is not None and _brief_view["view"] == "evidence":
                    out = _brief_batch.blocked("original_batch_cache_unavailable")
                else:
                    _request15 = {
                        "symbols": _symlist, "with_flow": bool(_wf),
                        "with_exemption": bool(_we), "out_path": _rpath,
                        "bank_inputs_fingerprint": _bank_inputs15,
                    }
                    if _brief_context is not None:
                        _request15["brief_context"] = _brief_context
                    _reqj = json.dumps(_request15, ensure_ascii=False)
                    _env15 = {**os.environ, "PYTHONIOENCODING": "utf-8"}
                    try:
                        if not os.path.isdir(_mdir15):
                            os.makedirs(_mdir15)
                        with open(_launch15_path, "w", encoding="utf-8") as _lmf:
                            _lmf.write(str(time.time()))
                        with open(os.path.join(_mdir15, "batch_" + _key15 + ".log"), "w", encoding="utf-8") as _lfo:
                            with open(os.path.join(_mdir15, "batch_" + _key15 + "_err.log"), "w", encoding="utf-8") as _lfe:
                                _sp15.Popen([sys.executable, os.path.join(PLUGIN_DIR, "batch_runner.py"), _reqj],
                                            stdout=_lfo, stderr=_lfe, cwd=PLUGIN_DIR, env=_env15,
                                            **({"creationflags": 0x00000008} if sys.platform == "win32" else {}))
                        out = {"status": "success", "result": {"status": "running", "batch_id": _key15, "count": len(_symlist), "note": "后台runner已起跑(含库导入约20-40s, 30只约2-3分钟); 同参数重发本命令即取缓存结果; 缓存10分钟新鲜期, 过期自动重跑"}}
                    except Exception as _e15:
                        try:
                            if os.path.exists(_launch15_path):
                                os.remove(_launch15_path)
                        except OSError:
                            pass
                        out = {"status": "error", "message": "runner起跑失败: " + str(_e15)[:120]}

        elif action == "settle_results":
            # 23d收尾 (2026-09-20): 到期判断结算包装为action, 挂日报步骤2.85
            # subprocess保持脚本独立可跑(dry-run/手动); 结算=本地kline库计算秒级, timeout 110s兜底
            import subprocess as _sp
            try:
                _env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
                _p = _sp.run(
                    [sys.executable, os.path.join(PLUGIN_DIR, "settle_results.py")],
                    capture_output=True, text=True, encoding="utf-8",
                    timeout=110, cwd=PLUGIN_DIR, env=_env)
                _raw = (_p.stdout or "").strip()
                try:
                    _rpt = json.loads(_raw)
                    if not isinstance(_rpt, dict):
                        raise ValueError("settlement report must be an object")
                except (ValueError, TypeError):
                    _rpt = {"status": "error", "error_code": "invalid_settlement_report",
                            "message": "结算子进程未返回有效对象报告；请先核对结果账本"}
                _rpt["exit_code"] = _p.returncode
                _rpt["stderr_present"] = bool(_p.stderr)
                _failed = (
                    _p.returncode != 0 or bool(_rpt.get("error"))
                    or _rpt.get("status") in ("error", "fail", "failed", "blocked"))
                out = {"status": "error" if _failed else "success", "result": _rpt}
            except Exception:
                out = {"status": "error", "error_code": "settlement_execution_failed",
                       "message": "结算执行失败或超时；先核对结果账本，勿据失败回执断言未写入"}

        elif action == "funnel_daily":
            # V4.3.1 异步化 2026-09-09 翔批: 死锁三角(本体~180s > timeout 110s > 通信墙60s)根治
            # 四路径状态机: A产物在->缓存秒回 / B无产物->后台起跑+秒回running / C运行中->秒回进度 / D标记>10min->僵尸自愈
            # 原则: 产物文件是唯一事实源, 回执只报状态. 日期通道: params.date 或 command暗门(8位数字, 兼容Nova r8旧约)
            import subprocess as _sp
            import datetime as _dt
            try:
                _env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
                _date = None
                if "date" in params:
                    _d = str(params["date"]).strip()
                    if (len(_d) != 8 or not _d.isascii() or not _d.isdigit()
                            or _dt.datetime.strptime(_d, "%Y%m%d").strftime("%Y%m%d") != _d):
                        raise ValueError("invalid requested funnel date")
                    _date = _d
                _cmd_field = str(cmd.get("command", "") or "")
                if not _date and _cmd_field.strip() and _cmd_field != "funnel_daily":
                    _d = _cmd_field.strip()
                    if len(_d) == 8 and _d.isdigit():
                        _date = _d
                if not _date:
                    _date = _dt.date.today().strftime("%Y%m%d")

                _prod = os.path.join(PLUGIN_DIR, "market_data", f"final_pool_{_date}.json")
                _run_flag = os.path.join(PLUGIN_DIR, "market_data", f".funnel_running_{_date}")

                if os.path.exists(_prod):
                    # Validate the source of truth BEFORE considering a log summary.
                    with open(_prod, "r", encoding="utf-8") as _f:
                        _cached_pool = json.load(_f)
                    if not isinstance(_cached_pool, dict):
                        raise ValueError("invalid cached pool")
                    _cached_meta = _cached_pool.get("_meta")
                    _cached_items = _cached_pool.get("items")
                    if (not isinstance(_cached_meta, dict)
                            or _cached_meta.get("trade_date") != _date
                            or not isinstance(_cached_items, list)):
                        raise ValueError("cached pool date or structure invalid")
                    _cached_codes = set()
                    for _item in _cached_items:
                        if (not isinstance(_item, dict)
                                or not isinstance(_item.get("code"), str)
                                or not _item["code"]
                                or _item["code"] in _cached_codes):
                            raise ValueError("invalid cached pool item")
                        _cached_codes.add(_item["code"])
                    if _cached_meta.get("financial_policy") != "cashflow-v2":
                        _emit_stdio_output({
                            "status": "error",
                            "error_code": "obsolete_financial_pool",
                            "result": {
                                "status": "blocked", "source": "cache",
                                "trade_date": _date,
                                "usable_for_selection": False,
                                "requires_rebuild": True,
                                "message": "终池使用旧财务公式或版本不明；原文件保留，仅供查档，须按cashflow-v2重新生成"}
                        })
                        return
                    from pathlib import Path as _RefreshPath
                    from funnel_daily import ensure_financial_refresh as _ensure_fina_refresh
                    _refresh_status = _ensure_fina_refresh(
                        _date, data_dir=_RefreshPath(PLUGIN_DIR) / "market_data",
                        base=_RefreshPath(PLUGIN_DIR))
                    # A log is supplementary, never evidence that a pool is valid.
                    _summary = None
                    for _flog in (os.path.join(PLUGIN_DIR, "logs", f"funnel_{_date}.log"),
                                  os.path.join(PLUGIN_DIR, "logs", f"funnel_{_date[4:]}.log"),
                                  os.path.join(PLUGIN_DIR, f"funnel_{_date}.log"),
                                  os.path.join(PLUGIN_DIR, f"funnel_{_date[4:]}.log")):
                        if os.path.exists(_flog):
                            try:
                                with open(_flog, "r", encoding="utf-8") as _f:
                                    _lines = [l.strip() for l in _f if l.strip()]
                                if _lines:
                                    _summary = json.loads(_lines[-1])
                                    break
                            except Exception:
                                _summary = None
                    if (isinstance(_summary, dict)
                            and _summary.get("status") == "ok"
                            and _summary.get("trade_date") == _date
                            and type(_summary.get("final")) is int
                            and _summary["final"] == len(_cached_items)):
                        _summary["source"] = "cache"
                        _summary["financial_refresh"] = _refresh_status
                        _summary["fina_source"] = _cached_meta.get("fina_source")
                        _summary["financial_quality"] = _cached_meta.get("financial_quality") or {
                            "status": "unknown", "reason": "artifact_quality_missing"}
                        _summary["point_in_time_verified"] = _cached_meta.get(
                            "point_in_time_verified", False)
                        _summary["historical_use_warning"] = _cached_meta.get(
                            "historical_use_warning",
                            "历史时点可得性未验证，不得作为无前视偏差回测证据")
                        out = {"status": "success", "result": _summary}
                    else:
                        try:
                            _meta = _cached_meta
                            _items = _cached_items
                            out = {"status": "success", "result": {"status": "ok", "source": "cache",
                                   "trade_date": _meta.get("trade_date", _date),
                                   "l1": _meta.get("l1"), "l2": _meta.get("l2"), "fina_pool": _meta.get("fina_pool"),
                                   "final_count": len(_items),
                                   "pool_name": "候选池",  # 命名约定(翔2026-09-14): 三层池=候选池->观察池(watchlist)->持仓
                                   "fina_source": _meta.get("fina_source"), "prev_pool_date": _meta.get("prev_pool_date"),
                                   "financial_refresh": _refresh_status,
                                   "financial_quality": _meta.get("financial_quality") or {
                                       "status": "unknown", "reason": "artifact_quality_missing"},
                                   "point_in_time_verified": _meta.get("point_in_time_verified", False),
                                   "historical_use_warning": _meta.get(
                                       "historical_use_warning",
                                       "历史时点可得性未验证，不得作为无前视偏差回测证据")}}
                        except Exception as _e:
                            out = {"status": "success", "result": {"status": "error", "trade_date": _date, "message": f"产物损坏: {str(_e)[:80]}"}}
                else:
                    _need_start = True
                    _note = None
                    if os.path.exists(_run_flag):
                        try:
                            _age = time.time() - os.path.getmtime(_run_flag)
                        except Exception:
                            _age = 99999.0
                        if _age <= 600:  # L14注记(Nova r11): mtime年龄依赖系统时钟稳定, NTP跳变可致误判重跑(观察级, Windows低概率)
                            # 路径C: 仍在跑
                            _need_start = False
                            out = {"status": "success", "result": {"status": "running", "trade_date": _date, "elapsed_min": round(_age / 60, 1), "note": "产物落盘后再调用本命令取缓存报告"}}
                        else:
                            # 路径D: 僵尸 - 清标记落到B重跑
                            try:
                                os.remove(_run_flag)
                            except Exception:
                                pass
                            _note = f"前次标记超{int(_age / 60)}分钟无产物, 疑似僵尸已清理, 重跑"
                    if _need_start:
                        # 路径B: 冷启动 - 写标记+后台起跑(DETACHED, 父进程退出不杀子)+秒回
                        _lf = _ef = None  # L13 fix (Nova r11): Popen异常时句柄也关 - finally统一收口, 成功/失败两态都关且只关一次
                        try:
                            with open(_run_flag, "w", encoding="utf-8") as _f:
                                _f.write(_dt.datetime.now().isoformat())
                            _log_dir = os.path.join(PLUGIN_DIR, "logs")
                            os.makedirs(_log_dir, exist_ok=True)
                            _flog = os.path.join(_log_dir, f"funnel_{_date}.log")
                            _lf = open(_flog, "w", encoding="utf-8")
                            _ef = open(_flog[:-4] + "_err.log", "w", encoding="utf-8")
                            _sp.Popen([sys.executable, os.path.join(PLUGIN_DIR, "funnel_daily.py"), _date],
                                      stdout=_lf, stderr=_ef, cwd=PLUGIN_DIR, env=_env,
                                      **({"creationflags": 0x00000008} if sys.platform == "win32" else {}))
                            _res = {"status": "running", "trade_date": _date,
                                        "note": f"已后台起跑, 约3分钟产物落盘(final_pool_{_date}.json), 再调用本命令走缓存路径取报告"}
                            if _note:
                                _res["restart"] = _note
                            out = {"status": "success", "result": _res}
                        except Exception as _pe:
                            try:
                                os.remove(_run_flag)
                            except Exception:
                                pass
                            out = {"status": "success", "result": {"status": "error", "trade_date": _date, "message": f"后台起跑失败: {str(_pe)[:80]}"}}
                        finally:
                            # L13 fix (Nova r11): 成功/异常两态句柄统一收口
                            if _lf is not None:
                                _lf.close()
                            if _ef is not None:
                                _ef.close()
            except Exception as _e:
                out = {"status": "error", "message": f"funnel_daily failed: {str(_e)[:120]}"}

        elif action == "paper_todo":
            from gl_paper_todo import paper_todo_command
            report = paper_todo_command(
                PLUGIN_DIR, DATA_LOCK, symbol=symbol or None, params=params)
            out = {"status": "success", "result": report}

        elif action.startswith("paper_"):
            # GL-JCL批1: paper_前缀命令转paper_trading.handle (转发壳, 45注册分支零接触, 29a diff可验)
            # b329: 统一传输层包装——handle业务状态(added/closed/rejected/deferred/error)进result, 与position_add包装同款;
            # 裸字典无顶层status会被VCP插件协议判invalid (15:40 paper_portfolio首测实锤)
            out = {"status": "success", "result": _paper_dispatch(action, params, symbol, cmd)}

        elif action in ("alert_reserve", "alert_delivery_ack"):
            from alert_cooldowns import (
                acknowledge_delivery, alert_now, reserve_delivery)
            from exit_plan_monitor import monitoring_basis, monitoring_scope, read_plan_source
            from filelock import Timeout

            try:
                with DATA_LOCK.acquire(timeout=5):
                    holdings = read_positions()
                    watched = {row.get("code") for row in read_watchlist()}
                    plan_source = (read_plan_source(PLUGIN_DIR, "real")
                                   if os.environ.get("GUANLAN_EXIT_PLAN_MONITOR_ENABLED") == "1"
                                   else None)
                    basis_at = alert_now()

                    def is_current(event):
                        sym = event["symbol"]
                        if event["domain"] == "entry":
                            from gl_recommendations import current_entry_alert
                            return current_entry_alert(
                                event, PLUGIN_DIR, DATA_LOCK, now=alert_now())
                        if event["domain"] == "watchlist":
                            return event["scope"] is None and sym in watched
                        active = [row for row in holdings if row.get("symbol") == sym
                                  and row.get("status") == "active"]
                        if len(active) != 1:
                            return False
                        basis = (monitoring_basis(active[0], plan_source, domain="real",
                                                  as_of=basis_at)
                                 if plan_source is not None else None)
                        return monitoring_scope(active[0], basis) == event["scope"]

                    if action == "alert_reserve":
                        if "entry_review" in params:
                            if (set(params) != {"channel", "entry_review"}
                                    or not isinstance(params["entry_review"], dict)):
                                raise ValueError("invalid entry reservation fields")
                            delivery = reserve_delivery(
                                None, params.get("channel"), is_current=is_current,
                                entry_review=params["entry_review"])
                        else:
                            delivery = reserve_delivery(
                                params.get("events"), params.get("channel"),
                                is_current=is_current)
                    else:
                        delivery = acknowledge_delivery(
                            params.get("channel"), params.get("attempt_id"),
                            params.get("outcome"), is_current=is_current)
                out = {"status": "success", "result": delivery}
            except (Timeout, OSError, ValueError, TypeError, KeyError, OverflowError):
                out = {"status": "success", "result": {
                    "status": "blocked", "retry_send": False,
                    "reason": "告警状态或参数无法核验；先查原回执，不要重发"}}

        elif action == "alert_ack":
            # Compatibility only: writes a legacy receipt, never queries state.
            from alert_cooldowns import register_ack
            from filelock import Timeout

            _ack_domain = str(params.get("domain") or "watchlist")
            _ack_symbol = str(symbol or params.get("symbol") or "")
            if _ack_domain not in ("position", "watchlist") or not _ack_symbol:
                out = {"status": "error", "message": "alert_ack需要domain(position|watchlist)与symbol"}
            else:
                try:
                    _ack_key = register_ack(_ack_domain, _ack_symbol,
                                            str(params.get("anomaly_type") or ""),
                                            params.get("price"))
                    out = {"status": "success", "result": {
                        "acked": _ack_key, "cooldown_registered": True,
                        "note": "冷却自登记时刻起算; critical 60min/high至半场结束"}}
                except (Timeout, OSError, ValueError):
                    out = {"status": "error", "message": "冷却登记未能确认；核对送达回执，不要重发"}

        elif action == "judgment_preflight":
            from gl_brief_contracts import judgment_preflight

            if symbols:
                report = {"status": "rejected", "reason": "single_top_level_symbol_required",
                          "recorded": False}
            else:
                report = judgment_preflight(symbol, params)
                if isinstance(report, dict):
                    try:
                        from gl_growth_archive import build_calibration_self_check, recall_active_lessons
                        _al = recall_active_lessons(PLUGIN_DIR, symbol=symbol, scenario="entry", limit=3)
                        if _al:
                            report["active_lessons"] = _al
                        _csc = build_calibration_self_check(
                            PLUGIN_DIR,
                            direction=params.get("direction") if isinstance(params, dict) else None,
                            probability=params.get("probability") if isinstance(params, dict) else None,
                        )
                        if _csc:
                            report["calibration_self_check"] = _csc
                    except Exception:
                        pass
            out = {"status": "success", "result": report}

        elif action in ("judgment_record", "review_submit"):
            from decision_audit import judgment_record, review_submit
            from filelock import Timeout
            from request_receipts import ReceiptConflict
            from ledger_recovery import RecoveryError

            try:
                if action == "judgment_record":
                    report = judgment_record(
                        PLUGIN_DIR, DATA_LOCK, symbol, params,
                        agent=os.environ.get("GUANLAN_AGENT_NAME") or "观澜",
                        model_version=os.environ.get("GUANLAN_MODEL_VERSION") or "glm-5.3",
                        framework_hash=_generate_fv_hash())
                else:
                    report = review_submit(PLUGIN_DIR, DATA_LOCK, params)
                    if isinstance(report, dict) and report.get("status") == "recorded" and not report.get("replayed"):
                        try:
                            from gl_growth_archive import ingest_trade_review_hypothesis
                            _gl_res = ingest_trade_review_hypothesis(
                                PLUGIN_DIR, DATA_LOCK, review_report=report, params=params,
                            )
                            if _gl_res and isinstance(_gl_res.get("record"), dict):
                                report["growth_trial_lesson_id"] = _gl_res["record"].get("lesson_id")
                        except Exception:
                            pass
            except CommittedOutcomeError:
                report = {"status": "committed_needs_reconciliation",
                          "committed": True, "retry_safe": False,
                          "message": "事务已提交但清理异常；先核对原请求，勿更换请求编号重试"}
            except ReceiptConflict:
                report = {"status": "conflict", "reason": "request_id_conflict"}
            except Timeout:
                report = {"status": "blocked", "reason": "ledger_busy"}
            except (OSError, RecoveryError, json.JSONDecodeError):
                report = {"status": "unavailable", "reason": "audit_storage_unavailable",
                          "message": "账本或恢复状态无法确认；先核对原请求，勿更换编号重试"}
            except (ValueError, TypeError, OverflowError):
                report = {"status": "rejected", "reason": "invalid_input_or_evidence",
                          "message": "参数、目标持仓或证据未通过校验"}
                if action == "judgment_record":
                    from gl_brief_contracts import judgment_field_issues
                    field_issues = judgment_field_issues(symbol, params)
                    if field_issues:
                        report["issues"] = field_issues
            out = {"status": "success", "result": report}

        elif action in ("booking_followup_review_read", "booking_followup_review_submit", "booking_followup_review_list"):
            from time import time as followup_now
            from booking_followup_store import list_review_work, read_for_review, submit_review

            expected = {"domain", "event_id", "position_id", "work_kind"}
            writing = action == "booking_followup_review_submit"
            include_template = (
                action == "booking_followup_review_read"
                and params.get("view") == "with_submit_template")
            permitted = expected | ({"basis_digest", "decision"} if writing else set())
            if include_template:
                permitted = permitted | {"view"}
            if os.environ.get("GUANLAN_BOOKING_FOLLOWUP_ENABLED") != "1":
                report = {"status": "unavailable", "reason": "booking_followup_not_enabled"}
            elif action == "booking_followup_review_list":
                if not isinstance(params, dict) or set(params) - {"statuses", "offset", "limit"}:
                    report = {"status": "rejected", "reason": "invalid_followup_list_parameters"}
                else:
                    report = list_review_work(
                        PLUGIN_DIR, DATA_LOCK, now=followup_now(),
                        statuses=params.get("statuses"), offset=params.get("offset", 0),
                        limit=params.get("limit", 32))
            elif (not isinstance(params, dict) or set(params) != permitted
                    or any(not isinstance(params[key], str) or not params[key].strip()
                           or len(params[key]) > 128 for key in expected)):
                report = {"status": "rejected", "reason": "invalid_followup_review_parameters"}
            else:
                selector = {key: params[key] for key in expected}
                if writing:
                    report = submit_review(
                        PLUGIN_DIR, DATA_LOCK, selector, now=followup_now(),
                        basis_digest=params["basis_digest"], decision=params["decision"])
                else:
                    report = read_for_review(PLUGIN_DIR, DATA_LOCK, selector, now=followup_now())
                    if include_template:
                        from gl_brief_contracts import with_submit_template
                        report = with_submit_template(selector, report)
            out = {"status": "success", "result": report}

        elif action == "booking_followup_plan_confirm":
            from time import time as followup_now
            from booking_followup_store import confirm_review_proposal

            selector_keys = {"domain", "event_id", "position_id", "work_kind"}
            allowed_keys = selector_keys | {"confirm", "autonomous", "review_digest", "reason_code", "basis_summary"}
            is_confirm = isinstance(params, dict) and params.get("confirm") is True and "autonomous" not in params
            is_auto = isinstance(params, dict) and params.get("autonomous") is True and "confirm" not in params
            if (os.environ.get("GUANLAN_BOOKING_FOLLOWUP_ENABLED") != "1"
                    or os.environ.get("GUANLAN_SELL_PLAN_ENABLED") != "1"):
                report = {"status": "unavailable", "reason": "followup_plan_publication_not_enabled"}
            elif (not isinstance(params, dict)
                    or not (selector_keys | {"review_digest"} <= set(params))
                    or not (set(params) <= allowed_keys)
                    or not (is_confirm ^ is_auto)
                    or any(not isinstance(params[key], str) or not params[key].strip()
                           or len(params[key]) > 128 for key in selector_keys)):
                report = {"status": "rejected", "reason": "explicit_proposal_confirmation_required"}
            else:
                report = confirm_review_proposal(
                    PLUGIN_DIR, DATA_LOCK, {key: params[key] for key in selector_keys},
                    now=followup_now(), review_digest=params["review_digest"],
                    confirmed=is_confirm, autonomous=is_auto,
                    reason_code=params.get("reason_code"),
                    basis_summary=params.get("basis_summary"))
            out = {"status": "success", "result": report}

        elif action == "calibration_report":
            from calibration_monthly import calibration_report
            from filelock import Timeout

            try:
                report = calibration_report(
                    PLUGIN_DIR, DATA_LOCK, month=params.get("month"))
            except Timeout:
                report = {"status": "blocked", "reason": "ledger_busy"}
            except (OSError, ValueError, TypeError, OverflowError):
                report = {"status": "unavailable", "reason": "invalid_month_or_source",
                          "message": "月份或本地账本无法核验；未生成校准结论"}
            out = {"status": "success", "result": report}

        elif action == "audit_queue":
            from decision_audit import audit_queue
            from filelock import Timeout

            try:
                report = audit_queue(
                    PLUGIN_DIR, DATA_LOCK, domain=params.get("domain", "all"),
                    since_date=params.get("since_date"),
                    unlinked_days=params.get("unlinked_days"))
            except (OSError, ValueError, TypeError, Timeout):
                report = {"status": "unavailable",
                          "message": "审计参数或账本无法核验；本轮未得出待办结论"}
            out = {"status": "success", "result": report}

        elif action == "judgment_list":
            from decision_audit import judgment_list
            from filelock import Timeout

            def _jl_arg(key, default=None):
                if isinstance(params, dict) and key in params:
                    return params[key]
                return cmd.get(key, default)

            try:
                _jl_sym = _jl_arg("symbol") or symbol or None
                _jl_limit = _jl_arg("limit", 20)
                _jl_offset = _jl_arg("offset", 0)
                _jl_full = _jl_arg("full", False)
                if isinstance(_jl_full, str):
                    _jl_full = _jl_full.strip().lower() in ("1", "true", "yes")
                report = judgment_list(
                    PLUGIN_DIR, DATA_LOCK,
                    date=_jl_arg("date"),
                    start_date=_jl_arg("start_date"),
                    end_date=_jl_arg("end_date"),
                    symbol=_jl_sym,
                    domain=_jl_arg("domain"),
                    record_kind=_jl_arg("record_kind"),
                    judgment_id=_jl_arg("judgment_id"),
                    recommendation_date=_jl_arg("recommendation_date"),
                    limit=int(_jl_limit) if isinstance(_jl_limit, str) and _jl_limit.isdigit() else _jl_limit,
                    offset=int(_jl_offset) if isinstance(_jl_offset, str) and _jl_offset.isdigit() else _jl_offset,
                    full=_jl_full,
                )
            except Timeout:
                report = {"status": "blocked", "reason": "ledger_busy"}
            except (OSError, ValueError, TypeError) as _jl_err:
                report = {"status": "error", "reason": "invalid_judgment_list_params",
                          "message": str(_jl_err)}
            out = {"status": "success", "result": report}

        elif action == "account_cash_event":
            from cash_events import register as register_cash_event
            from filelock import Timeout
            from ledger_recovery import RecoveryError
            from request_receipts import ReceiptConflict

            try:
                event_params = dict(params)
                if symbol:
                    if event_params.get("symbol", symbol) != symbol:
                        raise ValueError("conflicting associated symbols")
                    event_params["symbol"] = symbol
                report = register_cash_event(
                    (POSITIONS_PATH, TRADES_PATH, ACCOUNT_PATH), DATA_LOCK, event_params)
            except CommittedOutcomeError:
                report = {"status": "committed_needs_reconciliation",
                          "committed": True, "retry_safe": False}
            except ReceiptConflict:
                report = {"status": "conflict", "reason": "request_id_conflict"}
            except Timeout:
                report = {"status": "blocked", "reason": "ledger_busy"}
            except (RecoveryError, OSError, json.JSONDecodeError):
                report = {"status": "unavailable", "reason": "ledger_unavailable",
                          "message": "先核对账本与原请求回执，不换编号重试"}
            except (ValueError, TypeError, KeyError, ArithmeticError):
                report = {"status": "rejected", "reason": "invalid_event_or_account"}
            out = {"status": "success", "result": report}

        elif action == "daily_reconcile":
            from daily_reconcile import reconcile
            from filelock import Timeout
            from ledger_recovery import RecoveryError

            try:
                report = reconcile((POSITIONS_PATH, TRADES_PATH, ACCOUNT_PATH), DATA_LOCK)
                out = {"status": "success", "result": report}
            except Timeout:
                out = {"status": "error", "error_code": "reconciliation_busy",
                       "message": "等待账本锁超时，本轮未得出对账结论"}
            except (OSError, ValueError, TypeError, OverflowError, RecoveryError):
                out = {"status": "error", "error_code": "reconciliation_unavailable",
                       "message": "账本无法读取、校验或恢复，本轮未得出对账结论"}

        elif action == "sell_check":
            if os.environ.get("GUANLAN_SELL_CHECK_ENABLED") != "1":
                report = {"status": "unavailable", "reason": "sell_check_not_enabled"}
            else:
                from sell_check_command import dispatch_sell_check
                report = dispatch_sell_check(
                    PLUGIN_DIR, DATA_LOCK, symbol, params, fee_fn=_calc_fees)
            out = {"status": "success", "result": report}

        elif action == "sell_plan_confirm":
            is_confirm = isinstance(params, dict) and params.get("confirm") is True and "autonomous" not in params
            is_auto = isinstance(params, dict) and params.get("autonomous") is True and "confirm" not in params
            if os.environ.get("GUANLAN_SELL_PLAN_ENABLED") != "1":
                report = {"status": "unavailable", "reason": "sell_plan_not_enabled"}
            elif not isinstance(params, dict) or not (is_confirm ^ is_auto):
                report = {"status": "rejected", "reason": "explicit_plan_confirmation_required"}
            else:
                from sell_exit_plan import confirm_exit_plan
                plan_args = dict(params)
                plan_args.pop("confirm", None)
                plan_args.pop("autonomous", None)
                domain = plan_args.pop("domain", "real")
                reason_code = plan_args.pop("reason_code", None)
                basis_summary = plan_args.pop("basis_summary", None)
                report = confirm_exit_plan(
                    PLUGIN_DIR, DATA_LOCK, domain=domain, symbol=symbol, params=plan_args,
                    autonomous=is_auto, reason_code=reason_code, basis_summary=basis_summary)
            out = {"status": "success", "result": report}

        elif action == "sell_evidence_record":
            if os.environ.get("GUANLAN_SELL_PLAN_ENABLED") != "1":
                report = {"status": "unavailable", "reason": "sell_evidence_not_enabled"}
            else:
                from sell_evidence_record import record_sell_evidence
                report = record_sell_evidence(
                    PLUGIN_DIR, DATA_LOCK, symbol=symbol, params=params)
            out = {"status": "success", "result": report}

        elif action == "catalyst_review":
            from gl_catalyst_review import catalyst_review_command
            report = catalyst_review_command(
                PLUGIN_DIR, DATA_LOCK, symbol=symbol or None, params=params)
            out = {"status": "success", "result": report}

        elif action == "pulse_status":
            from gl_pulse_watch import read_pulse_status_file
            out = {"status": "success", "result": read_pulse_status_file(PLUGIN_DIR)}

        elif action == "exit_lifecycle":
            from gl_exit_lifecycle import exit_lifecycle_command
            report = exit_lifecycle_command(
                PLUGIN_DIR, DATA_LOCK, symbol=symbol or None, params=params)
            out = {"status": "success", "result": report}

        elif action == "exit_evaluate":
            from gl_exit_policy import exit_evaluate_command
            report = exit_evaluate_command(
                PLUGIN_DIR, DATA_LOCK, symbol=symbol or None, params=params)
            out = {"status": "success", "result": report}

        elif action == "exit_quality":
            from gl_exit_quality import exit_quality_command
            report = exit_quality_command(PLUGIN_DIR, DATA_LOCK, params=params)
            out = {"status": "success", "result": report}

        elif action == "growth_archive":
            from gl_growth_archive import growth_archive_command
            report = growth_archive_command(
                PLUGIN_DIR, DATA_LOCK, symbol=symbol or None, params=params)
            out = {"status": "success", "result": report}

        elif action == "self_check":
            out = {"status": "success", "result": self_check()}

        else:
            out = {"status": "error", "error_code": "unknown_action",
                   "action": action,
                   "declared_version": _declared_manifest_version(),
                   "hint": "该命令未在本版本代码中实现，请核对 main.py 与 manifest 版本是否一致（可用 self_check 命令自检）"}

        _emit_stdio_output(out)

    except json.JSONDecodeError:
        _emit_stdio_output({"status": "error", "error_code": "invalid_json",
                            "message": "输入JSON解析失败"})
    except Exception:
        _emit_stdio_output({"status": "error", "error_code": "operation_failed",
                            "message": "参数校验或操作失败；涉及记账时请先核对状态，勿更换请求ID盲目重试"})


if __name__ == "__main__":
    main()
