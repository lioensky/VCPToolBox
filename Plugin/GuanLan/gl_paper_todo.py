"""Structured next-day paper trading todos (GL-PULSE-04).

Zero heavy imports. NEVER added to RealRecoveryStore._LEDGER_NAMES or RecoveryStore.
NEVER auto-executes paper_buy or paper_sell; 观澜 executes every paper trade personally.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import stat
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from filelock import Timeout

from ledger_io import atomic_write_json

_CHINA = timezone(timedelta(hours=8))
TODO_FILE = "paper_next_day_todos.json"

_KINDS = ("partial_profit", "deferred_stop", "planned_exit", "exp_entry_watch")
_SELL_KINDS = ("partial_profit", "deferred_stop", "planned_exit")
_STATES = ("pending", "done", "skipped", "cancelled")
_GROUPS = ("exp", "ctrl_a", "ctrl_b")
_DIRECTIONS = ("at_or_above", "at_or_below")
_ENTRY_MODES = ("trend", "mean_reversion", "quality_mispriced")
_SYM_RE = re.compile(r"^[0-9]{6}$")
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")


def _canonical(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False,
                      allow_nan=False, separators=(",", ":"))


def _sha256_hex(value) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


def _text(value, limit: int = 1000) -> bool:
    return isinstance(value, str) and 0 < len(value.strip()) <= limit


def _positive(value) -> bool:
    return type(value) in (int, float) and math.isfinite(value) and value > 0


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


def _reject(reason: str, message: str, **extra) -> dict:
    out = {"status": "rejected", "reason": reason, "message": message}
    out.update(extra)
    return out


def _read_store_unlocked(root: Path) -> tuple[str, dict]:
    path = root / TODO_FILE
    try:
        st = path.lstat()
    except FileNotFoundError:
        return "missing", {"schema": "paper_next_day_todos.v1", "items": [], "request_receipts": {}}
    except OSError:
        return "unavailable", {}
    if not stat.S_ISREG(st.st_mode):
        return "unavailable", {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("items"), list):
            return "unavailable", {}
        if not isinstance(data.get("request_receipts", {}), dict):
            return "unavailable", {}
        data.setdefault("schema", "paper_next_day_todos.v1")
        data.setdefault("request_receipts", {})
        return "ok", data
    except (OSError, ValueError, TypeError):
        return "unavailable", {}


def _read_paper_positions_unlocked(root: Path) -> tuple[str, list[dict]]:
    path = root / "paper_positions.json"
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


def _make_todo_id(valid_on: str, kind: str, symbol: str, position_id: str | None, intent: str) -> str:
    digest = _sha256_hex([valid_on, kind, symbol, position_id or "", intent.strip()])[:16]
    return f"ptodo.{digest}"


def _validate_item(raw: dict, *, default_valid_on: str | None, fallback_symbol: str | None,
                   active_by_pid: dict[str, dict], paper_status: str) -> tuple[dict | None, dict | None]:
    if not isinstance(raw, dict):
        return None, _reject("invalid_todo_item", "待办条目必须为对象")
    valid_on = _iso_date(raw.get("valid_on") or default_valid_on)
    if valid_on is None:
        return None, _reject("invalid_valid_on", "valid_on 须为合法 YYYY-MM-DD")
    kind = raw.get("kind")
    if kind not in _KINDS:
        return None, _reject("invalid_todo_kind", "kind 须为 partial_profit|deferred_stop|planned_exit|exp_entry_watch")
    sym = raw.get("symbol") or fallback_symbol
    if not isinstance(sym, str) or not _SYM_RE.fullmatch(sym):
        return None, _reject("invalid_symbol", "symbol 须为六位数字代码字符串")
    intent = raw.get("intent")
    conditions = raw.get("conditions")
    if not _text(intent, 64) or not _text(conditions, 1000):
        return None, _reject("invalid_todo_fields", "必须提供非空 intent 与 conditions")
    group = raw.get("group", "exp")
    if group not in _GROUPS:
        return None, _reject("invalid_group", "group 须为 exp|ctrl_a|ctrl_b")
    planned_shares = raw.get("planned_shares")
    if planned_shares is not None:
        if type(planned_shares) is not int or planned_shares <= 0 or planned_shares % 100 != 0:
            return None, _reject("invalid_planned_shares", "planned_shares 须为 100 的正整数倍或 null")
    name = raw.get("name")
    if name is not None and not _text(name, 64):
        return None, _reject("invalid_name", "name 须为非空短文本")
    suggested_req_id = raw.get("suggested_request_id")
    if suggested_req_id is not None and (not isinstance(suggested_req_id, str) or not _ID_RE.fullmatch(suggested_req_id)):
        return None, _reject("invalid_suggested_request_id", "suggested_request_id 格式不合法")
    note = raw.get("note")
    if note is not None and (not isinstance(note, str) or len(note) > 1000):
        return None, _reject("invalid_note", "note 长度不得超过 1000 字符")

    position_id = raw.get("position_id")
    trigger_price = raw.get("trigger_price")
    trigger_direction = raw.get("trigger_direction")
    entry_low = raw.get("entry_low")
    entry_high = raw.get("entry_high")
    stop_loss = raw.get("stop_loss")
    target = raw.get("target")
    entry_mode = raw.get("entry_mode")

    if kind in _SELL_KINDS:
        if not _text(position_id, 128):
            return None, _reject("position_id_required", "持仓卖出类待办必须提供 position_id")
        if not _positive(trigger_price) or trigger_direction not in _DIRECTIONS:
            return None, _reject("invalid_trigger", "持仓卖出类待办必须提供正数 trigger_price 与 trigger_direction(at_or_above|at_or_below)")
        if paper_status != "ok":
            return None, {"status": "blocked", "reason": "paper_positions_unreadable",
                          "message": "模拟盘持仓账本不可读，无法核验待办持仓身份"}
        pos = active_by_pid.get(position_id)
        if pos is None or pos.get("symbol") != sym:
            return None, _reject("paper_position_not_active", "模拟盘中不存在该活跃 position_id 或代码不匹配")
        if planned_shares is not None and type(pos.get("shares")) is int and planned_shares > pos["shares"]:
            return None, _reject("planned_shares_exceeds_holding", "planned_shares 不得超过当前模拟持仓股数")
        clean_entry = {}
        clean_sell = {
            "position_id": position_id.strip(),
            "trigger_price": float(trigger_price),
            "trigger_direction": trigger_direction,
        }
    else:
        if position_id is not None:
            return None, _reject("position_id_forbidden_for_entry", "exp_entry_watch 不得传 position_id")
        if (not all(_positive(v) for v in (entry_low, entry_high, stop_loss, target))
                or not (float(stop_loss) < float(entry_low) <= float(entry_high) < float(target))):
            return None, _reject("invalid_entry_zone", "exp_entry_watch 必须满足 0 < stop_loss < entry_low <= entry_high < target")
        if entry_mode is not None and entry_mode not in _ENTRY_MODES:
            return None, _reject("invalid_entry_mode", "entry_mode 须为 trend|mean_reversion|quality_mispriced")
        clean_sell = {"position_id": None}
        clean_entry = {
            "entry_low": float(entry_low),
            "entry_high": float(entry_high),
            "stop_loss": float(stop_loss),
            "target": float(target),
            **({"entry_mode": entry_mode} if entry_mode else {}),
        }

    todo_id = raw.get("todo_id")
    if todo_id is None:
        todo_id = _make_todo_id(valid_on, kind, sym, clean_sell["position_id"], intent)
    elif not isinstance(todo_id, str) or not _ID_RE.fullmatch(todo_id):
        return None, _reject("invalid_todo_id", "todo_id 格式不合法")

    item = {
        "todo_id": todo_id,
        "valid_on": valid_on,
        "kind": kind,
        "symbol": sym,
        "name": name.strip() if isinstance(name, str) and name.strip() else sym,
        "group": group,
        "intent": intent.strip(),
        "conditions": conditions.strip(),
        "planned_shares": planned_shares,
        "suggested_request_id": suggested_req_id,
        "note": note.strip() if isinstance(note, str) and note.strip() else None,
        **clean_sell,
        **clean_entry,
    }
    return item, None


def read_active_todos_unlocked(root: str | Path, *, valid_on: str, active_paper_by_pid: dict[str, dict]) -> tuple[str, list[dict]]:
    """Read pending todos effective on valid_on without acquiring lock (caller holds DATA_LOCK)."""
    status, store = _read_store_unlocked(Path(root))
    if status != "ok":
        return status, []
    out: list[dict] = []
    for item in store["items"]:
        if not isinstance(item, dict) or item.get("state") != "pending":
            continue
        item_day = _iso_date(item.get("valid_on"))
        kind = item.get("kind")
        if item_day is None or kind not in _KINDS:
            continue
        if kind == "exp_entry_watch":
            if item_day != valid_on:
                continue
            out.append(dict(item))
        else:
            # Deferred/planned sells remain active if overdue until marked done/skipped/cancelled.
            if item_day > valid_on:
                continue
            pid = item.get("position_id")
            if pid and pid in active_paper_by_pid and active_paper_by_pid[pid].get("symbol") == item.get("symbol"):
                out.append(dict(item))
    return "ok", out


def paper_todo_command(
    root: str | Path,
    lock,
    *,
    symbol: str | None = None,
    params: dict | None = None,
    now=lambda: datetime.now(_CHINA),
) -> dict:
    """Unified command handler for paper_todo(action=list|upsert|sync_day|mark)."""
    p = params if isinstance(params, dict) else {}
    action = p.get("action")
    if action not in ("list", "upsert", "sync_day", "mark"):
        return _reject("invalid_paper_todo_action", "params.action 须为 list|upsert|sync_day|mark")

    stamp = _aware_stamp(now)
    today_iso = stamp.date().isoformat()
    root_path = Path(root)

    if action == "list":
        allowed = {"action", "valid_on", "state", "symbol", "kind"}
        if set(p) - allowed:
            return _reject("invalid_paper_todo_list_params", "存在未支持的筛选参数")
        vday = p.get("valid_on", today_iso)
        if vday != "all":
            vday = _iso_date(vday)
            if vday is None:
                return _reject("invalid_valid_on", "valid_on 须为 YYYY-MM-DD 或 all")
        st_filter = p.get("state", "all")
        if st_filter not in (*_STATES, "all"):
            return _reject("invalid_state_filter", "state 须为 pending|done|skipped|cancelled|all")
        sym_filter = symbol or p.get("symbol")
        if sym_filter is not None and (not isinstance(sym_filter, str) or not _SYM_RE.fullmatch(sym_filter)):
            return _reject("invalid_symbol", "symbol 须为六位数字代码字符串")
        kind_filter = p.get("kind")
        if kind_filter is not None and kind_filter not in _KINDS:
            return _reject("invalid_todo_kind", "kind 参数不合法")
        try:
            with lock.acquire(timeout=2):
                status, store = _read_store_unlocked(root_path)
                if status == "unavailable":
                    return {"status": "unavailable", "reason": "paper_todo_store_unreadable"}
                paper_status, paper_rows = _read_paper_positions_unlocked(root_path)
                active_by_pid = {
                    r["position_id"]: r for r in paper_rows
                    if r.get("status") == "active" and isinstance(r.get("position_id"), str)
                }
                items: list[dict] = []
                for it in store["items"]:
                    if not isinstance(it, dict):
                        continue
                    if vday != "all":
                        # Include overdue deferred sells when querying a date.
                        item_day = it.get("valid_on")
                        if it.get("kind") == "exp_entry_watch":
                            if item_day != vday:
                                continue
                        elif not (isinstance(item_day, str) and item_day <= vday):
                            continue
                    if st_filter != "all" and it.get("state") != st_filter:
                        continue
                    if sym_filter and it.get("symbol") != sym_filter:
                        continue
                    if kind_filter and it.get("kind") != kind_filter:
                        continue
                    row = dict(it)
                    if row.get("kind") in _SELL_KINDS:
                        pos = active_by_pid.get(row.get("position_id") or "")
                        row["position_active"] = bool(pos and pos.get("symbol") == row.get("symbol")) if paper_status == "ok" else None
                    items.append(row)
                items.sort(key=lambda r: (
                    0 if r.get("state") == "pending" else 1,
                    str(r.get("valid_on") or ""),
                    str(r.get("symbol") or ""),
                    str(r.get("todo_id") or ""),
                ))
                return {
                    "status": "ok",
                    "store_status": status,
                    "as_of_date": today_iso,
                    "count": len(items),
                    "pending_count": sum(1 for r in items if r.get("state") == "pending"),
                    "items": items,
                    "scope": "read_only_paper_todos_no_auto_execution",
                }
        except Timeout:
            return {"status": "blocked", "reason": "ledger_busy"}
        except (OSError, ValueError, TypeError):
            return {"status": "unavailable", "reason": "paper_todo_list_unavailable"}

    request_id = p.get("request_id")
    if request_id is not None and (not isinstance(request_id, str) or not _ID_RE.fullmatch(request_id)):
        return _reject("invalid_request_id", "request_id 格式不合法")

    if action == "upsert":
        item_raw = {k: v for k, v in p.items() if k not in ("action", "request_id")}
        payload_digest = _sha256_hex({"action": "upsert", "symbol": symbol, "item": item_raw})
        try:
            with lock.acquire(timeout=2):
                status, store = _read_store_unlocked(root_path)
                if status == "unavailable":
                    return {"status": "unavailable", "reason": "paper_todo_store_unreadable"}
                receipts = store["request_receipts"]
                if request_id and request_id in receipts:
                    prev_rec = receipts[request_id]
                    if prev_rec.get("digest") != payload_digest:
                        return {"status": "conflict", "reason": "request_id_conflict",
                                "message": "同一 request_id 已绑定不同待办参数"}
                    return {"status": "recorded", "replayed": True, "item": prev_rec.get("item")}
                paper_status, paper_rows = _read_paper_positions_unlocked(root_path)
                active_by_pid = {
                    r["position_id"]: r for r in paper_rows
                    if r.get("status") == "active" and isinstance(r.get("position_id"), str)
                }
                clean, err = _validate_item(
                    item_raw, default_valid_on=None, fallback_symbol=symbol,
                    active_by_pid=active_by_pid, paper_status=paper_status,
                )
                if err is not None:
                    return err
                items = store["items"]
                existing_idx = next((i for i, r in enumerate(items) if r.get("todo_id") == clean["todo_id"]), None)
                if existing_idx is not None:
                    existing = items[existing_idx]
                    if existing.get("state") in ("done", "skipped", "cancelled"):
                        return _reject("todo_already_terminal", "已完成/跳过/取消的待办不得被 upsert 重新打开")
                    record = dict(existing, **clean, state="pending", updated_at=stamp.isoformat())
                    items[existing_idx] = record
                else:
                    record = dict(clean, state="pending", created_at=stamp.isoformat(),
                                  updated_at=stamp.isoformat(), execution_ref=None)
                    items.append(record)
                if request_id:
                    receipts[request_id] = {"digest": payload_digest, "item": record, "at": stamp.isoformat()}
                store["updated_at"] = stamp.isoformat()
                atomic_write_json(root_path / TODO_FILE, store)
                return {"status": "recorded", "replayed": False, "item": record,
                        "scope": "paper_todo_only_no_order_executed"}
        except Timeout:
            return {"status": "blocked", "reason": "ledger_busy"}
        except (OSError, ValueError, TypeError):
            return {"status": "unavailable", "reason": "paper_todo_write_unconfirmed"}

    if action == "sync_day":
        valid_on = _iso_date(p.get("valid_on"))
        raw_items = p.get("items")
        if valid_on is None or not isinstance(raw_items, list) or len(raw_items) > 40:
            return _reject("invalid_sync_day_params", "sync_day 须提供合法 valid_on 及不超过 40 项的 items 数组")
        payload_digest = _sha256_hex({"action": "sync_day", "valid_on": valid_on, "items": raw_items})
        try:
            with lock.acquire(timeout=2):
                status, store = _read_store_unlocked(root_path)
                if status == "unavailable":
                    return {"status": "unavailable", "reason": "paper_todo_store_unreadable"}
                receipts = store["request_receipts"]
                if request_id and request_id in receipts:
                    prev_rec = receipts[request_id]
                    if prev_rec.get("digest") != payload_digest:
                        return {"status": "conflict", "reason": "request_id_conflict"}
                    return {"status": "recorded", "replayed": True, "valid_on": valid_on,
                            "count": prev_rec.get("count"), "items": prev_rec.get("items")}
                paper_status, paper_rows = _read_paper_positions_unlocked(root_path)
                active_by_pid = {
                    r["position_id"]: r for r in paper_rows
                    if r.get("status") == "active" and isinstance(r.get("position_id"), str)
                }
                validated: list[dict] = []
                seen_ids: set[str] = set()
                for entry in raw_items:
                    clean, err = _validate_item(
                        entry, default_valid_on=valid_on, fallback_symbol=None,
                        active_by_pid=active_by_pid, paper_status=paper_status,
                    )
                    if err is not None:
                        return err
                    if clean["valid_on"] != valid_on:
                        return _reject("valid_on_mismatch", "items 内条目 valid_on 须与外层一致")
                    if clean["todo_id"] in seen_ids:
                        return _reject("duplicate_todo_id", "sync_day items 中存在重复 todo_id")
                    seen_ids.add(clean["todo_id"])
                    validated.append(clean)

                # Keep all items for other days and terminal items for valid_on intact.
                kept: list[dict] = []
                terminal_ids: set[str] = set()
                prev_pending_map: dict[str, dict] = {}
                for old in store["items"]:
                    if old.get("valid_on") == valid_on:
                        if old.get("state") in ("done", "skipped", "cancelled"):
                            kept.append(old)
                            terminal_ids.add(old.get("todo_id"))
                        else:
                            prev_pending_map[old.get("todo_id")] = old
                    else:
                        kept.append(old)

                synced: list[dict] = []
                for clean in validated:
                    tid = clean["todo_id"]
                    if tid in terminal_ids:
                        continue
                    old_p = prev_pending_map.get(tid)
                    record = dict(
                        clean, state="pending",
                        created_at=old_p["created_at"] if old_p else stamp.isoformat(),
                        updated_at=stamp.isoformat(),
                        execution_ref=None,
                    )
                    kept.append(record)
                    synced.append(record)
                store["items"] = kept
                store["updated_at"] = stamp.isoformat()
                if request_id:
                    receipts[request_id] = {"digest": payload_digest, "count": len(synced),
                                            "items": synced, "at": stamp.isoformat()}
                atomic_write_json(root_path / TODO_FILE, store)
                return {
                    "status": "recorded",
                    "replayed": False,
                    "valid_on": valid_on,
                    "count": len(synced),
                    "items": synced,
                    "scope": "paper_todo_only_no_order_executed",
                }
        except Timeout:
            return {"status": "blocked", "reason": "ledger_busy"}
        except (OSError, ValueError, TypeError):
            return {"status": "unavailable", "reason": "paper_todo_sync_unconfirmed"}

    # action == "mark"
    todo_id = p.get("todo_id")
    target_state = p.get("state")
    if not isinstance(todo_id, str) or not _ID_RE.fullmatch(todo_id):
        return _reject("invalid_todo_id", "mark 必须提供有效 todo_id")
    if target_state not in ("done", "skipped", "cancelled"):
        return _reject("invalid_mark_state", "mark state 须为 done|skipped|cancelled")
    exec_ref = p.get("execution_ref")
    if exec_ref is not None and not _text(exec_ref, 160):
        return _reject("invalid_execution_ref", "execution_ref 格式不合法")
    if target_state == "done" and not exec_ref:
        return _reject("execution_ref_required", "标记 done 须附真实成交/回执编号 execution_ref（如 evt.paper.* 或 request_id）")
    note = p.get("note")
    if note is not None and (not isinstance(note, str) or len(note) > 1000):
        return _reject("invalid_note", "note 长度不得超过 1000 字符")

    payload_digest = _sha256_hex({
        "action": "mark", "todo_id": todo_id, "state": target_state,
        "execution_ref": exec_ref, "note": note,
    })
    try:
        with lock.acquire(timeout=2):
            status, store = _read_store_unlocked(root_path)
            if status != "ok":
                return _reject("todo_not_found", "尚未创建模拟盘待办清单")
            receipts = store["request_receipts"]
            if request_id and request_id in receipts:
                prev_rec = receipts[request_id]
                if prev_rec.get("digest") != payload_digest:
                    return {"status": "conflict", "reason": "request_id_conflict"}
                return {"status": "recorded", "replayed": True, "item": prev_rec.get("item")}
            idx = next((i for i, r in enumerate(store["items"]) if r.get("todo_id") == todo_id), None)
            if idx is None:
                return _reject("todo_not_found", "未找到对应 todo_id")
            cur = store["items"][idx]
            if cur.get("state") in ("done", "skipped", "cancelled"):
                if cur.get("state") == target_state and cur.get("execution_ref") == exec_ref:
                    return {"status": "recorded", "replayed": True, "item": cur}
                return _reject("todo_already_terminal", "该待办已终结，不得覆盖为不同状态")
            updated = dict(
                cur,
                state=target_state,
                execution_ref=exec_ref,
                note=note.strip() if isinstance(note, str) and note.strip() else cur.get("note"),
                completed_at=stamp.isoformat(),
                updated_at=stamp.isoformat(),
            )
            store["items"][idx] = updated
            store["updated_at"] = stamp.isoformat()
            if request_id:
                receipts[request_id] = {"digest": payload_digest, "item": updated, "at": stamp.isoformat()}
            atomic_write_json(root_path / TODO_FILE, store)
            return {"status": "recorded", "replayed": False, "item": updated,
                    "scope": "paper_todo_mark_only"}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "paper_todo_mark_unconfirmed"}
