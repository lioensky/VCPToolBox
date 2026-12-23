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

CHINA = timezone(timedelta(hours=8))
LEDGER_NAME = "blind_eval_ledger.jsonl"
PROTOCOL_NAME = "blind_eval_protocol_v1.json"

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
        slot = by_op.setdefault(oid, {"seal": None, "I": None, "H": None, "I2": None, "outcomes": {}})
        phase = ev.get("phase")
        if phase == "T0_SEAL":
            slot["seal"] = ev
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
    # Intentionally omit q_baseline from return payload to enforce blind phase!
    return {
        "status": "sealed",
        "opportunity_id": opportunity_id,
        "handle": packet["handle"],
        "blind_status": blind_status,
        "leak_warnings": leaks,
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
) -> dict:
    """Record immutable phase `I` (first blind judgment) before reveal."""
    root_p = Path(root)
    if action not in _VALID_J_ACTIONS:
        return {"status": "rejected", "reason": "invalid_action"}
    if not isinstance(request_id, str) or not request_id.strip():
        return {"status": "rejected", "reason": "invalid_request_id"}
    for label, txt in (("thesis", thesis), ("counterevidence", counterevidence), ("falsifier", falsifier)):
        if not isinstance(txt, str) or not txt.strip():
            return {"status": "rejected", "reason": f"missing_{label}"}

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

    ev = {
        "phase": "I",
        "opportunity_id": opportunity_id,
        "request_id": request_id,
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
    return {
        "status": "recorded",
        "opportunity_id": opportunity_id,
        "phase": "I",
        "action": action,
        "blind_status": saved["blind_status"],
        "receipt_digest": saved["receipt_digest"],
    }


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
) -> dict:
    """Record phase `H` (reveal Q baseline) or `I2` (equal-budget second blind look)."""
    root_p = Path(root)
    if branch not in _VALID_BRANCHES:
        return {"status": "rejected", "reason": "invalid_branch"}
    if action not in _VALID_J_ACTIONS:
        return {"status": "rejected", "reason": "invalid_action"}
    if not isinstance(request_id, str) or not request_id.strip():
        return {"status": "rejected", "reason": "invalid_request_id"}
    if not isinstance(thesis, str) or not thesis.strip():
        return {"status": "rejected", "reason": "missing_thesis"}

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

    ev = {
        "phase": branch,
        "opportunity_id": opportunity_id,
        "request_id": request_id,
        "first_judgment_digest": slot["I"]["receipt_digest"],
        "action": action,
        "thesis": thesis.strip(),
        "changed_from_first": action != slot["I"]["action"],
        "change_reason": (change_reason or "").strip() or None,
        "new_facts": list(new_facts or []),
        "revealed_q": branch == "H",
    }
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


def settle_blind_outcomes(
    root: str | Path,
    *,
    market_data_dir: str | Path | None = None,
    as_of_date: str | None = None,
) -> dict:
    """Settle matured 5d/20d outcomes strictly from local kline_archive (no network)."""
    import kline_archive
    from gl_event_backtest import board_limit_pct, calc_buy_fee, calc_sell_fee

    root_p = Path(root)
    md = Path(market_data_dir) if market_data_dir else (root_p / "market_data")
    all_days = kline_archive.days(md)
    if as_of_date:
        cap = as_of_date.replace("-", "")
        all_days = [d for d in all_days if d <= cap]
    if not all_days:
        return {"status": "unavailable", "reason": "no_local_archive_days", "settled": 0}

    by_op = _index_events(_read_events(root_p))
    horizons = (PROTOCOL_V1["diagnostic_horizon"], PROTOCOL_V1["primary_horizon"])
    day_cache: dict[str, dict[str, tuple]] = {}

    def _get_day_map(day_str: str) -> dict[str, tuple]:
        if day_str in day_cache:
            return day_cache[day_str]
        doc = kline_archive.read(md, day_str, "daily")
        out = {}
        if isinstance(doc, dict):
            fields = doc.get("fields", [])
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

    settled_count = 0
    pending_count = 0
    untradable_count = 0
    missing_count = 0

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

        for horizon in horizons:
            if horizon in slot["outcomes"]:
                continue
            if len(future_days) < horizon:
                pending_count += 1
                continue

            entry_day = future_days[0]
            em = _get_day_map(entry_day).get(ts_code)
            if not em or not _is_finite_pos(em[0]) or not _is_finite_pos(em[2]) or not em[3] or em[3] <= 0:
                missing_count += 1
                _append_event(root_p, {
                    "phase": "OUTCOME",
                    "opportunity_id": oid,
                    "horizon": horizon,
                    "outcome_status": "data_missing",
                    "entry_day": entry_day,
                    "exit_day": future_days[horizon - 1],
                    "net_return_pct": None,
                })
                continue

            entry_open, entry_close, entry_pre, _ = em
            limit_up = round(entry_pre * (1.0 + lim_pct), 2)
            if entry_open >= limit_up - 0.005:
                untradable_count += 1
                _append_event(root_p, {
                    "phase": "OUTCOME",
                    "opportunity_id": oid,
                    "horizon": horizon,
                    "outcome_status": "untradable_limit_up",
                    "entry_day": entry_day,
                    "exit_day": future_days[horizon - 1],
                    "net_return_pct": None,
                })
                continue

            # Chain ex-right ratio from day 2..horizon; defer exit past limit-down/suspended
            prev_raw = float(entry_close)
            cum_share_mult = 1.0
            exit_day = None
            exit_close = None
            for step_day in future_days[1:horizon]:
                bm = _get_day_map(step_day).get(ts_code)
                if not bm or not _is_finite_pos(bm[1]) or not _is_finite_pos(bm[2]) or not bm[3] or bm[3] <= 0:
                    continue
                ratio = _compute_ex_ratio(prev_raw, float(bm[2]))
                if ratio != 1.0:
                    cum_share_mult /= ratio
                prev_raw = float(bm[1])
                if step_day == future_days[horizon - 1]:
                    ld = round(float(bm[2]) * (1.0 - lim_pct), 2)
                    if float(bm[0]) > ld + 0.005:
                        exit_day = step_day
                        exit_close = float(bm[1])

            if exit_day is None:
                # Look forward for first tradable close after horizon
                for extra_day in future_days[horizon:]:
                    bm = _get_day_map(extra_day).get(ts_code)
                    if not bm or not _is_finite_pos(bm[1]) or not _is_finite_pos(bm[2]) or not bm[3] or bm[3] <= 0:
                        continue
                    ratio = _compute_ex_ratio(prev_raw, float(bm[2]))
                    if ratio != 1.0:
                        cum_share_mult /= ratio
                    prev_raw = float(bm[1])
                    ld = round(float(bm[2]) * (1.0 - lim_pct), 2)
                    if float(bm[0]) > ld + 0.005:
                        exit_day = extra_day
                        exit_close = float(bm[1])
                        break

            if exit_day is None or exit_close is None:
                pending_count += 1
                continue

            # Standard 10,000 CNY notional lot for comparable fee-inclusive opportunity return
            notional = 10000.0
            entry_fee = calc_buy_fee(notional)
            gross_exit = notional * ((exit_close * cum_share_mult) / float(entry_open))
            exit_fee = calc_sell_fee(gross_exit)
            net_ret_pct = ((gross_exit - exit_fee) - (notional + entry_fee)) / (notional + entry_fee) * 100.0

            settled_count += 1
            _append_event(root_p, {
                "phase": "OUTCOME",
                "opportunity_id": oid,
                "horizon": horizon,
                "outcome_status": "matured",
                "entry_day": entry_day,
                "exit_day": exit_day,
                "entry_price": round(float(entry_open), 4),
                "exit_price": round(exit_close, 4),
                "share_multiplier": round(cum_share_mult, 6),
                "net_return_pct": round(net_ret_pct, 4),
            })

    return {
        "status": "ok",
        "settled": settled_count,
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
) -> dict:
    """Compute E02 §7 paired evaluation metrics with full denominators."""
    root_p = Path(root)
    by_op = _index_events(_read_events(root_p))

    funnel = {
        "total_sealed": 0,
        "clean_blind": 0,
        "contaminated": 0,
        "first_judged": 0,
        "revealed_H": 0,
        "second_blind_I2": 0,
        "abstained": 0,
        "matured_horizon": 0,
        "pending_horizon": 0,
        "untradable": 0,
        "data_missing": 0,
    }

    paired_deltas: list[float] = []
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
        if seal.get("blind_status") == "BLIND_READY":
            funnel["clean_blind"] += 1
        else:
            funnel["contaminated"] += 1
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
        if j_h["action"] == "veto":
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

    # Equal-veto-count random deletion baseline
    random_baseline = None
    if n_paired > 0 and 0 < veto_count < n_paired:
        rng = random.Random(random_seed)
        trial_means = []
        idxs = list(range(n_paired))
        for _ in range(max(1, int(random_trials))):
            picked = set(rng.sample(idxs, veto_count))
            total_d = sum(
                (cash_return_pct - q_include_returns[i]) if i in picked else 0.0
                for i in range(n_paired)
            )
            trial_means.append(total_d / n_paired)
        random_baseline = round(sum(trial_means) / len(trial_means), 4)
    elif n_paired > 0 and veto_count == 0:
        random_baseline = 0.0

    min_n = PROTOCOL_V1["min_samples_for_verdict"]
    verdict = (
        "INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY"
        if n_paired < min_n
        else ("POSITIVE_INCREMENT" if (mean_all is not None and mean_all > 0) else "NO_POSITIVE_INCREMENT")
    )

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
            "agreements_count": agreements,
            "veto_count": veto_count,
            "avoided_losses_count": len(avoided_losses),
            "missed_gains_count": len(missed_gains),
            "mean_delta_all_pct": round(mean_all, 4) if mean_all is not None else None,
            "mean_delta_disagree_pct": round(mean_disagree, 4) if mean_disagree is not None else None,
            "mean_i_minus_q_pct": round(mean_i_vs_q, 4) if mean_i_vs_q is not None else None,
            "random_veto_baseline_pct": random_baseline,
            "skill_over_random_pct": (
                round(mean_all - random_baseline, 4)
                if (mean_all is not None and random_baseline is not None)
                else None
            ),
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

    all_days = [d for d in kline_archive.days(md) if d <= day8][-70:]
    last_raw: dict[str, float] = {}
    cum_adj: dict[str, float] = {}
    adj_c: dict[str, list[float]] = {}
    adj_h: dict[str, list[float]] = {}
    adj_l: dict[str, list[float]] = {}
    last_close_raw: dict[str, float] = {}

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
        close_val = last_close_raw.get(ts) or b.get("close")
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
) -> dict:
    """One-click deterministic blind seal from local `final_pool` + `left_pool` (capped at daily_cap=4)."""
    root_p = Path(root)
    md = Path(market_data_dir) if market_data_dir is not None else (root_p / "market_data")
    if not md.is_dir():
        return {"status": "unavailable", "reason": "market_data_dir_missing"}

    cap_raw = max_count if max_count is not None else PROTOCOL_V1["daily_cap"]
    limit = max(1, min(int(cap_raw), PROTOCOL_V1["daily_cap"]))
    cap_day = str(as_of_date).replace("-", "").strip() if as_of_date else None
    if cap_day and (len(cap_day) != 8 or not cap_day.isdigit()):
        return {"status": "rejected", "reason": "invalid_as_of_date"}

    fp = _latest_pool_file(md, "final_pool_", cap_day)
    lp = _latest_pool_file(md, "left_pool_", cap_day)

    pool_codes: list[str] = []
    seen_codes: set[str] = set()
    pool_day8 = cap_day
    for pf in (fp, lp):
        if pf is None:
            continue
        tail = pf.stem.split("_")[-1]
        if pool_day8 is None or tail > pool_day8:
            pool_day8 = tail
        try:
            doc = json.loads(pf.read_text(encoding="utf-8"))
            for row in (doc.get("items") or []):
                if not isinstance(row, dict):
                    continue
                raw_code = str(row.get("code") or row.get("ts_code") or "").strip()[:6]
                if len(raw_code) == 6 and raw_code.isdigit() and raw_code not in seen_codes:
                    seen_codes.add(raw_code)
                    pool_codes.append(raw_code)
        except (OSError, ValueError, TypeError):
            continue

    if not pool_day8:
        return {"status": "unavailable", "reason": "no_local_pool_found"}

    if symbols is not None:
        raw_syms = symbols.split(",") if isinstance(symbols, str) else list(symbols)
        picked = []
        for s in raw_syms:
            code = str(s).strip()[:6]
            if len(code) == 6 and code.isdigit() and code not in picked:
                picked.append(code)
        selected = picked[:limit]
    else:
        selected = pool_codes[:limit]

    if not selected:
        return {"status": "unavailable", "reason": "no_symbols_to_seal"}

    day_iso = f"{pool_day8[:4]}-{pool_day8[4:6]}-{pool_day8[6:]}"
    facts_map = _build_local_blind_facts(md, pool_day8, selected)

    sealed_count = 0
    replayed_count = 0
    items_out = []
    for sym in selected:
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
            "blind_packet": res.get("blind_packet"),
        })

    return {
        "status": "ok",
        "as_of_date": day_iso,
        "daily_cap": PROTOCOL_V1["daily_cap"],
        "sealed_count": sealed_count,
        "replayed_count": replayed_count,
        "items": items_out,
    }


def blind_eval_dispatch(root: str | Path, params: dict | None = None) -> dict:
    """Single dispatcher for `blind_eval` plugin command."""
    p = params if isinstance(params, dict) else {}
    root_p = Path(root)
    action = str(p.get("action", "status")).strip().lower()

    if action == "status":
        by_op = _index_events(_read_events(root_p))
        return {
            "status": "ok",
            "protocol": PROTOCOL_V1,
            "ledger_exists": (root_p / LEDGER_NAME).exists(),
            "opportunities_total": len(by_op),
            "first_judged": sum(1 for s in by_op.values() if s["I"] is not None),
            "revealed_H": sum(1 for s in by_op.values() if s["H"] is not None),
            "second_blind_I2": sum(1 for s in by_op.values() if s["I2"] is not None),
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
        )
    if action == "seal_from_pool":
        return seal_from_pool(
            root_p,
            as_of_date=p.get("as_of_date"),
            max_count=p.get("max_count"),
            symbols=p.get("symbols"),
            market_data_dir=p.get("market_data_dir"),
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
    if action == "reveal":
        return reveal_and_record_comparison(
            root_p,
            opportunity_id=p.get("opportunity_id", ""),
            request_id=p.get("request_id", ""),
            branch=p.get("branch", ""),
            action=p.get("decision_action", p.get("judgment_action", "")),
            thesis=p.get("thesis", ""),
            change_reason=p.get("change_reason"),
            new_facts=p.get("new_facts"),
        )
    if action == "settle":
        return settle_blind_outcomes(
            root_p,
            market_data_dir=p.get("market_data_dir"),
            as_of_date=p.get("as_of_date"),
        )
    if action == "report":
        return build_blind_monthly_report(
            root_p,
            month=p.get("month"),
            horizon=int(p.get("horizon", 20)),
            random_trials=int(p.get("random_trials", 200)),
        )
    return {"status": "rejected", "reason": f"unknown_action:{action}"}
