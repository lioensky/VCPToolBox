"""3-year local paired counterfactual & portfolio exit empirical study (`gl_exit_experiments.py`).

Pure local SQLite (`market_data/research_history_v1.sqlite`), zero network access.
Research evidence ONLY — NEVER modifies production `risk_config.json`, `main.py`, or live rules.

Covers EXIT-EXP-01..07 (P3 of GL-EXIT-20261225):
- Layer 1: Identical-entry paired single-position counterfactuals on `trend`, `left_rebound`,
  and `left_quality` signals across `20k` (single-lot constrained) vs `100k` (multi-lot) tiers,
  measuring net return, MFE capture, p5 tail risk, post-sell +5/+10/+20d trajectory, and 2024/2025/2026 splits.
- Layer 2: Capital-constrained `dual_prod` portfolio replay (`27,000` real-scale vs `500,000` paper-scale),
  comparing uniform vs strategy-paired exits and equal-cash release replacement vs random seed `20261225`.
"""
from __future__ import annotations

import json
import math
import random
import statistics
import time
from pathlib import Path

from gl_ablation_research import (
    EX_RIGHT_ABS_TOL,
    _ex_ratio,
    precompute_3y_features,
    simulate,
)
from gl_event_backtest import board_limit_pct, calc_buy_fee, calc_sell_fee
from gl_research_history import load_research_bundle

RANDOM_SEED = 20261225
DEFAULT_STOP_PCT = 0.07
MAX_SAMPLE_PER_TRACK = 600


def _build_entry_samples(bundle: dict, pre: dict) -> dict[str, list[tuple[int, str, str]]]:
    """Collect deterministic non-overlapping (day_idx, day, ts_code) entries per strategy track."""
    days = bundle["days"]
    by_day = pre["by_day"]
    samples: dict[str, list[tuple[int, str, str]]] = {
        "trend": [],
        "left_rebound": [],
        "left_quality": [],
    }
    cooldown: dict[tuple[str, str], int] = {}

    for idx, day in enumerate(days[:-25]):
        pday = by_day.get(day)
        if not pday:
            continue
        is_bear = pday["regime"] == "bear"

        # Trend entries (skip bear without 3-proofs to match production discipline)
        t_cands = [
            (code, score) for code, score, rsi6, p_sec, p_rs, p_mf in pday["trend_raw"]
            if rsi6 <= 60.0 and (not is_bear or (p_sec and p_rs and p_mf))
        ]
        t_cands.sort(key=lambda x: x[1], reverse=True)
        for code, _ in t_cands[:2]:
            if idx - cooldown.get(("trend", code), -999) >= 20:
                samples["trend"].append((idx, day, code))
                cooldown[("trend", code)] = idx

        # Left oversold rebound
        lr_cands = sorted([(c[0], c[1]) for c in pday["oversold_cands"]], key=lambda x: x[1], reverse=True)
        for code, _ in lr_cands[:2]:
            if idx - cooldown.get(("left_rebound", code), -999) >= 15:
                samples["left_rebound"].append((idx, day, code))
                cooldown[("left_rebound", code)] = idx

        # Left quality mispriced
        lq_cands = sorted([(c[0], c[1]) for c in pday["qm_cands"]], key=lambda x: x[1], reverse=True)
        for code, _ in lq_cands[:2]:
            if idx - cooldown.get(("left_quality", code), -999) >= 30:
                samples["left_quality"].append((idx, day, code))
                cooldown[("left_quality", code)] = idx

    # Deterministically subsample if track exceeds cap so run completes quickly & evenly across years
    rng = random.Random(RANDOM_SEED)
    for k, lst in list(samples.items()):
        if len(lst) > MAX_SAMPLE_PER_TRACK:
            picked = sorted(rng.sample(lst, MAX_SAMPLE_PER_TRACK), key=lambda x: x[0])
            samples[k] = picked
    return samples


def _forward_return_after_exit(
    days: list[str],
    bars_all: list[dict],
    code: str,
    exit_idx: int,
    exit_price: float,
    horizon: int,
) -> float | None:
    """Ex-right adjusted post-exit close return (%) over `horizon` trading days."""
    if exit_price <= 0:
        return None
    target_idx = exit_idx + horizon
    if target_idx >= len(days):
        return None
    cum_adj = 1.0
    prev_cl = exit_price
    last_cl = None
    for j in range(exit_idx + 1, target_idx + 1):
        bar = bars_all[j].get(code)
        if bar is None or bar[5] <= 0:
            continue
        _op, _h, _l, cl, pre_c, _v, _a = bar
        ratio = _ex_ratio(prev_cl, pre_c)
        if ratio != 1.0:
            cum_adj = cum_adj / ratio
        prev_cl = cl
        last_cl = cl * cum_adj
    if last_cl is None:
        return None
    return (last_cl / exit_price - 1.0) * 100.0


def _simulate_single_trade(
    bundle: dict,
    pre: dict,
    entry_sig_idx: int,
    code: str,
    rule: str,
    *,
    slot_budget: float,
    max_hold: int = 60,
) -> dict | None:
    """Execute one strictly causal T+1-open entry with the specified exit rule."""
    days = bundle["days"]
    bars_all = bundle["bars_by_day"]
    by_day = pre["by_day"]

    # T+1 open entry
    ent_idx = entry_sig_idx + 1
    if ent_idx >= len(days) - 2:
        return None
    ent_bar = bars_all[ent_idx].get(code)
    if ent_bar is None or ent_bar[5] <= 0:
        return None
    ent_op, ent_hi, ent_lo, ent_cl, ent_pre, _ev, _ea = ent_bar
    lu = round(ent_pre * (1.0 + board_limit_pct(code)), 2)
    if ent_op >= lu - 0.005 or ent_op <= 0:
        return None

    shares = int(slot_budget // (ent_op * 100.0)) * 100
    while shares >= 100 and (shares * ent_op + calc_buy_fee(shares * ent_op)) > slot_budget:
        shares -= 100
    if shares < 100:
        return None

    rem_shares = float(shares)
    entry_fee = calc_buy_fee(rem_shares * ent_op)
    entry_cost_total = rem_shares * ent_op + entry_fee
    stop_px = ent_op * (1.0 - DEFAULT_STOP_PCT)
    # Use actual entry-day high & close so day+1 ex-right check NEVER mistakes day-0 return for a split!
    hwm_adj = max(ent_op, ent_hi) if ent_hi > 0 else ent_op
    cum_adj = 1.0
    prev_raw = ent_cl if ent_cl > 0 else ent_op
    partial_sold = False
    realized_cash = 0.0
    pending_sell_frac = 0.0
    pending_reason = None
    last_exit_idx = ent_idx
    last_exit_px = prev_raw
    last_reason = "window_end"

    # Evaluate T+0 close-of-day signal (executes next day open under T+1 rules, consistent with gl_ablation_research)
    if ent_cl > 0:
        ent_pday = by_day.get(days[ent_idx])
        _e_rsi, e_atr, _e_ma20 = (ent_pday["exit_feats"].get(code, (None, None, 0.0)) if ent_pday else (None, None, 0.0))
        e_gain_cl = ent_cl / ent_op - 1.0
        e_mfe = hwm_adj / ent_op - 1.0
        e_rng = ent_hi - ent_lo
        e_rcp = ((ent_cl - ent_lo) / e_rng) if e_rng > 0 else 0.5
        e_amp = (e_rng / ent_pre) if ent_pre > 0 else 0.0
        if ent_cl <= stop_px:
            pending_sell_frac, pending_reason = 1.0, "stop_loss"
        elif rule == "fixed_8" and e_gain_cl >= 0.08:
            pending_sell_frac, pending_reason = 1.0, "fixed_8"
        elif rule == "fixed_12" and e_gain_cl >= 0.12:
            pending_sell_frac, pending_reason = 1.0, "fixed_12"
        elif rule == "fixed_15" and e_gain_cl >= 0.15:
            pending_sell_frac, pending_reason = 1.0, "fixed_15"
        elif rule == "fixed_20" and e_gain_cl >= 0.20:
            pending_sell_frac, pending_reason = 1.0, "fixed_20"
        elif rule == "partial_12_trail" and e_gain_cl >= 0.12:
            pending_sell_frac, pending_reason = (0.5, "partial_12") if rem_shares >= 200 else (1.0, "single_lot_full_12")
        elif rule == "chandelier_2_5atr":
            if e_atr is not None:
                stop_px = max(stop_px, hwm_adj - 2.5 * e_atr)
            if ent_cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "chandelier_2_5atr"
        elif rule == "chandelier_3_0atr":
            if e_atr is not None:
                stop_px = max(stop_px, hwm_adj - 3.0 * e_atr)
            if ent_cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "chandelier_3_0atr"
        elif rule == "early_breakeven_3":
            if e_mfe >= 0.03 and ent_op > stop_px:
                stop_px = ent_op
            if ent_cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "early_be_3"
        elif rule == "mfe_giveback_7_45":
            if e_mfe >= 0.07:
                stop_px = max(stop_px, ent_op + (hwm_adj - ent_op) * 0.55)
            if ent_cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "mfe_gb_7_45"
        elif rule == "mfe_giveback_10_40":
            if e_mfe >= 0.10:
                stop_px = max(stop_px, ent_op + (hwm_adj - ent_op) * 0.60)
            if ent_cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "mfe_gb_10_40"
        elif rule == "candle_reversal_8":
            if e_mfe >= 0.08 and e_amp >= 0.06 and e_rcp <= 0.25:
                pending_sell_frac, pending_reason = 1.0, "candle_rev_8"
            elif e_atr is not None:
                stop_px = max(stop_px, hwm_adj - 3.0 * e_atr)
                if ent_cl <= stop_px:
                    pending_sell_frac, pending_reason = 1.0, "chandelier_fallback"
        elif rule == "stagnation_10d_2pct" and e_atr is not None:
            stop_px = max(stop_px, hwm_adj - 3.0 * e_atr)
            if ent_cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "chandelier_fallback"

    for j in range(ent_idx + 1, min(len(days), ent_idx + max_hold + 1)):
        day = days[j]
        bar = bars_all[j].get(code)
        pday = by_day.get(day)
        if bar is None or bar[5] <= 0:
            continue
        op, hi, lo, cl, pre_c, _v, _a = bar

        # Overnight ex-right adjustment
        ratio = _ex_ratio(prev_raw, pre_c)
        if ratio != 1.0:
            cum_adj = cum_adj / ratio
            stop_px *= ratio
            hwm_adj *= ratio
            rem_shares /= ratio

        # Execute pending sell at open if not limit-down
        if pending_sell_frac > 0:
            ld = round(pre_c * (1.0 - board_limit_pct(code)), 2)
            if op > ld + 0.005:
                if pending_sell_frac < 0.999 and rem_shares >= 200:
                    s_qty = float(int((rem_shares * pending_sell_frac) // 100) * 100)
                    if s_qty < 100:
                        s_qty = rem_shares
                else:
                    s_qty = rem_shares
                gross = s_qty * op
                realized_cash += gross - calc_sell_fee(gross)
                rem_shares -= s_qty
                last_exit_idx = j
                last_exit_px = op
                last_reason = pending_reason or rule
                if pending_sell_frac < 0.999 and rem_shares >= 100:
                    partial_sold = True
                    # Move stop to breakeven on remaining leg after partial take-profit
                    breakeven = ent_op / cum_adj
                    if breakeven > stop_px:
                        stop_px = breakeven
                pending_sell_frac = 0.0
                pending_reason = None
                if rem_shares < 1e-6:
                    break

        # Update HWM using today's full range (post-entry days)
        if hi > hwm_adj:
            hwm_adj = hi
        prev_raw = cl
        hold_d = j - ent_idx
        eff_entry = ent_op / cum_adj if cum_adj > 0 else ent_op
        gain_cl = (cl / eff_entry - 1.0) if eff_entry > 0 else 0.0
        mfe = (hwm_adj / eff_entry - 1.0) if eff_entry > 0 else 0.0
        rng = hi - lo
        rcp = ((cl - lo) / rng) if rng > 0 else 0.5
        amp = (rng / pre_c) if pre_c > 0 else 0.0
        rsi6, atr_r, ma20_r = (pday["exit_feats"].get(code, (None, None, 0.0)) if pday else (None, None, 0.0))

        # Evaluate close-of-day exit signal (executes next day open)
        if cl <= stop_px:
            pending_sell_frac, pending_reason = 1.0, "stop_loss"
        elif rule == "fixed_8":
            if gain_cl >= 0.08:
                pending_sell_frac, pending_reason = 1.0, "fixed_8"
            elif hold_d >= 20:
                pending_sell_frac, pending_reason = 1.0, "time_20d"
        elif rule == "fixed_12":
            if gain_cl >= 0.12:
                pending_sell_frac, pending_reason = 1.0, "fixed_12"
            elif hold_d >= 20:
                pending_sell_frac, pending_reason = 1.0, "time_20d"
        elif rule == "fixed_15":
            if gain_cl >= 0.15:
                pending_sell_frac, pending_reason = 1.0, "fixed_15"
            elif hold_d >= 20:
                pending_sell_frac, pending_reason = 1.0, "time_20d"
        elif rule == "fixed_20":
            if gain_cl >= 0.20:
                pending_sell_frac, pending_reason = 1.0, "fixed_20"
            elif hold_d >= 20:
                pending_sell_frac, pending_reason = 1.0, "time_20d"
        elif rule == "partial_12_trail":
            if not partial_sold and gain_cl >= 0.12:
                if rem_shares >= 200:
                    pending_sell_frac, pending_reason = 0.5, "partial_12"
                else:
                    pending_sell_frac, pending_reason = 1.0, "single_lot_full_12"
            elif partial_sold and atr_r is not None:
                tr = hwm_adj - 2.5 * atr_r
                if tr > stop_px:
                    stop_px = tr
                if cl <= stop_px:
                    pending_sell_frac, pending_reason = 1.0, "trail_after_partial"
            elif hold_d >= 30:
                pending_sell_frac, pending_reason = 1.0, "time_30d"
        elif rule == "chandelier_2_5atr":
            if atr_r is not None:
                tr = hwm_adj - 2.5 * atr_r
                if tr > stop_px:
                    stop_px = tr
            if cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "chandelier_2_5atr"
            elif hold_d >= 40:
                pending_sell_frac, pending_reason = 1.0, "time_40d"
        elif rule == "chandelier_3_0atr":
            if atr_r is not None:
                tr = hwm_adj - 3.0 * atr_r
                if tr > stop_px:
                    stop_px = tr
            if cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "chandelier_3_0atr"
            elif hold_d >= 40:
                pending_sell_frac, pending_reason = 1.0, "time_40d"
        elif rule == "early_breakeven_3":
            if mfe >= 0.03 and eff_entry > stop_px:
                stop_px = eff_entry
            if cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "early_be_3"
            elif hold_d >= 30:
                pending_sell_frac, pending_reason = 1.0, "time_30d"
        elif rule == "mfe_giveback_7_45":
            if mfe >= 0.07:
                gb_stop = eff_entry + (hwm_adj - eff_entry) * 0.55
                if gb_stop > stop_px:
                    stop_px = gb_stop
            if cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "mfe_gb_7_45"
            elif hold_d >= 35:
                pending_sell_frac, pending_reason = 1.0, "time_35d"
        elif rule == "mfe_giveback_10_40":
            if mfe >= 0.10:
                gb_stop = eff_entry + (hwm_adj - eff_entry) * 0.60
                if gb_stop > stop_px:
                    stop_px = gb_stop
            if cl <= stop_px:
                pending_sell_frac, pending_reason = 1.0, "mfe_gb_10_40"
            elif hold_d >= 35:
                pending_sell_frac, pending_reason = 1.0, "time_35d"
        elif rule == "candle_reversal_8":
            if mfe >= 0.08 and amp >= 0.06 and rcp <= 0.25:
                pending_sell_frac, pending_reason = 1.0, "candle_rev_8"
            elif atr_r is not None:
                tr = hwm_adj - 3.0 * atr_r
                if tr > stop_px:
                    stop_px = tr
                if cl <= stop_px:
                    pending_sell_frac, pending_reason = 1.0, "chandelier_fallback"
            elif hold_d >= 40:
                pending_sell_frac, pending_reason = 1.0, "time_40d"
        elif rule == "time_10d":
            if hold_d >= 10:
                pending_sell_frac, pending_reason = 1.0, "time_10d"
        elif rule == "time_15d":
            if hold_d >= 15:
                pending_sell_frac, pending_reason = 1.0, "time_15d"
        elif rule == "time_20d":
            if hold_d >= 20:
                pending_sell_frac, pending_reason = 1.0, "time_20d"
        elif rule == "time_40d":
            if hold_d >= 40:
                pending_sell_frac, pending_reason = 1.0, "time_40d"
        elif rule == "stagnation_10d_2pct":
            if hold_d >= 10 and gain_cl < 0.02:
                pending_sell_frac, pending_reason = 1.0, "stagnation_10d"
            elif atr_r is not None:
                tr = hwm_adj - 3.0 * atr_r
                if tr > stop_px:
                    stop_px = tr
                if cl <= stop_px:
                    pending_sell_frac, pending_reason = 1.0, "chandelier_fallback"
            elif hold_d >= 40:
                pending_sell_frac, pending_reason = 1.0, "time_40d"

    # Force mark-to-market liquidation at end of horizon if still open
    if rem_shares >= 1e-6:
        end_idx = min(len(days) - 1, ent_idx + max_hold)
        end_bar = bars_all[end_idx].get(code)
        end_cl = end_bar[3] if (end_bar and end_bar[3] > 0) else prev_raw
        gross = rem_shares * end_cl
        realized_cash += gross - calc_sell_fee(gross)
        last_exit_idx = end_idx
        last_exit_px = end_cl

    net_ret_pct = (realized_cash / entry_cost_total - 1.0) * 100.0
    eff_entry_final = ent_op / cum_adj if cum_adj > 0 else ent_op
    mfe_final_pct = ((hwm_adj / eff_entry_final - 1.0) * 100.0) if eff_entry_final > 0 else 0.0
    mfe_capture = (net_ret_pct / mfe_final_pct) if mfe_final_pct >= 2.0 else None

    post5 = _forward_return_after_exit(days, bars_all, code, last_exit_idx, last_exit_px, 5)
    post10 = _forward_return_after_exit(days, bars_all, code, last_exit_idx, last_exit_px, 10)
    post20 = _forward_return_after_exit(days, bars_all, code, last_exit_idx, last_exit_px, 20)

    return {
        "year": f"y{days[ent_idx][:4]}",
        "net_ret_pct": net_ret_pct,
        "hold_days": last_exit_idx - ent_idx,
        "mfe_pct": mfe_final_pct,
        "mfe_capture": mfe_capture,
        "post5": post5,
        "post10": post10,
        "post20": post20,
        "reason": last_reason,
    }


def _summarize_trades(trades: list[dict]) -> dict:
    if not trades:
        return {"n": 0}
    rets = [t["net_ret_pct"] for t in trades]
    s_rets = sorted(rets)
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r <= 0]
    gw = sum(wins)
    gl = abs(sum(losses))
    pf = round(gw / gl, 2) if gl > 0 else (99.9 if gw > 0 else 0.0)
    caps = [t["mfe_capture"] for t in trades if t["mfe_capture"] is not None]
    p5_list = [t["post5"] for t in trades if t["post5"] is not None]
    p10_list = [t["post10"] for t in trades if t["post10"] is not None]
    p20_list = [t["post20"] for t in trades if t["post20"] is not None]
    p5_idx = max(0, int(len(s_rets) * 0.05))
    by_year = {}
    for yr in ("y2024", "y2025", "y2026"):
        yr_rets = [t["net_ret_pct"] for t in trades if t["year"] == yr]
        if yr_rets:
            by_year[yr] = {
                "n": len(yr_rets),
                "mean_net_pct": round(sum(yr_rets) / len(yr_rets), 2),
                "win_rate_pct": round(sum(1 for r in yr_rets if r > 0) / len(yr_rets) * 100.0, 1),
            }
    return {
        "n": len(rets),
        "win_rate_pct": round(len(wins) / len(rets) * 100.0, 1),
        "mean_net_pct": round(sum(rets) / len(rets), 2),
        "median_net_pct": round(statistics.median(rets), 2),
        "p5_net_pct": round(s_rets[p5_idx], 2),
        "profit_factor": pf,
        "avg_hold_days": round(sum(t["hold_days"] for t in trades) / len(trades), 1),
        "avg_mfe_capture": round(sum(caps) / len(caps), 2) if caps else None,
        "post_sell_5d_pct": round(sum(p5_list) / len(p5_list), 2) if p5_list else None,
        "post_sell_10d_pct": round(sum(p10_list) / len(p10_list), 2) if p10_list else None,
        "post_sell_20d_pct": round(sum(p20_list) / len(p20_list), 2) if p20_list else None,
        "sell_too_early_20d_pct": round(sum(1 for x in p20_list if x > 3.0) / len(p20_list) * 100.0, 1) if p20_list else None,
        "avoided_drop_20d_pct": round(sum(1 for x in p20_list if x < -3.0) / len(p20_list) * 100.0, 1) if p20_list else None,
        "by_year": by_year,
    }


def _simulate_dual_portfolio_exit_variant(
    bundle: dict,
    pre: dict,
    *,
    initial_capital: float,
    mode: str,
    swap_policy: str = "no_swap",
    seed: int = RANDOM_SEED,
    max_positions: int = 5,
    start_day: str = "20240401",
    end_day: str = "20261218",
) -> dict:
    """Layer 2 `dual_prod` replay comparing uniform vs strategy-paired exits & equal-cash swaps."""
    if mode == "uniform_fixed_15" and swap_policy == "no_swap":
        return simulate(
            bundle, pre, initial_capital=initial_capital,
            strategy_mode="dual_prod", rsi_cap=60.0, bear_policy="stop_new",
            exit_mode="fixed_15", start_day=start_day, end_day=end_day, max_positions=max_positions,
        )

    days = bundle["days"]
    bars_all = bundle["bars_by_day"]
    by_day = pre["by_day"]
    rng = random.Random(seed)
    l_cap = (max_positions + 1) // 2
    t_cap = max(0, max_positions - l_cap)

    cash = float(initial_capital)
    positions: dict[str, dict] = {}
    pending_sells: list[tuple[str, str]] = []
    pending_buys: list[tuple[str, str, float]] = []
    last_raw: dict[str, float] = {}
    closed_pnl: list[float] = []
    eq_curve: list[float] = []
    swaps_done = 0
    total_fees = 0.0
    hs_start = hs_end = None

    for idx, day in enumerate(days):
        if day < start_day:
            continue
        if day > end_day:
            break
        pday = by_day.get(day)
        if not pday:
            continue
        day_bars = bars_all[idx]
        hsc = pday["hs_close"]
        if hsc:
            if hs_start is None:
                hs_start = hsc
            hs_end = hsc

        # Overnight ex-right adjustment
        for code, p in positions.items():
            if p["entry_day"] >= day:
                continue
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                continue
            ratio = pday["ex_open"].get(code, 1.0)
            if ratio != 1.0:
                p["shares"] /= ratio
                p["raw_cost"] *= ratio
                p["stop"] *= ratio
                p["highest"] *= ratio

        # Execute sells
        next_sells = []
        for code, reason in pending_sells:
            p = positions.get(code)
            if not p:
                continue
            if p["entry_day"] >= day:
                next_sells.append((code, reason))
                continue
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                next_sells.append((code, reason))
                continue
            op, _h, _l, _c, pre_c, _v, _a = bar
            ld = round(pre_c * (1.0 - board_limit_pct(code)), 2)
            if op <= ld + 0.005:
                next_sells.append((code, reason))
                continue
            gross = p["shares"] * op
            fee = calc_sell_fee(gross)
            cash += gross - fee
            total_fees += fee
            pnl = (gross - fee) - (p["shares"] * p["raw_cost"] + p["entry_fee"])
            closed_pnl.append(pnl)
            del positions[code]
        pending_sells = next_sells

        # Open equity budget
        eq_open = cash + sum(
            p["shares"] * (day_bars[c][0] if (c in day_bars and day_bars[c][5] > 0) else last_raw.get(c, p["raw_cost"]))
            for c, p in positions.items()
        )
        slot_budget = eq_open / max_positions if max_positions > 0 else 0.0

        # Execute buys
        for code, trk, _score in pending_buys:
            if code in positions or len(positions) >= max_positions:
                continue
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                continue
            op, _h, _l, _c, pre_c, _v, _a = bar
            lu = round(pre_c * (1.0 + board_limit_pct(code)), 2)
            if op >= lu - 0.005:
                continue
            budget = min(cash, slot_budget)
            sh = int(budget // (op * 100.0)) * 100
            while sh >= 100 and (sh * op + calc_buy_fee(sh * op)) > cash:
                sh -= 100
            if sh < 100:
                continue
            gross = sh * op
            fee = calc_buy_fee(gross)
            cash = max(0.0, cash - gross - fee)
            total_fees += fee
            positions[code] = {
                "entry_day": day, "entry_idx": idx, "shares": float(sh),
                "raw_cost": op, "entry_fee": fee,
                "stop": op * (1.0 - DEFAULT_STOP_PCT), "highest": op, "track": trk,
            }
        pending_buys = []

        # Mark close & update HWM
        last_raw = pday["last_raw_close"]
        for code, p in positions.items():
            bar = day_bars.get(code)
            if bar is not None and bar[5] > 0 and bar[1] > p["highest"]:
                p["highest"] = bar[1]
        eq = cash + sum(
            p["shares"] * (day_bars[c][3] if c in day_bars else last_raw.get(c, p["raw_cost"]))
            for c, p in positions.items()
        )
        eq_curve.append(eq)

        # Exit signals
        queued_s = {c for c, _ in pending_sells}
        exit_feats = pday["exit_feats"]
        for code, p in list(positions.items()):
            if code in queued_s:
                continue
            bar = day_bars.get(code)
            if bar is None or bar[5] <= 0:
                continue
            cl = bar[3]
            hd = idx - p["entry_idx"]
            gain = cl / p["raw_cost"] - 1.0 if p["raw_cost"] > 0 else 0.0
            _rsi, atr_r, ma20_r = exit_feats.get(code, (None, None, 0.0))
            if cl <= p["stop"]:
                pending_sells.append((code, "stop_loss"))
                continue
            if mode == "strategy_paired":
                if p["track"] == "trend":
                    if atr_r is not None:
                        tr = p["highest"] - 3.0 * atr_r
                        if tr > p["stop"]:
                            p["stop"] = tr
                    if cl <= p["stop"]:
                        pending_sells.append((code, "trend_atr3"))
                    elif hd >= 40:
                        pending_sells.append((code, "trend_time40"))
                else:
                    if gain >= 0.12:
                        pending_sells.append((code, "left_fixed12"))
                    elif hd >= 15:
                        pending_sells.append((code, "left_time15"))
            else:
                if gain >= 0.15:
                    pending_sells.append((code, "fixed_15"))
                elif hd >= 20:
                    pending_sells.append((code, "time_20d"))

        # Entry signals (dual_prod slots)
        queued_s = {c for c, _ in pending_sells}
        is_bear = pday["regime"] == "bear"
        left_cands = sorted(
            [(c[0], "left", c[1]) for c in pday["oversold_cands"] if c[0] not in positions],
            key=lambda x: x[2], reverse=True,
        )
        trend_cands = sorted(
            [(c[0], "trend", c[1]) for c in pday["trend_raw"]
             if c[2] <= 60.0 and not is_bear and c[0] not in positions],
            key=lambda x: x[2], reverse=True,
        )
        left_open = max(0, l_cap - sum(1 for p in positions.values() if p["track"] == "left"))
        trend_open = max(0, t_cap - sum(1 for p in positions.values() if p["track"] == "trend"))
        chosen = left_cands[:left_open] + trend_cands[:trend_open]
        pending_buys.extend(chosen)

        # Equal-cash swap experiments when portfolio is full and a fresh signal arrives
        if swap_policy != "no_swap" and len(positions) >= max_positions and not pending_sells:
            fresh = left_cands[:1] or trend_cands[:1]
            sellable_held = [
                (c, p) for c, p in positions.items()
                if p["entry_day"] < day and (idx - p["entry_idx"]) >= 7
                and c in day_bars and day_bars[c][5] > 0
            ]
            if fresh and sellable_held:
                if swap_policy == "weakest_momentum":
                    # Rank by realized return since entry (sell weakest stagnation position)
                    sellable_held.sort(key=lambda kv: (day_bars[kv[0]][3] / kv[1]["raw_cost"] - 1.0))
                    victim_code, victim_p = sellable_held[0]
                    victim_ret = day_bars[victim_code][3] / victim_p["raw_cost"] - 1.0
                    if victim_ret < 0.01:
                        pending_sells.append((victim_code, "swap_weakest"))
                        pending_buys.append(fresh[0])
                        swaps_done += 1
                elif swap_policy == "random_equal_cash":
                    victim_code, _ = rng.choice(sellable_held)
                    if rng.random() < 0.25:
                        pending_sells.append((victim_code, "swap_random"))
                        pending_buys.append(fresh[0])
                        swaps_done += 1

    n_days = len(eq_curve)
    final_eq = eq_curve[-1] if eq_curve else float(initial_capital)
    tot_ret = (final_eq / initial_capital - 1.0) * 100.0
    ann_ret = ((final_eq / initial_capital) ** (252.0 / max(1, n_days)) - 1.0) * 100.0 if final_eq > 0 else -100.0
    peak = float(initial_capital)
    max_dd = 0.0
    for e in eq_curve:
        if e > peak:
            peak = e
        dd = (peak - e) / peak * 100.0 if peak > 0 else 0.0
        if dd > max_dd:
            max_dd = dd
    wins = [x for x in closed_pnl if x > 0]
    hs_ret = round((hs_end / hs_start - 1.0) * 100.0, 2) if (hs_start and hs_end) else 0.0
    return {
        "trading_days": n_days,
        "final_equity": round(final_eq, 2),
        "total_return_pct": round(tot_ret, 2),
        "ann_return_pct": round(ann_ret, 2),
        "max_dd_pct": round(max_dd, 2),
        "hs300_ret_pct": hs_ret,
        "excess_vs_hs300_pp": round(tot_ret - hs_ret, 2),
        "closed_trades": len(closed_pnl),
        "win_rate_pct": round(len(wins) / len(closed_pnl) * 100.0, 1) if closed_pnl else 0.0,
        "fees": round(total_fees, 2),
        "fee_drag_pct": round(total_fees / initial_capital * 100.0, 2),
        "swaps_done": swaps_done,
    }


def run_all_exit_experiments(plugin_dir: str | Path) -> dict:
    t0 = time.time()
    bundle = load_research_bundle(plugin_dir)
    pre = precompute_3y_features(bundle, start_day="20240401", end_day="20261218")
    t_pre = time.time()

    samples = _build_entry_samples(bundle, pre)
    sample_counts = {k: len(v) for k, v in samples.items()}

    rules_by_exp = {
        "EXIT_EXP_01_target_vs_trend": ["fixed_8", "fixed_12", "fixed_15", "fixed_20", "chandelier_2_5atr", "chandelier_3_0atr"],
        "EXIT_EXP_02_partial_vs_full": ["fixed_12", "partial_12_trail"],
        "EXIT_EXP_03_protection_styles": ["early_breakeven_3", "mfe_giveback_7_45", "mfe_giveback_10_40", "chandelier_2_5atr", "chandelier_3_0atr"],
        "EXIT_EXP_04_candle_exhaustion": ["chandelier_3_0atr", "candle_reversal_8"],
        "EXIT_EXP_05_time_validation": ["time_10d", "time_15d", "time_20d", "time_40d", "stagnation_10d_2pct"],
    }
    all_rules = sorted({r for rs in rules_by_exp.values() for r in rs})

    # Layer 1: both 20k-tier (slot=4,000) and 100k-tier (slot=20,000)
    layer1 = {}
    for tier_name, slot_budget in (("tier_20k_slot4k", 4000.0), ("tier_100k_slot20k", 20000.0)):
        tier_res = {}
        for track, sigs in samples.items():
            track_cache = {}
            for rule in all_rules:
                trades = []
                for sig_idx, _d, code in sigs:
                    tr = _simulate_single_trade(bundle, pre, sig_idx, code, rule, slot_budget=slot_budget)
                    if tr is not None:
                        trades.append(tr)
                track_cache[rule] = _summarize_trades(trades)
            tier_res[track] = {
                exp_name: {r: track_cache[r] for r in rs}
                for exp_name, rs in rules_by_exp.items()
            }
        layer1[tier_name] = tier_res

    # Layer 2: dual_prod capital-constrained portfolio replay
    layer2 = {}
    for cap_lbl, cap_val in (("real_scale_27k", 27000.0), ("paper_scale_500k", 500000.0)):
        layer2[cap_lbl] = {
            "EXIT_EXP_06_uniform_fixed15": _simulate_dual_portfolio_exit_variant(
                bundle, pre, initial_capital=cap_val, mode="uniform_fixed_15", swap_policy="no_swap"
            ),
            "EXIT_EXP_06_strategy_paired": _simulate_dual_portfolio_exit_variant(
                bundle, pre, initial_capital=cap_val, mode="strategy_paired", swap_policy="no_swap"
            ),
            "EXIT_EXP_07_swap_weakest": _simulate_dual_portfolio_exit_variant(
                bundle, pre, initial_capital=cap_val, mode="strategy_paired", swap_policy="weakest_momentum"
            ),
            "EXIT_EXP_07_swap_random_seed20261225": _simulate_dual_portfolio_exit_variant(
                bundle, pre, initial_capital=cap_val, mode="strategy_paired", swap_policy="random_equal_cash", seed=RANDOM_SEED
            ),
        }

    elapsed = round(time.time() - t0, 2)
    return {
        "schema": "guanlan.exit_empirical.v1",
        "generated_date": "2026-12-25",
        "window": {"start": "20240401", "end": "20261218", "trading_days": 660},
        "random_seed": RANDOM_SEED,
        "p6_gate_status": "RESEARCH_ONLY_NO_PRODUCTION_CHANGE",
        "sample_counts": sample_counts,
        "timings_sec": {"precompute": round(t_pre - t0, 2), "total": elapsed},
        "layer1_paired_single_position": layer1,
        "layer2_portfolio_replay": layer2,
    }


def _render_markdown_report(summary: dict) -> str:
    lines = [
        "# 观澜三年退出机制历史实证报告（2024-04-01 至 2026-12-18）",
        "",
        "- **数据口径**：纯本地 `market_data/research_history_v1.sqlite`（660 交易日，零网络、零前视 `T+1` 开盘成交、含涨跌停顺延、停牌顺延、`pre_close` 除权修正、100 股整手、最低 5 元佣金真实费率）",
        f"- **随机对照种子**：`{summary['random_seed']}`",
        "- **生产门禁**：`RESEARCH_ONLY_NO_PRODUCTION_CHANGE`（本报告仅供研究与翔审阅，**未自动修改**任何线上止盈止损参数；P6 待翔拍板）",
        f"- **样本规模**：趋势轨 `{summary['sample_counts']['trend']}` 笔 / 超跌反弹轨 `{summary['sample_counts']['left_rebound']}` 笔 / 优质错杀轨 `{summary['sample_counts']['left_quality']}` 笔",
        "",
        "## 一、Layer 1 · 同买点配对单笔对照（100k 多手档，slot=20,000 元）",
        "",
    ]
    t100 = summary["layer1_paired_single_position"]["tier_100k_slot20k"]
    for track, tr_label in (("trend", "趋势轨"), ("left_rebound", "超跌反弹轨"), ("left_quality", "优质错杀轨")):
        lines.append(f"### {tr_label}")
        lines.append("| 实验 | 退出规则 | 样本 | 胜率 | 均值净收益 | 中位数 | p5尾部 | 盈亏比 | 均持仓日 | 卖后20d | 卖飞率 | 避险率 |")
        lines.append("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
        for exp_k, rules_d in t100[track].items():
            short_exp = exp_k.replace("EXIT_EXP_", "EXP-")[:6]
            for r_name, m in rules_d.items():
                if not m.get("n"):
                    continue
                lines.append(
                    f"| {short_exp} | `{r_name}` | {m['n']} | {m['win_rate_pct']}% | "
                    f"{m['mean_net_pct']}% | {m['median_net_pct']}% | {m['p5_net_pct']}% | "
                    f"{m['profit_factor']} | {m['avg_hold_days']}d | {m.get('post_sell_20d_pct')}% | "
                    f"{m.get('sell_too_early_20d_pct')}% | {m.get('avoided_drop_20d_pct')}% |"
                )
        lines.append("")

    lines.extend([
        "## 二、Layer 1 · 小资金 20k 单手档（slot=4,000 元）对比要点",
        "",
        "| 轨道 | 规则 | 样本 | 胜率 | 均值净收益 | 均持仓日 |",
        "|---|---|---:|---:|---:|---:|",
    ])
    t20 = summary["layer1_paired_single_position"]["tier_20k_slot4k"]
    for track in ("trend", "left_rebound", "left_quality"):
        for r_name in ("fixed_12", "partial_12_trail", "chandelier_3_0atr"):
            m = t20[track]["EXIT_EXP_02_partial_vs_full"].get(r_name) or t20[track]["EXIT_EXP_01_target_vs_trend"].get(r_name) or {}
            if m.get("n"):
                lines.append(f"| {track} | `{r_name}` | {m['n']} | {m['win_rate_pct']}% | {m['mean_net_pct']}% | {m['avg_hold_days']}d |")

    lines.extend([
        "",
        "## 三、Layer 2 · 资金受限组合回放（`dual_prod`）",
        "",
        "| 账户档位 | 方案 | 总收益 | 年化 | 最大回撤 | 超额(vs HS300) | 成交笔数 | 胜率 | 手续费拖累 | 主动换仓次数 |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for cap_lbl, cap_map in summary["layer2_portfolio_replay"].items():
        for v_name, m in cap_map.items():
            lines.append(
                f"| `{cap_lbl}` | `{v_name}` | {m['total_return_pct']}% | {m['ann_return_pct']}% | "
                f"{m['max_dd_pct']}% | {m['excess_vs_hs300_pp']}pp | {m['closed_trades']} | "
                f"{m['win_rate_pct']}% | {m['fee_drag_pct']}% | {m.get('swaps_done', 0)} |"
            )

    lines.extend([
        "",
        "## 四、P6 门禁声明",
        "",
        "- 本报告全部结果来自本地历史离线回放（已修复 2026-12-26 评审指出的单笔实验首日 `prev_raw` 除权误判并纳入 `T+0` 收盘信号），**不构成**自动修改线上止盈/止损/风控阈值的授权。",
        "- 建议由翔审阅 `20k/27k` 小资金单手约束与 `100k/500k` 多手可分批差异后，再决定是否将其中一项或多项纳入 P6 影子验证或参数更新。",
        "",
    ])
    return "\n".join(lines)


if __name__ == "__main__":
    base = Path(__file__).resolve().parent
    res = run_all_exit_experiments(base)
    docs_dir = base / "docs"
    docs_dir.mkdir(parents=True, exist_ok=True)
    out_json = docs_dir / "exit_empirical_summary_v1.json"
    out_md = docs_dir / "exit_empirical_report_20261225.md"
    out_json.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    out_md.write_text(_render_markdown_report(res), encoding="utf-8")
    print(json.dumps({
        "status": "ok",
        "json_path": str(out_json),
        "md_path": str(out_md),
        "sample_counts": res["sample_counts"],
        "timings_sec": res["timings_sec"],
        "layer2": res["layer2_portfolio_replay"],
    }, ensure_ascii=False, indent=2))
