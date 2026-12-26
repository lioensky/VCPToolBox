"""GuanLan E-line Phase 1: Independent judgment blind paired evaluation (`gl_blind_eval.py`).

Pure Python, zero heavy top-level imports, strictly isolated from real/paper ledgers.
Stores append-only events under `root / "blind_eval_ledger.jsonl"` and protocol snapshot
under `root / "blind_eval_protocol_v1.json"`.

Core E01/E02 guarantees:
- Whitelist blind fact projection (`build_blind_packet`) + leakage scanner (`check_blind_leakage`).
- Immutable phase `I` (first blind judgment) must be persisted with SHA-256 receipt BEFORE
  branch `H` (reveal Q baseline) or branch `I2` (equal-budget second blind look) is allowed.
- Exact E02 §7 paired delta math: V(a) = a * r_j + (1 - a) * c_j; delta_j = V(H_j) - V(Q_j).
- Full denominator reporting (including 0-diff agreements, pending, untradable, abstained)
  plus equal-veto-count random deletion baseline.
- `min_samples_for_verdict = 30`: below 30 matured paired samples, always descriptive only.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import random
import re
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

from filelock import FileLock, Timeout

CHINA = timezone(timedelta(hours=8))
LEDGER_NAME = "blind_eval_ledger.jsonl"
PROTOCOL_NAME = "blind_eval_protocol_v1.json"
LOCK_NAME = "blind_eval.lock"

PROTOCOL_V1 = {
    "protocol_id": "gl_blind_eval_v1",
    "version": "1.0",
    "main_question": "veto_increment_on_rule_candidates",
    "primary_horizon": 20,
    "diagnostic_horizon": 5,
    "daily_cap": 4,
    "cash_return": 0.0,
    "min_samples_for_verdict": 30,
    "source_buckets": ["rule_candidate", "rule_rejected", "independent_discovery"],
}

_WHITELIST_KEYS = (
    "symbol",
    "as_of_date",
    "close",
    "ma",
    "rsi6",
    "atr14",
    "mv_yi",
    "pe_ttm",
    "pb",
    "pe_percentile",
    "roe",
    "gross_margin",
    "ocf_to_or",
    "capital_flow_summary",
    "events",
    "missing_fields",
    "objective_risks",
)

_FORBIDDEN_SUBSTRINGS = (
    "verdict",
    "failed_gates",
    "q5_verified_pass",
    "screening_scope",
    "recommendation",
    "rule_pass",
    "rule_reject",
    "pass_pool",
    "q_baseline",
)

_STANDALONE_TOKEN_RE = re.compile(r"\b(pass|reject)\b", re.IGNORECASE)
_VALID_SOURCES = frozenset(PROTOCOL_V1["source_buckets"])
_VALID_Q_ACTIONS = frozenset({"include", "exclude"})
_VALID_J_ACTIONS = frozenset({"include", "veto", "wait", "abstain"})
_VALID_BRANCHES = frozenset({"H", "I2"})


def _now_iso() -> str:
    return datetime.now(CHINA).isoformat(timespec="seconds")


def _parse_iso_dt(value: str) -> datetime:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("invalid_iso_timestamp")
    dt = datetime.fromisoformat(value.strip())
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=CHINA)
    return dt.astimezone(CHINA)


def _default_judgment_deadline(as_of_date: str) -> str:
    day = datetime.strptime(as_of_date.strip(), "%Y-%m-%d").date()
    nxt = day + timedelta(days=1)
    while nxt.weekday() >= 5:
        nxt += timedelta(days=1)
    return f"{nxt.isoformat()}T09:25:00+08:00"


def _effective_deadline(seal: dict) -> str:
    raw = seal.get("judgment_deadline")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _default_judgment_deadline(seal["as_of_date"])


def _sha256_obj(obj) -> str:
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _is_finite_pos(val) -> bool:
    return type(val) in (int, float) and math.isfinite(val) and val > 0


def _ensure_protocol(root: Path) -> None:
    proto_path = root / PROTOCOL_NAME
    if proto_path.exists():
        return
    root.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=PROTOCOL_NAME + ".", suffix=".tmp", dir=str(root))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(PROTOCOL_V1, fh, ensure_ascii=False, indent=2)
        os.replace(tmp_name, proto_path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def _blind_lock(root: Path, timeout: float = 10.0) -> FileLock:
    root.mkdir(parents=True, exist_ok=True)
    return FileLock(str(root / LOCK_NAME), timeout=timeout)


def _read_events(root: Path) -> list[dict]:
    path = root / LEDGER_NAME
    if not path.exists():
        return []
    events = []
    for line in path.read_text(encoding="utf-8").splitlines():
        s = line.strip()
        if not s:
            continue
        events.append(json.loads(s))
    return events


def _append_event(root: Path, event: dict) -> dict:
    root.mkdir(parents=True, exist_ok=True)
    _ensure_protocol(root)
    payload = dict(event)
    payload.setdefault("recorded_at", _now_iso())
    digest = _sha256_obj(payload)
    payload["receipt_digest"] = digest
    line = json.dumps(payload, ensure_ascii=False, sort_keys=True) + "\n"
    path = root / LEDGER_NAME
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(line)
        fh.flush()
        os.fsync(fh.fileno())
    return payload


def build_blind_packet(raw_facts: dict, *, opportunity_id: str) -> dict:
    """Build a strict whitelist blind fact packet with opaque handle."""
    if not isinstance(raw_facts, dict):
        raise ValueError("raw_facts must be a dict")
    if not isinstance(opportunity_id, str) or not opportunity_id.strip():
        raise ValueError("opportunity_id must be a non-empty string")
    handle = "op_" + hashlib.sha256(opportunity_id.encode("utf-8")).hexdigest()[:12]
    packet = {"handle": handle}
    for key in _WHITELIST_KEYS:
        if key in raw_facts:
            packet[key] = raw_facts[key]
    return packet


def check_blind_leakage(packet: dict) -> tuple[bool, list[str]]:
    """Scan serialized blind packet for leaked rule verdicts or group hints."""
    leaks: list[str] = []
    serialized = json.dumps(packet, ensure_ascii=False, sort_keys=True)
    lower = serialized.lower()
    for marker in _FORBIDDEN_SUBSTRINGS:
        if marker in lower:
            leaks.append(f"forbidden_marker:{marker}")

    def _walk(obj, path=""):
        if isinstance(obj, dict):
            for k, v in obj.items():
                kl = str(k).strip().lower()
                if kl in ("pass", "reject", "passed", "rejected", "verdict"):
                    leaks.append(f"forbidden_key:{path}{k}")
                _walk(v, f"{path}{k}.")
        elif isinstance(obj, list):
            for i, item in enumerate(obj):
                _walk(item, f"{path}[{i}].")
        elif isinstance(obj, str):
            # Flag standalone PASS / REJECT verdict strings
            if _STANDALONE_TOKEN_RE.search(obj):
                leaks.append(f"forbidden_token:{path.rstrip('.')}")

    _walk(packet)
    dedup = sorted(set(leaks))
    return (len(dedup) == 0, dedup)


def _index_events(events: list[dict]) -> dict[str, dict]:
    by_op: dict[str, dict] = {}
    for ev in events:
        oid = ev.get("opportunity_id")
        if not oid:
            continue
        slot = by_op.setdefault(
            oid, {"seal": None, "I": None, "q_reveal": None, "H": None, "I2": None, "outcomes": {}}
        )
        phase = ev.get("phase")
        if phase == "T0_SEAL":
            slot["seal"] = ev
        elif phase == "Q_REVEAL":
            slot["q_reveal"] = ev
        elif phase in ("I", "H", "I2"):
            slot[phase] = ev
        elif phase == "OUTCOME":
            h = ev.get("horizon")
            if h is not None:
                slot["outcomes"][int(h)] = ev
    return by_op


def seal_opportunity(
    root: str | Path,
    *,
    opportunity_id: str,
    request_id: str,
    symbol: str,
    as_of_date: str,
    source_bucket: str,
    raw_facts: dict,
    q_baseline: dict,
    judgment_deadline: str | None = None,
) -> dict:
    """Seal T0 facts & hidden Q baseline; NEVER returns `q_baseline` to blind caller."""
    root_p = Path(root)
    if source_bucket not in _VALID_SOURCES:
        return {"status": "rejected", "reason": "invalid_source_bucket"}
    if not isinstance(q_baseline, dict) or q_baseline.get("action") not in _VALID_Q_ACTIONS:
        return {"status": "rejected", "reason": "invalid_q_baseline_action"}
    if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}", symbol.strip()):
        return {"status": "rejected", "reason": "invalid_symbol"}
    if not isinstance(as_of_date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", as_of_date.strip()):
        return {"status": "rejected", "reason": "invalid_as_of_date"}
    if not isinstance(request_id, str) or not request_id.strip():
        return {"status": "rejected", "reason": "invalid_request_id"}

    try:
        deadline = (
            _parse_iso_dt(judgment_deadline).isoformat(timespec="seconds")
            if judgment_deadline is not None
            else _default_judgment_deadline(as_of_date.strip())
        )
    except (ValueError, TypeError):
        return {"status": "rejected", "reason": "invalid_judgment_deadline"}

    try:
        with _blind_lock(root_p):
            events = _read_events(root_p)
            by_op = _index_events(events)
            existing = by_op.get(opportunity_id, {}).get("seal")
            if existing is not None:
                if existing.get("request_id") == request_id:
                    return {
                        "status": "replayed",
                        "opportunity_id": opportunity_id,
                        "handle": existing["blind_packet"]["handle"],
                        "blind_status": existing["blind_status"],
                        "leak_warnings": existing.get("leak_warnings", []),
                        "judgment_deadline": _effective_deadline(existing),
                        "blind_packet": existing["blind_packet"],
                        "facts_digest": existing["facts_digest"],
                        "receipt_digest": existing["receipt_digest"],
                    }
                return {"status": "rejected", "reason": "opportunity_already_sealed"}

            packet = build_blind_packet(raw_facts, opportunity_id=opportunity_id)
            is_clean, leaks = check_blind_leakage(packet)
            blind_status = "BLIND_READY" if is_clean else "CONTAMINATED"
            facts_digest = _sha256_obj(packet)

            ev = {
                "phase": "T0_SEAL",
                "protocol_id": PROTOCOL_V1["protocol_id"],
                "opportunity_id": opportunity_id,
                "request_id": request_id,
                "symbol": symbol.strip(),
                "as_of_date": as_of_date.strip(),
                "judgment_deadline": deadline,
                "source_bucket": source_bucket,
                "blind_status": blind_status,
                "leak_warnings": leaks,
                "facts_digest": facts_digest,
                "blind_packet": packet,
                "q_baseline": {
                    "action": q_baseline["action"],
                    "policy_version": str(q_baseline.get("policy_version", "unknown")),
                    "entry_ref": q_baseline.get("entry_ref"),
                    "stop_loss": q_baseline.get("stop_loss"),
                    "target": q_baseline.get("target"),
                },
            }
            saved = _append_event(root_p, ev)
    except Timeout:
        return {"status": "blocked", "reason": "blind_ledger_busy"}
    # Intentionally omit q_baseline from return payload to enforce blind phase!
    return {
        "status": "sealed",
        "opportunity_id": opportunity_id,
        "handle": packet["handle"],
        "blind_status": blind_status,
        "leak_warnings": leaks,
        "judgment_deadline": deadline,
        "blind_packet": packet,
        "facts_digest": facts_digest,
        "receipt_digest": saved["receipt_digest"],
    }


def record_first_judgment(
    root: str | Path,
    *,
    opportunity_id: str,
    request_id: str,
    action: str,
    thesis: str,
    counterevidence: str,
    falsifier: str,
    horizon_days: int = 20,
    evidence_refs: list | None = None,
    confidence_basis: str | None = None,
    evaluated_at: str | None = None,
) -> dict:
    """Record immutable phase `I` (first blind judgment) before deadline and reveal."""
    root_p = Path(root)
    if action not in _VALID_J_ACTIONS:
        return {"status": "rejected", "reason": "invalid_action"}
    if not isinstance(request_id, str) or not request_id.strip():
        return {"status": "rejected", "reason": "invalid_request_id"}
    for label, txt in (("thesis", thesis), ("counterevidence", counterevidence), ("falsifier", falsifier)):
        if not isinstance(txt, str) or not txt.strip():
            return {"status": "rejected", "reason": f"missing_{label}"}

    try:
        with _blind_lock(root_p):
            by_op = _index_events(_read_events(root_p))
            slot = by_op.get(opportunity_id)
            if not slot or slot["seal"] is None:
                return {"status": "rejected", "reason": "opportunity_not_sealed"}
            if slot["I"] is not None:
                if slot["I"].get("request_id") == request_id:
                    return {
                        "status": "replayed",
                        "opportunity_id": opportunity_id,
                        "phase": "I",
                        "action": slot["I"]["action"],
                        "blind_status": slot["I"]["blind_status"],
                        "receipt_digest": slot["I"]["receipt_digest"],
                    }
                return {"status": "rejected", "reason": "first_judgment_immutable"}

            if slot["seal"].get("blind_status") != "BLIND_READY":
                return {"status": "rejected", "reason": "opportunity_contaminated"}
            if slot["outcomes"]:
                return {"status": "rejected", "reason": "outcome_already_recorded"}
            deadline_str = _effective_deadline(slot["seal"])
            try:
                eval_dt = _parse_iso_dt(evaluated_at if evaluated_at is not None else _now_iso())
                deadline_dt = _parse_iso_dt(deadline_str)
            except (ValueError, TypeError):
                return {"status": "rejected", "reason": "invalid_evaluated_at"}
            if eval_dt > deadline_dt:
                return {
                    "status": "rejected",
                    "reason": "judgment_deadline_passed",
                    "judgment_deadline": deadline_str,
                }
            eval_iso = eval_dt.isoformat(timespec="seconds")

            ev = {
                "phase": "I",
                "opportunity_id": opportunity_id,
                "request_id": request_id,
                "recorded_at": eval_iso,
                "facts_digest": slot["seal"]["facts_digest"],
                "blind_status": slot["seal"]["blind_status"],
                "action": action,
                "thesis": thesis.strip(),
                "counterevidence": counterevidence.strip(),
                "falsifier": falsifier.strip(),
                "horizon_days": int(horizon_days),
                "evidence_refs": list(evidence_refs or []),
                "confidence_basis": confidence_basis,
            }
            saved = _append_event(root_p, ev)
    except Timeout:
        return {"status": "blocked", "reason": "blind_ledger_busy"}
    return {
        "status": "recorded",
        "opportunity_id": opportunity_id,
        "phase": "I",
        "action": action,
        "blind_status": saved["blind_status"],
        "receipt_digest": saved["receipt_digest"],
    }


def reveal_q_baseline(
    root: str | Path,
    *,
    opportunity_id: str,
    request_id: str,
    evaluated_at: str | None = None,
) -> dict:
    """Explicitly reveal hidden Q baseline AFTER phase `I` and BEFORE committing branch `H`."""
    root_p = Path(root)
    if not isinstance(request_id, str) or not request_id.strip():
        return {"status": "rejected", "reason": "invalid_request_id"}

    try:
        with _blind_lock(root_p):
            by_op = _index_events(_read_events(root_p))
            slot = by_op.get(opportunity_id)
            if not slot or slot["seal"] is None:
                return {"status": "rejected", "reason": "opportunity_not_sealed"}
            if slot["q_reveal"] is not None:
                if slot["q_reveal"].get("request_id") == request_id:
                    return {
                        "status": "replayed",
                        "opportunity_id": opportunity_id,
                        "phase": "Q_REVEAL",
                        "q_baseline": slot["seal"]["q_baseline"],
                        "first_judgment": {
                            "action": slot["I"]["action"] if slot["I"] else None,
                            "thesis": slot["I"]["thesis"] if slot["I"] else None,
                            "receipt_digest": slot["I"]["receipt_digest"] if slot["I"] else None,
                        },
                        "receipt_digest": slot["q_reveal"]["receipt_digest"],
                    }
                return {"status": "rejected", "reason": "baseline_already_revealed"}

            if slot["seal"].get("blind_status") != "BLIND_READY":
                return {"status": "rejected", "reason": "opportunity_contaminated"}
            if slot["I"] is None:
                return {"status": "rejected", "reason": "first_judgment_required_before_reveal"}
            if slot["outcomes"]:
                return {"status": "rejected", "reason": "outcome_already_recorded"}
            deadline_str = _effective_deadline(slot["seal"])
            try:
                eval_dt = _parse_iso_dt(evaluated_at if evaluated_at is not None else _now_iso())
                deadline_dt = _parse_iso_dt(deadline_str)
            except (ValueError, TypeError):
                return {"status": "rejected", "reason": "invalid_evaluated_at"}
            if eval_dt > deadline_dt:
                return {
                    "status": "rejected",
                    "reason": "judgment_deadline_passed",
                    "judgment_deadline": deadline_str,
                }
            eval_iso = eval_dt.isoformat(timespec="seconds")

            ev = {
                "phase": "Q_REVEAL",
                "opportunity_id": opportunity_id,
                "request_id": request_id,
                "recorded_at": eval_iso,
                "first_judgment_digest": slot["I"]["receipt_digest"],
            }
            saved = _append_event(root_p, ev)
            return {
                "status": "revealed",
                "opportunity_id": opportunity_id,
                "phase": "Q_REVEAL",
                "q_baseline": slot["seal"]["q_baseline"],
                "first_judgment": {
                    "action": slot["I"]["action"],
                    "thesis": slot["I"]["thesis"],
                    "receipt_digest": slot["I"]["receipt_digest"],
                },
                "receipt_digest": saved["receipt_digest"],
            }
    except Timeout:
        return {"status": "blocked", "reason": "blind_ledger_busy"}


def reveal_and_record_comparison(
    root: str | Path,
    *,
    opportunity_id: str,
    request_id: str,
    branch: str,
    action: str,
    thesis: str,
    change_reason: str | None = None,
    new_facts: list | None = None,
    evaluated_at: str | None = None,
) -> dict:
    """Record phase `H` (after explicit `reveal_q_baseline`) or `I2` (equal-budget second blind look)."""
    root_p = Path(root)
    if branch not in _VALID_BRANCHES:
        return {"status": "rejected", "reason": "invalid_branch"}
    if action not in _VALID_J_ACTIONS:
        return {"status": "rejected", "reason": "invalid_action"}
    if not isinstance(request_id, str) or not request_id.strip():
        return {"status": "rejected", "reason": "invalid_request_id"}
    if not isinstance(thesis, str) or not thesis.strip():
        return {"status": "rejected", "reason": "missing_thesis"}

    try:
        with _blind_lock(root_p):
            by_op = _index_events(_read_events(root_p))
            slot = by_op.get(opportunity_id)
            if not slot or slot["seal"] is None:
                return {"status": "rejected", "reason": "opportunity_not_sealed"}
            if slot["I"] is None:
                return {"status": "rejected", "reason": "first_judgment_required_before_reveal"}
            existing = slot.get(branch)
            if existing is not None:
                if existing.get("request_id") == request_id:
                    resp = {
                        "status": "replayed",
                        "opportunity_id": opportunity_id,
                        "branch": branch,
                        "action": existing["action"],
                        "receipt_digest": existing["receipt_digest"],
                    }
                    if branch == "H":
                        resp["q_baseline"] = slot["seal"]["q_baseline"]
                    return resp
                return {"status": "rejected", "reason": f"branch_{branch}_already_recorded"}

            if slot["seal"].get("blind_status") != "BLIND_READY":
                return {"status": "rejected", "reason": "opportunity_contaminated"}
            if slot["outcomes"]:
                return {"status": "rejected", "reason": "outcome_already_recorded"}
            deadline_str = _effective_deadline(slot["seal"])
            try:
                eval_dt = _parse_iso_dt(evaluated_at if evaluated_at is not None else _now_iso())
                deadline_dt = _parse_iso_dt(deadline_str)
            except (ValueError, TypeError):
                return {"status": "rejected", "reason": "invalid_evaluated_at"}
            if eval_dt > deadline_dt:
                return {
                    "status": "rejected",
                    "reason": "judgment_deadline_passed",
                    "judgment_deadline": deadline_str,
                }
            if branch == "H" and slot["q_reveal"] is None:
                return {
                    "status": "rejected",
                    "reason": "baseline_not_revealed_yet",
                    "hint": "call reveal_q first to view Q baseline before committing H",
                }
            if branch == "I2" and slot["q_reveal"] is not None:
                return {"status": "rejected", "reason": "baseline_already_revealed"}
            eval_iso = eval_dt.isoformat(timespec="seconds")

            ev = {
                "phase": branch,
                "opportunity_id": opportunity_id,
                "request_id": request_id,
                "recorded_at": eval_iso,
                "first_judgment_digest": slot["I"]["receipt_digest"],
                "action": action,
                "thesis": thesis.strip(),
                "changed_from_first": action != slot["I"]["action"],
                "change_reason": (change_reason or "").strip() or None,
                "new_facts": list(new_facts or []),
                "revealed_q": branch == "H",
            }
            if branch == "H":
                ev["q_reveal_digest"] = slot["q_reveal"]["receipt_digest"]
            saved = _append_event(root_p, ev)
            resp = {
                "status": "recorded",
                "opportunity_id": opportunity_id,
                "branch": branch,
                "action": action,
                "changed_from_first": ev["changed_from_first"],
                "receipt_digest": saved["receipt_digest"],
            }
            if branch == "H":
                resp["q_baseline"] = slot["seal"]["q_baseline"]
            return resp
    except Timeout:
        return {"status": "blocked", "reason": "blind_ledger_busy"}


def _to_ts_code(symbol: str) -> str:
    s = symbol.strip().upper()
    if "." in s:
        return s
    if s.startswith(("6", "900", "688", "689")):
        return s + ".SH"
    if s.startswith(("4", "8", "920")):
        return s + ".BJ"
    return s + ".SZ"


def _compute_ex_ratio(prev_raw: float | None, cur_pre: float) -> float:
    if prev_raw is None or prev_raw <= 0 or cur_pre <= 0:
        return 1.0
    if abs(cur_pre - prev_raw) <= 0.015:
        return 1.0
    ratio = cur_pre / prev_raw
    return ratio if 0.2 < ratio < 5.0 else 1.0


def _load_verified_closed_days(root_p: Path, md: Path) -> set[str]:
    closed: set[str] = set()
    cache_path = root_p / "logs" / "trade_cal_cache.json"
    if cache_path.is_file():
        try:
            raw = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for day_k, entry in raw.items():
                    if isinstance(day_k, str) and len(day_k) == 8 and day_k.isdigit():
                        if isinstance(entry, dict) and entry.get("is_open") is False:
                            closed.add(day_k)
        except (OSError, ValueError, TypeError):
            pass
    cal_path = md / "trade_cal.json"
    if cal_path.is_file():
        try:
            doc = json.loads(cal_path.read_text(encoding="utf-8"))
            if isinstance(doc, dict):
                fields = doc.get("fields")
                items = doc.get("items")
                if isinstance(fields, list) and isinstance(items, list) and "cal_date" in fields and "is_open" in fields:
                    d_i = fields.index("cal_date")
                    o_i = fields.index("is_open")
                    for row in items:
                        if isinstance(row, (list, tuple)) and len(row) == len(fields):
                            dk = str(row[d_i]).replace("-", "").strip()
                            if len(dk) == 8 and dk.isdigit() and str(row[o_i]).strip() == "0":
                                closed.add(dk)
                elif isinstance(doc.get("closed_days"), list):
                    for dk in doc["closed_days"]:
                        s = str(dk).replace("-", "").strip()
                        if len(s) == 8 and s.isdigit():
                            closed.add(s)
        except (OSError, ValueError, TypeError):
            pass
    return closed


def _missing_weekdays_between(start_day8: str, end_day8: str, present_days: set[str], verified_closed: set[str]) -> list[str]:
    missing: list[str] = []
    try:
        cur = datetime.strptime(start_day8, "%Y%m%d").date() + timedelta(days=1)
        end = datetime.strptime(end_day8, "%Y%m%d").date()
    except ValueError:
        return []
    while cur <= end:
        if cur.weekday() < 5:
            ds = cur.strftime("%Y%m%d")
            if ds not in present_days and ds not in verified_closed:
                missing.append(ds)
        cur += timedelta(days=1)
    return missing


def _adj_ratio_matches(prev_raw: float, cur_pre: float, prev_adj: float | None, cur_adj: float | None, tol: float = 0.02) -> bool:
    if not (_is_finite_pos(prev_adj) and _is_finite_pos(cur_adj)):
        return False
    expected = float(prev_adj) / float(cur_adj)
    actual = float(cur_pre) / float(prev_raw)
    return abs(actual - expected) <= tol


def settle_blind_outcomes(
    root: str | Path,
    *,
    market_data_dir: str | Path | None = None,
    as_of_date: str | None = None,
    reverify_existing: bool = False,
) -> dict:
    """Settle matured 5d/20d outcomes strictly from local kline_archive (no network).

    Enforces trading-day continuity, bar gap immunity against fake ex-right adjustments,
    optional adj_factor cross-checking, and versioned re-settlement when missing data arrives.
    """
    import kline_archive
    from gl_event_backtest import board_limit_pct, calc_buy_fee, calc_sell_fee

    root_p = Path(root)
    md = Path(market_data_dir) if market_data_dir else (root_p / "market_data")
    all_days = kline_archive.days(md)
    if as_of_date:
        cap = as_of_date.replace("-", "")
        all_days = [d for d in all_days if d <= cap]
    if not all_days:
        return {"status": "unavailable", "reason": "no_local_archive_days", "settled": 0, "resettled": 0}

    all_days_set = set(all_days)
    verified_closed = _load_verified_closed_days(root_p, md)
    horizons = (PROTOCOL_V1["diagnostic_horizon"], PROTOCOL_V1["primary_horizon"])
    day_cache: dict[str, dict[str, tuple]] = {}
    adj_cache: dict[str, dict[str, float]] = {}

    def _get_day_map(day_str: str) -> dict[str, tuple]:
        if day_str in day_cache:
            return day_cache[day_str]
        doc = kline_archive.read(md, day_str, "daily")
        out = {}
        if isinstance(doc, dict):
            fields = doc.get("fields", [])
            if {"ts_code", "open", "close", "pre_close", "vol"}.issubset(fields):
                ts_i = fields.index("ts_code")
                o_i = fields.index("open")
                c_i = fields.index("close")
                p_i = fields.index("pre_close")
                v_i = fields.index("vol")
                for row in doc.get("items", []):
                    if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                        continue
                    out[row[ts_i]] = (row[o_i], row[c_i], row[p_i], row[v_i])
        day_cache[day_str] = out
        return out

    def _get_adj_map(day_str: str) -> dict[str, float]:
        if day_str in adj_cache:
            return adj_cache[day_str]
        out: dict[str, float] = {}
        try:
            doc = kline_archive.read(md, day_str, "adj")
            if isinstance(doc, dict):
                fields = doc.get("fields", [])
                if "ts_code" in fields and "adj_factor" in fields:
                    ts_i = fields.index("ts_code")
                    a_i = fields.index("adj_factor")
                    for row in doc.get("items", []):
                        if isinstance(row, (list, tuple)) and len(row) == len(fields):
                            av = row[a_i]
                            if _is_finite_pos(av):
                                out[row[ts_i]] = float(av)
        except Exception:
            out = {}
        adj_cache[day_str] = out
        return out

    settled_count = 0
    resettled_count = 0
    pending_count = 0
    untradable_count = 0
    missing_count = 0

    try:
        with _blind_lock(root_p):
            by_op = _index_events(_read_events(root_p))

            def _record_outcome(oid: str, horizon: int, prev_ev: dict | None, new_payload: dict) -> None:
                nonlocal resettled_count
                payload = {
                    "phase": "OUTCOME",
                    "opportunity_id": oid,
                    "horizon": horizon,
                    **new_payload,
                }
                if prev_ev is not None:
                    prev_ver = int(prev_ev.get("settlement_version", 1))
                    payload["settlement_version"] = prev_ver + 1
                    payload["supersedes_receipt"] = prev_ev.get("receipt_digest")
                    payload["resettled_from"] = prev_ev.get("outcome_status")
                    resettled_count += 1
                else:
                    payload["settlement_version"] = 1
                _append_event(root_p, payload)

            for oid, slot in sorted(by_op.items()):
                seal = slot.get("seal")
                if seal is None:
                    continue
                seal_day = seal["as_of_date"].replace("-", "")
                future_days = [d for d in all_days if d > seal_day]
                if not future_days:
                    pending_count += len([h for h in horizons if h not in slot["outcomes"]])
                    continue
                ts_code = _to_ts_code(seal["symbol"])
                lim_pct = board_limit_pct(ts_code)
                t0_bar = _get_day_map(seal_day).get(ts_code)
                t0_close = (
                    float(t0_bar[1])
                    if (t0_bar and _is_finite_pos(t0_bar[1]))
                    else (seal.get("blind_packet") or {}).get("close")
                )
                t0_adj = _get_adj_map(seal_day).get(ts_code) if seal_day in all_days_set else None

                for horizon in horizons:
                    prev_ev = slot["outcomes"].get(horizon)
                    if prev_ev is not None:
                        prev_status = prev_ev.get("outcome_status")
                        if prev_status != "data_missing" and not reverify_existing:
                            continue
                    if len(future_days) < horizon:
                        if prev_ev is None:
                            pending_count += 1
                        continue

                    target_exit_day = future_days[horizon - 1]
                    missing_days = _missing_weekdays_between(seal_day, target_exit_day, all_days_set, verified_closed)
                    if missing_days:
                        missing_count += 1
                        if prev_ev is None or prev_ev.get("outcome_status") != "data_missing" or prev_ev.get("missing_reason") != "missing_trading_day_archive" or prev_ev.get("missing_days") != missing_days[:10]:
                            _record_outcome(oid, horizon, prev_ev, {
                                "outcome_status": "data_missing",
                                "missing_reason": "missing_trading_day_archive",
                                "missing_days": missing_days[:10],
                                "entry_day": future_days[0],
                                "exit_day": target_exit_day,
                                "net_return_pct": None,
                            })
                        continue

                    entry_day = future_days[0]
                    em = _get_day_map(entry_day).get(ts_code)
                    if not em or not _is_finite_pos(em[0]) or not _is_finite_pos(em[2]) or not em[3] or em[3] <= 0:
                        missing_count += 1
                        if prev_ev is None or prev_ev.get("outcome_status") != "data_missing" or prev_ev.get("missing_reason") != "missing_entry_day_bar":
                            _record_outcome(oid, horizon, prev_ev, {
                                "outcome_status": "data_missing",
                                "missing_reason": "missing_entry_day_bar",
                                "entry_day": entry_day,
                                "exit_day": target_exit_day,
                                "net_return_pct": None,
                            })
                        continue

                    entry_open, entry_close, entry_pre, _ = em
                    entry_adj = _get_adj_map(entry_day).get(ts_code)
                    if _is_finite_pos(t0_close) and abs(float(entry_pre) - float(t0_close)) > 0.015:
                        if not _adj_ratio_matches(float(t0_close), float(entry_pre), t0_adj, entry_adj):
                            missing_count += 1
                            if prev_ev is None or prev_ev.get("outcome_status") != "data_missing" or prev_ev.get("missing_reason") != "entry_pre_close_mismatch":
                                _record_outcome(oid, horizon, prev_ev, {
                                    "outcome_status": "data_missing",
                                    "missing_reason": "entry_pre_close_mismatch",
                                    "entry_day": entry_day,
                                    "exit_day": target_exit_day,
                                    "net_return_pct": None,
                                })
                            continue

                    limit_up = round(entry_pre * (1.0 + lim_pct), 2)
                    if entry_open >= limit_up - 0.005:
                        untradable_count += 1
                        if prev_ev is None or prev_ev.get("outcome_status") != "untradable_limit_up":
                            _record_outcome(oid, horizon, prev_ev, {
                                "outcome_status": "untradable_limit_up",
                                "entry_day": entry_day,
                                "exit_day": target_exit_day,
                                "net_return_pct": None,
                            })
                        continue

                    # Chain ex-right ratio from day 2..horizon; refuse to fabricate ex-right ratio across missing bars
                    prev_raw = float(entry_close)
                    prev_bar_day = entry_day
                    skipped_bar_since_prev = False
                    gap_missing_reason = None
                    cum_share_mult = 1.0
                    exit_day = None
                    exit_close = None
                    for step_day in future_days[1:horizon]:
                        bm = _get_day_map(step_day).get(ts_code)
                        if not bm or not _is_finite_pos(bm[1]) or not _is_finite_pos(bm[2]) or not bm[3] or bm[3] <= 0:
                            skipped_bar_since_prev = True
                            continue
                        cur_pre = float(bm[2])
                        cur_close = float(bm[1])
                        if abs(cur_pre - prev_raw) > 0.015:
                            prev_adj = _get_adj_map(prev_bar_day).get(ts_code)
                            cur_adj = _get_adj_map(step_day).get(ts_code)
                            if skipped_bar_since_prev:
                                if not _adj_ratio_matches(prev_raw, cur_pre, prev_adj, cur_adj):
                                    gap_missing_reason = "missing_intermediate_stock_bar"
                                    break
                            elif prev_adj is not None and cur_adj is not None:
                                if not _adj_ratio_matches(prev_raw, cur_pre, prev_adj, cur_adj):
                                    gap_missing_reason = "unexplained_pre_close_jump"
                                    break
                        ratio = _compute_ex_ratio(prev_raw, cur_pre)
                        if ratio != 1.0:
                            cum_share_mult /= ratio
                        prev_raw = cur_close
                        prev_bar_day = step_day
                        skipped_bar_since_prev = False
                        if step_day == target_exit_day:
                            ld = round(cur_pre * (1.0 - lim_pct), 2)
                            if float(bm[0]) > ld + 0.005:
                                exit_day = step_day
                                exit_close = cur_close

                    if gap_missing_reason is None and exit_day is None:
                        # Look forward for first tradable close after horizon
                        for extra_day in future_days[horizon:]:
                            extra_missing = _missing_weekdays_between(prev_bar_day, extra_day, all_days_set, verified_closed)
                            if extra_missing:
                                gap_missing_reason = "missing_trading_day_archive"
                                break
                            bm = _get_day_map(extra_day).get(ts_code)
                            if not bm or not _is_finite_pos(bm[1]) or not _is_finite_pos(bm[2]) or not bm[3] or bm[3] <= 0:
                                skipped_bar_since_prev = True
                                continue
                            cur_pre = float(bm[2])
                            cur_close = float(bm[1])
                            if abs(cur_pre - prev_raw) > 0.015:
                                prev_adj = _get_adj_map(prev_bar_day).get(ts_code)
                                cur_adj = _get_adj_map(extra_day).get(ts_code)
                                if skipped_bar_since_prev:
                                    if not _adj_ratio_matches(prev_raw, cur_pre, prev_adj, cur_adj):
                                        gap_missing_reason = "missing_intermediate_stock_bar"
                                        break
                                elif prev_adj is not None and cur_adj is not None:
                                    if not _adj_ratio_matches(prev_raw, cur_pre, prev_adj, cur_adj):
                                        gap_missing_reason = "unexplained_pre_close_jump"
                                        break
                            ratio = _compute_ex_ratio(prev_raw, cur_pre)
                            if ratio != 1.0:
                                cum_share_mult /= ratio
                            prev_raw = cur_close
                            prev_bar_day = extra_day
                            skipped_bar_since_prev = False
                            ld = round(cur_pre * (1.0 - lim_pct), 2)
                            if float(bm[0]) > ld + 0.005:
                                exit_day = extra_day
                                exit_close = cur_close
                                break

                    if gap_missing_reason is not None:
                        missing_count += 1
                        if prev_ev is None or prev_ev.get("outcome_status") != "data_missing" or prev_ev.get("missing_reason") != gap_missing_reason:
                            _record_outcome(oid, horizon, prev_ev, {
                                "outcome_status": "data_missing",
                                "missing_reason": gap_missing_reason,
                                "entry_day": entry_day,
                                "exit_day": target_exit_day,
                                "net_return_pct": None,
                            })
                        continue

                    if exit_day is None or exit_close is None:
                        if skipped_bar_since_prev:
                            missing_count += 1
                            if prev_ev is None or prev_ev.get("outcome_status") != "data_missing" or prev_ev.get("missing_reason") != "missing_exit_day_bar":
                                _record_outcome(oid, horizon, prev_ev, {
                                    "outcome_status": "data_missing",
                                    "missing_reason": "missing_exit_day_bar",
                                    "entry_day": entry_day,
                                    "exit_day": target_exit_day,
                                    "net_return_pct": None,
                                })
                        elif prev_ev is None:
                            pending_count += 1
                        continue

                    # Standard 10,000 CNY notional lot for comparable fee-inclusive opportunity return
                    notional = 10000.0
                    entry_fee = calc_buy_fee(notional)
                    gross_exit = notional * ((exit_close * cum_share_mult) / float(entry_open))
                    exit_fee = calc_sell_fee(gross_exit)
                    net_ret_pct = round(((gross_exit - exit_fee) - (notional + entry_fee)) / (notional + entry_fee) * 100.0, 4)

                    if (prev_ev is not None and reverify_existing
                            and prev_ev.get("outcome_status") == "matured"
                            and prev_ev.get("net_return_pct") == net_ret_pct
                            and prev_ev.get("entry_day") == entry_day
                            and prev_ev.get("exit_day") == exit_day):
                        continue

                    settled_count += 1
                    _record_outcome(oid, horizon, prev_ev, {
                        "outcome_status": "matured",
                        "entry_day": entry_day,
                        "exit_day": exit_day,
                        "entry_price": round(float(entry_open), 4),
                        "exit_price": round(exit_close, 4),
                        "share_multiplier": round(cum_share_mult, 6),
                        "net_return_pct": net_ret_pct,
                    })
    except Timeout:
        return {"status": "blocked", "reason": "blind_ledger_busy", "settled": settled_count, "resettled": resettled_count}

    return {
        "status": "ok",
        "settled": settled_count,
        "resettled": resettled_count,
        "pending": pending_count,
        "untradable": untradable_count,
        "data_missing": missing_count,
    }


def _value_of(action: str, ret_pct: float, cash_ret_pct: float = 0.0) -> float:
    return ret_pct if action == "include" else cash_ret_pct


def build_blind_monthly_report(
    root: str | Path,
    *,
    month: str | None = None,
    random_seed: int = 20261219,
    random_trials: int = 200,
    horizon: int = 20,
    cash_return_pct: float = 0.0,
    as_of_now: str | None = None,
) -> dict:
    """Compute E02 §7 paired evaluation metrics with full denominators and strict blind eligibility."""
    root_p = Path(root)
    by_op = _index_events(_read_events(root_p))
    now_dt = _parse_iso_dt(as_of_now if as_of_now is not None else _now_iso())

    funnel = {
        "total_sealed": 0,
        "clean_blind": 0,
        "contaminated": 0,
        "contaminated_excluded": 0,
        "first_judged": 0,
        "expired_unjudged": 0,
        "late_judgment_excluded": 0,
        "revealed_H": 0,
        "second_blind_I2": 0,
        "abstained": 0,
        "matured_horizon": 0,
        "pending_horizon": 0,
        "untradable": 0,
        "data_missing": 0,
    }

    paired_deltas: list[float] = []
    deltas_by_date: dict[str, list[float]] = {}
    records_by_date: dict[str, list[tuple[float, float, int]]] = {}
    disagree_deltas: list[float] = []
    q_include_returns: list[float] = []
    avoided_losses: list[float] = []
    missed_gains: list[float] = []
    veto_count = 0
    agreements = 0
    i_vs_q_deltas: list[float] = []

    for oid, slot in sorted(by_op.items()):
        seal = slot.get("seal")
        if seal is None:
            continue
        if month and not seal["as_of_date"].startswith(month):
            continue
        funnel["total_sealed"] += 1
        j_i = slot.get("I")
        j_h = slot.get("H")
        j_i2 = slot.get("I2")
        if j_i:
            funnel["first_judged"] += 1
            if j_i.get("action") == "abstain":
                funnel["abstained"] += 1
        if j_h:
            funnel["revealed_H"] += 1
        if j_i2:
            funnel["second_blind_I2"] += 1

        # Contaminated opportunities are tracked in the funnel and strictly excluded from paired metrics.
        if seal.get("blind_status") != "BLIND_READY":
            funnel["contaminated"] += 1
            funnel["contaminated_excluded"] += 1
            continue
        funnel["clean_blind"] += 1

        deadline_dt = _parse_iso_dt(_effective_deadline(seal))
        if j_i is None and now_dt > deadline_dt:
            funnel["expired_unjudged"] += 1

        earliest_out_dt = None
        for out_ev in slot["outcomes"].values():
            raw_ot = out_ev.get("recorded_at")
            if isinstance(raw_ot, str) and raw_ot.strip():
                try:
                    ot = _parse_iso_dt(raw_ot)
                    if earliest_out_dt is None or ot < earliest_out_dt:
                        earliest_out_dt = ot
                except (ValueError, TypeError):
                    pass

        is_late = False
        for jev in (j_i, j_h):
            if jev and isinstance(jev.get("recorded_at"), str) and jev["recorded_at"].strip():
                try:
                    jdt = _parse_iso_dt(jev["recorded_at"])
                    if jdt > deadline_dt or (earliest_out_dt is not None and jdt > earliest_out_dt):
                        is_late = True
                except (ValueError, TypeError):
                    is_late = True
        if is_late:
            funnel["late_judgment_excluded"] += 1
            continue

        out = slot["outcomes"].get(int(horizon))
        if not out:
            funnel["pending_horizon"] += 1
            continue
        st = out.get("outcome_status")
        if st == "untradable_limit_up":
            funnel["untradable"] += 1
            continue
        if st == "data_missing":
            funnel["data_missing"] += 1
            continue
        if st != "matured" or out.get("net_return_pct") is None:
            funnel["pending_horizon"] += 1
            continue
        funnel["matured_horizon"] += 1

        # Main question: veto increment on rule_candidate where Q == "include"
        q_act = seal["q_baseline"]["action"]
        ret_pct = float(out["net_return_pct"])
        if q_act != "include":
            continue

        if j_i and j_i["action"] in ("include", "veto"):
            i_vs_q_deltas.append(_value_of(j_i["action"], ret_pct, cash_return_pct) - ret_pct)

        if not j_h or j_h["action"] not in ("include", "veto"):
            continue
        q_include_returns.append(ret_pct)
        v_h = _value_of(j_h["action"], ret_pct, cash_return_pct)
        v_q = _value_of("include", ret_pct, cash_return_pct)
        delta = v_h - v_q
        paired_deltas.append(delta)
        deltas_by_date.setdefault(seal["as_of_date"], []).append(delta)
        is_veto = 1 if j_h["action"] == "veto" else 0
        records_by_date.setdefault(seal["as_of_date"], []).append((delta, cash_return_pct - ret_pct, is_veto))
        if is_veto:
            veto_count += 1
            disagree_deltas.append(delta)
            if ret_pct < cash_return_pct:
                avoided_losses.append(delta)
            else:
                missed_gains.append(delta)
        else:
            agreements += 1

    n_paired = len(paired_deltas)
    mean_all = (sum(paired_deltas) / n_paired) if n_paired else None
    mean_disagree = (sum(disagree_deltas) / len(disagree_deltas)) if disagree_deltas else None
    mean_i_vs_q = (sum(i_vs_q_deltas) / len(i_vs_q_deltas)) if i_vs_q_deltas else None

    # Exact hypergeometric expectation for equal-veto-count random deletion (zero Monte Carlo noise!).
    # Each candidate has exact deletion probability K / N, so E[delta_random] = (K / N) * mean(c - r_i).
    random_baseline_raw = None
    if n_paired > 0:
        if veto_count == 0:
            random_baseline_raw = 0.0
        elif veto_count == n_paired:
            random_baseline_raw = mean_all
        else:
            mean_cash_diff = sum(cash_return_pct - r for r in q_include_returns) / n_paired
            random_baseline_raw = (veto_count / n_paired) * mean_cash_diff
    random_baseline = round(random_baseline_raw, 4) if random_baseline_raw is not None else None

    skill_over_random_raw = (
        (mean_all - random_baseline_raw)
        if (mean_all is not None and random_baseline_raw is not None)
        else None
    )
    skill_over_random = round(skill_over_random_raw, 4) if skill_over_random_raw is not None else None

    unique_dates = sorted(deltas_by_date)
    unique_symbols = sorted({
        slot["seal"]["symbol"]
        for slot in by_op.values()
        if slot.get("seal") is not None
        and slot.get("seal").get("blind_status") == "BLIND_READY"
        and (not month or slot["seal"]["as_of_date"].startswith(month))
        and slot.get("outcomes", {}).get(int(horizon), {}).get("outcome_status") == "matured"
        and slot.get("H") is not None
        and slot.get("H").get("action") in ("include", "veto")
        and slot["seal"]["q_baseline"]["action"] == "include"
    })
    ci95 = None
    skill_ci95 = None
    if len(unique_dates) >= 2:
        boot_rng = random.Random(random_seed + 17)
        boot_means = []
        boot_skills = []
        k_dates = len(unique_dates)
        for _ in range(400):
            picked_dates = [unique_dates[boot_rng.randrange(k_dates)] for _ in range(k_dates)]
            flat_rows = [row for d in picked_dates for row in records_by_date[d]]
            if flat_rows:
                n_b = len(flat_rows)
                mean_d_b = sum(r[0] for r in flat_rows) / n_b
                mean_c_b = sum(r[1] for r in flat_rows) / n_b
                veto_b = sum(r[2] for r in flat_rows)
                boot_means.append(mean_d_b)
                if veto_b == 0:
                    rb_b = 0.0
                elif veto_b == n_b:
                    rb_b = mean_d_b
                else:
                    rb_b = (veto_b / n_b) * mean_c_b
                boot_skills.append(mean_d_b - rb_b)
        if boot_means:
            boot_means.sort()
            lo_idx = int(0.025 * (len(boot_means) - 1))
            hi_idx = int(0.975 * (len(boot_means) - 1))
            ci95 = [round(boot_means[lo_idx], 4), round(boot_means[hi_idx], 4)]
        if boot_skills:
            boot_skills.sort()
            lo_idx = int(0.025 * (len(boot_skills) - 1))
            hi_idx = int(0.975 * (len(boot_skills) - 1))
            skill_ci95 = [round(boot_skills[lo_idx], 4), round(boot_skills[hi_idx], 4)]

    min_n = PROTOCOL_V1["min_samples_for_verdict"]
    min_disagree = int(PROTOCOL_V1.get("min_disagreements_for_verdict", 5))
    min_dates = int(PROTOCOL_V1.get("min_dates_for_verdict", 5))
    maturation_rate = (
        round(funnel["matured_horizon"] / funnel["clean_blind"], 4)
        if funnel["clean_blind"] > 0 else None
    )
    contamination_rate = (
        round(funnel["contaminated"] / funnel["total_sealed"], 4)
        if funnel["total_sealed"] > 0 else None
    )
    max_single_date_share = (
        round(max(len(v) for v in deltas_by_date.values()) / n_paired, 4)
        if (n_paired > 0 and deltas_by_date) else None
    )
    if n_paired < min_n:
        verdict = "INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY"
    elif veto_count == n_paired or veto_count == 0:
        verdict = "NO_POSITIVE_INCREMENT"
    elif veto_count < min_disagree or len(unique_dates) < min_dates:
        verdict = "INSUFFICIENT_DISAGREEMENT_OR_DIVERSITY_DESCRIPTIVE_ONLY"
    elif (
        mean_all is not None
        and mean_all > 1e-9
        and skill_over_random_raw is not None
        and skill_over_random_raw > 1e-9
    ):
        if (
            ci95 is not None
            and ci95[0] > 0
            and skill_ci95 is not None
            and skill_ci95[0] > 0
        ):
            verdict = "POSITIVE_INCREMENT"
        else:
            verdict = "POSITIVE_MEAN_HIGH_UNCERTAINTY"
    else:
        verdict = "NO_POSITIVE_INCREMENT"

    return {
        "status": "ok",
        "protocol_id": PROTOCOL_V1["protocol_id"],
        "month": month,
        "horizon_days": int(horizon),
        "min_samples_for_verdict": min_n,
        "verdict": verdict,
        "funnel": funnel,
        "paired_summary": {
            "matured_paired_count": n_paired,
            "unique_as_of_dates": len(unique_dates),
            "unique_symbols": len(unique_symbols),
            "max_single_date_share": max_single_date_share,
            "agreements_count": agreements,
            "veto_count": veto_count,
            "disagreement_count": veto_count,
            "maturation_rate": maturation_rate,
            "contamination_rate": contamination_rate,
            "avoided_losses_count": len(avoided_losses),
            "missed_gains_count": len(missed_gains),
            "mean_delta_all_pct": round(mean_all, 4) if mean_all is not None else None,
            "mean_delta_disagree_pct": round(mean_disagree, 4) if mean_disagree is not None else None,
            "mean_i_minus_q_pct": round(mean_i_vs_q, 4) if mean_i_vs_q is not None else None,
            "random_baseline_method": "exact_hypergeometric_expectation",
            "random_veto_baseline_pct": random_baseline,
            "skill_over_random_pct": skill_over_random,
            "date_clustered_ci95_pct": ci95,
            "skill_over_random_ci95_pct": skill_ci95,
            "verdict_basis": f"POSITIVE_INCREMENT requires n>={min_n}, disagreements>={min_disagree}, dates>={min_dates}, mean_delta_all_pct>0, skill_over_random_pct>0 (exact expectation), ci95_low>0, and skill_ci95_low>0",
        },
    }


def _latest_pool_file(md: Path, prefix: str, cap_day: str | None = None) -> Path | None:
    if not md.is_dir():
        return None
    cands = []
    for f in md.glob(f"{prefix}*.json"):
        tail = f.stem.split("_")[-1]
        if len(tail) == 8 and tail.isascii() and tail.isdigit():
            if cap_day is None or tail <= cap_day:
                cands.append((tail, f))
    if not cands:
        return None
    cands.sort(key=lambda x: x[0])
    return cands[-1][1]


def _build_local_blind_facts(md: Path, day8: str, syms: list[str]) -> dict[str, dict]:
    """Assemble strict whitelist raw facts from local kline_archive + daily_basic (pre_close chained)."""
    import kline_archive
    from gl_rsi import calc_rsi_wilder

    day_iso = f"{day8[:4]}-{day8[4:6]}-{day8[6:]}"
    ts_map = {_to_ts_code(s): s for s in syms}
    target_ts = set(ts_map)

    basic_by_sym: dict[str, dict] = {}
    bf = md / f"daily_basic_{day8}.json"
    if bf.is_file():
        try:
            doc = json.loads(bf.read_text(encoding="utf-8"))
            fields = doc.get("fields", [])
            idx = {k: i for i, k in enumerate(fields)}
            for row in doc.get("items", []):
                if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                    continue
                ts = row[idx["ts_code"]] if "ts_code" in idx else None
                if ts not in target_ts:
                    continue
                sym = ts_map[ts]
                mv_raw = row[idx["total_mv"]] if "total_mv" in idx else None
                basic_by_sym[sym] = {
                    "close": row[idx["close"]] if "close" in idx else None,
                    "mv_yi": round(float(mv_raw) / 10000.0, 1) if _is_finite_pos(mv_raw) else None,
                    "pe_ttm": round(float(row[idx["pe_ttm"]]), 2) if ("pe_ttm" in idx and type(row[idx["pe_ttm"]]) in (int, float) and math.isfinite(row[idx["pe_ttm"]])) else None,
                    "pb": round(float(row[idx["pb"]]), 2) if ("pb" in idx and type(row[idx["pb"]]) in (int, float) and math.isfinite(row[idx["pb"]])) else None,
                }
        except (OSError, ValueError, TypeError):
            pass

    # Enrich missing pe_ttm/pb from same-day SQLite daily_basic snapshot (read-only; never alias static pe)
    sq_path = md / "research_history_v1.sqlite"
    if sq_path.is_file() and any(
        (basic_by_sym.get(s) or {}).get("pe_ttm") is None
        or (basic_by_sym.get(s) or {}).get("pb") is None
        for s in syms
    ):
        import sqlite3
        con = None
        try:
            con = sqlite3.connect(f"{sq_path.resolve().as_uri()}?mode=ro", uri=True, timeout=5.0)
            for ts, pe_ttm, pb in con.execute(
                "SELECT ts_code, pe_ttm, pb FROM daily_basic WHERE trade_date = ?", (day8,)
            ):
                if ts not in target_ts:
                    continue
                sym = ts_map[ts]
                entry = basic_by_sym.setdefault(
                    sym, {"close": None, "mv_yi": None, "pe_ttm": None, "pb": None}
                )
                if entry.get("pe_ttm") is None and type(pe_ttm) in (int, float) and math.isfinite(pe_ttm):
                    entry["pe_ttm"] = round(float(pe_ttm), 2)
                if entry.get("pb") is None and type(pb) in (int, float) and math.isfinite(pb):
                    entry["pb"] = round(float(pb), 2)
        except sqlite3.Error:
            pass
        finally:
            if con is not None:
                con.close()

    all_days = [d for d in kline_archive.days(md) if d <= day8][-70:]
    last_raw: dict[str, float] = {}
    cum_adj: dict[str, float] = {}
    adj_c: dict[str, list[float]] = {}
    adj_h: dict[str, list[float]] = {}
    adj_l: dict[str, list[float]] = {}
    last_close_raw: dict[str, float] = {}
    same_day_kline_ts: set[str] = set()

    for d in all_days:
        doc = kline_archive.read(md, d, "daily")
        if not isinstance(doc, dict):
            continue
        fields = doc.get("fields", [])
        if not {"ts_code", "close", "pre_close"}.issubset(fields):
            continue
        idx = {k: i for i, k in enumerate(fields)}
        hi_i = idx.get("high")
        lo_i = idx.get("low")
        v_i = idx.get("vol")
        for row in doc.get("items", []):
            if not isinstance(row, (list, tuple)) or len(row) != len(fields):
                continue
            ts = row[idx["ts_code"]]
            if ts not in target_ts:
                continue
            cl = row[idx["close"]]
            pc = row[idx["pre_close"]]
            vol = row[v_i] if v_i is not None else 1
            if not (_is_finite_pos(cl) and _is_finite_pos(pc) and type(vol) in (int, float) and vol > 0):
                continue
            ratio = _compute_ex_ratio(last_raw.get(ts), float(pc))
            cf = cum_adj.get(ts, 1.0)
            if ratio != 1.0:
                cf = cf / ratio
            cum_adj[ts] = cf
            last_raw[ts] = float(cl)
            last_close_raw[ts] = float(cl)
            if d == day8:
                same_day_kline_ts.add(ts)
            adj_c.setdefault(ts, []).append(float(cl) * cf)
            hi = row[hi_i] if (hi_i is not None and _is_finite_pos(row[hi_i])) else cl
            lo = row[lo_i] if (lo_i is not None and _is_finite_pos(row[lo_i])) else cl
            adj_h.setdefault(ts, []).append(float(hi) * cf)
            adj_l.setdefault(ts, []).append(float(lo) * cf)

    facts: dict[str, dict] = {}
    for sym in syms:
        ts = _to_ts_code(sym)
        b = basic_by_sym.get(sym, {})
        ac = adj_c.get(ts) or []
        ah = adj_h.get(ts) or []
        al = adj_l.get(ts) or []
        cf_now = cum_adj.get(ts, 1.0)
        has_same_day_price = bool(ts in same_day_kline_ts or _is_finite_pos(b.get("close")))
        close_val = (last_close_raw.get(ts) if ts in same_day_kline_ts else None) or b.get("close") or last_close_raw.get(ts)
        ma_info = {}
        if len(ac) >= 5:
            ma_info["ma5"] = round((sum(ac[-5:]) / 5.0) / cf_now, 2)
        if len(ac) >= 20:
            ma_info["ma20"] = round((sum(ac[-20:]) / 20.0) / cf_now, 2)
        if len(ac) >= 60:
            ma_info["ma60"] = round((sum(ac[-60:]) / 60.0) / cf_now, 2)
        rsi6 = calc_rsi_wilder(ac, period=6) if len(ac) >= 7 else None
        atr14 = None
        if len(ac) >= 15 and len(ah) == len(ac) and len(al) == len(ac):
            trs = []
            for i in range(len(ac) - 14, len(ac)):
                tr = max(ah[i] - al[i], abs(ah[i] - ac[i - 1]), abs(al[i] - ac[i - 1]))
                trs.append(tr)
            atr14 = round((sum(trs) / 14.0) / cf_now, 3)

        missing = []
        if not _is_finite_pos(close_val):
            missing.append("close")
        if rsi6 is None:
            missing.append("rsi6")
        if b.get("pe_ttm") is None:
            missing.append("pe_ttm")
        if b.get("pb") is None:
            missing.append("pb")
        if b.get("mv_yi") is None:
            missing.append("mv_yi")

        facts[sym] = {
            "symbol": sym,
            "as_of_date": day_iso,
            "close": round(float(close_val), 2) if _is_finite_pos(close_val) else None,
            "same_day_price_verified": has_same_day_price,
            "evidence_complete": bool(has_same_day_price and _is_finite_pos(close_val)),
            "ma": ma_info,
            "rsi6": rsi6,
            "atr14": atr14,
            "mv_yi": b.get("mv_yi"),
            "pe_ttm": b.get("pe_ttm"),
            "pb": b.get("pb"),
            "missing_fields": missing,
        }
    return facts


def seal_from_pool(
    root: str | Path,
    *,
    as_of_date: str | None = None,
    max_count: int | None = None,
    symbols: list[str] | str | None = None,
    market_data_dir: str | Path | None = None,
    sampling_seed: int | None = None,
) -> dict:
    """One-click deterministic stratified blind seal from local `final_pool` + `left_pool` (capped at daily_cap=4)."""
    root_p = Path(root)
    md = Path(market_data_dir) if market_data_dir is not None else (root_p / "market_data")
    if not md.is_dir():
        return {"status": "unavailable", "reason": "market_data_dir_missing"}

    cap_raw = max_count if max_count is not None else PROTOCOL_V1["daily_cap"]
    limit = max(1, min(int(cap_raw), PROTOCOL_V1["daily_cap"]))
    cap_day = str(as_of_date).replace("-", "").strip() if as_of_date else None
    if cap_day and (len(cap_day) != 8 or not cap_day.isdigit()):
        return {"status": "rejected", "reason": "invalid_as_of_date"}

    # Strict date alignment: when caller specifies as_of_date, NEVER silently fall back to an older pool file!
    if cap_day is not None:
        fp_cand = md / f"final_pool_{cap_day}.json"
        lp_cand = md / f"left_pool_{cap_day}.json"
        fp = fp_cand if fp_cand.is_file() else None
        lp = lp_cand if lp_cand.is_file() else None
        if fp is None and lp is None:
            return {
                "status": "unavailable",
                "reason": "pool_not_ready_for_date",
                "as_of_date": f"{cap_day[:4]}-{cap_day[4:6]}-{cap_day[6:]}",
            }
        pool_day8 = cap_day
    else:
        fp_any = _latest_pool_file(md, "final_pool_", None)
        lp_any = _latest_pool_file(md, "left_pool_", None)
        tails = [pf.stem.split("_")[-1] for pf in (fp_any, lp_any) if pf is not None]
        if not tails:
            return {"status": "unavailable", "reason": "no_local_pool_found"}
        pool_day8 = max(tails)
        fp = (md / f"final_pool_{pool_day8}.json") if (md / f"final_pool_{pool_day8}.json").is_file() else None
        lp = (md / f"left_pool_{pool_day8}.json") if (md / f"left_pool_{pool_day8}.json").is_file() else None

    trend_codes: list[str] = []
    trend_set: set[str] = set()
    left_only_codes: list[str] = []
    left_seen: set[str] = set()
    for label, pf in (("trend", fp), ("left", lp)):
        if pf is None:
            continue
        try:
            doc = json.loads(pf.read_text(encoding="utf-8"))
            for row in (doc.get("items") or []):
                if not isinstance(row, dict):
                    continue
                raw_code = str(row.get("code") or row.get("ts_code") or "").strip()[:6]
                if len(raw_code) != 6 or not raw_code.isdigit():
                    continue
                if label == "trend":
                    if raw_code not in trend_set:
                        trend_set.add(raw_code)
                        trend_codes.append(raw_code)
                else:
                    if raw_code not in trend_set and raw_code not in left_seen:
                        left_seen.add(raw_code)
                        left_only_codes.append(raw_code)
        except (OSError, ValueError, TypeError):
            continue

    seen_codes = trend_set | left_seen
    if not pool_day8:
        return {"status": "unavailable", "reason": "no_local_pool_found"}

    sampling_meta: dict
    if symbols is not None:
        raw_syms = symbols.split(",") if isinstance(symbols, str) else list(symbols)
        picked = []
        for s in raw_syms:
            code = str(s).strip()[:6]
            if len(code) == 6 and code.isdigit() and code not in picked:
                picked.append(code)
        selected = picked[:limit]
        sampling_meta = {
            "method": "explicit_symbols",
            "seed": None,
            "trend_pool_size": len(trend_codes),
            "left_only_pool_size": len(left_only_codes),
            "selected_from_trend": sum(1 for c in selected if c in trend_set),
            "selected_from_left": sum(1 for c in selected if c in left_seen),
        }
    else:
        seed = (
            int(sampling_seed)
            if sampling_seed is not None
            else int(hashlib.sha256(f"{PROTOCOL_V1['protocol_id']}:{pool_day8}".encode("utf-8")).hexdigest()[:12], 16)
        )
        rng = random.Random(seed)
        t_shuffled = list(trend_codes)
        l_shuffled = list(left_only_codes)
        rng.shuffle(t_shuffled)
        rng.shuffle(l_shuffled)
        if t_shuffled and l_shuffled:
            q_trend = min(len(t_shuffled), limit // 2)
            q_left = min(len(l_shuffled), limit - q_trend)
            picked_trend = t_shuffled[:q_trend]
            picked_left = l_shuffled[:q_left]
            rem = limit - len(picked_trend) - len(picked_left)
            if rem > 0:
                extra_t = t_shuffled[q_trend:q_trend + rem]
                picked_trend.extend(extra_t)
                rem -= len(extra_t)
            if rem > 0:
                picked_left.extend(l_shuffled[q_left:q_left + rem])
            selected = picked_trend + picked_left
        else:
            selected = (t_shuffled or l_shuffled)[:limit]
        sampling_meta = {
            "method": "stratified_seeded_random",
            "seed": seed,
            "trend_pool_size": len(trend_codes),
            "left_only_pool_size": len(left_only_codes),
            "selected_from_trend": sum(1 for c in selected if c in trend_set),
            "selected_from_left": sum(1 for c in selected if c in left_seen),
        }

    if not selected:
        return {"status": "unavailable", "reason": "no_symbols_to_seal"}

    day_iso = f"{pool_day8[:4]}-{pool_day8[4:6]}-{pool_day8[6:]}"
    facts_map = _build_local_blind_facts(md, pool_day8, selected)
    verified_selected = [s for s in selected if facts_map.get(s, {}).get("evidence_complete") is True]
    skipped_missing_evidence = [s for s in selected if s not in verified_selected]
    if not verified_selected:
        return {
            "status": "unavailable",
            "reason": "same_day_market_evidence_missing",
            "as_of_date": day_iso,
            "missing_evidence_symbols": skipped_missing_evidence,
        }

    sealed_count = 0
    replayed_count = 0
    items_out = []
    for sym in verified_selected:
        oid = f"pool_{pool_day8}_{sym}"
        rid = f"seal.pool.{pool_day8}.{sym}"
        q_action = "include" if sym in seen_codes else "exclude"
        res = seal_opportunity(
            root_p,
            opportunity_id=oid,
            request_id=rid,
            symbol=sym,
            as_of_date=day_iso,
            source_bucket="rule_candidate" if q_action == "include" else "rule_rejected",
            raw_facts=facts_map[sym],
            q_baseline={"action": q_action, "policy_version": "pool_auto_v1"},
        )
        if res.get("status") == "sealed":
            sealed_count += 1
        elif res.get("status") == "replayed":
            replayed_count += 1
        items_out.append({
            "opportunity_id": oid,
            "handle": res.get("handle"),
            "symbol": sym,
            "status": res.get("status"),
            "blind_status": res.get("blind_status"),
            "judgment_deadline": res.get("judgment_deadline"),
            "blind_packet": res.get("blind_packet"),
        })

    return {
        "status": "ok",
        "as_of_date": day_iso,
        "daily_cap": PROTOCOL_V1["daily_cap"],
        "sealed_count": sealed_count,
        "replayed_count": replayed_count,
        "skipped_missing_evidence": skipped_missing_evidence,
        "sampling": sampling_meta,
        "items": items_out,
    }


def list_pending_opportunities(
    root: str | Path,
    *,
    as_of_now: str | None = None,
    include_expired: bool = False,
) -> dict:
    """List BLIND_READY unsettled opportunities strictly omitting hidden Q baseline until `Q_REVEAL`."""
    root_p = Path(root)
    by_op = _index_events(_read_events(root_p))
    now_dt = _parse_iso_dt(as_of_now if as_of_now is not None else _now_iso())

    items: list[dict] = []
    expired_skipped = 0
    for oid, slot in sorted(by_op.items()):
        seal = slot.get("seal")
        if seal is None or seal.get("blind_status") != "BLIND_READY":
            continue
        if slot["outcomes"] or slot["H"] is not None:
            continue
        deadline = _effective_deadline(seal)
        expired = now_dt > _parse_iso_dt(deadline)
        if expired and not include_expired:
            expired_skipped += 1
            continue
        if slot["I"] is None:
            stage = "needs_I"
        elif slot["q_reveal"] is None:
            stage = "needs_reveal_q"
        else:
            stage = "needs_H"
        item = {
            "opportunity_id": oid,
            "handle": seal["blind_packet"]["handle"],
            "symbol": seal["symbol"],
            "as_of_date": seal["as_of_date"],
            "judgment_deadline": deadline,
            "expired": expired,
            "stage": stage,
            "blind_packet": seal["blind_packet"],
        }
        if slot["I"] is not None:
            item["first_judgment"] = {
                "action": slot["I"]["action"],
                "thesis": slot["I"]["thesis"],
                "counterevidence": slot["I"]["counterevidence"],
                "falsifier": slot["I"]["falsifier"],
                "receipt_digest": slot["I"]["receipt_digest"],
            }
        # STRICT LEAK GUARD: expose q_baseline ONLY after explicit Q_REVEAL.
        if slot["q_reveal"] is not None:
            item["q_baseline"] = seal["q_baseline"]
        items.append(item)

    return {
        "status": "ok",
        "as_of_now": now_dt.isoformat(timespec="seconds"),
        "active_count": len(items),
        "expired_skipped": expired_skipped,
        "items": items,
    }


def blind_eval_dispatch(root: str | Path, params: dict | None = None) -> dict:
    """Single dispatcher for `blind_eval` plugin command."""
    p = params if isinstance(params, dict) else {}
    root_p = Path(root)
    action = str(p.get("action", "status")).strip().lower()

    if action == "status":
        by_op = _index_events(_read_events(root_p))
        now_dt = _parse_iso_dt(_now_iso())
        expired_unjudged = sum(
            1 for s in by_op.values()
            if s["seal"] is not None
            and s["seal"].get("blind_status") == "BLIND_READY"
            and s["I"] is None
            and now_dt > _parse_iso_dt(_effective_deadline(s["seal"]))
        )
        return {
            "status": "ok",
            "protocol": PROTOCOL_V1,
            "ledger_exists": (root_p / LEDGER_NAME).exists(),
            "opportunities_total": len(by_op),
            "first_judged": sum(1 for s in by_op.values() if s["I"] is not None),
            "q_revealed": sum(1 for s in by_op.values() if s["q_reveal"] is not None),
            "revealed_H": sum(1 for s in by_op.values() if s["H"] is not None),
            "second_blind_I2": sum(1 for s in by_op.values() if s["I2"] is not None),
            "expired_unjudged": expired_unjudged,
            "contaminated": sum(
                1 for s in by_op.values()
                if s["seal"] is not None and s["seal"].get("blind_status") != "BLIND_READY"
            ),
        }
    if action == "seal":
        return seal_opportunity(
            root_p,
            opportunity_id=p.get("opportunity_id", ""),
            request_id=p.get("request_id", ""),
            symbol=p.get("symbol", ""),
            as_of_date=p.get("as_of_date", ""),
            source_bucket=p.get("source_bucket", ""),
            raw_facts=p.get("raw_facts") or {},
            q_baseline=p.get("q_baseline") or {},
            judgment_deadline=p.get("judgment_deadline"),
        )
    if action == "seal_from_pool":
        return seal_from_pool(
            root_p,
            as_of_date=p.get("as_of_date"),
            max_count=p.get("max_count"),
            symbols=p.get("symbols"),
            market_data_dir=p.get("market_data_dir"),
            sampling_seed=p.get("sampling_seed"),
        )
    if action == "list_pending":
        return list_pending_opportunities(
            root_p,
            include_expired=bool(p.get("include_expired", False)),
        )
    if action == "judge":
        return record_first_judgment(
            root_p,
            opportunity_id=p.get("opportunity_id", ""),
            request_id=p.get("request_id", ""),
            action=p.get("decision_action", p.get("judgment_action", "")),
            thesis=p.get("thesis", ""),
            counterevidence=p.get("counterevidence", ""),
            falsifier=p.get("falsifier", ""),
            horizon_days=int(p.get("horizon_days", 20)),
            evidence_refs=p.get("evidence_refs"),
            confidence_basis=p.get("confidence_basis"),
        )
    if action in ("reveal_q", "show_baseline"):
        return reveal_q_baseline(
            root_p,
            opportunity_id=p.get("opportunity_id", ""),
            request_id=p.get("request_id", ""),
        )
    if action == "reveal":
        branch = str(p.get("branch", "")).strip()
        dec_act = p.get("decision_action", p.get("judgment_action"))
        if branch == "H" and (dec_act is None or not str(dec_act).strip()):
            return reveal_q_baseline(
                root_p,
                opportunity_id=p.get("opportunity_id", ""),
                request_id=p.get("request_id", ""),
            )
        return reveal_and_record_comparison(
            root_p,
            opportunity_id=p.get("opportunity_id", ""),
            request_id=p.get("request_id", ""),
            branch=branch,
            action=dec_act or "",
            thesis=p.get("thesis", ""),
            change_reason=p.get("change_reason"),
            new_facts=p.get("new_facts"),
        )
    if action == "settle":
        return settle_blind_outcomes(
            root_p,
            market_data_dir=p.get("market_data_dir"),
            as_of_date=p.get("as_of_date"),
            reverify_existing=bool(p.get("reverify_existing", False)),
        )
    if action == "report":
        return build_blind_monthly_report(
            root_p,
            month=p.get("month"),
            horizon=int(p.get("horizon", 20)),
            random_trials=int(p.get("random_trials", 200)),
        )
    return {"status": "rejected", "reason": f"unknown_action:{action}"}
