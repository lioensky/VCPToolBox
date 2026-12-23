"""3-year cross-cycle ablation & walk-forward OOS research engine (`gl_ablation_research.py`).

Pure local SQLite (`market_data/research_history_v1.sqlite`), zero network access.
Reuses `gl_rsi.calc_rsi_wilder` and `gl_event_backtest` board-limit / fee helpers.

Suites:
- C1 (GL-DEC-X01): 3-proof bear-market ablation (9 policies + 100-trial random-matched Monte Carlo).
- C2 (GL-DEC-X02): Strategy modes x calendar sub-windows (2024 / 2025 / 2026) vs cash & HS300.
- C3 (GL-DEC-X03): Paired exit comparison on identical entry stream (6 exits).
- C4 (GL-DEC-X04): 5-tier capital scaling (20k / 50k / 100k / 500k / 2M).
- C5 (Cross-Year Sensitivity Sweep): RSI6 upper-cap sweep (60/65/70/75/None) across 2024/2025/2026.
- C6 (Batch 14 Production Baseline): Unified `gl_signal_kernel` left-side gates vs legacy simplified prototype; open-price sizing, T+0 close exit signals & true dual_prod slots (2026-12-23).
"""
from __future__ import annotations

import json
import math
import random
import time
from dataclasses import dataclass
from pathlib import Path

from gl_event_backtest import board_limit_pct, calc_buy_fee, calc_sell_fee
from gl_research_history import load_research_bundle
from gl_rsi import calc_rsi_wilder
from gl_signal_kernel import (
    eval_quality_mispriced_pullback_gates,
    eval_quality_mispriced_valuation_gate,
    eval_short_rebound_gates,
)

EX_RIGHT_ABS_TOL = 0.015
DEFAULT_STOP_PCT = 0.07
DEFAULT_MAX_POSITIONS = 5


def _ex_ratio(prev_raw: float | None, cur_pre: float) -> float:
    if prev_raw is None or prev_raw <= 0 or cur_pre <= 0:
        return 1.0
    if abs(cur_pre - prev_raw) <= EX_RIGHT_ABS_TOL:
        return 1.0
    ratio = cur_pre / prev_raw
    return ratio if 0.2 < ratio < 5.0 else 1.0


def _hs300_regime_and_rs20(hs_hist: list[float]) -> tuple[str, float]:
    if len(hs_hist) < 60:
        return "sideways", 0.0
    ma5 = sum(hs_hist[-5:]) / 5.0
    ma20 = sum(hs_hist[-20:]) / 20.0
    ma60 = sum(hs_hist[-60:]) / 60.0
    rs20 = (hs_hist[-1] / hs_hist[-21]) - 1.0 if len(hs_hist) >= 21 and hs_hist[-21] > 0 else 0.0
    if ma5 > ma20 > ma60:
        return "bull", rs20
    if ma5 < ma20 < ma60:
        return "bear", rs20
    return "sideways", rs20


def _atr14(ah: list[float], al: list[float], ac: list[float]) -> float | None:
    if len(ac) < 15:
        return None
    total = 0.0
    for i in range(-14, 0):
        h, l, pc = ah[i], al[i], ac[i - 1]
        tr = max(h - l, abs(h - pc), abs(l - pc))
        total += tr
    return total / 14.0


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
    track: str = "trend"


@dataclass
class Order:
    side: str
    ts_code: str
    reason: str
    score: float = 0.0
    sell_fraction: float = 1.0
    track: str = "trend"


def _open_mark_price(
    code: str,
    pos: Position,
    day_bars: dict[str, tuple],
    last_raw: dict[str, float],
) -> float:
    """Price known at market open (never intraday high/low/close)."""
    bar = day_bars.get(code)
    if bar is not None and bar[5] > 0:
        return bar[0]
    if bar is not None and bar[4] > 0:
        return bar[4]
    return last_raw.get(code, pos.raw_cost)


def precompute_3y_features(
    bundle: dict,
    *,
    start_day: str = "20240401",
    end_day: str = "20261218",
    min_mv_wan: float = 300000.0,
    min_avg_amount_k: float = 50000.0,
) -> dict:
    """Single pass over the 3-year archive producing all indicators and candidate pools."""
    days = bundle["days"]
    bars_all = bundle["bars_by_day"]
    basic_all = bundle["basic_by_day"]
    mf_all = bundle["mf_by_day"]
    hs_map = bundle["hs300_by_day"]
    stock_to_l1 = bundle["stock_to_l1"]
    l1_codes = bundle["l1_codes"]

    last_raw: dict[str, float] = {}
    cum_adj: dict[str, float] = {}
    adj_c: dict[str, list[float]] = {}
    adj_h: dict[str, list[float]] = {}
    adj_l: dict[str, list[float]] = {}
    vols: dict[str, list[float]] = {}
    amts: dict[str, list[float]] = {}
    mf_hist: dict[str, list[float]] = {}
    pe_hist: dict[str, list[float]] = {}
    pb_hist: dict[str, list[float]] = {}

    sec_navs: dict[str, list[float]] = {c: [1000.0] for c in l1_codes}
    hs_hist: list[float] = []

    by_day: dict[str, dict] = {}
    for idx, day in enumerate(days):
        if day > end_day:
            break
        in_win = day >= start_day
        day_bars = bars_all[idx]
        day_basic = basic_all[idx]
        day_mf = mf_all[idx]

        ex_open: dict[str, float] = {}
        if in_win:
            for code, bar in day_bars.items():
                if bar[5] <= 0:
                    continue
                ratio = _ex_ratio(last_raw.get(code), bar[4])
                if ratio != 1.0:
                    ex_open[code] = ratio

        sec_sums: dict[str, float] = {}
        sec_cnts: dict[str, int] = {}

        for code, bar in day_bars.items():
            op, hi, lo, cl, pre_c, vol, amt = bar
            if vol <= 0:
                continue
            ratio = _ex_ratio(last_raw.get(code), pre_c)
            cf = cum_adj.get(code, 1.0)
            if ratio != 1.0:
                cf = cf / ratio
            cum_adj[code] = cf
            last_raw[code] = cl

            acl = adj_c.setdefault(code, [])
            ahl = adj_h.setdefault(code, [])
            all_ = adj_l.setdefault(code, [])
            vll = vols.setdefault(code, [])
            aml = amts.setdefault(code, [])
            acl.append(cl * cf)
            ahl.append(hi * cf)
            all_.append(lo * cf)
            vll.append(vol)
            aml.append(amt)
            if len(acl) > 65:
                del acl[:-65]
                del ahl[:-65]
                del all_[:-65]
                del vll[:-65]
                del aml[:-65]

            mfl = mf_hist.setdefault(code, [])
            mfl.append(day_mf.get(code, 0.0) if code in day_mf else math.nan)
            if len(mfl) > 3:
                del mfl[:-3]

            bas = day_basic.get(code)
            if bas:
                pe_v, pb_v = bas[2], bas[3]
                if pe_v is not None and pe_v > 0:
                    pl = pe_hist.setdefault(code, [])
                    pl.append(pe_v)
                    if len(pl) > 250:
                        del pl[:-250]
                if pb_v is not None and pb_v > 0:
                    bl = pb_hist.setdefault(code, [])
                    bl.append(pb_v)
                    if len(bl) > 250:
                        del bl[:-250]

            l1 = stock_to_l1.get(code)
            if l1 and pre_c > 0:
                ret = (cl / pre_c) - 1.0
                if -0.35 <= ret <= 0.35:
                    sec_sums[l1] = sec_sums.get(l1, 0.0) + ret
                    sec_cnts[l1] = sec_cnts.get(l1, 0.0) + 1

        for l1 in l1_codes:
            nl = sec_navs[l1]
            cnt = sec_cnts.get(l1, 0)
            nl.append(nl[-1] * (1.0 + sec_sums[l1] / cnt) if cnt > 0 else nl[-1])
            if len(nl) > 30:
                del nl[:-30]

        if day in hs_map:
            hs_hist.append(hs_map[day])
            if len(hs_hist) > 80:
                del hs_hist[:-80]

        if not in_win:
            continue

        # SW2021 sector rank & non-downtrend check (matches production 3-proof spirit)
        sec_scores = []
        non_down_sectors = set()
        for l1 in l1_codes:
            nl = sec_navs[l1]
            if len(nl) >= 21 and nl[-6] > 0 and nl[-11] > 0 and nl[-21] > 0:
                s5 = (nl[-1] / nl[-6]) - 1.0
                s10 = (nl[-1] / nl[-11]) - 1.0
                s20 = (nl[-1] / nl[-21]) - 1.0
                sec_scores.append((0.5 * s5 + 0.5 * s20, l1))
                if not (s5 < 0 and s10 < 0 and s20 < 0):
                    non_down_sectors.add(l1)
        sec_scores.sort(reverse=True)
        top_n = max(1, len(sec_scores) // 3)
        proof_sector_set = {l1 for _, l1 in sec_scores[:top_n] if l1 in non_down_sectors}

        regime, hs_rs20 = _hs300_regime_and_rs20(hs_hist)

        # Precompute compact candidate lists & exit metrics
        # trend_raw tuples: (code, score_rs20, rsi6, p_sec, p_rs, p_mf)
        trend_raw: list[tuple] = []
        oversold_cands: list[tuple] = []
        oversold_legacy_cands: list[tuple] = []
        qm_cands: list[tuple] = []
        exit_feats: dict[str, tuple[float | None, float | None, float]] = {}

        for code, bar in day_bars.items():
            if bar[5] <= 0:
                continue
            ac = adj_c.get(code)
            if not ac or len(ac) < 15:
                continue
            cf = cum_adj.get(code, 1.0)
            # Only compute Wilder RSI6 for stocks passing basic price/liquidity OR holding pool (stored on demand)
            bas = day_basic.get(code)
            am = amts.get(code)
            liq_ok = (
                bar[3] >= 3.0
                and bas is not None
                and (bas[0] or 0.0) >= min_mv_wan
                and am is not None
                and len(am) >= 20
                and (sum(am[-20:]) / 20.0) >= min_avg_amount_k
            )
            atr_adj = _atr14(adj_h[code], adj_l[code], ac)
            atr_raw = (atr_adj / cf) if (atr_adj is not None and cf > 0) else None
            ma20_raw = (sum(ac[-20:]) / 20.0 / cf) if (len(ac) >= 20 and cf > 0) else 0.0

            if not liq_ok or len(ac) < 61:
                exit_feats[code] = (None, atr_raw, ma20_raw)
                continue

            rsi6 = calc_rsi_wilder(ac, period=6)
            exit_feats[code] = (rsi6, atr_raw, ma20_raw)
            if rsi6 is None:
                continue

            avg_amt = sum(am[-20:]) / 20.0
            ma5 = sum(ac[-5:]) / 5.0
            ma20 = sum(ac[-20:]) / 20.0
            ma60 = sum(ac[-60:]) / 60.0
            rs20 = (ac[-1] / ac[-21]) - 1.0 if ac[-21] > 0 else 0.0

            # 3-proof booleans for bear-market ablation
            l1 = stock_to_l1.get(code)
            p_sec = bool(l1 and l1 in proof_sector_set)
            p_rs = bool(rs20 > hs_rs20 and ma5 > ma20 > ma60)
            mfl = mf_hist.get(code, [])
            if len(mfl) >= 2 and not math.isnan(mfl[-1]) and not math.isnan(mfl[-2]):
                p_mf = bool((mfl[-1] + mfl[-2]) > 0.0 and mfl[-1] >= 0.0)
            else:
                p_mf = False

            # Trend candidate WITHOUT RSI upper cap (sweep 60/65/70/75/None later!)
            if ma5 > ma20 > ma60 and ac[-1] > ma5 and am[-1] >= 1.1 * avg_amt:
                trend_raw.append((code, rs20, rsi6, p_sec, p_rs, p_mf))

            # Production-aligned short-term oversold rebound candidate (gl_signal_kernel)
            mv_yi = round((bas[0] or 0.0) / 10000.0, 1)
            pe_cur, pb_cur = bas[2], bas[3]
            w20 = ac[-20:]
            var20 = sum((x - ma20) ** 2 for x in w20) / 20.0
            boll_dn = ma20 - 2.0 * math.sqrt(var20)
            bias20 = round((ac[-1] / ma20 - 1.0) * 100.0, 2) if ma20 > 0 else None
            vl = vols.get(code)
            vol_dry60 = None
            if vl is not None and len(vl) >= 60:
                v5 = sum(vl[-5:]) / 5.0
                v60 = sum(vl[-60:]) / 60.0
                if v60 > 0:
                    vol_dry60 = round(v5 / v60, 3)
            if eval_short_rebound_gates(
                mv_yi=mv_yi,
                pe_ttm=pe_cur,
                close=ac[-1],
                open_px=bar[0],
                bias20=bias20,
                rsi6=rsi6,
                boll_dn=boll_dn,
                vol_dry60=vol_dry60,
                candle_close=bar[3],
                candle_open=bar[0],
            )["passed"]:
                os_score = round(
                    max(0.0, (25.0 - min(rsi6, 25.0)) / 100.0)
                    + max(0.0, (-(bias20 or 0.0)) / 100.0),
                    6,
                )
                oversold_cands.append((code, os_score, rsi6, p_sec, p_rs, p_mf))

            # Legacy simplified oversold prototype preserved for historical comparison (+35.96% report line)
            ret5 = (ac[-1] / ac[-6] - 1.0) if ac[-6] > 0 else 0.0
            if rsi6 < 25.0 and am[-1] >= 0.8 * avg_amt and ret5 <= -0.05:
                oversold_legacy_cands.append((code, (25.0 - rsi6) / 100.0, rsi6, p_sec, p_rs, p_mf))

            # Quality mispriced candidate (shared gl_signal_kernel pullback + rolling <=30% PE/PB percentile)
            pl = pe_hist.get(code, [])
            bl = pb_hist.get(code, [])
            pe_pct = None
            pb_pct = None
            val_score = 0.0
            if len(pl) >= 60 and pe_cur is not None and pe_cur > 0:
                pe_pct = sum(1 for x in pl if x <= pe_cur) / len(pl) * 100.0
                if pe_pct <= 30.0:
                    val_score = max(val_score, (30.0 - pe_pct) / 100.0)
            if len(bl) >= 60 and pb_cur is not None and pb_cur > 0:
                pb_pct = sum(1 for x in bl if x <= pb_cur) / len(bl) * 100.0
                if pb_pct <= 30.0:
                    val_score = max(val_score, (30.0 - pb_pct) / 100.0)
            if (
                eval_quality_mispriced_pullback_gates(
                    mv_yi=mv_yi, close=ac[-1], ma20=ma20, bias20=bias20, rsi6=rsi6,
                )["passed"]
                and eval_quality_mispriced_valuation_gate(
                    pe_pct=pe_pct, pb_pct=pb_pct, allow_absolute_fallback=False, pct_label="滚动",
                )["passed"]
            ):
                qm_cands.append((code, val_score, rsi6, p_sec, p_rs, p_mf))

        by_day[day] = {
            "ex_open": ex_open,
            "last_raw_close": dict(last_raw),
            "regime": regime,
            "hs_close": hs_map.get(day),
            "exit_feats": exit_feats,
            "trend_raw": trend_raw,
            "oversold_cands": oversold_cands,
            "oversold_legacy_cands": oversold_legacy_cands,
            "qm_cands": qm_cands,
        }

    return {"start_day": start_day, "end_day": end_day, "by_day": by_day}


def _passes_bear_policy(
    policy: str,
    p_sec: bool,
    p_rs: bool,
    p_mf: bool,
    *,
    rng: random.Random | None = None,
    random_pass_rate: float = 0.0,
) -> bool:
    if policy == "none":
        return True
    if policy == "stop_new":
        return False
    if policy == "proof_sector":
        return p_sec
    if policy == "proof_rs20_ma":
        return p_rs
    if policy == "proof_moneyflow":
        return p_mf
    if policy == "proof_sector_rs":
        return p_sec and p_rs
    if policy == "proof_sector_flow":
        return p_sec and p_mf
    if policy == "proof_rs_flow":
        return p_rs and p_mf
    if policy == "proof_all_3":
        return p_sec and p_rs and p_mf
    if policy == "random_matched":
        return (rng.random() < random_pass_rate) if rng is not None else False
    return False


def simulate(
    bundle: dict,
    pre: dict,
    *,
    initial_capital: float = 100000.0,
    strategy_mode: str = "trend",
    bear_policy: str = "proof_all_3",
    exit_mode: str = "fixed_15",
    rsi_cap: float | None = 65.0,
    start_day: str = "20240401",
    end_day: str = "20261218",
    max_positions: int = DEFAULT_MAX_POSITIONS,
    stop_pct: float = DEFAULT_STOP_PCT,
    random_seed: int = 20261219,
    random_pass_rate: float = 0.0,
    left_max_slots: int | None = None,
    trend_max_slots: int | None = None,
    include_trades: bool = False,
) -> dict:
    """Fast event-driven simulation consuming precomputed 3-year features."""
    days = bundle["days"]
    bars_all = bundle["bars_by_day"]
    by_day = pre["by_day"]
    rng = random.Random(random_seed) if bear_policy == "random_matched" else None
    is_slotted = strategy_mode == "dual_prod"
    if is_slotted:
        l_cap = left_max_slots if left_max_slots is not None else (max_positions + 1) // 2
        t_cap = trend_max_slots if trend_max_slots is not None else max(0, max_positions - l_cap)
    else:
        l_cap = t_cap = max_positions

    cash = float(initial_capital)
    positions: dict[str, Position] = {}
    pending: list[Order] = []
    last_raw: dict[str, float] = {}
    closed: list[dict] = []
    fills: list[dict] = []
    eq_curve: list[float] = []
    hs_start = hs_end = None

    stats = {
        "signals_total": 0,
        "bear_signals": 0,
        "bear_passed": 0,
        "filled_buys": 0,
        "skipped_cash": 0,
        "skipped_limit_up": 0,
        "skipped_bear": 0,
        "deferred_limit_down": 0,
        "deferred_suspended": 0,
        "ex_right_adj": 0,
        "total_fees": 0.0,
    }

    for idx, day in enumerate(days):
        if day < start_day:
            continue
        if day > end_day:
            break
        pday = by_day.get(day)
        if pday is None:
            continue
        day_bars = bars_all[idx]

        # Track HS300 over exact active sub-window
        hsc = pday["hs_close"]
        if hsc:
            if hs_start is None:
                hs_start = hsc
            hs_end = hsc

        # Step 0: Apply overnight ex-right adjustments before open valuation or order execution
        for code, pos in positions.items():
            if pos.entry_day >= day:
                continue
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                continue
            ratio = pday["ex_open"].get(code, 1.0)
            if ratio != 1.0:
                pos.shares /= ratio
                pos.raw_cost *= ratio
                pos.stop_price *= ratio
                pos.target_price *= ratio
                pos.highest_price *= ratio
                stats["ex_right_adj"] += 1

        next_pending: list[Order] = []

        # Execute pending sells & buys at open
        sells = [o for o in pending if o.side == "sell"]
        buys = [o for o in pending if o.side == "buy"]

        for o in sells:
            pos = positions.get(o.ts_code)
            if pos is None:
                continue
            if pos.entry_day >= day:
                next_pending.append(o)
                continue
            bar = day_bars.get(o.ts_code)
            if bar is None or bar[5] <= 0:
                stats["deferred_suspended"] += 1
                next_pending.append(o)
                continue
            op, _h, _l, _c, pre_c, _v, _a = bar
            ld = round(pre_c * (1.0 - board_limit_pct(o.ts_code)), 2)
            if op <= ld + 0.005:
                stats["deferred_limit_down"] += 1
                next_pending.append(o)
                continue

            if o.sell_fraction < 1.0 and pos.shares >= 200:
                s_qty = float(int((pos.shares * o.sell_fraction) // 100) * 100)
                if s_qty < 100:
                    continue
            else:
                s_qty = pos.shares

            gross = s_qty * op
            fee = calc_sell_fee(gross)
            cash += gross - fee
            stats["total_fees"] += fee
            rem = pos.shares - s_qty
            alloc_fee = pos.entry_fee * (s_qty / pos.shares)
            cost = s_qty * pos.raw_cost + alloc_fee
            pnl = (gross - fee) - cost
            closed.append({
                "ts_code": o.ts_code,
                "entry_day": pos.entry_day,
                "exit_day": day,
                "shares": s_qty,
                "price": op,
                "pnl": pnl,
                "hold": idx - pos.entry_idx,
                "reason": o.reason,
                "track": pos.track,
            })
            if include_trades:
                fills.append({
                    "side": "sell",
                    "day": day,
                    "ts_code": o.ts_code,
                    "shares": s_qty,
                    "price": op,
                    "fee": fee,
                    "reason": o.reason,
                    "track": pos.track,
                })
            if rem < 1e-6:
                del positions[o.ts_code]
            else:
                pos.shares = rem
                pos.entry_fee -= alloc_fee
                pos.partial_sold = True

        # Lock open-time equity & per-slot budget once across all buys in the same batch
        eq_open = cash + sum(
            p.shares * _open_mark_price(c, p, day_bars, last_raw)
            for c, p in positions.items()
        )
        slot_budget = eq_open / max_positions if max_positions > 0 else 0.0

        for o in buys:
            if o.ts_code in positions or len(positions) >= max_positions:
                continue
            if is_slotted:
                if o.track == "left" and sum(1 for p in positions.values() if p.track == "left") >= l_cap:
                    continue
                if o.track == "trend" and sum(1 for p in positions.values() if p.track == "trend") >= t_cap:
                    continue
            bar = day_bars.get(o.ts_code)
            if bar is None or bar[5] <= 0:
                stats["deferred_suspended"] += 1
                continue
            op, _h, _l, _c, pre_c, _v, _a = bar
            lu = round(pre_c * (1.0 + board_limit_pct(o.ts_code)), 2)
            if op >= lu - 0.005:
                stats["skipped_limit_up"] += 1
                continue
            budget = min(cash, slot_budget)
            shares = int(budget // (op * 100.0)) * 100
            while shares >= 100 and (shares * op + calc_buy_fee(shares * op)) > cash:
                shares -= 100
            if shares < 100:
                stats["skipped_cash"] += 1
                continue
            gross = shares * op
            fee = calc_buy_fee(gross)
            cash = max(0.0, cash - gross - fee)
            stats["total_fees"] += fee
            stats["filled_buys"] += 1
            positions[o.ts_code] = Position(
                ts_code=o.ts_code,
                entry_day=day,
                entry_idx=idx,
                shares=float(shares),
                raw_cost=op,
                entry_fee=fee,
                stop_price=op * (1.0 - stop_pct),
                target_price=op * (1.20 if exit_mode == "fixed_20" else 1.15),
                highest_price=op,
                track=o.track,
            )
            if include_trades:
                fills.append({
                    "side": "buy",
                    "day": day,
                    "ts_code": o.ts_code,
                    "shares": float(shares),
                    "price": op,
                    "fee": fee,
                    "reason": o.reason,
                    "track": o.track,
                })
        pending = next_pending

        # Update high watermark for held positions
        for code, pos in positions.items():
            bar = day_bars.get(code)
            if bar is not None and bar[5] > 0 and bar[1] > pos.highest_price:
                pos.highest_price = bar[1]

        last_raw = pday["last_raw_close"]

        # Mark-to-market equity
        mv = sum(
            pos.shares * (day_bars[c][3] if c in day_bars else last_raw.get(c, pos.raw_cost))
            for c, pos in positions.items()
        )
        eq = cash + mv
        if not math.isfinite(eq):
            raise RuntimeError("NaN equity detected")
        eq_curve.append(eq)

        # Exit signals
        q_sells = {o.ts_code for o in pending if o.side == "sell"}
        q_buys = {o.ts_code for o in pending if o.side == "buy"}
        exit_feats = pday["exit_feats"]

        for code, pos in list(positions.items()):
            # T+1 lock applies to sell execution at open, not close-of-day signal generation
            if code in q_sells or pos.entry_day > day:
                continue
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                continue
            cl = bar[3]
            hd = idx - pos.entry_idx
            gain = (cl / pos.raw_cost) - 1.0 if pos.raw_cost > 0 else 0.0
            if cl <= pos.stop_price:
                pending.append(Order("sell", code, "stop_loss", track=pos.track))
                continue
            rsi6, atr_r, ma20_r = exit_feats.get(code, (None, None, 0.0))
            if exit_mode in ("fixed_15", "fixed_20"):
                if cl >= pos.target_price:
                    pending.append(Order("sell", code, exit_mode, track=pos.track))
                elif hd >= 20:
                    pending.append(Order("sell", code, "time_20d", track=pos.track))
            elif exit_mode in ("chandelier_2_5atr", "chandelier_3_0atr"):
                mult = 2.5 if exit_mode == "chandelier_2_5atr" else 3.0
                if atr_r is not None:
                    tr = pos.highest_price - mult * atr_r
                    if tr > pos.stop_price:
                        pos.stop_price = tr
                if cl <= pos.stop_price:
                    pending.append(Order("sell", code, exit_mode, track=pos.track))
                elif hd >= 30:
                    pending.append(Order("sell", code, "time_30d", track=pos.track))
            elif exit_mode == "crowding_partial":
                if not pos.partial_sold and rsi6 is not None and rsi6 >= 70.0 and gain >= 0.06 and pos.shares >= 200:
                    pending.append(Order("sell", code, "crowding_50", sell_fraction=0.5, track=pos.track))
                elif pos.partial_sold and (cl < pos.highest_price * 0.95 or (ma20_r > 0 and cl < ma20_r)):
                    pending.append(Order("sell", code, "trail_after_partial", track=pos.track))
                elif hd >= 25:
                    pending.append(Order("sell", code, "time_25d", track=pos.track))
            elif exit_mode == "ma20_break":
                if ma20_r > 0 and cl < ma20_r and hd >= 3:
                    pending.append(Order("sell", code, "ma20_break", track=pos.track))
                elif hd >= 40:
                    pending.append(Order("sell", code, "time_40d", track=pos.track))

        # Entry signals
        is_bear = pday["regime"] == "bear"
        if is_slotted:
            # True independent slot allocation: rank inside each track, never compare heterogeneous scores
            left_held = sum(1 for p in positions.values() if p.track == "left")
            left_queued = sum(1 for o in pending if o.side == "buy" and o.track == "left")
            trend_held = sum(1 for p in positions.values() if p.track == "trend")
            trend_queued = sum(1 for o in pending if o.side == "buy" and o.track == "trend")
            left_open = max(0, l_cap - left_held - left_queued)
            trend_open = max(0, t_cap - trend_held - trend_queued)

            left_elig: list[Order] = []
            for code, score, _rsi, _p_sec, _p_rs, _p_mf in pday["oversold_cands"]:
                if code in positions or code in q_buys:
                    continue
                stats["signals_total"] += 1
                left_elig.append(Order("buy", code, "entry", score=score, track="left"))
            left_elig.sort(key=lambda o: o.score, reverse=True)
            chosen_left = left_elig[:left_open] if left_open > 0 else []
            chosen_codes = {o.ts_code for o in chosen_left}

            trend_elig: list[Order] = []
            for code, score, rsi6, p_sec, p_rs, p_mf in pday["trend_raw"]:
                if not (rsi_cap is None or rsi6 <= rsi_cap):
                    continue
                if code in positions or code in q_buys or code in chosen_codes:
                    continue
                stats["signals_total"] += 1
                if is_bear:
                    stats["bear_signals"] += 1
                    if not _passes_bear_policy(bear_policy, p_sec, p_rs, p_mf, rng=rng, random_pass_rate=random_pass_rate):
                        stats["skipped_bear"] += 1
                        continue
                    stats["bear_passed"] += 1
                trend_elig.append(Order("buy", code, "entry", score=score, track="trend"))
            trend_elig.sort(key=lambda o: o.score, reverse=True)
            chosen_trend = trend_elig[:trend_open] if trend_open > 0 else []

            pending.extend(chosen_left)
            pending.extend(chosen_trend)
        else:
            # list of (code, score, rsi6, p_sec, p_rs, p_mf, bypass_bear, track)
            if strategy_mode == "trend":
                pool = [(*c, False, "trend") for c in pday["trend_raw"] if (rsi_cap is None or c[2] <= rsi_cap)]
            elif strategy_mode == "oversold":
                pool = [(*c, False, "left") for c in pday["oversold_cands"]]
            elif strategy_mode == "oversold_legacy":
                pool = [(*c, False, "left") for c in pday.get("oversold_legacy_cands", pday["oversold_cands"])]
            elif strategy_mode == "quality_mispriced":
                pool = [(*c, False, "left") for c in pday["qm_cands"]]
            else:
                t_part = [(*c, False, "trend") for c in pday["trend_raw"] if (rsi_cap is None or c[2] <= rsi_cap)]
                pool = t_part + [(*c, False, "left") for c in pday["oversold_cands"]]

            elig = []
            for code, score, _rsi, p_sec, p_rs, p_mf, bypass_bear, trk in pool:
                if code in positions or code in q_buys:
                    continue
                stats["signals_total"] += 1
                if is_bear and not bypass_bear:
                    stats["bear_signals"] += 1
                    if not _passes_bear_policy(bear_policy, p_sec, p_rs, p_mf, rng=rng, random_pass_rate=random_pass_rate):
                        stats["skipped_bear"] += 1
                        continue
                    stats["bear_passed"] += 1
                elig.append(Order("buy", code, "entry", score=score, track=trk))

            elig.sort(key=lambda o: o.score, reverse=True)
            slots = max(0, max_positions - len(positions) - len(q_buys))
            if slots > 0:
                pending.extend(elig[:slots])

    # Summary stats
    n_days = len(eq_curve)
    final_eq = eq_curve[-1] if eq_curve else float(initial_capital)
    tot_ret = (final_eq / initial_capital - 1.0) * 100.0
    ann_ret = ((final_eq / initial_capital) ** (252.0 / max(1, n_days)) - 1.0) * 100.0 if final_eq > 0 else -100.0
    peak = float(initial_capital)
    max_dd = 0.0
    for eq in eq_curve:
        if eq > peak:
            peak = eq
        dd = (peak - eq) / peak * 100.0 if peak > 0 else 0.0
        if dd > max_dd:
            max_dd = dd

    wins = [t for t in closed if t["pnl"] > 0]
    losses = [t for t in closed if t["pnl"] <= 0]
    gw = sum(t["pnl"] for t in wins)
    gl = abs(sum(t["pnl"] for t in losses))
    pf = round(gw / gl, 2) if gl > 0 else (99.9 if gw > 0 else 0.0)
    wr = round(len(wins) / len(closed) * 100.0, 2) if closed else 0.0
    avg_h = round(sum(t["hold"] for t in closed) / len(closed), 2) if closed else 0.0
    hs_ret = round((hs_end / hs_start - 1.0) * 100.0, 2) if (hs_start and hs_end) else 0.0

    result = {
        "trading_days": n_days,
        "final_equity": round(final_eq, 2),
        "total_return_pct": round(tot_ret, 2),
        "ann_return_pct": round(ann_ret, 2),
        "max_dd_pct": round(max_dd, 2),
        "hs300_ret_pct": hs_ret,
        "excess_vs_hs300_pp": round(tot_ret - hs_ret, 2),
        "closed_trades": len(closed),
        "win_rate_pct": wr,
        "profit_factor": pf,
        "avg_hold_days": avg_h,
        "fees": round(stats["total_fees"], 2),
        "fee_drag_pct": round(stats["total_fees"] / initial_capital * 100.0, 2),
        "signals_total": stats["signals_total"],
        "bear_signals": stats["bear_signals"],
        "bear_passed": stats["bear_passed"],
        "filled_buys": stats["filled_buys"],
        "skipped_cash": stats["skipped_cash"],
        "skipped_limit_up": stats["skipped_limit_up"],
        "skipped_bear": stats["skipped_bear"],
        "deferred_limit_down": stats["deferred_limit_down"],
        "deferred_suspended": stats["deferred_suspended"],
        "ex_right_adj": stats["ex_right_adj"],
    }
    if include_trades:
        result["fills"] = fills
        result["closed_details"] = closed
    return result


def _build_production_baseline_suite(bundle: dict, pre: dict) -> dict:
    windows = [
        ("full_2024_2026", "20240401", "20261218"),
        ("y2024", "20240401", "20241231"),
        ("y2025", "20250101", "20251231"),
        ("y2026", "20260101", "20261218"),
    ]
    specs = {
        "trend_prod_stop_new_rsi60_fixed15": dict(
            strategy_mode="trend", rsi_cap=60.0, bear_policy="stop_new", exit_mode="fixed_15",
        ),
        "trend_prod_stop_new_rsi60_atr3": dict(
            strategy_mode="trend", rsi_cap=60.0, bear_policy="stop_new", exit_mode="chandelier_3_0atr",
        ),
        "oversold_prod_kernel_all_regimes_fixed15": dict(
            strategy_mode="oversold", bear_policy="none", exit_mode="fixed_15",
        ),
        "oversold_prod_kernel_all_regimes_ma20": dict(
            strategy_mode="oversold", bear_policy="none", exit_mode="ma20_break",
        ),
        "oversold_legacy_simplified_all_regimes_fixed15": dict(
            strategy_mode="oversold_legacy", bear_policy="none", exit_mode="fixed_15",
        ),
        "oversold_legacy_simplified_proof3_fixed15": dict(
            strategy_mode="oversold_legacy", bear_policy="proof_all_3", exit_mode="fixed_15",
        ),
        "qm_prod_kernel_all_regimes_fixed15": dict(
            strategy_mode="quality_mispriced", bear_policy="none", exit_mode="fixed_15",
        ),
        "dual_prod_rsi60_trend_stop_left_active_fixed15": dict(
            strategy_mode="dual_prod", rsi_cap=60.0, bear_policy="stop_new", exit_mode="fixed_15",
        ),
    }
    out = {}
    for wname, s, e in windows:
        out[wname] = {
            name: simulate(bundle, pre, start_day=s, end_day=e, **kw)
            for name, kw in specs.items()
        }
    return out


def run_production_baseline_suite(plugin_dir: str | Path) -> dict:
    """Batch 14: standalone production-aligned baseline comparison vs legacy prototype."""
    t0 = time.time()
    bundle = load_research_bundle(plugin_dir)
    t1 = time.time()
    pre = precompute_3y_features(bundle, start_day="20240401", end_day="20261218")
    t2 = time.time()
    c6 = _build_production_baseline_suite(bundle, pre)
    t3 = time.time()
    return {
        "timings_sec": {
            "load_sqlite": round(t1 - t0, 2),
            "precompute_3y": round(t2 - t1, 2),
            "simulations": round(t3 - t2, 2),
            "total": round(t3 - t0, 2),
        },
        "C6_production_baseline": c6,
    }


def run_all_suites(plugin_dir: str | Path) -> dict:
    t0 = time.time()
    bundle = load_research_bundle(plugin_dir)
    t1 = time.time()
    pre = precompute_3y_features(bundle, start_day="20240401", end_day="20261218")
    t2 = time.time()

    # C1: 3-proof bear-market ablation + 100-trial random-matched Monte Carlo
    c1_policies = [
        "none", "stop_new", "proof_sector", "proof_rs20_ma", "proof_moneyflow",
        "proof_sector_rs", "proof_sector_flow", "proof_rs_flow", "proof_all_3",
    ]
    c1 = {p: simulate(bundle, pre, strategy_mode="trend", bear_policy=p, exit_mode="fixed_15") for p in c1_policies}
    p3 = c1["proof_all_3"]
    match_rate = (p3["bear_passed"] / p3["bear_signals"]) if p3["bear_signals"] > 0 else 0.0
    mc_rets = sorted([
        simulate(
            bundle, pre, strategy_mode="trend", bear_policy="random_matched",
            exit_mode="fixed_15", random_seed=1000 + i, random_pass_rate=match_rate,
        )["total_return_pct"]
        for i in range(100)
    ])
    pct_rank = sum(1 for x in mc_rets if x <= p3["total_return_pct"])
    c1_mc = {
        "trials": 100,
        "matched_bear_pass_rate_pct": round(match_rate * 100.0, 2),
        "mc_mean_ret_pct": round(sum(mc_rets) / len(mc_rets), 2),
        "mc_p5_ret_pct": mc_rets[5],
        "mc_p95_ret_pct": mc_rets[95],
        "proof_all_3_ret_pct": p3["total_return_pct"],
        "proof_all_3_percentile": pct_rank,
    }

    # C2: Strategy modes x calendar sub-windows
    windows = [
        ("full_2024_2026", "20240401", "20261218"),
        ("y2024", "20240401", "20241231"),
        ("y2025", "20250101", "20251231"),
        ("y2026", "20260101", "20261218"),
    ]
    c2 = {}
    for wname, s, e in windows:
        c2[wname] = {
            mode: simulate(bundle, pre, strategy_mode=mode, bear_policy="proof_all_3", exit_mode="fixed_15", start_day=s, end_day=e)
            for mode in ("trend", "oversold", "quality_mispriced", "dual")
        }

    # C3: Paired exit comparison on identical trend + proof_all_3 entry stream
    c3 = {
        ex: simulate(bundle, pre, strategy_mode="trend", bear_policy="proof_all_3", exit_mode=ex)
        for ex in ("fixed_15", "fixed_20", "chandelier_2_5atr", "chandelier_3_0atr", "crowding_partial", "ma20_break")
    }

    # C4: 5-tier capital scaling
    c4 = {
        str(cap): simulate(bundle, pre, initial_capital=cap, strategy_mode="trend", bear_policy="proof_all_3", exit_mode="fixed_15")
        for cap in (20000, 50000, 100000, 500000, 2000000)
    }

    # C5: Walk-Forward OOS RSI6 sensitivity sweep across 3 yearly folds
    c5 = {}
    for cap in (60.0, 65.0, 70.0, 75.0, None):
        lbl = f"rsi_{int(cap)}" if cap is not None else "rsi_none"
        c5[lbl] = {
            wname: simulate(bundle, pre, strategy_mode="trend", bear_policy="proof_all_3", exit_mode="fixed_15", rsi_cap=cap, start_day=s, end_day=e)
            for wname, s, e in windows
        }

    # C6: Batch 14 production-aligned baseline vs legacy prototype
    c6 = _build_production_baseline_suite(bundle, pre)

    t3 = time.time()
    return {
        "timings_sec": {
            "load_sqlite": round(t1 - t0, 2),
            "precompute_3y": round(t2 - t1, 2),
            "all_simulations": round(t3 - t2, 2),
            "total": round(t3 - t0, 2),
        },
        "C1_three_proof_ablation": c1,
        "C1_random_matched_mc": c1_mc,
        "C2_modes_by_window": c2,
        "C3_exit_comparison": c3,
        "C4_capital_tiers": c4,
        "C5_rsi_walk_forward": c5,
        "C6_production_baseline": c6,
    }


if __name__ == "__main__":
    res = run_all_suites(Path(__file__).resolve().parent)
    print(json.dumps(res, ensure_ascii=False, indent=2))
