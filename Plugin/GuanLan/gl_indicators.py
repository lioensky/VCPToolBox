# -*- coding: utf-8 -*-
"""Pure-Python technical indicators fallback (zero numba / pandas_ta dependency).

Complements `gl_rsi.py` so GuanLan remains fully functional on NumPy >= 2.3
where `numba` refuses to import `pandas_ta`.

Contracts:
- Cleanly skips bool / non-finite / missing values instead of raising.
- Returns lists aligned with input length, padded with `None` during warmup.
- ATR uses Wilder 1978 RMA smoothing (first value at index `period` is SMA of
  true ranges `1..period`, then `(prev * (period - 1) + tr) / period`).
- KDJ matches `pandas_ta.stoch(k=9, d=3, smooth_k=3)` smoothing with A-share
  safe handling (`raw_k = 50.0` when `high_n == low_n` to prevent NaN poison on
  limit-locked boards).
- OBV matches `pandas_ta.obv` cumulative signed volume (bar 0 seeds at 0.0).
- WR matches Williams %R in `[-100, 0]`.
- CCI matches the corrected `mean(|TP - mean(TP)|)` formula (no missing parens).
"""
import math


def _clean_float(value, *, positive_only=False, non_negative=False):
    if isinstance(value, bool) or value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(num):
        return None
    if positive_only and num <= 0.0:
        return None
    if non_negative and num < 0.0:
        return None
    return num


def _sma_series(values, window):
    n = len(values)
    out = [None] * n
    if window < 1 or n < window:
        return out
    buf = []
    for i, v in enumerate(values):
        if v is None:
            buf.clear()
            continue
        buf.append(v)
        if len(buf) > window:
            buf.pop(0)
        if len(buf) == window:
            out[i] = sum(buf) / window
    return out


def calc_atr_series_wilder(highs, lows, closes, period=14):
    """Return a list matching len(closes) with Wilder RMA ATR values or None."""
    if not isinstance(period, int) or isinstance(period, bool) or period < 1:
        raise ValueError("period must be a positive integer")
    if highs is None or lows is None or closes is None:
        return []
    n = min(len(highs), len(lows), len(closes))
    out = [None] * len(closes)
    if n < period + 1:
        return out

    hs = [_clean_float(highs[i], positive_only=True) for i in range(n)]
    ls = [_clean_float(lows[i], positive_only=True) for i in range(n)]
    cs = [_clean_float(closes[i], positive_only=True) for i in range(n)]

    atr = None
    seed_trs = []
    for i in range(1, n):
        h, l, pc = hs[i], ls[i], cs[i - 1]
        if h is None or l is None or pc is None:
            atr = None
            seed_trs.clear()
            continue
        tr = max(h - l, abs(h - pc), abs(l - pc))
        if atr is None:
            seed_trs.append(tr)
            if len(seed_trs) == period:
                atr = sum(seed_trs) / period
                out[i] = round(atr, 4)
        else:
            atr = (atr * (period - 1) + tr) / period
            out[i] = round(atr, 4)
    return out


def calc_kdj_series(highs, lows, closes, k_period=9, d_period=3, smooth_k=3):
    """Return (k_list, d_list, j_list) aligned with len(closes)."""
    for name, val in (("k_period", k_period), ("d_period", d_period), ("smooth_k", smooth_k)):
        if not isinstance(val, int) or isinstance(val, bool) or val < 1:
            raise ValueError(f"{name} must be a positive integer")
    if highs is None or lows is None or closes is None:
        return [], [], []
    total = len(closes)
    n = min(len(highs), len(lows), total)
    empty = [None] * total
    if n < k_period:
        return empty[:], empty[:], empty[:]

    hs = [_clean_float(highs[i], positive_only=True) for i in range(n)]
    ls = [_clean_float(lows[i], positive_only=True) for i in range(n)]
    cs = [_clean_float(closes[i], positive_only=True) for i in range(n)]

    raw_k = [None] * n
    for i in range(k_period - 1, n):
        win_h = hs[i - k_period + 1 : i + 1]
        win_l = ls[i - k_period + 1 : i + 1]
        c = cs[i]
        if c is None or any(x is None for x in win_h) or any(x is None for x in win_l):
            continue
        hh = max(win_h)
        ll = min(win_l)
        denom = hh - ll
        raw_k[i] = 50.0 if denom == 0.0 else (c - ll) / denom * 100.0

    k_raw = _sma_series(raw_k, smooth_k)
    d_raw = _sma_series(k_raw, d_period)

    k_out = [None] * total
    d_out = [None] * total
    j_out = [None] * total
    for i in range(n):
        if k_raw[i] is not None:
            k_out[i] = round(k_raw[i], 2)
        if d_raw[i] is not None:
            d_out[i] = round(d_raw[i], 2)
        if k_out[i] is not None and d_out[i] is not None:
            j_out[i] = round(3.0 * k_out[i] - 2.0 * d_out[i], 2)
    return k_out, d_out, j_out


def calc_obv_series(closes, volumes):
    """Return cumulative On-Balance Volume list aligned with len(closes)."""
    if closes is None or volumes is None:
        return []
    total = len(closes)
    n = min(total, len(volumes))
    out = [None] * total
    if n == 0:
        return out

    cs = [_clean_float(closes[i], positive_only=True) for i in range(n)]
    vs = [_clean_float(volumes[i], non_negative=True) for i in range(n)]

    obv = None
    prev_c = None
    for i in range(n):
        c, v = cs[i], vs[i]
        if c is None or v is None:
            continue
        if obv is None:
            obv = 0.0
        else:
            if c > prev_c:
                obv += v
            elif c < prev_c:
                obv -= v
        prev_c = c
        out[i] = round(obv, 0)
    return out


def calc_willr_series(highs, lows, closes, length=14):
    """Return Williams %R list in [-100, 0] aligned with len(closes)."""
    if not isinstance(length, int) or isinstance(length, bool) or length < 1:
        raise ValueError("length must be a positive integer")
    if highs is None or lows is None or closes is None:
        return []
    total = len(closes)
    n = min(len(highs), len(lows), total)
    out = [None] * total
    if n < length:
        return out

    hs = [_clean_float(highs[i], positive_only=True) for i in range(n)]
    ls = [_clean_float(lows[i], positive_only=True) for i in range(n)]
    cs = [_clean_float(closes[i], positive_only=True) for i in range(n)]

    for i in range(length - 1, n):
        win_h = hs[i - length + 1 : i + 1]
        win_l = ls[i - length + 1 : i + 1]
        c = cs[i]
        if c is None or any(x is None for x in win_h) or any(x is None for x in win_l):
            continue
        hh = max(win_h)
        ll = min(win_l)
        denom = hh - ll
        if denom == 0.0:
            out[i] = -50.0
        else:
            out[i] = round(-100.0 * (hh - c) / denom, 2)
    return out


def calc_cci_series(highs, lows, closes, length=14):
    """Return Commodity Channel Index list aligned with len(closes)."""
    if not isinstance(length, int) or isinstance(length, bool) or length < 1:
        raise ValueError("length must be a positive integer")
    if highs is None or lows is None or closes is None:
        return []
    total = len(closes)
    n = min(len(highs), len(lows), total)
    out = [None] * total
    if n < length:
        return out

    tps = []
    for i in range(n):
        h = _clean_float(highs[i], positive_only=True)
        l = _clean_float(lows[i], positive_only=True)
        c = _clean_float(closes[i], positive_only=True)
        tps.append((h + l + c) / 3.0 if (h is not None and l is not None and c is not None) else None)

    for i in range(length - 1, n):
        win = tps[i - length + 1 : i + 1]
        if any(x is None for x in win):
            continue
        mean_tp = sum(win) / length
        mean_dev = sum(abs(x - mean_tp) for x in win) / length
        if mean_dev == 0.0:
            continue
        out[i] = round((win[-1] - mean_tp) / (0.015 * mean_dev), 2)
    return out
