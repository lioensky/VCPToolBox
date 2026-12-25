"""Isolated position lifecycle archive & exit continuation discipline (`gl_exit_lifecycle.py`).

Appends strictly to `exit_lifecycle.jsonl` (NEVER registered in `RealRecoveryStore`,
`RecoveryStore`, or `booking_followup_store`). Zero network access.

Covers GL-EXIT-01, 04, 06, 07 (EXIT-T01, T02, T06, T07, T08, T09, T10, T13, T20, T21, T22, T23):
- Zero-chat lifecycle reconstruction keyed by `(domain, position_id)`.
- Corporate-action `pre_close`-chained adjustment so ex-dividend/splits never fake drawdowns.
- Conservative entry-day extreme boundary when exact fill timestamp is missing.
- Multi-fill & partial-sell dual metrics (adjusted price MFE/MAE + cycle total net PnL giveback).
- Board lot & T+1 sellability feasibility (e.g., 100-share single lot cannot split in half).
- Explicit `entry_mode="unknown"` when no structured strategy tag exists.
- Optimistic `basis_digest` guard against stale fills/plans.
- Strict `hold` continuation 5-element constraints + anti-rubber-stamp rationale warning.
- `needs_evidence` keeps review events explicitly `open`.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from filelock import Timeout

from exit_plan_monitor import monitoring_basis, read_plan_source

LEDGER_FILENAME = "exit_lifecycle.jsonl"
_CHINA = timezone(timedelta(hours=8))
_EX_RIGHT_TOL = 0.015
_EX_RIGHT_MIN = 0.2
_EX_RIGHT_MAX = 5.0
_VALID_DOMAINS = ("real", "paper")
_VALID_ACTIONS = ("hold", "trim", "exit_all", "tighten_stop", "needs_evidence")
_VALID_ENTRY_MODES = ("trend", "mean_reversion", "quality_mispriced", "event_catalyst")
_MAX_REVIEW_HORIZON_DAYS = 15


def _now_dt(now=None) -> datetime:
    if isinstance(now, datetime):
        return now.astimezone(_CHINA) if now.tzinfo else now.replace(tzinfo=_CHINA)
    if isinstance(now, (int, float)) and not isinstance(now, bool) and math.isfinite(now):
        return datetime.fromtimestamp(float(now), tz=_CHINA)
    return datetime.now(_CHINA)


def _norm_iso_date(val) -> str | None:
    if not isinstance(val, str):
        return None
    s = val.strip()
    if len(s) >= 10 and s[4] == "-" and s[7] == "-" and s[:4].isdigit() and s[5:7].isdigit() and s[8:10].isdigit():
        try:
            return date.fromisoformat(s[:10]).isoformat()
        except ValueError:
            return None
    digits = "".join(ch for ch in s[:10] if ch.isdigit())
    if len(digits) == 8:
        try:
            return date(int(digits[:4]), int(digits[4:6]), int(digits[6:8])).isoformat()
        except ValueError:
            return None
    return None


def _norm_date8(val) -> str | None:
    iso = _norm_iso_date(val)
    return iso.replace("-", "") if iso else None


def _is_pos_num(val) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val) and val > 0


def _is_num(val) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val)


def _r2(val) -> float | None:
    return round(float(val), 2) if _is_num(val) else None


def _r4(val) -> float | None:
    return round(float(val), 4) if _is_num(val) else None


_SYM6_FULL_RE = re.compile(r"^(?:(?:sh|sz|bj)?([0-9]{6})|([0-9]{6})\.(?:sh|sz|bj))$", re.IGNORECASE)
_REQ_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")


def _sym6(raw) -> str | None:
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    m = _SYM6_FULL_RE.fullmatch(s)
    if not m:
        return None
    return m.group(1) or m.group(2)


def _valid_request_id(val) -> bool:
    return isinstance(val, str) and bool(_REQ_ID_RE.fullmatch(val.strip()))


def _safe_int(val, default: int | None = None, *, min_val: int | None = None, max_val: int | None = None) -> int | None:
    if val is None:
        return default
    if isinstance(val, bool):
        return None
    if isinstance(val, float):
        if not math.isfinite(val) or int(val) != val:
            return None
        n = int(val)
    elif isinstance(val, int):
        n = val
    else:
        return None
    if min_val is not None and n < min_val:
        return None
    if max_val is not None and n > max_val:
        return None
    return n


def _ts_code(sym6: str) -> str:
    if sym6.startswith(("6", "9", "5")):
        return f"{sym6}.SH"
    if sym6.startswith(("4", "8", "920")):
        return f"{sym6}.BJ"
    return f"{sym6}.SZ"


def _board_min_lot(sym6: str) -> int:
    # A-share board rules: STAR Market (688/689) min 200 shares, others 100 shares.
    if sym6.startswith(("688", "689")):
        return 200
    return 100


def _board_lot_step(sym6: str) -> int:
    if sym6.startswith(("688", "689")):
        return 1
    return 100


def _approx_sell_fee(sym6: str, gross: float) -> float:
    if gross <= 0:
        return 0.0
    etf = sym6.startswith(("5", "159"))
    rate = 0.00025 if etf else 0.0002854
    comm = max(5.0, gross * rate)
    stamp = 0.0 if etf else gross * 0.0005
    xfer = gross * 0.00001 if sym6.startswith(("6", "5", "9", "11", "13")) else 0.0
    return round(comm + stamp + xfer, 2)


def _read_json_safe(path: Path, default=None):
    if not path.is_file():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return default


def _read_jsonl_safe(path: Path) -> tuple[list[dict], int]:
    if path.is_symlink():
        raise OSError("symlink_ledger_refused")
    if not path.is_file():
        return [], 0
    rows: list[dict] = []
    skipped = 0
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    rows.append(obj)
                else:
                    skipped += 1
            except (ValueError, TypeError):
                skipped += 1
    except OSError:
        return [], skipped
    return rows, skipped


def _append_jsonl(path: Path, record: dict) -> None:
    if path.is_symlink():
        raise OSError("symlink_ledger_refused")
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
    with path.open("a", encoding="utf-8") as fh:
        fh.write(line)
        fh.flush()
        os.fsync(fh.fileno())


def _canonical_digest(payload: dict) -> str:
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _bigram_jaccard(a: str, b: str) -> float:
    na = re.sub(r"[\s，。、；：！？（）()\[\]{}<>,.;:!?\-_\"'`]+", "", a or "").lower()
    nb = re.sub(r"[\s，。、；：！？（）()\[\]{}<>,.;:!?\-_\"'`]+", "", b or "").lower()
    if not na or not nb:
        return 0.0
    if len(na) < 2 or len(nb) < 2:
        return 1.0 if na == nb else 0.0
    sa = {na[i:i + 2] for i in range(len(na) - 1)}
    sb = {nb[i:i + 2] for i in range(len(nb) - 1)}
    union = sa | sb
    return len(sa & sb) / len(union) if union else 0.0


def _has_new_fact_digits(text: str, prev_text: str) -> bool:
    cur_nums = set(re.findall(r"\d+(?:\.\d+)?", text or ""))
    prev_nums = set(re.findall(r"\d+(?:\.\d+)?", prev_text or ""))
    return bool(cur_nums - prev_nums)


def _load_daily_series_local(root: Path, sym6: str, start_date10: str, end_date10: str) -> tuple[list[dict], dict[str, float]]:
    """Fuse local SQLite (`research_history_v1.sqlite`) + `kline_daily_*.json`. Zero network."""
    start8 = _norm_date8(start_date10) or "19900101"
    end8 = _norm_date8(end_date10) or "29991231"
    ts = _ts_code(sym6)
    bars_map: dict[str, dict] = {}
    hs_map: dict[str, float] = {}

    db_path = root / "market_data" / "research_history_v1.sqlite"
    if db_path.is_file():
        try:
            conn = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
            try:
                cur = conn.execute(
                    "SELECT trade_date, open, high, low, close, pre_close, vol, amount "
                    "FROM daily WHERE ts_code=? AND trade_date>=? AND trade_date<=? ORDER BY trade_date",
                    (ts, start8, end8),
                )
                for row in cur.fetchall():
                    d8 = str(row[0])
                    if len(d8) == 8:
                        d10 = f"{d8[:4]}-{d8[4:6]}-{d8[6:8]}"
                        bars_map[d10] = {
                            "trade_date": d10,
                            "open": float(row[1] or 0.0),
                            "high": float(row[2] or 0.0),
                            "low": float(row[3] or 0.0),
                            "close": float(row[4] or 0.0),
                            "pre_close": float(row[5] or 0.0),
                            "vol": float(row[6] or 0.0),
                            "amount": float(row[7] or 0.0),
                        }
                cur_hs = conn.execute(
                    "SELECT trade_date, close FROM hs300_daily WHERE trade_date>=? AND trade_date<=? ORDER BY trade_date",
                    (start8, end8),
                )
                for d_raw, cl in cur_hs.fetchall():
                    d8 = str(d_raw)
                    if len(d8) == 8 and _is_pos_num(cl):
                        hs_map[f"{d8[:4]}-{d8[4:6]}-{d8[6:8]}"] = float(cl)
            finally:
                conn.close()
        except sqlite3.Error:
            pass

    # Overlay fresher hot daily snapshots (`market_data/kline_daily_YYYYMMDD.json`)
    md = root / "market_data"
    if md.is_dir():
        for snap_path in sorted(md.glob("kline_daily_*.json")):
            stem_d8 = snap_path.stem.replace("kline_daily_", "")
            if not (len(stem_d8) == 8 and stem_d8.isdigit()):
                continue
            if stem_d8 < start8 or stem_d8 > end8:
                continue
            d10 = f"{stem_d8[:4]}-{stem_d8[4:6]}-{stem_d8[6:8]}"
            if d10 in bars_map:
                continue
            doc = _read_json_safe(snap_path)
            rows = doc.get("data") if isinstance(doc, dict) else (doc if isinstance(doc, list) else None)
            if isinstance(doc, dict) and isinstance(doc.get("rows"), list):
                rows = doc["rows"]
            if not isinstance(rows, list):
                continue
            for item in rows:
                if not isinstance(item, dict):
                    continue
                code_raw = item.get("ts_code") or item.get("symbol") or item.get("code")
                if code_raw in (ts, sym6) or _sym6(code_raw) == sym6:
                    bars_map[d10] = {
                        "trade_date": d10,
                        "open": float(item.get("open") or 0.0),
                        "high": float(item.get("high") or 0.0),
                        "low": float(item.get("low") or 0.0),
                        "close": float(item.get("close") or 0.0),
                        "pre_close": float(item.get("pre_close") or 0.0),
                        "vol": float(item.get("vol") or 0.0),
                        "amount": float(item.get("amount") or 0.0),
                    }
                    break

    # Overlay HS300 daily cache if present
    hs_cache = _read_json_safe(md / "hs300_daily_cache.json")
    hs_rows = []
    if isinstance(hs_cache, dict):
        for k in ("data", "rows", "bars", "items"):
            if isinstance(hs_cache.get(k), list):
                hs_rows = hs_cache[k]
                break
    elif isinstance(hs_cache, list):
        hs_rows = hs_cache
    for item in hs_rows:
        if not isinstance(item, dict):
            continue
        d10 = _norm_iso_date(item.get("trade_date") or item.get("date"))
        cl = item.get("close")
        if d10 and _is_pos_num(cl) and start_date10 <= d10 <= end_date10 and d10 not in hs_map:
            hs_map[d10] = float(cl)

    bars = [bars_map[d] for d in sorted(bars_map)]
    return bars, hs_map


def _load_domain_positions_and_trades(root: Path, domain: str) -> tuple[list[dict], list[dict]]:
    if domain == "real":
        pos_doc = _read_json_safe(root / "positions.json", {})
        pos_rows = pos_doc.get("positions", []) if isinstance(pos_doc, dict) else (pos_doc if isinstance(pos_doc, list) else [])
        tr_doc = _read_json_safe(root / "trades.json", [])
        tr_rows = tr_doc.get("trades", []) if isinstance(tr_doc, dict) else (tr_doc if isinstance(tr_doc, list) else [])
        return [r for r in pos_rows if isinstance(r, dict)], [r for r in tr_rows if isinstance(r, dict)]
    pos_doc = _read_json_safe(root / "paper_positions.json", {})
    pos_rows = pos_doc.get("positions", []) if isinstance(pos_doc, dict) else (pos_doc if isinstance(pos_doc, list) else [])
    tr_rows, _ = _read_jsonl_safe(root / "paper_trades.jsonl")
    return [r for r in pos_rows if isinstance(r, dict)], tr_rows


def _resolve_active_position(positions: list[dict], *, symbol: str | None, position_id: str | None) -> dict | None:
    for p in positions:
        if p.get("status") != "active":
            continue
        if position_id and p.get("position_id") == position_id:
            return p
        if not position_id and symbol and _sym6(p.get("symbol")) == symbol:
            return p
    return None


def _derive_cycle_id_and_trades(domain: str, pos: dict, all_trades: list[dict]) -> tuple[str, list[dict]]:
    """Derive stable position cycle ID and filter ONLY trades belonging to this open cycle."""
    sym = _sym6(pos.get("symbol")) or str(pos.get("symbol") or "")
    pid = pos.get("position_id")
    sym_trades = [
        (i, t) for i, t in enumerate(all_trades)
        if _sym6(t.get("symbol")) == sym and t.get("action") in ("buy", "sell")
    ]
    if pid:
        matched = [t for _, t in sym_trades if t.get("position_id") == pid]
        if matched:
            return str(pid), matched

    # Walk chronological buy/sell stream to isolate the current unclosed 0->N cycle (EXIT-T02).
    running = 0
    cycle_start_idx = None
    cycle_trades: list[dict] = []
    for i, t in sym_trades:
        qty = int(t.get("shares") or 0)
        if t.get("action") == "buy":
            if running <= 0:
                cycle_start_idx = i
                cycle_trades = []
            running += qty
            cycle_trades.append(t)
        elif t.get("action") == "sell":
            if running > 0:
                cycle_trades.append(t)
            running = max(0, running - qty)
            if running == 0:
                cycle_start_idx = None
                cycle_trades = []

    if pid:
        return str(pid), cycle_trades
    entry_date = _norm_iso_date(pos.get("entry_date") or pos.get("added")) or "unknown"
    idx_tag = str(cycle_start_idx) if cycle_start_idx is not None else "0"
    return f"{domain}:{sym}:{entry_date}:{idx_tag}", cycle_trades


def _extract_trade_fee(t: dict) -> float:
    if _is_num(t.get("fees_estimated_total")):
        return float(t["fees_estimated_total"])
    cf = t.get("confirmed_fill")
    if isinstance(cf, dict) and cf.get("total_fee") not in (None, ""):
        try:
            v = float(cf["total_fee"])
            if math.isfinite(v) and v >= 0:
                return v
        except (ValueError, TypeError):
            pass
    fees = t.get("fees")
    if isinstance(fees, dict) and _is_num(fees.get("total_fee")):
        return float(fees["total_fee"])
    return 0.0


def _resolve_entry_mode(root: Path, domain: str, pos: dict, cycle_trades: list[dict]) -> tuple[str, str]:
    """Never guess missing entry_mode; return ('unknown', 'missing') when untagged (EXIT-T21)."""
    for candidate in (pos.get("entry_mode"), pos.get("strategy_mode")):
        if isinstance(candidate, str) and candidate.strip() in _VALID_ENTRY_MODES:
            return candidate.strip(), "position_field"
    for t in cycle_trades:
        em = t.get("entry_mode") or t.get("strategy_mode")
        if isinstance(em, str) and em.strip() in _VALID_ENTRY_MODES:
            return em.strip(), "trade_field"
    intent = str(pos.get("intent") or "").strip().lower()
    if intent in ("trend_follow", "trend"):
        return "trend", "paper_intent"
    if intent in ("oversold_rebound", "mean_reversion", "short_rebound"):
        return "mean_reversion", "paper_intent"
    if intent in ("quality_mispriced", "value_rebound"):
        return "quality_mispriced", "paper_intent"
    if intent in ("event_catalyst", "catalyst"):
        return "event_catalyst", "paper_intent"

    # Optional explicit check in judgments.jsonl if linked by judgment_id
    jids = {t.get("judgment_id") for t in cycle_trades if isinstance(t.get("judgment_id"), str) and t.get("judgment_id")}
    if jids:
        jrows, _ = _read_jsonl_safe(root / "judgments.jsonl")
        for j in jrows:
            if j.get("judgment_id") in jids:
                jm = j.get("entry_mode") or j.get("strategy_mode")
                if isinstance(jm, str) and jm.strip() in _VALID_ENTRY_MODES:
                    return jm.strip(), "judgment_ledger"
    return "unknown", "missing"


def _compute_ex_right_path(
    sym6: str,
    bars: list[dict],
    hs_map: dict[str, float],
    *,
    entry_date: str,
    entry_price: float,
    entry_time_precision: str,
    cycle_trades: list[dict],
    current_shares: int,
    avg_cost: float,
    current_price: float | None,
    quote_date: str | None,
) -> dict:
    """Compute ex-right adjusted watermarks, conservative day-0 HWM, and dual-track PnL/giveback."""
    realized_net_pnl = 0.0
    cum_buy_amt = 0.0
    cum_buy_fees = 0.0
    cum_sell_amt = 0.0
    cum_sell_fees = 0.0
    trades_by_day: dict[str, list[dict]] = {}
    for t in cycle_trades:
        td = _norm_iso_date(t.get("date") or t.get("trade_date")) or entry_date
        trades_by_day.setdefault(td, []).append(t)
        px = float(t.get("price") or 0.0)
        sh = int(t.get("shares") or 0)
        fee = _extract_trade_fee(t)
        if t.get("action") == "buy":
            cum_buy_amt += px * sh
            cum_buy_fees += fee
        elif t.get("action") == "sell":
            cum_sell_amt += px * sh
            cum_sell_fees += fee
            if _is_num(t.get("pnl")):
                realized_net_pnl += float(t["pnl"])
            else:
                realized_net_pnl += (px * sh - fee) - (avg_cost * sh)

    if cum_buy_amt == 0.0 and current_shares > 0:
        cum_buy_amt = avg_cost * current_shares

    # Build pre_close-chained cumulative factor anchored at entry_date = 1.0 (EXIT-T07)
    cum_adj = 1.0
    prev_raw_close: float | None = None
    corp_actions: list[dict] = []
    hwm_adj = entry_price if _is_pos_num(entry_price) else 0.0
    hwm_date = entry_date
    lwm_adj = entry_price if _is_pos_num(entry_price) else float("inf")
    lwm_date = entry_date
    entry_day_high_excluded = False

    running_sh = 0
    running_cash_flow = 0.0
    peak_cycle_net_pnl = 0.0
    peak_cycle_date = entry_date
    trading_days = 0
    hs_entry = None
    hs_latest = None
    prev_bar_close = None

    for i, bar in enumerate(bars):
        d = bar["trade_date"]
        if d < entry_date:
            if _is_pos_num(bar.get("close")):
                prev_raw_close = float(bar["close"])
            continue
        if d in hs_map:
            if hs_entry is None:
                hs_entry = hs_map[d]
            hs_latest = hs_map[d]

        # Ex-right adjustment relative to prior trading bar
        raw_pre = float(bar.get("pre_close") or 0.0)
        if prev_raw_close is not None and raw_pre > 0 and abs(raw_pre - prev_raw_close) > _EX_RIGHT_TOL:
            ratio = raw_pre / prev_raw_close
            if _EX_RIGHT_MIN < ratio < _EX_RIGHT_MAX:
                cum_adj = cum_adj / ratio
                if running_sh > 0:
                    running_sh = running_sh / ratio
                corp_actions.append({
                    "trade_date": d,
                    "prev_close": round(prev_raw_close, 4),
                    "ex_pre_close": round(raw_pre, 4),
                    "factor_ratio": round(ratio, 6),
                })

        if bar.get("vol", 0.0) > 0 or _is_pos_num(bar.get("close")):
            trading_days += 1

        # Apply same-day fills to running economic PnL tracker
        for t in trades_by_day.get(d, []):
            sh = int(t.get("shares") or 0)
            px = float(t.get("price") or 0.0)
            fee = _extract_trade_fee(t)
            if t.get("action") == "buy":
                running_sh += sh
                running_cash_flow -= (px * sh + fee)
            elif t.get("action") == "sell":
                running_sh = max(0, running_sh - sh)
                running_cash_flow += (px * sh - fee)

        cl = float(bar.get("close") or 0.0)
        hi = float(bar.get("high") or cl)
        lo = float(bar.get("low") or cl)
        if _is_pos_num(cl):
            prev_raw_close = cl
            prev_bar_close = cl
        adj_cl = cl * cum_adj if _is_pos_num(cl) else None
        adj_hi = hi * cum_adj if _is_pos_num(hi) else adj_cl
        adj_lo = lo * cum_adj if _is_pos_num(lo) else adj_cl

        # Conservative entry-day extreme boundary when fill timestamp is date_only (EXIT-T08)
        if d == entry_date and entry_time_precision == "date_only":
            if _is_pos_num(adj_hi) and _is_pos_num(adj_cl) and adj_hi > max(entry_price, adj_cl):
                entry_day_high_excluded = True
            cand_hi = max(entry_price, adj_cl or entry_price)
            cand_lo = min(entry_price, adj_cl or entry_price)
        else:
            cand_hi = adj_hi
            cand_lo = adj_lo

        if _is_pos_num(cand_hi) and cand_hi >= hwm_adj:
            hwm_adj = cand_hi
            hwm_date = d
        if _is_pos_num(cand_lo) and cand_lo <= lwm_adj:
            lwm_adj = cand_lo
            lwm_date = d

        # Cycle net PnL at close (or conservative day-0)
        if cycle_trades and running_sh >= 0 and _is_pos_num(cl):
            mark_sh = running_sh
            mark_gross = mark_sh * cl
            est_exit_fee = _approx_sell_fee(sym6, mark_gross) if mark_sh > 0 else 0.0
            cyc_net = running_cash_flow + (mark_gross - est_exit_fee)
            if cyc_net > peak_cycle_net_pnl:
                peak_cycle_net_pnl = cyc_net
                peak_cycle_date = d
        elif not cycle_trades and current_shares > 0 and _is_pos_num(cand_hi):
            est_net = (cand_hi - entry_price) * current_shares - _approx_sell_fee(sym6, cand_hi * current_shares)
            if est_net > peak_cycle_net_pnl:
                peak_cycle_net_pnl = est_net
                peak_cycle_date = d

    # Incorporate live current_price if provided
    cur_raw = float(current_price) if _is_pos_num(current_price) else prev_bar_close
    cur_adj = (cur_raw * cum_adj) if _is_pos_num(cur_raw) else None
    if _is_pos_num(cur_adj):
        if cur_adj > hwm_adj:
            hwm_adj = cur_adj
            hwm_date = quote_date or hwm_date
        if cur_adj < lwm_adj:
            lwm_adj = cur_adj
            lwm_date = quote_date or lwm_date

    if lwm_adj == float("inf"):
        lwm_adj = entry_price

    # Single-share adjusted MFE/MAE & drawdown from peak
    mfe_pct = ((hwm_adj / entry_price) - 1.0) * 100.0 if _is_pos_num(entry_price) else 0.0
    mae_pct = ((lwm_adj / entry_price) - 1.0) * 100.0 if _is_pos_num(entry_price) else 0.0
    price_dd_from_peak_pct = (
        ((hwm_adj - cur_adj) / hwm_adj) * 100.0
        if (_is_pos_num(hwm_adj) and _is_pos_num(cur_adj))
        else 0.0
    )

    # Whole-cycle net economic PnL (realized + unrealized net of estimated exit fee) (EXIT-T20)
    unrealized_net = 0.0
    if current_shares > 0 and _is_pos_num(cur_raw):
        # If corporate action happened but ledger shares/avg_cost have not been split-adjusted yet,
        # mark unrealized PnL on the adjusted same-unit basis to avoid fake -50% split losses.
        mark_px = cur_raw
        if corp_actions and _is_pos_num(avg_cost) and _is_pos_num(cur_adj):
            if abs(cur_raw / avg_cost - 1.0) > 0.15 and abs(cur_adj / avg_cost - 1.0) < abs(cur_raw / avg_cost - 1.0) * 0.5:
                mark_px = cur_adj
        gross_now = current_shares * mark_px
        unrealized_net = (gross_now - _approx_sell_fee(sym6, gross_now)) - (avg_cost * current_shares)
    current_cycle_net = realized_net_pnl + unrealized_net
    if current_cycle_net > peak_cycle_net_pnl:
        peak_cycle_net_pnl = current_cycle_net
        peak_cycle_date = quote_date or peak_cycle_date

    giveback_applicable = peak_cycle_net_pnl > 0
    total_giveback_cny = max(0.0, peak_cycle_net_pnl - current_cycle_net) if giveback_applicable else 0.0
    total_giveback_pct = (total_giveback_cny / peak_cycle_net_pnl * 100.0) if giveback_applicable else 0.0

    # Relative HS300 return
    hs_ret_pct = ((hs_latest / hs_entry) - 1.0) * 100.0 if (_is_pos_num(hs_entry) and _is_pos_num(hs_latest)) else None
    cur_ret_pct = ((cur_adj / entry_price) - 1.0) * 100.0 if (_is_pos_num(cur_adj) and _is_pos_num(entry_price)) else None
    excess_vs_hs300_pct = (cur_ret_pct - hs_ret_pct) if (cur_ret_pct is not None and hs_ret_pct is not None) else None

    return {
        "bars_count": len([b for b in bars if b["trade_date"] >= entry_date]),
        "holding_trading_days": trading_days,
        "corporate_action_detected": bool(corp_actions),
        "corporate_actions": corp_actions,
        "cum_ex_right_factor": round(cum_adj, 6),
        "entry_day_high_excluded": entry_day_high_excluded,
        "current_price_raw": _r4(cur_raw),
        "current_price_adj": _r4(cur_adj),
        "hwm_adj_price": _r4(hwm_adj),
        "hwm_date": hwm_date,
        "lwm_adj_price": _r4(lwm_adj),
        "lwm_date": lwm_date,
        "mfe_pct": _r2(mfe_pct),
        "mae_pct": _r2(mae_pct),
        "price_drawdown_from_peak_pct": _r2(max(0.0, price_dd_from_peak_pct)),
        "current_return_pct": _r2(cur_ret_pct),
        "hs300_return_since_entry_pct": _r2(hs_ret_pct),
        "excess_return_vs_hs300_pct": _r2(excess_vs_hs300_pct),
        "cum_buy_amount_cny": _r2(cum_buy_amt),
        "cum_buy_fees_cny": _r2(cum_buy_fees),
        "cum_sell_amount_cny": _r2(cum_sell_amt),
        "cum_sell_fees_cny": _r2(cum_sell_fees),
        "realized_net_pnl_cny": _r2(realized_net_pnl),
        "unrealized_net_pnl_cny": _r2(unrealized_net),
        "current_cycle_net_pnl_cny": _r2(current_cycle_net),
        "peak_cycle_net_pnl_cny": _r2(peak_cycle_net_pnl),
        "peak_cycle_date": peak_cycle_date,
        "giveback_applicable": giveback_applicable,
        "total_profit_giveback_cny": _r2(total_giveback_cny),
        "total_profit_giveback_pct": _r2(total_giveback_pct),
        "latest_bar": bars[-1] if bars else None,
        "recent_bars": bars[-25:],
    }


def _lot_and_t1_feasibility(sym6: str, current_shares: int, cycle_trades: list[dict], today_iso: str) -> dict:
    min_lot = _board_min_lot(sym6)
    step = _board_lot_step(sym6)
    today_bought = sum(
        int(t.get("shares") or 0)
        for t in cycle_trades
        if t.get("action") == "buy" and _norm_iso_date(t.get("date") or t.get("trade_date")) == today_iso
    )
    sellable_today = max(0, current_shares - today_bought)
    t1_locked = today_bought > 0 and sellable_today < current_shares
    if sellable_today <= 0:
        can_trim = False
        trim_reason = "t_plus_1_locked_zero_sellable"
        exec_actions = ["hold", "needs_evidence", "tighten_stop"]
    elif sellable_today < min_lot * 2 and step >= 100:
        # e.g., 100-share single lot on main/ChiNext board cannot trim half! (EXIT-T06)
        can_trim = False
        trim_reason = "single_lot_cannot_split"
        exec_actions = ["hold", "exit_all", "tighten_stop", "needs_evidence"]
    elif sellable_today <= min_lot:
        can_trim = False
        trim_reason = "at_min_board_lot_cannot_split"
        exec_actions = ["hold", "exit_all", "tighten_stop", "needs_evidence"]
    else:
        can_trim = True
        trim_reason = None
        exec_actions = ["hold", "trim", "exit_all", "tighten_stop", "needs_evidence"]

    trim_half = 0
    if can_trim:
        if step >= 100:
            trim_half = max(min_lot, (sellable_today // 2 // step) * step)
            if sellable_today - trim_half < min_lot:
                trim_half = sellable_today - min_lot
            if trim_half <= 0 or trim_half >= sellable_today:
                can_trim = False
                trim_reason = "residual_below_min_lot"
        else:
            trim_half = sellable_today // 2

    return {
        "board_min_lot": min_lot,
        "board_lot_step": step,
        "current_shares": current_shares,
        "today_bought_shares": today_bought,
        "sellable_shares_today": sellable_today,
        "t_plus_1_locked": t1_locked,
        "can_partial_trim": can_trim,
        "suggested_trim_half_shares": trim_half if can_trim else 0,
        "trim_blocked_reason": trim_reason,
        "executable_actions": exec_actions,
    }


def _reconstruct_ledger_state(rows: list[dict], domain: str, position_id: str) -> tuple[list[dict], list[dict], dict[str, dict]]:
    """Replay append-only events/assessments scoped STRICTLY to `(domain, position_id)`."""
    events_map: dict[str, dict] = {}
    assessments: list[dict] = []
    req_index: dict[str, dict] = {}
    for row in rows:
        if row.get("domain") != domain or row.get("position_id") != position_id:
            continue
        rid = row.get("request_id")
        if isinstance(rid, str) and rid:
            req_index[rid] = row
        rtype = row.get("record_type")
        if rtype == "review_event":
            eid = row.get("event_id")
            if isinstance(eid, str) and eid:
                events_map[eid] = dict(row)
        elif rtype == "event_status_update":
            eid = row.get("event_id")
            if isinstance(eid, str) and eid in events_map:
                events_map[eid]["status"] = row.get("status", events_map[eid].get("status"))
                events_map[eid]["closed_at"] = row.get("updated_at")
                events_map[eid]["closed_by_assessment_id"] = row.get("assessment_id")
        elif rtype == "exit_assessment":
            assessments.append(row)
    open_events = [e for e in events_map.values() if e.get("status") == "open"]
    open_events.sort(key=lambda e: str(e.get("observed_at") or ""))
    assessments.sort(key=lambda a: str(a.get("assessed_at") or ""))
    return open_events, assessments, req_index


def _derive_due_event(domain: str, sym: str, position_id: str, latest_assess: dict | None, today_iso: str) -> dict | None:
    if not isinstance(latest_assess, dict):
        return None
    if latest_assess.get("action") != "hold":
        return None
    due = _norm_iso_date(latest_assess.get("next_review_due"))
    if due and today_iso >= due:
        return {
            "event_id": f"derived_due:{position_id}:{due}",
            "trigger_type": "assessment_review_due",
            "domain": domain,
            "symbol": sym,
            "position_id": position_id,
            "status": "open",
            "derived": True,
            "due_date": due,
            "previous_assessment_id": latest_assess.get("assessment_id"),
            "summary": f"续持复核已到期（约定 {due}）",
        }
    return None


def _compute_basis_digest(domain: str, position_id: str, shares: int, plan_version) -> str:
    pv = str(plan_version) if plan_version is not None else "legacy"
    return hashlib.sha256(f"{domain}|{position_id}|{shares}|{pv}".encode("utf-8")).hexdigest()[:16]


def _extract_effective_boundaries(root: Path, domain: str, pos: dict, as_of_dt: datetime) -> dict:
    try:
        src = read_plan_source(root, domain)
        basis = monitoring_basis(pos, src, domain=domain, as_of=as_of_dt)
    except Exception:
        basis = {"status": "legacy", "stop_loss": pos.get("stop_loss"), "target": pos.get("target")}
    return {
        "plan_status": basis.get("status"),
        "plan_version": basis.get("version"),
        "confirmation": basis.get("confirmation") or "intraday",
        "hard_stop": basis.get("stop_loss") if _is_pos_num(basis.get("stop_loss")) else pos.get("stop_loss"),
        "target": basis.get("target") if _is_pos_num(basis.get("target")) else pos.get("target"),
        "structure_price": basis.get("structure_price"),
        "catalyst_review_date": basis.get("catalyst_review_date"),
        "target_action": basis.get("target_action"),
    }


def _build_snapshot_unlocked(
    root: Path,
    *,
    domain: str,
    symbol: str | None = None,
    position_id: str | None = None,
    quote: dict | None = None,
    now=None,
) -> dict:
    if domain not in _VALID_DOMAINS:
        return {"status": "rejected", "reason": "invalid_domain"}
    now_dt = _now_dt(now)
    today_iso = now_dt.date().isoformat()
    sym = _sym6(symbol)
    if not sym and not position_id:
        return {"status": "rejected", "reason": "symbol_or_position_id_required"}

    positions, trades = _load_domain_positions_and_trades(root, domain)
    pos = _resolve_active_position(positions, symbol=sym, position_id=position_id)
    if not pos:
        return {"status": "not_found", "domain": domain, "symbol": sym, "position_id": position_id}

    sym = _sym6(pos.get("symbol")) or str(pos.get("symbol") or "")
    pid, cycle_trades = _derive_cycle_id_and_trades(domain, pos, trades)
    entry_date = _norm_iso_date(pos.get("entry_date") or pos.get("added")) or today_iso
    first_buy = next((t for t in cycle_trades if t.get("action") == "buy"), None)
    exec_at = first_buy.get("executed_at") if isinstance(first_buy, dict) else None
    entry_time_precision = "timestamp" if (isinstance(exec_at, str) and len(exec_at.strip()) >= 16) else "date_only"
    avg_cost = float(pos.get("cost") or 0.0)
    first_buy_px = float(first_buy["price"]) if (isinstance(first_buy, dict) and _is_pos_num(first_buy.get("price"))) else avg_cost
    current_shares = int(pos.get("shares") or 0)
    init_shares = int(first_buy.get("shares") or current_shares) if isinstance(first_buy, dict) else current_shares
    entry_mode, entry_mode_src = _resolve_entry_mode(root, domain, pos, cycle_trades)

    q = quote if isinstance(quote, dict) else {}
    cur_px = None
    for k in ("price", "最新价", "现价", "bid1"):
        if _is_pos_num(q.get(k)):
            cur_px = float(q[k])
            break
    quote_date = _norm_iso_date(q.get("时间戳") or q.get("timestamp") or q.get("date")) or today_iso

    bars, hs_map = _load_daily_series_local(root, sym, entry_date, max(today_iso, quote_date))
    path_metrics = _compute_ex_right_path(
        sym, bars, hs_map,
        entry_date=entry_date,
        entry_price=first_buy_px if _is_pos_num(first_buy_px) else avg_cost,
        entry_time_precision=entry_time_precision,
        cycle_trades=cycle_trades,
        current_shares=current_shares,
        avg_cost=avg_cost,
        current_price=cur_px,
        quote_date=quote_date,
    )
    boundaries = _extract_effective_boundaries(root, domain, pos, now_dt)
    lot_info = _lot_and_t1_feasibility(sym, current_shares, cycle_trades, today_iso)
    cal_days = max(0, (date.fromisoformat(today_iso) - date.fromisoformat(entry_date)).days)

    rows, skipped = _read_jsonl_safe(root / LEDGER_FILENAME)
    open_events, assessments, _ = _reconstruct_ledger_state(rows, domain, pid)
    latest_assess = assessments[-1] if assessments else None
    derived_due = _derive_due_event(domain, sym, pid, latest_assess, today_iso)
    if derived_due is not None:
        open_events.append(derived_due)

    # Catalyst review linkage (read-only)
    cat_summary = None
    try:
        from gl_catalyst_review import fold_catalyst_reviews, summarize_position_catalysts
        _folded_cat = fold_catalyst_reviews(root)
        cat_summary = summarize_position_catalysts(
            root,
            domain=domain,
            position_id=pid,
            plan_catalyst_date=boundaries.get("catalyst_review_date"),
            as_of_date=today_iso,
            folded=_folded_cat,
        )
    except Exception:
        cat_summary = None

    basis_digest = _compute_basis_digest(domain, pid, current_shares, boundaries.get("plan_version"))

    return {
        "status": "ok",
        "as_of": now_dt.isoformat(timespec="seconds"),
        "identity": {
            "domain": domain,
            "symbol": sym,
            "name": pos.get("name"),
            "position_id": pid,
            "basis_digest": basis_digest,
        },
        "entry_snapshot": {
            "entry_date": entry_date,
            "first_fill_at": exec_at,
            "entry_time_precision": entry_time_precision,
            "entry_mode": entry_mode,
            "entry_mode_source": entry_mode_src,
            "initial_shares": init_shares,
            "current_shares": current_shares,
            "avg_cost": _r4(avg_cost),
            "first_buy_price": _r4(first_buy_px),
            "initial_stop_loss": pos.get("stop_loss"),
            "initial_target": pos.get("target"),
            "initial_thesis": pos.get("entry_reason") or pos.get("expectation") or "",
            "fills_count": len(cycle_trades),
        },
        "holding_calendar_days": cal_days,
        "holding_trading_days": path_metrics["holding_trading_days"],
        "position_path": path_metrics,
        "effective_boundaries": boundaries,
        "lot_and_t1": lot_info,
        "catalyst_summary": cat_summary,
        "open_review_events": open_events,
        "open_events_count": len(open_events),
        "latest_assessment": latest_assess,
        "assessments_count": len(assessments),
        "assessment_review_due": derived_due is not None,
        "corrupt_lines_skipped": skipped,
    }


def compact_lifecycle_digest(snapshot: dict) -> dict | None:
    """Return a compact, context-friendly digest suitable for sell_check & daily_pack."""
    if not isinstance(snapshot, dict) or snapshot.get("status") != "ok":
        return None
    ident = snapshot.get("identity") or {}
    entry = snapshot.get("entry_snapshot") or {}
    pm = snapshot.get("position_path") or {}
    lot = snapshot.get("lot_and_t1") or {}
    latest = snapshot.get("latest_assessment") or {}
    return {
        "position_id": ident.get("position_id"),
        "basis_digest": ident.get("basis_digest"),
        "entry_mode": entry.get("entry_mode"),
        "holding_trading_days": snapshot.get("holding_trading_days"),
        "holding_calendar_days": snapshot.get("holding_calendar_days"),
        "mfe_pct": pm.get("mfe_pct"),
        "mae_pct": pm.get("mae_pct"),
        "price_drawdown_from_peak_pct": pm.get("price_drawdown_from_peak_pct"),
        "total_profit_giveback_pct": pm.get("total_profit_giveback_pct"),
        "peak_cycle_net_pnl_cny": pm.get("peak_cycle_net_pnl_cny"),
        "current_cycle_net_pnl_cny": pm.get("current_cycle_net_pnl_cny"),
        "excess_return_vs_hs300_pct": pm.get("excess_return_vs_hs300_pct"),
        "can_partial_trim": lot.get("can_partial_trim"),
        "t_plus_1_locked": lot.get("t_plus_1_locked"),
        "open_events_count": snapshot.get("open_events_count", 0),
        "latest_assessment_action": latest.get("action"),
        "next_review_due": latest.get("next_review_due"),
        "assessment_review_due": bool(snapshot.get("assessment_review_due")),
        "repeated_rationale_warning": bool(latest.get("repeated_rationale_warning")),
    }


def build_position_lifecycle(
    root: str | Path,
    lock,
    *,
    domain: str = "real",
    symbol: str | None = None,
    position_id: str | None = None,
    quote: dict | None = None,
    now=None,
) -> dict:
    root_p = Path(root)
    try:
        with lock.acquire(timeout=5):
            return _build_snapshot_unlocked(
                root_p, domain=domain, symbol=symbol, position_id=position_id, quote=quote, now=now
            )
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError as exc:
        if "symlink" in str(exc):
            return {"status": "rejected", "reason": "symlink_ledger_refused"}
        return {"status": "unavailable", "reason": "ledger_io_error"}


def record_review_event(
    root: str | Path,
    lock,
    *,
    domain: str = "real",
    symbol: str | None = None,
    position_id: str | None = None,
    trigger_type: str,
    summary: str,
    observed_price: float | None = None,
    ref_price: float | None = None,
    step: int = 2,
    request_id: str | None = None,
    observed_at: str | None = None,
    source: str = "manual",
    now=None,
) -> dict:
    if domain not in _VALID_DOMAINS:
        return {"status": "rejected", "reason": "invalid_domain"}
    if not isinstance(trigger_type, str) or not trigger_type.strip():
        return {"status": "rejected", "reason": "trigger_type_required"}
    root_p = Path(root)
    now_dt = _now_dt(now)
    obs_iso = observed_at if (isinstance(observed_at, str) and observed_at.strip()) else now_dt.isoformat(timespec="seconds")
    try:
        with lock.acquire(timeout=5):
            positions, trades = _load_domain_positions_and_trades(root_p, domain)
            pos = _resolve_active_position(positions, symbol=_sym6(symbol), position_id=position_id)
            if not pos:
                return {"status": "not_found", "domain": domain, "symbol": _sym6(symbol)}
            sym = _sym6(pos.get("symbol")) or str(pos.get("symbol") or "")
            pid, _ = _derive_cycle_id_and_trades(domain, pos, trades)
            ledger_path = root_p / LEDGER_FILENAME
            rows, _ = _read_jsonl_safe(ledger_path)
            _, _, req_index = _reconstruct_ledger_state(rows, domain, pid)

            if request_id is not None:
                if not _valid_request_id(request_id):
                    return {"status": "rejected", "reason": "invalid_request_id"}
                rid = request_id.strip()
                if rid in req_index:
                    prev = req_index[rid]
                    if (prev.get("record_type") != "review_event"
                            or prev.get("symbol") != sym
                            or prev.get("trigger_type") != trigger_type.strip()
                            or int(prev.get("step") or 0) != int(step)):
                        return {"status": "conflict", "reason": "request_id_conflict", "request_id": rid}
                    return {
                        "status": "ok",
                        "idempotent_replay": True,
                        "event_id": prev.get("event_id"),
                        "position_id": pid,
                    }
            else:
                rid = f"evt.{domain}.{sym}.{obs_iso[:10]}.{uuid.uuid4().hex[:8]}"

            event_id = f"exevt.{uuid.uuid4().hex[:16]}"
            rec = {
                "record_type": "review_event",
                "event_id": event_id,
                "request_id": rid,
                "domain": domain,
                "symbol": sym,
                "position_id": pid,
                "trigger_type": trigger_type.strip(),
                "step": int(step) if isinstance(step, (int, float)) else 2,
                "summary": str(summary or "").strip()[:300],
                "observed_price": float(observed_price) if _is_pos_num(observed_price) else None,
                "ref_price": float(ref_price) if _is_pos_num(ref_price) else None,
                "observed_at": obs_iso,
                "source": str(source or "manual"),
                "status": "open",
            }
            _append_jsonl(ledger_path, rec)
            return {"status": "ok", "event_id": event_id, "position_id": pid, "symbol": sym, "idempotent_replay": False}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError as exc:
        if "symlink" in str(exc):
            return {"status": "rejected", "reason": "symlink_ledger_refused"}
        return {"status": "unavailable", "reason": "ledger_io_error"}


def record_pulse_exit_event(
    root: str | Path,
    lock,
    *,
    event: dict,
    observed_at: str | None = None,
    now=None,
) -> dict:
    """Idempotent adapter called by `pulse_worker.py` on step >= 2 real/paper holding events."""
    domain = event.get("domain")
    if domain not in _VALID_DOMAINS:
        return {"status": "skipped", "reason": "non_holding_domain"}
    sym = _sym6(event.get("symbol"))
    if not sym:
        return {"status": "skipped", "reason": "missing_symbol"}
    now_dt = _now_dt(now)
    day_iso = _norm_iso_date(observed_at) or now_dt.date().isoformat()
    lk = str(event.get("lockKey") or "")
    trigger_type = lk.split("|")[-1] if "|" in lk else "pulse_trigger"
    step = int(event.get("step") or 2)
    lk_safe = re.sub(r"[^A-Za-z0-9_.:-]", "_", lk)[:60]
    req_id = f"pulse.{day_iso}.{domain}.{sym}.{lk_safe}.s{step}"
    return record_review_event(
        root, lock,
        domain=domain,
        symbol=sym,
        trigger_type=trigger_type,
        summary=str(event.get("summary") or f"Pulse {trigger_type}"),
        observed_price=event.get("price"),
        ref_price=event.get("refPrice"),
        step=step,
        request_id=req_id,
        observed_at=observed_at or now_dt.isoformat(timespec="seconds"),
        source="pulse_engine",
        now=now,
    )


def submit_exit_assessment(
    root: str | Path,
    lock,
    *,
    domain: str = "real",
    symbol: str | None = None,
    position_id: str | None = None,
    params: dict,
    now=None,
) -> dict:
    """Record a formal ExitAssessment with strict continuation & concurrency rules."""
    if not isinstance(params, dict):
        return {"status": "rejected", "reason": "invalid_params"}
    if domain not in _VALID_DOMAINS:
        return {"status": "rejected", "reason": "invalid_domain"}
    action = str(params.get("action") or "").strip()
    if action not in _VALID_ACTIONS:
        return {"status": "rejected", "reason": "invalid_assessment_action", "allowed": list(_VALID_ACTIONS)}
    raw_rid = params.get("request_id")
    if not _valid_request_id(raw_rid):
        return {"status": "rejected", "reason": "invalid_or_missing_request_id"}
    request_id = raw_rid.strip()
    for _fk, _lim in (("forward_thesis", 2000), ("strongest_counter_evidence", 1000), ("what_changed_since_prev", 1000), ("missing_evidence", 1000)):
        _fv = params.get(_fk)
        if _fv is not None and not isinstance(_fv, str):
            return {"status": "rejected", "reason": "invalid_field_type", "field": _fk}
        if isinstance(_fv, str) and len(_fv) > _lim:
            return {"status": "rejected", "reason": "field_too_long", "field": _fk, "max_len": _lim}

    now_dt = _now_dt(now)
    today_iso = now_dt.date().isoformat()
    root_p = Path(root)

    try:
        with lock.acquire(timeout=5):
            snap = _build_snapshot_unlocked(
                root_p, domain=domain, symbol=symbol, position_id=position_id, quote=params.get("quote"), now=now_dt
            )
            if snap.get("status") != "ok":
                return snap

            ident = snap["identity"]
            pid = ident["position_id"]
            sym = ident["symbol"]
            live_digest = ident["basis_digest"]
            ledger_path = root_p / LEDGER_FILENAME
            rows, _ = _read_jsonl_safe(ledger_path)
            open_events, assessments, req_index = _reconstruct_ledger_state(rows, domain, pid)

            # Build normalized semantic digest for idempotent replay vs conflict detection
            semantic_payload = {
                "domain": domain,
                "position_id": pid,
                "action": action,
                "forward_thesis": str(params.get("forward_thesis") or "").strip(),
                "strongest_counter_evidence": str(params.get("strongest_counter_evidence") or "").strip(),
                "protection_stop": params.get("protection_stop"),
                "next_review_due": _norm_iso_date(params.get("next_review_due")),
                "what_changed_since_prev": str(params.get("what_changed_since_prev") or "").strip(),
                "missing_evidence": str(params.get("missing_evidence") or "").strip(),
                "target_remaining_shares": params.get("target_remaining_shares"),
            }
            payload_digest = _canonical_digest(semantic_payload)

            if request_id in req_index:
                prev = req_index[request_id]
                if prev.get("payload_digest") == payload_digest:
                    return {
                        "status": "ok",
                        "idempotent_replay": True,
                        "assessment_id": prev.get("assessment_id"),
                        "position_id": pid,
                        "action": prev.get("action"),
                        "events_closed": prev.get("events_closed", []),
                    }
                return {"status": "conflict", "reason": "request_id_conflict", "request_id": request_id}

            # Optimistic concurrency guard (EXIT-T23): basis_digest is MANDATORY (no missing-bypass).
            supplied_digest = params.get("basis_digest")
            if not isinstance(supplied_digest, str) or not supplied_digest.strip():
                return {
                    "status": "rejected",
                    "reason": "basis_digest_required",
                    "live_basis_digest": live_digest,
                }
            if supplied_digest.strip() != live_digest:
                return {
                    "status": "rejected",
                    "reason": "stale_basis_digest",
                    "expected_basis_digest": supplied_digest.strip(),
                    "live_basis_digest": live_digest,
                }

            # Lot-size feasibility guard (EXIT-T06)
            lot = snap["lot_and_t1"]
            if action == "trim" and not lot.get("can_partial_trim"):
                return {
                    "status": "rejected",
                    "reason": "partial_trim_infeasible_for_lot_size",
                    "trim_blocked_reason": lot.get("trim_blocked_reason"),
                    "executable_actions": lot.get("executable_actions"),
                }

            repeated_warning = False
            prev_hold = next((a for a in reversed(assessments) if a.get("action") == "hold"), None)
            forward_thesis = semantic_payload["forward_thesis"]
            counter_ev = semantic_payload["strongest_counter_evidence"]
            prot_stop = semantic_payload["protection_stop"]
            next_due = semantic_payload["next_review_due"]
            what_changed = semantic_payload["what_changed_since_prev"]
            missing_ev = semantic_payload["missing_evidence"]

            if action == "hold":
                # Strict 5-element continuation discipline (EXIT-T09, EXIT-T22)
                if len(forward_thesis) < 8:
                    return {"status": "rejected", "reason": "missing_or_short_forward_thesis"}
                if len(counter_ev) < 4:
                    return {"status": "rejected", "reason": "missing_strongest_counter_evidence"}
                if not _is_pos_num(prot_stop):
                    return {"status": "rejected", "reason": "invalid_protection_stop"}
                _cur_px_chk = (snap.get("position_path") or {}).get("current_price_raw")
                if _is_pos_num(_cur_px_chk) and float(prot_stop) >= float(_cur_px_chk):
                    return {"status": "rejected", "reason": "protection_stop_at_or_above_current_price", "current_price": _cur_px_chk, "protection_stop": float(prot_stop)}
                _eff_hard_stop = (snap.get("effective_boundaries") or {}).get("hard_stop")
                if _is_pos_num(_eff_hard_stop) and float(prot_stop) + 1e-6 < float(_eff_hard_stop):
                    return {"status": "rejected", "reason": "protection_stop_below_effective_hard_stop", "effective_hard_stop": _eff_hard_stop, "protection_stop": float(prot_stop)}
                if not next_due:
                    return {"status": "rejected", "reason": "invalid_or_unbounded_next_review_due"}
                delta_days = (date.fromisoformat(next_due) - date.fromisoformat(today_iso)).days
                if delta_days <= 0 or delta_days > _MAX_REVIEW_HORIZON_DAYS:
                    return {
                        "status": "rejected",
                        "reason": "invalid_or_unbounded_next_review_due",
                        "max_horizon_days": _MAX_REVIEW_HORIZON_DAYS,
                        "got_delta_days": delta_days,
                    }
                if prev_hold is not None:
                    if len(what_changed) < 6:
                        return {"status": "rejected", "reason": "missing_what_changed_since_prev"}
                    prev_thesis = str(prev_hold.get("forward_thesis") or "")
                    prev_change = str(prev_hold.get("what_changed_since_prev") or "")
                    prev_counter = str(prev_hold.get("strongest_counter_evidence") or "")
                    prev_stop = float(prev_hold.get("protection_stop") or 0.0)
                    sim = _bigram_jaccard(forward_thesis, prev_thesis)
                    change_sim = _bigram_jaccard(what_changed, prev_change)
                    counter_sim = _bigram_jaccard(counter_ev, prev_counter)
                    if sim >= 0.85 and (
                        change_sim >= 0.70
                        or not _has_new_fact_digits(what_changed, f"{prev_thesis} {prev_change}")
                        or (counter_sim >= 0.85 and float(prot_stop) <= prev_stop + 1e-6)
                    ):
                        repeated_warning = True

            if action == "needs_evidence" and len(missing_ev) < 4:
                return {"status": "rejected", "reason": "missing_evidence_description_required"}

            assessment_id = f"exasm.{uuid.uuid4().hex[:16]}"
            assessed_iso = now_dt.isoformat(timespec="seconds")

            # Determine which open review events to close (`needs_evidence` NEVER closes events! EXIT-T10/T13)
            events_closed: list[str] = []
            if action != "needs_evidence":
                req_event_ids = params.get("event_ids")
                if isinstance(req_event_ids, list) and req_event_ids:
                    targets = {str(e) for e in req_event_ids}
                    to_close = [e for e in open_events if e.get("event_id") in targets and not e.get("derived")]
                else:
                    to_close = [e for e in open_events if not e.get("derived")]
                events_closed = [str(e["event_id"]) for e in to_close]

            pm = snap["position_path"]
            asm_rec = {
                "record_type": "exit_assessment",
                "assessment_id": assessment_id,
                "request_id": request_id,
                "payload_digest": payload_digest,
                "basis_digest": live_digest,
                "domain": domain,
                "symbol": sym,
                "position_id": pid,
                "action": action,
                "forward_thesis": forward_thesis or None,
                "strongest_counter_evidence": counter_ev or None,
                "protection_stop": float(prot_stop) if _is_pos_num(prot_stop) else None,
                "next_review_due": next_due,
                "what_changed_since_prev": what_changed or None,
                "missing_evidence": missing_ev or None,
                "target_remaining_shares": params.get("target_remaining_shares"),
                "repeated_rationale_warning": repeated_warning,
                "ref_price_at_assessment": pm.get("current_price_raw"),
                "mfe_pct_at_assessment": pm.get("mfe_pct"),
                "holding_trading_days": snap["holding_trading_days"],
                "entry_mode": snap["entry_snapshot"]["entry_mode"],
                "events_closed": events_closed,
                "assessed_at": assessed_iso,
            }
            _append_jsonl(ledger_path, asm_rec)
            for eid in events_closed:
                _append_jsonl(ledger_path, {
                    "record_type": "event_status_update",
                    "domain": domain,
                    "symbol": sym,
                    "position_id": pid,
                    "event_id": eid,
                    "status": "closed",
                    "assessment_id": assessment_id,
                    "updated_at": assessed_iso,
                })

            # Soft-sync into shadow exit quality ledger (never breaks assessment idempotency)
            quality_sync = None
            if action in ("hold", "trim", "exit_all", "tighten_stop"):
                try:
                    from gl_exit_quality import record_from_assessment_unlocked
                    q_res = record_from_assessment_unlocked(root_p, asm_rec, snap, now_dt=now_dt)
                    quality_sync = q_res.get("quality_id")
                except Exception:
                    quality_sync = None

            return {
                "status": "ok",
                "idempotent_replay": False,
                "assessment_id": assessment_id,
                "position_id": pid,
                "symbol": sym,
                "action": action,
                "basis_digest": live_digest,
                "repeated_rationale_warning": repeated_warning,
                "events_closed": events_closed,
                "events_kept_open": action == "needs_evidence",
                "next_review_due": next_due,
                "quality_id": quality_sync,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError as exc:
        if "symlink" in str(exc):
            return {"status": "rejected", "reason": "symlink_ledger_refused"}
        return {"status": "unavailable", "reason": "ledger_io_error"}


def list_review_events(
    root: str | Path,
    lock,
    *,
    domain: str = "real",
    symbol: str | None = None,
    include_closed: bool = False,
    now=None,
) -> dict:
    root_p = Path(root)
    now_dt = _now_dt(now)
    today_iso = now_dt.date().isoformat()
    sym_filter = _sym6(symbol)
    try:
        with lock.acquire(timeout=5):
            positions, trades = _load_domain_positions_and_trades(root_p, domain)
            active = [p for p in positions if p.get("status") == "active"]
            if sym_filter:
                active = [p for p in active if _sym6(p.get("symbol")) == sym_filter]
            rows, skipped = _read_jsonl_safe(root_p / LEDGER_FILENAME)
            out_events: list[dict] = []
            for p in active:
                sym = _sym6(p.get("symbol")) or ""
                pid, _ = _derive_cycle_id_and_trades(domain, p, trades)
                open_e, assessments, _ = _reconstruct_ledger_state(rows, domain, pid)
                if include_closed:
                    # Gather closed events strictly for active cycle
                    closed_map: dict[str, dict] = {}
                    for r in rows:
                        if r.get("domain") == domain and r.get("position_id") == pid:
                            if r.get("record_type") == "review_event":
                                closed_map[r["event_id"]] = dict(r)
                            elif r.get("record_type") == "event_status_update" and r.get("event_id") in closed_map:
                                closed_map[r["event_id"]]["status"] = r.get("status")
                    out_events.extend(closed_map.values())
                else:
                    out_events.extend(open_e)
                latest_a = assessments[-1] if assessments else None
                due_ev = _derive_due_event(domain, sym, pid, latest_a, today_iso)
                if due_ev is not None:
                    out_events.append(due_ev)
            return {
                "status": "ok",
                "domain": domain,
                "count": len(out_events),
                "events": out_events,
                "corrupt_lines_skipped": skipped,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError as exc:
        if "symlink" in str(exc):
            return {"status": "rejected", "reason": "symlink_ledger_refused"}
        return {"status": "unavailable", "reason": "ledger_io_error"}


def audit_exit_coverage(root: str | Path, lock, *, domain: str = "real", now=None) -> dict:
    root_p = Path(root)
    now_dt = _now_dt(now)
    today_iso = now_dt.date().isoformat()
    try:
        with lock.acquire(timeout=5):
            positions, trades = _load_domain_positions_and_trades(root_p, domain)
            active = [p for p in positions if p.get("status") == "active"]
            rows, skipped = _read_jsonl_safe(root_p / LEDGER_FILENAME)
            items = []
            due_count = 0
            open_total = 0
            repeated_count = 0
            for p in active:
                sym = _sym6(p.get("symbol")) or ""
                pid, _ = _derive_cycle_id_and_trades(domain, p, trades)
                open_e, assessments, _ = _reconstruct_ledger_state(rows, domain, pid)
                latest_a = assessments[-1] if assessments else None
                due_ev = _derive_due_event(domain, sym, pid, latest_a, today_iso)
                if due_ev is not None:
                    open_e.append(due_ev)
                    due_count += 1
                open_total += len(open_e)
                rep = bool(latest_a and latest_a.get("repeated_rationale_warning"))
                if rep:
                    repeated_count += 1
                items.append({
                    "symbol": sym,
                    "name": p.get("name"),
                    "position_id": pid,
                    "open_events_count": len(open_e),
                    "latest_action": latest_a.get("action") if latest_a else None,
                    "next_review_due": latest_a.get("next_review_due") if latest_a else None,
                    "assessment_review_due": due_ev is not None,
                    "repeated_rationale_warning": rep,
                    "assessments_count": len(assessments),
                })
            return {
                "status": "ok",
                "domain": domain,
                "active_positions": len(active),
                "open_events_total": open_total,
                "review_due_count": due_count,
                "repeated_rationale_count": repeated_count,
                "items": items,
                "corrupt_lines_skipped": skipped,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError as exc:
        if "symlink" in str(exc):
            return {"status": "rejected", "reason": "symlink_ledger_refused"}
        return {"status": "unavailable", "reason": "ledger_io_error"}


def exit_lifecycle_command(root: str | Path, lock, *, symbol: str | None = None, params: dict | None = None, now=None) -> dict:
    p = params if isinstance(params, dict) else {}
    action = str(p.get("action") or "snapshot").strip()
    domain = str(p.get("domain") or "real").strip()
    sym = _sym6(symbol or p.get("symbol"))
    pid = p.get("position_id")
    if action == "snapshot":
        snap = build_position_lifecycle(root, lock, domain=domain, symbol=sym, position_id=pid, quote=p.get("quote"), now=now)
        if isinstance(snap, dict) and snap.get("status") == "ok":
            try:
                from gl_growth_archive import recall_active_lessons
                _snap_sym = (snap.get("identity") or {}).get("symbol") or sym
                _snap_ind = (snap.get("identity") or {}).get("industry")
                _al = recall_active_lessons(root, symbol=_snap_sym, industry=_snap_ind, scenario="hold_vs_exit", limit=3)
                if _al:
                    snap["active_lessons"] = _al
            except Exception:
                pass
        return snap
    if action == "list_events":
        return list_review_events(
            root, lock, domain=domain, symbol=sym, include_closed=bool(p.get("include_closed", False)), now=now
        )
    if action == "record_event":
        _step_val = _safe_int(p.get("step"), 2, min_val=1, max_val=10)
        if _step_val is None:
            return {"status": "rejected", "reason": "invalid_numeric_param", "field": "step"}
        return record_review_event(
            root, lock,
            domain=domain, symbol=sym, position_id=pid,
            trigger_type=str(p.get("trigger_type") or "manual_review"),
            summary=str(p.get("summary") or ""),
            observed_price=p.get("observed_price"),
            ref_price=p.get("ref_price"),
            step=_step_val,
            request_id=p.get("request_id"),
            observed_at=p.get("observed_at"),
            source=str(p.get("source") or "manual"),
            now=now,
        )
    if action == "assess":
        return submit_exit_assessment(root, lock, domain=domain, symbol=sym, position_id=pid, params=p, now=now)
    if action == "audit":
        return audit_exit_coverage(root, lock, domain=domain, now=now)
    return {
        "status": "rejected",
        "reason": "unknown_exit_lifecycle_action",
        "allowed": ["snapshot", "list_events", "record_event", "assess", "audit"],
    }
