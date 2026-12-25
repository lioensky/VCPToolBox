"""Lightweight watch-target loader & deterministic hard-stop push bridge for GuanLan Pulse.

Zero heavy imports (no pandas/numpy/akshare/pandas_ta).
NEVER places real or paper orders. Hard-stop alerts share alert_cooldowns.json
and exact event_id identity with R7 scan_anomalies so transition runs never double-alert.
"""
from __future__ import annotations

import json
import math
import os
import stat
from datetime import datetime, timedelta, timezone
from pathlib import Path

from filelock import Timeout

import alert_cooldowns as ac
from exit_plan_monitor import monitoring_basis, monitoring_scope, observed_stop_kind
from gl_paper_todo import read_active_todos_unlocked
from gl_recommendations import entry_view

_CHINA = timezone(timedelta(hours=8))
PULSE_HEARTBEAT_FILE = Path("logs") / "pulse_heartbeat.json"
CUSTOM_RULES_FILE = "pulse_custom_rules.json"
_VALID_INDEX_CODES = frozenset({"sh000001", "sh000300", "sz399001", "sz399006", "sh000688", "sh000905"})
_VALID_RULE_TYPES = frozenset({
    "price_at_or_above",
    "price_at_or_below",
    "pct_chg_at_or_above",
    "pct_chg_at_or_below",
    "date_followup",
})


def _norm_rule_symbol(val) -> str | None:
    if not isinstance(val, str):
        return None
    s = val.strip()
    if len(s) == 6 and s.isdigit():
        return s
    low = s.lower()
    if low in _VALID_INDEX_CODES:
        return low
    return None


def load_custom_rules_unlocked(root_path: Path, today_iso: str) -> list[dict]:
    """Read active, non-expired custom wakeup sentinels from pulse_custom_rules.json (fail-soft)."""
    st, doc = _read_json_unlocked(root_path / CUSTOM_RULES_FILE)
    if st != "ok":
        return []
    raw_rules = doc.get("rules") if isinstance(doc, dict) else (doc if isinstance(doc, list) else [])
    if not isinstance(raw_rules, list):
        return []
    out: list[dict] = []
    for r in raw_rules:
        if not isinstance(r, dict):
            continue
        if r.get("enabled") is not True or r.get("archived") is True:
            continue
        rid = r.get("rule_id")
        rtype = r.get("rule_type")
        if not isinstance(rid, str) or not rid.strip() or rtype not in _VALID_RULE_TYPES:
            continue
        exp = r.get("expires_on")
        if isinstance(exp, str) and len(exp.strip()) == 10 and exp.strip() < today_iso:
            continue
        sym = _norm_rule_symbol(r.get("symbol"))
        if rtype != "date_followup" and not sym:
            continue
        thr = r.get("threshold")
        if rtype != "date_followup":
            if isinstance(thr, bool) or not isinstance(thr, (int, float)) or not math.isfinite(thr):
                continue
            if rtype.startswith("price_") and thr <= 0:
                continue
        else:
            tdate = r.get("trigger_date")
            if not isinstance(tdate, str) or len(tdate.strip()) != 10:
                continue
        out.append({
            "rule_id": rid.strip(),
            "symbol": sym or "",
            "name": str(r.get("name") or sym or "日程回访")[:32],
            "rule_type": rtype,
            "threshold": float(thr) if isinstance(thr, (int, float)) and not isinstance(thr, bool) else None,
            "trigger_date": str(r.get("trigger_date") or "").strip()[:10] or None,
            "cooldown_mode": "daily_cooldown" if r.get("cooldown_mode") == "daily_cooldown" else "once_archive",
            "action_mode": "log_only" if r.get("action_mode") == "log_only" else "wake_agent",
            "expires_on": str(exp).strip()[:10] if isinstance(exp, str) and exp.strip() else None,
            "note_for_agent": str(r.get("note_for_agent") or "")[:300],
            "last_triggered_at": r.get("last_triggered_at"),
            "trigger_count": int(r.get("trigger_count") or 0) if isinstance(r.get("trigger_count"), int) else 0,
        })
    return out


def mark_custom_rule_triggered(root: str | Path, lock, *, rule_id: str, now=None) -> dict:
    """Increment trigger count and auto-archive once_archive rules atomically."""
    if not isinstance(rule_id, str) or not rule_id.strip():
        return {"status": "rejected", "reason": "invalid_rule_id"}
    stamp = _aware_stamp(now)
    root_path = Path(root)
    rules_path = root_path / CUSTOM_RULES_FILE
    try:
        with lock.acquire(timeout=3):
            st, doc = _read_json_unlocked(rules_path)
            if st != "ok" or not isinstance(doc, dict) or not isinstance(doc.get("rules"), list):
                return {"status": "not_found", "reason": "custom_rules_missing"}
            matched = False
            archived_now = False
            for r in doc["rules"]:
                if isinstance(r, dict) and r.get("rule_id") == rule_id.strip():
                    r["last_triggered_at"] = stamp.isoformat()
                    r["trigger_count"] = (int(r.get("trigger_count") or 0) if isinstance(r.get("trigger_count"), int) else 0) + 1
                    if r.get("cooldown_mode") != "daily_cooldown":
                        r["archived"] = True
                        r["enabled"] = False
                        archived_now = True
                    matched = True
                    break
            if not matched:
                return {"status": "not_found", "reason": "rule_not_found"}
            doc["updated_at"] = stamp.isoformat()
            tmp = rules_path.with_name(f"{rules_path.name}.{os.getpid()}.tmp")
            tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, rules_path)
            return {"status": "ok", "rule_id": rule_id.strip(), "archived": archived_now}
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "custom_rule_update_failed"}


def _aware_stamp(now) -> datetime:
    val = now() if callable(now) else now
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        dt = datetime.fromtimestamp(val, _CHINA)
    elif isinstance(val, datetime):
        dt = val
    else:
        dt = datetime.now(_CHINA)
    if dt.utcoffset() is None:
        dt = dt.replace(tzinfo=_CHINA)
    return dt.astimezone(_CHINA)


def _pos_float(value) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if type(value) not in (int, float):
        return None
    return float(value) if math.isfinite(value) and value > 0 else None


def _read_json_unlocked(path: Path) -> tuple[str, object]:
    try:
        st = path.lstat()
    except FileNotFoundError:
        return "missing", None
    except OSError:
        return "unavailable", None
    if not stat.S_ISREG(st.st_mode):
        return "unavailable", None
    try:
        return "ok", json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return "unavailable", None


def _read_jsonl_unlocked(path: Path) -> dict:
    try:
        st = path.lstat()
    except FileNotFoundError:
        return {"status": "missing", "rows": []}
    except OSError:
        return {"status": "unavailable", "rows": None}
    if not stat.S_ISREG(st.st_mode):
        return {"status": "unavailable", "rows": None}
    rows: list[dict] = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if not s:
                continue
            obj = json.loads(s)
            if not isinstance(obj, dict):
                return {"status": "unavailable", "rows": None}
            rows.append(obj)
        return {"status": "ok", "rows": rows}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "rows": None}


def load_watch_snapshot(
    root: str | Path,
    lock,
    *,
    now=None,
    plan_monitor_enabled: bool = True,
) -> dict:
    """Read real holdings, entry watch, paper holdings, and pending paper todos under one DATA_LOCK."""
    stamp = _aware_stamp(now)
    today_iso = stamp.date().isoformat()
    root_path = Path(root)

    try:
        with lock.acquire(timeout=3):
            real_status = "ok"
            real_targets: list[dict] = []
            entry_targets: list[dict] = []
            real_positions_all: list[dict] = []
            real_trades_all: list[dict] = []

            real_journal = root_path / ".real-ledger-recovery.json"
            if real_journal.exists() or real_journal.is_symlink():
                real_status = "blocked"
            else:
                ps, pd_obj = _read_json_unlocked(root_path / "positions.json")
                if ps == "missing":
                    real_status = "missing"
                elif ps != "ok" or not isinstance(pd_obj, dict) or not isinstance(pd_obj.get("positions"), list):
                    real_status = "unavailable"
                else:
                    real_positions_all = [r for r in pd_obj["positions"] if isinstance(r, dict)]
                    plan_source = _read_jsonl_unlocked(root_path / "real_exit_plans.jsonl") if plan_monitor_enabled else None
                    for pos in real_positions_all:
                        if pos.get("status") != "active":
                            continue
                        sym = pos.get("symbol")
                        if not isinstance(sym, str) or len(sym) != 6 or not sym.isdigit():
                            continue
                        basis = (monitoring_basis(pos, plan_source, domain="real", as_of=stamp)
                                 if plan_monitor_enabled else None)
                        b_status = basis["status"] if basis is not None else "legacy"
                        stop = _pos_float(basis.get("stop_loss")) if basis else _pos_float(pos.get("stop_loss"))
                        target = _pos_float(basis.get("target")) if basis else _pos_float(pos.get("target"))
                        struct = _pos_float(basis.get("structure_price")) if basis else None
                        conf = basis.get("confirmation") if (basis and b_status == "effective_plan") else "intraday"
                        real_targets.append({
                            "symbol": sym,
                            "name": pos.get("name") or sym,
                            "position_id": pos.get("position_id"),
                            "shares": pos.get("shares"),
                            "monitoring_status": b_status,
                            "plan_version": basis.get("version") if basis else None,
                            "confirmation": conf,
                            "stop_loss": stop,
                            "target": target,
                            "target_action": basis.get("target_action") if basis else None,
                            "structure_price": struct,
                            "structure_review": basis.get("structure_review") if basis else None,
                        })

                    # Structured entry recommendations for today (read-only, fail-soft)
                    ts, td_obj = _read_json_unlocked(root_path / "trades.json")
                    if ts == "ok" and isinstance(td_obj, list):
                        real_trades_all = [r for r in td_obj if isinstance(r, dict)]
                    js = _read_jsonl_unlocked(root_path / "judgments.jsonl")
                    if js["status"] == "ok" and ts in ("ok", "missing"):
                        try:
                            views = entry_view(
                                js["rows"], valid_on=today_iso,
                                positions=real_positions_all, trades=real_trades_all,
                            )
                            for v in views:
                                if not v.get("watch_eligible"):
                                    continue
                                rec = v.get("recommendation") or {}
                                entry_targets.append({
                                    "symbol": v["symbol"],
                                    "judgment_id": v["judgment_id"],
                                    "tier": rec.get("tier"),
                                    "entry_mode": rec.get("entry_mode"),
                                    "entry_low": _pos_float(rec.get("entry_low")),
                                    "entry_high": _pos_float(rec.get("entry_high")),
                                    "stop_loss": _pos_float(v.get("stop_loss")),
                                    "target": _pos_float(v.get("target")),
                                    "conditions": rec.get("conditions"),
                                })
                        except ValueError:
                            entry_targets = []

            paper_status = "ok"
            paper_targets: list[dict] = []
            active_paper_by_pid: dict[str, dict] = {}
            paper_journal = root_path / ".ledger-recovery.json"
            if paper_journal.exists() or paper_journal.is_symlink():
                paper_status = "blocked"
            else:
                pps, pp_obj = _read_json_unlocked(root_path / "paper_positions.json")
                if pps == "missing":
                    paper_status = "missing"
                elif pps != "ok" or not isinstance(pp_obj, dict) or not isinstance(pp_obj.get("positions"), list):
                    paper_status = "unavailable"
                else:
                    for pos in pp_obj["positions"]:
                        if not isinstance(pos, dict) or pos.get("status") != "active":
                            continue
                        sym = pos.get("symbol")
                        pid = pos.get("position_id")
                        if not isinstance(sym, str) or len(sym) != 6 or not sym.isdigit():
                            continue
                        if isinstance(pid, str) and pid:
                            active_paper_by_pid[pid] = pos
                        stop = _pos_float(pos.get("stop_loss"))
                        trail = _pos_float(pos.get("atr_stop_loss"))
                        target = _pos_float(pos.get("target"))
                        eff_stop = max(v for v in (stop, trail) if v is not None) if (stop or trail) else None
                        # Isolate inverted legacy targets (e.g. Feike 603868 where stop 36.50 > old target 35.15)
                        target_isolated = bool(eff_stop is not None and target is not None and eff_stop >= target)
                        paper_targets.append({
                            "symbol": sym,
                            "name": pos.get("name") or sym,
                            "position_id": pid,
                            "group": pos.get("group"),
                            "shares": pos.get("shares"),
                            "stop_loss": stop,
                            "atr_stop_loss": trail,
                            "effective_stop": eff_stop,
                            "target": target,
                            "target_isolated": target_isolated,
                            "pending_action": pos.get("pending_action"),
                            "t_plus_1_locked": pos.get("entry_date") == today_iso,
                        })

            todo_status, paper_todos = read_active_todos_unlocked(
                root_path, valid_on=today_iso, active_paper_by_pid=active_paper_by_pid,
            )

            custom_rules = load_custom_rules_unlocked(root_path, today_iso)

            symbols = sorted({
                *(r["symbol"] for r in real_targets),
                *(r["symbol"] for r in entry_targets),
                *(r["symbol"] for r in paper_targets),
                *(r["symbol"] for r in paper_todos if isinstance(r.get("symbol"), str)),
                *(r["symbol"] for r in custom_rules if r.get("symbol")),
            })
            return {
                "status": "ok",
                "as_of": stamp.isoformat(),
                "trade_date": today_iso,
                "real_status": real_status,
                "paper_status": paper_status,
                "todo_status": todo_status,
                "symbols": symbols,
                "real_positions": real_targets,
                "entry_watch": entry_targets,
                "paper_positions": paper_targets,
                "paper_todos": paper_todos,
                "custom_rules": custom_rules,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "pulse_targets_unavailable"}


def _build_hard_stop_messages(pos: dict, basis: dict | None, event: dict, *,
                              price: float, quote_timestamp: str, quote_source: str,
                              recommended_first_line: str) -> dict:
    name = pos.get("name") or pos["symbol"]
    sym = pos["symbol"]
    kind = event["kind"]
    stop_line = basis.get("stop_loss") if (basis and basis.get("status") == "effective_plan") else pos.get("stop_loss")
    plan_tag = (f"正式退出计划 V{basis.get('version')}（盘中确认 intraday）"
                if (basis and basis.get("status") == "effective_plan")
                else "账本监控止损线")
    agent_label = (os.environ.get("GUANLAN_AGENT_NAME") or "观澜").strip() or "观澜"
    subject = f"【{agent_label}异动提醒】【持仓监控】{name}({sym}) {kind}"
    common_lines = [
        recommended_first_line,
        "",
        f"标的：{name}（{sym}）",
        f"事件：{kind}（严重度：critical）",
        f"当前观察价：{price:.2f} 元（来源：{quote_source}，源时点：{quote_timestamp}）",
        f"生效硬止损：{stop_line} 元｜口径：{plan_tag}",
        "说明：这是 GuanLan Pulse 后台确定性快通道直推（未等待 AI 思考）。请结合实时盘口核价执行纪律；插件不自动下单。",
    ]
    email_body = "\n".join(common_lines + ["", f"{agent_label}分析仅供用户个人参考，请勿转发。"])
    wecom_message = "\n".join(common_lines)
    return {"subject": subject, "email_body": email_body, "wecom_message": wecom_message}


def _resolve_real_active_unlocked(root_path: Path, symbol: str, stamp: datetime,
                                  plan_monitor_enabled: bool):
    journal = root_path / ".real-ledger-recovery.json"
    if journal.exists() or journal.is_symlink():
        return None, None, "ledger_recovery_required"
    ps, pd_obj = _read_json_unlocked(root_path / "positions.json")
    if ps != "ok" or not isinstance(pd_obj, dict) or not isinstance(pd_obj.get("positions"), list):
        return None, None, "positions_unreadable"
    active = [r for r in pd_obj["positions"] if isinstance(r, dict) and r.get("symbol") == symbol and r.get("status") == "active"]
    if len(active) != 1:
        return None, None, "position_not_active_or_ambiguous"
    pos = active[0]
    plan_source = _read_jsonl_unlocked(root_path / "real_exit_plans.jsonl") if plan_monitor_enabled else None
    basis = monitoring_basis(pos, plan_source, domain="real", as_of=stamp) if plan_monitor_enabled else None
    return pos, basis, None


def reserve_hard_stop_push(
    root: str | Path,
    lock,
    *,
    symbol: str,
    price: float,
    quote_timestamp: str,
    quote_source: str = "sina_direct",
    now=None,
    plan_monitor_enabled: bool = True,
    channels: tuple[str, ...] = ("email", "wecom"),
) -> dict:
    """Deterministically reserve hard-stop alert channels sharing alert_cooldowns.json with R7."""
    stamp = _aware_stamp(now)
    root_path = Path(root)
    obs_price = _pos_float(price)
    if not isinstance(symbol, str) or len(symbol) != 6 or not symbol.isdigit() or obs_price is None:
        return {"status": "rejected", "reason": "invalid_hard_stop_push_params"}
    try:
        with lock.acquire(timeout=3):
            pos, basis, issue = _resolve_real_active_unlocked(root_path, symbol, stamp, plan_monitor_enabled)
            if issue:
                return {"status": "blocked", "reason": issue}
            if basis is not None and basis.get("status") == "unavailable":
                return {"status": "blocked", "reason": "exit_plan_unavailable"}
            if basis is not None and basis.get("status") == "effective_plan" and basis.get("confirmation") == "close":
                return {"status": "skipped", "reason": "close_confirmation_not_intraday_hard_stop"}
            stop_line = _pos_float(basis.get("stop_loss")) if basis else _pos_float(pos.get("stop_loss"))
            if stop_line is None or obs_price > stop_line:
                return {"status": "skipped", "reason": "hard_stop_not_breached"}

            kind = observed_stop_kind(basis)
            alert_obj = {
                "code": symbol,
                "position": True,
                "anomaly_types": [kind],
                "price": obs_price,
                "quote_timestamp": quote_timestamp,
            }
            ledger, warning = ac.read_alert_cooldowns()
            if warning:
                return {"status": "blocked", "reason": "delivery_state_unreadable"}
            events = ac.plan_alert_events(alert_obj, ledger, position=pos, monitoring=basis, now=stamp)
            if not events:
                return {"status": "skipped", "reason": "no_deliverable_event"}
            event = events[0]
            expected_scope = monitoring_scope(pos, basis)

            def is_current(ev):
                return ev.get("domain") == "position" and ev.get("symbol") == symbol and ev.get("scope") == expected_scope

            reservations: dict[str, dict] = {}
            payload = None
            for ch in channels:
                res = ac.reserve_delivery([event], ch, is_current=is_current, now=stamp)
                reservations[ch] = res
                if res.get("status") == "reserved" and payload is None:
                    payload = _build_hard_stop_messages(
                        pos, basis, event, price=obs_price,
                        quote_timestamp=quote_timestamp, quote_source=quote_source,
                        recommended_first_line=res["recommended_first_line"],
                    )
            return {
                "status": "ok",
                "symbol": symbol,
                "kind": kind,
                "stop_loss": stop_line,
                "price": obs_price,
                "event_id": event["event_id"],
                "reservations": reservations,
                "messages": payload,
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "hard_stop_reserve_unavailable"}


def ack_hard_stop_push(
    root: str | Path,
    lock,
    *,
    channel: str,
    attempt_id: str,
    outcome: str,
    symbol: str | None = None,
    now=None,
    plan_monitor_enabled: bool = True,
) -> dict:
    """Record delivery receipt for a deterministic hard-stop push."""
    stamp = _aware_stamp(now)
    root_path = Path(root)
    try:
        with lock.acquire(timeout=3):
            def is_current(ev):
                if ev.get("domain") != "position":
                    return False
                sym = symbol or ev.get("symbol")
                pos, basis, issue = _resolve_real_active_unlocked(root_path, sym, stamp, plan_monitor_enabled)
                if issue or pos is None:
                    return False
                return monitoring_scope(pos, basis) == ev.get("scope")

            return ac.acknowledge_delivery(channel, attempt_id, outcome, is_current=is_current, now=stamp)
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, TypeError):
        return {"status": "unavailable", "reason": "hard_stop_ack_unavailable"}


def read_pulse_status_file(root: str | Path) -> dict:
    """Read logs/pulse_heartbeat.json for CLI/stdio fallback when host memory is unreachable."""
    path = Path(root) / PULSE_HEARTBEAT_FILE
    st, data = _read_json_unlocked(path)
    if st != "ok" or not isinstance(data, dict):
        return {
            "status": "ok",
            "enabled": False,
            "mode": "disabled",
            "note": "GuanLan Pulse 尚未启用或尚无运行心跳快照",
        }
    return dict(data, status="ok")
