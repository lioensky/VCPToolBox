"""Isolated shadow exit-quality calibration ledger (`gl_exit_quality.py`).

Tracks BOTH exits AND non-trades (`hold`, `skip_swap`) in `exit_quality_ledger.jsonl`
(NEVER registered in `RealRecoveryStore`, `RecoveryStore`, or `booking_followup_store`).
Zero network access.

Covers GL-EXIT-08 (EXIT-T25, T27, T28, T30):
- Evaluates +5 / +10 / +20 trading-day `hold_increment_net_pct` against contemporaneous
  executable immediate exit-to-cash net value.
- Flags same-day `low <= stop && high >= target` order ambiguity (`EXIT-T27`), using the
  conservative stop-first value as primary metric and disclosing optimistic target-first.
- Blind evaluation contamination guard (`EXIT-T28`): if `blind_stage="I"` with
  `q_revealed_before_i=True`, marks `contaminated=True` and excludes from skill stats.
- Sample gate (`EXIT-T30`): `< 30` valid settled samples ALWAYS returns
  `INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY`.
"""
from __future__ import annotations

import json
import math
import os
import statistics
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from filelock import Timeout

from gl_event_backtest import board_limit_pct
from gl_exit_lifecycle import (
    _EX_RIGHT_MAX,
    _EX_RIGHT_MIN,
    _EX_RIGHT_TOL,
    _approx_sell_fee,
    _is_num,
    _is_pos_num,
    _load_daily_series_local,
    _norm_iso_date,
    _r2,
    _read_jsonl_safe,
    _sym6,
    _valid_request_id,
)

LEDGER_FILENAME = "exit_quality_ledger.jsonl"
_CHINA = timezone(timedelta(hours=8))
_VALID_DECISIONS = ("hold", "trim", "exit_all", "tighten_stop", "skip_swap", "execute_swap")
_HORIZONS = (5, 10, 20)
_MIN_SKILL_SAMPLES = 30


def _now_dt(now=None) -> datetime:
    if isinstance(now, datetime):
        return now.astimezone(_CHINA) if now.tzinfo else now.replace(tzinfo=_CHINA)
    if isinstance(now, (int, float)) and not isinstance(now, bool) and math.isfinite(now):
        return datetime.fromtimestamp(float(now), tz=_CHINA)
    return datetime.now(_CHINA)


def _append_jsonl(path: Path, record: dict) -> None:
    if path.is_symlink():
        raise OSError("symlink_ledger_refused")
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
    with path.open("a", encoding="utf-8") as fh:
        fh.write(line)
        fh.flush()
        os.fsync(fh.fileno())


def _replay_ledger(rows: list[dict]) -> tuple[dict[str, dict], dict[str, dict], int]:
    records: dict[str, dict] = {}
    settlements: dict[str, dict] = {}
    req_index: dict[str, dict] = {}
    for row in rows:
        rtype = row.get("record_type")
        if rtype == "exit_quality_decision":
            qid = row.get("quality_id")
            if isinstance(qid, str) and qid:
                records[qid] = dict(row)
                if row.get("request_id"):
                    req_index[str(row["request_id"])] = row
        elif rtype == "exit_quality_settlement":
            qid = row.get("quality_id")
            if isinstance(qid, str) and qid:
                settlements[qid] = dict(row)
    return records, settlements, len(req_index)


def record_from_assessment_unlocked(root: Path, assessment: dict, snapshot: dict, *, now_dt: datetime) -> dict:
    """Soft helper called inside `submit_exit_assessment` while holding `guanlan.lock`."""
    ident = snapshot.get("identity") or {}
    entry = snapshot.get("entry_snapshot") or {}
    pm = snapshot.get("position_path") or {}
    sym = _sym6(ident.get("symbol")) or ""
    shares = int(entry.get("current_shares") or 0)
    # Never fall back to historical avg_cost for exit-quality decision pricing.
    ref_px = assessment.get("ref_price") if _is_pos_num(assessment.get("ref_price")) else pm.get("current_price_raw")
    if not (_is_pos_num(ref_px) and shares > 0):
        return {"status": "skipped", "reason": "missing_current_price_or_shares"}

    gross = shares * float(ref_px)
    imm_net = gross - _approx_sell_fee(sym, gross)
    qid = f"exq.{uuid.uuid4().hex[:16]}"
    rec = {
        "record_type": "exit_quality_decision",
        "quality_id": qid,
        "request_id": f"from_asm:{assessment.get('assessment_id')}",
        "source_assessment_id": assessment.get("assessment_id"),
        "domain": ident.get("domain") or "real",
        "symbol": sym,
        "position_id": ident.get("position_id"),
        "decision": assessment.get("action"),
        "decision_date": _norm_iso_date(assessment.get("assessed_at")) or now_dt.date().isoformat(),
        "entry_mode": entry.get("entry_mode") or "unknown",
        "shares_at_decision": shares,
        "ref_price": float(ref_px),
        "immediate_exit_net_cny": round(imm_net, 2),
        "protection_stop": assessment.get("protection_stop"),
        "target_price": (snapshot.get("effective_boundaries") or {}).get("target"),
        "blind_stage": None,
        "q_revealed_before_i": False,
        "contaminated": False,
        "recorded_at": now_dt.isoformat(timespec="seconds"),
    }
    _append_jsonl(root / LEDGER_FILENAME, rec)
    return {"status": "ok", "quality_id": qid}


def record_quality_decision(root: str | Path, lock, *, params: dict, now=None) -> dict:
    if not isinstance(params, dict):
        return {"status": "rejected", "reason": "invalid_params"}
    decision = str(params.get("decision") or "").strip()
    if decision not in _VALID_DECISIONS:
        return {"status": "rejected", "reason": "invalid_decision", "allowed": list(_VALID_DECISIONS)}
    sym = _sym6(params.get("symbol"))
    if not sym:
        return {"status": "rejected", "reason": "invalid_symbol"}
    ref_px = params.get("ref_price")
    shares = params.get("shares")
    if not (_is_pos_num(ref_px) and _is_pos_num(shares)) or isinstance(shares, bool) or int(shares) != shares or int(shares) > 100_000_000:
        return {"status": "rejected", "reason": "ref_price_and_integer_shares_required"}
    raw_rid = params.get("request_id")
    if raw_rid is not None:
        if not _valid_request_id(raw_rid):
            return {"status": "rejected", "reason": "invalid_request_id"}
        request_id = raw_rid.strip()
    else:
        request_id = f"exq.{sym}.{uuid.uuid4().hex[:10]}"

    now_dt = _now_dt(now)
    today_iso = now_dt.date().isoformat()
    raw_d = params.get("decision_date")
    if raw_d is not None and str(raw_d).strip() != "":
        decision_date = _norm_iso_date(raw_d)
        if not decision_date:
            return {"status": "rejected", "reason": "invalid_decision_date"}
    else:
        decision_date = today_iso
    if decision_date > today_iso:
        return {"status": "rejected", "reason": "future_decision_date_not_allowed"}

    blind_stage = params.get("blind_stage")
    q_rev_before_i = bool(params.get("q_revealed_before_i", False))
    root_p = Path(root)
    # Time-lock check against post-decision local bars (prevents retroactive cherry-picking / blind cheating)
    post_bars_exist = False
    if decision_date < today_iso:
        post_bars_exist = True
    else:
        _chk_bars, _ = _load_daily_series_local(root_p, sym, decision_date, today_iso)
        if any(b["trade_date"] > decision_date for b in _chk_bars):
            post_bars_exist = True

    if blind_stage == "I" and post_bars_exist:
        return {"status": "rejected", "reason": "retroactive_blind_seal_prohibited"}

    contaminated = bool(params.get("contaminated", False))
    contam_reason = params.get("contamination_reason")
    if blind_stage == "I" and q_rev_before_i:
        contaminated = True
        contam_reason = contam_reason or "q_revealed_before_blind_i"
    elif post_bars_exist:
        contaminated = True
        contam_reason = contam_reason or "retroactive_or_post_outcome_bars_present"

    gross = float(ref_px) * int(shares)
    imm_net = gross - _approx_sell_fee(sym, gross)
    try:
        with lock.acquire(timeout=5):
            ledger = root_p / LEDGER_FILENAME
            rows, _ = _read_jsonl_safe(ledger)
            for r in rows:
                if r.get("record_type") == "exit_quality_decision" and r.get("request_id") == request_id:
                    if (r.get("symbol") != sym
                            or r.get("decision") != decision
                            or r.get("decision_date") != decision_date
                            or int(r.get("shares_at_decision") or 0) != int(shares)
                            or abs(float(r.get("ref_price") or 0.0) - float(ref_px)) > 1e-4):
                        return {"status": "conflict", "reason": "request_id_conflict", "request_id": request_id}
                    return {
                        "status": "ok",
                        "idempotent_replay": True,
                        "quality_id": r.get("quality_id"),
                        "contaminated": bool(r.get("contaminated")),
                    }
            qid = f"exq.{uuid.uuid4().hex[:16]}"
            rec = {
                "record_type": "exit_quality_decision",
                "quality_id": qid,
                "request_id": request_id,
                "domain": str(params.get("domain") or "real"),
                "symbol": sym,
                "position_id": params.get("position_id"),
                "decision": decision,
                "decision_date": decision_date,
                "entry_mode": str(params.get("entry_mode") or "unknown"),
                "shares_at_decision": int(shares),
                "ref_price": float(ref_px),
                "immediate_exit_net_cny": round(imm_net, 2),
                "protection_stop": float(params["protection_stop"]) if _is_pos_num(params.get("protection_stop")) else None,
                "target_price": float(params["target_price"]) if _is_pos_num(params.get("target_price")) else None,
                "blind_stage": blind_stage,
                "q_revealed_before_i": q_rev_before_i,
                "contaminated": contaminated,
                "contamination_reason": contam_reason,
                "recorded_at": now_dt.isoformat(timespec="seconds"),
            }
            _append_jsonl(ledger, rec)
            return {
                "status": "ok",
                "idempotent_replay": False,
                "quality_id": qid,
                "contaminated": contaminated,
                "contamination_reason": contam_reason,
                "immediate_exit_net_cny": rec["immediate_exit_net_cny"],
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError as exc:
        if "symlink" in str(exc):
            return {"status": "rejected", "reason": "symlink_ledger_refused"}
        return {"status": "unavailable", "reason": "ledger_io_error"}

def _evaluate_horizon_from_bars(
    sym: str,
    shares: int,
    imm_net: float,
    future_bars: list[dict],
    horizon: int,
    stop_px: float | None,
    target_px: float | None,
    *,
    d0_close: float | None = None,
) -> dict | None:
    """Compute ex-right adjusted hold_increment_net_pct with gap-down fills, limit-down deferral, and same-day ambiguity (EXIT-T27)."""
    if len(future_bars) < horizon:
        return None
    window = future_bars[:horizon]
    lim = board_limit_pct(sym)
    cum_adj = 1.0
    prev_raw_cl = float(d0_close) if _is_pos_num(d0_close) else None
    ambiguous = False
    stop_hit = False
    target_hit = False
    deferred_limit_down = False
    stop_first_exit_px = None
    target_first_exit_px = None
    pending_stop_defer = False
    constrained_settled = False
    last_adj_cl = None

    for b in window:
        raw_op = float(b.get("open") or b.get("close") or 0.0)
        raw_hi = float(b.get("high") or b.get("close") or 0.0)
        raw_lo = float(b.get("low") or b.get("close") or 0.0)
        raw_cl = float(b.get("close") or 0.0)
        raw_pre = float(b.get("pre_close") or 0.0)
        if prev_raw_cl is not None and raw_pre > 0 and abs(raw_pre - prev_raw_cl) > _EX_RIGHT_TOL:
            ratio = raw_pre / prev_raw_cl
            if _EX_RIGHT_MIN < ratio < _EX_RIGHT_MAX:
                cum_adj = cum_adj / ratio
        if raw_cl > 0:
            prev_raw_cl = raw_cl
        op = raw_op * cum_adj
        hi = raw_hi * cum_adj
        lo = raw_lo * cum_adj
        cl = raw_cl * cum_adj
        last_adj_cl = cl

        # Always finish scanning the full horizon for `unconstrained_close_increment_pct`,
        # locking constrained stop/target exit fills only once when first triggered.
        if constrained_settled:
            continue

        ld_raw = round(raw_pre * (1.0 - lim), 2) if raw_pre > 0 else 0.0
        is_one_word_limit_down = bool(raw_pre > 0 and raw_hi <= raw_lo + 1e-6 and raw_cl <= ld_raw + 0.005)
        if is_one_word_limit_down:
            if (_is_pos_num(stop_px) and lo <= float(stop_px)) or pending_stop_defer:
                pending_stop_defer = True
                deferred_limit_down = True
            continue

        if pending_stop_defer:
            stop_hit = True
            stop_first_exit_px = op if op > 0 else cl
            target_first_exit_px = stop_first_exit_px
            constrained_settled = True
            continue

        hit_s = bool(_is_pos_num(stop_px) and lo > 0 and lo <= float(stop_px))
        hit_t = bool(_is_pos_num(target_px) and hi > 0 and hi >= float(target_px))
        if hit_s and hit_t:
            ambiguous = True
            stop_first_exit_px = min(float(stop_px), op) if op > 0 else float(stop_px)
            target_first_exit_px = max(float(target_px), op) if op > 0 else float(target_px)
            constrained_settled = True
            continue
        if hit_s:
            stop_hit = True
            # Gap-down below stop executes at actual worse open price, never optimistic stop_px!
            fill_px = min(float(stop_px), op) if op > 0 else float(stop_px)
            stop_first_exit_px = fill_px
            target_first_exit_px = fill_px
            constrained_settled = True
            continue
        if hit_t:
            target_hit = True
            fill_px = max(float(target_px), op) if op > 0 else float(target_px)
            stop_first_exit_px = fill_px
            target_first_exit_px = fill_px
            constrained_settled = True
            continue

    if last_adj_cl is None or last_adj_cl <= 0:
        return None

    def _net_diff_pct(exit_px: float) -> float:
        g = shares * exit_px
        net = g - _approx_sell_fee(sym, g)
        return round((net - imm_net) / imm_net * 100.0, 2) if imm_net > 0 else 0.0

    primary_px = stop_first_exit_px if stop_first_exit_px is not None else last_adj_cl
    primary_pct = _net_diff_pct(primary_px)
    opt_pct = _net_diff_pct(target_first_exit_px) if (ambiguous and target_first_exit_px is not None) else primary_pct
    unconstrained_pct = _net_diff_pct(last_adj_cl)

    return {
        "horizon_days": horizon,
        "end_trade_date": window[-1]["trade_date"],
        "hold_increment_net_pct": primary_pct,
        "unconstrained_close_increment_pct": unconstrained_pct,
        "ambiguous_same_day_stop_target": ambiguous,
        "deferred_limit_down": deferred_limit_down,
        "conservative_stop_first_pct": primary_pct if ambiguous else None,
        "optimistic_target_first_pct": opt_pct if ambiguous else None,
        "stop_hit": stop_hit or ambiguous,
        "target_hit": target_hit or ambiguous,
    }

def settle_quality_records(root: str | Path, lock, *, as_of_date: str | None = None, now=None) -> dict:
    root_p = Path(root)
    now_dt = _now_dt(now)
    end_iso = _norm_iso_date(as_of_date) or now_dt.date().isoformat()
    try:
        with lock.acquire(timeout=5):
            ledger = root_p / LEDGER_FILENAME
            rows, skipped = _read_jsonl_safe(ledger)
            records, settlements, _ = _replay_ledger(rows)
            settled_now = 0
            ambiguous_count = 0
            for qid, rec in records.items():
                prev_s = settlements.get(qid)
                if prev_s and prev_s.get("all_settled"):
                    continue
                d0 = _norm_iso_date(rec.get("decision_date"))
                sym = _sym6(rec.get("symbol"))
                if not d0 or not sym:
                    continue
                bars, _ = _load_daily_series_local(root_p, sym, d0, end_iso)
                d0_bars = [b for b in bars if b["trade_date"] == d0]
                d0_close = d0_bars[-1]["close"] if d0_bars else rec.get("ref_price")
                future = [b for b in bars if b["trade_date"] > d0]
                if not future:
                    continue
                horizons_out = {}
                for h in _HORIZONS:
                    ev = _evaluate_horizon_from_bars(
                        sym,
                        int(rec.get("shares_at_decision") or 0),
                        float(rec.get("immediate_exit_net_cny") or 0.0),
                        future, h,
                        rec.get("protection_stop"),
                        rec.get("target_price"),
                        d0_close=d0_close,
                    )
                    if ev is not None:
                        horizons_out[f"d{h}"] = ev
                        if ev.get("ambiguous_same_day_stop_target"):
                            ambiguous_count += 1
                if not horizons_out:
                    continue
                all_done = all(f"d{h}" in horizons_out for h in _HORIZONS)
                s_rec = {
                    "record_type": "exit_quality_settlement",
                    "quality_id": qid,
                    "settled_at": now_dt.isoformat(timespec="seconds"),
                    "as_of_date": end_iso,
                    "horizons": horizons_out,
                    "all_settled": all_done,
                    "any_ambiguous_same_day": any(v.get("ambiguous_same_day_stop_target") for v in horizons_out.values()),
                }
                _append_jsonl(ledger, s_rec)
                settled_now += 1
            return {
                "status": "ok",
                "settled_now": settled_now,
                "ambiguous_same_day_detected": ambiguous_count,
                "total_records": len(records),
                "corrupt_lines_skipped": skipped,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}


def build_quality_report(root: str | Path, lock, *, horizon: int = 20) -> dict:
    h_key = f"d{int(horizon)}" if int(horizon) in _HORIZONS else "d20"
    root_p = Path(root)
    try:
        with lock.acquire(timeout=5):
            rows, skipped = _read_jsonl_safe(root_p / LEDGER_FILENAME)
            records, settlements, _ = _replay_ledger(rows)
            contaminated_excluded = 0
            clean_deltas: list[float] = []
            hold_deltas: list[float] = []
            exit_deltas: list[float] = []
            ambiguous_samples = 0
            by_decision: dict[str, list[float]] = {}

            for qid, rec in records.items():
                if rec.get("contaminated"):
                    contaminated_excluded += 1
                    continue
                s = settlements.get(qid)
                if not s:
                    continue
                h_ev = (s.get("horizons") or {}).get(h_key)
                if not isinstance(h_ev, dict) or not _is_num(h_ev.get("hold_increment_net_pct")):
                    continue
                if h_ev.get("ambiguous_same_day_stop_target"):
                    ambiguous_samples += 1
                delta = float(h_ev["hold_increment_net_pct"])
                dec = str(rec.get("decision") or "unknown")
                # Positive decision quality = holding gained (>0) OR exiting avoided drop (<0)
                if dec in ("hold", "tighten_stop", "skip_swap"):
                    hold_deltas.append(delta)
                    clean_deltas.append(delta)
                elif dec in ("exit_all", "trim", "execute_swap"):
                    exit_deltas.append(-delta)
                    clean_deltas.append(-delta)
                else:
                    clean_deltas.append(0.0)
                by_decision.setdefault(dec, []).append(delta)

            n_valid = len(clean_deltas)
            if n_valid < _MIN_SKILL_SAMPLES:
                verdict = "INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY"
            else:
                mean_all = sum(clean_deltas) / n_valid
                verdict = "POSITIVE_EXIT_HOLD_INCREMENT" if mean_all > 0 else "NON_POSITIVE_INCREMENT"

            return {
                "status": "ok",
                "horizon_days": int(h_key[1:]),
                "verdict": verdict,
                "min_skill_samples": _MIN_SKILL_SAMPLES,
                "total_records": len(records),
                "valid_settled_count": n_valid,
                "contaminated_excluded_count": contaminated_excluded,
                "ambiguous_same_day_count": ambiguous_samples,
                "mean_quality_increment_all_pct": _r2(sum(clean_deltas) / n_valid) if n_valid else None,
                "median_quality_increment_all_pct": _r2(statistics.median(clean_deltas)) if n_valid else None,
                "hold_non_trade": {
                    "n": len(hold_deltas),
                    "mean_hold_increment_net_pct": _r2(sum(hold_deltas) / len(hold_deltas)) if hold_deltas else None,
                    "win_rate_pct": _r2(sum(1 for x in hold_deltas if x > 0) / len(hold_deltas) * 100.0) if hold_deltas else None,
                },
                "exit_actions": {
                    "n": len(exit_deltas),
                    "mean_avoided_loss_net_pct": _r2(sum(exit_deltas) / len(exit_deltas)) if exit_deltas else None,
                    "avoidance_hit_rate_pct": _r2(sum(1 for x in exit_deltas if x > 0) / len(exit_deltas) * 100.0) if exit_deltas else None,
                },
                "by_decision": {
                    k: {"n": len(v), "mean_hold_increment_pct": _r2(sum(v) / len(v))}
                    for k, v in sorted(by_decision.items())
                },
                "corrupt_lines_skipped": skipped,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}


def read_quality_summary_unlocked(root: str | Path, *, horizon: int = 20) -> dict:
    """Lightweight read-only summary for UI routes (never acquires lock or writes)."""
    rows, skipped = _read_jsonl_safe(Path(root) / LEDGER_FILENAME)
    records, settlements, _ = _replay_ledger(rows)
    h_key = f"d{int(horizon)}" if int(horizon) in _HORIZONS else "d20"
    contaminated = sum(1 for r in records.values() if r.get("contaminated"))
    settled = sum(
        1 for qid, r in records.items()
        if not r.get("contaminated") and isinstance((settlements.get(qid) or {}).get("horizons", {}).get(h_key), dict)
    )
    return {
        "total_records": len(records),
        "valid_settled_count": settled,
        "contaminated_excluded_count": contaminated,
        "min_skill_samples": _MIN_SKILL_SAMPLES,
        "verdict": "INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY" if settled < _MIN_SKILL_SAMPLES else "READY_FOR_REVIEW",
        "corrupt_lines_skipped": skipped,
    }


def exit_quality_command(root: str | Path, lock, *, params: dict | None = None, now=None) -> dict:
    p = params if isinstance(params, dict) else {}
    action = str(p.get("action") or "report").strip()
    if action == "record":
        return record_quality_decision(root, lock, params=p, now=now)
    if action == "seal_blind":
        merged = dict(p)
        merged["blind_stage"] = merged.get("blind_stage") or "I"
        return record_quality_decision(root, lock, params=merged, now=now)
    if action == "settle":
        return settle_quality_records(root, lock, as_of_date=p.get("as_of_date"), now=now)
    if action == "report":
        raw_h = p.get("horizon_days", 20)
        if isinstance(raw_h, bool) or not isinstance(raw_h, int) or raw_h not in _HORIZONS:
            return {"status": "rejected", "reason": "invalid_horizon_days", "allowed": list(_HORIZONS)}
        return build_quality_report(root, lock, horizon=raw_h)
    return {
        "status": "rejected",
        "reason": "unknown_exit_quality_action",
        "allowed": ["record", "seal_blind", "settle", "report"],
    }
