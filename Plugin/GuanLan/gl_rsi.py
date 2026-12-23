# -*- coding: utf-8 -*-
"""Wilder 1978 RSI single source of truth (pure Python, zero heavy imports).

Contract:
- Period must be a positive integer.
- Requires at least period + 1 finite non-bool close prices.
- Flat series (avg_gain == 0 and avg_loss == 0) returns None (undefined), never 50 or 100.
- Pure rise (avg_loss == 0, avg_gain > 0) returns 100.0.
- Pure drop (avg_gain == 0, avg_loss > 0) returns 0.0.
"""
import math


def _clean_close(value):
    if isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(num) or num <= 0:
        return None
    return num


def _wilder_value(avg_gain, avg_loss):
    if avg_gain == 0.0 and avg_loss == 0.0:
        return None
    if avg_loss == 0.0:
        return 100.0
    if avg_gain == 0.0:
        return 0.0
    return round(100.0 - 100.0 / (1.0 + avg_gain / avg_loss), 2)


def calc_rsi_series_wilder(closes, period=14):
    """Return a list matching len(closes) with Wilder RMA RSI values or None."""
    if not isinstance(period, int) or isinstance(period, bool) or period < 1:
        raise ValueError("period must be a positive integer")
    if closes is None:
        return []
    values = [_clean_close(x) for x in closes]
    n = len(values)
    out = [None] * n
    if n < period + 1:
        return out

    avg_gain = None
    avg_loss = None
    seed_gains = []
    seed_losses = []
    for i in range(1, n):
        prev_c, cur_c = values[i - 1], values[i]
        if prev_c is None or cur_c is None:
            avg_gain = None
            avg_loss = None
            seed_gains.clear()
            seed_losses.clear()
            continue
        diff = cur_c - prev_c
        gain = diff if diff > 0.0 else 0.0
        loss = -diff if diff < 0.0 else 0.0
        if avg_gain is None:
            seed_gains.append(gain)
            seed_losses.append(loss)
            if len(seed_gains) == period:
                avg_gain = sum(seed_gains) / period
                avg_loss = sum(seed_losses) / period
                out[i] = _wilder_value(avg_gain, avg_loss)
        else:
            avg_gain = (avg_gain * (period - 1) + gain) / period
            avg_loss = (avg_loss * (period - 1) + loss) / period
            out[i] = _wilder_value(avg_gain, avg_loss)
    return out


def calc_rsi_wilder(closes, period=6):
    """Return the latest Wilder RMA RSI value, or None if insufficient/flat/invalid."""
    series = calc_rsi_series_wilder(closes, period=period)
    return series[-1] if series else None
