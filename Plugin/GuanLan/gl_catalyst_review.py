"""Independent append-only catalyst review ledger and internal wakeup state.

Zero heavy imports (no pandas/numpy/akshare/pandas_ta).
Strict recovery-domain isolation: NEVER write real_exit_plans.jsonl or register
catalyst_reviews.jsonl / catalyst_wakeup_state.json in RealRecoveryStore._LEDGER_NAMES.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import tempfile
import uuid
from datetime import datetime, date, timedelta, timezone
from pathlib import Path

from filelock import Timeout

from ledger_io import atomic_write_json

_CHINA = timezone(timedelta(hours=8))
LEDGER_FILE = "catalyst_reviews.jsonl"
WAKEUP_STATE_FILE = "catalyst_wakeup_state.json"

_DOMAINS = ("real", "paper")
_STATES = ("open", "verified", "cancelled")
_VERDICTS = ("exceeded", "in_line", "below", "invalidated")
_CANCEL_REASONS = ("position_closed", "thesis_superseded", "duplicate_or_mistaken_entry")
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$")
_REQ_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
_SYM_RE = re.compile(r"^[0-9]{6}$")
_HHMM_RE = re.compile(r"^([01][0-9]|2[0-3]):([0-5][0-9])$")

_LEGACY_PREFIX = "legacy_plan_date:"
_LEASE_SECONDS = 600
_MAX_DAILY_FAILURES = 3
_RETRY_BACKOFF_SECONDS = (300, 900, 1800)


def _canonical(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False,
                      allow_nan=False, separators=(",", ":"))


def _sha256_hex(value) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _text(value, limit: int = 2000) -> bool:
    return isinstance(value, str) and 0 < len(value.strip()) <= limit


def _iso_date(value) -> str | None:
    if not isinstance(value, str):
        return None
    s = value.strip()
    try:
        parsed = date.fromisoformat(s)
    except ValueError:
        return None
    return s if parsed.isoformat() == s else None


def _aware_stamp(now) -> datetime:
    if callable(now):
        dt = now()
    elif isinstance(now, (int, float)) and not isinstance(now, bool):
        dt = datetime.fromtimestamp(now, _CHINA)
    elif isinstance(now, datetime):
        dt = now
    else:
        dt = datetime.now(_CHINA)
    if dt.utcoffset() is None:
        dt = dt.replace(tzinfo=_CHINA)
    return dt.astimezone(_CHINA)


def _epoch_seconds(now) -> float:
    return _aware_stamp(now).timestamp()


def _legacy_id(due_date: str) -> str:
    return f"{_LEGACY_PREFIX}{due_date}"


def _valid_catalyst_id(value) -> bool:
    if not isinstance(value, str):
        return False
    if value.startswith(_LEGACY_PREFIX):
        return _iso_date(value[len(_LEGACY_PREFIX):]) is not None
    return _ID_RE.fullmatch(value) is not None


def _make_catalyst_id(domain: str, position_id: str, due_date: str, title: str) -> str:
    digest = _sha256_hex([domain, position_id, due_date, title.strip()])[:16]
    return f"cat.{digest}"


def _key_str(domain: str, position_id: str, catalyst_id: str) -> str:
    return f"{domain}|{position_id}|{catalyst_id}"


def _read_jsonl_safe(path: Path) -> tuple[str, list[dict]]:
    try:
        st = path.lstat()
    except FileNotFoundError:
        return "missing", []
    except OSError:
        return "unavailable", []
    if not stat.S_ISREG(st.st_mode):
        return "unavailable", []
    rows: list[dict] = []
    try:
        raw = path.read_text(encoding="utf-8")
        for line in raw.splitlines():
            s = line.strip()
            if not s:
                continue
            obj = json.loads(s)
            if not isinstance(obj, dict):
                return "unavailable", []
            rows.append(obj)
    except (OSError, ValueError, TypeError):
        return "unavailable", []
    return "ok", rows


def _replace_jsonl(path: Path, rows: list[dict]) -> None:
    text = "".join(json.dumps(r, ensure_ascii=False, allow_nan=False) + "\n" for r in rows)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent,
            prefix=".catalyst-reviews-", suffix=".tmp", delete=False,
        ) as stream:
            tmp = Path(stream.name)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        tmp = None
    finally:
        if tmp is not None:
            try:
                tmp.unlink()
            except OSError:
                pass


def _read_positions_list(root: Path, domain: str) -> tuple[str, list[dict]]:
    name = "positions.json" if domain == "real" else "paper_positions.json"
    path = root / name
    try:
        st = path.lstat()
    except FileNotFoundError:
        return "missing", []
    except OSError:
        return "unavailable", []
    if not stat.S_ISREG(st.st_mode):
        return "unavailable", []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        rows = data.get("positions") if isinstance(data, dict) else None
        if not isinstance(rows, list) or any(not isinstance(r, dict) for r in rows):
            return "unavailable", []
        return "ok", rows
    except (OSError, ValueError, TypeError):
        return "unavailable", []


def _read_plan_rows_safe(root: Path, domain: str) -> tuple[str, list[dict]]:
    name = "real_exit_plans.jsonl" if domain == "real" else "paper_exit_plans.jsonl"
    return _read_jsonl_safe(root / name)


def _latest_confirmed_plan_for_pos(plan_rows: list[dict], domain: str, position_id: str,
                                   as_of_dt: datetime | None = None) -> dict | None:
    best = None
    best_ver = -1
    for row in plan_rows:
        if (row.get("domain") != domain
                or row.get("position_id") != position_id
                or row.get("state") != "confirmed"):
            continue
        ver = row.get("version")
        if type(ver) is not int or ver < 1:
            continue
        if as_of_dt is not None:
            eff = row.get("effective_at") or row.get("confirmed_at")
            if isinstance(eff, str):
                try:
                    eff_dt = datetime.fromisoformat(eff)
                    if eff_dt.utcoffset() is not None and eff_dt > as_of_dt:
                        continue
                except ValueError:
                    continue
        if ver > best_ver:
            best = row
            best_ver = ver
    return best


def fold_catalyst_reviews(root: str | Path) -> dict:
    """Fold append-only catalyst_reviews.jsonl into current 3-state records."""
    root_path = Path(root)
    status, rows = _read_jsonl_safe(root_path / LEDGER_FILE)
    if status != "ok":
        return {
            "status": status,
            "by_key": {},
            "by_position": {},
            "by_request_id": {},
            "rows": [],
        }

    by_key: dict[tuple[str, str, str], dict] = {}
    by_request_id: dict[str, dict] = {}
    for ev in rows:
        domain = ev.get("domain")
        pid = ev.get("position_id")
        cid = ev.get("catalyst_id")
        state = ev.get("state")
        if (domain not in _DOMAINS or not _text(pid, 128)
                or not _valid_catalyst_id(cid) or state not in _STATES):
            return {
                "status": "unavailable",
                "reason": "corrupt_catalyst_review_record",
                "by_key": {},
                "by_position": {},
                "by_request_id": {},
                "rows": [],
            }
        key = (domain, pid, cid)
        prev = by_key.get(key)
        rev = int(ev.get("revision") or ((prev["revision"] + 1) if prev else 1))
        if prev is None:
            rec = {
                "domain": domain,
                "position_id": pid,
                "symbol": ev.get("symbol"),
                "catalyst_id": cid,
                "title": ev.get("title"),
                "title_status": "identified" if _text(ev.get("title"), 300) else "unidentified_from_date_only",
                "hypothesis": ev.get("hypothesis"),
                "due_date": ev.get("due_date"),
                "source_plan_version": ev.get("source_plan_version"),
                "state": state,
                "revision": rev,
                "next_check_date": ev.get("next_check_date"),
                "pending_reason": ev.get("pending_reason"),
                "last_note": ev.get("note") or ev.get("last_note"),
                "last_checked_at": ev.get("recorded_at"),
                "created_at": ev.get("recorded_at"),
                "updated_at": ev.get("recorded_at"),
                "resolution": ev.get("resolution"),
                "cancel_reason": ev.get("cancel_reason"),
                "cancel_summary": ev.get("summary") if state == "cancelled" else None,
                "resolved_at": ev.get("resolved_at") if state in ("verified", "cancelled") else None,
                "synthetic_from_exit_plan": False,
                "legacy_plan_date": ev.get("legacy_plan_date") or (
                    cid[len(_LEGACY_PREFIX):] if cid.startswith(_LEGACY_PREFIX) else None
                ),
            }
        else:
            rec = dict(prev)
            rec["state"] = state
            rec["revision"] = rev
            rec["updated_at"] = ev.get("recorded_at")
            if _text(ev.get("title"), 300):
                rec["title"] = ev["title"].strip()
                rec["title_status"] = "identified"
            if _text(ev.get("hypothesis"), 2000):
                rec["hypothesis"] = ev["hypothesis"].strip()
            if ev.get("source_plan_version") is not None:
                rec["source_plan_version"] = ev.get("source_plan_version")
            if state == "open":
                if "next_check_date" in ev:
                    rec["next_check_date"] = ev.get("next_check_date")
                if "pending_reason" in ev:
                    rec["pending_reason"] = ev.get("pending_reason")
                if ev.get("note") is not None:
                    rec["last_note"] = ev.get("note")
                if ev.get("op") == "defer":
                    rec["last_checked_at"] = ev.get("recorded_at")
            elif state == "verified":
                rec["resolution"] = ev.get("resolution")
                rec["resolved_at"] = ev.get("resolved_at") or ev.get("recorded_at")
                rec["next_check_date"] = None
                rec["pending_reason"] = None
                rec["last_checked_at"] = ev.get("recorded_at")
            elif state == "cancelled":
                rec["cancel_reason"] = ev.get("cancel_reason")
                rec["cancel_summary"] = ev.get("summary")
                rec["resolved_at"] = ev.get("resolved_at") or ev.get("recorded_at")
                rec["next_check_date"] = None
                rec["pending_reason"] = None
        by_key[key] = rec
        req_id = ev.get("request_id")
        if isinstance(req_id, str) and req_id:
            by_request_id[req_id] = {"event": ev, "record": dict(rec)}

    by_position: dict[tuple[str, str], list[dict]] = {}
    for (domain, pid, _cid), rec in by_key.items():
        by_position.setdefault((domain, pid), []).append(rec)
    for items in by_position.values():
        items.sort(key=lambda r: (str(r.get("due_date") or "9999-99-99"), str(r.get("catalyst_id") or "")))

    return {
        "status": "ok",
        "by_key": by_key,
        "by_position": by_position,
        "by_request_id": by_request_id,
        "rows": rows,
    }


def _enrich_item_due(item: dict, as_of_date: str) -> dict:
    out = dict(item)
    due_date = _iso_date(out.get("due_date"))
    next_check = _iso_date(out.get("next_check_date"))
    out["effective_due_date"] = next_check or due_date
    if out.get("state") == "open" and due_date is not None:
        raw_due = as_of_date >= due_date
        check_due = (next_check is None) or (as_of_date >= next_check)
        out["is_due"] = bool(raw_due and check_due)
        out["overdue"] = bool(as_of_date > due_date)
    else:
        out["is_due"] = False
        out["overdue"] = False
    return out


def _matches_plan_date(rec: dict, plan_date: str) -> bool:
    if rec.get("due_date") == plan_date:
        return True
    if rec.get("catalyst_id") == _legacy_id(plan_date):
        return True
    if rec.get("legacy_plan_date") == plan_date:
        return True
    return False


def summarize_position_catalysts(
    root: str | Path,
    *,
    domain: str,
    position_id: str | None,
    plan_catalyst_date: str | None,
    as_of_date: str,
    folded: dict | None = None,
) -> dict:
    """Union-read legacy single plan date with independent catalyst_reviews.jsonl."""
    clean_plan_date = _iso_date(plan_catalyst_date) if isinstance(plan_catalyst_date, str) else None
    if folded is None:
        folded = fold_catalyst_reviews(root)
    source_status = folded.get("status", "missing")
    stored_items: list[dict] = []
    if source_status == "ok" and position_id:
        stored_items = list((folded.get("by_position") or {}).get((domain, position_id), ()))

    items = [_enrich_item_due(r, as_of_date) for r in stored_items]
    if clean_plan_date is not None:
        covered = any(_matches_plan_date(r, clean_plan_date) for r in stored_items)
        if not covered:
            synth = {
                "domain": domain,
                "position_id": position_id,
                "catalyst_id": _legacy_id(clean_plan_date),
                "title": None,
                "title_status": "unidentified_from_date_only",
                "hypothesis": None,
                "due_date": clean_plan_date,
                "next_check_date": None,
                "state": "open",
                "revision": 0,
                "synthetic_from_exit_plan": True,
                "legacy_plan_date": clean_plan_date,
            }
            items.append(_enrich_item_due(synth, as_of_date))
            items.sort(key=lambda r: (str(r.get("due_date") or "9999-99-99"), str(r.get("catalyst_id") or "")))

    open_items = [r for r in items if r.get("state") == "open"]
    due_items = [r for r in open_items if r.get("is_due")]
    verified_items = [r for r in items if r.get("state") == "verified"]
    falsified_count = sum(
        1 for r in verified_items
        if (r.get("resolution") or {}).get("verdict") in ("invalidated", "falsified")
    )
    below_expectation_count = sum(
        1 for r in verified_items
        if (r.get("resolution") or {}).get("verdict") == "below"
    )

    # Earliest open due_date prevents newer future dates from masking older unresolved items.
    open_dates = [r["due_date"] for r in open_items if _iso_date(r.get("due_date"))]
    if open_dates:
        summary_date = min(open_dates)
    elif clean_plan_date is not None and any(_matches_plan_date(r, clean_plan_date) and r.get("state") in ("verified", "cancelled") for r in stored_items):
        summary_date = None
    else:
        summary_date = clean_plan_date

    # When ledger is missing and no resolved records exist, fall back cleanly to legacy date check.
    if source_status == "missing" and not stored_items:
        catalyst_due = bool(clean_plan_date and as_of_date >= clean_plan_date)
    else:
        catalyst_due = bool(due_items)

    return {
        "source_status": source_status,
        "catalyst_review_date": summary_date,
        "catalyst_due": catalyst_due,
        "catalyst_open_count": len(open_items),
        "due_count": len(due_items),
        "verified_count": len(verified_items),
        "falsified_count": falsified_count,
        "below_expectation_count": below_expectation_count,
        "items": items,
    }


def check_plan_catalyst_transition(
    root: str | Path,
    *,
    domain: str,
    position_id: str | None,
    prev_cat: str | None,
    new_cat: str | None,
    today_iso: str,
) -> dict | None:
    """Validate exit-plan catalyst_review_date changes against prev_plan and catalyst_reviews.jsonl.

    Returns None when allowed, or a structured status='rejected' payload when blocked.
    """
    prev_clean = _iso_date(prev_cat) if isinstance(prev_cat, str) else None
    new_clean = _iso_date(new_cat) if isinstance(new_cat, str) else None

    if prev_clean is None:
        if new_clean is not None and new_clean < today_iso:
            return {
                "status": "rejected",
                "reason": "catalyst_review_date_in_past",
                "message": "新设催化复核日期不得早于今日",
                "requested_catalyst_review_date": new_clean,
                "as_of_date": today_iso,
            }
        return None

    folded = fold_catalyst_reviews(root)
    if folded.get("status") == "unavailable":
        return {
            "status": "blocked",
            "reason": "catalyst_review_ledger_unreadable",
            "message": "催化复核台账不可读，无法确认历史催化是否已核销",
        }

    stored = (folded.get("by_position") or {}).get((domain, position_id), []) if position_id else []
    prev_records = [r for r in stored if _matches_plan_date(r, prev_clean)]
    prev_resolved = bool(prev_records) and all(
        r.get("state") in ("verified", "cancelled") for r in prev_records
    )

    if prev_resolved:
        if new_clean is not None and new_clean < today_iso and new_clean != prev_clean:
            return {
                "status": "rejected",
                "reason": "catalyst_review_date_in_past",
                "message": "新设催化复核日期不得早于今日",
                "requested_catalyst_review_date": new_clean,
                "as_of_date": today_iso,
            }
        return None

    # Previous catalyst date is still unresolved.
    if new_clean == prev_clean:
        return None
    if new_clean is None:
        return {
            "status": "rejected",
            "reason": "catalyst_silent_clear_forbidden",
            "message": "历史催化事项尚未核销，禁止在退出计划中静默清空日期",
            "previous_catalyst_review_date": prev_clean,
        }
    if new_clean < today_iso:
        return {
            "status": "rejected",
            "reason": "catalyst_review_date_in_past",
            "message": "禁止将催化复核日期改为其他过去日期",
            "previous_catalyst_review_date": prev_clean,
            "requested_catalyst_review_date": new_clean,
            "as_of_date": today_iso,
        }

    # Allow advancing plan date to a future catalyst ONLY when both prev and new are
    # independently tracked as open records in catalyst_reviews.jsonl (CAT-T06).
    prev_tracked_open = any(r.get("state") == "open" for r in prev_records)
    new_tracked_open = any(
        r.get("state") == "open" and _matches_plan_date(r, new_clean) for r in stored
    )
    if prev_tracked_open and new_tracked_open:
        return None

    return {
        "status": "rejected",
        "reason": "unresolved_catalyst_date_overwrite_forbidden",
        "message": "原催化事项尚未核销或独立建档，不得直接改期替代复核；请先用 catalyst_review 延期(defer)、核销(resolve)或独立建档(upsert)",
        "previous_catalyst_review_date": prev_clean,
        "requested_catalyst_review_date": new_clean,
    }


def _reject(reason: str, message: str, **extra) -> dict:
    out = {"status": "rejected", "reason": reason, "message": message}
    out.update(extra)
    return out


def _check_replay(folded: dict, request_id: str | None, op: str, symbol: str,
                  domain: str, position_id: str, catalyst_id: str, payload_digest: str) -> dict | None:
    if not request_id:
        return None
    hit = (folded.get("by_request_id") or {}).get(request_id)
    if hit is None:
        return None
    ev = hit["event"]
    if (ev.get("op") != op or ev.get("symbol") != symbol
            or ev.get("domain") != domain or ev.get("position_id") != position_id
            or ev.get("catalyst_id") != catalyst_id
            or ev.get("payload_digest") != payload_digest):
        return {
            "status": "conflict",
            "reason": "request_id_conflict",
            "message": "同一 request_id 已绑定不同催化复核操作或参数",
        }
    return {
        "status": "recorded",
        "replayed": True,
        "item": hit["record"],
        "scope": "catalyst_review_ledger_only_no_plan_or_trade_changes",
    }


def catalyst_review_command(
    root: str | Path,
    lock,
    *,
    symbol: str | None = None,
    params: dict | None = None,
    now=lambda: datetime.now(_CHINA),
) -> dict:
    """Unified command handler for catalyst_review(action=list|upsert|defer|resolve)."""
    p = params if isinstance(params, dict) else {}
    action = p.get("action")
    if action not in ("list", "upsert", "defer", "resolve"):
        return _reject("invalid_catalyst_action", "params.action 须为 list|upsert|defer|resolve")

    stamp = _aware_stamp(now)
    today_iso = _iso_date(p.get("as_of_date")) if action == "list" and "as_of_date" in p else stamp.date().isoformat()
    if today_iso is None:
        return _reject("invalid_as_of_date", "as_of_date 须为合法 YYYY-MM-DD")

    root_path = Path(root)

    if action == "list":
        allowed = {"action", "domain", "symbol", "position_id", "state", "due_only", "active_positions_only", "as_of_date"}
        if set(p) - allowed:
            return _reject("invalid_catalyst_list_parameters", "存在未支持的列表筛选参数")
        domain_filter = p.get("domain", "real")
        if domain_filter not in ("real", "paper", "all"):
            return _reject("invalid_domain", "domain 须为 real|paper|all")
        state_filter = p.get("state", "all")
        if state_filter not in ("open", "verified", "cancelled", "all"):
            return _reject("invalid_state_filter", "state 须为 open|verified|cancelled|all")
        due_only = p.get("due_only", False)
        active_only = p.get("active_positions_only", True)
        if not isinstance(due_only, bool) or not isinstance(active_only, bool):
            return _reject("invalid_boolean_parameter", "due_only 与 active_positions_only 须为布尔值")
        sym_filter = symbol or p.get("symbol")
        if sym_filter is not None and (not isinstance(sym_filter, str) or not _SYM_RE.fullmatch(sym_filter)):
            return _reject("invalid_symbol", "symbol 须为六位数字代码字符串")
        pid_filter = p.get("position_id")
        if pid_filter is not None and not _text(pid_filter, 128):
            return _reject("invalid_position_id", "position_id 无效")

        domains = ("real", "paper") if domain_filter == "all" else (domain_filter,)
        try:
            with lock.acquire(timeout=2):
                folded = fold_catalyst_reviews(root_path)
                if folded["status"] == "unavailable":
                    return {"status": "unavailable", "reason": "catalyst_review_ledger_unreadable"}
                items_out: list[dict] = []
                for dom in domains:
                    pos_status, pos_rows = _read_positions_list(root_path, dom)
                    if pos_status == "unavailable":
                        return {"status": "unavailable", "reason": f"{dom}_positions_unreadable"}
                    plan_status, plan_rows = _read_plan_rows_safe(root_path, dom)
                    if plan_status == "unavailable":
                        return {"status": "unavailable", "reason": f"{dom}_exit_plans_unreadable"}

                    seen_pids: set[str] = set()
                    for pos in pos_rows:
                        if active_only and pos.get("status") != "active":
                            continue
                        pos_sym = pos.get("symbol")
                        pos_id = pos.get("position_id")
                        if not isinstance(pos_id, str) or not pos_id:
                            continue
                        if sym_filter and pos_sym != sym_filter:
                            continue
                        if pid_filter and pos_id != pid_filter:
                            continue
                        seen_pids.add(pos_id)
                        plan = _latest_confirmed_plan_for_pos(plan_rows, dom, pos_id, as_of_dt=stamp)
                        summary = summarize_position_catalysts(
                            root_path,
                            domain=dom,
                            position_id=pos_id,
                            plan_catalyst_date=plan.get("catalyst_review_date") if plan else None,
                            as_of_date=today_iso,
                            folded=folded,
                        )
                        for rec in summary["items"]:
                            rec_out = dict(rec, symbol=rec.get("symbol") or pos_sym,
                                           position_name=pos.get("name"),
                                           position_status=pos.get("status"))
                            items_out.append(rec_out)

                    if not active_only:
                        for (r_dom, r_pid), recs in (folded.get("by_position") or {}).items():
                            if r_dom != dom or r_pid in seen_pids:
                                continue
                            if pid_filter and r_pid != pid_filter:
                                continue
                            for rec in recs:
                                if sym_filter and rec.get("symbol") != sym_filter:
                                    continue
                                items_out.append(_enrich_item_due(rec, today_iso))

                if state_filter != "all":
                    items_out = [r for r in items_out if r.get("state") == state_filter]
                if due_only:
                    items_out = [r for r in items_out if r.get("is_due")]
                items_out.sort(key=lambda r: (
                    0 if r.get("is_due") else 1,
                    str(r.get("due_date") or "9999-99-99"),
                    str(r.get("symbol") or ""),
                    str(r.get("catalyst_id") or ""),
                ))
                return {
                    "status": "ok",
                    "as_of_date": today_iso,
                    "ledger_status": folded["status"],
                    "count": len(items_out),
                    "open_count": sum(1 for r in items_out if r.get("state") == "open"),
                    "due_count": sum(1 for r in items_out if r.get("is_due")),
                    "items": items_out,
                    "scope": "read_only_catalyst_review_union_view",
                }
        except Timeout:
            return {"status": "blocked", "reason": "ledger_busy"}
        except (OSError, ValueError, TypeError):
            return {"status": "unavailable", "reason": "catalyst_review_list_unavailable"}

    # Mutating actions require top-level 6-digit symbol and position_id.
    sym = symbol if isinstance(symbol, str) else None
    if not sym or not _SYM_RE.fullmatch(sym):
        return _reject("invalid_symbol", "写操作必须在顶层传六位数字证券代码 symbol")
    domain = p.get("domain", "real")
    if domain not in _DOMAINS:
        return _reject("invalid_domain", "domain 须为 real|paper")
    position_id = p.get("position_id")
    if not _text(position_id, 128):
        return _reject("invalid_position_id", "必须传有效的 position_id")
    request_id = p.get("request_id")
    if request_id is not None and (not isinstance(request_id, str) or not _REQ_ID_RE.fullmatch(request_id)):
        return _reject("invalid_request_id", "request_id 格式不合法")
    expected_rev = p.get("expected_revision")
    if expected_rev is not None and (type(expected_rev) is not int or expected_rev < 0):
        return _reject("invalid_expected_revision", "expected_revision 须为非负整数")

    if action == "upsert":
        allowed = {
            "action", "domain", "position_id", "catalyst_id", "title", "hypothesis",
            "due_date", "source_plan_version", "expected_revision", "request_id",
            "allow_historical_backfill", "backfill_basis",
        }
        if set(p) - allowed:
            return _reject("invalid_upsert_parameters", "存在未支持的 upsert 参数")
        title = p.get("title")
        hypothesis = p.get("hypothesis")
        due_date = _iso_date(p.get("due_date"))
        if not _text(title, 300) or not _text(hypothesis, 2000) or due_date is None:
            return _reject("invalid_upsert_parameters", "upsert 须提供 title、hypothesis 及合法 due_date(YYYY-MM-DD)")
        allow_backfill = p.get("allow_historical_backfill", False)
        if not isinstance(allow_backfill, bool):
            return _reject("invalid_boolean_parameter", "allow_historical_backfill 须为布尔值")
        backfill_basis = p.get("backfill_basis")
        if allow_backfill and not _text(backfill_basis, 500):
            return _reject("backfill_basis_required", "历史催化补建档须提供非空 backfill_basis")
        src_ver = p.get("source_plan_version")
        if src_ver is not None and (type(src_ver) is not int or src_ver < 1):
            return _reject("invalid_source_plan_version", "source_plan_version 须为正整数")
        cid = p.get("catalyst_id")
        if cid is None:
            cid = _make_catalyst_id(domain, position_id, due_date, title)
        elif not _valid_catalyst_id(cid):
            return _reject("invalid_catalyst_id", "catalyst_id 格式不合法")

        payload_digest = _sha256_hex({
            "action": "upsert", "title": title.strip(), "hypothesis": hypothesis.strip(),
            "due_date": due_date, "source_plan_version": src_ver,
            "allow_historical_backfill": allow_backfill,
            "backfill_basis": backfill_basis.strip() if isinstance(backfill_basis, str) else None,
        })
        try:
            with lock.acquire(timeout=2):
                pos_status, pos_rows = _read_positions_list(root_path, domain)
                if pos_status != "ok":
                    return {"status": "blocked", "reason": f"{domain}_positions_unreadable"}
                matches = [r for r in pos_rows if r.get("position_id") == position_id and r.get("symbol") == sym]
                if len(matches) != 1 or matches[0].get("status") != "active":
                    return _reject("position_not_active_or_mismatch", "持仓周期不存在、已平仓或证券代码不匹配")
                pos = matches[0]

                folded = fold_catalyst_reviews(root_path)
                if folded["status"] == "unavailable":
                    return {"status": "blocked", "reason": "catalyst_review_ledger_unreadable"}
                replay = _check_replay(folded, request_id, "upsert", sym, domain, position_id, cid, payload_digest)
                if replay is not None:
                    return replay

                key = (domain, position_id, cid)
                prev = folded["by_key"].get(key)
                if expected_rev is not None:
                    cur_rev = prev["revision"] if prev else 0
                    if cur_rev != expected_rev:
                        return {
                            "status": "conflict",
                            "reason": "catalyst_revision_changed",
                            "current_revision": cur_rev,
                        }
                if prev is not None:
                    if prev["state"] in ("verified", "cancelled"):
                        return _reject("catalyst_already_terminal", "已核销或已终止的催化事项禁止重新打开或改写")
                    if prev["due_date"] != due_date:
                        return _reject("catalyst_due_date_immutable", "已有催化事项禁止篡改原始 due_date；请用 defer 登记 next_check_date")
                else:
                    if due_date < today_iso:
                        _, plan_rows = _read_plan_rows_safe(root_path, domain)
                        plan_dates = {
                            _iso_date(r.get("catalyst_review_date"))
                            for r in plan_rows
                            if r.get("domain") == domain and r.get("position_id") == position_id
                        }
                        entry_date = _iso_date(pos.get("entry_date")) if isinstance(pos.get("entry_date"), str) else None
                        if entry_date and due_date < entry_date:
                            return _reject("catalyst_due_date_before_entry", "催化补建档日期不得早于该持仓建仓日")
                        if due_date not in plan_dates and not allow_backfill:
                            return _reject(
                                "catalyst_due_date_in_past",
                                "新设催化 due_date 不得早于今日；若为历史遗留补建档，请显式传 allow_historical_backfill=true 与 backfill_basis",
                                due_date=due_date,
                                as_of_date=today_iso,
                            )

                rev = (prev["revision"] + 1) if prev else 1
                event = {
                    "op": "upsert",
                    "domain": domain,
                    "position_id": position_id,
                    "symbol": sym,
                    "catalyst_id": cid,
                    "title": title.strip(),
                    "hypothesis": hypothesis.strip(),
                    "due_date": due_date,
                    "source_plan_version": src_ver,
                    "state": "open",
                    "revision": rev,
                    "recorded_at": stamp.isoformat(),
                    "payload_digest": payload_digest,
                }
                if allow_backfill:
                    event["allow_historical_backfill"] = True
                    event["backfill_basis"] = backfill_basis.strip()
                if request_id:
                    event["request_id"] = request_id
                if cid.startswith(_LEGACY_PREFIX):
                    event["legacy_plan_date"] = cid[len(_LEGACY_PREFIX):]
                _replace_jsonl(root_path / LEDGER_FILE, folded["rows"] + [event])
                refolded = fold_catalyst_reviews(root_path)
                item = _enrich_item_due(refolded["by_key"][key], today_iso)
                return {
                    "status": "recorded",
                    "replayed": False,
                    "item": item,
                    "scope": "catalyst_review_ledger_only_no_plan_or_trade_changes",
                }
        except Timeout:
            return {"status": "blocked", "reason": "ledger_busy"}
        except (OSError, ValueError, TypeError):
            return {"status": "unavailable", "reason": "catalyst_review_write_unconfirmed"}

    if action == "defer":
        allowed = {
            "action", "domain", "position_id", "catalyst_id", "pending_reason",
            "next_check_date", "note", "title", "hypothesis", "expected_revision", "request_id",
        }
        if set(p) - allowed:
            return _reject("invalid_defer_parameters", "存在未支持的 defer 参数")
        cid = p.get("catalyst_id")
        if not _valid_catalyst_id(cid):
            return _reject("invalid_catalyst_id", "defer 须传有效的 catalyst_id")
        pending_reason = p.get("pending_reason")
        note = p.get("note")
        next_check = _iso_date(p.get("next_check_date"))
        if not _text(pending_reason, 300) or not _text(note, 2000) or next_check is None:
            return _reject("invalid_defer_parameters", "defer 须提供 pending_reason、note 及合法 next_check_date")
        if next_check < today_iso:
            return _reject("next_check_date_in_past", "next_check_date 不得早于今日", next_check_date=next_check, as_of_date=today_iso)

        title = p.get("title")
        hypothesis = p.get("hypothesis")
        payload_digest = _sha256_hex({
            "action": "defer", "pending_reason": pending_reason.strip(),
            "next_check_date": next_check, "note": note.strip(),
            "title": title.strip() if isinstance(title, str) else None,
            "hypothesis": hypothesis.strip() if isinstance(hypothesis, str) else None,
        })
        try:
            with lock.acquire(timeout=2):
                pos_status, pos_rows = _read_positions_list(root_path, domain)
                if pos_status != "ok":
                    return {"status": "blocked", "reason": f"{domain}_positions_unreadable"}
                matches = [r for r in pos_rows if r.get("position_id") == position_id and r.get("symbol") == sym]
                if len(matches) != 1 or matches[0].get("status") != "active":
                    return _reject("position_not_active_or_mismatch", "持仓周期不存在、已平仓或证券代码不匹配")

                folded = fold_catalyst_reviews(root_path)
                if folded["status"] == "unavailable":
                    return {"status": "blocked", "reason": "catalyst_review_ledger_unreadable"}
                replay = _check_replay(folded, request_id, "defer", sym, domain, position_id, cid, payload_digest)
                if replay is not None:
                    return replay

                key = (domain, position_id, cid)
                prev = folded["by_key"].get(key)
                if expected_rev is not None:
                    cur_rev = prev["revision"] if prev else 0
                    if cur_rev != expected_rev:
                        return {"status": "conflict", "reason": "catalyst_revision_changed", "current_revision": cur_rev}

                due_date = None
                if prev is not None:
                    if prev["state"] != "open":
                        return _reject("catalyst_already_terminal", "已核销或已终止的催化事项不可延期")
                    due_date = prev["due_date"]
                elif cid.startswith(_LEGACY_PREFIX):
                    due_date = cid[len(_LEGACY_PREFIX):]
                    if not _text(title, 300) or not _text(hypothesis, 2000):
                        return _reject("legacy_identification_required", "首次对历史单日期催化延期须同时提供 title 与 hypothesis 完成事项辨识")
                else:
                    return _reject("catalyst_not_found", "未找到该催化事项，请先 upsert 建档")

                rev = (prev["revision"] + 1) if prev else 1
                event = {
                    "op": "defer",
                    "domain": domain,
                    "position_id": position_id,
                    "symbol": sym,
                    "catalyst_id": cid,
                    "due_date": due_date,
                    "state": "open",
                    "revision": rev,
                    "pending_reason": pending_reason.strip(),
                    "next_check_date": next_check,
                    "note": note.strip(),
                    "recorded_at": stamp.isoformat(),
                    "payload_digest": payload_digest,
                }
                if _text(title, 300):
                    event["title"] = title.strip()
                if _text(hypothesis, 2000):
                    event["hypothesis"] = hypothesis.strip()
                if cid.startswith(_LEGACY_PREFIX):
                    event["legacy_plan_date"] = cid[len(_LEGACY_PREFIX):]
                if request_id:
                    event["request_id"] = request_id
                _replace_jsonl(root_path / LEDGER_FILE, folded["rows"] + [event])
                refolded = fold_catalyst_reviews(root_path)
                item = _enrich_item_due(refolded["by_key"][key], today_iso)
                return {
                    "status": "recorded",
                    "replayed": False,
                    "item": item,
                    "scope": "catalyst_review_ledger_only_no_plan_or_trade_changes",
                }
        except Timeout:
            return {"status": "blocked", "reason": "ledger_busy"}
        except (OSError, ValueError, TypeError):
            return {"status": "unavailable", "reason": "catalyst_review_write_unconfirmed"}

    # action == "resolve"
    allowed = {
        "action", "domain", "position_id", "catalyst_id", "outcome",
        "verdict", "disclosure_title", "disclosure_date", "disclosure_source",
        "source_kind", "cancel_reason", "summary", "title", "hypothesis",
        "expected_revision", "request_id",
    }
    if set(p) - allowed:
        return _reject("invalid_resolve_parameters", "存在未支持的 resolve 参数")
    cid = p.get("catalyst_id")
    if not _valid_catalyst_id(cid):
        return _reject("invalid_catalyst_id", "resolve 须传有效的 catalyst_id")
    outcome = p.get("outcome")
    if outcome not in ("verified", "cancelled"):
        return _reject("invalid_resolve_outcome", "outcome 须为 verified|cancelled")
    summary = p.get("summary")
    if not _text(summary, 2000):
        return _reject("summary_required", "核销或终止催化必须提供非空 summary 结论依据")

    resolution = None
    cancel_reason = None
    if outcome == "verified":
        if p.get("source_kind") == "search_snippet_only":
            return _reject(
                "official_disclosure_required",
                "仅搜索摘要不得核销催化事项；请保持 open 并调用 defer 登记下次核查日期",
            )
        verdict = p.get("verdict")
        disc_title = p.get("disclosure_title")
        disc_date = _iso_date(p.get("disclosure_date"))
        disc_src = p.get("disclosure_source")
        if (verdict not in _VERDICTS or not _text(disc_title, 300)
                or disc_date is None or not _text(disc_src, 300)):
            return _reject(
                "official_disclosure_required",
                "verified 必须附 verdict(exceeded|in_line|below|invalidated)、disclosure_title、合法 disclosure_date 及 disclosure_source",
            )
        resolution = {
            "verdict": verdict,
            "disclosure_title": disc_title.strip(),
            "disclosure_date": disc_date,
            "disclosure_source": disc_src.strip(),
            "summary": summary.strip(),
            "resolved_at": stamp.isoformat(),
        }
        if isinstance(p.get("source_kind"), str) and p["source_kind"].strip():
            resolution["source_kind"] = p["source_kind"].strip()[:64]
    else:
        cancel_reason = p.get("cancel_reason")
        if cancel_reason not in _CANCEL_REASONS:
            return _reject(
                "invalid_cancel_reason",
                "cancelled 必须提供 cancel_reason(position_closed|thesis_superseded|duplicate_or_mistaken_entry)",
            )

    title = p.get("title")
    hypothesis = p.get("hypothesis")
    payload_digest = _sha256_hex({
        "action": "resolve", "outcome": outcome,
        "resolution": {k: v for k, v in resolution.items() if k != "resolved_at"} if resolution else None,
        "cancel_reason": cancel_reason, "summary": summary.strip(),
        "title": title.strip() if isinstance(title, str) else None,
        "hypothesis": hypothesis.strip() if isinstance(hypothesis, str) else None,
    })
    try:
        with lock.acquire(timeout=2):
            pos_status, pos_rows = _read_positions_list(root_path, domain)
            if pos_status != "ok":
                return {"status": "blocked", "reason": f"{domain}_positions_unreadable"}
            matches = [r for r in pos_rows if r.get("position_id") == position_id and r.get("symbol") == sym]
            if len(matches) != 1:
                return _reject("position_identity_mismatch", "持仓周期不存在或证券代码不匹配，禁止跨仓核销")
            pos = matches[0]
            if outcome == "cancelled" and cancel_reason == "position_closed" and pos.get("status") != "closed":
                return _reject("position_still_active", "该持仓尚未平仓，不得使用 position_closed 终止")

            folded = fold_catalyst_reviews(root_path)
            if folded["status"] == "unavailable":
                return {"status": "blocked", "reason": "catalyst_review_ledger_unreadable"}
            replay = _check_replay(folded, request_id, "resolve", sym, domain, position_id, cid, payload_digest)
            if replay is not None:
                return replay

            key = (domain, position_id, cid)
            prev = folded["by_key"].get(key)
            if expected_rev is not None:
                cur_rev = prev["revision"] if prev else 0
                if cur_rev != expected_rev:
                    return {"status": "conflict", "reason": "catalyst_revision_changed", "current_revision": cur_rev}
            if prev is not None:
                if prev["state"] in ("verified", "cancelled"):
                    return _reject("catalyst_already_terminal", "该催化事项已处于终态，不得重复覆盖核销")
                due_date = prev["due_date"]
            elif cid.startswith(_LEGACY_PREFIX):
                due_date = cid[len(_LEGACY_PREFIX):]
            else:
                return _reject("catalyst_not_found", "未找到该催化事项")

            rev = (prev["revision"] + 1) if prev else 1
            event = {
                "op": "resolve",
                "domain": domain,
                "position_id": position_id,
                "symbol": sym,
                "catalyst_id": cid,
                "due_date": due_date,
                "state": outcome,
                "revision": rev,
                "summary": summary.strip(),
                "recorded_at": stamp.isoformat(),
                "resolved_at": stamp.isoformat(),
                "payload_digest": payload_digest,
            }
            if resolution is not None:
                event["resolution"] = resolution
            if cancel_reason is not None:
                event["cancel_reason"] = cancel_reason
            if _text(title, 300):
                event["title"] = title.strip()
            if _text(hypothesis, 2000):
                event["hypothesis"] = hypothesis.strip()
            if cid.startswith(_LEGACY_PREFIX):
                event["legacy_plan_date"] = cid[len(_LEGACY_PREFIX):]
            if request_id:
                event["request_id"] = request_id
            _replace_jsonl(root_path / LEDGER_FILE, folded["rows"] + [event])
            refolded = fold_catalyst_reviews(root_path)
            item = _enrich_item_due(refolded["by_key"][key], today_iso)
            return {
                "status": "recorded",
                "replayed": False,
                "item": item,
                "scope": "catalyst_review_ledger_only_no_plan_or_trade_changes",
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "catalyst_review_write_unconfirmed"}


def _read_wakeup_state(path: Path) -> tuple[str, dict]:
    try:
        st = path.lstat()
    except FileNotFoundError:
        return "missing", {"items": {}, "in_flight": None}
    except OSError:
        return "unavailable", {}
    if not stat.S_ISREG(st.st_mode):
        return "unavailable", {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("items", {}), dict):
            return "unavailable", {}
        data.setdefault("items", {})
        data.setdefault("in_flight", None)
        return "ok", data
    except (OSError, ValueError, TypeError):
        return "unavailable", {}


def claim_due_wakeup(
    root: str | Path,
    lock,
    *,
    now=lambda: datetime.now(_CHINA),
    check_time: str = "19:30",
    lease_seconds: int = _LEASE_SECONDS,
    include_growth_reviews: bool = False,
) -> dict:
    """Atomically claim due real-domain catalyst items (and optionally pending self-reviews)
    for silent internal wakeup.

    Returns status='idle' with ZERO disk writes when no items need wakeup.
    """
    if not isinstance(check_time, str) or not _HHMM_RE.fullmatch(check_time):
        return _reject("invalid_check_time", "check_time 须为 HH:MM")
    stamp = _aware_stamp(now)
    epoch = stamp.timestamp()
    today = stamp.date().isoformat()
    yesterday = (stamp.date() - timedelta(days=1)).isoformat()
    now_hhmm = stamp.strftime("%H:%M")
    after_check = now_hhmm >= check_time
    root_path = Path(root)

    try:
        with lock.acquire(timeout=2):
            folded = fold_catalyst_reviews(root_path)
            if folded["status"] == "unavailable":
                return {"status": "unavailable", "reason": "catalyst_review_ledger_unreadable"}
            pos_status, pos_rows = _read_positions_list(root_path, "real")
            if pos_status == "unavailable":
                return {"status": "unavailable", "reason": "real_positions_unreadable"}
            if pos_status == "missing":
                if not include_growth_reviews:
                    return {"status": "idle", "items": [], "target_date": today, "reason": "no_positions"}
                pos_rows = []
            plan_status, plan_rows = _read_plan_rows_safe(root_path, "real")
            if plan_status == "unavailable":
                return {"status": "unavailable", "reason": "real_exit_plans_unreadable"}

            state_path = root_path / WAKEUP_STATE_FILE
            st_status, state = _read_wakeup_state(state_path)
            if st_status == "unavailable":
                return {"status": "unavailable", "reason": "catalyst_wakeup_state_unreadable"}

            in_flight = state.get("in_flight")
            if isinstance(in_flight, dict):
                expires_at = in_flight.get("expires_at")
                if isinstance(expires_at, (int, float)) and expires_at > epoch:
                    return {
                        "status": "busy",
                        "reason": "wakeup_dispatch_in_flight",
                        "dispatch_id": in_flight.get("dispatch_id"),
                        "retry_after_seconds": max(30, int(expires_at - epoch)),
                    }
                # Expired lease is released on the next write below.

            item_states = state["items"]
            candidates: list[dict] = []
            soonest_retry: float | None = None
            for pos in pos_rows:
                if pos.get("status") != "active":
                    continue
                pos_sym = pos.get("symbol")
                pos_id = pos.get("position_id")
                if not isinstance(pos_id, str) or not pos_id:
                    continue
                plan = _latest_confirmed_plan_for_pos(plan_rows, "real", pos_id, as_of_dt=stamp)
                summary = summarize_position_catalysts(
                    root_path,
                    domain="real",
                    position_id=pos_id,
                    plan_catalyst_date=plan.get("catalyst_review_date") if plan else None,
                    as_of_date=today,
                    folded=folded,
                )
                for rec in summary["items"]:
                    if rec.get("state") != "open":
                        continue
                    eff_due = _iso_date(rec.get("effective_due_date") or rec.get("due_date"))
                    if eff_due is None:
                        continue
                    ks = _key_str("real", pos_id, rec["catalyst_id"])
                    entry = item_states.get(ks) or {}
                    last_disp = entry.get("last_dispatched_date")

                    if after_check:
                        if eff_due > today or last_disp == today:
                            continue
                    else:
                        if eff_due >= today:
                            continue
                        if last_disp is not None and last_disp >= yesterday:
                            continue

                    # Respect daily failure cap & retry backoff
                    if entry.get("fail_date") == today:
                        fails = int(entry.get("fail_count") or 0)
                        if fails >= _MAX_DAILY_FAILURES:
                            continue
                        retry_at = entry.get("retry_after_epoch")
                        if isinstance(retry_at, (int, float)) and retry_at > epoch:
                            wait = retry_at - epoch
                            if soonest_retry is None or wait < soonest_retry:
                                soonest_retry = wait
                            continue

                    candidates.append({
                        "item_key": ks,
                        "domain": "real",
                        "symbol": rec.get("symbol") or pos_sym,
                        "name": pos.get("name") or pos_sym,
                        "position_id": pos_id,
                        "catalyst_id": rec["catalyst_id"],
                        "due_date": rec.get("due_date"),
                        "effective_due_date": eff_due,
                        "title": rec.get("title"),
                        "title_status": rec.get("title_status"),
                        "hypothesis": rec.get("hypothesis"),
                        "synthetic_from_exit_plan": bool(rec.get("synthetic_from_exit_plan")),
                        "revision": rec.get("revision", 0),
                    })

            review_candidates: list[dict] = []
            if include_growth_reviews and after_check:
                try:
                    from gl_growth_archive import build_pending_self_reviews
                    _psr = build_pending_self_reviews(root_path, limit=6)
                    for it in (_psr.get("items") or []):
                        tk = str(it.get("target_kind") or "")
                        tid = str(it.get("target_id") or "")
                        if not tk or not tid:
                            continue
                        ks = f"growth_review:{tk}:{tid}"
                        entry = item_states.get(ks) or {}
                        if entry.get("last_dispatched_date") == today:
                            continue
                        if entry.get("fail_date") == today:
                            fails = int(entry.get("fail_count") or 0)
                            if fails >= _MAX_DAILY_FAILURES:
                                continue
                            retry_at = entry.get("retry_after_epoch")
                            if isinstance(retry_at, (int, float)) and retry_at > epoch:
                                wait = retry_at - epoch
                                if soonest_retry is None or wait < soonest_retry:
                                    soonest_retry = wait
                                continue
                        review_candidates.append({
                            "item_key": ks,
                            "target_kind": tk,
                            "target_id": tid,
                            "symbol": it.get("symbol"),
                            "priority": it.get("priority", 1),
                            "priority_label": it.get("priority_label") or "已结算待自评",
                            "summary": str(it.get("summary") or "")[:160],
                            "outcome": it.get("outcome"),
                        })
                except Exception:
                    review_candidates = []

            if not candidates and not review_candidates:
                out = {"status": "idle", "items": [], "review_items": [], "target_date": today}
                if pos_status == "missing":
                    out["reason"] = "no_positions"
                if soonest_retry is not None:
                    out["retry_after_seconds"] = max(30, int(soonest_retry))
                return out

            dispatch_id = f"catwake.{uuid.uuid4().hex}"
            state["in_flight"] = {
                "dispatch_id": dispatch_id,
                "target_date": today,
                "claimed_at": stamp.isoformat(),
                "expires_at": epoch + lease_seconds,
                "item_keys": [c["item_key"] for c in candidates] + [r["item_key"] for r in review_candidates],
            }
            atomic_write_json(state_path, state)
            return {
                "status": "claimed",
                "dispatch_id": dispatch_id,
                "target_date": today,
                "count": len(candidates) + len(review_candidates),
                "items": candidates,
                "review_items": review_candidates,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "catalyst_wakeup_claim_unavailable"}


def ack_due_wakeup(
    root: str | Path,
    lock,
    *,
    dispatch_id: str,
    outcome: str,
    now=lambda: datetime.now(_CHINA),
    error_summary: str | None = None,
) -> dict:
    """Record delivery or failure outcome for a claimed catalyst wakeup dispatch."""
    if not _text(dispatch_id, 128) or outcome not in ("delivered", "failed"):
        return _reject("invalid_wakeup_ack", "dispatch_id 无效或 outcome 须为 delivered|failed")
    stamp = _aware_stamp(now)
    epoch = stamp.timestamp()
    today = stamp.date().isoformat()
    root_path = Path(root)

    try:
        with lock.acquire(timeout=2):
            state_path = root_path / WAKEUP_STATE_FILE
            st_status, state = _read_wakeup_state(state_path)
            if st_status == "unavailable":
                return {"status": "unavailable", "reason": "catalyst_wakeup_state_unreadable"}
            in_flight = state.get("in_flight")
            if not isinstance(in_flight, dict) or in_flight.get("dispatch_id") != dispatch_id:
                return {"status": "conflict", "reason": "wakeup_dispatch_not_current"}

            target_date = in_flight.get("target_date") or today
            item_keys = in_flight.get("item_keys") or []
            item_states = state["items"]
            retry_after_seconds = None
            for ks in item_keys:
                entry = dict(item_states.get(ks) or {})
                if outcome == "delivered":
                    entry["last_dispatched_date"] = target_date
                    entry["last_delivered_at"] = stamp.isoformat()
                    entry["fail_date"] = None
                    entry["fail_count"] = 0
                    entry["retry_after_epoch"] = None
                    entry["last_error"] = None
                else:
                    fails = int(entry.get("fail_count") or 0) if entry.get("fail_date") == today else 0
                    fails += 1
                    entry["fail_date"] = today
                    entry["fail_count"] = fails
                    entry["last_error"] = (error_summary or "dispatch_failed")[:240]
                    if fails < _MAX_DAILY_FAILURES:
                        backoff = _RETRY_BACKOFF_SECONDS[min(fails - 1, len(_RETRY_BACKOFF_SECONDS) - 1)]
                        entry["retry_after_epoch"] = epoch + backoff
                        if retry_after_seconds is None or backoff < retry_after_seconds:
                            retry_after_seconds = backoff
                    else:
                        entry["retry_after_epoch"] = None
                item_states[ks] = entry

            state["in_flight"] = None
            state["last_dispatch_id"] = dispatch_id
            state["last_outcome"] = outcome
            state["last_ack_at"] = stamp.isoformat()
            atomic_write_json(state_path, state)
            out = {"status": "ok", "dispatch_id": dispatch_id, "outcome": outcome}
            if retry_after_seconds is not None:
                out["retry_after_seconds"] = retry_after_seconds
            return out
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "catalyst_wakeup_ack_unavailable"}
