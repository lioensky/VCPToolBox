"""Pure-local A-share market breadth indicators (`gl_breadth.py`).

Uses exchange `pre_close`-chained adjustment ratios from `market_data/` via `kline_archive`,
making all MA20/MA60 breadth and equal-weight return calculations completely immune to
Tushare's 2026-11-23 `adj_factor` restatement cliff. Zero network access.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import tempfile

import kline_archive
from gl_event_backtest import board_limit_pct

EX_RIGHT_ABS_TOL = 0.015
_BREADTH_MEM_CACHE: dict[tuple[str, str], dict] = {}
_BREADTH_MEM_MAX = 16
_BREADTH_CACHE_FILE = ".breadth_cache_v1.json"


def _fstat_sig(path: Path) -> list[int] | None:
    try:
        st = path.stat()
        return [st.st_size, st.st_mtime_ns]
    except OSError:
        return None


def _breadth_cache_key(md: Path, selected: list[str]) -> str:
    def _day_st(d: str) -> list:
        return [
            _fstat_sig(md / f"kline_daily_{d}.json"),
            _fstat_sig(md / "kline_archive_v1" / f"{d}.zip"),
        ]
    payload = {
        "v": 1,
        "first": selected[0],
        "target": selected[-1],
        "n": len(selected),
        "first_st": _day_st(selected[0]),
        "prev_st": _day_st(selected[-2]) if len(selected) >= 2 else None,
        "target_st": _day_st(selected[-1]),
        "hs300_st": _fstat_sig(md / "hs300_daily_cache.json"),
        "sw_st": _fstat_sig(md / "sw2021_members_cache.json"),
    }
    return json.dumps(payload, sort_keys=True, separators=(",", ":"))


def _store_mem_cache(mem_key: tuple[str, str], result: dict) -> None:
    _BREADTH_MEM_CACHE.pop(mem_key, None)
    _BREADTH_MEM_CACHE[mem_key] = dict(result)
    while len(_BREADTH_MEM_CACHE) > _BREADTH_MEM_MAX:
        _BREADTH_MEM_CACHE.pop(next(iter(_BREADTH_MEM_CACHE)))


def _is_valid_pos(val) -> bool:
    return type(val) in (int, float) and math.isfinite(val) and val > 0


def _is_valid_nonneg(val) -> bool:
    return type(val) in (int, float) and math.isfinite(val) and val >= 0


def _ex_ratio(prev_raw: float | None, cur_pre: float) -> float:
    if prev_raw is None or prev_raw <= 0 or cur_pre <= 0:
        return 1.0
    if abs(cur_pre - prev_raw) <= EX_RIGHT_ABS_TOL:
        return 1.0
    ratio = cur_pre / prev_raw
    return ratio if 0.2 < ratio < 5.0 else 1.0


def _load_hs300_return(md: Path, target_day: str) -> float | None:
    path = md / "hs300_daily_cache.json"
    if not path.exists():
        return None
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        fields = doc.get("fields", [])
        dt_i = fields.index("trade_date")
        pct_i = fields.index("pct_chg")
        for row in doc.get("items", []):
            if str(row[dt_i]) == target_day:
                val = row[pct_i]
                if type(val) in (int, float) and math.isfinite(val):
                    return round(float(val), 2)
    except Exception:
        return None
    return None


def _load_stock_to_l1(md: Path) -> dict[str, str]:
    path = md / "sw2021_members_cache.json"
    if not path.exists():
        return {}
    mapping: dict[str, str] = {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        fields = doc.get("fields", [])
        l1_i = fields.index("l1_code")
        ts_i = fields.index("ts_code")
        for row in doc.get("items", []):
            l1 = str(row[l1_i] or "").strip()
            ts = str(row[ts_i] or "").strip()
            if l1 and ts:
                mapping[ts] = l1
    except Exception:
        return {}
    return mapping


def _classify_breadth_regime(
    advance_ratio_pct: float | None,
    pct_above_ma20: float | None,
    hs300_ret: float | None,
    ew_ret: float | None,
    limit_down_ratio_pct: float | None,
) -> str:
    if advance_ratio_pct is None or pct_above_ma20 is None:
        return "unknown"
    ew_minus_hs = (ew_ret - hs300_ret) if (ew_ret is not None and hs300_ret is not None) else 0.0
    if (limit_down_ratio_pct is not None and limit_down_ratio_pct >= 1.5) or (
        advance_ratio_pct < 25.0 and pct_above_ma20 < 30.0
    ):
        return "systemic_weakness"
    if hs300_ret is not None and hs300_ret >= 0.3 and advance_ratio_pct < 40.0 and ew_minus_hs <= -0.5:
        return "index_led_narrow"
    if hs300_ret is not None and hs300_ret <= -0.3 and advance_ratio_pct >= 55.0 and ew_minus_hs >= 0.5:
        return "broad_bounce_weak_index"
    if advance_ratio_pct >= 60.0 and pct_above_ma20 >= 55.0:
        return "broad_strength"
    return "neutral"


def compute_market_breadth(
    plugin_dir: str | Path,
    *,
    as_of_day: str | None = None,
    lookback_days: int = 65,
) -> dict:
    """Compute local market breadth snapshot for `as_of_day` (default latest archive day)."""
    md = Path(plugin_dir) / "market_data"
    if not md.exists():
        return {"status": "unavailable", "reason": "market_data_dir_missing"}

    try:
        all_days = kline_archive.days(md)
    except Exception as exc:
        return {"status": "unavailable", "reason": f"archive_error:{type(exc).__name__}"}

    if as_of_day:
        cap = str(as_of_day).replace("-", "")
        all_days = [d for d in all_days if d <= cap]
    if len(all_days) < 21:
        return {"status": "unavailable", "reason": f"insufficient_archive_days:{len(all_days)}"}

    selected = all_days[-max(21, int(lookback_days)):]
    target_day = selected[-1]
    cache_path = md / _BREADTH_CACHE_FILE
    pending_target = (md / f".kline_pending_{target_day}.json").exists()
    cache_key = None if pending_target else _breadth_cache_key(md, selected)
    mem_key = (str(md.resolve()), cache_key) if cache_key is not None else None
    if mem_key is not None:
        hit = _BREADTH_MEM_CACHE.get(mem_key)
        if isinstance(hit, dict) and hit.get("status") == "ok":
            return dict(hit)
        try:
            if cache_path.is_file():
                cached_doc = json.loads(cache_path.read_text(encoding="utf-8"))
                if (isinstance(cached_doc, dict)
                        and cached_doc.get("key") == cache_key
                        and isinstance(cached_doc.get("result"), dict)
                        and cached_doc["result"].get("status") == "ok"):
                    _store_mem_cache(mem_key, cached_doc["result"])
                    return dict(cached_doc["result"])
        except (OSError, ValueError, TypeError):
            pass

    last_raw: dict[str, float] = {}
    cum_adj: dict[str, float] = {}
    adj_closes: dict[str, list[float]] = {}

    last_day_doc = None
    for day in selected:
        try:
            doc = kline_archive.read(md, day, "daily")
        except Exception:
            doc = None
        if not isinstance(doc, dict):
            if day == target_day:
                return {"status": "unavailable", "reason": f"missing_target_snapshot:{target_day}"}
            continue
        fields = doc.get("fields", [])
        items = doc.get("items", [])
        if not {"ts_code", "close", "pre_close", "vol"}.issubset(fields):
            if day == target_day:
                return {"status": "unavailable", "reason": "invalid_target_schema"}
            continue
        ts_i = fields.index("ts_code")
        c_i = fields.index("close")
        p_i = fields.index("pre_close")
        v_i = fields.index("vol")

        for row in items:
            if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                continue
            code = row[ts_i]
            cl, pc, vol = row[c_i], row[p_i], row[v_i]
            if not (_is_valid_pos(cl) and _is_valid_pos(pc) and _is_valid_nonneg(vol)):
                continue
            if vol <= 0:
                continue
            ratio = _ex_ratio(last_raw.get(code), float(pc))
            cf = cum_adj.get(code, 1.0)
            if ratio != 1.0:
                cf = cf / ratio
            cum_adj[code] = cf
            last_raw[code] = float(cl)
            ac = adj_closes.setdefault(code, [])
            ac.append(float(cl) * cf)
            if len(ac) > 62:
                del ac[:-62]

        if day == target_day:
            last_day_doc = doc

    if last_day_doc is None:
        return {"status": "unavailable", "reason": f"missing_target_snapshot:{target_day}"}

    stock_to_l1 = _load_stock_to_l1(md)
    fields = last_day_doc["fields"]
    ts_i = fields.index("ts_code")
    c_i = fields.index("close")
    p_i = fields.index("pre_close")
    v_i = fields.index("vol")

    adv = dec = flat = 0
    lim_up = lim_dn = 0
    ma20_elig = ma20_above = 0
    ma60_elig = ma60_above = 0
    ew_rets: list[float] = []
    sec_sums: dict[str, float] = {}
    sec_cnts: dict[str, int] = {}

    for row in last_day_doc["items"]:
        if not isinstance(row, (list, tuple)) or len(row) != len(fields):
            continue
        code = row[ts_i]
        cl, pc, vol = row[c_i], row[p_i], row[v_i]
        if not (_is_valid_pos(cl) and _is_valid_pos(pc) and _is_valid_nonneg(vol)) or vol <= 0:
            continue
        cl_f, pc_f = float(cl), float(pc)
        ret = (cl_f / pc_f) - 1.0
        if ret > 1e-6:
            adv += 1
        elif ret < -1e-6:
            dec += 1
        else:
            flat += 1

        if -0.35 <= ret <= 0.35:
            ew_rets.append(ret)
            l1 = stock_to_l1.get(code)
            if l1:
                sec_sums[l1] = sec_sums.get(l1, 0.0) + ret
                sec_cnts[l1] = sec_cnts.get(l1, 0) + 1

        lim = board_limit_pct(code)
        up_px = round(pc_f * (1.0 + lim), 2)
        dn_px = round(pc_f * (1.0 - lim), 2)
        if cl_f >= up_px - 0.005:
            lim_up += 1
        if cl_f <= dn_px + 0.005:
            lim_dn += 1

        ac = adj_closes.get(code, [])
        if len(ac) >= 20:
            ma20_elig += 1
            if ac[-1] > sum(ac[-20:]) / 20.0:
                ma20_above += 1
        if len(ac) >= 60:
            ma60_elig += 1
            if ac[-1] > sum(ac[-60:]) / 60.0:
                ma60_above += 1

    sample_n = adv + dec + flat
    if sample_n == 0:
        return {"status": "unavailable", "reason": "zero_active_stocks"}

    adv_ratio = round(adv / sample_n * 100.0, 2)
    pct_ma20 = round(ma20_above / ma20_elig * 100.0, 2) if ma20_elig else None
    pct_ma60 = round(ma60_above / ma60_elig * 100.0, 2) if ma60_elig else None
    ew_ret_pct = round(sum(ew_rets) / len(ew_rets) * 100.0, 2) if ew_rets else None
    hs_ret_pct = _load_hs300_return(md, target_day)
    ew_minus_hs = (
        round(ew_ret_pct - hs_ret_pct, 2)
        if (ew_ret_pct is not None and hs_ret_pct is not None)
        else None
    )
    lim_dn_ratio = round(lim_dn / sample_n * 100.0, 2)
    sec_total = len(sec_cnts)
    sec_up = sum(1 for k, cnt in sec_cnts.items() if cnt > 0 and (sec_sums[k] / cnt) > 0)
    sec_diff = round(sec_up / sec_total * 100.0, 2) if sec_total else None

    regime = _classify_breadth_regime(adv_ratio, pct_ma20, hs_ret_pct, ew_ret_pct, lim_dn_ratio)

    result = {
        "status": "ok",
        "as_of_date": target_day,
        "source": "local_kline_archive_pre_close_chained",
        "sample_stocks": sample_n,
        "advance_count": adv,
        "decline_count": dec,
        "flat_count": flat,
        "advance_ratio_pct": adv_ratio,
        "pct_above_ma20": pct_ma20,
        "pct_above_ma60": pct_ma60,
        "ma20_eligible": ma20_elig,
        "ma60_eligible": ma60_elig,
        "equal_weight_return_pct": ew_ret_pct,
        "hs300_return_pct": hs_ret_pct,
        "ew_minus_hs300_pp": ew_minus_hs,
        "limit_up_count": lim_up,
        "limit_down_count": lim_dn,
        "limit_down_ratio_pct": lim_dn_ratio,
        "sector_up_count": sec_up,
        "sector_total_count": sec_total,
        "sector_diffusion_pct": sec_diff,
        "breadth_regime": regime,
    }
    if mem_key is not None and cache_key is not None:
        _store_mem_cache(mem_key, result)
        try:
            fd, tmp_name = tempfile.mkstemp(dir=md, prefix=".breadth_cache_", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump({"key": cache_key, "result": result}, fh, ensure_ascii=False, separators=(",", ":"))
                os.replace(tmp_name, cache_path)
            except BaseException:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                raise
        except OSError:
            pass
    return result
