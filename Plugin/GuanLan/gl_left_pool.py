# -*- coding: utf-8 -*-
"""GuanLan Batch 8: Pure-local left-side dual-track daily pool builder (`gl_left_pool.py`).

Uses exchange `pre_close`-chained adjustment ratios via `kline_archive` so indicators
are immune to Tushare's 2026-11-23 `adj_factor` restatement cliff. Zero network access.

Produces two non-competing tracks:
- `short_rebound`: oversold liquidity mean-reversion (aligned with `oversold_screen`).
- `quality_mispriced`: cashflow-v2 quality stocks on pullback at low valuation
  (uses `research_history_v1.sqlite` 3Y PE/PB percentiles when available, otherwise
  falls back explicitly to absolute valuation bounds).
"""
from __future__ import annotations

import json
import math
import sqlite3
import sys
import time
from datetime import datetime
from pathlib import Path

import kline_archive
from gl_rsi import calc_rsi_wilder
from gl_signal_kernel import (
    eval_quality_mispriced_pullback_gates,
    eval_quality_mispriced_valuation_gate,
    eval_short_rebound_gates,
)
from ledger_io import atomic_write_json

BASE = Path(__file__).resolve().parent
DATA_DIR = BASE / "market_data"
EX_RIGHT_ABS_TOL = 0.015


def _is_pos(val) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val) and val > 0


def _is_nonneg(val) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val) and val >= 0


def _is_num(val) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val)


def _ex_ratio(prev_raw: float | None, cur_pre: float) -> float:
    if prev_raw is None or prev_raw <= 0 or cur_pre <= 0:
        return 1.0
    if abs(cur_pre - prev_raw) <= EX_RIGHT_ABS_TOL:
        return 1.0
    ratio = cur_pre / prev_raw
    return ratio if 0.2 < ratio < 5.0 else 1.0


def _load_daily_basic(md: Path, trade_date: str) -> dict[str, dict]:
    path = md / f"daily_basic_{trade_date}.json"
    if not path.is_file():
        return {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        fields = doc.get("fields", [])
        items = doc.get("items", [])
        if "ts_code" not in fields or not isinstance(items, list):
            return {}
        idx = {k: i for i, k in enumerate(fields)}
        out: dict[str, dict] = {}
        for row in items:
            if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                continue
            ts = str(row[idx["ts_code"]] or "").strip()
            if not ts:
                continue
            pe_val = row[idx["pe"]] if "pe" in idx else None
            pe_ttm_val = row[idx["pe_ttm"]] if "pe_ttm" in idx else None
            pb_val = row[idx["pb"]] if "pb" in idx else None
            out[ts] = {
                "total_mv": row[idx["total_mv"]] if "total_mv" in idx else None,
                "circ_mv": row[idx["circ_mv"]] if "circ_mv" in idx else None,
                "pe": pe_val,
                "pe_ttm": pe_ttm_val,
                "pb": pb_val,
                "pe_ttm_source": "daily_basic" if _is_num(pe_ttm_val) else None,
                "pb_source": "daily_basic" if _is_num(pb_val) else None,
                "close": row[idx["close"]] if "close" in idx else None,
            }
        return out
    except (OSError, ValueError, TypeError):
        return {}


def _load_industry_map(md: Path) -> dict[str, dict]:
    path = md / "industry_map.json"
    if not path.is_file():
        return {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {}
    except (OSError, ValueError):
        return {}


def _load_latest_fina_codes(md: Path, trade_date: str) -> tuple[set[str], str | None]:
    policy_dir = md / "fina_cashflow_v2"
    if not policy_dir.is_dir():
        return set(), None
    candidates = sorted(
        f for f in policy_dir.glob("fina_passed_*.jsonl")
        if len(f.stem.split("_")[-1]) == 8
        and f.stem.split("_")[-1].isascii()
        and f.stem.split("_")[-1].isdigit()
        and f.stem.split("_")[-1] <= trade_date
    )
    if not candidates:
        return set(), None
    latest = candidates[-1]
    codes: set[str] = set()
    try:
        for line in latest.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if not s:
                continue
            row = json.loads(s)
            if isinstance(row, dict) and row.get("verdict") == "pass" and isinstance(row.get("ts_code"), str):
                codes.add(row["ts_code"].strip())
    except (OSError, ValueError):
        return set(), latest.name
    return codes, latest.name


def _load_candidate_codes(md: Path, trade_date: str, basic: dict[str, dict]) -> tuple[set[str], str]:
    l1_path = md / f"screened_{trade_date}_circ80.json"
    if l1_path.is_file():
        try:
            doc = json.loads(l1_path.read_text(encoding="utf-8"))
            items = doc.get("items", [])
            codes = {
                str(it.get("ts_code") or "").strip()
                for it in items
                if isinstance(it, dict) and it.get("ts_code")
            }
            if codes:
                return codes, l1_path.name
        except (OSError, ValueError, TypeError):
            pass
    # Fallback: all stocks with total_mv >= 100 yi (1_000_000 ten-thousand CNY)
    fallback = {
        ts for ts, row in basic.items()
        if _is_pos(row.get("total_mv")) and row["total_mv"] >= 1_000_000
    }
    return fallback, f"daily_basic_{trade_date}.json(mv>=100yi)"


def _compute_sqlite_percentiles(
    sqlite_path: Path,
    trade_date: str,
    target_codes: set[str],
    cur_basic: dict[str, dict],
) -> dict[str, tuple[float | None, float | None, int]]:
    """Compute historical PE_TTM / PB percentile ranks (0..100) from local SQLite archive."""
    if not target_codes or not sqlite_path.is_file():
        return {}
    pe_hist: dict[str, list[float]] = {c: [] for c in target_codes}
    pb_hist: dict[str, list[float]] = {c: [] for c in target_codes}
    uri = f"{sqlite_path.resolve().as_uri()}?mode=ro" # percent-encoded URI
    con = None
    try:
        con = sqlite3.connect(uri, uri=True, timeout=5.0)
        cur = con.cursor()
        has_ts_idx = cur.execute(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_daily_basic_ts_date_cov'"
        ).fetchone() is not None
        if has_ts_idx:
            # Covering index avoids both full-table scans and random heap hops for pe_ttm/pb.
            code_list = sorted(target_codes)
            for i in range(0, len(code_list), 400):
                chunk = code_list[i:i + 400]
                placeholders = ",".join("?" for _ in chunk)
                sql = (
                    f"SELECT ts_code, pe_ttm, pb FROM daily_basic "
                    f"WHERE trade_date <= ? AND ts_code IN ({placeholders})"
                )
                for ts, pe, pb in cur.execute(sql, (trade_date, *chunk)):
                    if _is_pos(pe):
                        pe_hist[ts].append(float(pe))
                    if _is_pos(pb):
                        pb_hist[ts].append(float(pb))
        else:
            # Unindexed fallback: single sequential pass instead of N full-table scans.
            for ts, pe, pb in cur.execute(
                "SELECT ts_code, pe_ttm, pb FROM daily_basic WHERE trade_date <= ?",
                (trade_date,),
            ):
                if ts in pe_hist:
                    if _is_pos(pe):
                        pe_hist[ts].append(float(pe))
                    if _is_pos(pb):
                        pb_hist[ts].append(float(pb))
    except sqlite3.Error:
        return {}
    finally:
        if con is not None:
            con.close()

    out: dict[str, tuple[float | None, float | None, int]] = {}
    for ts in target_codes:
        b = cur_basic.get(ts) or {}
        cur_pe = b.get("pe_ttm")
        cur_pb = b.get("pb")
        pes = pe_hist.get(ts) or []
        pbs = pb_hist.get(ts) or []
        n_pts = max(len(pes), len(pbs))
        pe_pct = None
        pb_pct = None
        if len(pes) >= 60 and _is_pos(cur_pe):
            pe_pct = round(sum(1 for v in pes if v <= float(cur_pe)) / len(pes) * 100.0, 1)
        if len(pbs) >= 60 and _is_pos(cur_pb):
            pb_pct = round(sum(1 for v in pbs if v <= float(cur_pb)) / len(pbs) * 100.0, 1)
        out[ts] = (pe_pct, pb_pct, n_pts)
    return out


def _std_pop(vals: list[float]) -> float:
    m = sum(vals) / len(vals)
    var = sum((x - m) ** 2 for x in vals) / len(vals)
    return math.sqrt(var)


def build_left_pool(
    trade_date: str,
    data_dir: str | Path | None = None,
    *,
    fina_codes: set[str] | None = None,
    sqlite_path: str | Path | None = None,
    write_file: bool = True,
) -> dict:
    """Build left-side dual-track candidate pool for `trade_date` (YYYYMMDD)."""
    t0 = time.monotonic()
    d = str(trade_date).replace("-", "").strip()
    if len(d) != 8 or not d.isascii() or not d.isdigit():
        raise ValueError(f"invalid trade_date: {trade_date}")

    md = Path(DATA_DIR if data_dir is None else data_dir)
    if not md.is_dir():
        return {"status": "unavailable", "trade_date": d, "reason": "market_data_dir_missing"}

    basic = _load_daily_basic(md, d)
    if not basic:
        return {"status": "unavailable", "trade_date": d, "reason": f"daily_basic_missing:{d}"}

    all_days = [x for x in kline_archive.days(md) if x <= d]
    if not all_days or all_days[-1] != d:
        return {"status": "unavailable", "trade_date": d, "reason": f"target_kline_missing:{d}"}
    window_days = all_days[-70:]
    if len(window_days) < 21:
        return {"status": "unavailable", "trade_date": d, "reason": f"insufficient_kline_days:{len(window_days)}"}

    candidates, cand_source = _load_candidate_codes(md, d, basic)
    if not candidates:
        return {"status": "unavailable", "trade_date": d, "reason": "empty_candidates"}

    if fina_codes is None:
        fina_set, fina_source = _load_latest_fina_codes(md, d)
    else:
        fina_set, fina_source = set(fina_codes), "caller_supplied"

    ind_map = _load_industry_map(md)

    # Enrich missing pe_ttm/pb from local SQLite daily_basic snapshot (exact trade_date PK lookup)
    sq_path = Path(sqlite_path) if sqlite_path is not None else (md / "research_history_v1.sqlite")
    sqlite_latest_date: str | None = None
    if sq_path.is_file():
        con = None
        try:
            con = sqlite3.connect(f"{sq_path.resolve().as_uri()}?mode=ro", uri=True, timeout=5.0)
            row_max = con.execute(
                "SELECT MAX(trade_date) FROM daily_basic WHERE trade_date <= ?", (d,)
            ).fetchone()
            if row_max and row_max[0]:
                sqlite_latest_date = str(row_max[0])
            for ts, pe_ttm, pb in con.execute(
                "SELECT ts_code, pe_ttm, pb FROM daily_basic WHERE trade_date = ?", (d,)
            ):
                row = basic.get(ts)
                if row is None:
                    continue
                if row.get("pe_ttm") is None and _is_num(pe_ttm):
                    row["pe_ttm"] = pe_ttm
                    row["pe_ttm_source"] = "sqlite_same_day"
                if row.get("pb") is None and _is_num(pb):
                    row["pb"] = pb
                    row["pb_source"] = "sqlite_same_day"
        except sqlite3.Error:
            pass
        finally:
            if con is not None:
                con.close()

    # Pre_close-chained series for candidates only (skip vol <= 0 suspended rows)
    last_raw: dict[str, float] = {}
    cum_adj: dict[str, float] = {}
    adj_closes: dict[str, list[float]] = {}
    vols: dict[str, list[float]] = {}
    last_bar: dict[str, tuple[str, float, float]] = {}

    for day in window_days:
        doc = kline_archive.read(md, day, "daily")
        if not isinstance(doc, dict):
            continue
        fields = doc.get("fields", [])
        items = doc.get("items", [])
        if not {"ts_code", "open", "close", "pre_close", "vol"}.issubset(fields):
            continue
        ti = fields.index("ts_code")
        oi = fields.index("open")
        ci = fields.index("close")
        pi = fields.index("pre_close")
        vi = fields.index("vol")
        for row in items:
            if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                continue
            ts = row[ti]
            if ts not in candidates:
                continue
            op, cl, pc, vol = row[oi], row[ci], row[pi], row[vi]
            if not (_is_pos(op) and _is_pos(cl) and _is_pos(pc) and _is_nonneg(vol)):
                continue
            if float(vol) <= 0:
                continue
            ratio = _ex_ratio(last_raw.get(ts), float(pc))
            cf = cum_adj.get(ts, 1.0)
            if ratio != 1.0:
                cf = cf / ratio
            cum_adj[ts] = cf
            last_raw[ts] = float(cl)
            adj_closes.setdefault(ts, []).append(float(cl) * cf)
            vols.setdefault(ts, []).append(float(vol))
            last_bar[ts] = (day, float(op), float(cl))

    # First pass: compute indicators for active stocks on target day
    metrics_by_code: dict[str, dict] = {}
    short_rebound: list[dict] = []
    qm_pullback_codes: set[str] = set()

    for ts in sorted(candidates):
        lb = last_bar.get(ts)
        if not lb or lb[0] != d:
            continue
        _, op_raw, cl_raw = lb
        b = basic.get(ts) or {}
        total_mv = b.get("total_mv")
        if not _is_pos(total_mv):
            continue
        mv_yi = round(float(total_mv) / 10000.0, 1)
        if mv_yi < 100.0:
            continue
        pe_static = float(b["pe"]) if _is_num(b.get("pe")) else None
        pe_ttm = float(b["pe_ttm"]) if _is_num(b.get("pe_ttm")) else None
        pb = float(b["pb"]) if _is_num(b.get("pb")) else None

        ac = adj_closes.get(ts) or []
        vs = vols.get(ts) or []
        if len(ac) < 20:
            continue

        cur_adj = ac[-1]
        ma20 = sum(ac[-20:]) / 20.0
        sd20 = _std_pop(ac[-20:])
        boll_dn = ma20 - 2.0 * sd20
        bias20 = round((cur_adj / ma20 - 1.0) * 100.0, 2) if ma20 > 0 else None
        rsi6 = calc_rsi_wilder(ac, period=6)

        vol_dry60 = None
        if len(vs) >= 60:
            v5 = sum(vs[-5:]) / 5.0
            v60 = sum(vs[-60:]) / 60.0
            if v60 > 0:
                vol_dry60 = round(v5 / v60, 3)

        ind_info = ind_map.get(ts) or {}
        name = ind_info.get("name", "") if isinstance(ind_info, dict) else ""
        industry = ind_info.get("industry", "") if isinstance(ind_info, dict) else (ind_info if isinstance(ind_info, str) else "")

        metrics = {
            "close": round(cl_raw, 2),
            "open": round(op_raw, 2),
            "mv_yi": mv_yi,
            "pe_static": round(pe_static, 2) if pe_static is not None else None,
            "pe_ttm": round(pe_ttm, 2) if pe_ttm is not None else None,
            "pe_ttm_source": b.get("pe_ttm_source"),
            "pb": round(pb, 2) if pb is not None else None,
            "pb_source": b.get("pb_source"),
            "bias20": bias20,
            "rsi6": rsi6,
            "vol_dry60": vol_dry60,
            "below_boll_dn": bool(cur_adj <= boll_dn),
            "below_ma20": bool(cur_adj < ma20),
        }
        metrics_by_code[ts] = {"name": name, "industry": industry, "metrics": metrics}

        # Track 1: short_rebound (shared pure kernel with oversold_screen & backtest)
        if eval_short_rebound_gates(
            mv_yi=mv_yi,
            pe_ttm=pe_ttm,
            close=cur_adj,
            open_px=op_raw,
            bias20=bias20,
            rsi6=rsi6,
            boll_dn=boll_dn,
            vol_dry60=vol_dry60,
            candle_close=cl_raw,
            candle_open=op_raw,
        )["passed"]:
            short_rebound.append({
                "code": ts[:6],
                "ts_code": ts,
                "name": name,
                "industry": industry,
                "entry_mode": "mean_reversion",
                "tracks": ["short_rebound"],
                "metrics": dict(metrics),
            })

        # Track 2 candidate pre-filter: quality pool + pullback
        if ts in fina_set:
            if eval_quality_mispriced_pullback_gates(
                mv_yi=mv_yi,
                close=cur_adj,
                ma20=ma20,
                bias20=bias20,
                rsi6=rsi6,
            )["passed"]:
                qm_pullback_codes.add(ts)

    # Valuation check for quality_mispriced track
    pct_map = _compute_sqlite_percentiles(sq_path, d, qm_pullback_codes, basic) if sq_path.is_file() else {}
    qm_pe_ttm_count = sum(
        1 for ts in qm_pullback_codes if _is_num((metrics_by_code.get(ts) or {}).get("metrics", {}).get("pe_ttm"))
    )
    qm_pb_count = sum(
        1 for ts in qm_pullback_codes if _is_num((metrics_by_code.get(ts) or {}).get("metrics", {}).get("pb"))
    )
    qm_pe_pct_count = sum(1 for ts in qm_pullback_codes if ts in pct_map and pct_map[ts][0] is not None)
    qm_pb_pct_count = sum(1 for ts in qm_pullback_codes if ts in pct_map and pct_map[ts][1] is not None)
    if qm_pe_pct_count > 0 and qm_pb_pct_count > 0:
        valuation_basis = "sqlite_3y_pct"
    elif qm_pe_pct_count > 0 or qm_pb_pct_count > 0:
        valuation_basis = "sqlite_3y_pct_partial"
    else:
        valuation_basis = "daily_basic_fallback"

    valuation_coverage = {
        "candidates_total": len(candidates),
        "pe_ttm_count": sum(1 for ts in candidates if _is_num((basic.get(ts) or {}).get("pe_ttm"))),
        "pe_static_count": sum(1 for ts in candidates if _is_num((basic.get(ts) or {}).get("pe"))),
        "pb_count": sum(1 for ts in candidates if _is_num((basic.get(ts) or {}).get("pb"))),
        "qm_pullback_total": len(qm_pullback_codes),
        "qm_pe_ttm_count": qm_pe_ttm_count,
        "qm_pb_count": qm_pb_count,
        "qm_pe_pct_count": qm_pe_pct_count,
        "qm_pb_pct_count": qm_pb_pct_count,
    }

    quality_mispriced: list[dict] = []
    for ts in sorted(qm_pullback_codes):
        info = metrics_by_code[ts]
        m = dict(info["metrics"])
        pe_ttm = m.get("pe_ttm")
        pb = m.get("pb")
        pe_pct = None
        pb_pct = None
        if ts in pct_map:
            pe_pct, pb_pct, n_pts = pct_map[ts]
            m["pe_pct_3y"] = pe_pct
            m["pb_pct_3y"] = pb_pct
            m["val_points_3y"] = n_pts
        qualifies = eval_quality_mispriced_valuation_gate(
            pe_pct=pe_pct,
            pb_pct=pb_pct,
            pe_ttm=pe_ttm,
            pb=pb,
            allow_absolute_fallback=True,
            pct_label="3年",
        )["passed"]

        if qualifies:
            if pe_pct is not None or pb_pct is not None:
                hit_pe = pe_pct is not None and pe_pct <= 30.0
                hit_pb = pb_pct is not None and pb_pct <= 30.0
                m["valuation_hit_by"] = (
                    "pe_and_pb_pct_3y" if (hit_pe and hit_pb)
                    else ("pe_pct_3y" if hit_pe else "pb_pct_3y")
                )
            else:
                hit_pe_abs = pe_ttm is not None and 0.0 < pe_ttm <= 20.0
                hit_pb_abs = pb is not None and 0.0 < pb <= 2.5
                m["valuation_hit_by"] = (
                    "absolute_fallback_both" if (hit_pe_abs and hit_pb_abs)
                    else ("absolute_fallback_pe" if hit_pe_abs else "absolute_fallback_pb")
                )
            quality_mispriced.append({
                "code": ts[:6],
                "ts_code": ts,
                "name": info["name"],
                "industry": info["industry"],
                "entry_mode": "quality_mispriced",
                "tracks": ["quality_mispriced"],
                "metrics": m,
            })

    # Merge deduplicated items keyed by 6-digit code
    merged: dict[str, dict] = {}
    for row in short_rebound:
        merged[row["code"]] = dict(row, tracks=list(row["tracks"]))
    for row in quality_mispriced:
        code = row["code"]
        if code in merged:
            merged[code]["tracks"].append("quality_mispriced")
            merged[code]["metrics"].update({
                k: v for k, v in row["metrics"].items() if k not in merged[code]["metrics"]
            })
        else:
            merged[code] = dict(row, tracks=list(row["tracks"]))

    items = [merged[k] for k in sorted(merged)]
    elapsed_ms = round((time.monotonic() - t0) * 1000, 1)
    payload = {
        "_meta": {
            "generated_at": datetime.now().isoformat(timespec="seconds"),
            "trade_date": d,
            "adjustment": "pre_close_chained",
            "candidate_source": cand_source,
            "fina_source": fina_source,
            "valuation_basis": valuation_basis,
            "sqlite_latest_date": sqlite_latest_date,
            "valuation_coverage": valuation_coverage,
            "kline_days_used": len(window_days),
            "short_rebound_count": len(short_rebound),
            "quality_mispriced_count": len(quality_mispriced),
            "total": len(items),
            "elapsed_ms": elapsed_ms,
        },
        "short_rebound": short_rebound,
        "quality_mispriced": quality_mispriced,
        "items": items,
    }
    if write_file:
        atomic_write_json(md / f"left_pool_{d}.json", payload)
    return {"status": "ok", **payload}


def main():
    d = sys.argv[1] if len(sys.argv) > 1 else datetime.now().strftime("%Y%m%d")
    res = build_left_pool(d)
    if res.get("status") != "ok":
        print(json.dumps(res, ensure_ascii=False))
        sys.exit(1)
    meta = res["_meta"]
    print(json.dumps({
        "status": "ok",
        "trade_date": meta["trade_date"],
        "valuation_basis": meta["valuation_basis"],
        "short_rebound_count": meta["short_rebound_count"],
        "quality_mispriced_count": meta["quality_mispriced_count"],
        "total": meta["total"],
        "elapsed_ms": meta["elapsed_ms"],
        "file": f"left_pool_{meta['trade_date']}.json",
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
