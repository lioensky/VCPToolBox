"""GL-GROWTH: Four-stage Agent learning archive, Three-Voice evaluation & checklist recall.

Pure stdlib + filelock (zero pandas/numpy/akshare imports).
Isolated append-only sidecar ledger: `growth_archive.jsonl` (NEVER mutates frozen ledgers
or registers in `RealRecoveryStore._LEDGER_NAMES`).
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from filelock import Timeout

_CHINA = timezone(timedelta(hours=8))
ARCHIVE_FILENAME = "growth_archive.jsonl"

VALID_ACTORS = frozenset({"agent", "partner"})
VALID_QUADRANTS = frozenset({
    "good_process_good_outcome",
    "good_process_bad_luck",
    "bad_process_good_luck",
    "bad_process_bad_outcome",
})
VALID_TARGET_KINDS = frozenset({
    "judgment",
    "exit_event",
    "exit_assessment",
    "catalyst",
    "trade_review",
})
VALID_LESSON_CATEGORIES = frozenset({
    "entry_selection",
    "hold_and_exit",
    "catalyst_and_audit",
    "sizing_and_risk",
    "data_and_discipline",
})
VALID_LESSON_STAGES = frozenset({"trial", "active", "hardened", "retired"})
MIN_SUPPORTS_FOR_ACTIVE = 3
MIN_DISTINCT_CONTEXTS_FOR_ACTIVE = 2
VALID_REGIMES = frozenset({"all", "bull", "oscillating", "bear"})
VALID_SCENARIOS = frozenset({"entry", "hold_vs_exit", "catalyst", "risk_sizing", "general"})

_SYM6_RE = re.compile(r"^[0-9]{6}$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,128}$")
_SAFE_AGENT_RE = re.compile(r"^[\u4e00-\u9fffA-Za-z0-9_-]{1,24}$")
_FORBIDDEN_DIARY_AGENTS = frozenset({"公共的日常", "公共的知识", "VCP论坛", "已整理"})
_EMPIRICAL_DOC_RE = re.compile(r"(docs/[A-Za-z0-9_./-]+\.(?:md|json))")
_CTRL_WS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_FALLBACK_ETF_NAMES: dict[str, str] = {
    "510300": "沪深300ETF",
    "510050": "上证50ETF",
    "510500": "中证500ETF",
    "159915": "创业板ETF",
    "588000": "科创50ETF",
    "512880": "证券ETF",
    "512100": "中证1000ETF",
    "513050": "中概互联ETF",
    "518880": "黄金ETF",
}
_NAME_MAP_CACHE: dict[str, tuple[tuple[int, int, int, int], dict[str, str]]] = {}


def _load_symbol_name_map(root: Path) -> dict[str, str]:
    """Load mtime-cached offline 6-digit symbol -> Chinese stock name dictionary."""
    ind_path = root / "market_data" / "industry_map.json"
    wl_path = root / "watchlist.json"
    try:
        st_ind = ind_path.lstat()
        sig_ind = (int(st_ind.st_mtime_ns), int(st_ind.st_size)) if stat.S_ISREG(st_ind.st_mode) else (0, 0)
    except OSError:
        sig_ind = (0, 0)
    try:
        st_wl = wl_path.lstat()
        sig_wl = (int(st_wl.st_mtime_ns), int(st_wl.st_size)) if stat.S_ISREG(st_wl.st_mode) else (0, 0)
    except OSError:
        sig_wl = (0, 0)
    key = str(root)
    sig = (sig_ind[0], sig_ind[1], sig_wl[0], sig_wl[1])
    cached = _NAME_MAP_CACHE.get(key)
    if cached and cached[0] == sig:
        return cached[1]
    mapping = dict(_FALLBACK_ETF_NAMES)
    if sig_ind[1] > 0:
        data = _read_json_safe(ind_path, {})
        if isinstance(data, dict):
            for k, v in data.items():
                sym = str(k or "").split(".", 1)[0].strip()
                if not _SYM6_RE.match(sym):
                    continue
                nm = v.get("name") if isinstance(v, dict) else (v if isinstance(v, str) else None)
                if isinstance(nm, str) and nm.strip() and not _SYM6_RE.match(nm.strip()):
                    mapping[sym] = nm.strip()
    if sig_wl[1] > 0:
        wl = _read_json_safe(wl_path, {})
        rows = wl.get("stocks") or wl.get("watchlist") or wl.get("items") or [] if isinstance(wl, dict) else (wl if isinstance(wl, list) else [])
        if isinstance(rows, list):
            for row in rows:
                if not isinstance(row, dict):
                    continue
                sym = str(row.get("symbol") or row.get("code") or "").strip()[:6]
                nm = str(row.get("name") or "").strip()
                if _SYM6_RE.match(sym) and nm and nm != sym and not _SYM6_RE.match(nm):
                    mapping.setdefault(sym, nm)
    _NAME_MAP_CACHE[key] = (sig, mapping)
    return mapping


def _resolve_stock_name(name_map: dict[str, str], symbol: str | None, raw_name: str | None = None) -> str | None:
    nm = str(raw_name or "").strip()
    sym = str(symbol or "").strip()[:6]
    if nm and nm != sym and not _SYM6_RE.match(nm):
        return nm
    if _SYM6_RE.match(sym):
        return name_map.get(sym)
    return None

BUILTIN_SEED_LESSONS: tuple[dict, ...] = (
    {
        "lesson_id": "lsn.seed.rsi6_60",
        "title": "趋势轨 RSI6 ≤ 60 防追高红线",
        "category": "entry_selection",
        "stage": "hardened",
        "applicable_regime": "all",
        "rule_summary": "趋势轨新开仓严格遵守 Wilder RSI6 ≤ 60，禁放宽至 70+ 追高。",
        "symbols": [],
        "industries": [],
        "scenarios": ["entry"],
        "support_count": 3,
        "counter_count": 0,
        "evidence_ref": "docs/cross_cycle_ablation_report_20261219.md (C5 3折样本外)",
        "hardened_target": "gl_screening.py",
        "pinned": True,
        "actor": "system_seed",
        "is_seed": True,
        "updated_at": "2026-12-19T22:00:00+08:00",
    },
    {
        "lesson_id": "lsn.seed.bear_stop_new",
        "title": "空头期趋势轨严停新仓，转研左侧双轨",
        "category": "sizing_and_risk",
        "stage": "hardened",
        "applicable_regime": "bear",
        "rule_summary": "大盘确认空头排列时，趋势轨默认 stop_new 停开新仓；机会研究转向短期超跌与优质错杀双轨。",
        "symbols": [],
        "industries": [],
        "scenarios": ["entry", "risk_sizing"],
        "support_count": 3,
        "counter_count": 0,
        "evidence_ref": "docs/cross_cycle_ablation_report_20261219.md (660日实证)",
        "hardened_target": "risk_config.json",
        "pinned": True,
        "actor": "system_seed",
        "is_seed": True,
        "updated_at": "2026-12-22T20:00:00+08:00",
    },
    {
        "lesson_id": "lsn.seed.early_be3_falsified",
        "title": "浮盈 +3% 立即提保本止损（已证伪）",
        "category": "hold_and_exit",
        "stage": "retired",
        "applicable_regime": "all",
        "rule_summary": "旧直觉认为涨 3% 就提保本最安全；实证显示趋势轨胜率仅 16.9%（均值 -0.70%），极易被正常波动洗出，改用浮盈 ≥10% 再锁盈。",
        "symbols": [],
        "industries": [],
        "scenarios": ["hold_vs_exit"],
        "support_count": 0,
        "counter_count": 3,
        "evidence_ref": "docs/exit_empirical_report_20261225.md (660日退出实证)",
        "hardened_target": "",
        "pinned": False,
        "actor": "system_seed",
        "is_seed": True,
        "updated_at": "2026-12-25T17:30:00+08:00",
    },
    {
        "lesson_id": "lsn.seed.exit_no_rubber_stamp",
        "title": "到价续持五要素约束，禁止雷同理由续期",
        "category": "hold_and_exit",
        "stage": "active",
        "applicable_regime": "all",
        "rule_summary": "触及目标或结构位后决定继续持有，必须写明前瞻理由、最大反证、保护止损、下次重审日与较上轮新增变化。",
        "symbols": [],
        "industries": [],
        "scenarios": ["hold_vs_exit"],
        "support_count": 2,
        "counter_count": 0,
        "evidence_ref": "docs/exit_empirical_report_20261225.md & gl_exit_lifecycle.py",
        "hardened_target": "gl_exit_lifecycle.py",
        "pinned": True,
        "actor": "system_seed",
        "is_seed": True,
        "updated_at": "2026-12-25T17:30:00+08:00",
    },
)


def _now_iso() -> str:
    return datetime.now(_CHINA).isoformat(timespec="seconds")


def _norm_sym6(val) -> str | None:
    if not isinstance(val, str):
        return None
    s = val.strip()
    if _SYM6_RE.match(s):
        return s
    return None


def _is_safe_id(val) -> bool:
    return isinstance(val, str) and bool(_SAFE_ID_RE.match(val.strip()))


def _clean_str_list(val, *, max_items: int = 12, max_len: int = 32, sym6_only: bool = False) -> list[str]:
    if not isinstance(val, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in val:
        if not isinstance(item, str):
            continue
        s = item.strip()
        if not s or len(s) > max_len:
            continue
        if sym6_only and not _SYM6_RE.match(s):
            continue
        if s not in seen:
            seen.add(s)
            out.append(s)
        if len(out) >= max_items:
            break
    return out


def _read_regular_text(path: Path, max_bytes: int = 16 * 1024 * 1024) -> tuple[str, str | None]:
    try:
        st = path.lstat()
    except FileNotFoundError:
        return "missing", None
    except OSError:
        return "unavailable", None
    if not stat.S_ISREG(st.st_mode):
        return "unavailable", None
    if st.st_size > max_bytes:
        return "unavailable", None
    try:
        return "ok", path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return "unavailable", None


def _read_json_safe(path: Path, default=None):
    st, raw = _read_regular_text(path)
    if st != "ok" or raw is None:
        return default
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return default


def _read_jsonl_safe(path: Path, *, skip_meta: bool = False) -> list[dict]:
    st, raw = _read_regular_text(path)
    if st != "ok" or raw is None:
        return []
    rows: list[dict] = []
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
            if isinstance(obj, dict):
                if skip_meta and ("_meta" in obj or "_example" in obj):
                    continue
                rows.append(obj)
        except (ValueError, TypeError):
            continue
    return rows


def _sanitize_target_id(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._:@/-]+", "_", raw.strip())
    if not cleaned:
        return "unknown"
    if len(cleaned) <= 128:
        return cleaned
    digest = hashlib.sha256(cleaned.encode("utf-8")).hexdigest()[:12]
    return f"{cleaned[:115]}_{digest}"


def _judgment_target_id(j: dict) -> str:
    raw_id = j.get("judgment_id")
    if isinstance(raw_id, str) and raw_id.strip() and _is_safe_id(raw_id.strip()):
        return raw_id.strip()
    sym = str(j.get("symbol") or "unk").strip()
    win = str(j.get("time_window_end") or j.get("window_end") or str(j.get("timestamp") or "")[:10] or "na").strip()
    mv = str(j.get("model_version") or "v1").strip()
    return _sanitize_target_id(f"legacy:{sym}:{win}:{mv}")


def _catalyst_target_id(c: dict) -> str:
    cid = str(c.get("catalyst_id") or "").strip()
    if not cid:
        return ""
    dom = str(c.get("domain") or "real").strip() or "real"
    pos_id = str(c.get("position_id") or "").strip()
    sym = str(c.get("symbol") or "").strip()[:6]
    scope = pos_id or sym
    return _sanitize_target_id(f"{dom}:{scope}:{cid}" if scope else cid)


def _one_line_clean(val, max_len: int) -> str:
    if val is None:
        return ""
    cleaned = _CTRL_WS_RE.sub(" ", str(val)).strip()
    cleaned = re.sub(r" {2,}", " ", cleaned)
    return cleaned[:max_len]


def _has_verified_empirical_doc(root: Path | None, evidence_ref: str) -> bool:
    """Only accept empirical backing referencing a real regular non-symlink file inside `root/docs/`."""
    if root is None:
        return False
    s = str(evidence_ref or "").strip()
    if len(s) < 6:
        return False
    docs_dir = root / "docs"
    try:
        docs_resolved = docs_dir.resolve()
    except OSError:
        return False
    if not docs_dir.exists() or not docs_dir.is_dir():
        return False
    for rel in _EMPIRICAL_DOC_RE.findall(s):
        if ".." in rel.split("/"):
            continue
        cand = root / rel
        try:
            st = cand.lstat()
            if not stat.S_ISREG(st.st_mode):
                continue
            cand.resolve().relative_to(docs_resolved)
            return True
        except (OSError, ValueError):
            continue
    return False


def _pair_judgments_and_results(
    judgments: list[dict],
    results: list[dict],
) -> tuple[list[tuple[dict, dict | None, int | None, str]], dict[str, dict]]:
    """Pair judgments with results using authoritative `judgment_identity` + 23c rules.

    Splits timestamped standard rows from timestamp-less synthetic rows so a single
    malformed/synthetic record can NEVER disable `corrects` chain enforcement on valid rows.
    """
    from judgment_identity import is_scoreable_forecast, matching_result, result_index, select_judgments

    std_rows: list[dict] = []
    syn_rows: list[dict] = []
    for j in judgments:
        if not isinstance(j, dict):
            continue
        ts = j.get("timestamp")
        if isinstance(ts, str) and ts.strip():
            std_rows.append(j)
        else:
            syn_rows.append(j)

    selected_list: list[dict] = []
    if std_rows:
        try:
            selected_list.extend(select_judgments(std_rows).values())
        except Exception:
            # Isolate individual offending rows while keeping corrects-chain enforcement intact
            clean_std: list[dict] = []
            for row in std_rows:
                try:
                    select_judgments(clean_std + [row])
                    clean_std.append(row)
                except Exception:
                    continue
            try:
                selected_list.extend(select_judgments(clean_std).values())
            except Exception:
                pass
    selected_list.extend(syn_rows)

    use_authoritative = True
    r_idx: dict = {}
    try:
        r_idx = result_index(results)
    except Exception:
        use_authoritative = False

    res_by_jid = {
        str(r.get("judgment_id") or "").strip(): r
        for r in results
        if isinstance(r, dict) and isinstance(r.get("judgment_id"), str) and r.get("judgment_id").strip()
    }

    pairs: list[tuple[dict, dict | None, int | None, str]] = []
    res_by_tid: dict[str, dict] = {}
    for j in selected_list:
        tid = _judgment_target_id(j)
        r = None
        if use_authoritative:
            try:
                r = matching_result(j, r_idx)
            except Exception:
                r = None
        if r is None:
            jid = str(j.get("judgment_id") or "").strip()
            if jid and jid in res_by_jid:
                r = res_by_jid[jid]

        if r is not None:
            res_by_tid[tid] = r

        outcome: int | None = None
        mode = "unmatched"
        if r is not None:
            if j.get("source") == "diary-import" and not j.get("evidence"):
                mode = "excluded_no_evidence"
            elif not is_scoreable_forecast(j):
                mode = "not_scoreable"
            else:
                j_dir = j.get("direction")
                if j_dir in ("up", "down", "flat"):
                    version = r.get("result_schema_version", 1)
                    if type(version) is not int or version not in (1, 2):
                        mode = "invalid_version"
                    elif version == 2:
                        actual_dir = r.get("horizon_direction")
                        if actual_dir in ("up", "down", "flat"):
                            outcome = int(actual_dir == j_dir)
                            mode = "v2_horizon"
                        else:
                            mode = "missing_direction"
                    else:
                        jm = r.get("judge_meta") or {}
                        if "stop_scan" in str(jm.get("source", "")):
                            mode = "legacy_stop_excluded"
                        else:
                            actual_dir = r.get("actual_direction")
                            if actual_dir in ("up", "down", "flat"):
                                outcome = int(actual_dir == j_dir)
                                mode = "legacy"
                            elif "actual_direction" not in r and ("hit" in r or "outcome" in r):
                                hit = r.get("hit")
                                if hit is None:
                                    oc = r.get("outcome")
                                    if oc in ("hit", "win", True, 1):
                                        hit = 1
                                    elif oc in ("miss", "loss", False, 0):
                                        hit = 0
                                if hit in (0, 1, True, False):
                                    outcome = 1 if hit else 0
                                    mode = "synthetic_hit"
                                else:
                                    mode = "missing_direction"
                            else:
                                mode = "missing_direction"
                else:
                    # Synthetic fallback when directional fields are absent
                    hit = r.get("hit")
                    if hit is None:
                        oc = r.get("outcome")
                        if oc in ("hit", "win", True, 1):
                            hit = 1
                        elif oc in ("miss", "loss", False, 0):
                            hit = 0
                    if hit in (0, 1, True, False):
                        outcome = 1 if hit else 0
                        mode = "synthetic_hit"
        pairs.append((j, r, outcome, mode))
    return pairs, res_by_tid


def _index_exit_quality(eq_rows: list[dict]) -> tuple[dict[str, dict], int]:
    decisions: dict[str, dict] = {}
    settlements: dict[str, dict] = {}
    for r in eq_rows:
        rt = str(r.get("record_type") or "")
        qid = str(r.get("quality_id") or "")
        if rt == "exit_quality_decision" and qid:
            decisions[qid] = r
        elif rt in ("exit_quality_settlement", "settlement") and qid:
            settlements[qid] = r
        elif rt == "settlement":
            # Legacy flat settlement fixture
            k = str(r.get("exit_event_id") or r.get("record_id") or "")
            if k:
                settlements[k] = r

    lookup: dict[str, dict] = {}
    settled_ids: set[str] = set()
    for qid, s in settlements.items():
        dec = decisions.get(qid)
        is_contam = bool(dec and dec.get("contaminated") is True) or bool(s.get("contaminated") is True)
        horizons = s.get("horizons") if isinstance(s.get("horizons"), dict) else {}
        has_any = bool(horizons) or bool(s.get("all_settled")) or s.get("record_type") == "settlement"
        if has_any and not is_contam:
            settled_ids.add(qid)
        bundle = {
            "quality_id": qid,
            "decision": dec.get("decision") if dec else None,
            "decision_date": dec.get("decision_date") if dec else None,
            "settled_at": s.get("settled_at") or s.get("recorded_at"),
            "all_settled": bool(s.get("all_settled")),
            "contaminated": is_contam,
            "horizons": horizons,
        }
        lookup[qid] = bundle
        if dec:
            if dec.get("source_assessment_id"):
                lookup[str(dec["source_assessment_id"])] = bundle
            if dec.get("exit_event_id"):
                lookup[str(dec["exit_event_id"])] = bundle
        if s.get("exit_event_id"):
            lookup[str(s["exit_event_id"])] = bundle
        if s.get("record_id"):
            lookup[str(s["record_id"])] = bundle
    return lookup, len(settled_ids)


def _append_jsonl_atomic(path: Path, record: dict) -> None:
    line = json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
    if path.exists():
        st = path.lstat()
        if not stat.S_ISREG(st.st_mode):
            raise OSError("archive ledger is not a regular file")
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8", newline="\n") as fh:
        fh.write(line)
        fh.flush()
        os.fsync(fh.fileno())


def _canonical_digest(obj: dict) -> str:
    payload = {k: v for k, v in obj.items() if k not in ("request_id", "recorded_at", "updated_at", "record_id")}
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _is_valid_agent_name(cand: object) -> bool:
    if not isinstance(cand, str):
        return False
    s = cand.strip()
    return bool(s) and s not in _FORBIDDEN_DIARY_AGENTS and bool(_SAFE_AGENT_RE.fullmatch(s))


def _detect_agent_name(root: Path) -> str:
    """Resolve trusted Agent identity strictly from local config/env (never per-call params)."""
    sc = _read_json_safe(root / "studio_config.json", None)
    if isinstance(sc, dict) and _is_valid_agent_name(sc.get("agent_name")):
        return sc["agent_name"].strip()
    env_name = (os.environ.get("GUANLAN_AGENT_NAME") or "").strip()
    if _is_valid_agent_name(env_name):
        return env_name
    return "观澜"


def _index_archive(rows: list[dict], *, root: Path | None = None) -> dict:
    evals_by_target: dict[str, dict[str, dict]] = {}
    eval_history: list[dict] = []
    lessons_map: dict[str, dict] = {l["lesson_id"]: dict(l) for l in BUILTIN_SEED_LESSONS}
    evidence_by_lesson: dict[str, dict[str, dict]] = {}
    receipts: dict[str, dict] = {}
    for row in rows:
        rid = row.get("request_id")
        if isinstance(rid, str) and rid:
            receipts[rid] = row
        rtype = row.get("record_type")
        if rtype == "evaluation":
            tk = str(row.get("target_kind") or "")
            tid = str(row.get("target_id") or "")
            actor = str(row.get("actor") or "")
            if tk and tid and actor in VALID_ACTORS:
                key = f"{tk}:{tid}"
                slot = evals_by_target.setdefault(key, {})
                slot[actor] = row
                eval_history.append(row)
        elif rtype == "lesson":
            lid = str(row.get("lesson_id") or "")
            if lid:
                prev = lessons_map.get(lid, {})
                merged = dict(prev)
                merged.update(row)
                merged["is_seed"] = prev.get("is_seed", False) and row.get("is_seed", False)
                # Keep immutable base counts so lesson_evidence rows never double-count
                if "base_support_count" not in row:
                    merged["base_support_count"] = int(row.get("support_count", prev.get("base_support_count", 0)) or 0)
                if "base_counter_count" not in row:
                    merged["base_counter_count"] = int(row.get("counter_count", prev.get("base_counter_count", 0)) or 0)
                lessons_map[lid] = merged
        elif rtype == "lesson_evidence":
            lid = str(row.get("lesson_id") or "")
            eid = str(row.get("evidence_id") or "")
            verdict = str(row.get("verdict") or "")
            if lid and eid and verdict in ("support", "counter"):
                bucket = evidence_by_lesson.setdefault(lid, {})
                if eid not in bucket:
                    bucket[eid] = row

    for lid, lsn in lessons_map.items():
        base_sup = int(lsn.get("base_support_count", lsn.get("support_count", 0)) or 0)
        base_cnt = int(lsn.get("base_counter_count", lsn.get("counter_count", 0)) or 0)
        ev_map = evidence_by_lesson.get(lid, {})
        ev_list = list(ev_map.values())
        ev_sup = sum(1 for e in ev_list if e.get("verdict") == "support")
        ev_cnt = sum(1 for e in ev_list if e.get("verdict") == "counter")
        total_sup = base_sup + ev_sup
        total_cnt = base_cnt + ev_cnt
        sup_contexts: set[str] = set()
        for e in ev_list:
            if e.get("verdict") == "support":
                sym_c = str(e.get("symbol") or "").strip()
                day_c = str(e.get("recorded_at") or "")[:10]
                sup_contexts.add(f"sym:{sym_c}" if sym_c else f"ev:{e.get('evidence_id') or day_c}")
        distinct_ctx = len(sup_contexts) + (min(base_sup, 1) if base_sup > 0 and not sup_contexts else 0)
        lsn["base_support_count"] = base_sup
        lsn["base_counter_count"] = base_cnt
        lsn["support_count"] = total_sup
        lsn["counter_count"] = total_cnt
        lsn["distinct_support_contexts"] = distinct_ctx
        lsn["evidence_ids"] = list(ev_map.keys())
        lsn["recent_evidence"] = [
            {
                "evidence_id": e.get("evidence_id"),
                "verdict": e.get("verdict"),
                "actor": e.get("actor"),
                "symbol": e.get("symbol"),
                "note": e.get("note"),
                "recorded_at": e.get("recorded_at"),
            }
            for e in ev_list[-5:]
        ]
        emp = _has_verified_empirical_doc(root, lsn.get("evidence_ref") or "")
        lsn["has_empirical_backing"] = emp
        lsn["promotion_ready"] = bool(
            lsn.get("stage") == "trial"
            and ((total_sup >= MIN_SUPPORTS_FOR_ACTIVE and total_sup > total_cnt and distinct_ctx >= MIN_DISTINCT_CONTEXTS_FOR_ACTIVE) or emp)
        )
        lsn["demotion_warning"] = bool(lsn.get("stage") == "active" and total_cnt >= 2)

    return {
        "evals_by_target": evals_by_target,
        "eval_history": eval_history,
        "lessons_map": lessons_map,
        "evidence_by_lesson": evidence_by_lesson,
        "receipts": receipts,
    }


def _safe_regime(market_trend: str | None) -> str | None:
    if not isinstance(market_trend, str) or not market_trend.strip():
        return None
    t = market_trend.strip().lower()
    if "空头" in t or "bear" in t:
        return "bear"
    if "多头" in t or "bull" in t:
        return "bull"
    if "震荡" in t or "缠绕" in t or "osc" in t:
        return "oscillating"
    return None


def recall_active_lessons(
    root: str | Path,
    *,
    symbol: str | None = None,
    symbols: list[str] | None = None,
    industry: str | None = None,
    scenario: str | None = None,
    market_trend: str | None = None,
    limit: int = 3,
) -> list[dict]:
    """Deterministically recall top active/hardened lessons & pinned warnings.

    Strictly NEVER returns `retired` lessons or unpinned `trial` hypotheses.
    Zero disk writes on cold start.
    """
    root_path = Path(root)
    rows = _read_jsonl_safe(root_path / ARCHIVE_FILENAME)
    idx = _index_archive(rows, root=root_path)
    sym_set: set[str] = set()
    if isinstance(symbol, str):
        ns = _norm_sym6(symbol)
        if ns:
            sym_set.add(ns)
    if isinstance(symbols, (list, tuple, set)):
        for raw_s in symbols:
            ns = _norm_sym6(raw_s) if isinstance(raw_s, str) else None
            if ns:
                sym_set.add(ns)
    ind = industry.strip() if isinstance(industry, str) and industry.strip() else None
    scn = scenario.strip() if isinstance(scenario, str) and scenario.strip() in VALID_SCENARIOS else None
    regime = _safe_regime(market_trend)
    cap = max(1, min(3, int(limit) if isinstance(limit, int) and not isinstance(limit, bool) else 3))

    scored: list[tuple[int, str, dict]] = []

    for lsn in idx["lessons_map"].values():
        stage = lsn.get("stage")
        if stage not in ("active", "hardened"):
            continue
        score = 0
        syms = lsn.get("symbols") or []
        inds = lsn.get("industries") or []
        scns = lsn.get("scenarios") or []
        lreg = lsn.get("applicable_regime") or "all"
        if sym_set and any(s in sym_set for s in syms):
            score += 10
        if ind and ind in inds:
            score += 5
        if scn and (scn in scns or "general" in scns):
            score += 4
        elif not scn and scns:
            score += 1
        if regime and lreg == regime:
            score += 2
        elif lreg == "all":
            score += 1
        if lsn.get("pinned"):
            score += 3
        if stage == "hardened":
            score += 1
        if score <= 0:
            continue
        scored.append((
            score,
            str(lsn.get("updated_at") or ""),
            {
                "kind": "lesson",
                "id": lsn.get("lesson_id"),
                "stage": stage,
                "category": lsn.get("category"),
                "title": _one_line_clean(lsn.get("title"), 80),
                "rule_summary": _one_line_clean(lsn.get("rule_summary"), 180),
                "pinned": bool(lsn.get("pinned")),
                "demotion_warning": bool(lsn.get("demotion_warning")),
                "score": score,
            },
        ))

    for target_key, actors in idx["evals_by_target"].items():
        # Partner override takes priority if both exist
        chosen = actors.get("partner") or actors.get("agent")
        if not chosen or not chosen.get("pinned_warning") or chosen.get("archived"):
            continue
        score = 3
        ev_sym = _norm_sym6(chosen.get("symbol"))
        ev_ind = str(chosen.get("industry") or "").strip()
        ev_scn = str(chosen.get("scenario") or "").strip()
        if sym_set and ev_sym and ev_sym in sym_set:
            score += 10
        if ind and ev_ind == ind:
            score += 5
        if scn and ev_scn == scn:
            score += 4
        scored.append((
            score,
            str(chosen.get("recorded_at") or ""),
            {
                "kind": "pinned_warning",
                "id": f"{target_key}:{chosen.get('actor')}",
                "actor": chosen.get("actor"),
                "symbol": ev_sym,
                "quadrant": chosen.get("quadrant"),
                "title": f"{'搭档' if chosen.get('actor') == 'partner' else '自评'}警钟" + (f" ({ev_sym})" if ev_sym else ""),
                "rule_summary": _one_line_clean(chosen.get("note"), 180),
                "pinned": True,
                "score": score,
            },
        ))

    scored.sort(key=lambda t: (t[0], t[1]), reverse=True)
    return [t[2] for t in scored[:cap]]


def _redact_blind_row(row: dict) -> dict:
    status = str(row.get("status") or row.get("action") or "")
    revealed = bool(row.get("revealed_at") or row.get("q_revealed_at") or status in ("revealed", "settled", "H", "reveal"))
    out = dict(row)
    if not revealed:
        out["symbol"] = None
        out["name"] = "【盲评封存】"
        for leak_key in ("q_baseline", "internal_identity", "ts_code", "code"):
            out.pop(leak_key, None)
        if isinstance(out.get("blind_packet"), dict):
            bp = dict(out["blind_packet"])
            for leak_key in ("symbol", "name", "q_baseline", "internal_identity", "ts_code", "code"):
                bp.pop(leak_key, None)
            out["blind_packet"] = bp
        if isinstance(out.get("seal"), dict):
            sl = dict(out["seal"])
            for leak_key in ("symbol", "name", "q_baseline", "internal_identity", "ts_code", "code"):
                sl.pop(leak_key, None)
            out["seal"] = sl
    return out


def _compute_blind_spots(samples: list[tuple[float, int]]) -> list[dict]:
    buckets10: dict[str, list[tuple[float, int]]] = {}
    buckets20: dict[str, list[tuple[float, int]]] = {}
    for p, y in samples:
        b10 = int(min(90, max(0, (p * 100) // 10 * 10)))
        buckets10.setdefault(f"{b10}-{b10 + 10}%", []).append((p, y))
        b20 = int(min(80, max(0, (p * 100) // 20 * 20)))
        buckets20.setdefault(f"{b20}-{b20 + 20}%", []).append((p, y))
    out: list[dict] = []
    source = buckets10 if any(len(v) >= 3 for v in buckets10.values()) else buckets20
    for bk, vals in sorted(source.items()):
        if len(vals) >= 3:
            nom = sum(v[0] for v in vals) / len(vals)
            realized = sum(v[1] for v in vals) / len(vals)
            gap = round((realized - nom) * 100.0, 1)
            if abs(gap) >= 15.0:
                out.append({
                    "bucket": bk,
                    "n": len(vals),
                    "nominal_pct": round(nom * 100.0, 1),
                    "realized_pct": round(realized * 100.0, 1),
                    "gap_pct": gap,
                })
    return out


def _compute_growth_scorecard(
    root: Path,
    evals_by_target: dict[str, dict[str, dict]],
    lessons: list[dict],
    pairs: list[tuple[dict, dict | None, int | None, str]],
    eq_settled_count: int,
) -> dict:
    # Stage 1: calibration self-knowledge (authoritative judgment_identity + 23c)
    briers: list[float] = []
    hits = 0
    samples: list[tuple[float, int]] = []
    for j, r, outcome, _mode in pairs:
        if r is None or outcome not in (0, 1):
            continue
        prob = j.get("probability")
        if not isinstance(prob, (int, float)) or isinstance(prob, bool) or not math.isfinite(prob) or not (0.0 <= float(prob) <= 1.0):
            continue
        p = float(prob)
        briers.append((p - outcome) ** 2)
        hits += outcome
        samples.append((p, outcome))
    avg_brier = round(sum(briers) / len(briers), 4) if briers else None
    obs_hit_pct = round(hits / len(briers) * 100.0, 1) if briers else None
    blind_spots = _compute_blind_spots(samples)

    # Stage 2: lesson lifecycle counts
    stage_counts = {"trial": 0, "active": 0, "hardened": 0, "retired": 0}
    promo_ready = 0
    demo_warn = 0
    for lsn in lessons:
        st = lsn.get("stage")
        if st in stage_counts:
            stage_counts[st] += 1
        if lsn.get("promotion_ready"):
            promo_ready += 1
        if lsn.get("demotion_warning"):
            demo_warn += 1

    # Stage 3: decision-time checklist coverage
    active_checklists = stage_counts["active"] + stage_counts["hardened"]
    pinned_warnings = sum(
        1 for actors in evals_by_target.values()
        if (actors.get("partner") or actors.get("agent") or {}).get("pinned_warning")
        and not (actors.get("partner") or actors.get("agent") or {}).get("archived")
    )

    # Stage 4: self vs partner leniency delta & quadrant agreement
    paired_deltas: list[float] = []
    quad_agree = 0
    quad_total = 0
    agent_eval_count = 0
    partner_eval_count = 0
    quad_counts: dict[str, int] = {q: 0 for q in sorted(VALID_QUADRANTS)}
    for actors in evals_by_target.values():
        a = actors.get("agent")
        p = actors.get("partner")
        if a:
            agent_eval_count += 1
        if p:
            partner_eval_count += 1
        chosen = p or a
        if chosen and chosen.get("quadrant") in quad_counts:
            quad_counts[chosen["quadrant"]] += 1
        if a and p:
            sa, sp = a.get("process_score"), p.get("process_score")
            if isinstance(sa, (int, float)) and isinstance(sp, (int, float)):
                paired_deltas.append(float(sa) - float(sp))
            if a.get("quadrant") and p.get("quadrant"):
                quad_total += 1
                if a["quadrant"] == p["quadrant"]:
                    quad_agree += 1

    return {
        "stage1_calibration": {
            "matched_count": len(briers),
            "avg_brier": avg_brier,
            "observed_hit_rate_pct": obs_hit_pct,
            "blind_spots": blind_spots,
        },
        "stage2_lessons": {
            **stage_counts,
            "total": len(lessons),
            "promotion_ready_count": promo_ready,
            "demotion_warning_count": demo_warn,
        },
        "stage3_checklist": {
            "active_rules": active_checklists,
            "pinned_warnings": pinned_warnings,
            "total_injected_pool": active_checklists + pinned_warnings,
            "hook_points": [
                "full_analysis", "stock_screen", "oversold_screen",
                "judgment_preflight", "sell_check", "exit_lifecycle",
                "exit_evaluate", "daily_pack", "pulse_wakeup", "catalyst_wakeup",
            ],
        },
        "stage4_alignment": {
            "agent_eval_count": agent_eval_count,
            "partner_eval_count": partner_eval_count,
            "paired_count": len(paired_deltas),
            "self_vs_partner_delta": round(sum(paired_deltas) / len(paired_deltas), 2) if paired_deltas else None,
            "quadrant_agreement_pct": round(quad_agree / quad_total * 100.0, 1) if quad_total else None,
            "quadrant_counts": quad_counts,
            "exit_settled_count": eq_settled_count,
        },
    }


def build_calibration_self_check(
    root: str | Path,
    *,
    direction: str | None = None,
    probability: float | None = None,
) -> dict:
    """Compact read-only Stage-1 historical calibration card injected before decisions."""
    root_path = Path(root)
    judgments = _read_jsonl_safe(root_path / "judgments.jsonl", skip_meta=True)
    results = _read_jsonl_safe(root_path / "results.jsonl", skip_meta=True)
    pairs, _ = _pair_judgments_and_results(judgments, results)
    briers: list[float] = []
    hits = 0
    by_dir: dict[str, list[tuple[float, int]]] = {}
    by_bucket: dict[str, list[tuple[float, int]]] = {}
    for j, r, outcome, _mode in pairs:
        if r is None or outcome not in (0, 1):
            continue
        prob = j.get("probability")
        if not isinstance(prob, (int, float)) or isinstance(prob, bool) or not math.isfinite(prob) or not (0.0 <= float(prob) <= 1.0):
            continue
        p = float(prob)
        briers.append((p - outcome) ** 2)
        hits += outcome
        j_dir = str(j.get("direction") or "unknown")
        by_dir.setdefault(j_dir, []).append((p, outcome))
        b_lo = int(min(80, max(0, (p * 100) // 20 * 20)))
        by_bucket.setdefault(f"{b_lo}-{b_lo + 20}%", []).append((p, outcome))

    n = len(briers)
    avg_brier = round(sum(briers) / n, 4) if n else None
    hit_pct = round(hits / n * 100.0, 1) if n else None
    dir_stats: dict[str, dict] = {}
    for dk, vals in sorted(by_dir.items()):
        dir_stats[dk] = {
            "n": len(vals),
            "avg_prob_pct": round(sum(v[0] for v in vals) / len(vals) * 100.0, 1),
            "hit_rate_pct": round(sum(v[1] for v in vals) / len(vals) * 100.0, 1),
        }

    bucket_check = None
    overconf = False
    caution_note = "暂无已结算历史预测样本，保持保守把握度。"
    if n > 0:
        if isinstance(probability, (int, float)) and not isinstance(probability, bool) and math.isfinite(probability):
            p_in = max(0.0, min(1.0, float(probability)))
            b_lo = int(min(80, max(0, (p_in * 100) // 20 * 20)))
            b_key = f"{b_lo}-{b_lo + 20}%"
            vals = by_bucket.get(b_key, [])
            if vals:
                nom = sum(v[0] for v in vals) / len(vals) * 100.0
                realized = sum(v[1] for v in vals) / len(vals) * 100.0
                gap = round(realized - nom, 1)
                bucket_check = {"bucket": b_key, "n": len(vals), "nominal_pct": round(nom, 1), "realized_pct": round(realized, 1), "gap_pct": gap}
                if len(vals) >= 3 and gap <= -15.0:
                    overconf = True
                    caution_note = f"历史在 {b_key} 档平均自报 {nom:.0f}%，实际命中 {realized:.0f}%（n={len(vals)}，偏乐观 {abs(gap):.0f} 个百分点），请审慎复核反证！"
        if not overconf and isinstance(direction, str) and direction in dir_stats and dir_stats[direction]["n"] >= 3:
            ds = dir_stats[direction]
            gap = round(ds["hit_rate_pct"] - ds["avg_prob_pct"], 1)
            if gap <= -15.0:
                overconf = True
                caution_note = f"历史判断 {direction} 方向 n={ds['n']}，平均自报 {ds['avg_prob_pct']:.0f}%，实际命中 {ds['hit_rate_pct']:.0f}%，注意控把握度。"
        if not overconf:
            gate = "INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY" if n < 30 else "CALIBRATION_READY"
            caution_note = f"历史已结算 {n} 笔，实测命中 {hit_pct}% / Brier {avg_brier}（{gate}）。"

    return {
        "matched_count": n,
        "observed_hit_rate_pct": hit_pct,
        "avg_brier": avg_brier,
        "sample_gate": "INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY" if n < 30 else "CALIBRATION_READY",
        "direction_stats": dir_stats,
        "bucket_check": bucket_check,
        "overconfidence_warning": overconf,
        "caution_note": caution_note,
    }


def build_pending_self_reviews(root: str | Path, *, limit: int = 12) -> dict:
    """List newly settled judgments, settled exit assessments, and trade reviews awaiting agent self-eval."""
    root_path = Path(root)
    name_map = _load_symbol_name_map(root_path)
    archive_rows = _read_jsonl_safe(root_path / ARCHIVE_FILENAME)
    idx = _index_archive(archive_rows, root=root_path)
    evals_by_target = idx["evals_by_target"]
    cap = max(1, min(50, int(limit) if isinstance(limit, int) and not isinstance(limit, bool) else 12))

    judgments = _read_jsonl_safe(root_path / "judgments.jsonl", skip_meta=True)
    results = _read_jsonl_safe(root_path / "results.jsonl", skip_meta=True)
    pairs, _ = _pair_judgments_and_results(judgments, results)

    items: list[dict] = []
    for j, r, outcome, mode in pairs:
        if r is None or outcome not in (0, 1):
            continue
        tid = _judgment_target_id(j)
        if "agent" in evals_by_target.get(f"judgment:{tid}", {}):
            continue
        prob = j.get("probability")
        p_val = float(prob) if isinstance(prob, (int, float)) and not isinstance(prob, bool) and math.isfinite(prob) else 0.5
        is_miss = outcome == 0
        high_conf_miss = is_miss and p_val >= 0.65
        priority = 3 if high_conf_miss else (2 if is_miss else 1)
        items.append({
            "priority": priority,
            "priority_label": "高把握看错" if high_conf_miss else ("预测未中" if is_miss else "已结算待复核"),
            "target_kind": "judgment",
            "target_id": tid,
            "symbol": j.get("symbol"),
            "name": _resolve_stock_name(name_map, j.get("symbol"), j.get("name")),
            "timestamp": str(r.get("timestamp") or j.get("time_window_end") or j.get("timestamp") or ""),
            "summary": f"预测 {j.get('direction')} ({round(p_val * 100)}%) → 实际 {r.get('horizon_direction') or r.get('actual_direction') or ('命中' if outcome else '未中')}",
            "outcome": "hit" if outcome == 1 else "miss",
            "probability": p_val,
            "mode": mode,
        })

    eq_rows = _read_jsonl_safe(root_path / "exit_quality_ledger.jsonl")
    eq_lookup, _ = _index_exit_quality(eq_rows)
    exit_rows = _read_jsonl_safe(root_path / "exit_lifecycle.jsonl")
    for er in exit_rows:
        rtype = str(er.get("record_type") or "")
        is_asm = rtype == "assessment"
        tk = "exit_assessment" if is_asm else "exit_event"
        tid = str((er.get("assessment_id") if is_asm else er.get("event_id")) or "")
        if not tid:
            continue
        eq = eq_lookup.get(tid) or eq_lookup.get(str(er.get("event_id") or ""))
        if not eq or not eq.get("horizons") or eq.get("contaminated"):
            continue
        if "agent" in evals_by_target.get(f"{tk}:{tid}", {}):
            continue
        items.append({
            "priority": 2,
            "priority_label": "卖出质量已结算",
            "target_kind": tk,
            "target_id": tid,
            "symbol": er.get("symbol"),
            "name": _resolve_stock_name(name_map, er.get("symbol"), er.get("name")),
            "timestamp": str(eq.get("settled_at") or er.get("recorded_at") or ""),
            "summary": f"退出复核 [{er.get('action') or er.get('event_type')}] 已有卖后追踪结算",
            "outcome": "settled",
        })

    rev_rows = _read_jsonl_safe(root_path / "reviews.jsonl")
    for rv in rev_rows:
        rid = str(rv.get("review_id") or "")
        if not rid:
            continue
        if "agent" in evals_by_target.get(f"trade_review:{rid}", {}):
            continue
        adherence = (rv.get("process_evaluation") or {}).get("plan_adherence")
        net_pnl = (rv.get("facts_digest") or {}).get("net_pnl")
        bad = adherence == "broke_plan" or (isinstance(net_pnl, (int, float)) and net_pnl < 0)
        items.append({
            "priority": 3 if adherence == "broke_plan" else (2 if bad else 1),
            "priority_label": "违纪平仓" if adherence == "broke_plan" else ("亏损平仓" if bad else "平仓复盘"),
            "target_kind": "trade_review",
            "target_id": rid,
            "symbol": rv.get("symbol"),
            "name": _resolve_stock_name(name_map, rv.get("symbol"), rv.get("name")),
            "timestamp": str(rv.get("recorded_at") or ""),
            "summary": str(rv.get("thesis_verification") or rv.get("lesson_hypothesis") or "平仓复盘待自评")[:120],
            "outcome": rv.get("quadrant") or "unknown",
        })

    items.sort(key=lambda x: (x["priority"], x.get("timestamp") or ""), reverse=True)
    return {
        "status": "ok",
        "total_pending": len(items),
        "high_priority_miss_count": sum(1 for x in items if x["priority"] >= 3),
        "items": items[:cap],
    }


def ingest_trade_review_hypothesis(
    root: str | Path,
    lock,
    *,
    review_report: dict,
    params: dict,
) -> dict | None:
    """Idempotently capture a `trade_review.lesson_hypothesis` into `growth_archive.jsonl` as a `trial` lesson."""
    if not isinstance(review_report, dict) or review_report.get("status") != "recorded" or review_report.get("replayed"):
        return None
    hyp = str((params or {}).get("lesson_hypothesis") or "").strip()
    if len(hyp) < 8:
        return None
    review_id = str(review_report.get("review_id") or "").strip()
    if not _is_safe_id(review_id):
        return None
    sym = _norm_sym6(str(review_report.get("symbol") or (params or {}).get("symbol") or ""))
    title = hyp[:32].strip()
    if len(title) < 2:
        return None
    req_id = _sanitize_target_id(f"auto.rev.{review_id}")
    res = _handle_upsert_lesson(Path(root), lock, {
        "lesson_id": _sanitize_target_id(f"lsn.rev.{review_id[:40]}"),
        "title": title,
        "category": "hold_and_exit",
        "stage": "trial",
        "applicable_regime": "all",
        "rule_summary": hyp[:500],
        "symbols": [sym] if sym else [],
        "scenarios": ["hold_vs_exit"],
        "support_count": 1,
        "counter_count": 0,
        "evidence_ref": f"trade_review:{review_id}",
        "actor": "agent",
        "pinned": False,
        "request_id": req_id,
    })
    return res if isinstance(res, dict) and res.get("status") == "ok" else None


def _build_overview(root: Path, *, agent_name: str, limit: int = 80) -> dict:
    name_map = _load_symbol_name_map(root)
    archive_rows = _read_jsonl_safe(root / ARCHIVE_FILENAME)
    idx = _index_archive(archive_rows, root=root)
    evals_by_target = idx["evals_by_target"]
    lessons = sorted(
        idx["lessons_map"].values(),
        key=lambda l: (0 if l.get("pinned") else 1, 0 if l.get("stage") in ("active", "hardened") else 1, l.get("updated_at") or ""),
    )
    enriched_lessons = []
    for l in lessons:
        lc = dict(l)
        syms = lc.get("symbols") or []
        lc["symbol_labels"] = [f"{name_map[s]}({s})" if s in name_map else s for s in syms]
        enriched_lessons.append(lc)
    lessons = enriched_lessons

    judgments = _read_jsonl_safe(root / "judgments.jsonl", skip_meta=True)
    results = _read_jsonl_safe(root / "results.jsonl", skip_meta=True)
    pairs, res_by_tid = _pair_judgments_and_results(judgments, results)
    blind_rows = [_redact_blind_row(r) for r in _read_jsonl_safe(root / "blind_eval_ledger.jsonl")]

    entry_items: list[dict] = []
    sorted_pairs = sorted(pairs, key=lambda tup: str(tup[0].get("timestamp") or ""), reverse=True)[:limit]
    for j, r, outcome, mode in sorted_pairs:
        tid = _judgment_target_id(j)
        tkey = f"judgment:{tid}"
        obj_res = dict(r) if isinstance(r, dict) else None
        if obj_res is not None and outcome in (0, 1):
            obj_res["gl_outcome_hit"] = outcome
            obj_res["gl_score_mode"] = mode
        entry_items.append({
            "target_kind": "judgment",
            "target_id": tid,
            "symbol": j.get("symbol"),
            "name": _resolve_stock_name(name_map, j.get("symbol"), j.get("name")),
            "timestamp": j.get("timestamp"),
            "domain": j.get("domain"),
            "record_kind": j.get("record_kind"),
            "direction": j.get("direction"),
            "probability": j.get("probability"),
            "thesis": j.get("thesis") or j.get("action_rationale"),
            "invalidation": j.get("invalidation"),
            "planned_entry": j.get("planned_entry"),
            "stop_loss": j.get("stop_loss"),
            "target": j.get("target"),
            "objective_result": obj_res,
            "evaluations": evals_by_target.get(tkey, {}),
        })

    exit_rows = _read_jsonl_safe(root / "exit_lifecycle.jsonl")
    eq_rows = _read_jsonl_safe(root / "exit_quality_ledger.jsonl")
    eq_settle_map, eq_settled_count = _index_exit_quality(eq_rows)

    exit_items: list[dict] = []
    for r in sorted(exit_rows, key=lambda x: str(x.get("recorded_at") or x.get("observed_at") or ""), reverse=True)[:limit]:
        rtype = str(r.get("record_type") or "")
        if rtype == "assessment":
            tk = "exit_assessment"
            tid = str(r.get("assessment_id") or r.get("event_id") or "")
        else:
            tk = "exit_event"
            tid = str(r.get("event_id") or "")
        if not tid:
            continue
        exit_items.append({
            "target_kind": tk,
            "target_id": tid,
            "record_type": rtype,
            "domain": r.get("domain"),
            "symbol": r.get("symbol"),
            "name": _resolve_stock_name(name_map, r.get("symbol"), r.get("name")),
            "position_id": r.get("position_id"),
            "timestamp": r.get("recorded_at") or r.get("observed_at"),
            "event_type": r.get("event_type"),
            "action": r.get("action"),
            "summary": r.get("summary") or r.get("forward_thesis"),
            "counter_evidence": r.get("strongest_counter_evidence"),
            "next_review_due": r.get("next_review_due"),
            "repeated_warning": bool(r.get("repeated_rationale_warning")),
            "objective_result": eq_settle_map.get(str(r.get("event_id") or tid)),
            "evaluations": evals_by_target.get(f"{tk}:{tid}", {}),
        })

    cat_rows = _read_jsonl_safe(root / "catalyst_reviews.jsonl")
    cat_latest: dict[str, dict] = {}
    for c in cat_rows:
        tid = _catalyst_target_id(c)
        if tid:
            merged = dict(cat_latest.get(tid, {}))
            merged.update(c)
            cat_latest[tid] = merged
    cid_counts: dict[str, int] = {}
    for c in cat_latest.values():
        cid_k = str(c.get("catalyst_id") or "").strip()
        if cid_k:
            cid_counts[cid_k] = cid_counts.get(cid_k, 0) + 1
    cat_items = []
    for tid, c in sorted(cat_latest.items(), key=lambda kv: str(kv[1].get("due_date") or ""), reverse=True)[:limit]:
        cid = str(c.get("catalyst_id") or "").strip()
        res = c.get("resolution") if isinstance(c.get("resolution"), dict) else {}
        cat_items.append({
            "target_kind": "catalyst",
            "target_id": tid,
            "catalyst_id": cid,
            "symbol": c.get("symbol"),
            "name": _resolve_stock_name(name_map, c.get("symbol"), c.get("name")),
            "position_id": c.get("position_id"),
            "status": c.get("status") or c.get("state"),
            "due_date": c.get("due_date"),
            "next_check_date": c.get("next_check_date"),
            "title": c.get("title"),
            "hypothesis": c.get("hypothesis"),
            "verdict": c.get("verdict") or res.get("verdict"),
            "summary": c.get("summary") or res.get("summary") or c.get("note"),
            "disclosure_title": c.get("disclosure_title") or res.get("disclosure_title"),
            "evaluations": evals_by_target.get(f"catalyst:{tid}") or (evals_by_target.get(f"catalyst:{cid}", {}) if cid_counts.get(cid) == 1 else {}),
        })

    rev_rows = _read_jsonl_safe(root / "reviews.jsonl")
    rev_items = []
    for r in sorted(rev_rows, key=lambda x: str(x.get("recorded_at") or ""), reverse=True)[:limit]:
        rid = str(r.get("review_id") or "")
        rev_items.append({
            "target_kind": "trade_review",
            "target_id": rid,
            "symbol": r.get("symbol"),
            "name": _resolve_stock_name(name_map, r.get("symbol"), r.get("name")),
            "domain": r.get("domain"),
            "timestamp": r.get("recorded_at"),
            "quadrant": r.get("quadrant"),
            "plan_adherence": (r.get("process_evaluation") or {}).get("plan_adherence"),
            "thesis_verification": r.get("thesis_verification"),
            "lesson_hypothesis": r.get("lesson_hypothesis"),
            "competing_explanation": r.get("competing_explanation"),
            "net_pnl": (r.get("facts_digest") or {}).get("net_pnl"),
            "hold_days": (r.get("facts_digest") or {}).get("hold_days"),
            "evaluations": evals_by_target.get(f"trade_review:{rid}", {}),
        })

    scorecard = _compute_growth_scorecard(root, evals_by_target, lessons, pairs, eq_settled_count)
    pending_reviews = build_pending_self_reviews(root, limit=12)

    return {
        "status": "ok",
        "as_of": _now_iso(),
        "agent_name": agent_name,
        "growth_scorecard": scorecard,
        "pending_self_reviews": pending_reviews,
        "lessons": lessons,
        "cabinets": {
            "entry_judgments": entry_items,
            "blind_eval_samples": blind_rows[-40:],
            "exit_decisions": exit_items,
            "catalyst_verifications": cat_items,
            "trade_reviews": rev_items,
        },
        "evaluations_count": len(idx["eval_history"]),
        "categories": sorted(VALID_LESSON_CATEGORIES),
        "quadrants": sorted(VALID_QUADRANTS),
    }


def _build_timeline(root: Path, symbol: str, *, agent_name: str) -> dict:
    sym = _norm_sym6(symbol)
    if not sym:
        return {"status": "rejected", "reason": "invalid_symbol"}
    name_map = _load_symbol_name_map(root)
    archive_rows = _read_jsonl_safe(root / ARCHIVE_FILENAME)
    idx = _index_archive(archive_rows, root=root)
    evals_by_target = idx["evals_by_target"]
    events: list[dict] = []

    for j in _read_jsonl_safe(root / "judgments.jsonl", skip_meta=True):
        if str(j.get("symbol") or "").strip()[:6] != sym:
            continue
        jid = _judgment_target_id(j)
        events.append({
            "timestamp": str(j.get("timestamp") or ""),
            "kind": "judgment",
            "title": f"判断 [{j.get('record_kind') or 'note'}] {j.get('direction') or ''}",
            "detail": j.get("thesis") or j.get("action_rationale") or "",
            "target_kind": "judgment",
            "target_id": jid,
            "evaluations": evals_by_target.get(f"judgment:{jid}", {}),
        })

    for t in (_read_json_safe(root / "trades.json", []) or []):
        if not isinstance(t, dict) or str(t.get("symbol") or "").strip()[:6] != sym:
            continue
        events.append({
            "timestamp": str(t.get("executed_at") or t.get("date") or ""),
            "kind": "fill",
            "title": f"实盘{t.get('action') or t.get('side') or 'trade'} {t.get('shares')}股 @ {t.get('price')}",
            "detail": str(t.get("reason") or ""),
        })

    for p in _read_jsonl_safe(root / "real_exit_plans.jsonl"):
        if str(p.get("symbol") or "").strip()[:6] != sym:
            continue
        events.append({
            "timestamp": str(p.get("effective_at") or p.get("recorded_at") or ""),
            "kind": "exit_plan",
            "title": f"正式退出计划 V{p.get('version')} ({p.get('state')})",
            "detail": f"止损={p.get('hard_stop')} · 目标={p.get('target')} · {p.get('thesis') or ''}",
        })

    for r in _read_jsonl_safe(root / "exit_lifecycle.jsonl"):
        if str(r.get("symbol") or "").strip()[:6] != sym:
            continue
        is_asm = r.get("record_type") == "assessment"
        tid = str(r.get("assessment_id") if is_asm else r.get("event_id") or "")
        tk = "exit_assessment" if is_asm else "exit_event"
        events.append({
            "timestamp": str(r.get("recorded_at") or r.get("observed_at") or ""),
            "kind": "exit_assessment" if is_asm else "exit_event",
            "title": f"退出复核 [{r.get('action')}]" if is_asm else f"触发事件 [{r.get('event_type')}]",
            "detail": str(r.get("forward_thesis") or r.get("summary") or ""),
            "target_kind": tk,
            "target_id": tid,
            "evaluations": evals_by_target.get(f"{tk}:{tid}", {}),
        })

    sym_cats: dict[str, dict] = {}
    for c in _read_jsonl_safe(root / "catalyst_reviews.jsonl"):
        if str(c.get("symbol") or "").strip()[:6] != sym:
            continue
        tid = _catalyst_target_id(c)
        if not tid:
            continue
        merged = dict(sym_cats.get(tid, {}))
        merged.update(c)
        sym_cats[tid] = merged
    for tid, c in sym_cats.items():
        cid = str(c.get("catalyst_id") or "").strip()
        status_txt = c.get("status") or c.get("state") or "open"
        res = c.get("resolution") if isinstance(c.get("resolution"), dict) else {}
        events.append({
            "timestamp": str(c.get("updated_at") or c.get("resolved_at") or c.get("recorded_at") or c.get("due_date") or ""),
            "kind": "catalyst",
            "title": f"催化 [{status_txt}] {c.get('title') or cid}",
            "detail": str(c.get("summary") or res.get("summary") or c.get("note") or c.get("hypothesis") or ""),
            "target_kind": "catalyst",
            "target_id": tid,
            "evaluations": evals_by_target.get(f"catalyst:{tid}") or evals_by_target.get(f"catalyst:{cid}", {}),
        })

    for r in _read_jsonl_safe(root / "reviews.jsonl"):
        if str(r.get("symbol") or "").strip()[:6] != sym:
            continue
        rid = str(r.get("review_id") or "")
        events.append({
            "timestamp": str(r.get("recorded_at") or ""),
            "kind": "trade_review",
            "title": f"平仓复盘 ({r.get('quadrant') or '未定象限'})",
            "detail": str(r.get("thesis_verification") or r.get("lesson_hypothesis") or ""),
            "target_kind": "trade_review",
            "target_id": rid,
            "evaluations": evals_by_target.get(f"trade_review:{rid}", {}),
        })

    events.sort(key=lambda e: e.get("timestamp") or "", reverse=True)
    return {
        "status": "ok",
        "symbol": sym,
        "name": _resolve_stock_name(name_map, sym),
        "agent_name": agent_name,
        "events_count": len(events),
        "events": events,
        "active_lessons": recall_active_lessons(root, symbol=sym, limit=3),
    }


def _check_replay(idx: dict, request_id: str | None, digest: str):
    if request_id is None:
        return None, None
    prev = idx["receipts"].get(request_id)
    if prev is None:
        return None, None
    if prev.get("_payload_digest") == digest:
        return {"status": "ok", "replayed": True, "record": prev}, None
    return None, {"status": "conflict", "reason": "request_id_conflict"}


def _validate_request_id(params: dict) -> tuple[str | None, dict | None]:
    if "request_id" not in params or params["request_id"] is None:
        return None, None
    rid = params["request_id"]
    if not isinstance(rid, str) or not rid.strip() or len(rid) > 128 or not _SAFE_ID_RE.match(rid.strip()):
        return None, {"status": "rejected", "reason": "invalid_request_id"}
    return rid.strip(), None


def _handle_evaluate(root: Path, lock, params: dict, symbol: str | None) -> dict:
    actor = str(params.get("actor") or "").strip()
    target_kind = str(params.get("target_kind") or "").strip()
    target_id = str(params.get("target_id") or "").strip()
    quadrant = params.get("quadrant")
    score = params.get("process_score")
    note = str(params.get("note") or "").strip()
    if actor not in VALID_ACTORS:
        return {"status": "rejected", "reason": "invalid_actor"}
    if target_kind not in VALID_TARGET_KINDS:
        return {"status": "rejected", "reason": "invalid_target_kind"}
    if not _is_safe_id(target_id):
        return {"status": "rejected", "reason": "invalid_target_id"}
    if quadrant is not None and quadrant != "" and quadrant not in VALID_QUADRANTS:
        return {"status": "rejected", "reason": "invalid_quadrant"}
    if isinstance(score, bool) or not isinstance(score, int) or not (1 <= score <= 5):
        return {"status": "rejected", "reason": "invalid_process_score"}
    if not (1 <= len(note) <= 1000):
        return {"status": "rejected", "reason": "invalid_note_length"}
    req_id, req_err = _validate_request_id(params)
    if req_err:
        return req_err
    sym_raw = params.get("symbol") or symbol
    sym = None
    if sym_raw is not None and str(sym_raw).strip() != "":
        sym = _norm_sym6(str(sym_raw))
        if not sym:
            return {"status": "rejected", "reason": "invalid_symbol"}
    scenario = str(params.get("scenario") or "general").strip()
    if scenario not in VALID_SCENARIOS:
        scenario = "general"

    record_core = {
        "record_type": "evaluation",
        "actor": actor,
        "target_kind": target_kind,
        "target_id": target_id,
        "symbol": sym,
        "industry": str(params.get("industry") or "").strip()[:32] or None,
        "scenario": scenario,
        "process_score": score,
        "quadrant": quadrant if quadrant in VALID_QUADRANTS else None,
        "note": note,
        "tags": _clean_str_list(params.get("tags"), max_items=8, max_len=24),
        "pinned_warning": bool(params.get("pinned_warning", False)),
        "archived": bool(params.get("archived", False)),
    }
    digest = _canonical_digest(record_core)
    record = {
        **record_core,
        "record_id": f"eval.{uuid.uuid4().hex[:16]}",
        "request_id": req_id or f"req.eval.{uuid.uuid4().hex[:16]}",
        "_payload_digest": digest,
        "recorded_at": _now_iso(),
    }
    try:
        with lock.acquire(timeout=5):
            idx = _index_archive(_read_jsonl_safe(root / ARCHIVE_FILENAME))
            replayed, conflict = _check_replay(idx, req_id, digest)
            if conflict:
                return conflict
            if replayed:
                return replayed
            _append_jsonl_atomic(root / ARCHIVE_FILENAME, record)
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError:
        return {"status": "unavailable", "reason": "archive_write_failed"}
    return {"status": "ok", "replayed": False, "record": record}


def _check_promotion_gate(
    root: Path,
    *,
    old_stage: str | None,
    new_stage: str,
    actor: str,
    sup_now: int,
    cnt_now: int,
    evidence_ref: str,
    hardened_target: str,
    force_promote: bool,
    distinct_ctx: int = 0,
) -> dict | None:
    if new_stage == "hardened" and len(hardened_target.strip()) < 3:
        return {
            "status": "rejected",
            "reason": "hardened_requires_target_module",
            "message": "标为已固化规则必须填写具体落地模块/配置名（hardened_target，至少 3 字符）",
        }
    needs_gate = new_stage in ("active", "hardened") and (old_stage is None or old_stage in ("trial", "retired"))
    if not needs_gate:
        return None
    emp_ok = _has_verified_empirical_doc(root, evidence_ref)
    partner_force = actor == "partner" and force_promote is True and len(evidence_ref.strip()) >= 4
    if (sup_now >= MIN_SUPPORTS_FOR_ACTIVE and sup_now > cnt_now and distinct_ctx >= MIN_DISTINCT_CONTEXTS_FOR_ACTIVE) or emp_ok or partner_force:
        return None
    return {
        "status": "rejected",
        "reason": "insufficient_evidence_for_active_promotion",
        "message": f"升格常驻/固化准则或复活退役条目需满足：至少 {MIN_SUPPORTS_FOR_ACTIVE} 次独立正向印证（跨至少 {MIN_DISTINCT_CONTEXTS_FOR_ACTIVE} 个不同标的/情境）且正 > 反，或引用 docs/ 下真实存在的实证报告文件（仅搭档可带 >=4 字依据传 force_promote=true）",
        "support_count": sup_now,
        "counter_count": cnt_now,
        "distinct_support_contexts": distinct_ctx,
    }


def _handle_upsert_lesson(root: Path, lock, params: dict) -> dict:
    title = str(params.get("title") or "").strip()
    category = str(params.get("category") or "hold_and_exit").strip()
    stage = str(params.get("stage") or "trial").strip()
    regime = str(params.get("applicable_regime") or "all").strip()
    rule_summary = str(params.get("rule_summary") or "").strip()
    evidence_ref = str(params.get("evidence_ref") or "").strip()[:300]
    hardened_target = str(params.get("hardened_target") or "").strip()[:80]
    actor = str(params.get("actor") or "partner").strip()
    if actor not in VALID_ACTORS:
        return {"status": "rejected", "reason": "invalid_actor"}
    if not (2 <= len(title) <= 80):
        return {"status": "rejected", "reason": "invalid_title"}
    if category not in VALID_LESSON_CATEGORIES:
        return {"status": "rejected", "reason": "invalid_category"}
    if stage not in VALID_LESSON_STAGES:
        return {"status": "rejected", "reason": "invalid_stage"}
    if regime not in VALID_REGIMES:
        return {"status": "rejected", "reason": "invalid_regime"}
    if not (4 <= len(rule_summary) <= 600):
        return {"status": "rejected", "reason": "invalid_rule_summary"}
    if stage == "retired" and len(evidence_ref) < 4:
        return {"status": "rejected", "reason": "retire_requires_evidence_ref"}
    req_id, req_err = _validate_request_id(params)
    if req_err:
        return req_err
    lid_raw = params.get("lesson_id")
    if lid_raw is not None and str(lid_raw).strip() != "":
        if not _is_safe_id(str(lid_raw)):
            return {"status": "rejected", "reason": "invalid_lesson_id"}
        lesson_id = str(lid_raw).strip()
    else:
        lesson_id = f"lsn.{uuid.uuid4().hex[:12]}"

    scns = [s for s in _clean_str_list(params.get("scenarios"), max_items=5, max_len=24) if s in VALID_SCENARIOS]
    if not scns:
        scns = ["general"]
    has_sup_param = "support_count" in params
    has_cnt_param = "counter_count" in params
    raw_sup = params.get("support_count", 0)
    raw_cnt = params.get("counter_count", 0)
    if isinstance(raw_sup, bool) or not isinstance(raw_sup, int) or raw_sup < 0:
        raw_sup = 0
    if isinstance(raw_cnt, bool) or not isinstance(raw_cnt, int) or raw_cnt < 0:
        raw_cnt = 0

    try:
        with lock.acquire(timeout=5):
            idx = _index_archive(_read_jsonl_safe(root / ARCHIVE_FILENAME), root=root)
            existing = idx["lessons_map"].get(lesson_id)
            old_stage = existing.get("stage") if existing else None
            ev_map = idx["evidence_by_lesson"].get(lesson_id, {})
            ev_sup = sum(1 for e in ev_map.values() if e.get("verdict") == "support")
            ev_cnt = sum(1 for e in ev_map.values() if e.get("verdict") == "counter")
            ev_ctxs = {
                f"sym:{str(e.get('symbol') or '').strip()}" if str(e.get("symbol") or "").strip() else f"ev:{e.get('evidence_id')}"
                for e in ev_map.values() if e.get("verdict") == "support"
            }
            if existing is not None:
                prev_bsup = int(existing.get("base_support_count", existing.get("support_count", 0)) or 0)
                prev_bcnt = int(existing.get("base_counter_count", existing.get("counter_count", 0)) or 0)
                if actor == "agent":
                    base_sup, base_cnt = prev_bsup, prev_bcnt
                else:
                    base_sup = raw_sup if has_sup_param else prev_bsup
                    base_cnt = raw_cnt if has_cnt_param else prev_bcnt
            else:
                base_sup = min(raw_sup, 1) if actor == "agent" else raw_sup
                base_cnt = min(raw_cnt, 1) if actor == "agent" else raw_cnt
            eff_ev_ref = evidence_ref or (str(existing.get("evidence_ref") or "") if existing else "")
            eff_hardened = hardened_target or (str(existing.get("hardened_target") or "") if existing else "")
            gate_err = _check_promotion_gate(
                root,
                old_stage=old_stage,
                new_stage=stage,
                actor=actor,
                sup_now=base_sup + ev_sup,
                cnt_now=base_cnt + ev_cnt,
                evidence_ref=eff_ev_ref,
                hardened_target=eff_hardened,
                force_promote=params.get("force_promote") is True,
                distinct_ctx=len(ev_ctxs) + (min(base_sup, 1) if base_sup > 0 and not ev_ctxs else 0),
            )
            if gate_err is not None:
                return gate_err

            record_core = {
                "record_type": "lesson",
                "lesson_id": lesson_id,
                "title": title,
                "category": category,
                "stage": stage,
                "applicable_regime": regime,
                "rule_summary": rule_summary,
                "symbols": _clean_str_list(params.get("symbols"), max_items=12, max_len=6, sym6_only=True),
                "industries": _clean_str_list(params.get("industries"), max_items=8, max_len=24),
                "scenarios": scns,
                "support_count": base_sup,
                "counter_count": base_cnt,
                "base_support_count": base_sup,
                "base_counter_count": base_cnt,
                "evidence_ref": eff_ev_ref,
                "hardened_target": eff_hardened,
                "pinned": bool(params.get("pinned", False)) if stage != "retired" else False,
                "actor": actor,
                "is_seed": False,
            }
            digest = _canonical_digest(record_core)
            record = {
                **record_core,
                "record_id": f"lsnrec.{uuid.uuid4().hex[:12]}",
                "request_id": req_id or f"req.lsn.{uuid.uuid4().hex[:16]}",
                "_payload_digest": digest,
                "updated_at": _now_iso(),
            }
            replayed, conflict = _check_replay(idx, req_id, digest)
            if conflict:
                return conflict
            if replayed:
                return replayed
            _append_jsonl_atomic(root / ARCHIVE_FILENAME, record)
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError:
        return {"status": "unavailable", "reason": "archive_write_failed"}
    return {"status": "ok", "replayed": False, "record": record}


def _handle_transition_lesson(root: Path, lock, params: dict) -> dict:
    lesson_id = str(params.get("lesson_id") or "").strip()
    new_stage = str(params.get("stage") or "").strip()
    evidence_ref = str(params.get("evidence_ref") or "").strip()[:300]
    tx_actor = str(params.get("actor") or "partner").strip()
    if tx_actor not in VALID_ACTORS:
        return {"status": "rejected", "reason": "invalid_actor"}
    if not _is_safe_id(lesson_id):
        return {"status": "rejected", "reason": "invalid_lesson_id"}
    if new_stage not in VALID_LESSON_STAGES:
        return {"status": "rejected", "reason": "invalid_stage"}
    if new_stage == "retired" and len(evidence_ref) < 4:
        return {"status": "rejected", "reason": "retire_requires_evidence_ref"}
    req_id, req_err = _validate_request_id(params)
    if req_err:
        return req_err
    try:
        with lock.acquire(timeout=5):
            idx = _index_archive(_read_jsonl_safe(root / ARCHIVE_FILENAME), root=root)
            existing = idx["lessons_map"].get(lesson_id)
            if not existing:
                return {"status": "not_found", "reason": "lesson_not_found"}
            old_stage = existing.get("stage")
            sup_now = int(existing.get("support_count", 0) or 0)
            cnt_now = int(existing.get("counter_count", 0) or 0)
            eff_ev_ref = evidence_ref or str(existing.get("evidence_ref") or "")
            eff_hardened = str(
                params.get("hardened_target") if params.get("hardened_target") is not None
                else (existing.get("hardened_target") or "")
            ).strip()[:80]
            gate_err = _check_promotion_gate(
                root,
                old_stage=old_stage,
                new_stage=new_stage,
                actor=tx_actor,
                sup_now=sup_now,
                cnt_now=cnt_now,
                evidence_ref=eff_ev_ref,
                hardened_target=eff_hardened,
                force_promote=params.get("force_promote") is True,
                distinct_ctx=int(existing.get("distinct_support_contexts", 0) or 0),
            )
            if gate_err is not None:
                return gate_err
            merged = dict(existing)
            base_sup = int(existing.get("base_support_count", existing.get("support_count", 0)) or 0)
            base_cnt = int(existing.get("base_counter_count", existing.get("counter_count", 0)) or 0)
            merged.update({
                "record_type": "lesson",
                "lesson_id": lesson_id,
                "stage": new_stage,
                "support_count": base_sup,
                "counter_count": base_cnt,
                "base_support_count": base_sup,
                "base_counter_count": base_cnt,
                "evidence_ref": eff_ev_ref,
                "hardened_target": eff_hardened,
                "pinned": bool(params["pinned"]) if "pinned" in params else (False if new_stage == "retired" else bool(existing.get("pinned"))),
                "is_seed": False,
                "actor": tx_actor,
            })
            for dk in (
                "record_id", "request_id", "_payload_digest", "updated_at",
                "evidence_ids", "recent_evidence", "has_empirical_backing",
                "promotion_ready", "demotion_warning",
            ):
                merged.pop(dk, None)
            digest = _canonical_digest(merged)
            replayed, conflict = _check_replay(idx, req_id, digest)
            if conflict:
                return conflict
            if replayed:
                return replayed
            record = {
                **merged,
                "record_id": f"lsntx.{uuid.uuid4().hex[:12]}",
                "request_id": req_id or f"req.lsntx.{uuid.uuid4().hex[:16]}",
                "_payload_digest": digest,
                "updated_at": _now_iso(),
            }
            _append_jsonl_atomic(root / ARCHIVE_FILENAME, record)
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError:
        return {"status": "unavailable", "reason": "archive_write_failed"}
    return {"status": "ok", "replayed": False, "record": record}


def _handle_record_evidence(root: Path, lock, params: dict, symbol: str | None) -> dict:
    lesson_id = str(params.get("lesson_id") or "").strip()
    evidence_id = str(params.get("evidence_id") or "").strip()
    verdict = str(params.get("verdict") or "").strip()
    actor = str(params.get("actor") or "agent").strip()
    note = str(params.get("note") or "").strip()[:400]
    if not _is_safe_id(lesson_id):
        return {"status": "rejected", "reason": "invalid_lesson_id"}
    if not _is_safe_id(evidence_id):
        return {"status": "rejected", "reason": "invalid_evidence_id"}
    if verdict not in ("support", "counter"):
        return {"status": "rejected", "reason": "invalid_evidence_verdict"}
    if actor not in VALID_ACTORS:
        return {"status": "rejected", "reason": "invalid_actor"}
    req_id, req_err = _validate_request_id(params)
    if req_err:
        return req_err
    sym_raw = params.get("symbol") or symbol
    sym = None
    if sym_raw is not None and str(sym_raw).strip() != "":
        sym = _norm_sym6(str(sym_raw))
        if not sym:
            return {"status": "rejected", "reason": "invalid_symbol"}

    record_core = {
        "record_type": "lesson_evidence",
        "lesson_id": lesson_id,
        "evidence_id": evidence_id,
        "verdict": verdict,
        "actor": actor,
        "symbol": sym,
        "note": note,
    }
    digest = _canonical_digest(record_core)
    record = {
        **record_core,
        "record_id": f"lsnev.{uuid.uuid4().hex[:12]}",
        "request_id": req_id or f"req.lsnev.{uuid.uuid4().hex[:16]}",
        "_payload_digest": digest,
        "recorded_at": _now_iso(),
    }
    try:
        with lock.acquire(timeout=5):
            rows = _read_jsonl_safe(root / ARCHIVE_FILENAME)
            idx = _index_archive(rows, root=root)
            existing = idx["lessons_map"].get(lesson_id)
            if not existing:
                return {"status": "not_found", "reason": "lesson_not_found"}
            replayed, conflict = _check_replay(idx, req_id, digest)
            if conflict:
                return conflict
            if replayed:
                return {**replayed, "deduplicated": True, "lesson": existing}
            prev_ev = (idx["evidence_by_lesson"].get(lesson_id) or {}).get(evidence_id)
            if prev_ev is not None:
                if prev_ev.get("verdict") == verdict:
                    return {
                        "status": "ok",
                        "replayed": True,
                        "deduplicated": True,
                        "record": prev_ev,
                        "lesson": existing,
                    }
                return {
                    "status": "conflict",
                    "reason": "evidence_id_verdict_conflict",
                    "message": "同一 evidence_id 已登记不同印证结论，禁止重复改计数",
                }
            _append_jsonl_atomic(root / ARCHIVE_FILENAME, record)
            after_idx = _index_archive(rows + [record], root=root)
            updated_lesson = after_idx["lessons_map"].get(lesson_id)
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError:
        return {"status": "unavailable", "reason": "archive_write_failed"}
    return {
        "status": "ok",
        "replayed": False,
        "deduplicated": False,
        "record": record,
        "lesson": updated_lesson,
    }


def growth_archive_command(root: str | Path, lock, *, symbol: str | None = None, params=None) -> dict:
    root_path = Path(root)
    p = params if isinstance(params, dict) else {}
    action = str(p.get("action") or "overview").strip()
    agent_name = _detect_agent_name(root_path)

    if action == "overview":
        lim = p.get("limit", 80)
        lim = int(lim) if isinstance(lim, int) and not isinstance(lim, bool) and 1 <= lim <= 200 else 80
        return _build_overview(root_path, agent_name=agent_name, limit=lim)
    if action == "timeline":
        return _build_timeline(root_path, str(p.get("symbol") or symbol or ""), agent_name=agent_name)
    if action == "evaluate":
        return _handle_evaluate(root_path, lock, p, symbol)
    if action == "upsert_lesson":
        return _handle_upsert_lesson(root_path, lock, p)
    if action == "transition_lesson":
        return _handle_transition_lesson(root_path, lock, p)
    if action == "record_evidence":
        return _handle_record_evidence(root_path, lock, p, symbol)
    if action == "pending_reviews":
        lim = p.get("limit", 12)
        lim = int(lim) if isinstance(lim, int) and not isinstance(lim, bool) and 1 <= lim <= 50 else 12
        return build_pending_self_reviews(root_path, limit=lim)
    if action == "recall":
        items = recall_active_lessons(
            root_path,
            symbol=p.get("symbol") or symbol,
            symbols=p.get("symbols") if isinstance(p.get("symbols"), list) else None,
            industry=p.get("industry"),
            scenario=p.get("scenario"),
            market_trend=p.get("market_trend"),
            limit=p.get("limit", 3),
        )
        return {"status": "ok", "active_lessons": items}
    return {"status": "rejected", "reason": "unknown_growth_archive_action"}
