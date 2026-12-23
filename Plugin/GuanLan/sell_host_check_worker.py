"""Private, one-shot pipe protocol for the candidate GuanLan host adapter.

Not a public tool command. The parent owns the full wall-clock deadline.
This worker does not authenticate or fetch external evidence.
"""
import json
import math
import re
import sys
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
from time import monotonic


_MAX_INPUT_BYTES = 65536
_PROVIDERS = ("YouSearch", "VSearch", "TavilySearch")


def _read_frame(stream):
    raw = stream.readline(_MAX_INPUT_BYTES + 1)
    if not raw or len(raw) > _MAX_INPUT_BYTES or not raw.endswith(b"\n"):
        raise ValueError("invalid pipe frame size")
    value = json.loads(raw.decode("utf-8"))
    if not isinstance(value, dict):
        raise ValueError("invalid pipe frame type")
    return value


def _send(stream, value):
    stream.write(json.dumps(value, ensure_ascii=True, allow_nan=False) + "\n")
    stream.flush()


def _unverified(reason):
    return {"status": "unverified", "reason": reason}


def _event_result(frame):
    """Accept only bounded, explicitly unverified public research leads."""
    if set(frame) != {"type", "event"} or frame["type"] != "event_result":
        return _unverified("invalid_host_event_frame")
    event = frame["event"]
    if not isinstance(event, dict):
        return _unverified("invalid_host_event_result")
    state = event.get("status")
    attempts = []
    raw_attempts = event.get("attempts")
    if isinstance(raw_attempts, list):
        for item in raw_attempts[:3]:
            if (isinstance(item, dict) and item.get("provider") in _PROVIDERS
                    and item.get("status") in (
                        "timeout", "unavailable", "error", "unverified_leads",
                        "no_relevant_leads", "leads")):
                attempts.append({"provider": item["provider"], "status": item["status"]})
    if state == "unverified":
        return dict(_unverified("host_event_unverified"), attempts=attempts)
    provider = event.get("provider")
    if provider not in _PROVIDERS:
        return _unverified("invalid_host_event_provider")
    if state == "no_relevant_leads":
        return {"status": state, "provider": provider, "attempts": attempts,
                "scope": "no_relevant_leads_in_this_search_only"}
    rows = event.get("leads")
    if state != "leads" or not isinstance(rows, list) or not 1 <= len(rows) <= 5:
        return _unverified("invalid_host_event_leads")
    leads = []
    from sell_event_evidence import _label, _public_link

    for row in rows:
        if (not isinstance(row, dict)
                or row.get("verification") != "unverified_search_lead"
                or row.get("provider", provider) != provider):
            return _unverified("invalid_host_event_lead")
        title, url, snippet = row.get("title"), row.get("url"), row.get("snippet")
        if (not isinstance(title, str) or not 1 <= len(title) <= 180
                or not isinstance(url, str) or len(url) > 2048
                or (snippet is not None
                    and (not isinstance(snippet, str) or len(snippet) > 450))):
            return _unverified("invalid_host_event_lead")
        public = _public_link(url)
        title = _label(title, 180)
        if public is None or not title:
            return _unverified("invalid_host_event_lead")
        domain, url = public
        leads.append({"title": title, "url": url, "source_domain": domain,
                      "snippet": _label(snippet, 450) if snippet else None,
                      "provider": provider, "published_at": None,
                      "verification": "unverified_search_lead"})
    result = {"status": state, "provider": provider, "attempts": attempts,
              "leads": leads, "scope": "research_leads_not_trade_signals"}
    cache = event.get("cache")
    fetched_at = event.get("fetched_at_epoch")
    age = event.get("cache_age_seconds")
    if cache in ("hit", "miss") and (
        type(fetched_at) in (int, float) and 0 < fetched_at < 253402300800
    ):
        if cache == "miss":
            result.update(cache="miss", fetched_at_epoch=fetched_at)
        elif type(age) is int and 0 <= age < 1200:
            result.update(cache="hit", cache_age_seconds=age,
                          fetched_at_epoch=fetched_at)
    return result


def collect_from_parent(input_stream, output_stream, symbol, company, *,
                        force_refresh, deadline, clock=monotonic):
    if not isinstance(company, str) or not 1 <= len(company) <= 120:
        return _unverified("public_company_identity_unavailable")
    remaining = max(0, int((deadline - clock()) * 1000))
    if remaining <= 0:
        return _unverified("event_deadline_exhausted")
    _send(output_stream, {"type": "event_request", "symbol": symbol,
                          "company": company, "force_refresh": force_refresh,
                          "remaining_ms": remaining})
    replies = Queue(maxsize=1)

    def read_once():
        try:
            replies.put(_event_result(_read_frame(input_stream)))
        except (OSError, ValueError, TypeError):
            replies.put(_unverified("host_event_reply_unavailable"))

    # Windows pipes are not selectable with select(). The parent must close
    # stdin after replying (or on cancellation), including all failure paths.
    Thread(target=read_once, daemon=True).start()
    try:
        result = replies.get(timeout=max(0, deadline - clock()))
    except Empty:
        return _unverified("event_deadline_exhausted")
    return result if clock() < deadline else _unverified("event_deadline_exhausted")


def main():
    started = monotonic()
    initial = _read_frame(sys.stdin.buffer)
    required = {"type", "symbol", "domain", "fast", "force_refresh", "remaining_ms"}
    if not required <= set(initial) <= required | {"require_close"}:
        raise ValueError("invalid initial frame")
    require_close = initial.get("require_close", False)
    if type(require_close) is not bool or (require_close and initial["fast"] is not False):
        raise ValueError("invalid closing evidence mode")
    symbol, domain = initial["symbol"], initial["domain"]
    fast, force_refresh, remaining = (
        initial["fast"], initial["force_refresh"], initial["remaining_ms"])
    if (initial["type"] != "sell_check" or not isinstance(symbol, str)
            or re.fullmatch(r"[0-9]{6}", symbol) is None
            or domain not in ("real", "paper")
            or type(fast) is not bool or type(force_refresh) is not bool
            or (fast and force_refresh)
            or type(remaining) not in (int, float) or not math.isfinite(remaining)
            or not 0 < remaining <= 240000):
        raise ValueError("invalid initial frame")

    from main import DATA_LOCK, _calc_fees
    from sell_check_service import check_sell
    import sell_market_worker

    result = check_sell(
        Path(__file__).resolve().parent, DATA_LOCK, symbol=symbol, domain=domain,
        market=sell_market_worker.fetch_market,
        review=getattr(sell_market_worker, "fetch_review", None),
        fee_fn=_calc_fees, fast=fast, require_close=require_close,
        force_refresh=force_refresh, request_deadline=started + remaining / 1000,
        event_collector=lambda symbol, company, **options: collect_from_parent(
            sys.stdin.buffer, sys.stdout, symbol, company, **options),
    )
    _send(sys.stdout, {"type": "sell_result", "result": result})


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, ImportError):
        _send(sys.stdout, {"type": "sell_result",
                           "result": {"status": "unavailable",
                                      "reason": "host_check_worker_failed"}})