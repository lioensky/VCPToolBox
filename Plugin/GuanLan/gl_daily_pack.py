# -*- coding: utf-8 -*-
"""GuanLan Batch 11: Read-only daily fact packager (`gl_daily_pack.py`).

Pure-plugin, zero private host dependency, zero write side effects.
Consolidates completed-session / current-day deterministic research facts into
one compact JSON payload (`guanlan.daily_pack.v1`) so daily-report agents (on
both personal and vanilla VCP / small-context 64K-128K setups) only need:
  1. `daily_brief` (exact ledger valuation & reconciliation)
  2. `daily_pack`  (market + breadth + rotation + dual-track pools + event flags
                    + real/paper risk cards + pending counts)
before doing targeted announcement searches and independent judgment.

Every section degrades independently on fresh installs (no ledgers, no
`market_data/`, no SQLite research archive, no `TUSHARE_TOKEN`) and never
substitutes cost as price or stale archive as live quote.
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

_CHINA = timezone(timedelta(hours=8))
_SCHEMA = "guanlan.daily_pack.v1"
_DATE8_RE = re.compile(r"^[0-9]{8}$")
_DATE10_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
_SYM6_RE = re.compile(r"([0-9]{6})")


def _norm_sym(raw) -> str | None:
    if raw is None:
        return None
    m = _SYM6_RE.search(str(raw).strip())
    return m.group(1) if m else None


def _norm_date(raw) -> tuple[str, str]:
    """Return (YYYY-MM-DD, YYYYMMDD); falls back to Beijing today."""
    if isinstance(raw, str):
        s = raw.strip()
        if _DATE10_RE.fullmatch(s):
            try:
                d = datetime.strptime(s, "%Y-%m-%d").date()
                return d.isoformat(), d.strftime("%Y%m%d")
            except ValueError:
                pass
        if _DATE8_RE.fullmatch(s):
            try:
                d = datetime.strptime(s, "%Y%m%d").date()
                return d.isoformat(), d.strftime("%Y%m%d")
            except ValueError:
                pass
    today = datetime.now(_CHINA).date()
    return today.isoformat(), today.strftime("%Y%m%d")


def _finite(val) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val)


def _r2(val):
    return round(float(val), 2) if _finite(val) else None


def _read_json_safe(path: Path):
    if not path.is_file():
        return None, "missing"
    try:
        return json.loads(path.read_text(encoding="utf-8")), "ok"
    except (OSError, ValueError, TypeError):
        return None, "unreadable"


def _latest_dated_json(md: Path, prefix: str, max_date8: str) -> Path | None:
    if not md.is_dir():
        return None
    exact = md / f"{prefix}{max_date8}.json"
    if exact.is_file():
        return exact
    cands = []
    for f in md.glob(f"{prefix}*.json"):
        if not f.is_file():
            continue
        tail = f.stem.split("_")[-1]
        if _DATE8_RE.fullmatch(tail) and tail <= max_date8:
            cands.append((tail, f))
    if not cands:
        return None
    cands.sort(key=lambda pair: pair[0])
    return cands[-1][1]


def _clamp_int(val, default: int, lo: int, hi: int) -> int:
    if isinstance(val, bool):
        return default
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def _bool_param(params: dict, key: str, default: bool) -> bool:
    if key not in params:
        return default
    v = params[key]
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        return v.strip().lower() in ("1", "true", "yes", "on")
    return bool(v)


def _compact_index_realtime(raw) -> dict:
    if not isinstance(raw, dict):
        return {"status": "unavailable", "reason": "empty_response"}
    status = raw.get("status")
    indices_in = raw.get("indices")
    items = []
    if isinstance(indices_in, list):
        for it in indices_in:
            if not isinstance(it, dict):
                continue
            items.append({
                "code": it.get("code") or it.get("symbol"),
                "name": it.get("name"),
                "price": it.get("price") if _finite(it.get("price")) else it.get("close"),
                "change_pct": it.get("change_pct") if _finite(it.get("change_pct")) else it.get("pct_chg"),
                "source_time": it.get("source_time") or it.get("time"),
                "is_today": it.get("is_today"),
            })
    elif isinstance(indices_in, dict):
        for code, it in indices_in.items():
            if not isinstance(it, dict):
                continue
            items.append({
                "code": code,
                "name": it.get("name"),
                "price": it.get("price") if _finite(it.get("price")) else it.get("close"),
                "change_pct": it.get("change_pct") if _finite(it.get("change_pct")) else it.get("pct_chg"),
                "source_time": it.get("source_time") or it.get("time"),
                "is_today": it.get("is_today"),
            })
    if not items and raw.get("error"):
        return {"status": "unavailable", "reason": str(raw.get("error"))[:120]}
    return {
        "status": status or ("ok" if items else "unavailable"),
        "source": raw.get("source"),
        "all_today": raw.get("all_today"),
        "stale_warning": raw.get("stale_warning"),
        "items": items[:6],
    }


def _compact_breadth(raw, target_date8: str | None = None) -> dict | None:
    if not isinstance(raw, dict):
        return None
    if raw.get("status") != "ok":
        return {"status": raw.get("status") or "unavailable", "reason": raw.get("reason")}
    keys = (
        "status", "as_of_date", "trade_date", "source", "sample_stocks",
        "advance_count", "decline_count", "flat_count",
        "advance_ratio_pct", "advance_pct", "pct_above_ma20", "pct_above_ma60",
        "equal_weight_return_pct", "equal_weight_ret_pct",
        "hs300_return_pct", "hs300_ret_pct", "ew_minus_hs300_pp",
        "limit_up_count", "limit_down_count", "limit_down_ratio_pct",
        "sector_up_count", "sector_advance_count", "sector_total_count",
        "sector_diffusion_pct", "breadth_regime", "adjustment",
    )
    out = {k: raw.get(k) for k in keys if k in raw}
    as_of = raw.get("as_of_date") or raw.get("trade_date")
    if as_of is not None:
        out["as_of_date"] = str(as_of)
    if target_date8 and as_of is not None:
        as_of_norm = str(as_of).replace("-", "")
        target_norm = str(target_date8).replace("-", "")
        if as_of_norm != target_norm:
            out["is_target_date"] = False
            out["stale"] = True
            out["status"] = "stale_archive"
            out["stale_reason"] = f"archive_as_of_{as_of_norm}_behind_{target_norm}"
        else:
            out["is_target_date"] = True
            out["stale"] = False
    return out


def _compact_rotation(raw) -> dict:
    if not isinstance(raw, dict):
        return {"status": "unavailable", "reason": "empty_response"}
    if raw.get("error") and not raw.get("mode"):
        return {"status": "unavailable", "reason": str(raw.get("error"))[:120]}
    mode = raw.get("mode") or "unknown"
    out = {
        "status": "ok" if mode != "unavailable" else "unavailable",
        "mode": mode,
        "source_mode": raw.get("source_mode") or raw.get("source"),
        "data_source": raw.get("data_source"),
        "data_as_of": raw.get("data_as_of"),
        "calendar_verified": raw.get("calendar_verified"),
        "coverage_complete": raw.get("coverage_complete"),
        "eligible_for_exemption": raw.get("eligible_for_exemption"),
    }
    if isinstance(raw.get("basis_dates"), dict):
        out["basis_dates"] = raw["basis_dates"]

    def _pick_metric(row, keys):
        for k in keys:
            if _finite(row.get(k)):
                return row.get(k)
        return None

    def _slim_sector(row, keys):
        if not isinstance(row, dict):
            return None
        val = _pick_metric(row, keys)
        if val is None:
            val = row.get("change_pct")
        item = {
            "name": row.get("name") or row.get("industry") or row.get("sector"),
            "pct": _r2(val),
        }
        if row.get("momentum") is not None:
            item["momentum"] = row.get("momentum")
        return item

    all_sec = raw.get("all_sectors")
    if isinstance(all_sec, list) and all_sec:
        for period, keys in (("5d", ("pct_5d", "ret_5d")), ("20d", ("pct_20d", "ret_20d"))):
            scored = [
                (float(_pick_metric(r, keys)), r)
                for r in all_sec
                if isinstance(r, dict) and _pick_metric(r, keys) is not None
            ]
            if scored:
                scored.sort(key=lambda pair: pair[0], reverse=True)
                out[f"top5_{period}"] = [_slim_sector(r, keys) for _v, r in scored[:5]]
                out[f"bottom5_{period}"] = [_slim_sector(r, keys) for _v, r in reversed(scored[-5:])]
        return out

    # Support legacy top/bottom lists or partial_rotation
    for k in ("top5_5d", "bot5_5d", "top5", "top_5", "bottom5", "bottom_5", "top_sectors", "bottom_sectors"):
        if isinstance(raw.get(k), list):
            out[k] = raw[k][:5]
    if isinstance(raw.get("period_coverage"), dict):
        out["period_coverage"] = raw["period_coverage"]
    return out


def _compact_market_section(
    root: Path,
    *,
    include_market: bool,
    include_rotation: bool,
    offline: bool,
    host,
    degraded: list[str],
    target_date8: str | None = None,
) -> tuple[dict, str]:
    if not include_market:
        return {"status": "skipped"}, "skipped"

    market: dict = {
        "index_realtime": None,
        "regime": None,
        "breadth": None,
        "temperature": None,
        "rotation": None,
        "timings_ms": {},
    }
    ok_parts = 0
    total_parts = 3 + (1 if include_rotation else 0)

    def _run_timed(fn):
        t0 = time.monotonic()
        try:
            res = fn()
            return res, None, round((time.monotonic() - t0) * 1000.0, 1)
        except Exception as exc:
            return None, type(exc).__name__, round((time.monotonic() - t0) * 1000.0, 1)

    if not offline and host is not None:
        from concurrent.futures import ThreadPoolExecutor

        tasks: dict[str, object] = {}
        if hasattr(host, "index_realtime"):
            tasks["index_realtime"] = host.index_realtime
        if hasattr(host, "market_check"):
            tasks["market_check"] = host.market_check
        if hasattr(host, "market_temperature"):
            tasks["market_temperature"] = host.market_temperature
        if include_rotation and hasattr(host, "sector_rotation"):
            tasks["sector_rotation"] = host.sector_rotation

        results: dict[str, tuple] = {}
        if tasks:
            with ThreadPoolExecutor(max_workers=min(4, len(tasks))) as pool:
                futs = {name: pool.submit(_run_timed, fn) for name, fn in tasks.items()}
                for name, fut in futs.items():
                    results[name] = fut.result()

        # 1. index_realtime
        if "index_realtime" in results:
            raw_v, err_n, ms = results["index_realtime"]
            market["timings_ms"]["index_realtime"] = ms
            if err_n is not None:
                market["index_realtime"] = {"status": "unavailable", "reason": err_n}
                degraded.append("market.index_realtime")
            else:
                idx_res = _compact_index_realtime(raw_v)
                market["index_realtime"] = idx_res
                if idx_res.get("status") in ("ok", "partial"):
                    ok_parts += 1
                else:
                    degraded.append("market.index_realtime")
        else:
            market["index_realtime"] = {"status": "unavailable", "reason": "no_host_index_realtime"}
            degraded.append("market.index_realtime")

        # 2. market_check (includes breadth if available)
        if "market_check" in results:
            mc, err_n, ms = results["market_check"]
            market["timings_ms"]["market_check"] = ms
            if err_n is not None:
                market["regime"] = {"status": "unavailable", "reason": err_n}
                degraded.append("market.regime")
            elif isinstance(mc, dict) and not mc.get("error"):
                market["regime"] = {
                    "status": "ok",
                    "trend": mc.get("trend"),
                    "risk_factor": mc.get("risk_factor"),
                    "date": mc.get("date") or mc.get("trade_date"),
                    "hs300_close": mc.get("close") or mc.get("hs300_close"),
                    "action": mc.get("action"),
                }
                cb = _compact_breadth(mc.get("market_breadth"), target_date8=target_date8)
                market["breadth"] = cb
                if isinstance(cb, dict) and cb.get("status") == "stale_archive":
                    degraded.append("market.breadth_stale")
                ok_parts += 1
            else:
                market["regime"] = {
                    "status": "unavailable",
                    "reason": str((mc or {}).get("error") or "market_check_failed")[:120],
                }
                degraded.append("market.regime")
        else:
            market["regime"] = {"status": "unavailable", "reason": "no_host_market_check"}
            degraded.append("market.regime")

        # 3. market_temperature
        if "market_temperature" in results:
            mt, err_n, ms = results["market_temperature"]
            market["timings_ms"]["market_temperature"] = ms
            if err_n is not None:
                market["temperature"] = {"status": "unavailable", "reason": err_n}
                degraded.append("market.temperature")
            elif isinstance(mt, dict) and not mt.get("error"):
                market["temperature"] = {
                    "status": mt.get("status") or "ok",
                    "date": mt.get("date"),
                    "mode": mt.get("mode"),
                    "score": mt.get("score") if mt.get("score") is not None else mt.get("temperature"),
                    "label": mt.get("label") or mt.get("level"),
                    "advance": mt.get("advance"),
                    "decline": mt.get("decline"),
                    "limit_up": mt.get("limit_up"),
                    "limit_down": mt.get("limit_down"),
                }
                ok_parts += 1
            else:
                market["temperature"] = {
                    "status": "unavailable",
                    "reason": str((mt or {}).get("error") or "temperature_unavailable")[:120],
                }
                degraded.append("market.temperature")
        else:
            market["temperature"] = {"status": "unavailable", "reason": "no_host_temperature"}
            degraded.append("market.temperature")

        # 4. sector_rotation
        if include_rotation:
            if "sector_rotation" in results:
                rot_raw, err_n, ms = results["sector_rotation"]
                market["timings_ms"]["sector_rotation"] = ms
                if err_n is not None:
                    market["rotation"] = {"status": "unavailable", "reason": err_n}
                    degraded.append("market.rotation")
                else:
                    rot = _compact_rotation(rot_raw)
                    market["rotation"] = rot
                    if rot.get("status") == "ok":
                        ok_parts += 1
                    else:
                        degraded.append("market.rotation")
            else:
                market["rotation"] = {"status": "unavailable", "reason": "no_host_rotation"}
                degraded.append("market.rotation")
    else:
        market["index_realtime"] = {"status": "offline_skipped"}
        market["regime"] = {"status": "offline_skipped"}
        market["temperature"] = {"status": "offline_skipped"}
        if include_rotation:
            market["rotation"] = {"status": "offline_skipped"}

    # Pure-local breadth fallback when offline or regime breadth missing
    if market.get("breadth") is None and (root / "market_data").is_dir():
        try:
            import gl_breadth
            b = gl_breadth.compute_market_breadth(root, as_of_day=target_date8)
            cb = _compact_breadth(b, target_date8=target_date8)
            if cb is not None:
                market["breadth"] = cb
                if cb.get("status") == "ok":
                    ok_parts += 1
                elif cb.get("status") == "stale_archive":
                    degraded.append("market.breadth_stale")
        except Exception:
            market["breadth"] = {"status": "unavailable", "reason": "local_breadth_failed"}
    elif market.get("breadth") is None:
        market["breadth"] = {"status": "unavailable", "reason": "no_local_market_data"}

    if offline:
        b_ok = isinstance(market.get("breadth"), dict) and market["breadth"].get("status") == "ok"
        status = "degraded" if b_ok else "unavailable"
        if not b_ok:
            degraded.append("market.offline_no_local_data")
    elif ok_parts == total_parts:
        status = "ok"
    elif ok_parts > 0:
        status = "degraded"
    else:
        status = "unavailable"
    market["status"] = status
    return market, status


def _compact_final_item(it: dict) -> dict:
    out = {
        "code": str(it.get("code") or it.get("ts_code") or "")[:6],
        "name": it.get("name"),
        "industry": it.get("industry"),
    }
    extras = {
        "close": it.get("close"),
        "rsi6": it.get("rsi6"),
        "pe": it.get("pe") if it.get("pe") is not None else it.get("pe_ttm"),
        "pb": it.get("pb"),
        "roe": it.get("roe"),
    }
    for k, v in extras.items():
        if v is not None:
            out[k] = v
    return out


def _compact_left_item(row: dict) -> dict:
    m = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
    return {
        "code": str(row.get("code") or row.get("ts_code") or "")[:6],
        "name": row.get("name"),
        "industry": row.get("industry"),
        "entry_mode": row.get("entry_mode"),
        "close": m.get("close"),
        "mv_yi": m.get("mv_yi"),
        "pe_ttm": m.get("pe_ttm"),
        "pb": m.get("pb"),
        "rsi6": m.get("rsi6"),
        "bias20": m.get("bias20"),
        "pe_pct_3y": m.get("pe_pct_3y"),
        "pb_pct_3y": m.get("pb_pct_3y"),
    }


def _compact_pools_section(
    root: Path,
    target_date8: str,
    *,
    include_pools: bool,
    max_pool_items: int,
    extra_symbols: list[str],
    degraded: list[str],
) -> tuple[dict, str, dict]:
    if not include_pools:
        return {"status": "skipped"}, "skipped", {}

    md = root / "market_data"
    all_syms: list[str] = list(extra_symbols)

    # 1. Trend final pool
    fp_file = _latest_dated_json(md, "final_pool_", target_date8)
    if fp_file is None:
        final_pool = {
            "status": "not_built_yet",
            "hint": "尚未生成本地漏斗终池；可先运行 funnel_daily 或直接对关注标的调用 stock_screen / oversold_screen",
            "count": 0,
            "items": [],
        }
    else:
        doc, state = _read_json_safe(fp_file)
        if state != "ok" or not isinstance(doc, dict):
            final_pool = {"status": "unreadable", "file": fp_file.name, "count": 0, "items": []}
            degraded.append("pools.final_pool")
        else:
            meta = doc.get("_meta") if isinstance(doc.get("_meta"), dict) else {}
            raw_items = [it for it in (doc.get("items") or []) if isinstance(it, dict)]
            td = str(meta.get("trade_date") or fp_file.stem.split("_")[-1])
            policy = meta.get("financial_policy") or "legacy-invalidated"
            for it in raw_items:
                c = _norm_sym(it.get("code") or it.get("ts_code"))
                if c:
                    all_syms.append(c)
            final_pool = {
                "status": "ok",
                "file": fp_file.name,
                "trade_date": td,
                "is_target_date": td == target_date8,
                "financial_policy": policy,
                "usable_for_selection": policy == "cashflow-v2",
                "count": len(raw_items),
                "truncated": len(raw_items) > max_pool_items,
                "funnel_meta": {
                    k: meta.get(k) for k in ("l1", "l2", "fina_pool", "final", "fina_source")
                },
                "items": [_compact_final_item(it) for it in raw_items[:max_pool_items]],
            }

    # 2. Left-side dual-track pool
    lp_file = _latest_dated_json(md, "left_pool_", target_date8)
    if lp_file is None:
        left_pool = {
            "status": "not_built_yet",
            "hint": "尚未生成本地左侧双轨池；运行 funnel_daily 会自动产出，也可直接调用 oversold_screen",
            "short_rebound_count": 0,
            "quality_mispriced_count": 0,
            "short_rebound": [],
            "quality_mispriced": [],
        }
    else:
        doc, state = _read_json_safe(lp_file)
        if state != "ok" or not isinstance(doc, dict):
            left_pool = {
                "status": "unreadable",
                "file": lp_file.name,
                "short_rebound_count": 0,
                "quality_mispriced_count": 0,
                "short_rebound": [],
                "quality_mispriced": [],
            }
            degraded.append("pools.left_pool")
        else:
            meta = doc.get("_meta") if isinstance(doc.get("_meta"), dict) else {}
            sr = [r for r in (doc.get("short_rebound") or []) if isinstance(r, dict)]
            qm = [r for r in (doc.get("quality_mispriced") or []) if isinstance(r, dict)]
            td = str(meta.get("trade_date") or lp_file.stem.split("_")[-1])
            for r in sr + qm:
                c = _norm_sym(r.get("code") or r.get("ts_code"))
                if c:
                    all_syms.append(c)
            left_pool = {
                "status": "ok",
                "file": lp_file.name,
                "trade_date": td,
                "is_target_date": td == target_date8,
                "valuation_basis": meta.get("valuation_basis"),
                "short_rebound_count": len(sr),
                "quality_mispriced_count": len(qm),
                "short_rebound": [_compact_left_item(r) for r in sr[:max_pool_items]],
                "quality_mispriced": [_compact_left_item(r) for r in qm[:max_pool_items]],
            }

    # 3. Event risk flags (unlock + negative earnings forecast, badge only)
    event_flags = {
        "status": "empty",
        "flagged_count": 0,
        "unlock_source": None,
        "earnings_source": None,
        "flags": {},
    }
    if md.is_dir() and all_syms:
        try:
            import gl_event_flags
            ef = gl_event_flags.annotate_pool_events(
                sorted(set(all_syms)), md, as_of_date=target_date8
            )
            if isinstance(ef, dict):
                event_flags = {
                    "status": ef.get("status", "ok"),
                    "as_of_date": ef.get("as_of_date"),
                    "unlock_source": ef.get("unlock_source"),
                    "earnings_source": ef.get("earnings_source"),
                    "flagged_count": ef.get("flagged_count", 0),
                    "flags": ef.get("flags") or {},
                }
        except Exception as exc:
            event_flags["status"] = "unavailable"
            event_flags["reason"] = type(exc).__name__
            degraded.append("pools.event_flags")

    states = (final_pool["status"], left_pool["status"])
    if "ok" in states:
        status = "ok"
    elif states == ("not_built_yet", "not_built_yet"):
        status = "not_built_yet"
    elif "unreadable" in states:
        status = "degraded"
    else:
        status = "empty"

    return {
        "status": status,
        "final_pool": final_pool,
        "left_pool": left_pool,
        "event_flags": event_flags,
    }, status, event_flags.get("flags") or {}


def _read_exit_plans_latest(root: Path, filename: str) -> dict[str, dict]:
    path = root / filename
    if not path.is_file():
        return {}
    out: dict[str, dict] = {}
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if not s:
                continue
            row = json.loads(s)
            if not isinstance(row, dict):
                continue
            pid = row.get("position_id")
            if not isinstance(pid, str) or not pid:
                continue
            prev = out.get(pid)
            ver = row.get("version") if isinstance(row.get("version"), int) else -1
            prev_ver = prev.get("version") if (prev and isinstance(prev.get("version"), int)) else -2
            if ver >= prev_ver:
                out[pid] = {
                    "version": row.get("version"),
                    "hard_stop": row.get("hard_stop"),
                    "confirmation": row.get("confirmation"),
                    "target": row.get("target"),
                    "target_action": row.get("target_action"),
                    "structure_price": row.get("structure_price"),
                    "catalyst_review_date": row.get("catalyst_review_date"),
                    "state": row.get("state"),
                    "effective_at": row.get("effective_at"),
                }
    except (OSError, ValueError, TypeError):
        return {}
    return out


def _read_latest_reviews(root: Path) -> dict[str, dict]:
    data, state = _read_json_safe(root / "real_booking_followup_state.json")
    if state != "ok" or not isinstance(data, dict):
        return {}
    latest: dict[str, dict] = {}
    for val in data.values():
        if not isinstance(val, dict):
            continue
        wk = val.get("work_key")
        if not isinstance(wk, list) or len(wk) < 4:
            continue
        pid = wk[2]
        if not isinstance(pid, str) or not pid:
            continue
        ts = str(val.get("assessed_at") or val.get("finished_at") or val.get("claimed_at") or "")
        prev = latest.get(pid)
        if prev is not None and ts <= prev.get("_ts", ""):
            continue
        assessment = val.get("assessment") if isinstance(val.get("assessment"), dict) else {}
        latest[pid] = {
            "_ts": ts,
            "work_kind": wk[3],
            "status": val.get("status"),
            "verdict": assessment.get("verdict"),
            "reason": val.get("reason"),
            "assessed_at": val.get("assessed_at"),
        }
    for v in latest.values():
        v.pop("_ts", None)
    return latest


def _read_local_latest_closes(root: Path, symbols: list[str], target_date8: str) -> tuple[dict[str, dict], str | None]:
    md = root / "market_data"
    if not md.is_dir() or not symbols:
        return {}, None
    daily_file = _latest_dated_json(md, "kline_daily_", target_date8)
    if daily_file is None:
        return {}, None
    doc, state = _read_json_safe(daily_file)
    if state != "ok" or not isinstance(doc, dict):
        return {}, None
    fields = doc.get("fields") or []
    items = doc.get("items") or []
    if "ts_code" not in fields or "close" not in fields:
        return {}, None
    idx = {k: i for i, k in enumerate(fields)}
    wanted = set(symbols)
    quotes: dict[str, dict] = {}
    tdate = daily_file.stem.split("_")[-1]
    for row in items:
        if not isinstance(row, (list, tuple)) or len(row) != len(fields):
            continue
        sym = _norm_sym(row[idx["ts_code"]])
        if sym not in wanted:
            continue
        px = row[idx["close"]]
        if _finite(px) and px > 0:
            quotes[sym] = {
                "price": float(px),
                "source": "local_kline_daily",
                "as_of": tdate,
            }
    return quotes, tdate


def _fetch_batch_quotes_safe(root: Path, symbols: list[str], target_date8: str, *, offline: bool, host) -> dict[str, dict]:
    if not symbols:
        return {}
    quotes: dict[str, dict] = {}
    if not offline and host is not None and hasattr(host, "_sina_batch_quotes"):
        try:
            raw = host._sina_batch_quotes(symbols)
            if isinstance(raw, list):
                for row in raw:
                    if not isinstance(row, dict):
                        continue
                    sym = _norm_sym(row.get("代码") or row.get("symbol") or row.get("code"))
                    px = row.get("最新价") if _finite(row.get("最新价")) else row.get("price")
                    if sym and _finite(px) and px > 0:
                        quotes[sym] = {
                            "price": float(px),
                            "change_pct": row.get("涨跌幅") if _finite(row.get("涨跌幅")) else None,
                            "source": "sina_batch_quotes",
                            "as_of": row.get("时间") or row.get("date") or target_date8,
                        }
        except Exception:
            pass
    missing = [s for s in symbols if s not in quotes]
    if missing:
        local_q, _ = _read_local_latest_closes(root, missing, target_date8)
        quotes.update(local_q)
    return quotes


def _build_holding_card(
    row: dict,
    *,
    domain: str,
    quotes: dict[str, dict],
    flags_map: dict,
    exit_plans: dict[str, dict],
    latest_reviews: dict[str, dict],
    catalyst_summary: dict | None = None,
    lifecycle_digest: dict | None = None,
) -> dict:
    sym = _norm_sym(row.get("symbol")) or str(row.get("symbol") or "")
    pid = row.get("position_id")
    cost = float(row["cost"]) if _finite(row.get("cost")) and row["cost"] > 0 else None
    shares = int(row["shares"]) if isinstance(row.get("shares"), (int, float)) and not isinstance(row.get("shares"), bool) else 0
    stop = float(row["stop_loss"]) if _finite(row.get("stop_loss")) and row["stop_loss"] > 0 else None
    target = float(row["target"]) if _finite(row.get("target")) and row["target"] > 0 else None
    q = quotes.get(sym)
    price = q["price"] if q else None
    pnl_pct = _r2((price - cost) / cost * 100.0) if (price is not None and cost) else None
    dist_stop = _r2((price - stop) / price * 100.0) if (price is not None and stop is not None and price > 0) else None
    dist_target = _r2((target - price) / price * 100.0) if (price is not None and target is not None and price > 0) else None
    sym_flags = flags_map.get(sym) or []
    plan = exit_plans.get(pid) if pid else None
    rev = latest_reviews.get(pid) if pid else None

    triggers: list[str] = []
    if price is None:
        triggers.append("quote_missing")
    if stop is None:
        triggers.append("stop_loss_unset")
    if dist_stop is not None and dist_stop <= 3.0:
        triggers.append("near_or_below_stop")
    if dist_target is not None and dist_target <= 5.0:
        triggers.append("near_or_above_target")
    if pnl_pct is not None and pnl_pct <= -5.0:
        triggers.append("drawdown_gt_5pct")
    if sym_flags:
        triggers.append("event_risk_flagged")
    if isinstance(rev, dict) and rev.get("status") in ("evidence_ready", "needs_review"):
        triggers.append(f"followup_{rev.get('status')}")
    if isinstance(catalyst_summary, dict) and catalyst_summary.get("catalyst_due"):
        triggers.append("catalyst_review_due")
    if isinstance(lifecycle_digest, dict):
        if lifecycle_digest.get("open_events_count", 0) > 0:
            triggers.append("exit_review_open")
        if lifecycle_digest.get("assessment_review_due"):
            triggers.append("exit_assessment_due")

    card = {
        "symbol": sym,
        "name": row.get("name"),
        "position_id": pid,
        "shares": shares,
        "cost": _r2(cost),
        "price": _r2(price),
        "price_source": q["source"] if q else None,
        "price_as_of": q["as_of"] if q else None,
        "pnl_pct": pnl_pct,
        "stop_loss": _r2(stop),
        "target": _r2(target),
        "dist_to_stop_pct": dist_stop,
        "dist_to_target_pct": dist_target,
        "entry_mode": row.get("entry_mode"),
        "event_flags": sym_flags,
        "needs_deep_review": bool(triggers),
        "review_triggers": triggers,
    }
    if domain == "paper":
        card["group"] = row.get("group")
        card["intent"] = row.get("intent")
    if plan is not None:
        card["exit_plan"] = plan
    if rev is not None:
        card["latest_review"] = rev
    if isinstance(catalyst_summary, dict) and (
        catalyst_summary.get("catalyst_open_count")
        or catalyst_summary.get("catalyst_due")
        or catalyst_summary.get("verified_count")
    ):
        card["catalyst_review"] = {
            "catalyst_review_date": catalyst_summary.get("catalyst_review_date"),
            "catalyst_due": bool(catalyst_summary.get("catalyst_due")),
            "open_count": int(catalyst_summary.get("catalyst_open_count") or 0),
            "due_count": int(catalyst_summary.get("due_count") or 0),
        }
    if isinstance(lifecycle_digest, dict):
        card["lifecycle_digest"] = lifecycle_digest
    return card


def _load_active_positions(root: Path, filename: str) -> tuple[list[dict], str]:
    doc, state = _read_json_safe(root / filename)
    if state == "missing":
        return [], "empty"
    if state != "ok" or not isinstance(doc, dict) or not isinstance(doc.get("positions"), list):
        return [], "unreadable"
    active = [
        r for r in doc["positions"]
        if isinstance(r, dict) and r.get("status") == "active"
    ]
    return active, ("ok" if active else "empty")


def _compact_holdings_section(
    root: Path,
    target_date8: str,
    *,
    include_holdings: bool,
    offline: bool,
    host,
    degraded: list[str],
) -> tuple[dict, str, list[str]]:
    real_rows, real_state = _load_active_positions(root, "positions.json")
    paper_rows, paper_state = _load_active_positions(root, "paper_positions.json")
    active_syms = sorted({
        s for r in (real_rows + paper_rows)
        if (s := _norm_sym(r.get("symbol")))
    })
    if not include_holdings:
        return {"status": "skipped"}, "skipped", active_syms

    if real_state == "unreadable":
        degraded.append("holdings.real")
    if paper_state == "unreadable":
        degraded.append("holdings.paper")

    quotes = _fetch_batch_quotes_safe(root, active_syms, target_date8, offline=offline, host=host)
    real_plans = _read_exit_plans_latest(root, "real_exit_plans.jsonl")
    paper_plans = _read_exit_plans_latest(root, "paper_exit_plans.jsonl")
    latest_reviews = _read_latest_reviews(root)
    _as_of_iso = f"{target_date8[:4]}-{target_date8[4:6]}-{target_date8[6:8]}" if len(target_date8) == 8 else datetime.now(_CHINA).date().isoformat()
    try:
        from gl_catalyst_review import fold_catalyst_reviews as _fold_cat, summarize_position_catalysts as _sum_cat
        _cat_folded = _fold_cat(root)
    except ImportError:
        _cat_folded, _sum_cat = None, None
    def _cat_for(dom, row, plans_map):
        pid = row.get("position_id")
        plan = plans_map.get(pid) if pid else None
        plan_date = plan.get("catalyst_review_date") if isinstance(plan, dict) else None
        if _sum_cat is not None and pid:
            return _sum_cat(root, domain=dom, position_id=pid, plan_catalyst_date=plan_date, as_of_date=_as_of_iso, folded=_cat_folded)
        if plan_date:
            return {"catalyst_review_date": plan_date, "catalyst_due": plan_date <= _as_of_iso, "catalyst_open_count": 1, "due_count": 1 if plan_date <= _as_of_iso else 0, "verified_count": 0}
        return None

    # Event flags for holdings (pool section also annotates combined list later)
    h_flags: dict = {}
    if active_syms and (root / "market_data").is_dir():
        try:
            import gl_event_flags
            ef = gl_event_flags.annotate_pool_events(
                active_syms, root / "market_data", as_of_date=target_date8
            )
            h_flags = ef.get("flags") or {}
        except Exception:
            h_flags = {}

    try:
        from gl_exit_lifecycle import LEDGER_FILENAME as _EX_FILE, _derive_due_event as _ex_due, _reconstruct_ledger_state as _ex_state, _read_jsonl_safe as _ex_read
        _ex_rows, _ = _ex_read(root / _EX_FILE)
    except Exception:
        _ex_rows, _ex_state, _ex_due = [], None, None
    def _lc_for(dom, row):
        pid = row.get("position_id")
        sym = _norm_sym(row.get("symbol")) or ""
        if not pid or _ex_state is None:
            return None
        try:
            open_e, asms, _ = _ex_state(_ex_rows, dom, str(pid))
            latest_a = asms[-1] if asms else None
            due_ev = _ex_due(dom, sym, str(pid), latest_a, _as_of_iso) if _ex_due else None
            return {
                "position_id": str(pid),
                "open_events_count": len(open_e) + (1 if due_ev else 0),
                "latest_assessment_action": latest_a.get("action") if latest_a else None,
                "next_review_due": latest_a.get("next_review_due") if latest_a else None,
                "assessment_review_due": due_ev is not None,
                "repeated_rationale_warning": bool(latest_a and latest_a.get("repeated_rationale_warning")),
            }
        except Exception:
            return None
    real_cards = [
        _build_holding_card(
            r, domain="real", quotes=quotes, flags_map=h_flags,
            exit_plans=real_plans, latest_reviews=latest_reviews,
            catalyst_summary=_cat_for("real", r, real_plans),
            lifecycle_digest=_lc_for("real", r),
        )
        for r in real_rows
    ]
    paper_cards = [
        _build_holding_card(
            r, domain="paper", quotes=quotes, flags_map=h_flags,
            exit_plans=paper_plans, latest_reviews={},
            catalyst_summary=_cat_for("paper", r, paper_plans),
            lifecycle_digest=_lc_for("paper", r),
        )
        for r in paper_rows
    ]
    deep_syms = [c["symbol"] for c in real_cards if c["needs_deep_review"]]
    exit_review_due_items = [
        {
            "domain": "real",
            "symbol": c["symbol"],
            "position_id": (c.get("lifecycle_digest") or {}).get("position_id"),
            "open_events_count": (c.get("lifecycle_digest") or {}).get("open_events_count", 0),
            "next_review_due": (c.get("lifecycle_digest") or {}).get("next_review_due"),
            "assessment_review_due": bool((c.get("lifecycle_digest") or {}).get("assessment_review_due")),
        }
        for c in real_cards
        if isinstance(c.get("lifecycle_digest"), dict) and (
            c["lifecycle_digest"].get("open_events_count", 0) > 0
            or c["lifecycle_digest"].get("assessment_review_due")
        )
    ]
    if "unreadable" in (real_state, paper_state):
        status = "degraded"
    elif "ok" in (real_state, paper_state):
        status = "ok"
    else:
        status = "empty"

    return {
        "status": status,
        "real": {
            "status": real_state,
            "count": len(real_cards),
            "needs_deep_review_count": len(deep_syms),
            "needs_deep_review_symbols": deep_syms,
            "exit_review_due_count": len(exit_review_due_items),
            "exit_review_due_items": exit_review_due_items,
            "items": real_cards,
        },
        "paper": {
            "status": paper_state,
            "count": len(paper_cards),
            "items": paper_cards,
        },
    }, status, active_syms


def _compact_pending_section(
    root: Path,
    target_date10: str,
    *,
    include_pending: bool,
    host,
    degraded: list[str],
) -> tuple[dict, str]:
    if not include_pending:
        return {"status": "skipped"}, "skipped"

    # 1. Booking follow-up review queue
    bf_enabled = os.environ.get("GUANLAN_BOOKING_FOLLOWUP_ENABLED") == "1"
    if not bf_enabled:
        followup = {"status": "disabled", "count": 0, "items": []}
    elif not (root / "real_booking_followup_state.json").is_file():
        followup = {"status": "empty", "count": 0, "items": []}
    else:
        try:
            from booking_followup_store import list_review_work
            lock = getattr(host, "DATA_LOCK", None)
            if lock is None:
                from filelock import FileLock
                lock = FileLock(str(root / ".data.lock"))
            res = list_review_work(root, lock, now=time.time(), offset=0, limit=32)
            if isinstance(res, dict) and res.get("status") == "ok":
                slim_items = []
                for it in (res.get("items") or []):
                    if not isinstance(it, dict):
                        continue
                    if it.get("status") not in ("evidence_ready", "needs_review", "pending"):
                        continue
                    intent = it.get("intent") if isinstance(it.get("intent"), dict) else {}
                    slim_items.append({
                        "symbol": it.get("symbol"),
                        "work_kind": intent.get("work_kind"),
                        "event_id": intent.get("event_id"),
                        "position_id": intent.get("position_id"),
                        "status": it.get("status"),
                        "review_bucket": it.get("review_bucket"),
                        "reason": it.get("reason"),
                    })
                followup = {
                    "status": "ok",
                    "counts": res.get("counts"),
                    "review_classification": res.get("review_classification"),
                    "actionable_count": len(slim_items),
                    "items": slim_items[:20],
                }
            else:
                followup = {
                    "status": (res or {}).get("status") or "unavailable",
                    "reason": (res or {}).get("reason"),
                    "items": [],
                }
                degraded.append("pending.booking_followup")
        except Exception as exc:
            followup = {"status": "unavailable", "reason": type(exc).__name__, "items": []}
            degraded.append("pending.booking_followup")

    # 2. Blind evaluation ledger summary
    if not (root / "blind_eval_ledger.jsonl").is_file():
        blind_eval = {"status": "empty", "opportunities_total": 0, "daily_cap": 4}
    else:
        try:
            import gl_blind_eval as be
            events = be._read_events(root)
            by_op = be._index_events(events)
            now_dt = be._parse_iso_dt(be._now_iso())
            today_sealed = sum(
                1 for s in by_op.values()
                if isinstance(s.get("seal"), dict) and s["seal"].get("as_of_date") == target_date10
            )
            pending_judge = sum(1 for s in by_op.values() if s.get("I") is None)
            pending_judge_active = sum(
                1 for s in by_op.values()
                if isinstance(s.get("seal"), dict)
                and s["seal"].get("blind_status") == "BLIND_READY"
                and s.get("I") is None
                and now_dt <= be._parse_iso_dt(be._effective_deadline(s["seal"]))
            )
            expired_unjudged = sum(
                1 for s in by_op.values()
                if isinstance(s.get("seal"), dict)
                and s["seal"].get("blind_status") == "BLIND_READY"
                and s.get("I") is None
                and now_dt > be._parse_iso_dt(be._effective_deadline(s["seal"]))
            )
            pending_reveal = sum(
                1 for s in by_op.values() if s.get("I") is not None and s.get("H") is None
            )
            pending_reveal_active = sum(
                1 for s in by_op.values()
                if isinstance(s.get("seal"), dict)
                and s["seal"].get("blind_status") == "BLIND_READY"
                and s.get("I") is not None
                and s.get("H") is None
                and now_dt <= be._parse_iso_dt(be._effective_deadline(s["seal"]))
            )
            q_revealed = sum(1 for s in by_op.values() if s.get("q_reveal") is not None)
            contaminated = sum(
                1 for s in by_op.values()
                if isinstance(s.get("seal"), dict) and s["seal"].get("blind_status") != "BLIND_READY"
            )
            blind_eval = {
                "status": "ok",
                "opportunities_total": len(by_op),
                "today_sealed": today_sealed,
                "daily_cap": 4,
                "pending_judge": pending_judge,
                "pending_judge_active": pending_judge_active,
                "expired_unjudged": expired_unjudged,
                "pending_reveal": pending_reveal,
                "pending_reveal_active": pending_reveal_active,
                "q_revealed": q_revealed,
                "contaminated": contaminated,
            }
        except Exception as exc:
            blind_eval = {"status": "unavailable", "reason": type(exc).__name__}
            degraded.append("pending.blind_eval")

    # 3. Audit queue summary (only if ledger files exist)
    has_ledger = (root / "trades.json").is_file() or (root / "paper_trades.jsonl").is_file()
    if not has_ledger:
        audit_sum = {"status": "empty"}
    else:
        try:
            from decision_audit import audit_queue
            lock = getattr(host, "DATA_LOCK", None)
            if lock is None:
                from filelock import FileLock
                lock = FileLock(str(root / ".data.lock"))
            aq = audit_queue(root, lock, domain="all", unlinked_days=7)
            if isinstance(aq, dict):
                audit_sum = {"status": aq.get("status") or "ok"}
                if aq.get("domain") is not None:
                    audit_sum["domain"] = aq.get("domain")
                for k, v in aq.items():
                    if k in ("status", "domain"):
                        continue
                    if isinstance(v, int) and not isinstance(v, bool):
                        audit_sum[k] = v
                    elif isinstance(v, list):
                        audit_sum[f"{k}_count"] = len(v)
            else:
                audit_sum = {"status": "unavailable"}
        except Exception as exc:
            audit_sum = {"status": "unavailable", "reason": type(exc).__name__}
            degraded.append("pending.audit_queue")

    # 4. Watchlist compact list
    wl_doc, wl_state = _read_json_safe(root / "watchlist.json")
    if wl_state == "missing":
        watchlist = {"status": "empty", "count": 0, "items": []}
    elif wl_state != "ok" or not isinstance(wl_doc, dict):
        watchlist = {"status": "unreadable", "count": 0, "items": []}
        degraded.append("pending.watchlist")
    else:
        raw_wl = wl_doc.get("stocks") or wl_doc.get("watchlist") or wl_doc.get("items") or []
        slim_wl = []
        for it in raw_wl[:50]:
            if isinstance(it, dict):
                code = _norm_sym(it.get("code") or it.get("symbol"))
                if code:
                    slim_wl.append({"code": code, "name": it.get("name")})
            elif isinstance(it, str):
                code = _norm_sym(it)
                if code:
                    slim_wl.append({"code": code, "name": None})
        watchlist = {
            "status": "ok" if slim_wl else "empty",
            "count": len(raw_wl),
            "truncated": len(raw_wl) > 50,
            "items": slim_wl,
        }

    return {
        "status": "ok" if not any(x.startswith("pending.") for x in degraded) else "degraded",
        "booking_followup": followup,
        "blind_eval": blind_eval,
        "audit_queue": audit_sum,
        "watchlist": watchlist,
    }, ("ok" if not any(x.startswith("pending.") for x in degraded) else "degraded")


def build_daily_pack(plugin_dir: str | Path, params: dict | None = None, *, host=None) -> dict:
    """Assemble a compact, read-only daily research fact pack.

    Never writes files, never mutates ledgers, never requires private host
    patches, SQLite archives, or existing ledgers.
    """
    t0 = time.monotonic()
    root = Path(plugin_dir)
    p = params if isinstance(params, dict) else {}
    target_date10, target_date8 = _norm_date(p.get("report_date") or p.get("date"))
    include_market = _bool_param(p, "include_market", True)
    include_rotation = _bool_param(p, "include_rotation", True)
    include_pools = _bool_param(p, "include_pools", True)
    include_holdings = _bool_param(p, "include_holdings", True)
    include_pending = _bool_param(p, "include_pending", True)
    offline = _bool_param(p, "offline", False)
    max_pool_items = _clamp_int(p.get("max_pool_items"), 25, 1, 50)

    degraded: list[str] = []

    market, m_status = _compact_market_section(
        root,
        include_market=include_market,
        include_rotation=include_rotation,
        offline=offline,
        host=host,
        degraded=degraded,
        target_date8=target_date8,
    )
    holdings, h_status, active_syms = _compact_holdings_section(
        root,
        target_date8,
        include_holdings=include_holdings,
        offline=offline,
        host=host,
        degraded=degraded,
    )
    pools, p_status, _flags_map = _compact_pools_section(
        root,
        target_date8,
        include_pools=include_pools,
        max_pool_items=max_pool_items,
        extra_symbols=active_syms,
        degraded=degraded,
    )
    pending, q_status = _compact_pending_section(
        root,
        target_date10,
        include_pending=include_pending,
        host=host,
        degraded=degraded,
    )

    elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
    active_lessons = []
    calibration_self_check = None
    try:
        from gl_growth_archive import build_calibration_self_check, build_pending_self_reviews, recall_active_lessons
        _trend = ((market.get("market_check") or {}).get("trend")
                  if isinstance(market, dict) else None)
        for _l in recall_active_lessons(root, symbols=active_syms, market_trend=_trend, limit=3):
            active_lessons.append({
                "id": _l.get("id"),
                "stage": _l.get("stage"),
                "title": str(_l.get("title") or "")[:40],
                "rule_summary": str(_l.get("rule_summary") or "")[:100],
            })
        _csc = build_calibration_self_check(root)
        if isinstance(_csc, dict) and _csc.get("matched_count", 0) > 0:
            calibration_self_check = {
                "matched_count": _csc.get("matched_count"),
                "observed_hit_rate_pct": _csc.get("observed_hit_rate_pct"),
                "avg_brier": _csc.get("avg_brier"),
                "sample_gate": _csc.get("sample_gate"),
                "overconfidence_warning": bool(_csc.get("overconfidence_warning")),
                "caution_note": str(_csc.get("caution_note") or "")[:120],
            }
        _psr = build_pending_self_reviews(root, limit=5)
        if isinstance(pending, dict) and isinstance(_psr, dict):
            pending["growth_self_reviews"] = {
                "total_pending": _psr.get("total_pending", 0),
                "high_priority_miss_count": _psr.get("high_priority_miss_count", 0),
                "items": [
                    {
                        "target_kind": it.get("target_kind"),
                        "target_id": it.get("target_id"),
                        "symbol": it.get("symbol"),
                        "priority_label": it.get("priority_label"),
                    }
                    for it in (_psr.get("items") or [])[:5]
                ],
            }
    except Exception:
        active_lessons = active_lessons or []
        calibration_self_check = None
    result = {
        "status": "ok",
        "schema": _SCHEMA,
        "report_date": target_date10,
        "trade_date": target_date8,
        "generated_at": datetime.now(_CHINA).isoformat(timespec="seconds"),
        "offline": offline,
        "market": market,
        "pools": pools,
        "holdings": holdings,
        "pending": pending,
        "active_lessons": active_lessons,
        "calibration_self_check": calibration_self_check,
        "meta": {
            "elapsed_ms": elapsed_ms,
            "sections_status": {
                "market": m_status,
                "pools": p_status,
                "holdings": h_status,
                "pending": q_status,
            },
            "degraded_reasons": degraded,
            "usage_note": (
                "本回执为只读确定性研究事实包，不含成交/通知/计划发布授权；"
                "账户精确估值与三角对账请配合 daily_brief(view=plain) 读取。"
            ),
        },
    }
    encoded_bytes = len(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    result["meta"]["payload_bytes_approx"] = encoded_bytes
    return result


def main(argv: list[str] | None = None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    offline = "--offline" in args
    date_arg = None
    for idx, a in enumerate(args):
        if a == "--date" and idx + 1 < len(args):
            date_arg = args[idx + 1]
    base = Path(__file__).resolve().parent
    params = {"offline": offline}
    if date_arg:
        params["date"] = date_arg
    host = None
    if not offline:
        if str(base) not in sys.path:
            sys.path.insert(0, str(base))
        try:
            import main as gl_main
            host = gl_main._daily_pack_host()
        except Exception:
            host = None
    out = build_daily_pack(base, params, host=host)
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
