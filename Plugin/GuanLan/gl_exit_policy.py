"""Pure 6-path active exit evaluator & candle structure diagnostics (`gl_exit_policy.py`).

Zero network access, zero side effects on ledgers or production risk parameters.
Covers GL-EXIT-02, 03 (EXIT-T04, T05, T06, T12, T32):
1. Hard discipline override (`hard_stop` breach NEVER downgraded by oversold/valuation/swap).
   Respects T+1 lock, suspension, and limit-down executability deferral.
2. Proactive profit-taking & time-aligned intraday/daily candle range structure.
3. MFE & cycle profit-giveback protection (activates only after meaningful profit cushion,
   avoiding naive early cost-anchoring).
4. Strategy-paired trading-day validation & HS300 relative efficiency
   (`trend` 20d, `mean_reversion` 15d, `quality_mispriced` 40d, `event_catalyst` event-driven,
   `unknown` neutral 20d warning).
5. Structure / MA20 / moneyflow / catalyst invalidation.
6. Opportunity cost vs cash (and optional swap candidate) via `gl_swap_compare`.

Non-additive reduction rule: combines multi-path suggested trim ratios by `max`, NEVER sum,
and maps to board-legal whole lots. Explicitly exposes conflicting signals (`conflicts`) to
the Agent instead of hiding disagreement behind a black-box score.
"""
from __future__ import annotations

import math
from pathlib import Path

from gl_exit_lifecycle import (
    _board_lot_step,
    _board_min_lot,
    _is_num,
    _is_pos_num,
    _norm_iso_date,
    _r2,
    _sym6,
    build_position_lifecycle,
    compact_lifecycle_digest,
)
from gl_swap_compare import compare_swap

_STRATEGY_WINDOWS = {
    "trend": {"stagnation_days": 10, "validation_days": 20, "label": "趋势跟随"},
    "mean_reversion": {"stagnation_days": 7, "validation_days": 15, "label": "超跌均值回归"},
    "quality_mispriced": {"stagnation_days": 20, "validation_days": 40, "label": "优质错杀修复"},
    "event_catalyst": {"stagnation_days": 10, "validation_days": 20, "label": "事件催化"},
    "unknown": {"stagnation_days": 10, "validation_days": 20, "label": "策略未标(中性观察)"},
}


def compute_candle_structure_features(
    bars: list[dict] | None,
    *,
    quote: dict | None = None,
    reference_price: float | None = None,
) -> dict:
    """Compute time-aligned candle/range features without cross-day ratio pollution (EXIT-T32)."""
    rows = [b for b in (bars or []) if isinstance(b, dict) and _is_pos_num(b.get("close"))]
    q = quote if isinstance(quote, dict) else {}
    quote_date = _norm_iso_date(q.get("时间戳") or q.get("timestamp") or q.get("date"))
    last_bar = rows[-1] if rows else None
    bar_date = _norm_iso_date((last_bar or {}).get("trade_date") or (last_bar or {}).get("date"))

    cross_date_lag = bool(quote_date and bar_date and bar_date < quote_date)
    time_aligned = not cross_date_lag

    # Choose active session OHLC when quote provides live intraday data
    use_quote_ohlc = bool(
        _is_pos_num(q.get("最高"))
        and _is_pos_num(q.get("最低"))
        and (cross_date_lag or (quote_date and bar_date == quote_date) or last_bar is None)
    )
    if use_quote_ohlc:
        cur_px = (
            float(reference_price)
            if _is_pos_num(reference_price)
            else next((float(q[k]) for k in ("price", "最新价", "现价", "bid1") if _is_pos_num(q.get(k))), None)
        )
        hi = float(q["最高"])
        lo = float(q["最低"])
        op = float(q["今开"]) if _is_pos_num(q.get("今开")) else (cur_px or lo)
        prev_c = float(q["昨收"]) if _is_pos_num(q.get("昨收")) else (float(last_bar["close"]) if last_bar else None)
        cl = cur_px if _is_pos_num(cur_px) else op
        as_of_date = quote_date or bar_date
        source = "intraday_quote"
    elif last_bar is not None:
        op = float(last_bar.get("open") or last_bar["close"])
        hi = float(last_bar.get("high") or last_bar["close"])
        lo = float(last_bar.get("low") or last_bar["close"])
        cl = float(reference_price) if _is_pos_num(reference_price) else float(last_bar["close"])
        prev_c = (
            float(last_bar["pre_close"])
            if _is_pos_num(last_bar.get("pre_close"))
            else (float(rows[-2]["close"]) if len(rows) >= 2 else None)
        )
        as_of_date = bar_date
        source = "daily_bar"
    else:
        return {
            "status": "unavailable",
            "time_aligned": False,
            "cross_date_lag": cross_date_lag,
            "as_of_date": quote_date,
        }

    rng = max(0.0, hi - lo)
    day_ret = ((cl / prev_c) - 1.0) * 100.0 if _is_pos_num(prev_c) else None
    overnight_ret = ((op / prev_c) - 1.0) * 100.0 if _is_pos_num(prev_c) else None
    body_ret = ((cl / op) - 1.0) * 100.0 if _is_pos_num(op) else None
    amp_pct = (rng / prev_c) * 100.0 if _is_pos_num(prev_c) else None
    range_close_pos = ((cl - lo) / rng) if rng > 0 else 0.5
    high_pullback = ((hi - cl) / hi) * 100.0 if _is_pos_num(hi) else 0.0
    upper_shadow = ((hi - max(op, cl)) / rng) if rng > 0 else 0.0

    # Strict cross-day isolation: NEVER divide intraday partial volume by full-day avg volume
    vol_ratio_5d = None
    vol_basis = "insufficient_history"
    if cross_date_lag and use_quote_ohlc:
        vol_basis = "lagged_daily_bar_not_comparable"
    elif len(rows) >= 5 and _is_pos_num(rows[-1].get("vol")):
        hist_v = [float(b["vol"]) for b in rows[-6:-1] if _is_pos_num(b.get("vol"))]
        if hist_v:
            avg5 = sum(hist_v) / len(hist_v)
            if avg5 > 0:
                vol_ratio_5d = round(float(rows[-1]["vol"]) / avg5, 2)
                vol_basis = "same_day_daily_bar"

    ma20 = None
    if len(rows) >= 20:
        ma20 = sum(float(b["close"]) for b in rows[-20:]) / 20.0

    return {
        "status": "ok",
        "source": source,
        "as_of_date": as_of_date,
        "daily_bar_as_of_date": bar_date,
        "time_aligned": time_aligned,
        "cross_date_lag": cross_date_lag,
        "day_ret_pct": _r2(day_ret),
        "overnight_ret_pct": _r2(overnight_ret),
        "intraday_body_ret_pct": _r2(body_ret),
        "amplitude_pct": _r2(amp_pct),
        "range_close_pos": round(range_close_pos, 3),
        "high_pullback_pct": _r2(high_pullback),
        "upper_shadow_ratio": round(upper_shadow, 3),
        "vol_ratio_5d": vol_ratio_5d,
        "vol_ratio_basis": vol_basis,
        "ma20": round(ma20, 3) if ma20 is not None else None,
        "below_ma20": bool(ma20 is not None and cl < ma20),
    }


def _map_fraction_to_legal_shares(sym6: str, sellable: int, total_shares: int, fraction: float) -> tuple[int, bool]:
    """Map suggested trim ratio to board-legal whole lots without creating illegal stubs."""
    if sellable <= 0 or fraction <= 0:
        return 0, False
    if fraction >= 0.999:
        return sellable, False
    min_lot = _board_min_lot(sym6)
    step = _board_lot_step(sym6)
    if step >= 100:
        if sellable < min_lot * 2:
            return 0, True  # single lot cannot split in half
        raw = sellable * fraction
        qty = max(min_lot, int((raw // step) * step))
        if sellable - qty < min_lot:
            qty = sellable - min_lot
        if qty < min_lot or qty >= sellable:
            return 0, True
        return qty, False
    qty = max(1, int(sellable * fraction))
    if qty >= sellable:
        return sellable, False
    return qty, False


def evaluate_exit_paths(
    lifecycle: dict,
    *,
    quote: dict | None = None,
    candidate: dict | None = None,
    restrictions: dict | None = None,
    flow_2d_net_wan: float | None = None,
    expected_return_pct: float | None = None,
    horizon_days: int = 20,
    no_trade_buffer_pct: float = 1.5,
) -> dict:
    """Pure 6-path active exit decision evaluation returning structured evidence & conflicts."""
    if not isinstance(lifecycle, dict) or lifecycle.get("status") != "ok":
        return {"status": "unavailable", "reason": "lifecycle_snapshot_unavailable"}

    ident = lifecycle.get("identity") or {}
    entry = lifecycle.get("entry_snapshot") or {}
    pm = lifecycle.get("position_path") or {}
    bounds = lifecycle.get("effective_boundaries") or {}
    lot = lifecycle.get("lot_and_t1") or {}
    cat = lifecycle.get("catalyst_summary") or {}
    sym = _sym6(ident.get("symbol")) or str(ident.get("symbol") or "")
    entry_mode = entry.get("entry_mode") or "unknown"
    shares = int(lot.get("current_shares") or entry.get("current_shares") or 0)
    sellable = int(lot.get("sellable_shares_today") if lot.get("sellable_shares_today") is not None else shares)
    q_raw = quote if isinstance(quote, dict) else {}
    q_px = next((float(q_raw[k]) for k in ("price", "最新价", "现价", "bid1") if _is_pos_num(q_raw.get(k))), None)
    # Strict safety: NEVER fall back to entry avg_cost as current market price!
    pm_px = pm.get("current_price_raw")
    ref_px = float(pm_px) if _is_pos_num(pm_px) else q_px
    price_available = _is_pos_num(ref_px)
    hard_stop = bounds.get("hard_stop")
    target = bounds.get("target")
    struct_px = bounds.get("structure_price")
    confirmation = bounds.get("confirmation") or "intraday"
    mfe_pct = float(pm.get("mfe_pct") or 0.0)
    giveback_pct = float(pm.get("total_profit_giveback_pct") or 0.0)
    dd_from_peak = float(pm.get("price_drawdown_from_peak_pct") or 0.0)
    cur_ret = float(pm.get("current_return_pct") or 0.0)
    hold_td = int(lifecycle.get("holding_trading_days") or 0)
    excess_hs = pm.get("excess_return_vs_hs300_pct")

    restr = restrictions if isinstance(restrictions, dict) else {}
    t1_locked = bool(lot.get("t_plus_1_locked") or restr.get("t_plus_1_locked"))
    suspended = bool(restr.get("suspended"))
    limit_down_locked = bool(restr.get("limit_down_locked"))
    executable_today = not (suspended or limit_down_locked or sellable <= 0)
    defer_reasons = []
    if sellable <= 0 or (t1_locked and sellable == 0):
        defer_reasons.append("t_plus_1_locked")
    if suspended:
        defer_reasons.append("suspended")
    if limit_down_locked:
        defer_reasons.append("limit_down_locked")

    candle = compute_candle_structure_features(
        pm.get("recent_bars"), quote=quote, reference_price=ref_px
    )

    signals_sell_frac: list[tuple[str, float, str]] = []
    conflicts: list[dict] = []

    # --- Path 1: Hard discipline override & executability (EXIT-T04, EXIT-T05) ---
    raw_stop_breach = bool(price_available and _is_pos_num(hard_stop) and float(ref_px) <= float(hard_stop))
    pending_close_confirm = bool(raw_stop_breach and confirmation == "close" and candle.get("source") == "intraday_quote")
    hard_stop_hit = bool(raw_stop_breach and not pending_close_confirm)
    if not price_available:
        p1 = {
            "status": "price_unavailable",
            "hard_discipline_override": False,
            "confirmation": confirmation,
            "hard_stop": hard_stop,
            "reference_price": None,
            "executable_today": executable_today,
            "defer_reasons": defer_reasons,
            "suggested_action": "await_price_verification",
            "reason": "缺少实时报价与历史收盘价，禁止以持仓成本代替现价判定止损；请先核实行情源",
        }
    elif hard_stop_hit:
        p1 = {
            "status": "triggered",
            "hard_discipline_override": True,
            "confirmation": confirmation,
            "hard_stop": hard_stop,
            "reference_price": ref_px,
            "executable_today": executable_today,
            "defer_reasons": defer_reasons,
            "suggested_action": "exit_all" if executable_today else "defer_next_executable_session",
            "reason": (
                f"现价 {ref_px} 触及/跌破硬止损 {hard_stop}，强制覆盖任何估值/超卖/换股理由"
                if executable_today
                else f"现价 {ref_px} 触及硬止损 {hard_stop}，但今日不可卖({",".join(defer_reasons)})，登记顺延至下一可卖时段优先执行"
            ),
        }
        signals_sell_frac.append(("path_1_hard_discipline", 1.0, p1["suggested_action"]))
    elif pending_close_confirm:
        p1 = {
            "status": "intraday_breach_pending_close",
            "hard_discipline_override": False,
            "confirmation": confirmation,
            "hard_stop": hard_stop,
            "reference_price": ref_px,
            "executable_today": executable_today,
            "defer_reasons": defer_reasons,
            "suggested_action": "await_close_confirmation",
            "reason": f"盘中价 {ref_px} 触及收盘确认硬止损 {hard_stop}，当前尚未正式收盘，待尾盘/正式收盘确认后再执行退出",
        }
    else:
        dist_stop = ((float(ref_px) / float(hard_stop)) - 1.0) * 100.0 if (_is_pos_num(hard_stop) and _is_pos_num(ref_px)) else None
        p1 = {
            "status": "near" if (dist_stop is not None and dist_stop <= 2.5) else "clear",
            "hard_discipline_override": False,
            "confirmation": confirmation,
            "hard_stop": hard_stop,
            "distance_to_stop_pct": _r2(dist_stop),
            "executable_today": executable_today,
            "defer_reasons": defer_reasons,
            "suggested_action": "hold",
            "reason": "未触发硬止损" if not (dist_stop is not None and dist_stop <= 2.5) else f"距硬止损仅 {round(dist_stop, 2)}%，进入防守警戒",
        }

    # --- Path 2: Proactive profit-taking & candle/range exhaustion (EXIT-T32) ---
    dist_target = ((float(ref_px) / float(target)) - 1.0) * 100.0 if (price_available and _is_pos_num(target)) else None
    near_or_at_target = dist_target is not None and dist_target >= -2.5
    amp = candle.get("amplitude_pct")
    rcp = candle.get("range_close_pos")
    hpull = candle.get("high_pullback_pct")
    wide_reversal = bool(
        candle.get("status") == "ok"
        and ((amp is not None and amp >= 5.0) or (hpull is not None and hpull >= 2.0))
        and (rcp is not None and rcp <= 0.35)
    )
    strong_close = bool(
        candle.get("status") == "ok"
        and (rcp is not None and rcp >= 0.70)
        and (amp is None or amp < 5.0)
    )
    if not price_available:
        p2_status, p2_action, p2_frac = "price_unavailable", "await_price_verification", 0.0
        p2_reason = "缺少有效报价与历史收盘价，暂不执行主动止盈与日内振幅判定"
    elif near_or_at_target and wide_reversal:
        p2_status, p2_action, p2_frac = "trim_exhaustion", "trim", 0.5
        p2_reason = f"接近/触及目标({round(dist_target, 2)}%)且日内冲高回落/收弱(振幅{amp}%, 收盘分位{rcp})，宜主动锁盈或上移硬保护"
        signals_sell_frac.append(("path_2_proactive_profit", 0.5, "trim"))
    elif near_or_at_target and candle.get("cross_date_lag"):
        p2_status, p2_action, p2_frac = "review_lagged_bars", "review", 0.0
        p2_reason = f"接近/触及目标({round(dist_target, 2)}%)，但日K滞后于盘中报价，禁止沿用昨日温和口径"
    elif near_or_at_target and strong_close:
        p2_status, p2_action, p2_frac = "trail_strong_push", "tighten_stop", 0.0
        p2_reason = f"接近/触及目标({round(dist_target, 2)}%)但收盘强且振幅克制，可上移保护线让利润延续"
    elif near_or_at_target:
        p2_status, p2_action, p2_frac = "review_near_target", "review", 0.0
        p2_reason = f"已进入目标复核区(距目标 {round(dist_target, 2)}%)，建议结合盘中结构评估兑现或移线"
    elif mfe_pct >= 8.0 and wide_reversal:
        p2_status, p2_action, p2_frac = "high_zone_swing_warning", "trim", 0.5
        p2_reason = f"阶段浮盈达 {mfe_pct}% 后出现宽幅冲高回落(振幅{amp}%, 分位{rcp})，提示阶段性锁盈复核"
        signals_sell_frac.append(("path_2_proactive_profit", 0.5, "trim"))
    else:
        p2_status, p2_action, p2_frac = "clear", "hold", 0.0
        p2_reason = "未入目标复核区且无显著高位冲高回落"
    p2 = {
        "status": p2_status,
        "distance_to_target_pct": _r2(dist_target),
        "candle_structure": candle,
        "suggested_action": p2_action,
        "suggested_trim_fraction": p2_frac,
        "reason": p2_reason,
    }

    # --- Path 3: MFE & profit-giveback protection (no premature cost-anchoring) ---
    if mfe_pct >= 10.0 and giveback_pct >= 40.0:
        p3_status, p3_action, p3_frac = "giveback_alert", "trim", 0.5
        p3_reason = f"峰值浮盈 {mfe_pct}% 后整周期净利润回吐 {giveback_pct}%（≥40%警戒），建议锁盈或收紧保护"
        signals_sell_frac.append(("path_3_mfe_giveback", 0.5, "trim"))
    elif mfe_pct >= 7.0 and (giveback_pct >= 30.0 or dd_from_peak >= 4.5):
        p3_status, p3_action, p3_frac = "protect_profit_tighten", "tighten_stop", 0.0
        p3_reason = f"峰值浮盈 {mfe_pct}% 后回撤 {dd_from_peak}% / 利润回吐 {giveback_pct}%，宜上移保护线避免利润归零"
    else:
        p3_status, p3_action, p3_frac = "clear", "hold", 0.0
        p3_reason = "尚未积累显著浮盈或回吐处于健康波动带内（避免微利过早保本洗出）"
    p3 = {
        "status": p3_status,
        "mfe_pct": mfe_pct,
        "price_drawdown_from_peak_pct": dd_from_peak,
        "total_profit_giveback_pct": giveback_pct,
        "giveback_applicable": bool(pm.get("giveback_applicable")),
        "suggested_action": p3_action,
        "suggested_trim_fraction": p3_frac,
        "reason": p3_reason,
    }

    # --- Path 4: Strategy-paired trading-day validation & HS300 relative efficiency ---
    win_cfg = _STRATEGY_WINDOWS.get(entry_mode, _STRATEGY_WINDOWS["unknown"])
    stag_d = win_cfg["stagnation_days"]
    val_d = win_cfg["validation_days"]
    if hold_td >= val_d and cur_ret < 3.0 and (excess_hs is None or excess_hs < 2.0):
        p4_status, p4_action = "validation_window_expired_weak", "review_exit_or_swap"
        p4_reason = f"按[{win_cfg['label']}]已持有 {hold_td} 个交易日(≥{val_d}日验证窗)，收益 {cur_ret}% / 超额 {excess_hs}%，建议重评资金效率"
    elif hold_td >= stag_d and abs(cur_ret) < 2.0 and (excess_hs is None or excess_hs < 0.0):
        p4_status, p4_action = "stagnation_warning", "review"
        p4_reason = f"已持有 {hold_td} 个交易日(≥{stag_d}日停滞预警)，收益 {cur_ret}% 且未跑赢沪深300({excess_hs}%)"
    elif excess_hs is not None and excess_hs >= 4.0 and cur_ret >= 3.0:
        p4_status, p4_action = "strong_relative_leader", "hold"
        p4_reason = f"相对沪深300超额 +{excess_hs}%，保持强势领先"
    else:
        p4_status, p4_action = "within_window", "hold"
        p4_reason = f"持有 {hold_td}/{val_d} 交易日({win_cfg['label']})，处于正常验证期内"
    p4 = {
        "status": p4_status,
        "entry_mode": entry_mode,
        "entry_mode_unknown": entry_mode == "unknown",
        "holding_trading_days": hold_td,
        "stagnation_days": stag_d,
        "validation_days": val_d,
        "current_return_pct": cur_ret,
        "excess_return_vs_hs300_pct": excess_hs,
        "suggested_action": p4_action,
        "reason": p4_reason,
    }

    # --- Path 5: Thesis / structure / flow / catalyst invalidation ---
    inv_flags = []
    if _is_pos_num(struct_px) and _is_pos_num(ref_px) and float(ref_px) <= float(struct_px):
        inv_flags.append(f"跌破计划结构位 {struct_px}")
    if candle.get("below_ma20"):
        inv_flags.append(f"位于MA20({candle.get('ma20')})下方")
    if _is_num(flow_2d_net_wan) and float(flow_2d_net_wan) < -1000.0:
        inv_flags.append(f"近两日大单净流出 {round(float(flow_2d_net_wan), 1)} 万")
    if isinstance(cat, dict) and cat.get("catalyst_due"):
        inv_flags.append("催化复核已到期未核")
    if isinstance(cat, dict) and (cat.get("falsified_count") or 0) > 0:
        inv_flags.append("存在已证伪催化事项")
    if isinstance(cat, dict) and (cat.get("below_expectation_count") or 0) > 0:
        inv_flags.append("存在披露低于预期的催化事项")
    if inv_flags:
        p5_status = "weakening" if len(inv_flags) >= 2 else "watch"
        p5_action = "review"
        p5_reason = "；".join(inv_flags)
    else:
        p5_status, p5_action, p5_reason = "clear", "hold", "结构位、均线与催化暂无明显证伪信号"
    p5 = {
        "status": p5_status,
        "invalidation_flags": inv_flags,
        "structure_price": struct_px,
        "suggested_action": p5_action,
        "reason": p5_reason,
    }

    # --- Path 6: Opportunity cost vs cash (and optional swap candidate) ---
    cur_payload = {
        "symbol": sym,
        "price": ref_px,
        "shares": max(1, shares),
        "stop_loss": hard_stop,
        "hard_stop_triggered": hard_stop_hit,
    }
    if expected_return_pct is not None:
        cur_payload["expected_return_pct"] = expected_return_pct
    p6_raw = compare_swap(
        cur_payload,
        candidate,
        horizon_days=horizon_days,
        no_trade_buffer_pct=no_trade_buffer_pct,
    ) if (price_available and shares > 0) else {"status": "error", "message": "missing_reference_price"}
    p6 = p6_raw.get("result") if p6_raw.get("status") == "success" else {
        "status": "unavailable",
        "reason": "missing_reference_price" if not price_available else "missing_shares",
    }

    # --- Explicit conflict surfacing (EXIT-T12) ---
    if not hard_stop_hit:
        if p2_action in ("trim", "review") and p4_status == "strong_relative_leader":
            conflicts.append({
                "paths": ["path_2_proactive_profit", "path_4_time_and_relative_efficiency"],
                "summary": "目标区/高位震荡提示复核锁盈，但相对沪深300超额强劲",
            })
        if p3_status in ("giveback_alert", "protect_profit_tighten") and p5_status == "clear":
            conflicts.append({
                "paths": ["path_3_mfe_giveback", "path_5_thesis_and_structure"],
                "summary": "利润回吐触发保护提醒，但结构位与逻辑尚未证伪",
            })
        if p5_status == "weakening" and p2_status == "trail_strong_push":
            conflicts.append({
                "paths": ["path_2_proactive_profit", "path_5_thesis_and_structure"],
                "summary": "价格收强接近目标，但均线/资金/催化出现弱化信号",
            })
        if p4_status == "validation_window_expired_weak" and p1["status"] == "clear":
            conflicts.append({
                "paths": ["path_4_time_and_relative_efficiency", "path_1_hard_discipline"],
                "summary": "未破硬止损但已超策略验证期且收益偏弱，需主动决定续持理由或释放资金",
            })

    # --- Non-additive reduction cap mapped to legal board lots (EXIT-T06) ---
    max_frac = max((f for _, f, _ in signals_sell_frac), default=0.0)
    if not price_available:
        primary_action = "await_price_verification"
        rec_shares = 0
        lot_constrained = False
    elif hard_stop_hit:
        primary_action = "exit_all" if executable_today else "defer_next_executable_session"
        rec_shares = sellable if executable_today else 0
        lot_constrained = False
    elif max_frac > 0:
        rec_shares, lot_constrained = _map_fraction_to_legal_shares(sym, sellable, shares, max_frac)
        if not executable_today:
            primary_action = "defer_next_executable_session"
        elif lot_constrained:
            # Single-lot position cannot trim half -> explicitly present binary choice
            primary_action = "review_binary_hold_or_exit_all"
        else:
            primary_action = "trim" if max_frac < 0.999 else "exit_all"
    elif p3_status == "protect_profit_tighten" or p2_status == "trail_strong_push":
        primary_action = "tighten_stop"
        rec_shares = 0
        lot_constrained = False
    elif pending_close_confirm:
        primary_action = "await_close_confirmation"
        rec_shares = 0
        lot_constrained = False
    elif p2_action == "review" or p4_action in ("review", "review_exit_or_swap") or p5_action == "review":
        primary_action = "review"
        rec_shares = 0
        lot_constrained = False
    else:
        primary_action = "hold"
        rec_shares = 0
        lot_constrained = False

    return {
        "status": "ok",
        "identity": ident,
        "lifecycle_digest": compact_lifecycle_digest(lifecycle),
        "price_available": price_available,
        "reference_price": ref_px if price_available else None,
        "primary_action": primary_action,
        "hard_discipline_override": hard_stop_hit,
        "executable_today": executable_today,
        "defer_reasons": defer_reasons,
        "non_additive_max_trim_fraction": max_frac,
        "recommended_sell_shares": rec_shares,
        "lot_constrained": lot_constrained,
        "paths": {
            "path_1_hard_discipline": p1,
            "path_2_proactive_profit_and_candle": p2,
            "path_3_mfe_giveback_protection": p3,
            "path_4_time_and_relative_efficiency": p4,
            "path_5_thesis_and_structure_invalidation": p5,
            "path_6_opportunity_cost": p6,
        },
        "conflicts": conflicts,
        "triggered_paths": [name for name, f, _ in signals_sell_frac if f > 0],
        "advisory_note": "纯只读结构化退出诊断，不自动改动持仓、止损或正式退出计划；实盘由用户拍板，模拟盘由Agent亲自复核落账。",
    }


def exit_evaluate_command(
    root: str | Path,
    lock,
    *,
    symbol: str | None = None,
    params: dict | None = None,
    now=None,
) -> dict:
    """Unified command entry for `exit_evaluate` (single symbol or all active holdings)."""
    p = params if isinstance(params, dict) else {}
    domain = str(p.get("domain") or "real").strip()
    if domain not in ("real", "paper"):
        return {"status": "rejected", "reason": "invalid_domain"}
    raw_sym = symbol if symbol is not None else p.get("symbol")
    sym = _sym6(raw_sym) if raw_sym not in (None, "") else None
    if raw_sym not in (None, "") and sym is None:
        return {"status": "rejected", "reason": "invalid_symbol"}
    raw_h = p.get("horizon_days", 20)
    if isinstance(raw_h, bool) or not isinstance(raw_h, (int, float)) or not math.isfinite(raw_h) or int(raw_h) != raw_h or not (1 <= int(raw_h) <= 252):
        return {"status": "rejected", "reason": "invalid_horizon_days"}
    horizon_days = int(raw_h)
    raw_buf = p.get("no_trade_buffer_pct", 1.5)
    if isinstance(raw_buf, bool) or not isinstance(raw_buf, (int, float)) or not math.isfinite(raw_buf) or not (0.0 <= float(raw_buf) <= 50.0):
        return {"status": "rejected", "reason": "invalid_no_trade_buffer_pct"}
    buf_pct = float(raw_buf)
    root_p = Path(root)

    if sym or p.get("position_id"):
        snap = build_position_lifecycle(
            root_p, lock, domain=domain, symbol=sym, position_id=p.get("position_id"), quote=p.get("quote"), now=now
        )
        if snap.get("status") != "ok":
            return snap
        ev = evaluate_exit_paths(
            snap,
            quote=p.get("quote"),
            candidate=p.get("candidate"),
            restrictions=p.get("restrictions"),
            flow_2d_net_wan=p.get("flow_2d_net_wan"),
            expected_return_pct=p.get("expected_return_pct"),
            horizon_days=horizon_days,
            no_trade_buffer_pct=buf_pct,
        )
        if isinstance(ev, dict) and ev.get("status") == "ok":
            try:
                from gl_growth_archive import recall_active_lessons
                _ev_sym = (snap.get("identity") or {}).get("symbol") or sym
                _ev_ind = (snap.get("identity") or {}).get("industry")
                _al = recall_active_lessons(root_p, symbol=_ev_sym, industry=_ev_ind, scenario="hold_vs_exit", limit=3)
                if _al:
                    ev["active_lessons"] = _al
            except Exception:
                pass
        return ev

    from gl_exit_lifecycle import _load_domain_positions_and_trades
    positions, _ = _load_domain_positions_and_trades(root_p, domain)
    active_syms = [_sym6(r.get("symbol")) for r in positions if r.get("status") == "active"]
    items = []
    for s in [x for x in active_syms if x]:
        snap = build_position_lifecycle(root_p, lock, domain=domain, symbol=s, now=now)
        if snap.get("status") == "ok":
            ev = evaluate_exit_paths(snap, horizon_days=horizon_days, no_trade_buffer_pct=buf_pct)
            items.append({
                "symbol": s,
                "name": (snap.get("identity") or {}).get("name"),
                "primary_action": ev.get("primary_action"),
                "hard_discipline_override": ev.get("hard_discipline_override"),
                "lot_constrained": ev.get("lot_constrained"),
                "conflicts_count": len(ev.get("conflicts") or []),
                "triggered_paths": ev.get("triggered_paths") or [],
                "evaluation": ev,
            })
    return {"status": "ok", "domain": domain, "count": len(items), "items": items}