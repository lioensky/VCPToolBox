# -*- coding: utf-8 -*-
"""GuanLan Batch 8: Pure-local read-only event risk flags annotator (`gl_event_flags.py`).

Cross-references candidate symbols against local `unlock_report_*.json` (future 30
calendar days) and optional `earnings_forecast_*.json` (negative forecasts with
`ann_date <= as_of_date`). Never removes candidates; only attaches risk badges.
"""
from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta
from pathlib import Path

_DIGITS6_RE = re.compile(r"([0-9]{6})")
_DATE8_RE = re.compile(r"^([0-9]{8})$")


def _norm_sym(raw) -> str | None:
    if not isinstance(raw, str):
        return None
    m = _DIGITS6_RE.search(raw.strip())
    return m.group(1) if m else None


def _parse_date(raw) -> date | None:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    try:
        if _DATE8_RE.fullmatch(s):
            return datetime.strptime(s, "%Y%m%d").date()
        return date.fromisoformat(s[:10])
    except ValueError:
        return None


def _latest_matching(md: Path, prefix: str) -> Path | None:
    if not md.is_dir():
        return None
    files = sorted(
        f for f in md.glob(f"{prefix}*.json")
        if f.is_file()
    )
    return files[-1] if files else None


def annotate_pool_events(
    symbols,
    data_dir: str | Path,
    *,
    as_of_date: str | None = None,
    unlock_window_days: int = 30,
) -> dict:
    """Return read-only event risk flags keyed by 6-digit symbol."""
    md = Path(data_dir)
    ref_day = _parse_date(as_of_date) or date.today()
    end_day = ref_day + timedelta(days=max(0, int(unlock_window_days)))

    wanted = {s for item in (symbols or []) if (s := _norm_sym(str(item)))}
    flags: dict[str, list[dict]] = {}

    def _add(sym: str, flag: dict) -> None:
        flags.setdefault(sym, []).append(flag)

    unlock_file = _latest_matching(md, "unlock_report_")
    unlock_source = unlock_file.name if unlock_file else None
    if unlock_file is not None:
        try:
            doc = json.loads(unlock_file.read_text(encoding="utf-8"))
            for row in (doc.get("items") or []):
                if not isinstance(row, dict):
                    continue
                sym = _norm_sym(row.get("ts_code") or row.get("symbol"))
                if not sym or (wanted and sym not in wanted):
                    continue
                fdate = _parse_date(row.get("float_date"))
                if fdate is None or not (ref_day <= fdate <= end_day):
                    continue
                level = str(row.get("level") or "").upper()
                if level not in ("RED", "YELLOW"):
                    continue
                ratio = row.get("total_ratio")
                pct_txt = f" {ratio * 100:.1f}%" if isinstance(ratio, (int, float)) else ""
                _add(sym, {
                    "kind": "unlock",
                    "level": level,
                    "date": fdate.isoformat(),
                    "label": f"解禁 {fdate.strftime('%m/%d')}{pct_txt}",
                })
        except (OSError, ValueError, TypeError):
            unlock_source = f"{unlock_file.name}:unreadable"

    ef_file = _latest_matching(md, "earnings_forecast_")
    earnings_source = ef_file.name if ef_file else None
    if ef_file is not None:
        try:
            doc = json.loads(ef_file.read_text(encoding="utf-8"))
            rows = doc if isinstance(doc, list) else (doc.get("items") or [])
            for row in rows:
                if not isinstance(row, dict):
                    continue
                sym = _norm_sym(row.get("股票代码") or row.get("ts_code") or row.get("symbol"))
                if not sym or (wanted and sym not in wanted):
                    continue
                ann = _parse_date(row.get("公告日期") or row.get("ann_date"))
                if ann is not None and ann > ref_day:
                    continue
                ftype = str(row.get("预告类型") or row.get("type") or "").strip()
                if any(k in ftype for k in ("预亏", "首亏", "续亏")):
                    level = "RED"
                elif any(k in ftype for k in ("预减", "略减")):
                    level = "YELLOW"
                else:
                    continue
                _add(sym, {
                    "kind": "earnings",
                    "level": level,
                    "date": ann.isoformat() if ann else None,
                    "label": f"业绩{ftype}" + (f" ({ann.strftime('%m/%d')})" if ann else ""),
                })
        except (OSError, ValueError, TypeError):
            earnings_source = f"{ef_file.name}:unreadable"

    return {
        "status": "ok",
        "as_of_date": ref_day.isoformat(),
        "unlock_source": unlock_source,
        "earnings_source": earnings_source,
        "flagged_count": len(flags),
        "flags": flags,
    }
