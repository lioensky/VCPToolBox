"""Read-only deterministic swap, hold-vs-cash, and equal-cash-release calculator (`gl_swap_compare.py`).

Compares equal-horizon paths using single-counted real A-share fees and slippage:
1. `hold_current`: keep current shares over `horizon_days`.
2. `swap_to_candidate` (when candidate provided): sell current once, buy whole lots of candidate.
3. `partial_trim_to_cash` (when candidate omitted & lot-splittable): trim legally to cash, keep remainder.
4. `sell_to_cash`: sell current once, hold net cash earning `cash_yield_ann`.
5. `compare_equal_cash_release`: compare releasing the same CNY target cash across sellable holdings.

Discipline guardrails:
- Hard-stop override: `hard_stop_triggered=True` always returns `EXIT_CURRENT_FIRST`.
- Never silently assume `0%` expected return when caller omitted `expected_return_pct` (EXIT-T24):
  returns explicit `expected_return_status="unprovided_breakeven_only"` and deterministic `breakeven_hold_return_pct`.
"""
from __future__ import annotations

import math

from gl_event_backtest import calc_buy_fee, calc_sell_fee


def _valid_pos(val) -> bool:
    return not isinstance(val, bool) and type(val) in (int, float) and math.isfinite(val) and val > 0


MAX_SHARES = 100_000_000


def _valid_num(val) -> bool:
    return not isinstance(val, bool) and type(val) in (int, float) and math.isfinite(val)


def _valid_market_params(horizon_days, cash_yield_ann, slippage_bps, no_trade_buffer_pct=0.0) -> str | None:
    if isinstance(horizon_days, bool) or not isinstance(horizon_days, (int, float)) or not math.isfinite(horizon_days) or int(horizon_days) != horizon_days or not (1 <= int(horizon_days) <= 252):
        return "horizon_days must be an integer between 1 and 252"
    if not _valid_num(cash_yield_ann) or not (-0.1 <= float(cash_yield_ann) <= 0.5):
        return "cash_yield_ann must be finite between -0.1 and 0.5"
    if not _valid_num(slippage_bps) or not (0.0 <= float(slippage_bps) <= 1000.0):
        return "slippage_bps must be finite between 0 and 1000"
    if not _valid_num(no_trade_buffer_pct) or not (0.0 <= float(no_trade_buffer_pct) <= 50.0):
        return "no_trade_buffer_pct must be finite between 0 and 50"
    return None


def _lot_unit(symbol: str) -> tuple[int, int]:
    sym = str(symbol or "").strip()
    if sym.startswith(("688", "689")):
        return 200, 1
    return 100, 100


def _solve_breakeven_hold_return_pct(shares: int, cur_price: float, cash_expected_net: float) -> float:
    """Exact minimum hold gross return (%) needed for net end liquidation to tie sell-to-cash."""
    cur_gross = shares * cur_price
    if cur_gross <= 0:
        return 0.0
    lo, hi = -0.95, 2.0
    for _ in range(48):
        mid = (lo + hi) * 0.5
        end_g = cur_gross * (1.0 + mid)
        end_net = end_g - calc_sell_fee(max(0.0, end_g))
        if end_net < cash_expected_net:
            lo = mid
        else:
            hi = mid
    return round(((lo + hi) * 0.5) * 100.0, 2)


def _compare_no_candidate(
    current_holding: dict,
    *,
    horizon_days: int,
    cash_yield_ann: float,
    slippage_bps: float,
    no_trade_buffer_pct: float,
    trim_shares: int | None = None,
    trim_ratio: float | None = None,
) -> dict:
    cur_sym = str(current_holding.get("symbol", "")).strip()
    cur_price = current_holding.get("price")
    cur_shares = current_holding.get("shares")
    cur_stop = current_holding.get("stop_loss")
    hard_stop_hit = bool(current_holding.get("hard_stop_triggered", False))
    raw_exp = current_holding.get("expected_return_pct", None)
    has_exp = raw_exp is not None
    if has_exp and not _valid_num(raw_exp):
        return {"status": "error", "message": "expected_return_pct must be a finite number"}
    if not (_valid_pos(cur_price) and _valid_pos(cur_shares)):
        return {"status": "error", "message": "price and shares must be positive finite numbers"}
    if isinstance(cur_shares, bool) or int(cur_shares) != cur_shares:
        return {"status": "error", "message": "current_holding.shares must be a positive integer"}
    if int(cur_shares) > MAX_SHARES:
        return {"status": "error", "message": f"shares exceeds max limit {MAX_SHARES}"}
    _perr = _valid_market_params(horizon_days, cash_yield_ann, slippage_bps, no_trade_buffer_pct)
    if _perr:
        return {"status": "error", "message": _perr}

    shares = int(cur_shares)
    price = float(cur_price)
    cur_gross = shares * price
    slip_rate = float(slippage_bps) / 10000.0
    cash_mult = 1.0 + float(cash_yield_ann) * (float(horizon_days) / 252.0)

    sell_exec_gross = cur_gross * (1.0 - slip_rate * 0.5)
    sell_fee_now = calc_sell_fee(sell_exec_gross)
    sell_slip_now = cur_gross * (slip_rate * 0.5)
    net_proceeds = sell_exec_gross - sell_fee_now
    cash_expected_net = net_proceeds * cash_mult
    breakeven_pct = _solve_breakeven_hold_return_pct(shares, price, cash_expected_net)

    hold_downside_net = None
    if _valid_pos(cur_stop) and float(cur_stop) < price:
        stop_g = shares * float(cur_stop)
        hold_downside_net = round((stop_g - calc_sell_fee(stop_g)) - cur_gross, 2)

    exp_status = "caller_supplied_subjective" if has_exp else "unprovided_breakeven_only"
    exp_pct = float(raw_exp) if has_exp else None
    hold_expected_net = None
    adv_cash_vs_hold = None
    if has_exp:
        hold_end_gross = cur_gross * (1.0 + exp_pct / 100.0)
        hold_expected_net = hold_end_gross - calc_sell_fee(max(0.0, hold_end_gross))
        adv_cash_vs_hold = (cash_expected_net - hold_expected_net) / cur_gross * 100.0

    # Partial trim feasibility respecting board lots
    min_lot, lot_step = _lot_unit(cur_sym)
    if trim_shares is not None and isinstance(trim_shares, (int, float)) and not isinstance(trim_shares, bool):
        cand_trim = int(trim_shares)
    elif trim_ratio is not None and _valid_pos(trim_ratio) and float(trim_ratio) < 1.0:
        raw_t = shares * float(trim_ratio)
        cand_trim = int((raw_t // lot_step) * lot_step) if lot_step >= 100 else int(raw_t)
    else:
        cand_trim = int((shares // 2 // lot_step) * lot_step) if lot_step >= 100 else shares // 2

    trim_feasible = (cand_trim >= min_lot) and (shares - cand_trim >= min_lot)
    if trim_feasible:
        t_gross = cand_trim * price
        t_exec_g = t_gross * (1.0 - slip_rate * 0.5)
        t_fee = calc_sell_fee(t_exec_g)
        t_cash_end = (t_exec_g - t_fee) * cash_mult
        rem_sh = shares - cand_trim
        trim_obj = {
            "feasible": True,
            "trim_shares": cand_trim,
            "remaining_shares": rem_sh,
            "sell_fee_now": round(t_fee, 2),
            "net_cash_released": round(t_exec_g - t_fee, 2),
            "cash_leg_expected_net": round(t_cash_end, 2),
            "expected_net_value": round(
                t_cash_end + (rem_sh * price * (1.0 + exp_pct / 100.0) - calc_sell_fee(max(0.0, rem_sh * price * (1.0 + exp_pct / 100.0)))),
                2,
            ) if has_exp else None,
            "friction_pct_of_trimmed": round((t_fee + t_gross * slip_rate * 0.5) / t_gross * 100.0, 2),
        }
    else:
        trim_obj = {
            "feasible": False,
            "reason": "single_lot_cannot_split" if shares <= min_lot else "trim_or_residual_below_min_lot",
            "board_min_lot": min_lot,
        }

    if hard_stop_hit:
        recommendation = "EXIT_CURRENT_FIRST"
        reason = "hard_stop_triggered_do_not_delay"
    elif not has_exp:
        recommendation = "BREAKEVEN_DIAGNOSTIC_ONLY"
        reason = "expected_return_unprovided_no_fake_zero_forecast"
    elif adv_cash_vs_hold is not None and adv_cash_vs_hold > no_trade_buffer_pct:
        recommendation = "SELL_TO_CASH"
        reason = "cash_beats_subjective_hold_beyond_buffer"
    else:
        recommendation = "HOLD_NO_TRADE_BUFFER"
        reason = "hold_beats_or_ties_cash_within_buffer"

    return {
        "status": "success",
        "result": {
            "mode": "hold_vs_cash",
            "horizon_days": int(horizon_days),
            "no_trade_buffer_pct": float(no_trade_buffer_pct),
            "slippage_bps": float(slippage_bps),
            "hard_stop_override": hard_stop_hit,
            "expected_return_status": exp_status,
            "breakeven_hold_return_pct": breakeven_pct,
            "recommendation": recommendation,
            "reason": reason,
            "current_symbol": cur_sym,
            "candidate_symbol": None,
            "current_market_value": round(cur_gross, 2),
            "downside_risk_to_stop_cny": abs(hold_downside_net) if hold_downside_net is not None else None,
            "paths": {
                "hold_current": {
                    "shares": shares,
                    "expected_return_pct": exp_pct,
                    "expected_net_value": round(hold_expected_net, 2) if hold_expected_net is not None else None,
                    "expected_net_return_pct": round((hold_expected_net - cur_gross) / cur_gross * 100.0, 2) if hold_expected_net is not None else None,
                    "downside_loss_to_stop": hold_downside_net,
                    "incremental_friction": 0.0,
                },
                "partial_trim_to_cash": trim_obj,
                "sell_to_cash": {
                    "net_proceeds_now": round(net_proceeds, 2),
                    "expected_net_value": round(cash_expected_net, 2),
                    "expected_net_return_pct": round((cash_expected_net - cur_gross) / cur_gross * 100.0, 2),
                    "sell_fee_now": round(sell_fee_now, 2),
                    "sell_slippage_now": round(sell_slip_now, 2),
                    "exit_friction_pct": round((sell_fee_now + sell_slip_now) / cur_gross * 100.0, 2),
                },
            },
            "net_advantage_cash_vs_hold_pct": round(adv_cash_vs_hold, 2) if adv_cash_vs_hold is not None else None,
            "total_switch_friction_pct": round((sell_fee_now + sell_slip_now) / cur_gross * 100.0, 2),
        },
    }


def compare_swap(
    current_holding: dict | None,
    candidate: dict | None = None,
    *,
    horizon_days: int = 20,
    cash_yield_ann: float = 0.015,
    slippage_bps: float = 10.0,
    no_trade_buffer_pct: float = 1.5,
    trim_shares: int | None = None,
    trim_ratio: float | None = None,
) -> dict:
    """Compare hold vs swap vs sell-to-cash (or candidate-free hold vs trim vs cash)."""
    if not isinstance(current_holding, dict):
        return {"status": "error", "message": "current_holding must be a JSON object"}
    if candidate is None:
        return _compare_no_candidate(
            current_holding,
            horizon_days=horizon_days,
            cash_yield_ann=cash_yield_ann,
            slippage_bps=slippage_bps,
            no_trade_buffer_pct=no_trade_buffer_pct,
            trim_shares=trim_shares,
            trim_ratio=trim_ratio,
        )
    if not isinstance(candidate, dict):
        return {"status": "error", "message": "candidate must be a JSON object or null"}

    cur_sym = str(current_holding.get("symbol", "")).strip()
    cand_sym = str(candidate.get("symbol", "")).strip()
    cur_price = current_holding.get("price")
    cur_shares = current_holding.get("shares")
    raw_cur_exp = current_holding.get("expected_return_pct", None)
    raw_cand_exp = candidate.get("expected_return_pct", None)
    cur_exp_provided = raw_cur_exp is not None
    cand_exp_provided = raw_cand_exp is not None
    cur_exp_ret_pct = float(raw_cur_exp) if cur_exp_provided else 0.0
    cur_stop = current_holding.get("stop_loss")
    hard_stop_hit = bool(current_holding.get("hard_stop_triggered", False))

    cand_price = candidate.get("price")
    cand_exp_ret_pct = float(raw_cand_exp) if cand_exp_provided else 0.0
    cand_stop = candidate.get("stop_loss")

    if not (_valid_pos(cur_price) and _valid_pos(cur_shares) and _valid_pos(cand_price)):
        return {"status": "error", "message": "price and shares must be positive finite numbers"}
    if isinstance(cur_shares, bool) or int(cur_shares) != cur_shares:
        return {"status": "error", "message": "current_holding.shares must be a positive integer"}
    if not (_valid_num(cur_exp_ret_pct) and _valid_num(cand_exp_ret_pct)):
        return {"status": "error", "message": "expected_return_pct must be finite numbers"}
    if int(cur_shares) > MAX_SHARES:
        return {"status": "error", "message": f"shares exceeds max limit {MAX_SHARES}"}
    _perr = _valid_market_params(horizon_days, cash_yield_ann, slippage_bps, no_trade_buffer_pct)
    if _perr:
        return {"status": "error", "message": _perr}

    shares = int(cur_shares)
    cur_gross = shares * float(cur_price)
    slip_rate = float(slippage_bps) / 10000.0
    cash_mult = 1.0 + float(cash_yield_ann) * (float(horizon_days) / 252.0)

    hold_end_gross = cur_gross * (1.0 + float(cur_exp_ret_pct) / 100.0)
    hold_term_sell_fee = calc_sell_fee(max(0.0, hold_end_gross))
    hold_expected_net = hold_end_gross - hold_term_sell_fee
    hold_downside_net = None
    if _valid_pos(cur_stop) and float(cur_stop) < float(cur_price):
        stop_gross = shares * float(cur_stop)
        hold_downside_net = round((stop_gross - calc_sell_fee(stop_gross)) - cur_gross, 2)

    sell_exec_gross = cur_gross * (1.0 - slip_rate * 0.5)
    sell_fee_now = calc_sell_fee(sell_exec_gross)
    sell_slip_now = cur_gross * (slip_rate * 0.5)
    net_proceeds = sell_exec_gross - sell_fee_now
    cash_expected_net = net_proceeds * cash_mult
    breakeven_hold_pct = _solve_breakeven_hold_return_pct(shares, float(cur_price), cash_expected_net)

    cand_eff_price = float(cand_price) * (1.0 + slip_rate * 0.5)
    max_lots = int(net_proceeds // (cand_eff_price * 100.0))
    for _ in range(4):
        if max_lots < 1:
            break
        gross_buy = max_lots * 100 * cand_eff_price
        if gross_buy + calc_buy_fee(gross_buy) <= net_proceeds:
            break
        max_lots -= 1
    if max_lots >= 1 and (max_lots * 100 * cand_eff_price + calc_buy_fee(max_lots * 100 * cand_eff_price)) > net_proceeds:
        max_lots = int((net_proceeds - 5.0) // (cand_eff_price * 100.0 * 1.0003))
        max_lots = max(0, max_lots)
        while max_lots >= 1 and (max_lots * 100 * cand_eff_price + calc_buy_fee(max_lots * 100 * cand_eff_price)) > net_proceeds:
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
    exp_status = (
        "caller_supplied_subjective"
        if (cur_exp_provided and cand_exp_provided)
        else "partial_or_unprovided_breakeven_only"
    )

    if hard_stop_hit:
        recommendation = "EXIT_CURRENT_FIRST"
        reason = "hard_stop_triggered_do_not_delay_for_swap"
    elif not (cur_exp_provided and cand_exp_provided):
        recommendation = "BREAKEVEN_DIAGNOSTIC_ONLY"
        reason = "expected_return_unprovided_no_fake_zero_forecast"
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
            "expected_return_status": exp_status,
            "breakeven_hold_return_pct": breakeven_hold_pct,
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


def _min_shares_for_target_net(shares: int, eff_px: float, min_lot: int, lot_step: int, target: float) -> tuple[int, float, float, bool]:
    """O(log N) minimum legal whole-lot share count whose net sale proceeds >= target."""
    full_g = shares * eff_px
    full_fee = calc_sell_fee(full_g)
    full_net = full_g - full_fee
    if full_net < target:
        return shares, full_net, full_fee, False
    if shares <= min_lot:
        return shares, full_net, full_fee, True
    if lot_step >= 100:
        lo = min_lot // lot_step
        hi = shares // lot_step
        best = hi
        while lo <= hi:
            mid = (lo + hi) // 2
            q = mid * lot_step
            g = q * eff_px
            net = g - calc_sell_fee(g)
            if net >= target:
                best = mid
                hi = mid - 1
            else:
                lo = mid + 1
        sell_sh = best * lot_step
        # Avoid leaving an illegal stub smaller than min_lot.
        if 0 < (shares - sell_sh) < min_lot:
            sell_sh = shares
    else:
        lo = min_lot
        hi = shares
        best = hi
        while lo <= hi:
            mid = (lo + hi) // 2
            g = mid * eff_px
            net = g - calc_sell_fee(g)
            if net >= target:
                best = mid
                hi = mid - 1
            else:
                lo = mid + 1
        sell_sh = best
    g = sell_sh * eff_px
    fee = calc_sell_fee(g)
    return sell_sh, g - fee, fee, True


def compare_equal_cash_release(
    holdings: list[dict] | None,
    target_cash_cny: float,
    *,
    horizon_days: int = 20,
    cash_yield_ann: float = 0.015,
    slippage_bps: float = 10.0,
) -> dict:
    """Compare releasing equal net cash across multiple holdings (EXIT-T29, O(log N) safe)."""
    if not isinstance(holdings, list) or not holdings:
        return {"status": "error", "message": "holdings must be a non-empty list"}
    if not _valid_pos(target_cash_cny):
        return {"status": "error", "message": "target_cash_cny must be a positive finite number"}
    _perr = _valid_market_params(horizon_days, cash_yield_ann, slippage_bps, 0.0)
    if _perr:
        return {"status": "error", "message": _perr}

    target = float(target_cash_cny)
    slip_rate = float(slippage_bps) / 10000.0
    options: list[dict] = []
    for h in holdings:
        if not isinstance(h, dict):
            continue
        sym = str(h.get("symbol", "")).strip()
        px = h.get("price")
        sh = h.get("shares")
        stop = h.get("stop_loss")
        if not (_valid_pos(px) and _valid_pos(sh)) or isinstance(sh, bool) or int(sh) != sh or int(sh) > MAX_SHARES:
            options.append({"symbol": sym, "feasible": False, "reason": "invalid_price_or_shares"})
            continue
        shares = int(sh)
        price = float(px)
        blocked_reasons = []
        if h.get("t_plus_1_locked"):
            blocked_reasons.append("t_plus_1_locked")
        if h.get("suspended"):
            blocked_reasons.append("suspended")
        if h.get("limit_down_locked"):
            blocked_reasons.append("limit_down_locked")
        if blocked_reasons:
            options.append({
                "symbol": sym,
                "name": h.get("name"),
                "feasible": False,
                "reason": ",".join(blocked_reasons),
            })
            continue

        min_lot, lot_step = _lot_unit(sym)
        eff_px = price * (1.0 - slip_rate * 0.5)
        sell_sh, net_cash, fee_now, enough = _min_shares_for_target_net(
            shares, eff_px, min_lot, lot_step, target
        )
        gross_sold = sell_sh * price
        slip_now = gross_sold * (slip_rate * 0.5)
        friction_pct = ((fee_now + slip_now) / gross_sold * 100.0) if gross_sold > 0 else 0.0
        released_risk = None
        if _valid_pos(stop) and float(stop) < price:
            released_risk = round((price - float(stop)) * sell_sh, 2)
        rem_sh = shares - sell_sh
        raw_exp = h.get("expected_return_pct", None)
        opp_cost_cny = None
        if raw_exp is not None and _valid_num(raw_exp):
            opp_cost_cny = round(gross_sold * (float(raw_exp) / 100.0), 2)
        options.append({
            "symbol": sym,
            "name": h.get("name"),
            "feasible": enough,
            "reason": "ok" if enough else "position_too_small_for_target_cash",
            "sell_shares": sell_sh,
            "remaining_shares": rem_sh,
            "remaining_lot_splittable": rem_sh >= min_lot * 2,
            "gross_sold_cny": round(gross_sold, 2),
            "net_cash_released_cny": round(net_cash, 2),
            "sell_fee_cny": round(fee_now, 2),
            "friction_pct": round(friction_pct, 2),
            "released_stop_risk_cny": released_risk,
            "expected_return_status": "caller_supplied_subjective" if opp_cost_cny is not None else "unprovided",
            "opportunity_cost_cny": opp_cost_cny,
            "hard_stop_triggered": bool(h.get("hard_stop_triggered", False)),
        })

    feasible = [o for o in options if o.get("feasible")]
    feasible.sort(key=lambda o: (
        0 if o.get("hard_stop_triggered") else 1,
        o["opportunity_cost_cny"] if o.get("opportunity_cost_cny") is not None else 0.0,
        o["friction_pct"],
    ))
    return {
        "status": "success",
        "result": {
            "mode": "equal_cash_release",
            "target_cash_cny": round(target, 2),
            "horizon_days": int(horizon_days),
            "cash_yield_ann": float(cash_yield_ann),
            "slippage_bps": float(slippage_bps),
            "feasible_count": len(feasible),
            "top_candidate_symbol": feasible[0]["symbol"] if feasible else None,
            "options": options,
        },
    }