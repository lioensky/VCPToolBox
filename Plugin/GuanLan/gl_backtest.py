# -*- coding: utf-8 -*-
"""GuanLan 回测引擎模块（自 main.py 拆出，simplified_daily_next_open_v2）。"""
import sys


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


pd = _LazyProxy("pandas")
np = _LazyProxy("numpy")


def _ts_code(symbol):
    return _host()._ts_code(symbol)


def _tushare_api(api_name, params, fields=""):
    return _host()._tushare_api(api_name, params, fields)


def _calc_fees(symbol, price, shares, side):
    return _host()._calc_fees(symbol, price, shares, side)


def _get_kline_range(symbol, start_date, end_date):
    """Raw executable prices and same-symbol/date adjustment factors, never qfq fills."""
    import math
    from datetime import datetime as dt

    def canonical(text):
        if not isinstance(text, str):
            raise ValueError("日期须为 YYYYMMDD 或 YYYY-MM-DD")
        for fmt in ("%Y%m%d", "%Y-%m-%d"):
            try:
                day = dt.strptime(text, fmt)
            except ValueError:
                continue
            if day.strftime(fmt) == text:
                return day.strftime("%Y%m%d")
        raise ValueError("非法回测日期")

    start, end = canonical(start_date), canonical(end_date)
    if start > end:
        raise ValueError("开始日期晚于结束日期")
    code = _ts_code(symbol)
    args = {"ts_code": code, "start_date": start, "end_date": end}

    def fetch(api, fields):
        data = _tushare_api(api, args, ",".join(fields))
        if not isinstance(data, dict):
            raise ValueError(f"{api}不可用；未使用不同复权口径的替代行情")
        keys, items = data.get("fields"), data.get("items")
        if (not isinstance(keys, list) or not all(isinstance(k, str) for k in keys)
                or len(keys) != len(set(keys)) or not set(fields) <= set(keys)
                or not isinstance(items, list) or not items):
            raise ValueError(f"{api}缺数据或字段不完整")
        indexed = {}
        for values in items:
            if not isinstance(values, (list, tuple)) or len(values) != len(keys):
                raise ValueError(f"{api}行结构异常")
            row = dict(zip(keys, values))
            day = canonical(row["trade_date"])
            if row["ts_code"] != code or not start <= day <= end or day in indexed:
                raise ValueError(f"{api}代码、日期或唯一性校验失败")
            indexed[day] = row
        return indexed

    def number(v, zero=False):
        if type(v) not in (int, float) or not math.isfinite(v) or v < 0 or (not zero and v == 0):
            raise ValueError("行情或复权因子缺失或非法")
        return float(v)

    bars = fetch("daily", ("ts_code", "trade_date", "open", "high", "low", "close", "vol"))
    factors = fetch("adj_factor", ("ts_code", "trade_date", "adj_factor"))
    if bars.keys() - factors.keys():
        raise ValueError("部分行情缺少同日复权因子")
    rows, prior_factor = [], None
    for day, bar in sorted(bars.items()):
        factor = number(factors[day]["adj_factor"])
        if prior_factor is not None and factor != prior_factor:
            raise ValueError("区间内复权因子变化；未模拟分红送转，拒绝输出失真收益")
        prior_factor = factor
        row = {key: number(bar[key]) for key in ("open", "high", "low", "close")}
        if not row["low"] <= min(row["open"], row["close"]) <= max(row["open"], row["close"]) <= row["high"]:
            raise ValueError("日线高低价不一致")
        signal_close = row["close"] * factor
        if not math.isfinite(signal_close):
            raise ValueError("信号价格溢出")
        rows.append(dict(row, date=dt.strptime(day, "%Y%m%d").date().isoformat(),
                         volume=number(bar["vol"], zero=True), signal_close=signal_close))
    return pd.DataFrame(rows)


def _gen_signals(df, strategy):
    """根据策略名称在K线DataFrame上生成买卖信号列"""
    df = df.copy()
    df['signal'] = 0  # 1=买入, -1=卖出

    if strategy == "ma_cross":
        df['MA5'] = df['close'].rolling(5).mean()
        df['MA20'] = df['close'].rolling(20).mean()
        df['prev_MA5'] = df['MA5'].shift(1)
        df['prev_MA20'] = df['MA20'].shift(1)

        # 金叉买入
        golden_cross = (df['MA5'] > df['MA20']) & (df['prev_MA5'] <= df['prev_MA20'])
        df.loc[golden_cross, 'signal'] = 1
        # 死叉卖出
        death_cross = (df['MA5'] < df['MA20']) & (df['prev_MA5'] >= df['prev_MA20'])
        df.loc[death_cross, 'signal'] = -1

    elif strategy == "macd":
        ema12 = df['close'].ewm(span=12, adjust=False).mean()
        ema26 = df['close'].ewm(span=26, adjust=False).mean()
        df['DIF'] = ema12 - ema26
        df['DEA'] = df['DIF'].ewm(span=9, adjust=False).mean()
        df['MACD'] = (df['DIF'] - df['DEA']) * 2

        df['prev_MACD'] = df['MACD'].shift(1)
        # MACD柱由负转正买入
        df.loc[(df['MACD'] > 0) & (df['prev_MACD'] <= 0), 'signal'] = 1
        # MACD柱由正转负卖出
        df.loc[(df['MACD'] < 0) & (df['prev_MACD'] >= 0), 'signal'] = -1

    elif strategy == "rsi":
        from gl_rsi import calc_rsi_series_wilder
        df['RSI'] = pd.Series(
            calc_rsi_series_wilder(df['close'].tolist(), period=14),
            index=df.index,
            dtype='float64',
        )

        # RSI跌破30买入（超卖反弹）
        df.loc[df['RSI'] < 30, 'signal'] = 1
        # RSI突破70卖出（超买回落）
        df.loc[df['RSI'] > 70, 'signal'] = -1

    elif strategy == "boll":
        df['BOLL_MID'] = df['close'].rolling(20).mean()
        df['BOLL_STD'] = df['close'].rolling(20).std()
        df['BOLL_UP'] = df['BOLL_MID'] + 2 * df['BOLL_STD']
        df['BOLL_DN'] = df['BOLL_MID'] - 2 * df['BOLL_STD']

        # 跌破下轨买入
        df.loc[df['close'] < df['BOLL_DN'], 'signal'] = 1
        # 突破上轨卖出
        df.loc[df['close'] > df['BOLL_UP'], 'signal'] = -1

    return df


def _run_backtest_core(df, initial_capital, *, symbol, fee_fn=None):
    """Daily-bar research model: prior close signal, next observed open fill."""
    from decimal import Decimal

    def positive(value):
        if isinstance(value, (bool, np.bool_)):
            raise ValueError("boolean price or capital")
        number = Decimal(str(value))
        if not number.is_finite() or number <= 0:
            raise ValueError("expected finite positive price or capital")
        return number

    calculate_fee = _calc_fees if fee_fn is None else fee_fn

    def fee(px, qty, side):
        v = calculate_fee(symbol, float(px), qty, side)["total_fee"]
        if isinstance(v, (bool, np.bool_)):
            raise ValueError("invalid simulated fee")
        value = Decimal(str(v))
        if not value.is_finite() or value < 0:
            raise ValueError("invalid simulated fee")
        return value

    cash = positive(initial_capital)
    qty, basis, pending, previous_day = 0, Decimal(0), 0, None
    trades, curve = [], []
    for row in df.to_dict("records"):
        day = pd.Timestamp(row["date"]).date().isoformat()
        if previous_day is not None and day <= previous_day:
            raise ValueError("bars must have distinct ascending dates")
        opening, close = positive(row["open"]), positive(row["close"])
        volume = Decimal(str(row["volume"]))
        if not volume.is_finite() or volume < 0:
            raise ValueError("invalid volume")
        # Pending decisions use no execution-day close, high, low or signal.
        # Zero-volume bars cannot fill. A pending order expires on this bar.
        if volume > 0 and pending == 1 and not qty:
            lo, hi = 0, int(cash // (100 * opening))
            while lo < hi:
                mid = (lo + hi + 1) // 2
                n = 100 * mid
                if opening * n + fee(opening, n, "buy") <= cash:
                    lo = mid
                else:
                    hi = mid - 1
            if lo:
                qty = lo * 100
                charge = fee(opening, qty, "buy")
                basis = opening * qty + charge
                cash -= basis
                trades.append({"date": day, "signal_date": previous_day, "action": "BUY",
                               "price": float(opening), "shares": qty, "fee": float(charge),
                               "cash_debit": float(basis)})
        elif volume > 0 and pending == -1 and qty:
            charge = fee(opening, qty, "sell")
            credit = opening * qty - charge
            cash += credit
            trades.append({"date": day, "signal_date": previous_day, "action": "SELL",
                           "price": float(opening), "shares": qty, "fee": float(charge),
                           "cash_credit": float(credit), "pnl": float(credit - basis)})
            qty, basis = 0, Decimal(0)
        curve.append({"date": day, "equity": float(cash + qty * close)})
        pending = row["signal"]
        if isinstance(pending, (bool, np.bool_)) or pending not in (-1, 0, 1):
            raise ValueError("invalid close signal")
        previous_day = day
    if not curve:
        raise ValueError("empty backtest interval")
    return trades, curve, round(curve[-1]["equity"], 2)


def _calc_metrics(equity_curve, trades, initial_capital, strategy):
    """计算绩效指标"""
    df_eq = pd.DataFrame(equity_curve)
    df_eq['daily_return'] = df_eq['equity'].pct_change(fill_method=None)

    final_equity = df_eq['equity'].iloc[-1]
    total_return = round((final_equity - initial_capital) / initial_capital * 100, 2)

    # 最大回撤
    df_eq['peak'] = df_eq['equity'].cummax()
    df_eq['drawdown'] = (df_eq['equity'] - df_eq['peak']) / df_eq['peak']
    max_drawdown = round(df_eq['drawdown'].min() * 100, 2)

    # 夏普比率 (年化，无风险利率设为2%)
    daily_returns = df_eq['daily_return'].iloc[1:].to_numpy()
    vol = np.std(daily_returns, ddof=1) if len(daily_returns) >= 2 else None
    daily_rf = (1 + .02) ** (1 / 252) - 1
    sharpe = (round(float(np.mean(daily_returns - daily_rf) * np.sqrt(252) / vol), 2)
              if vol is not None and np.isfinite(vol) and vol > 0 else None)

    # 胜率
    sell_trades = [t for t in trades if t['action'] == 'SELL']
    if sell_trades:
        wins = [t for t in sell_trades if t.get('pnl', 0) > 0]
        win_rate = round(len(wins) / len(sell_trades) * 100, 1)
        total_pnl = round(sum(t.get('pnl', 0) for t in sell_trades), 2)
    else:
        win_rate = None
        total_pnl = 0.0

    return {
        "strategy": strategy,
        "initial_capital": initial_capital,
        "final_equity": final_equity,
        "total_return_pct": total_return,
        "max_drawdown_pct": max_drawdown,
        "sharpe_ratio": sharpe,
        "total_trades": len(sell_trades),
        "win_rate": win_rate,
        "total_pnl": total_pnl
    }


def backtest(symbol, start_date, end_date, strategy="ma_cross", initial_capital=100000):
    """回测主入口"""
    valid_strategies = ["ma_cross", "macd", "rsi", "boll"]
    if strategy not in valid_strategies:
        return {"error": f"无效策略: {strategy}。支持: {', '.join(valid_strategies)}"}

    try:
        df = _get_kline_range(symbol, start_date, end_date)
    except ValueError as exc:
        return {"status": "unavailable", "error": str(exc)}
    if df is None or df.empty or len(df) < 30:
        return {"error": f"获取{symbol}在{start_date}至{end_date}的数据失败或不足30条"}

    if isinstance(initial_capital, bool) or not isinstance(initial_capital, (int, float)) or not np.isfinite(initial_capital) or initial_capital <= 0:
        return {"status": "unavailable", "error": "本金须为有限正数"}
    df = df.assign(signal=_gen_signals(df.assign(close=df["signal_close"]), strategy)["signal"])
    trades, equity_curve, final_value = _run_backtest_core(df, initial_capital, symbol=symbol)
    metrics = _calc_metrics(equity_curve, trades, initial_capital, strategy)

    return {
        "symbol": symbol,
        "period": f"{start_date} 至 {end_date}",
        "method": "simplified_daily_next_open_v2",
        "assumptions": ["收盘信号仅在下一条有日线记录的开盘价尝试，零量不成交，末根信号不成交",
                        "原价成交与估值；收盘价乘当日因子生成信号，因子变化区间不支持",
                        "100股整手；按当前配置估算双边费用，非历史券商费率还原",
                        "未模拟开盘排队、涨跌停可成交量、冲击、滑点及停牌期间的逐日资金曲线",
                        "期末未平仓按收盘估值，不强制卖出；胜率和净交易盈亏只统计已平仓",
                        "夏普按相邻观测日收益、252日年化、2%年无风险率折日、样本标准差；零波动不可算",
                        "研究用简化信号实验，不作为可实现收益或资金配置依据"],
        "metrics": metrics,
        "trades": trades,
        "equity_curve_sample": equity_curve[::max(1, len(equity_curve)//10)][:15]
    }
