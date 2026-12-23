"""Structured entry recommendations over the existing judgment ledger.

No storage, market access, orders or notification delivery.
valid_on is an explicit intended session date supplied by the caller;
the intraday task must independently confirm that the exchange is open.
Historical unstructured judgments never become executable recommendations.
"""
import math
import re
from datetime import date, datetime, timedelta, timezone

_CHINA = timezone(timedelta(hours=8))
_TIERS = frozenset({"research_only", "conditional", "formal", "withdrawn"})
_SCOPES = frozenset({"research_only", "screened_candidate", "not_eligible"})
_ENTRY_MODES = frozenset({"trend", "mean_reversion", "quality_mispriced", "event_catalyst"})
_KEYS = frozenset({
    "tier", "valid_on", "screening_scope", "entry_low", "entry_high",
    "conditions", "previous_id", "change_reason", "entry_mode",
})
_SYMBOL = re.compile(r"[0-9]{6}")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")


def _day(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("invalid recommendation date")
    return value


def _text(value, limit):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError("invalid recommendation text")
    return value.strip()


def _positive(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def normalize_recommendation(raw, *, domain, plan):
    """Validate declarations; screening evidence is not authenticated here."""
    if not isinstance(raw, dict) or set(raw) - _KEYS or domain != "real":
        raise ValueError("invalid recommendation fields or domain")
    tier = raw.get("tier")
    scope = raw.get("screening_scope")
    if tier not in _TIERS or scope not in _SCOPES:
        raise ValueError("invalid recommendation tier or scope")
    result = {
        "valid_on": _day(raw.get("valid_on")),
        "tier": tier,
        "screening_scope": scope,
        "conditions": _text(raw.get("conditions"), 1000),
    }
    if tier in ("formal", "conditional"):
        if scope != "screened_candidate":
            raise ValueError("research-only or rejected screening cannot become an entry")
        low, high = raw.get("entry_low"), raw.get("entry_high")
        stop, target = plan.get("stop_loss"), plan.get("target")
        if (not all(_positive(v) for v in (low, high, stop, target))
                or not stop < low <= high < target):
            raise ValueError("invalid stop, entry range or target")
        anchor = plan.get("planned_entry")
        if anchor is not None and (not _positive(anchor) or not low <= anchor <= high):
            raise ValueError("entry reference outside recommendation range")
        result.update(entry_low=low, entry_high=high)
    elif raw.get("entry_low") is not None or raw.get("entry_high") is not None:
        raise ValueError("research or withdrawn records cannot carry active entry ranges")
    previous = raw.get("previous_id")
    if previous is not None:
        if not isinstance(previous, str) or not _ID.fullmatch(previous):
            raise ValueError("invalid previous recommendation ID")
        result.update(previous_id=previous,
                      change_reason=_text(raw.get("change_reason"), 1000))
    elif raw.get("change_reason") is not None or tier == "withdrawn":
        raise ValueError("recommendation revision requires an explicit parent")
    entry_mode = raw.get("entry_mode")
    if entry_mode is not None:
        if entry_mode not in _ENTRY_MODES:
            raise ValueError("invalid recommendation entry_mode")
        result["entry_mode"] = entry_mode
    return result


def collect_recommendations(rows, valid_on):
    """Resolve append-ordered revisions, rejecting ambiguous histories."""
    valid_on = _day(valid_on)
    latest = {}
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("invalid judgment row")
        if "recommendation" not in row:
            continue
        raw = row["recommendation"]
        if not isinstance(raw, dict):
            raise ValueError("invalid stored recommendation")
        if _day(raw.get("valid_on")) != valid_on:
            continue
        if row.get("domain") != "real" or row.get("source") != "plugin-direct":
            raise ValueError("invalid recommendation source")
        sym = row.get("symbol")
        jid = row.get("judgment_id")
        if (not isinstance(sym, str) or not _SYMBOL.fullmatch(sym)
                or not isinstance(jid, str) or not _ID.fullmatch(jid)
                or jid in seen):
            raise ValueError("invalid or duplicate recommendation identity")
        seen.add(jid)
        rec = normalize_recommendation(raw, domain="real", plan=row)
        registered = datetime.fromisoformat(row["timestamp"])
        if registered.utcoffset() is None:
            raise ValueError("unverified recommendation timestamp")
        if registered.astimezone(_CHINA).date().isoformat() > valid_on:
            raise ValueError("recommendation was registered after its intended day")
        prior = latest.get(sym)
        prior_id = prior["judgment_id"] if prior else None
        if rec.get("previous_id") != prior_id:
            raise ValueError("ambiguous or stale recommendation revision")
        if prior and registered < datetime.fromisoformat(prior["timestamp"]):
            raise ValueError("recommendation revision time reversed")
        latest[sym] = row
    return latest


def validate_new_recommendation(existing, row, *, today):
    rec = row["recommendation"]
    valid_on = rec["valid_on"]
    if valid_on < _day(today):
        raise ValueError("cannot backdate an active recommendation")
    if "corrects" in row:
        raise ValueError("forecast corrections and recommendation revisions are separate")
    collect_recommendations([*existing, row], valid_on)


def entry_view(rows, *, valid_on, positions, trades):
    """Entry watchlist only. It never declares a trade advisable or executed."""
    latest = collect_recommendations(rows, valid_on)
    if not isinstance(positions, list) or not isinstance(trades, list):
        raise ValueError("holding and execution coverage required")
    held = set()
    traded = set()
    for p in positions:
        if (not isinstance(p, dict) or p.get("status") not in ("active", "closed")
                or not isinstance(p.get("symbol"), str)):
            raise ValueError("position coverage unknown")
        if p["status"] == "active":
            if (not _SYMBOL.fullmatch(p["symbol"])
                    or type(p.get("shares")) is not int or p["shares"] <= 0):
                raise ValueError("active holding not verified")
            held.add(p["symbol"])
    for trade in trades:
        if not isinstance(trade, dict):
            raise ValueError("invalid trade record")
        if trade.get("action") not in ("buy", "sell"):
            continue
        trade_day = _day(trade.get("date"))
        if trade_day == valid_on:
            sym = trade.get("symbol")
            if not isinstance(sym, str) or not _SYMBOL.fullmatch(sym):
                raise ValueError("trade symbol unknown")
            traded.add(sym)
    result = []
    for sym, row in sorted(latest.items()):
        rec = row["recommendation"]
        tier = rec["tier"]
        if tier == "withdrawn":
            status = "withdrawn"
        elif sym in held:
            status = "already_held"
        elif sym in traded:
            status = "traded_this_session"
        elif tier == "research_only":
            status = "research_only"
        elif tier == "conditional":
            status = "review_conditions"
        else:
            status = "review_entry"
        result.append({
            "symbol": sym,
            "judgment_id": row["judgment_id"],
            "timestamp": row["timestamp"],
            "domain": "real",
            "recommendation": dict(rec),
            "status": status,
            "watch_eligible": status in ("review_conditions", "review_entry"),
            "planned_entry": row.get("planned_entry"),
            "stop_loss": row.get("stop_loss"),
            "target": row.get("target"),
            "thesis": row.get("thesis"),
            "invalidation": row.get("invalidation"),
            "framework_hash": row.get("framework_hash"),
        })
    return result

def entry_link_candidate(rows, *, symbol, trade_date, price, executed_at=None):
    """Return a possible recommendation reference, never causal attribution."""
    day = _day(trade_date)
    if not isinstance(symbol, str) or not _SYMBOL.fullmatch(symbol):
        raise ValueError("invalid fill symbol")
    if not _positive(price):
        raise ValueError("invalid fill price")
    rows = list(rows)
    if executed_at is not None:
        stamp = datetime.fromisoformat(executed_at)
        if (stamp.utcoffset() is None
                or stamp.astimezone(_CHINA).date().isoformat() != day):
            raise ValueError("invalid execution time")
        eligible = []
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid stored judgment")
            if "recommendation" not in row or row.get("symbol") != symbol:
                continue
            rec = row["recommendation"]
            if not isinstance(rec, dict):
                raise ValueError("invalid recommendation record")
            if rec.get("valid_on") != day:
                continue
            recorded = datetime.fromisoformat(row["timestamp"])
            if recorded.utcoffset() is None:
                raise ValueError("unverified judgment timestamp")
            if recorded < stamp:
                eligible.append(row)
        selected = collect_recommendations(eligible, day).get(symbol)
        timing = "registered_before_execution"
    else:
        # Do not pick a revision without knowing which version applied.
        relevant = []
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid stored judgment")
            if "recommendation" not in row or row.get("symbol") != symbol:
                continue
            rec = row["recommendation"]
            if not isinstance(rec, dict):
                raise ValueError("invalid recommendation record")
            if rec.get("valid_on") == day:
                relevant.append(row)
        if len(relevant) != 1:
            return None
        selected = collect_recommendations(relevant, day).get(symbol)
        timing = "unverified"
    if not selected:
        return None
    rec = selected["recommendation"]
    if rec["tier"] not in ("formal", "conditional"):
        return None
    if not rec["entry_low"] <= price <= rec["entry_high"]:
        return None
    return {
        "candidate_judgment_id": selected["judgment_id"],
        "candidate_tier": rec["tier"],
        "valid_on": day,
        "timing": timing,
        "match_basis": "same_symbol_session_and_entry_range",
        "attribution": "unconfirmed",
        "conditions_verified": False,
        "scoreable_execution_link": False,
    }

def current_entry_alert(event, root, lock, *, now):
    """Read under the same reentrant DATA_LOCK held by the delivery caller.

    The daily quota identity is stable; the active version must still match.
    No execution authorization, calendar certification or market calls here.
    """
    from decision_audit import judgment_list
    if not isinstance(event, dict) or event.get("domain") != "entry":
        return False
    try:
        day = now.astimezone(_CHINA).date().isoformat()
        if event.get("scope") != [day]:
            return False
        symbol = event["symbol"]
        if not isinstance(symbol, str) or not _SYMBOL.fullmatch(symbol):
            return False
        report = judgment_list(
            root, lock, domain="real", recommendation_date=day,
            symbol=symbol, limit=2, offset=0)
        if (report.get("status") != "ok" or report.get("view") != "entry_watch"
                or report.get("valid_on") != day
                or report.get("total_matched") != 1
                or report.get("returned") != 1
                or report.get("next_offset") is not None
                or len(report.get("items", [])) != 1):
            return False
        item = report["items"][0]
        rec = item["recommendation"]
        valid_state = {
            "formal": "review_entry",
            "conditional": "review_conditions",
        }
        if (item.get("symbol") != symbol or item.get("domain") != "real"
                or item.get("watch_eligible") is not True
                or item.get("judgment_id") != event.get("judgment_id")
                or rec.get("valid_on") != day
                or rec.get("screening_scope") != "screened_candidate"
                or rec.get("tier") not in valid_state
                or item.get("status") != valid_state[rec["tier"]]):
            return False
        observed = datetime.fromisoformat(event["observed_at"])
        registered = datetime.fromisoformat(item["timestamp"])
        if (observed.utcoffset() is None or registered.utcoffset() is None
                or observed < registered or observed > now
                or observed.astimezone(_CHINA).date().isoformat() != day):
            return False
        price = event["price"]
        low, high = rec["entry_low"], rec["entry_high"]
        stop, target = item["stop_loss"], item["target"]
        return (all(_positive(x) for x in (price, low, high, stop, target))
                and stop < low <= price <= high < target)
    except (ValueError, TypeError, KeyError, IndexError, OSError, OverflowError):
        return False