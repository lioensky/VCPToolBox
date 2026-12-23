"""One-call sell-check orchestration. Dependencies are injected and bounded.

The market adapter accepts (symbol, snapshot, deadline=...) and returns
already-fetched evidence. It must enforce its own IO deadlines. The event
runner must enforce deadlines and reap children; a future timeout alone
does not stop a subprocess.
"""
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from datetime import datetime
from time import monotonic, time

import sell_event_cache
from sell_checker import evaluate_market_snapshot, read_sell_snapshot
from sell_event_evidence import inspect_search_reply
from sell_event_search import public_requests, search_event_leads
from sell_market_evidence import CHINA, continuous_recheck_window


def _now():
    return datetime.now(CHINA)


def _same_basis(before, after):
    # Also detect changes within the same position cycle (partial fills,
    # manual risk changes, or new trigger records).
    return after.get("status") == "ok" and all(
        before.get(key) == after.get(key)
        for key in ("position", "exit_plan", "executions", "trade_source_status",
                    "trigger_evidence")
    )


def _event_check(symbol, company, runner, cache_root, force_refresh, *,
                 deadline, clock):
    try:
        key = sell_event_cache.scope_key(symbol, public_requests(symbol, company))
    except ValueError:
        return {"status": "unverified", "reason": "public_company_identity_unavailable"}
    if cache_root is not None:
        hit = sell_event_cache.load(cache_root, key, force_refresh=force_refresh)
        if hit is not None and clock() < deadline:
            return hit
    if runner is None:
        return {"status": "unverified", "reason": "search_runner_not_configured"}
    result = search_event_leads(
        symbol, company, run=runner,
        inspect=lambda provider, text, *, deadline: inspect_search_reply(
            provider, text, deadline=deadline, clock=clock),
        deadline=deadline, primary_seconds=180, backup_reserve_seconds=30,
        clock=clock,
    )
    fetched_at = time()
    if cache_root is not None and clock() < deadline:
        sell_event_cache.save(cache_root, key, result, fetched_at_epoch=fetched_at)
    return dict(result, cache="miss", fetched_at_epoch=fetched_at)


def _take(future, deadline, clock, default):
    try:
        remaining = deadline - clock()
        if remaining <= 0 and not future.done():
            return default
        return future.result(timeout=max(0, remaining))
    except TimeoutError:
        return default
    except Exception:
        return dict(default, reason="evidence_adapter_failed")


def check_sell(root, lock, *, domain, symbol, market, fee_fn=None,
               runner=None, cache_root=None, fast=False, force_refresh=False,
               now=_now, clock=monotonic, event_collector=None,
               request_deadline=None, review=None, require_close=False):
    """Read plans and ledgers without writes; optionally cache public leads.

    event_collector is a trusted internal dependency, never a tool argument.
    It must obey the supplied monotonic deadline and return research leads,
    not trading decisions. request_deadline may only shorten this check.
    """
    if type(fast) is not bool or type(force_refresh) is not bool or (fast and force_refresh):
        return {"status": "error", "reason": "invalid_check_mode"}
    started = clock()
    deadline = started + (15 if fast else 240)
    if request_deadline is not None:
        from math import isfinite

        if type(request_deadline) not in (int, float) or not isfinite(request_deadline):
            return {"status": "error", "reason": "invalid_request_deadline"}
        deadline = min(deadline, request_deadline)
    evidence_deadline = deadline - 5
    # Reserve time for a second quote only when a full check starts in-session.
    if not fast:
        from sell_market_evidence import CONTINUOUS

        started_at = now().astimezone(CHINA)
        if any(begin <= started_at.time() < end for begin, end in CONTINUOUS):
            refresh_reserve = min(20, max(5, (deadline - started) * 0.25))
            evidence_deadline = deadline - refresh_reserve
    if clock() >= evidence_deadline:
        return {"status": "unavailable", "reason": "no_evidence_budget"}
    snapshot = read_sell_snapshot(root, lock, domain=domain, symbol=symbol, as_of=now())
    if snapshot.get("status") != "ok":
        return snapshot

    review_enabled = not fast and review is not None
    review_result = {"status": "not_requested" if fast else "unavailable",
                     "reason": "fast_price_only" if fast else "review_not_configured"}
    def collect_market():
        market_basis = dict(snapshot, include_sell_limit=not fast)
        if require_close:
            market_basis["require_official_close"] = True
        data = market(symbol, market_basis,
                      deadline=evidence_deadline)
        return {"data": data, "received_at": now()}

    pool = ThreadPoolExecutor(max_workers=1 if fast else 3 if review_enabled else 2)
    try:
        market_future = pool.submit(collect_market)
        if review_enabled:
            review_future = pool.submit(review, symbol, snapshot, deadline=evidence_deadline)
        if fast:
            events = {"status": "not_requested", "reason": "fast_no_event_search"}
        else:
            company = snapshot["position"].get("name")
            if event_collector is None:
                event_future = pool.submit(
                    _event_check, symbol, company, runner, cache_root, force_refresh,
                    deadline=evidence_deadline, clock=clock,
                )
            else:
                event_future = pool.submit(
                    event_collector, symbol, company, force_refresh=force_refresh,
                    deadline=evidence_deadline,
                )
            events = _take(event_future, evidence_deadline, clock,
                           {"status": "unverified", "reason": "event_deadline_exhausted"})
            if (not isinstance(events, dict) or events.get("status") not in
                    ("leads", "no_relevant_leads", "unverified")):
                events = {"status": "unverified", "reason": "invalid_event_result"}
        market_result = _take(market_future, evidence_deadline, clock, {})
        evidence = market_result.get("data")
        market_received_at = market_result.get("received_at")
        if not isinstance(evidence, dict):
            evidence = {"status": "unavailable",
                        "reason": market_result.get("reason", "market_evidence_unavailable")}
        if review_enabled:
            review_result = _take(review_future, evidence_deadline, clock,
                                  {"status": "unavailable", "reason": "review_deadline_exhausted"})
    finally:
        # Production adapters must honor their own deadlines; shutdown does
        # not cancel running work. Verify this in the process-level tests.
        pool.shutdown(wait=False, cancel_futures=True)

    evidence = evidence if isinstance(evidence, dict) else {}
    checked_at = now()
    initial_result = evaluate_market_snapshot(
        snapshot, evidence.get("quote"), evidence.get("calendar"), as_of=checked_at,
        close=evidence.get("close"),
    )
    quote_refresh_status = "not_needed"
    initial_signal = initial_result["strategy_signal"]
    if market_received_at is not None:
        first_observation = evaluate_market_snapshot(
            snapshot, evidence.get("quote"), evidence.get("calendar"),
            as_of=market_received_at, close=evidence.get("close"),
        )
        if first_observation["strategy_signal"]["hard_trigger_confirmed"]:
            initial_signal = first_observation["strategy_signal"]
    if not fast and clock() < deadline - 7:
        calendar = evidence.get("calendar")
        window = continuous_recheck_window(calendar, as_of=checked_at)
        if window["status"] == "in_window" and initial_result["execution"]["reference_price"] is None:
            quote_refresh_status = "unavailable"
            try:
                refreshed = market(symbol, snapshot, deadline=deadline - 4)
            except Exception:
                refreshed = None
            if isinstance(refreshed, dict) and isinstance(refreshed.get("quote"), dict):
                quote = dict(refreshed["quote"])
                previous = evidence.get("quote") or {}
                limit = previous.get("sell_limit_evidence")
                stamp = quote.get("时间戳")
                if (isinstance(limit, dict) and isinstance(stamp, str)
                        and limit.get("trade_date") == stamp[:10]):
                    quote.setdefault("sell_limit_evidence", limit)
                evidence = dict(evidence, quote=quote)
                if refreshed.get("calendar", {}).get("status") == "ok":
                    evidence["calendar"] = refreshed["calendar"]
                quote_refresh_status = "received"

    if clock() >= deadline - 2:
        return {"status": "unavailable", "reason": "no_final_snapshot_budget"}
    current = read_sell_snapshot(root, lock, domain=domain, symbol=symbol, as_of=now())
    if not _same_basis(snapshot, current):
        return {"status": "blocked", "reason": "position_or_plan_changed",
                "snapshot_status": current.get("status")}
    result = evaluate_market_snapshot(
        current, evidence.get("quote"), evidence.get("calendar"), as_of=now(),
        close=evidence.get("close"), fee_fn=fee_fn,
    )
    if initial_signal["hard_trigger_confirmed"]:
        signal = result["strategy_signal"]
        signal.update(
            status="triggered", hard_trigger_confirmed=True,
            trigger_observed_at=initial_signal["trigger_observed_at"],
            trigger_observed_price=initial_signal["trigger_observed_price"],
            trigger_observation_kind=initial_signal["trigger_observation_kind"],
            trigger_source=initial_signal["trigger_source"],
        )
    if quote_refresh_status == "received":
        quote_refresh_status = ("usable" if result["execution"]["reference_price"] is not None
                                else "unverified")
    result["execution"]["quote_refresh_status"] = quote_refresh_status
    result["market_acquisition"] = {
        "status": evidence.get("status", "unavailable"),
        "reason": evidence.get("reason"),
    }
    if require_close:
        closing = evidence.get("close")
        result["closing_evidence"] = (closing if isinstance(closing, dict)
                                      else {"status": "unknown", "reason": "official_close_missing"})
    result["events"] = events
    if snapshot.get("portfolio_positions") != current.get("portfolio_positions"):
        review_result = {"status": "unavailable", "reason": "portfolio_changed_during_check"}
    result["review_evidence"] = review_result
    restrictions = result["execution"]["restrictions"]
    restrictions["t_plus_1_status"] = restrictions["t_plus_1"]["status"]
    suspension = (review_result.get("groups") or {}).get("suspension_evidence")
    if (isinstance(suspension, dict)
            and suspension.get("trade_date") == result["as_of"][:10]):
        restrictions["suspension_evidence"] = suspension
    result["target_crowding_review"] = _build_target_crowding_review(result, review_result)
    result["mode"] = "fast" if fast else "full"
    return result


_TARGET_CROWDING_PROVENANCE = (
    "华泰金工行业/量价拥挤度防线 + Han, Zhou & Zhu (2016, JFE, Taming Momentum Crashes) + "
    "LeBeau Chandelier Exit + 本机A股R2回测(n=1721): 固定2R垫底(-4.19%), "
    "1.5R减半/拥挤度复核+余仓保本吊灯(-2.87%/-2.91%, 胜率30.5%)同时跑赢纯固定目标与纯吊灯"
)


def _build_target_crowding_review(result, review_result):
    """#43 到价拥挤度复核（纯只读派生，不改变既有字段契约）。"""
    out = {
        "status": "insufficient_data",
        "recommendation": None,
        "metrics": {},
        "provenance": _TARGET_CROWDING_PROVENANCE,
    }
    ref_px = (result.get("execution") or {}).get("reference_price")
    price_source = "intraday_bid"
    if not (isinstance(ref_px, (int, float)) and ref_px > 0):
        ce = result.get("closing_evidence") or {}
        if isinstance(ce, dict) and isinstance(ce.get("close"), (int, float)) and ce["close"] > 0:
            ref_px = ce["close"]
            price_source = "official_close"
    groups_pre = (review_result.get("groups") or {}) if isinstance(review_result, dict) else {}
    if not (isinstance(ref_px, (int, float)) and ref_px > 0):
        pv_pre = groups_pre.get("recent_price_volume") if isinstance(groups_pre, dict) else None
        if isinstance(pv_pre, dict):
            for k in ("bars", "items", "rows", "recent"):
                rows_pre = pv_pre.get(k)
                if isinstance(rows_pre, list) and rows_pre and isinstance(rows_pre[-1], dict):
                    c_last = rows_pre[-1].get("close")
                    if isinstance(c_last, (int, float)) and c_last > 0:
                        ref_px = c_last
                        price_source = "latest_daily_close"
                        break
    pos = result.get("position") or {}
    plan = (result.get("exit_plan") or {}).get("plan") or {}
    target_px = plan.get("target") or pos.get("target")
    if not (isinstance(ref_px, (int, float)) and ref_px > 0
            and isinstance(target_px, (int, float)) and target_px > 0):
        return out

    dist_pct = round((ref_px / target_px - 1.0) * 100.0, 2)
    out["metrics"]["reference_price"] = round(float(ref_px), 3)
    out["metrics"]["price_source"] = price_source
    out["metrics"]["target_price"] = round(float(target_px), 3)
    out["metrics"]["distance_to_target_pct"] = dist_pct

    # 未接近目标区（距目标超过 3%）
    if dist_pct < -3.0:
        out["status"] = "below_target"
        out["recommendation"] = "尚未进入目标复核区(距目标>3%)，继续按有效止损/吊灯持有观察"
        return out

    groups = (review_result.get("groups") or {}) if isinstance(review_result, dict) else {}
    pv = groups.get("recent_price_volume") if isinstance(groups, dict) else None
    bars = None
    if isinstance(pv, dict):
        for k in ("bars", "items", "rows", "recent"):
            if isinstance(pv.get(k), list) and len(pv[k]) >= 3:
                bars = pv[k]
                break
    fr = groups.get("fundamental_review") if isinstance(groups, dict) else None
    fr_details = fr.get("details") if isinstance(fr, dict) else None
    fr_rsi6 = fr_details.get("RSI6") if isinstance(fr_details, dict) else None
    if not bars:
        out["status"] = "near_target_unverified"
        out["recommendation"] = "已进入目标复核区，但缺近期量价明细；请人工核对RSI与量价拥挤度后再定减半或移线"
        return out

    closes = [b.get("close") for b in bars if isinstance(b, dict) and isinstance(b.get("close"), (int, float))]
    vols = [b.get("vol") for b in bars if isinstance(b, dict) and isinstance(b.get("vol"), (int, float))]
    latest = bars[-1]
    pre_close = closes[-2] if len(closes) >= 2 else None
    amp_pct = None
    if pre_close and pre_close > 0 and isinstance(latest.get("high"), (int, float)) and isinstance(latest.get("low"), (int, float)):
        amp_pct = round((latest["high"] - latest["low"]) / pre_close * 100.0, 2)
    vol_ratio = None
    if len(vols) >= 3 and sum(vols) > 0:
        avg_v = sum(vols) / len(vols)
        if avg_v > 0 and isinstance(latest.get("vol"), (int, float)):
            vol_ratio = round(latest["vol"] / avg_v, 2)
    rsi6 = round(float(fr_rsi6), 1) if isinstance(fr_rsi6, (int, float)) else None
    if rsi6 is None and len(closes) >= 7:
        from gl_rsi import calc_rsi_wilder
        _calc = calc_rsi_wilder(closes, period=6)
        rsi6 = round(_calc, 1) if _calc is not None else None

    out["metrics"].update({"rsi6": rsi6, "amplitude_pct": amp_pct, "vol_ratio": vol_ratio})
    if rsi6 is None or (amp_pct is None and vol_ratio is None):
        out["status"] = "near_target_unverified"
        out["recommendation"] = "已进入目标复核区，但缺RSI6或量价振幅/量比证据；无法确认温和或拥挤，请人工核对后再定减半或移线"
        return out
    high_amp_or_vol = (
        (amp_pct is not None and amp_pct > 5.0)
        or (vol_ratio is not None and vol_ratio > 1.5)
    )
    crowded = (rsi6 >= 70.0) and high_amp_or_vol
    if crowded:
        out["status"] = "crowded_trim_half"
        out["recommendation"] = "已入目标区且出现量价拥挤(RSI6>=70叠加高振幅/放量)，建议分批减半落袋并将余仓止损上移至保本/吊灯线"
    elif high_amp_or_vol:
        out["status"] = "near_target_mixed"
        out["recommendation"] = "已入目标区且出现高振幅或放量(但RSI6未达70拥挤门槛)，不属低振幅温和推升；请结合资金流与盘面结构复核减仓或移线"
    else:
        out["status"] = "calm_trail_hold"
        out["recommendation"] = "已入目标区但属低振幅温和推升(未见明显拥挤衰竭)，建议不急于机械清仓，优先上移吊灯线让利润继续奔跑"
    return out