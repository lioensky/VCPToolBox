"""SW2021 L1 constituent equal-weight composite index fallback.

Uses exchange-reported `pre_close` daily return ratios from the local kline archive
so industry momentum is completely immune to Tushare's 2026-11-23 `adj_factor`
restatement cliff and upstream AKShare `index_hist_sw` missing-session gaps.
"""
from __future__ import annotations

import json
import math
import os
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

import kline_archive

CACHE_FILENAME = "sw2021_members_cache.json"
MAX_ABS_DAILY_RET = 0.35
BASE_NAV = 1000.0


def _atomic_write_json(target: Path, payload: dict) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=target.name + ".", suffix=".tmp", dir=str(target.parent)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)
        os.replace(tmp_name, target)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def _parse_members_doc(doc: dict) -> dict[str, list[str]]:
    if not isinstance(doc, dict):
        return {}
    fields = doc.get("fields")
    items = doc.get("items")
    if not isinstance(fields, list) or not isinstance(items, list):
        return {}
    if not {"l1_code", "ts_code"}.issubset(fields):
        return {}
    code_i = fields.index("l1_code")
    ts_i = fields.index("ts_code")
    grouped: dict[str, set[str]] = {}
    for row in items:
        if not isinstance(row, (list, tuple)) or len(row) != len(fields):
            continue
        l1 = str(row[code_i] or "").strip()
        ts = str(row[ts_i] or "").strip()
        if l1 and ts:
            grouped.setdefault(l1, set()).add(ts)
    return {k: sorted(v) for k, v in grouped.items()}


def _is_cache_fresh(doc: dict, max_age_days: int) -> bool:
    meta = doc.get("_meta") if isinstance(doc, dict) else None
    if not isinstance(meta, dict):
        return False
    fetched_at = meta.get("fetched_at")
    if not isinstance(fetched_at, str) or not fetched_at.strip():
        return False
    try:
        dt = datetime.fromisoformat(fetched_at.replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError:
        return False
    return (datetime.now() - dt) <= timedelta(days=max_age_days)


def load_sw_members(
    plugin_dir: str | Path,
    tushare_fn=None,
    max_age_days: int = 7,
) -> dict[str, list[str]]:
    """Load SW2021 L1 constituent mapping `{l1_code: [ts_code, ...]}`.

    Reads `market_data/sw2021_members_cache.json`; refreshes via `tushare_fn`
    when missing, incomplete (<31 industries), or older than `max_age_days`.
    """
    cache_path = Path(plugin_dir) / "market_data" / CACHE_FILENAME
    cached_map: dict[str, list[str]] = {}
    cache_fresh = False

    if cache_path.exists():
        try:
            doc = json.loads(cache_path.read_text(encoding="utf-8"))
            cached_map = _parse_members_doc(doc)
            cache_fresh = _is_cache_fresh(doc, max_age_days) and len(cached_map) >= 31
        except Exception:
            cached_map = {}
            cache_fresh = False

    if cache_fresh:
        return cached_map

    if tushare_fn is not None:
        try:
            data = tushare_fn(
                "index_member_all",
                {"is_new": "Y"},
                "l1_code,l1_name,ts_code",
            )
            parsed = _parse_members_doc(data)
            if len(parsed) >= 31:
                req = ["l1_code", "l1_name", "ts_code"]
                fields = data.get("fields", [])
                idxs = [fields.index(f) for f in req]
                rows = [
                    [r[i] for i in idxs]
                    for r in data.get("items", [])
                    if isinstance(r, (list, tuple)) and len(r) == len(fields) and all(r[i] for i in idxs)
                ]
                out_doc = {
                    "_meta": {
                        "fetched_at": datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),
                        "is_new": "Y",
                        "rows": len(rows),
                        "l1_count": len(parsed),
                        "source": "tushare index_member_all",
                    },
                    "fields": req,
                    "items": rows,
                }
                _atomic_write_json(cache_path, out_doc)
                return parsed
        except Exception:
            pass

    if len(cached_map) >= 31:
        return cached_map
    raise ValueError("sw2021_members_unavailable")


def _lookup_members(members_map: dict[str, list[str]], code: str) -> list[str]:
    if code in members_map:
        return members_map[code]
    bare = code.split(".")[0]
    if bare in members_map:
        return members_map[bare]
    with_si = bare + ".SI"
    if with_si in members_map:
        return members_map[with_si]
    return []


def _is_valid_num(value) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(value)
    )


def build_sw_composite_histories(
    market_data_dir: str | Path,
    industries: list,
    members_map: dict[str, list[str]],
    tail_n: int = 22,
    days_list: list[str] | None = None,
) -> list[list[dict]]:
    """Build equal-weight daily NAV histories aligned with `sw_sessions.session_matrix`.

    Each constituent's daily return uses `(close / pre_close) - 1.0`, filtering out
    suspended rows (`vol <= 0`), missing/non-positive prices, and extreme outliers
    outside `[-0.35, +0.35]`.
    """
    if not isinstance(industries, list) or not industries:
        raise ValueError("industry list empty")
    if not isinstance(members_map, dict) or not members_map:
        raise ValueError("members map empty")

    md = Path(market_data_dir)
    if days_list is not None:
        selected_days = list(days_list)
    else:
        all_days = kline_archive.days(md)
        if len(all_days) < 21:
            raise ValueError(f"insufficient local archive days: {len(all_days)}")
        selected_days = all_days[-tail_n:] if tail_n > 0 else all_days

    if len(selected_days) < 2:
        raise ValueError("composite history requires at least 2 trading days")

    stock_to_inds: dict[str, list[int]] = {}
    for idx, ident in enumerate(industries):
        if not isinstance(ident, (list, tuple)) or len(ident) != 2:
            raise ValueError("industry identity invalid")
        code = str(ident[0]).strip()
        members = _lookup_members(members_map, code)
        if not members:
            raise ValueError(f"no SW2021 constituents for {code}")
        for ts_code in members:
            stock_to_inds.setdefault(ts_code, []).append(idx)

    n_ind = len(industries)
    navs = [BASE_NAV] * n_ind
    histories: list[list[dict]] = [
        [{"date": selected_days[0], "close": round(BASE_NAV, 4)}] for _ in range(n_ind)
    ]

    for day in selected_days[1:]:
        doc = kline_archive.read(md, day, "daily")
        if not isinstance(doc, dict):
            raise ValueError(f"missing local daily snapshot for {day}")
        fields = doc.get("fields")
        items = doc.get("items")
        if not isinstance(fields, list) or not isinstance(items, list):
            raise ValueError(f"invalid daily snapshot schema for {day}")
        ts_i = fields.index("ts_code")
        close_i = fields.index("close")
        pre_i = fields.index("pre_close")
        vol_i = fields.index("vol")

        ret_sums = [0.0] * n_ind
        ret_cnts = [0] * n_ind

        for row in items:
            if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                continue
            ts_code = row[ts_i]
            ind_idxs = stock_to_inds.get(ts_code)
            if not ind_idxs:
                continue
            close = row[close_i]
            pre_close = row[pre_i]
            vol = row[vol_i]
            if not (_is_valid_num(close) and _is_valid_num(pre_close) and _is_valid_num(vol)):
                continue
            if close <= 0 or pre_close <= 0 or vol <= 0:
                continue
            ret = (float(close) / float(pre_close)) - 1.0
            if ret < -MAX_ABS_DAILY_RET or ret > MAX_ABS_DAILY_RET:
                continue
            for idx in ind_idxs:
                ret_sums[idx] += ret
                ret_cnts[idx] += 1

        for idx in range(n_ind):
            if ret_cnts[idx] <= 0:
                code = industries[idx][0]
                raise ValueError(f"no valid constituent returns for {code} on {day}")
            mean_ret = ret_sums[idx] / ret_cnts[idx]
            navs[idx] *= 1.0 + mean_ret
            histories[idx].append({"date": day, "close": round(navs[idx], 4)})

    return histories
