"""Pure, zero-IO production signal gates shared across screening, left-pool, and backtest.

Single source of truth for left-side mean-reversion (`short_rebound`) and
quality-mispriced pullback/valuation gates used by:
  - gl_screening._eval_oversold_short_rebound
  - gl_screening._eval_oversold_quality_mispriced
  - gl_left_pool.build_left_pool
  - gl_ablation_research.precompute_3y_features
"""
from __future__ import annotations

LEFT_MIN_MV_YI = 100.0
SHORT_REBOUND_MAX_PE = 25.0
SHORT_REBOUND_MAX_BIAS20 = -10.0
SHORT_REBOUND_MAX_RSI6 = 20.0
SHORT_REBOUND_MAX_VOL_DRY60 = 0.70

QM_MAX_BIAS20 = -5.0
QM_MAX_RSI6 = 35.0
QM_MAX_VAL_PERCENTILE = 30.0
QM_FALLBACK_MAX_PE = 20.0
QM_FALLBACK_MAX_PB = 2.5


def eval_short_rebound_gates(
    *,
    mv_yi,
    pe_ttm,
    close,
    open_px,
    bias20,
    rsi6,
    boll_dn,
    vol_dry60,
    candle_close=None,
    candle_open=None,
) -> dict:
    """Evaluate the 5 production gates for Track 1 (short-term oversold rebound).

    `close` is compared against `boll_dn` on the same adjustment scale.
    `candle_close` / `candle_open` default to `close` / `open_px` so callers using
    pre-close chained adjusted series for indicators can still pass raw OHLC for
    the same-day stabilization candle check.
    """
    c_close = close if candle_close is None else candle_close
    c_open = open_px if candle_open is None else candle_open

    failed_gates: list[str] = []

    mv_ok = mv_yi is not None and mv_yi >= LEFT_MIN_MV_YI
    if not mv_ok:
        failed_gates.append(f"市值{mv_yi}亿<100亿")

    pe_ok = pe_ttm is not None and 0.0 < pe_ttm <= SHORT_REBOUND_MAX_PE
    if not pe_ok:
        failed_gates.append(f"PE_TTM={pe_ttm}不在(0,25]安全区间")

    oversold_ok = (
        (bias20 is not None and bias20 < SHORT_REBOUND_MAX_BIAS20)
        or (rsi6 is not None and rsi6 < SHORT_REBOUND_MAX_RSI6)
        or (close is not None and boll_dn is not None and close <= boll_dn)
    )
    if not oversold_ok:
        failed_gates.append(f"未达超跌门槛(BIAS20={bias20}, RSI={rsi6}, BOLL下={boll_dn})")

    dry_ok = vol_dry60 is not None and vol_dry60 < SHORT_REBOUND_MAX_VOL_DRY60
    if not dry_ok:
        failed_gates.append(f"未达地量(地量比60={vol_dry60}>=0.70)")

    stop_drop_ok = c_close is not None and c_open is not None and c_close >= c_open
    if not stop_drop_ok:
        failed_gates.append("当日阴线未止跌(收盘<开盘)")

    return {
        "passed": len(failed_gates) == 0,
        "failed_gates": failed_gates,
        "mv_ok": mv_ok,
        "pe_ok": pe_ok,
        "oversold_ok": oversold_ok,
        "dry_ok": dry_ok,
        "stop_drop_ok": stop_drop_ok,
    }


def eval_quality_mispriced_pullback_gates(
    *,
    mv_yi,
    close,
    ma20,
    bias20,
    rsi6,
) -> dict:
    """Evaluate market-cap and pullback pre-filter gates for quality_mispriced."""
    mv_ok = mv_yi is not None and mv_yi >= LEFT_MIN_MV_YI
    pullback_ok = (
        (close is not None and ma20 is not None and close < ma20)
        or (bias20 is not None and bias20 <= QM_MAX_BIAS20)
        or (rsi6 is not None and rsi6 <= QM_MAX_RSI6)
    )

    failed_gates: list[str] = []
    if not mv_ok:
        failed_gates.append(f"市值{mv_yi}亿<100亿")
    if not pullback_ok:
        failed_gates.append(
            f"未达回调条件(BIAS20={bias20}, RSI6={rsi6}, close={close}, MA20={ma20})"
        )

    return {
        "passed": mv_ok and pullback_ok,
        "mv_ok": mv_ok,
        "pullback_ok": pullback_ok,
        "failed_gates": failed_gates,
    }


def eval_quality_mispriced_valuation_gate(
    *,
    pe_pct,
    pb_pct,
    pe_ttm=None,
    pb=None,
    allow_absolute_fallback: bool = False,
    pct_label: str = "5年",
) -> dict:
    """Evaluate historical PE/PB percentile gate (<=30%) for quality_mispriced."""
    if pe_pct is not None or pb_pct is not None:
        low_pe = pe_pct is not None and pe_pct <= QM_MAX_VAL_PERCENTILE
        low_pb = pb_pct is not None and pb_pct <= QM_MAX_VAL_PERCENTILE
        passed = low_pe or low_pb
        failed_gates = (
            []
            if passed
            else [f"{pct_label}估值分位偏高(PE分位={pe_pct}, PB分位={pb_pct}, 需<=30%)"]
        )
    elif allow_absolute_fallback:
        passed = (
            (pe_ttm is not None and 0.0 < pe_ttm <= QM_FALLBACK_MAX_PE)
            or (pb is not None and 0.0 < pb <= QM_FALLBACK_MAX_PB)
        )
        failed_gates = (
            []
            if passed
            else ["估值绝对兜底未通过(需0<PE<=20或0<PB<=2.5)"]
        )
    else:
        passed = False
        failed_gates = ["历史估值分位数据缺失"]

    return {
        "passed": passed,
        "failed_gates": failed_gates,
    }
