# -*- coding: utf-8 -*-
"""Alert notification cooldowns (#4, 2026-11-16, v1.2 s9.2).

Persistent in-plugin cooldown state so repeated scans no longer rely on
LightMemo recall (which leaked). Bound to DATA_LOCK discipline but kept
OUT of the money-ledger recovery transaction: damaged state degrades to
empty WITH a loud warning; scanning never blocks on this file.

Iron rule honoured: scanning an anomaly != notification delivered.
This module only judges and registers; actual sends are acked via
alert_ack after a real delivery receipt.
"""
import json
import os
from datetime import datetime

_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
ALERT_COOLDOWNS_PATH = os.path.join(_PLUGIN_DIR, "alert_cooldowns.json")

COOLDOWN_WINDOWS = {
    # critical: same trade date, same state, 60 minutes;
    # deterioration > 1% breaks cooldown and escalates.
    "critical": 60 * 60,
    # high: once per trading half-session
    "high": None,
    # medium: logged, never pushed
    "medium": 0,
}


def read_alert_cooldowns():
    """Return (ledger, warning). Damaged file degrades to empty, loudly."""
    try:
        with open(ALERT_COOLDOWNS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError("cooldown ledger must be an object")
        return data, None
    except FileNotFoundError:
        return {}, None
    except (OSError, ValueError) as exc:
        return {}, ("alert_cooldowns.json damaged(%s), cooldown state "
                    "degraded to empty - this round may re-send; recovers "
                    "automatically once fixed" % type(exc).__name__)


def write_alert_cooldowns(data):
    from pathlib import Path
    from ledger_io import atomic_write_json

    atomic_write_json(Path(ALERT_COOLDOWNS_PATH), data)


def cooldown_session(now=None):
    """Trading half-session bucket: AM/PM of the same trade date."""
    now = now or datetime.now()
    session = "AM" if now.hour < 12 else "PM"
    return now.strftime("%Y%m%d") + "-" + session


def judge_alert_cooldown(alert, ledger, now=None):
    """Decide should_notify for one alert against the ledger.

    Pure function, never writes. Key: domain|symbol|anomaly_type where
    domain is 'position' or 'watchlist'.
    """
    now = now or datetime.now()
    severity = alert.get("severity", "normal")
    if severity not in ("critical", "high"):
        return {"should_notify": severity != "medium",
                "cooldown_reason": "medium_never_push"
                if severity == "medium"
                else "non_position_severity_%s" % severity}
    domain = "position" if alert.get("position") else "watchlist"
    anomaly_types = alert.get("anomaly_types") or [""]
    key = "%s|%s|%s" % (domain, alert.get("code"), anomaly_types[0])
    entry = ledger.get(key)
    if not isinstance(entry, dict):
        return {"should_notify": True, "cooldown_reason": None}
    last_sent = entry.get("sent_at")
    if not isinstance(last_sent, str) or not last_sent:
        return {"should_notify": True, "cooldown_reason": "entry_corrupt_repush"}
    try:
        sent_dt = datetime.fromisoformat(last_sent)
    except ValueError:
        return {"should_notify": True, "cooldown_reason": "sent_at_invalid_repush"}
    if severity == "critical":
        if sent_dt.strftime("%Y%m%d") != now.strftime("%Y%m%d"):
            return {"should_notify": True, "cooldown_reason": "new_trade_date"}
        elapsed = (now - sent_dt).total_seconds()
        window = COOLDOWN_WINDOWS["critical"]
        if elapsed >= window:
            return {"should_notify": True, "cooldown_reason": "critical_window_expired"}
        deterioration = None
        try:
            last_price = float(entry.get("last_price"))
            price = float(alert.get("price"))
            if last_price > 0 and price > 0:
                deterioration = abs(price - last_price) / last_price
        except (TypeError, ValueError):
            deterioration = None
        if deterioration is not None and deterioration > 0.01:
            return {"should_notify": True,
                    "cooldown_reason": "deterioration_%.1f%%_escalate" % (deterioration * 100)}
        return {"should_notify": False,
                "cooldown_reason": "critical_cooling_%dmin_left" % max(0, int((window - elapsed) / 60))}
    if entry.get("session") == cooldown_session(now):
        return {"should_notify": False, "cooldown_reason": "high_same_halfsession_sent"}
    return {"should_notify": True, "cooldown_reason": "high_new_halfsession"}


CHANNELS = ("email", "wecom")

# The scan summary keeps its highest severity for display. Only these
# individual events are eligible for channel delivery.
_EVENT_SEVERITIES = {
    "position": {
        "触发止损": "critical", "触发目标": "critical",
        "接近止损": "high", "接近目标": "high",
        "数据缺失": "high", "风控参数缺失": "high",
    },
    "watchlist": {
        "涨跌停逼近": "critical",
        "放量突破MA20": "high", "放量跌破MA20": "high",
        "突破MA60牛熊线": "high", "跌破MA60牛熊线": "high",
        "主力资金异动": "high", "T+1快闪嫌疑": "high",
    },
}


_PLAN_OBSERVATION_SEVERITIES = {
    "触及计划止损线（待收盘确认）": "high",
    "触及计划止损线（待核价）": "critical",
    "触及计划目标线（待复核）": "high",
    "触及计划结构位（待复核）": "high",
}


def _event_severity(domain, kind):
    if domain == "position" and kind in _PLAN_OBSERVATION_SEVERITIES:
        return _PLAN_OBSERVATION_SEVERITIES[kind]
    return _EVENT_SEVERITIES[domain].get(kind)


def alert_now(now=None):
    from datetime import timedelta, timezone

    zone = timezone(timedelta(hours=8))
    if now is None:
        return datetime.now(zone)
    return now.replace(tzinfo=zone) if now.tzinfo is None else now.astimezone(zone)


def position_scope(position):
    """No synthetic ID on a read; the first committed edit starts tracking."""
    return [position.get("position_id"), position.get("entry_date"),
            position.get("risk_version", 0), position.get("stop_loss"),
            position.get("target")]


def event_identity(domain, symbol, kind, severity, scope):
    from hashlib import sha256

    identity = [domain, symbol, kind, severity, scope]
    encoded = json.dumps(identity, ensure_ascii=False, allow_nan=False,
                         separators=(",", ":")).encode("utf-8")
    return "alert.v2." + sha256(encoded).hexdigest()


def _ordinary_rollover(event, entry, now):
    """Only a verified new-day observation can supersede an old unknown."""
    from gl_index_basis import _stamp, _fresh
    if (event.get("domain") not in ("position", "watchlist")
            or not isinstance(entry, dict)
            or entry.get("delivery_status") != "unknown"):
        return False
    old = entry.get("event")
    attempt = entry.get("attempt_id")
    if (not isinstance(old, dict) or not isinstance(attempt, str)
            or not attempt.startswith("delivery.") or len(attempt) != 41
            or any(c not in "0123456789abcdef" for c in attempt[9:])):
        return False
    identity_fields = ("event_id", "domain", "symbol", "kind", "severity", "scope")
    if any(old.get(k) != event.get(k) for k in identity_fields):
        return False
    try:
        reserved = _stamp(entry.get("reserved_at"))
        acknowledged = _stamp(entry.get("acknowledged_at"))
        original = _stamp(old.get("observed_at"))
        observed = _stamp(event.get("observed_at"))
        quote = _stamp(event.get("quote_timestamp"), local_source=True)
        if any(v is None for v in (reserved, acknowledged, original, observed, quote)):
            return False
        if not (original <= reserved <= acknowledged <= now):
            return False
        if not (original.date() == reserved.date() < now.date()
                and acknowledged.date() < now.date()):
            return False
        if not _fresh(quote, now) or not _fresh(observed, now):
            return False
        if quote > observed:
            return False
        return True
    except (TypeError, ValueError, OverflowError):
        return False


def _archive_key(event_id, channel, attempt_id):
    return "alert.v2.history." + attempt_id + "." + event_id + "|" + channel


def _channel_decision(event, channel, ledger, now):
    import math

    ledger_key = event["event_id"] + "|" + channel
    entry = ledger.get(ledger_key)
    if event.get("domain") == "entry":
        if ledger_key not in ledger:
            return "send"
        if not isinstance(entry, dict):
            return "reconcile"
        # The receipt is the daily quota, even when the recommendation
        # was revised or withdrawn before the acknowledgment arrived.
        status = entry.get("delivery_status")
        if status == "delivered":
            return "cooldown"
        if status == "failed":
            return "failed_attempt"
        return "reconcile"
    if ledger_key not in ledger:
        return "send"
    if not isinstance(entry, dict):
        return "reconcile"
    status = entry.get("delivery_status")
    if status == "unknown":
        if _ordinary_rollover(event, entry, now):
            archive = _archive_key(event["event_id"], channel, entry["attempt_id"])
            if archive not in ledger:
                return "send"
        return "reconcile"
    if status == "sending":
        return "reconcile"
    if status == "failed":
        return "send"
    if status != "delivered":
        return "reconcile"
    try:
        sent = alert_now(datetime.fromisoformat(entry["sent_at"]))
    except (KeyError, TypeError, ValueError, OverflowError):
        return "reconcile"
    if sent > now:
        return "reconcile"
    if event["severity"] == "high":
        return "cooldown" if cooldown_session(sent) == cooldown_session(now) else "send"
    if sent.date() != now.date() or (now - sent).total_seconds() >= COOLDOWN_WINDOWS["critical"]:
        return "send"
    old, price = entry.get("last_price"), event.get("price")
    if all(type(x) in (int, float) and math.isfinite(x) and x > 0 for x in (old, price)):
        if event["kind"] in ("触发止损", "触及计划止损线（待核价）") and (old - price) / old > 0.01:
            return "send"
        if event["kind"] == "触发目标" and (price - old) / old > 0.01:
            return "send"
    return "cooldown"


def classify_signal_nature(event):
    """Return deterministic signal nature badge & first-line header for alerts."""
    domain = event.get("domain")
    kind = event.get("kind")
    severity = event.get("severity")
    if domain == "watchlist":
        return {
            "priority": 4,
            "signal_nature": "watchlist_technical_observation",
            "signal_header": "🟡 信号性质：自选技术异动观察（非买入建议）",
            "signal_note": "仅提示自选股盘中技术或资金异动供关注，未经结构化选股与买点复核，不构成建仓建议。",
        }
    if domain == "entry":
        if event.get("review_state") == "conditions_met":
            return {
                "priority": 2,
                "signal_nature": "structured_entry_conditions_met",
                "signal_header": "🎯 信号性质：结构化推荐买点提醒（已入参考区间且盘中条件满足，执行权归用户）",
                "signal_note": "今日有效结构化推荐进入参考入场区间且盘中可核条件已满足，请结合仓位与盘口自主决定是否下单。",
            }
        return {
            "priority": 3,
            "signal_nature": "structured_entry_price_only",
            "signal_header": "🟠 信号性质：候选价格入区观察（尚有待盘后确认条件，暂非正式买点）",
            "signal_note": "仅价格进入参考区间，仍有必要条件须盘后确认，请勿当作已满足全部条件的正式买入指令。",
        }
    if domain == "position":
        if severity == "critical" and kind in ("触发止损", "触及计划止损线（待核价）"):
            return {
                "priority": 0,
                "signal_nature": "position_hard_stop_alert",
                "signal_header": "🔴 信号性质：实盘持仓硬止损风控告警（请核价执行纪律，非自动下单）",
                "signal_note": "实盘持仓触及生效硬止损保护线，请结合实时盘口核价处置；插件不自动下单。",
            }
        if severity == "critical" and kind == "触发目标":
            return {
                "priority": 1,
                "signal_nature": "position_target_reached_review",
                "signal_header": "🟠 信号性质：实盘持仓目标位触发复核（非自动清仓指令）",
                "signal_note": "实盘持仓触及目标参考线，请按生效退出计划复核分批兑现或上移保护线；插件不自动下单。",
            }
        return {
            "priority": 2,
            "signal_nature": "position_plan_watch_review",
            "signal_header": "🛡️ 信号性质：实盘持仓监控与计划复核（预警/待确认，非立即买卖指令）",
            "signal_note": "实盘持仓接近关键线位、待收盘确认或监控缺口提醒，请区分盘中预警与正式触发；插件不自动下单。",
        }
    return {
        "priority": 5,
        "signal_nature": "generic_market_observation",
        "signal_header": "🟡 信号性质：行情异动观察（非买卖指令）",
        "signal_note": "请核实完整行情与计划后再作判断。",
    }


def plan_alert_events(alert, ledger, *, position=None, monitoring=None, now=None):
    """Return per-channel decisions; a scan does not reserve or send anything."""
    now = alert_now(now)
    domain = "position" if alert.get("position") else "watchlist"
    if domain == "position" and position is None:
        raise ValueError("position alert requires its matching holding")
    if position is not None and monitoring is not None:
        from exit_plan_monitor import monitoring_scope
        scope = monitoring_scope(position, monitoring)
    else:
        scope = position_scope(position) if position is not None else None
    kinds = list(dict.fromkeys(alert.get("anomaly_types") or ()))
    events = []
    for kind in kinds:
        severity = _event_severity(domain, kind)
        if severity is None:
            continue
        event = {"domain": domain, "symbol": alert["code"], "kind": kind,
                 "severity": severity, "scope": scope, "price": alert.get("price"),
                 "observed_at": now.isoformat(timespec="seconds"),
                 "quote_timestamp": alert.get("quote_timestamp")}
        event["event_id"] = event_identity(domain, event["symbol"], kind, severity, scope)
        event["channels"] = {
            channel: _channel_decision(event, channel, ledger, now) for channel in CHANNELS}
        signal_info = classify_signal_nature(event)
        event["signal_nature"] = signal_info["signal_nature"]
        event["signal_header"] = signal_info["signal_header"]
        events.append(event)
    return events


def _entry_event(review, now):
    """Build a daily quota identity from a caller's observed price.
    This validates shape and time, not the exchange calendar or market source.
    The dispatcher must verify the current recommendation under DATA_LOCK.
    """
    import math
    import re
    from datetime import time
    required = {"symbol", "valid_on", "judgment_id", "price",
                "observed_at", "source", "review_state"}
    if not isinstance(review, dict) or set(review) != required:
        raise ValueError("invalid entry review")
    sym, day, jid = (review[k] for k in ("symbol", "valid_on", "judgment_id"))
    if (not isinstance(sym, str) or not re.fullmatch(r"[0-9]{6}", sym)
            or day != now.date().isoformat()
            or not isinstance(jid, str)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", jid)):
        raise ValueError("invalid entry identity")
    if now.weekday() >= 5:
        raise ValueError("weekend entry observation")
    def session(stamp):
        if time(9, 30) <= stamp.time() < time(11, 30):
            return "am"
        if time(13) <= stamp.time() < time(15):
            return "pm"
        return None
    price, source = review["price"], review["source"]
    if (type(price) not in (int, float) or not math.isfinite(price) or price <= 0
            or not isinstance(source, str) or not source.strip() or len(source) > 80
            or review["review_state"] not in ("conditions_met", "price_only")):
        raise ValueError("invalid entry observation")
    stamp = datetime.fromisoformat(review["observed_at"])
    if stamp.utcoffset() is None:
        raise ValueError("entry timestamp must include timezone")
    observed = alert_now(stamp)
    if (observed.date() != now.date() or session(now) is None
            or session(observed) != session(now)
            or not 0 <= (now - observed).total_seconds() <= 120):
        raise ValueError("stale entry observation")
    # Scope intentionally excludes version, tier, condition state and price.
    scope = [day]
    kind = "进入参考区间"
    return {
        "domain": "entry", "symbol": sym, "kind": kind, "severity": "high",
        "scope": scope, "price": price,
        "observed_at": observed.isoformat(), "source": source.strip(),
        "judgment_id": jid, "review_state": review["review_state"],
        "event_id": event_identity("entry", sym, kind, "high", scope),
    }


def reserve_delivery(events, channel, *, is_current, now=None, entry_review=None):
    """Caller holds the position lock across the current-state check and reservation."""
    from filelock import FileLock
    from uuid import uuid4

    if channel not in CHANNELS:
        raise ValueError("invalid delivery channel")
    provided_now = now
    now = alert_now(now)
    candidates = {}
    if entry_review is not None:
        if events is not None:
            raise ValueError("entry review cannot mix with scan events")
        entry_event = _entry_event(entry_review, now)
        candidates[entry_event["event_id"]] = entry_event
        events = []
    elif not isinstance(events, list) or not 1 <= len(events) <= 32:
        raise ValueError("expected 1 to 32 scan events")
    for event in events:
        if not isinstance(event, dict):
            raise ValueError("invalid alert event")
        domain, symbol, kind, severity, scope = (
            event.get(key) for key in ("domain", "symbol", "kind", "severity", "scope"))
        if (domain not in ("position", "watchlist") or severity not in ("high", "critical")
                or not isinstance(symbol, str) or not symbol
                or not isinstance(kind, str)
                or severity != _event_severity(domain, kind)
                or event.get("event_id") != event_identity(domain, symbol, kind, severity, scope)):
            raise ValueError("invalid alert event identity")
        observed = alert_now(datetime.fromisoformat(event["observed_at"]))
        if not 0 <= (now - observed).total_seconds() <= 300:
            raise ValueError("alert observation expired; scan again before sending")
        candidates[event["event_id"]] = {
            key: event.get(key) for key in ("event_id", "domain", "symbol", "kind",
                                            "severity", "scope", "price", "observed_at",
                                            "quote_timestamp")}
    with FileLock(str(ALERT_COOLDOWNS_PATH) + ".lock", timeout=5):
        ledger, warning = read_alert_cooldowns()
        if warning:
            return {"status": "blocked", "reason": "delivery_state_unreadable"}
        if entry_review is not None:
            # Revalidate after waiting for the channel lock. The injected
            # clock is reserved for deterministic offline tests.
            now = alert_now(provided_now)
            entry_event = _entry_event(entry_review, now)
            candidates = {entry_event["event_id"]: entry_event}
        now = alert_now(provided_now)
        if entry_review is None:
            for event in candidates.values():
                observed = alert_now(datetime.fromisoformat(event["observed_at"]))
                if (observed.date() != now.date()
                        or not 0 <= (now - observed).total_seconds() <= 300):
                    raise ValueError("alert observation expired; scan again before sending")
        decisions = {key: (_channel_decision(event, channel, ledger, now)
                           if is_current(event) else "stale")
                     for key, event in candidates.items()}
        if entry_review is not None:
            now = alert_now(provided_now)
            _entry_event(entry_review, now)
        chosen = [key for key, decision in decisions.items() if decision == "send"]
        pending_attempts = {}
        for key, decision in decisions.items():
            if decision == "reconcile":
                entry = ledger.get(key + "|" + channel)
                if isinstance(entry, dict) and isinstance(entry.get("attempt_id"), str):
                    pending_attempts[key] = entry["attempt_id"]
        if not chosen:
            return {"status": "not_reserved", "decisions": decisions,
                    "pending_attempts": pending_attempts}
        attempt_id = "delivery." + uuid4().hex
        previous_unknown = {}
        commit_clock = alert_now(provided_now)
        for key in chosen:
            ledger_key = key + "|" + channel
            prior = ledger.get(ledger_key)
            if entry_review is None:
                observed = alert_now(datetime.fromisoformat(candidates[key]["observed_at"]))
                if (observed.date() != commit_clock.date()
                        or not 0 <= (commit_clock - observed).total_seconds() <= 300):
                    raise ValueError("alert observation expired; scan again before sending")
                if isinstance(prior, dict) and prior.get("delivery_status") == "unknown":
                    if not _ordinary_rollover(candidates[key], prior, commit_clock):
                        return {"status": "blocked", "reason": "rollover_evidence_expired"}
                    archive = _archive_key(key, channel, prior["attempt_id"])
                    if archive in ledger:
                        return {"status": "blocked", "reason": "rollover_receipt_conflict"}
                    ledger[archive] = prior
                    previous_unknown[key] = prior["attempt_id"]
            ledger[ledger_key] = {
                "event": candidates[key], "attempt_id": attempt_id,
                "delivery_status": "sending", "reserved_at": commit_clock.isoformat()}
        write_alert_cooldowns(ledger)
        guidance_items = []
        best_info = None
        for key in chosen:
            candidate = candidates[key]
            info = classify_signal_nature(candidate)
            if best_info is None or info["priority"] < best_info["priority"]:
                best_info = info
            guidance_items.append({
                "event_id": key,
                "symbol": candidate["symbol"],
                "kind": candidate["kind"],
                "signal_nature": info["signal_nature"],
                "signal_header": info["signal_header"],
                "signal_note": info["signal_note"],
            })
        return {"status": "reserved", "attempt_id": attempt_id, "channel": channel,
                "event_ids": chosen, "decisions": decisions,
                "pending_attempts": pending_attempts,
                "recommended_first_line": best_info["signal_header"],
                "signal_guidance": guidance_items,
                **({"archived_unknown_attempts": previous_unknown}
                   if previous_unknown else {})}


def acknowledge_delivery(channel, attempt_id, outcome, *, is_current, now=None):
    """Record the result of exactly one reserved send; replay cannot extend cooldown."""
    from filelock import FileLock

    if (channel not in CHANNELS or not isinstance(attempt_id, str)
            or outcome not in ("delivered", "failed", "unknown")):
        raise ValueError("invalid delivery acknowledgment")
    now = alert_now(now)
    with FileLock(str(ALERT_COOLDOWNS_PATH) + ".lock", timeout=5):
        ledger, warning = read_alert_cooldowns()
        if warning:
            return {"status": "blocked", "reason": "delivery_state_unreadable"}
        matches = {key: entry for key, entry in ledger.items()
                   if key.startswith("alert.v2.") and key.endswith("|" + channel)
                   and isinstance(entry, dict) and entry.get("attempt_id") == attempt_id}
        if not matches:
            return {"status": "attempt_not_found", "retry_send": False}
        previous = {entry.get("delivery_status") for entry in matches.values()}
        if previous == {outcome}:
            return {"status": "already_recorded", "event_count": len(matches)}
        if not previous <= {"sending", "unknown"}:
            return {"status": "outcome_conflict", "retry_send": False}
        from gl_index_basis import _stamp
        current = 0
        historical_moves = {}
        for ledger_key, entry in matches.items():
            event = entry["event"]
            archived = ledger_key.startswith("alert.v2.history.")
            ordinary = event.get("domain") in ("position", "watchlist")
            historical = False
            if ordinary:
                reserved = _stamp(entry.get("reserved_at"))
                if reserved is None or reserved > now:
                    return {"status": "blocked",
                            "reason": "invalid_original_reservation_clock",
                            "retry_send": False}
                historical = reserved.date() < now.date()
            valid = not archived and not historical and is_current(event)
            entry.update(delivery_status=outcome, acknowledged_at=now.isoformat(),
                         scope_current_at_ack=valid)
            if outcome == "delivered" and valid:
                entry.update(sent_at=now.isoformat(), last_price=event.get("price"))
                current += 1
            elif historical and not archived and outcome in ("delivered", "failed"):
                event_id = event.get("event_id")
                if (not isinstance(event_id, str)
                        or ledger_key != event_id + "|" + channel):
                    return {"status": "blocked",
                            "reason": "historical_event_identity_mismatch",
                            "retry_send": False}
                archive = _archive_key(event_id, channel, attempt_id)
                if archive in ledger or archive in historical_moves.values():
                    return {"status": "blocked",
                            "reason": "historical_receipt_conflict",
                            "retry_send": False}
                historical_moves[ledger_key] = archive
        for original_key, archive_key in historical_moves.items():
            ledger[archive_key] = ledger.pop(original_key)
        write_alert_cooldowns(ledger)
        return {"status": "recorded", "event_count": len(matches),
                "cooldowns_started": current}


def register_ack(domain, symbol, anomaly_type="", price=None, now=None):
    """Compatibility registration; never overwrite an unreadable ledger."""
    import math
    from filelock import FileLock

    now = now or datetime.now()
    key = "%s|%s|%s" % (domain, symbol, anomaly_type)
    entry = {"sent_at": now.isoformat(timespec="seconds"),
             "session": cooldown_session(now), "anomaly_type": anomaly_type}
    try:
        p = float(price) if price is not None and not isinstance(price, bool) else None
        if p is not None and math.isfinite(p) and p > 0:
            entry["last_price"] = p
    except (TypeError, ValueError, OverflowError):
        pass
    with FileLock(str(ALERT_COOLDOWNS_PATH) + ".lock", timeout=5):
        ledger, warning = read_alert_cooldowns()
        if warning:
            raise ValueError("delivery state unreadable; original preserved")
        ledger[key] = entry
        write_alert_cooldowns(ledger)
    return key


def invalidate_symbol_cooldowns(symbol, domain=None):
    """Invalidate legacy keys only; v2 receipts remain bound to their scope."""
    from filelock import FileLock, Timeout

    prefixes = ("position|%s|" % symbol,)
    if domain != "position":
        prefixes += ("watchlist|%s|" % symbol,)
    try:
        with FileLock(str(ALERT_COOLDOWNS_PATH) + ".lock", timeout=5):
            ledger, warning = read_alert_cooldowns()
            if warning:
                return -1
            removed = [key for key in ledger if key.startswith(prefixes)]
            for key in removed:
                del ledger[key]
            if removed:
                write_alert_cooldowns(ledger)
            return len(removed)
    except (Timeout, OSError, ValueError):
        return -1
