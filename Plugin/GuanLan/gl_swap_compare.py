"""Read-only deterministic swap comparison calculator (`gl_swap_compare.py`).

Compares three equal-horizon paths using single-counted real A-share fees and slippage:
1. `hold_current`: keep current shares over `horizon_days`.
2. `swap_to_candidate`: sell current once, buy executable whole 100-share lots of candidate,
   keep residual cash earning `cash_yield_ann`.
3. `sell_to_cash`: sell current once, hold net cash earning `cash_yield_ann`.

Hard-stop discipline override: if `current_holding.hard_stop_triggered` is True,
recommends `EXIT_CURRENT_FIRST` regardless of candidate availability.
"""
from __future__ import annotations

import math

from gl_event_backtest import calc_buy_fee, calc_sell_fee


def _valid_pos(val) -> bool:
    return type(val) in (int, float) and math.isfinite(val) and val > 0


def _valid_num(val) -> bool:
    return type(val) in (int, float) and math.isfinite(val)


def compare_swap(
    current_holding: dict | None,
    candidate: dict | None,
    *,
    horizon_days: int = 20,
    cash_yield_ann: float = 0.015,
    slippage_bps: float = 10.0,
    no_trade_buffer_pct: float = 1.5,
) -> dict:
    """Compare hold vs swap vs sell-to-cash on an identical holding horizon."""
    if not isinstance(current_holding, dict) or not isinstance(candidate, dict):
        return {"status": "error", "message": "current_holding and candidate must be JSON objects"}

    cur_sym = str(current_holding.get("symbol", "")).strip()
    cand_sym = str(candidate.get("symbol", "")).strip()
    cur_price = current_holding.get("price")
    cur_shares = current_holding.get("shares")
    cur_exp_ret_pct = current_holding.get("expected_return_pct", 0.0)
    cur_stop = current_holding.get("stop_loss")
    hard_stop_hit = bool(current_holding.get("hard_stop_triggered", False))

    cand_price = candidate.get("price")
    cand_exp_ret_pct = candidate.get("expected_return_pct", 0.0)
    cand_stop = candidate.get("stop_loss")

    if not (_valid_pos(cur_price) and _valid_pos(cur_shares) and _valid_pos(cand_price)):
        return {"status": "error", "message": "price and shares must be positive finite numbers"}
    if isinstance(cur_shares, bool) or int(cur_shares) != cur_shares:
        return {"status": "error", "message": "current_holding.shares must be a positive integer"}
    if not (_valid_num(cur_exp_ret_pct) and _valid_num(cand_exp_ret_pct)):
        return {"status": "error", "message": "expected_return_pct must be finite numbers"}
    if not (_valid_pos(horizon_days) and _valid_num(cash_yield_ann) and _valid_num(slippage_bps) and _valid_num(no_trade_buffer_pct)):
        return {"status": "error", "message": "horizon/yield/slippage/buffer parameters invalid"}
    if slippage_bps < 0 or no_trade_buffer_pct < 0 or cash_yield_ann < -0.5:
        return {"status": "error", "message": "negative slippage/buffer or invalid cash yield"}

    shares = int(cur_shares)
    cur_gross = shares * float(cur_price)
    slip_rate = float(slippage_bps) / 10000.0
    cash_mult = 1.0 + float(cash_yield_ann) * (float(horizon_days) / 252.0)

    # Path 1: Hold current (incremental switch friction = 0)
    hold_end_gross = cur_gross * (1.0 + float(cur_exp_ret_pct) / 100.0)
    hold_term_sell_fee = calc_sell_fee(max(0.0, hold_end_gross))
    hold_expected_net = hold_end_gross - hold_term_sell_fee
    hold_downside_net = None
    if _valid_pos(cur_stop) and float(cur_stop) < float(cur_price):
        stop_gross = shares * float(cur_stop)
        hold_downside_net = round((stop_gross - calc_sell_fee(stop_gross)) - cur_gross, 2)

    # Path 3: Sell current once -> hold cash
    sell_exec_gross = cur_gross * (1.0 - slip_rate * 0.5)
    sell_fee_now = calc_sell_fee(sell_exec_gross)
    sell_slip_now = cur_gross * (slip_rate * 0.5)
    net_proceeds = sell_exec_gross - sell_fee_now
    cash_expected_net = net_proceeds * cash_mult

    # Path 2: Swap into whole 100-share lots of candidate (buy fee + half slippage once)
    cand_eff_price = float(cand_price) * (1.0 + slip_rate * 0.5)
    max_lots = int(net_proceeds // (cand_eff_price * 100.0))
    while max_lots >= 1:
        gross_buy = max_lots * 100 * cand_eff_price
        if gross_buy + calc_buy_fee(gross_buy) <= net_proceeds:
            break
        max_lots -= 1

    cand_shares = max_lots * 100
    swap_executable = cand_shares >= 100
    if swap_executable:
        buy_exec_gross = cand_shares * cand_eff_price
        buy_fee_now = calc_buy_fee(buy_exec_gross)
        buy_slip_now = cand_shares * float(cand_price) * (slip_rate * 0.5)
        residual_cash = net_proceeds - buy_exec_gross - buy_fee_now
        cand_end_gross = cand_shares * float(cand_price) * (1.0 + float(cand_exp_ret_pct) / 100.0)
        cand_term_sell_fee = calc_sell_fee(max(0.0, cand_end_gross))
        swap_expected_net = (cand_end_gross - cand_term_sell_fee) + residual_cash * cash_mult
        total_friction = sell_fee_now + sell_slip_now + buy_fee_now + buy_slip_now
        cand_downside_net = None
        if _valid_pos(cand_stop) and float(cand_stop) < float(cand_price):
            c_stop_gross = cand_shares * float(cand_stop)
            cand_downside_net = round(
                (c_stop_gross - calc_sell_fee(c_stop_gross)) + residual_cash - cur_gross, 2
            )
    else:
        buy_exec_gross = buy_fee_now = buy_slip_now = 0.0
        residual_cash = net_proceeds
        swap_expected_net = cash_expected_net
        total_friction = sell_fee_now + sell_slip_now
        cand_downside_net = None

    adv_swap_vs_hold = (swap_expected_net - hold_expected_net) / cur_gross * 100.0
    adv_cash_vs_hold = (cash_expected_net - hold_expected_net) / cur_gross * 100.0
    friction_pct = total_friction / cur_gross * 100.0

    reason = None
    if hard_stop_hit:
        recommendation = "EXIT_CURRENT_FIRST"
        reason = "hard_stop_triggered_do_not_delay_for_swap"
    elif not swap_executable:
        if adv_cash_vs_hold > no_trade_buffer_pct:
            recommendation = "SELL_TO_CASH"
        else:
            recommendation = "HOLD_NO_TRADE_BUFFER"
        reason = "insufficient_proceeds_for_one_lot"
    elif adv_swap_vs_hold > no_trade_buffer_pct and swap_expected_net > cash_expected_net:
        recommendation = "SWAP_CANDIDATE"
        reason = "net_advantage_exceeds_buffer"
    elif adv_cash_vs_hold > no_trade_buffer_pct:
        recommendation = "SELL_TO_CASH"
        reason = "cash_beats_hold_and_swap"
    else:
        recommendation = "HOLD_NO_TRADE_BUFFER"
        reason = "advantage_within_no_trade_buffer"

    return {
        "status": "success",
        "result": {
            "horizon_days": int(horizon_days),
            "no_trade_buffer_pct": float(no_trade_buffer_pct),
            "slippage_bps": float(slippage_bps),
            "hard_stop_override": hard_stop_hit,
            "swap_executable": swap_executable,
            "recommendation": recommendation,
            "reason": reason,
            "current_symbol": cur_sym,
            "candidate_symbol": cand_sym,
            "current_market_value": round(cur_gross, 2),
            "paths": {
                "hold_current": {
                    "shares": shares,
                    "expected_net_value": round(hold_expected_net, 2),
                    "expected_net_return_pct": round((hold_expected_net - cur_gross) / cur_gross * 100.0, 2),
                    "downside_loss_to_stop": hold_downside_net,
                    "incremental_friction": 0.0,
                },
                "swap_to_candidate": {
                    "executable_shares": cand_shares,
                    "executable_lots": max_lots,
                    "residual_cash": round(residual_cash, 2),
                    "sell_fee_now": round(sell_fee_now, 2),
                    "buy_fee_now": round(buy_fee_now, 2),
                    "total_switch_friction": round(total_friction, 2),
                    "total_switch_friction_pct": round(friction_pct, 2),
                    "expected_net_value": round(swap_expected_net, 2),
                    "expected_net_return_pct": round((swap_expected_net - cur_gross) / cur_gross * 100.0, 2),
                    "downside_loss_to_stop": cand_downside_net,
                },
                "sell_to_cash": {
                    "net_proceeds_now": round(net_proceeds, 2),
                    "expected_net_value": round(cash_expected_net, 2),
                    "expected_net_return_pct": round((cash_expected_net - cur_gross) / cur_gross * 100.0, 2),
                    "sell_fee_now": round(sell_fee_now, 2),
                },
            },
            "net_advantage_swap_vs_hold_pct": round(adv_swap_vs_hold, 2),
            "net_advantage_cash_vs_hold_pct": round(adv_cash_vs_hold, 2),
            "total_switch_friction_pct": round(friction_pct, 2),
        },
    }
