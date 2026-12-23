"""Read-only paper alerts. No network, transactions, notifications or order calls."""
import json
import math
from datetime import date
from pathlib import Path

from filelock import Timeout
from ledger_recovery import RecoveryStore


def active_snapshot(root, lock):
    root = Path(root)
    try:
        with lock.acquire(timeout=0):
            journal = root / RecoveryStore.JOURNAL
            if journal.exists() or journal.is_symlink():
                return [], "recovery_pending"
            path = root / "paper_positions.json"
            if path.is_symlink():
                return [], "unsafe_positions"
            try:
                doc = json.loads(path.read_bytes())
            except FileNotFoundError:
                return [], "positions_missing"
            positions = doc["positions"]
            if not isinstance(positions, list):
                raise ValueError("positions required")
            active, seen = [], set()
            for row in positions:
                if not isinstance(row, dict) or row.get("status") not in ("active", "closed"):
                    raise ValueError("invalid paper position")
                if row["status"] == "active":
                    symbol = row.get("symbol")
                    if (not isinstance(symbol, str) or len(symbol) != 6
                            or not symbol.isascii() or not symbol.isdigit() or symbol in seen):
                        raise ValueError("invalid or duplicate active symbol")
                    seen.add(symbol)
                    active.append(row)
            return active, "ok"
    except Timeout:
        return [], "ledger_busy"
    except (OSError, ValueError, KeyError, TypeError):
        return [], "positions_unreadable"


def evaluate(positions, state, quotes, today, *, now=None):
    """Observe only fresh quotes. Never infer execution or clear pending actions."""
    from gl_index_basis import _clock, _fresh, _stamp, MAX_AGE
    clock = _clock(now)
    alerts, unknown, missing_stamp = [], [], []
    unverified = []
    verified_count = 0
    def positive(value):
        if value is None or isinstance(value, bool) or type(value).__name__ == "bool_":
            return None
        try:
            number = float(value)
            return number if math.isfinite(number) and number > 0 else None
        except (TypeError, ValueError, OverflowError):
            return None
    for pos in positions:
        symbol = pos["symbol"]
        quote = quotes.get(symbol) or {}
        price = positive(quote.get("最新价"))
        stamp = quote.get("时间戳")
        stamp = stamp.strip() if isinstance(stamp, str) and stamp.strip() else None
        if stamp is None:
            missing_stamp.append(symbol)
        observed = _stamp(stamp, local_source=True)
        time_ok = (today == clock.date().isoformat()
                   and _fresh(observed, clock))
        identity_ok = quote.get("代码", symbol) == symbol
        usable = time_ok and identity_ok and price is not None
        if not usable:
            unverified.append(symbol)
            price = None
        else:
            verified_count += 1
        stop, target = positive(pos.get("stop_loss")), positive(pos.get("target"))
        trail = positive(pos.get("atr_stop_loss"))
        tags = []
        if price is None or stop is None or target is None or (
                pos.get("atr_stop_loss") is not None and trail is None):
            unknown.append(symbol)
            tags.append("监控数据不足")
        if price is not None:
            if stop is not None and price <= stop:
                tags.append("触发止损")
            if trail is not None and trail != stop and price <= trail:
                tags.append("触发移动止损")
            if target is not None and price >= target:
                tags.append("触发目标")
        if pos.get("pending_action"):
            tags.append("已有顺延待处理")
        elif (("触发止损" in tags or "触发移动止损" in tags)
              and pos.get("entry_date") == today):
            tags.append("T+1当日不可卖")
        if tags:
            alerts.append({"domain": "paper", "code": symbol, "position_id": pos.get("position_id"),
                           "group": pos.get("group"), "price": price, "stop_loss": stop,
                           "atr_stop_loss": trail, "target": target, "anomaly_types": tags,
                           "quote_timestamp": stamp,
                           "quote_source": quote.get("source"),
                           "quote_time_verified": time_ok,
                           "price_observation_usable": usable,
                           "freshness_verified": False,
                           "observation_only": True})
    return {"paper_anomalies": alerts, "paper_monitor": {
        "ledger_status": state, "active_count": len(positions) if state == "ok" else None,
        "unknown_symbols": unknown, "source_timestamp_missing": missing_stamp,
        "unverified_quote_symbols": sorted(set(unverified)),
        "price_observation_max_age_seconds": MAX_AGE,
        "verified_quote_count": verified_count,
        "quote_coverage_complete": state == "ok" and not unverified,
        "freshness_verified": False,
        "note": "仅新鲜报价参与模拟风险观察；缺价、过期、未来或错期不判触线。已有顺延保留。非交易日认证或成交凭证，不登记顺延、不发送通知。"}}
