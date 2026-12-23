"""Pure-local event-driven A-share backtester (GuanLan v3.0 Phases 03-06; causality/T+1/dual_slotted calibrated 2026-12-23).

Zero network access. Reads local `market_data/` daily snapshots via `kline_archive`,
`daily_basic_*.json`, `hs300_daily_cache.json`, and `sw2021_members_cache.json`.

Adjustment design:
- Uses exchange-reported `pre_close / prev_close` chained ratios rather than raw
  cross-date `adj_factor` multiplication, making it immune to Tushare's 2026-11-23
  `adj_factor` restatement cliff.
- Open positions adjust `shares`, `cost_basis`, `stop_price`, `target_price`, and
  `highest_price` on ex-right days so equity is continuous and cash dividends/splits
  never trigger fake stop-losses.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path

import kline_archive
from gl_rsi import calc_rsi_wilder

DEFAULT_MIN_COMMISSION = 5.0
COMMISSION_RATE = 0.00025
TRANSFER_FEE_RATE = 0.00001
STAMP_TAX_RATE = 0.0005
EX_RIGHT_ABS_TOL = 0.015
EX_RIGHT_RATIO_MIN = 0.2
EX_RIGHT_RATIO_MAX = 5.0
DEFAULT_STOP_PCT = 0.07
DEFAULT_MAX_POSITIONS = 5


def board_limit_pct(ts_code: str) -> float:
    """Return daily price-limit ratio by A-share board."""
    code = str(ts_code or "").upper()
    if code.endswith(".BJ") or code.startswith(("8", "4", "920")):
        return 0.30
    if code.startswith(("300", "301", "688", "689")):
        return 0.20
    return 0.10


def calc_buy_fee(amount: float) -> float:
    if amount <= 0:
        return 0.0
    return max(DEFAULT_MIN_COMMISSION, amount * COMMISSION_RATE) + amount * TRANSFER_FEE_RATE


def calc_sell_fee(amount: float) -> float:
    if amount <= 0:
        return 0.0
    return (
        max(DEFAULT_MIN_COMMISSION, amount * COMMISSION_RATE)
        + amount * STAMP_TAX_RATE
        + amount * TRANSFER_FEE_RATE
    )


def _is_valid_pos(x) -> bool:
    return (
        not isinstance(x, bool)
        and isinstance(x, (int, float))
        and math.isfinite(x)
        and x > 0
    )


@dataclass
class Position:
    ts_code: str
    entry_day: str
    entry_idx: int
    shares: float
    raw_cost: float
    entry_fee: float
    stop_price: float
    target_price: float
    highest_price: float
    partial_sold: bool = False
    signal_tag: str = "trend"


@dataclass
class PendingOrder:
    side: str  # "buy" or "sell"
    ts_code: str
    reason: str
    signal_day: str
    signal_tag: str = "trend"
    sell_fraction: float = 1.0
    score: float = 0.0


@dataclass
class MarketBundle:
    days: list[str]
    day_index: dict[str, int]
    bars_by_day: list[dict[str, tuple[float, float, float, float, float, float, float]]]
    # tuple: (open, high, low, close, pre_close, vol, amount)
    basic_by_day: dict[str, dict[str, tuple[float, float]]]
    # tuple: (total_mv_wan, pe)
    hs300_by_day: dict[str, float]
    stock_to_l1: dict[str, str]
    l1_codes: list[str]
    l1_to_stocks: dict[str, list[str]]


def load_market_bundle(plugin_dir: str | Path) -> MarketBundle:
    plugin = Path(plugin_dir)
    md = plugin / "market_data"
    days = kline_archive.days(md)
    day_index = {d: i for i, d in enumerate(days)}

    bars_by_day: list[dict[str, tuple[float, float, float, float, float, float, float]]] = []
    for day in days:
        doc = kline_archive.read(md, day, "daily")
        if not isinstance(doc, dict):
            bars_by_day.append({})
            continue
        fields = doc.get("fields", [])
        items = doc.get("items", [])
        ts_i = fields.index("ts_code")
        o_i = fields.index("open")
        h_i = fields.index("high")
        l_i = fields.index("low")
        c_i = fields.index("close")
        p_i = fields.index("pre_close")
        v_i = fields.index("vol")
        a_i = fields.index("amount")
        day_map = {}
        for row in items:
            if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                continue
            code = row[ts_i]
            o, h, l, c, pc, v, a = (
                row[o_i], row[h_i], row[l_i], row[c_i], row[p_i], row[v_i], row[a_i]
            )
            if not (_is_valid_pos(o) and _is_valid_pos(h) and _is_valid_pos(l) and _is_valid_pos(c)):
                continue
            pc_val = float(pc) if _is_valid_pos(pc) else float(c)
            v_val = float(v) if (not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v) and v >= 0) else 0.0
            a_val = float(a) if (not isinstance(a, bool) and isinstance(a, (int, float)) and math.isfinite(a) and a >= 0) else 0.0
            day_map[code] = (float(o), float(h), float(l), float(c), pc_val, v_val, a_val)
        bars_by_day.append(day_map)

    basic_by_day: dict[str, dict[str, tuple[float, float]]] = {}
    for p in sorted(md.glob("daily_basic_*.json")):
        dt = p.stem.split("_")[-1]
        if dt not in day_index:
            continue
        doc = json.loads(p.read_text(encoding="utf-8"))
        fields = doc.get("fields", [])
        ts_i = fields.index("ts_code")
        mv_i = fields.index("total_mv")
        pe_i = fields.index("pe")
        bmap = {}
        for row in doc.get("items", []):
            mv = row[mv_i]
            pe = row[pe_i]
            mv_f = float(mv) if _is_valid_pos(mv) else 0.0
            pe_f = float(pe) if (not isinstance(pe, bool) and isinstance(pe, (int, float)) and math.isfinite(pe)) else 0.0
            bmap[row[ts_i]] = (mv_f, pe_f)
        basic_by_day[dt] = bmap

    hs_path = md / "hs300_daily_cache.json"
    hs300_by_day: dict[str, float] = {}
    if hs_path.exists():
        doc = json.loads(hs_path.read_text(encoding="utf-8"))
        fields = doc.get("fields", [])
        dt_i = fields.index("trade_date")
        c_i = fields.index("close")
        for row in doc.get("items", []):
            if _is_valid_pos(row[c_i]):
                hs300_by_day[str(row[dt_i])] = float(row[c_i])

    stock_to_l1: dict[str, str] = {}
    l1_to_stocks: dict[str, list[str]] = {}
    mem_path = md / "sw2021_members_cache.json"
    if mem_path.exists():
        doc = json.loads(mem_path.read_text(encoding="utf-8"))
        fields = doc.get("fields", [])
        l1_i = fields.index("l1_code")
        ts_i = fields.index("ts_code")
        for row in doc.get("items", []):
            l1 = str(row[l1_i]).strip()
            ts = str(row[ts_i]).strip()
            if l1 and ts:
                stock_to_l1[ts] = l1
                l1_to_stocks.setdefault(l1, []).append(ts)

    return MarketBundle(
        days=days,
        day_index=day_index,
        bars_by_day=bars_by_day,
        basic_by_day=basic_by_day,
        hs300_by_day=hs300_by_day,
        stock_to_l1=stock_to_l1,
        l1_codes=sorted(l1_to_stocks.keys()),
        l1_to_stocks=l1_to_stocks,
    )


def _compute_ex_ratio(prev_raw_close: float | None, cur_pre_close: float) -> float:
    if prev_raw_close is None or prev_raw_close <= 0 or cur_pre_close <= 0:
        return 1.0
    if abs(cur_pre_close - prev_raw_close) <= EX_RIGHT_ABS_TOL:
        return 1.0
    ratio = cur_pre_close / prev_raw_close
    if EX_RIGHT_RATIO_MIN < ratio < EX_RIGHT_RATIO_MAX:
        return ratio
    return 1.0


def _hs300_regime_and_rs20(hs_closes: list[float]) -> tuple[str, float]:
    if len(hs_closes) < 60:
        return "sideways", 0.0
    ma5 = sum(hs_closes[-5:]) / 5.0
    ma20 = sum(hs_closes[-20:]) / 20.0
    ma60 = sum(hs_closes[-60:]) / 60.0
    rs20 = (hs_closes[-1] / hs_closes[-21]) - 1.0 if len(hs_closes) >= 21 and hs_closes[-21] > 0 else 0.0
    if ma5 > ma20 > ma60:
        return "bull", rs20
    if ma5 < ma20 < ma60:
        return "bear", rs20
    return "sideways", rs20


def _sma(seq: list[float], n: int) -> float | None:
    if len(seq) < n:
        return None
    return sum(seq[-n:]) / n


def _atr14(adj_highs: list[float], adj_lows: list[float], adj_closes: list[float]) -> float | None:
    if len(adj_closes) < 15:
        return None
    trs = []
    for i in range(-14, 0):
        h = adj_highs[i]
        l = adj_lows[i]
        pc = adj_closes[i - 1]
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    return sum(trs) / 14.0


def precompute_daily_signals(
    bundle: MarketBundle,
    *,
    start_day: str = "20260817",
    end_day: str = "20261218",
    min_mv_wan: float = 300000.0,
    min_avg_amount_k: float = 50000.0,
) -> dict:
    """Precompute daily indicators, ex-right ratios, regimes, and candidate pools once.

    Exact same formulas and ordering as the uncached path in `run_backtest`.
    """
    last_raw_close: dict[str, float] = {}
    cum_adj: dict[str, float] = {}
    adj_closes: dict[str, list[float]] = {}
    adj_highs: dict[str, list[float]] = {}
    adj_lows: dict[str, list[float]] = {}
    amounts: dict[str, list[float]] = {}
    sec_navs: dict[str, list[float]] = {code: [1000.0] for code in bundle.l1_codes}
    hs_hist: list[float] = []
    hs_start_close: float | None = None
    hs_end_close: float | None = None

    by_day: dict[str, dict] = {}
    for idx, day in enumerate(bundle.days):
        if day > end_day:
            break
        in_window = day >= start_day
        day_bars = bundle.bars_by_day[idx]

        # Snapshot pre-update last_raw_close for Step A/B ex-right ratio lookup
        ex_ratios_open: dict[str, float] = {}
        if in_window:
            for code, bar in day_bars.items():
                if bar[5] <= 0:
                    continue
                ratio = _compute_ex_ratio(last_raw_close.get(code), bar[4])
                if ratio != 1.0:
                    ex_ratios_open[code] = ratio

        sec_ret_sums: dict[str, float] = {}
        sec_ret_cnts: dict[str, int] = {}
        for code, bar in day_bars.items():
            op, hi, lo, cl, pre_c, vol, amt = bar
            if vol <= 0:
                continue
            prev_rc = last_raw_close.get(code)
            ratio = _compute_ex_ratio(prev_rc, pre_c)
            cf = cum_adj.get(code, 1.0)
            if ratio != 1.0:
                cf = cf / ratio
            cum_adj[code] = cf
            last_raw_close[code] = cl

            ac_list = adj_closes.setdefault(code, [])
            ah_list = adj_highs.setdefault(code, [])
            al_list = adj_lows.setdefault(code, [])
            am_list = amounts.setdefault(code, [])
            ac_list.append(cl * cf)
            ah_list.append(hi * cf)
            al_list.append(lo * cf)
            am_list.append(amt)
            if len(ac_list) > 70:
                del ac_list[:-70]
                del ah_list[:-70]
                del al_list[:-70]
                del am_list[:-70]

            l1 = bundle.stock_to_l1.get(code)
            if l1 and pre_c > 0:
                ret = (cl / pre_c) - 1.0
                if -0.35 <= ret <= 0.35:
                    sec_ret_sums[l1] = sec_ret_sums.get(l1, 0.0) + ret
                    sec_ret_cnts[l1] = sec_ret_cnts.get(l1, 0) + 1

        for l1 in bundle.l1_codes:
            nav_list = sec_navs[l1]
            cnt = sec_ret_cnts.get(l1, 0)
            if cnt > 0:
                nav_list.append(nav_list[-1] * (1.0 + sec_ret_sums[l1] / cnt))
            else:
                nav_list.append(nav_list[-1])
            if len(nav_list) > 30:
                del nav_list[:-30]

        if day in bundle.hs300_by_day:
            hs_c = bundle.hs300_by_day[day]
            hs_hist.append(hs_c)
            if len(hs_hist) > 80:
                del hs_hist[:-80]
            if in_window:
                if hs_start_close is None:
                    hs_start_close = hs_c
                hs_end_close = hs_c

        if not in_window:
            continue

        sec_scores = []
        for l1 in bundle.l1_codes:
            navs = sec_navs[l1]
            if len(navs) >= 21 and navs[-6] > 0 and navs[-21] > 0:
                s5 = (navs[-1] / navs[-6]) - 1.0
                s20 = (navs[-1] / navs[-21]) - 1.0
                sec_scores.append((0.5 * s5 + 0.5 * s20, l1))
        sec_scores.sort(reverse=True)
        top_third_n = max(1, len(sec_scores) // 3)
        top_sectors = {l1 for _, l1 in sec_scores[:top_third_n]}

        regime, hs_rs20 = _hs300_regime_and_rs20(hs_hist)
        basic_map = bundle.basic_by_day.get(day, {})

        # Precompute exit features & raw candidates
        exit_feats: dict[str, tuple[float | None, float | None, float]] = {}
        trend_cands: list[tuple[str, float, float]] = []
        oversold_cands: list[tuple[str, float, float]] = []
        dual_cands: list[tuple[str, str, float, float]] = []

        for code, bar in day_bars.items():
            if bar[5] <= 0:
                continue
            ac = adj_closes.get(code)
            if ac is None:
                continue
            cf = cum_adj.get(code, 1.0)
            rsi6 = calc_rsi_wilder(ac, period=6) if len(ac) >= 7 else None
            atr_adj = _atr14(adj_highs.get(code, []), adj_lows.get(code, []), ac) if len(ac) >= 15 else None
            atr_raw = (atr_adj / cf) if (atr_adj is not None and cf > 0) else None
            ma20_adj = _sma(ac, 20) if len(ac) >= 20 else None
            ma20_raw = (ma20_adj / cf) if (ma20_adj is not None and cf > 0) else 0.0
            exit_feats[code] = (rsi6, atr_raw, ma20_raw)

            if bar[3] < 3.0 or rsi6 is None:
                continue
            mv_pe = basic_map.get(code)
            if mv_pe is None or mv_pe[0] < min_mv_wan:
                continue
            am = amounts.get(code)
            if am is None or len(ac) < 61 or len(am) < 20:
                continue
            avg_amt = sum(am[-20:]) / 20.0
            if avg_amt < min_avg_amount_k:
                continue

            ma5 = sum(ac[-5:]) / 5.0
            ma20 = sum(ac[-20:]) / 20.0
            ma60 = sum(ac[-60:]) / 60.0
            rs20 = (ac[-1] / ac[-21]) - 1.0 if ac[-21] > 0 else 0.0
            os_score = (25.0 - rsi6) / 100.0

            is_trend = ma5 > ma20 > ma60 and ac[-1] > ma5 and rsi6 <= 65.0 and am[-1] >= 1.1 * avg_amt
            is_oversold = rsi6 < 25.0 and am[-1] >= 0.8 * avg_amt and (ac[-1] / ac[-6] - 1.0 <= -0.05 if ac[-6] > 0 else False)

            if is_trend:
                trend_cands.append((code, rs20, rs20))
            if is_oversold:
                oversold_cands.append((code, os_score, rs20))
            if is_trend or is_oversold:
                tag = "trend" if is_trend else "oversold"
                score = rs20 if is_trend else os_score
                dual_cands.append((code, tag, score, rs20))

        by_day[day] = {
            "ex_ratios_open": ex_ratios_open,
            "last_raw_close_close": dict(last_raw_close),
            "regime": regime,
            "hs_rs20": hs_rs20,
            "top_sectors": top_sectors,
            "exit_feats": exit_feats,
            "trend_cands": trend_cands,
            "oversold_cands": oversold_cands,
            "dual_cands": dual_cands,
        }

    return {
        "start_day": start_day,
        "end_day": end_day,
        "min_mv_wan": min_mv_wan,
        "min_avg_amount_k": min_avg_amount_k,
        "hs_start_close": hs_start_close,
        "hs_end_close": hs_end_close,
        "by_day": by_day,
    }


def _open_mark_price(
    code: str,
    pos: Position,
    day_bars: dict[str, tuple],
    last_raw_close: dict[str, float],
) -> float:
    """Return price known at market open (never intraday high/low/close)."""
    bar = day_bars.get(code)
    if bar is not None and bar[5] > 0:
        return bar[0]
    if bar is not None and bar[4] > 0:
        return bar[4]
    return last_raw_close.get(code, pos.raw_cost)


def run_backtest(
    bundle: MarketBundle,
    *,
    initial_capital: float = 100000.0,
    strategy_mode: str = "dual",
    weak_market_policy: str = "stop_new",
    exit_mode: str = "fixed_15",
    start_day: str = "20260817",
    end_day: str = "20261218",
    max_positions: int = DEFAULT_MAX_POSITIONS,
    stop_pct: float = DEFAULT_STOP_PCT,
    min_mv_wan: float = 300000.0,
    min_avg_amount_k: float = 50000.0,
    precomputed: dict | None = None,
    left_max_slots: int | None = None,
    trend_max_slots: int | None = None,
) -> dict:
    """Run deterministic event-driven backtest over local MarketBundle."""
    cash = float(initial_capital)
    positions: dict[str, Position] = {}
    pending_orders: list[PendingOrder] = []
    is_slotted = strategy_mode == "dual_slotted"
    if is_slotted:
        l_cap = left_max_slots if left_max_slots is not None else (max_positions + 1) // 2
        t_cap = trend_max_slots if trend_max_slots is not None else max(0, max_positions - l_cap)
    else:
        l_cap = t_cap = max_positions

    use_pre = (
        precomputed is not None
        and precomputed.get("start_day") == start_day
        and precomputed.get("end_day") == end_day
        and precomputed.get("min_mv_wan") == min_mv_wan
        and precomputed.get("min_avg_amount_k") == min_avg_amount_k
    )

    # Per-stock rolling state (used when precomputed is None)
    last_raw_close: dict[str, float] = {}
    cum_adj: dict[str, float] = {}
    adj_closes: dict[str, list[float]] = {}
    adj_highs: dict[str, list[float]] = {}
    adj_lows: dict[str, list[float]] = {}
    amounts: dict[str, list[float]] = {}

    # Sector rolling NAV using pre_close ratios
    sec_navs: dict[str, list[float]] = {code: [1000.0] for code in bundle.l1_codes}

    # HS300 rolling series
    hs_hist: list[float] = []
    hs_start_close: float | None = precomputed["hs_start_close"] if use_pre else None
    hs_end_close: float | None = precomputed["hs_end_close"] if use_pre else None

    # Telemetry & accounting
    stats = {
        "signals_generated": 0,
        "filled_buys": 0,
        "skipped_cash": 0,
        "skipped_limit_up": 0,
        "skipped_weak_market": 0,
        "skipped_max_positions": 0,
        "deferred_limit_down": 0,
        "deferred_suspended": 0,
        "ex_right_adjustments": 0,
        "total_fees": 0.0,
    }
    closed_trades: list[dict] = []
    equity_curve: list[tuple[str, float]] = []
    trading_days_count = 0

    for idx, day in enumerate(bundle.days):
        if day > end_day:
            break
        in_window = day >= start_day
        day_bars = bundle.bars_by_day[idx]

        if use_pre and not in_window:
            continue
        pday = precomputed["by_day"][day] if use_pre else None

        # Step 0: Apply overnight ex-right adjustments before open valuation or order execution.
        # Do NOT mutate last_raw_close here so use_pre=False Step C keeps its prior-close baseline.
        if in_window and positions:
            for code, pos in positions.items():
                if pos.entry_day >= day:
                    continue
                bar = day_bars.get(code)
                if bar is None or bar[5] <= 0:
                    continue
                ratio = (
                    pday["ex_ratios_open"].get(code, 1.0)
                    if use_pre
                    else _compute_ex_ratio(last_raw_close.get(code), bar[4])
                )
                if ratio != 1.0:
                    pos.shares /= ratio
                    pos.raw_cost *= ratio
                    pos.stop_price *= ratio
                    pos.target_price *= ratio
                    pos.highest_price *= ratio
                    stats["ex_right_adjustments"] += 1

        # Step A: Execute pending orders from previous day's close at today's open
        next_pending: list[PendingOrder] = []
        if in_window and pending_orders:
            # Sells first so freed cash can fund buys only on subsequent days (conservative)
            sells = [o for o in pending_orders if o.side == "sell"]
            buys = [o for o in pending_orders if o.side == "buy"]

            for order in sells:
                pos = positions.get(order.ts_code)
                if pos is None:
                    continue
                # T+1 lock: cannot sell on buy day
                if pos.entry_day >= day:
                    next_pending.append(order)
                    continue
                bar = day_bars.get(order.ts_code)
                if bar is None or bar[5] <= 0:
                    stats["deferred_suspended"] += 1
                    next_pending.append(order)
                    continue
                op, _h, _l, _c, pre_c, _vol, _amt = bar
                lim_pct = board_limit_pct(order.ts_code)
                limit_down = round(pre_c * (1.0 - lim_pct), 2)
                if op <= limit_down + 0.005:
                    stats["deferred_limit_down"] += 1
                    next_pending.append(order)
                    continue

                if order.sell_fraction < 1.0 and pos.shares >= 200:
                    sell_shares = float(int((pos.shares * order.sell_fraction) // 100) * 100)
                    if sell_shares < 100:
                        continue
                else:
                    sell_shares = pos.shares

                gross = sell_shares * op
                fee = calc_sell_fee(gross)
                cash += gross - fee
                stats["total_fees"] += fee

                remaining_shares = pos.shares - sell_shares
                full_exit = remaining_shares < 1e-6
                alloc_entry_fee = pos.entry_fee * (sell_shares / pos.shares)
                pnl = (gross - fee) - (sell_shares * pos.raw_cost + alloc_entry_fee)
                pnl_pct = pnl / (sell_shares * pos.raw_cost + alloc_entry_fee) if pos.raw_cost > 0 else 0.0
                closed_trades.append({
                    "ts_code": order.ts_code,
                    "entry_day": pos.entry_day,
                    "exit_day": day,
                    "hold_days": idx - pos.entry_idx,
                    "pnl": pnl,
                    "pnl_pct": pnl_pct,
                    "reason": order.reason,
                    "signal_tag": pos.signal_tag,
                })
                if full_exit:
                    del positions[order.ts_code]
                else:
                    pos.shares = remaining_shares
                    pos.entry_fee -= alloc_entry_fee
                    pos.partial_sold = True

            # Lock open-time equity & per-slot budget once across all buys in the same batch
            eq_open = cash + sum(
                p.shares * _open_mark_price(c, p, day_bars, last_raw_close)
                for c, p in positions.items()
            )
            slot_budget = eq_open / max_positions if max_positions > 0 else 0.0

            # Execute buys
            for order in buys:
                if order.ts_code in positions:
                    continue
                if len(positions) >= max_positions:
                    stats["skipped_max_positions"] += 1
                    continue
                if is_slotted:
                    if order.signal_tag == "oversold" and sum(1 for p in positions.values() if p.signal_tag == "oversold") >= l_cap:
                        stats["skipped_max_positions"] += 1
                        continue
                    if order.signal_tag == "trend" and sum(1 for p in positions.values() if p.signal_tag == "trend") >= t_cap:
                        stats["skipped_max_positions"] += 1
                        continue
                bar = day_bars.get(order.ts_code)
                if bar is None or bar[5] <= 0:
                    stats["deferred_suspended"] += 1
                    continue
                op, _h, _l, _c, pre_c, _vol, _amt = bar
                lim_pct = board_limit_pct(order.ts_code)
                limit_up = round(pre_c * (1.0 + lim_pct), 2)
                if op >= limit_up - 0.005:
                    stats["skipped_limit_up"] += 1
                    continue

                target_budget = min(cash, slot_budget)
                # Ensure fee-inclusive whole 100-share lots
                shares = int(target_budget // (op * 100.0)) * 100
                while shares >= 100 and (shares * op + calc_buy_fee(shares * op)) > cash:
                    shares -= 100
                if shares < 100:
                    stats["skipped_cash"] += 1
                    continue
                gross = shares * op
                fee = calc_buy_fee(gross)
                cash -= gross + fee
                if cash < -1e-6:
                    raise RuntimeError("cash invariant violated")
                cash = max(0.0, cash)
                stats["total_fees"] += fee
                stats["filled_buys"] += 1
                positions[order.ts_code] = Position(
                    ts_code=order.ts_code,
                    entry_day=day,
                    entry_idx=idx,
                    shares=float(shares),
                    raw_cost=op,
                    entry_fee=fee,
                    stop_price=op * (1.0 - stop_pct),
                    target_price=op * 1.15,
                    highest_price=op,
                    signal_tag=order.signal_tag,
                )
        pending_orders = next_pending

        # Step B: Update high watermark for held positions (ex-right already applied in Step 0)
        for code, pos in positions.items():
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                continue
            if bar[1] > pos.highest_price:
                pos.highest_price = bar[1]

        if use_pre:
            last_raw_close = pday["last_raw_close_close"]
        else:
            # Step C: Update rolling adjusted histories for all stocks trading today
            sec_ret_sums: dict[str, float] = {}
            sec_ret_cnts: dict[str, int] = {}
            for code, bar in day_bars.items():
                op, hi, lo, cl, pre_c, vol, amt = bar
                if vol <= 0:
                    continue
                prev_rc = last_raw_close.get(code)
                ratio = _compute_ex_ratio(prev_rc, pre_c)
                cf = cum_adj.get(code, 1.0)
                if ratio != 1.0:
                    cf = cf / ratio
                cum_adj[code] = cf
                last_raw_close[code] = cl

                ac_list = adj_closes.setdefault(code, [])
                ah_list = adj_highs.setdefault(code, [])
                al_list = adj_lows.setdefault(code, [])
                am_list = amounts.setdefault(code, [])
                ac_list.append(cl * cf)
                ah_list.append(hi * cf)
                al_list.append(lo * cf)
                am_list.append(amt)
                if len(ac_list) > 70:
                    del ac_list[:-70]
                    del ah_list[:-70]
                    del al_list[:-70]
                    del am_list[:-70]

                l1 = bundle.stock_to_l1.get(code)
                if l1 and pre_c > 0:
                    ret = (cl / pre_c) - 1.0
                    if -0.35 <= ret <= 0.35:
                        sec_ret_sums[l1] = sec_ret_sums.get(l1, 0.0) + ret
                        sec_ret_cnts[l1] = sec_ret_cnts.get(l1, 0) + 1

            for l1 in bundle.l1_codes:
                nav_list = sec_navs[l1]
                cnt = sec_ret_cnts.get(l1, 0)
                if cnt > 0:
                    nav_list.append(nav_list[-1] * (1.0 + sec_ret_sums[l1] / cnt))
                else:
                    nav_list.append(nav_list[-1])
                if len(nav_list) > 30:
                    del nav_list[:-30]

            if day in bundle.hs300_by_day:
                hs_c = bundle.hs300_by_day[day]
                hs_hist.append(hs_c)
                if len(hs_hist) > 80:
                    del hs_hist[:-80]
                if in_window:
                    if hs_start_close is None:
                        hs_start_close = hs_c
                    hs_end_close = hs_c

            if not in_window:
                continue

        trading_days_count += 1

        # Step D: Mark-to-market equity
        mkt_val = 0.0
        for code, pos in positions.items():
            bar = day_bars.get(code)
            px = bar[3] if bar is not None else last_raw_close.get(code, pos.raw_cost)
            mkt_val += pos.shares * px
        equity = cash + mkt_val
        if not math.isfinite(equity):
            raise RuntimeError("NaN equity detected")
        equity_curve.append((day, equity))

        # Step E: Generate next-day exit & entry signals at close
        queued_sells = {o.ts_code for o in pending_orders if o.side == "sell"}
        queued_buys = {o.ts_code for o in pending_orders if o.side == "buy"}

        # Exits (T+1 lock applies to execution at open, not close-of-day signal generation)
        for code, pos in list(positions.items()):
            if code in queued_sells or pos.entry_day > day:
                continue
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                continue
            cl = bar[3]
            hold_days = idx - pos.entry_idx
            gain_pct = (cl / pos.raw_cost) - 1.0 if pos.raw_cost > 0 else 0.0

            # Hard stop-loss on all exit modes
            if cl <= pos.stop_price:
                pending_orders.append(PendingOrder("sell", code, "stop_loss", day))
                continue

            if exit_mode == "fixed_15":
                if cl >= pos.target_price:
                    pending_orders.append(PendingOrder("sell", code, "target_15", day))
                elif hold_days >= 20:
                    pending_orders.append(PendingOrder("sell", code, "time_20d", day))
            elif exit_mode == "chandelier_2_5atr":
                if use_pre:
                    atr_raw = pday["exit_feats"].get(code, (None, None, 0.0))[1]
                else:
                    cf = cum_adj.get(code, 1.0)
                    atr_adj = _atr14(adj_highs.get(code, []), adj_lows.get(code, []), adj_closes.get(code, []))
                    atr_raw = (atr_adj / cf) if (atr_adj is not None and cf > 0) else None
                if atr_raw is not None:
                    trail = pos.highest_price - 2.5 * atr_raw
                    if trail > pos.stop_price:
                        pos.stop_price = trail
                if cl <= pos.stop_price:
                    pending_orders.append(PendingOrder("sell", code, "chandelier_stop", day))
                elif hold_days >= 30:
                    pending_orders.append(PendingOrder("sell", code, "time_30d", day))
            elif exit_mode == "crowding_partial":
                if use_pre:
                    rsi6, _atr_r, ma20_raw = pday["exit_feats"].get(code, (None, None, 0.0))
                else:
                    rsi6 = calc_rsi_wilder(adj_closes.get(code, []), period=6)
                    ma20_adj = _sma(adj_closes.get(code, []), 20)
                    cf = cum_adj.get(code, 1.0)
                    ma20_raw = (ma20_adj / cf) if (ma20_adj is not None and cf > 0) else 0.0
                if not pos.partial_sold and rsi6 is not None and rsi6 >= 70.0 and gain_pct >= 0.06 and pos.shares >= 200:
                    pending_orders.append(PendingOrder("sell", code, "crowding_partial_50", day, sell_fraction=0.5))
                elif pos.partial_sold and (cl < pos.highest_price * 0.95 or (ma20_raw > 0 and cl < ma20_raw)):
                    pending_orders.append(PendingOrder("sell", code, "trail_after_partial", day))
                elif hold_days >= 25:
                    pending_orders.append(PendingOrder("sell", code, "time_25d", day))

        if use_pre:
            top_sectors = pday["top_sectors"]
            regime = pday["regime"]
            hs_rs20 = pday["hs_rs20"]
            candidates = []
            cand_rs20: dict[str, float] = {}
            slotted_oversold: list[PendingOrder] = []
            slotted_trend: list[PendingOrder] = []
            if strategy_mode == "trend":
                for code, score, rs20 in pday["trend_cands"]:
                    if code in positions or code in queued_buys:
                        continue
                    candidates.append(PendingOrder("buy", code, "entry_trend", day, signal_tag="trend", score=score))
                    cand_rs20[code] = rs20
            elif strategy_mode == "oversold":
                for code, score, rs20 in pday["oversold_cands"]:
                    if code in positions or code in queued_buys:
                        continue
                    candidates.append(PendingOrder("buy", code, "entry_oversold", day, signal_tag="oversold", score=score))
                    cand_rs20[code] = rs20
            elif strategy_mode == "dual_slotted":
                for code, score, rs20 in pday["oversold_cands"]:
                    if code in positions or code in queued_buys:
                        continue
                    slotted_oversold.append(PendingOrder("buy", code, "entry_oversold", day, signal_tag="oversold", score=score))
                    cand_rs20[code] = rs20
                for code, score, rs20 in pday["trend_cands"]:
                    if code in positions or code in queued_buys:
                        continue
                    slotted_trend.append(PendingOrder("buy", code, "entry_trend", day, signal_tag="trend", score=score))
                    cand_rs20[code] = rs20
                candidates = slotted_oversold + slotted_trend
            else:
                for code, tag, score, rs20 in pday["dual_cands"]:
                    if code in positions or code in queued_buys:
                        continue
                    candidates.append(PendingOrder("buy", code, f"entry_{tag}", day, signal_tag=tag, score=score))
                    cand_rs20[code] = rs20
        else:
            # Sector top-1/3 momentum ranking
            sec_scores = []
            for l1 in bundle.l1_codes:
                navs = sec_navs[l1]
                if len(navs) >= 21 and navs[-6] > 0 and navs[-21] > 0:
                    s5 = (navs[-1] / navs[-6]) - 1.0
                    s20 = (navs[-1] / navs[-21]) - 1.0
                    sec_scores.append((0.5 * s5 + 0.5 * s20, l1))
            sec_scores.sort(reverse=True)
            top_third_n = max(1, len(sec_scores) // 3)
            top_sectors = {l1 for _, l1 in sec_scores[:top_third_n]}

            regime, hs_rs20 = _hs300_regime_and_rs20(hs_hist)
            basic_map = bundle.basic_by_day.get(day, {})

            # Scan candidate entries
            candidates = []
            cand_rs20 = {}
            slotted_oversold = []
            slotted_trend = []
            for code, bar in day_bars.items():
                if code in positions or code in queued_buys:
                    continue
                if bar[5] <= 0 or bar[3] < 3.0:
                    continue
                mv_pe = basic_map.get(code)
                if mv_pe is None or mv_pe[0] < min_mv_wan:
                    continue
                ac = adj_closes.get(code)
                am = amounts.get(code)
                if ac is None or am is None or len(ac) < 61 or len(am) < 20:
                    continue
                avg_amt = sum(am[-20:]) / 20.0
                if avg_amt < min_avg_amount_k:
                    continue

                ma5 = sum(ac[-5:]) / 5.0
                ma20 = sum(ac[-20:]) / 20.0
                ma60 = sum(ac[-60:]) / 60.0
                rs20 = (ac[-1] / ac[-21]) - 1.0 if ac[-21] > 0 else 0.0
                rsi6 = calc_rsi_wilder(ac, period=6)
                if rsi6 is None:
                    continue

                is_trend = (
                    strategy_mode in ("trend", "dual", "dual_slotted")
                    and ma5 > ma20 > ma60
                    and ac[-1] > ma5
                    and rsi6 <= 65.0
                    and am[-1] >= 1.1 * avg_amt
                )
                is_oversold = (
                    strategy_mode in ("oversold", "dual", "dual_slotted")
                    and rsi6 < 25.0
                    and am[-1] >= 0.8 * avg_amt
                    and (ac[-1] / ac[-6] - 1.0 <= -0.05 if ac[-6] > 0 else False)
                )
                if not (is_trend or is_oversold):
                    continue

                if is_slotted:
                    if is_oversold:
                        os_score = (25.0 - rsi6) / 100.0
                        slotted_oversold.append(PendingOrder("buy", code, "entry_oversold", day, signal_tag="oversold", score=os_score))
                    if is_trend:
                        slotted_trend.append(PendingOrder("buy", code, "entry_trend", day, signal_tag="trend", score=rs20))
                    cand_rs20[code] = rs20
                else:
                    tag = "trend" if is_trend else "oversold"
                    score = rs20 if is_trend else (25.0 - rsi6) / 100.0
                    candidates.append(PendingOrder("buy", code, f"entry_{tag}", day, signal_tag=tag, score=score))
                    cand_rs20[code] = rs20
            if is_slotted:
                candidates = slotted_oversold + slotted_trend

        # Apply weak-market filter & track full denominator
        def _passes_weak(cand: PendingOrder) -> bool:
            if regime == "bear" and weak_market_policy != "none":
                if weak_market_policy == "stop_new":
                    return False
                if weak_market_policy == "sector_top_third":
                    l1 = bundle.stock_to_l1.get(cand.ts_code)
                    return l1 in top_sectors
                if weak_market_policy == "stock_rs20":
                    return cand_rs20[cand.ts_code] >= hs_rs20 + 0.05
            return True

        stats["signals_generated"] += len(candidates)
        if is_slotted:
            left_held = sum(1 for p in positions.values() if p.signal_tag == "oversold")
            left_queued = sum(1 for o in pending_orders if o.side == "buy" and o.signal_tag == "oversold")
            trend_held = sum(1 for p in positions.values() if p.signal_tag == "trend")
            trend_queued = sum(1 for o in pending_orders if o.side == "buy" and o.signal_tag == "trend")
            left_open = max(0, l_cap - left_held - left_queued)
            trend_open = max(0, t_cap - trend_held - trend_queued)

            filt_left: list[PendingOrder] = []
            for cand in slotted_oversold:
                if _passes_weak(cand):
                    filt_left.append(cand)
                else:
                    stats["skipped_weak_market"] += 1
            filt_left.sort(key=lambda o: o.score, reverse=True)
            chosen_left = filt_left[:left_open] if left_open > 0 else []
            chosen_left_codes = {o.ts_code for o in chosen_left}

            filt_trend: list[PendingOrder] = []
            for cand in slotted_trend:
                if cand.ts_code in chosen_left_codes:
                    continue
                if _passes_weak(cand):
                    filt_trend.append(cand)
                else:
                    stats["skipped_weak_market"] += 1
            filt_trend.sort(key=lambda o: o.score, reverse=True)
            chosen_trend = filt_trend[:trend_open] if trend_open > 0 else []

            if len(filt_left) > left_open:
                stats["skipped_max_positions"] += len(filt_left) - left_open
            if len(filt_trend) > trend_open:
                stats["skipped_max_positions"] += len(filt_trend) - trend_open
            pending_orders.extend(chosen_left)
            pending_orders.extend(chosen_trend)
        else:
            filtered_candidates: list[PendingOrder] = []
            for cand in candidates:
                if _passes_weak(cand):
                    filtered_candidates.append(cand)
                else:
                    stats["skipped_weak_market"] += 1

            filtered_candidates.sort(key=lambda o: o.score, reverse=True)
            # Queue top-N candidates up to open slots (do not flood queue beyond max_positions)
            open_slots = max(0, max_positions - len(positions) - len(queued_buys))
            if open_slots > 0:
                pending_orders.extend(filtered_candidates[:open_slots])
            elif filtered_candidates:
                stats["skipped_max_positions"] += len(filtered_candidates)

    # Compute summary metrics
    final_equity = equity_curve[-1][1] if equity_curve else float(initial_capital)
    total_return = (final_equity / initial_capital) - 1.0
    ann_return = ((final_equity / initial_capital) ** (252.0 / max(1, trading_days_count))) - 1.0 if final_equity > 0 else -1.0

    peak = float(initial_capital)
    max_dd = 0.0
    for _, eq in equity_curve:
        if eq > peak:
            peak = eq
        dd = (peak - eq) / peak if peak > 0 else 0.0
        if dd > max_dd:
            max_dd = dd

    wins = [t for t in closed_trades if t["pnl"] > 0]
    losses = [t for t in closed_trades if t["pnl"] <= 0]
    gross_win = sum(t["pnl"] for t in wins)
    gross_loss = abs(sum(t["pnl"] for t in losses))
    pf = (gross_win / gross_loss) if gross_loss > 0 else (99.9 if gross_win > 0 else 0.0)
    win_rate = (len(wins) / len(closed_trades) * 100.0) if closed_trades else 0.0
    avg_hold = (sum(t["hold_days"] for t in closed_trades) / len(closed_trades)) if closed_trades else 0.0
    hs_ret = ((hs_end_close / hs_start_close) - 1.0) * 100.0 if (hs_start_close and hs_end_close) else 0.0

    return {
        "config": {
            "initial_capital": initial_capital,
            "strategy_mode": strategy_mode,
            "weak_market_policy": weak_market_policy,
            "exit_mode": exit_mode,
            "start_day": start_day,
            "end_day": end_day,
            "trading_days": trading_days_count,
            "max_positions": max_positions,
        },
        "metrics": {
            "final_equity": round(final_equity, 2),
            "total_return_pct": round(total_return * 100.0, 2),
            "annualized_return_pct": round(ann_return * 100.0, 2),
            "max_drawdown_pct": round(max_dd * 100.0, 2),
            "hs300_benchmark_return_pct": round(hs_ret, 2),
            "excess_return_pct": round(total_return * 100.0 - hs_ret, 2),
            "closed_trades": len(closed_trades),
            "open_positions_end": len(positions),
            "win_rate": round(win_rate, 2),
            "profit_factor": round(pf, 2),
            "total_fees": round(stats["total_fees"], 2),
            "fee_drag_pct": round(stats["total_fees"] / initial_capital * 100.0, 2),
            "avg_hold_days": round(avg_hold, 2),
        },
        "denominators": {
            k: round(v, 2) if isinstance(v, float) else v
            for k, v in stats.items()
        },
        "trades_sample": closed_trades[:5],
    }


def run_experiment_suite(plugin_dir: str | Path) -> dict:
    bundle = load_market_bundle(plugin_dir)
    experiments = {
        "GL-DEC-X01": [
            ("cap_20k", dict(initial_capital=20000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="fixed_15")),
            ("cap_100k", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="fixed_15")),
            ("cap_500k", dict(initial_capital=500000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="fixed_15")),
        ],
        "GL-DEC-X02": [
            ("mode_trend", dict(initial_capital=100000, strategy_mode="trend", weak_market_policy="stop_new", exit_mode="fixed_15")),
            ("mode_oversold", dict(initial_capital=100000, strategy_mode="oversold", weak_market_policy="stop_new", exit_mode="fixed_15")),
            ("mode_dual", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="fixed_15")),
        ],
        "GL-DEC-X03": [
            ("weak_none", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="none", exit_mode="fixed_15")),
            ("weak_stop_new", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="fixed_15")),
            ("weak_sector_top3rd", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="sector_top_third", exit_mode="fixed_15")),
            ("weak_stock_rs20", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="stock_rs20", exit_mode="fixed_15")),
        ],
        "GL-DEC-X04": [
            ("exit_fixed_15", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="fixed_15")),
            ("exit_chandelier_2_5atr", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="chandelier_2_5atr")),
            ("exit_crowding_partial", dict(initial_capital=100000, strategy_mode="dual", weak_market_policy="stop_new", exit_mode="crowding_partial")),
        ],
    }
    precomputed = precompute_daily_signals(bundle)
    results = {}
    for exp_id, cases in experiments.items():
        results[exp_id] = {}
        for label, kwargs in cases:
            results[exp_id][label] = run_backtest(bundle, precomputed=precomputed, **kwargs)
    return results


if __name__ == "__main__":
    import time
    t0 = time.time()
    out = run_experiment_suite(Path(__file__).resolve().parent)
    elapsed = round(time.time() - t0, 2)
    print(json.dumps({"elapsed_sec": elapsed, "results": out}, ensure_ascii=False, indent=2))
