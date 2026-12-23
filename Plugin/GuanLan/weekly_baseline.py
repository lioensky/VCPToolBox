"""Weekly ctrl_b draw: rank by free-float market cap, not by expected return."""
from collections import Counter
from datetime import date
from hashlib import sha256
import json
import math
import re


def draw(universe, profiles, excluded, *, sample_day, source_day):
    """Return deterministic inspection order. Live eligibility and budget are separate."""
    if type(sample_day) is not date or type(source_day) is not date or source_day >= sample_day:
        raise ValueError("prior completed session required")
    if not isinstance(profiles, dict) or not isinstance(universe, list) or not universe:
        raise ValueError("full universe and listed profiles required")
    if not isinstance(excluded, (set, frozenset)) or any(
            not isinstance(s, str) or not re.fullmatch(r"[0-9]{6}", s) for s in excluded):
        raise ValueError("explicit group exclusions required")
    year, week, _ = sample_day.isocalendar()
    seed = f"{year:04d}{week:02d}"
    seen, eligible, counts = set(), [], Counter()
    for row in universe:
        code = row.get("ts_code") if isinstance(row, dict) else None
        if not isinstance(code, str) or not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", code):
            raise ValueError("invalid source symbol")
        sym, market = code.split(".")
        if sym in seen:
            raise ValueError("duplicate source symbol")
        seen.add(sym)
        if market == "BJ" or sym.startswith(("4", "8", "92")):
            counts["beijing"] += 1
            continue
        if sym in excluded:
            counts["already_held_or_selected"] += 1
            continue
        profile = profiles.get(code)
        name = profile.get("name") if isinstance(profile, dict) else None
        if not isinstance(name, str) or not name.strip():
            counts["profile_unknown"] += 1
            continue
        name = name.strip().upper()
        if (name.startswith(("ST", "*ST", "SST", "S*ST", "退"))
                or name.endswith("退") or "退市" in name):
            counts["special_treatment_or_delisting"] += 1
            continue
        listing = profile.get("list_date")
        try:
            if not isinstance(listing, str) or not re.fullmatch(r"[0-9]{8}", listing):
                raise ValueError()
            listed = date(int(listing[:4]), int(listing[4:6]), int(listing[6:]))
        except ValueError:
            counts["listing_date_unknown"] += 1
            continue
        if (sample_day - listed).days < 180:
            counts["listing_under_180_days"] += 1
            continue
        cap = row.get("circ_mv")
        if type(cap) not in (int, float) or not math.isfinite(cap) or cap <= 0:
            counts["float_cap_unknown"] += 1
            continue
        eligible.append((cap, sym))
    eligible.sort()
    fingerprint = sha256(json.dumps(eligible, separators=(",", ":"),
                                    allow_nan=False).encode()).hexdigest()
    strata = []
    for i, label in enumerate(("small", "mid", "large")):
        bucket = eligible[len(eligible)*i//3:len(eligible)*(i+1)//3]
        ranked = sorted((sym for _, sym in bucket), key=lambda sym: (
            sha256(f"{seed}:{label}:{sym}".encode("ascii")).digest(), sym))
        strata.append({"stratum": label, "eligible": len(bucket),
                       "draw_order": ranked[:2]})
    return {"seed": seed, "source_day": source_day.isoformat(),
            "sample_day": sample_day.isoformat(), "universe_count": len(seen),
            "eligible_before_live_checks": len(eligible), "excluded": dict(counts),
            "eligible_sha256": fingerprint, "strata": strata,
            "method": "equal-count thirds by circ_mv; SHA256 weekly order within each third",
            "proposal_only": True}


def propose(root, params, host, market_check, *, now=None):
    from datetime import datetime, timedelta, timezone, time
    from decimal import Decimal
    from pathlib import Path
    from ledger_recovery import RecoveryStore
    from market_filter import load_snapshot

    china = timezone(timedelta(hours=8))
    stamp = datetime.now(china) if now is None else now.astimezone(china)
    today = stamp.date()
    monday = today - timedelta(days=today.weekday())
    def blocked(reason):
        return {"status": "blocked", "reason": reason, "proposal_only": True}
    # Strategy parameters are supplied explicitly; this sampler does not
    # invent stop/target policy or assume an empty set of planned experiments.
    if not isinstance(params, dict) or set(params) != {
            "selected_symbols", "ticket_budget", "stop_pct", "target_pct"}:
        return blocked("explicit_exclusions_budget_and_plan_required")
    selected = params["selected_symbols"]
    if not isinstance(selected, list) or any(not isinstance(s, str) or not
            re.fullmatch(r"[0-9]{6}", s) for s in selected):
        return blocked("invalid_selected_symbols")
    def positive(v):
        if type(v) not in (int, float) or not math.isfinite(v) or v <= 0:
            raise ValueError("positive finite number required")
        return Decimal(str(v))
    budget = positive(params["ticket_budget"])
    stop_frac, target_frac = positive(params["stop_pct"]), positive(params["target_pct"])
    if stop_frac >= 1:
        return blocked("invalid_stop_fraction")
    if today.weekday() > 4 or stamp.time() < time(9, 26):
        return blocked("outside_weekly_sampling_window")
    start = monday - timedelta(days=20)
    api = host["_tushare_api"]
    def table(result, required):
        if not isinstance(result, dict):
            raise ValueError("provider unavailable")
        fields, items = result.get("fields"), result.get("items")
        if (not isinstance(fields, list) or not all(isinstance(f, str) for f in fields)
                or len(fields) != len(set(fields)) or not set(required) <= set(fields)
                or not isinstance(items, list) or not items):
            raise ValueError("invalid provider schema")
        if any(not isinstance(r, (list, tuple)) or len(r) != len(fields) for r in items):
            raise ValueError("invalid provider row")
        return [dict(zip(fields, r)) for r in items]
    calendar = table(api("trade_cal", {"exchange": "SSE", "start_date": start.strftime("%Y%m%d"),
                         "end_date": today.strftime("%Y%m%d")}, "cal_date,is_open"),
                     ("cal_date", "is_open"))
    flags = {}
    for row in calendar:
        d, flag = row["cal_date"], str(row["is_open"])
        if d in flags or flag not in ("0", "1"):
            return blocked("calendar_ambiguous")
        flags[d] = flag
    days = [start + timedelta(days=i) for i in range((today-start).days+1)]
    if any(d.strftime("%Y%m%d") not in flags for d in days):
        return blocked("calendar_incomplete")
    opens = [d for d in days if flags[d.strftime("%Y%m%d")] == "1"]
    prior = [d for d in opens if d < today]
    if not prior or [d for d in opens if d >= monday] != [today]:
        return blocked("not_first_open_session_of_week")
    source = prior[-1]
    root = Path(root)
    p = root / "market_data" / f"daily_basic_{source:%Y%m%d}.json"
    if p.is_symlink() or not p.is_file():
        return blocked("prior_full_market_snapshot_missing")
    universe = load_snapshot(source.strftime("%Y%m%d"), payload=json.loads(p.read_bytes()))
    profiles = {}
    for row in table(api("stock_basic", {"list_status": "L"}, "ts_code,name,list_date"),
                     ("ts_code", "name", "list_date")):
        if row["ts_code"] in profiles:
            return blocked("duplicate_listing_profile")
        profiles[row["ts_code"]] = row
    excluded = set(selected)
    with host["DATA_LOCK"].acquire(timeout=0):
        journal = root / RecoveryStore.JOURNAL
        if journal.exists() or journal.is_symlink():
            return blocked("paper_recovery_pending")
        def document(name):
            path = root / name
            if path.is_symlink() or not path.is_file():
                raise ValueError("paper ledger unavailable")
            return json.loads(path.read_bytes())
        positions = document("paper_positions.json")["positions"]
        if not isinstance(positions, list):
            raise ValueError("invalid positions")
        for pos in positions:
            if not isinstance(pos, dict) or pos.get("status") not in ("active", "closed"):
                return blocked("invalid_paper_position")
            if pos["status"] == "active" or (
                    pos.get("group") in ("exp", "ctrl_a") and
                    monday <= date.fromisoformat(pos["entry_date"]) <= today):
                excluded.add(pos["symbol"])
        cash = document("paper_account.json")["available_cash"]
        if type(cash) not in (int, float) or not math.isfinite(cash) or cash <= 0:
            return blocked("no_verified_paper_cash")
    available = Decimal(str(cash))
    result = draw(universe, profiles, excluded, sample_day=today, source_day=source)
    result.update(status="preview", proposals=[], checks=[])
    if not (time(9, 30) <= stamp.time() < time(11, 30) or
            time(13) <= stamp.time() < time(14, 57)):
        result["reason"] = "draw_only_outside_continuous_session"
        return result
    for stratum in result["strata"]:
        for sym in stratum["draw_order"]:
            quote = host["get_realtime_quote"](sym)
            if not isinstance(quote, dict) or quote.get("代码") != sym:
                rejection = {"reason": "quote_identity_unverified"}
            else:
                rejection = market_check(sym, quote, "buy", host=host,
                                         confirmed_day=today.strftime("%Y%m%d"))
            if rejection is not None:
                result["checks"].append({"symbol": sym, "reason": rejection.get("reason")})
                continue
            px = Decimal(str(quote["最新价"]))
            fee = host["_calc_fees"](sym, float(px), 100, "buy")["total_fee"]
            if type(fee) not in (int, float) or not math.isfinite(fee) or fee < 0:
                return blocked("fee_unverified")
            debit = px * 100 + Decimal(str(fee))
            if debit > min(budget, available):
                result["checks"].append({"symbol": sym, "reason": "one_lot_exceeds_budget_or_cash"})
                continue
            stop, target = [round(px * f, 2) for f in (1-stop_frac, 1+target_frac)]
            if not 0 < stop < px < target:
                result["checks"].append({"symbol": sym, "reason": "invalid_rounded_plan"})
                continue
            available -= debit
            result["proposals"].append({
                "stratum": stratum["stratum"], "symbol": sym, "reference_price": float(px),
                "quote_timestamp": quote.get("时间戳"), "estimated_cash": float(debit),
                "params": {"group": "ctrl_b", "intent": "random_baseline", "shares": 100,
                           "stop_loss": float(stop), "target": float(target),
                           "expectation": "分层随机基线；不作方向预测",
                           "reason": "weekly stratified control " + result["seed"],
                           "request_id": f"paper.ctrl_b.{result['seed']}.{sym}"}})
            break
    result["status"] = "ready_for_recheck" if len(result["proposals"]) == 3 else "partial"
    result["note"] = "仅提案；实际模拟成交必须重新核对报价、整手预算和风控。"
    return result

# Executable weekly proposals are private operational evidence, not trades.
# The pure propose() function above performs no writes.
_PROPOSAL_FILE = ".ctrl_b_proposal_v1.json"
_PROPOSAL_SCHEMA = "ctrl-b-proposal-v1"
_CONTROL_BUDGET = 6000
_CONTROL_STOP = 0.05
_CONTROL_TARGET = 0.10


def _weekly_identity(day):
    year, week, _ = day.isocalendar()
    return f"{year:04d}{week:02d}"


def _proposal_path(root):
    from pathlib import Path
    p = Path(root) / _PROPOSAL_FILE
    if p.is_symlink() or (p.exists() and not p.is_file()):
        raise ValueError("invalid weekly proposal storage")
    return p


def _canonical(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False)


def _normalized_order(params):
    from decimal import Decimal
    if not isinstance(params, dict):
        raise ValueError("invalid control order shape")
    normalized = dict(params)
    for key in ("stop_loss", "target"):
        value = normalized.get(key)
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise ValueError("invalid control price")
        decimal = Decimal(str(value))
        if decimal != decimal.quantize(Decimal("0.01")):
            raise ValueError("control price must use whole cents")
        normalized[key] = format(decimal, ".2f")
    if type(normalized.get("shares")) is not int or normalized["shares"] != 100:
        raise ValueError("control order requires one integer lot")
    return normalized


def _validate_bundle(bundle):
    from decimal import Decimal
    if not isinstance(bundle, dict) or set(bundle) != {
            "schema", "sample_day", "seed", "proposal_id",
            "source_day", "eligible_sha256", "proposals",
            "ticket_budget", "stop_pct", "target_pct"}:
        raise ValueError("invalid proposal bundle")
    if bundle["schema"] != _PROPOSAL_SCHEMA:
        raise ValueError("invalid proposal schema")
    day = date.fromisoformat(bundle["sample_day"])
    source = date.fromisoformat(bundle["source_day"])
    if (day.isoformat() != bundle["sample_day"]
            or source.isoformat() != bundle["source_day"]
            or source >= day or day.weekday() > 4
            or bundle["seed"] != _weekly_identity(day)):
        raise ValueError("invalid proposal dates")
    if (not isinstance(bundle["proposal_id"], str)
            or not re.fullmatch(r"weekly\.[0-9a-f]{32}", bundle["proposal_id"])
            or not isinstance(bundle["eligible_sha256"], str)
            or not re.fullmatch(r"[0-9a-f]{64}", bundle["eligible_sha256"])):
        raise ValueError("invalid proposal identity")
    for key, expected in (("ticket_budget", _CONTROL_BUDGET),
                          ("stop_pct", _CONTROL_STOP),
                          ("target_pct", _CONTROL_TARGET)):
        if type(bundle[key]) not in (int, float) or bundle[key] != expected:
            raise ValueError("unexpected control policy")
    rows = bundle["proposals"]
    if not isinstance(rows, list) or len(rows) != 3:
        raise ValueError("incomplete proposal bundle")
    seen = set()
    for row, stratum in zip(rows, ("small", "mid", "large")):
        if not isinstance(row, dict) or row.get("stratum") != stratum:
            raise ValueError("invalid control stratum")
        sym = row.get("symbol")
        if (not isinstance(sym, str) or not re.fullmatch(r"[0-9]{6}", sym)
                or sym in seen):
            raise ValueError("invalid control symbol")
        seen.add(sym)
        for field in ("reference_price", "estimated_cash"):
            value = row.get(field)
            if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
                raise ValueError("invalid proposal price or debit")
        px = Decimal(str(row["reference_price"]))
        debit = Decimal(str(row["estimated_cash"]))
        if debit > _CONTROL_BUDGET or debit < px * 100:
            raise ValueError("invalid proposal budget")
        stop = round(px * (1 - Decimal(str(_CONTROL_STOP))), 2)
        target = round(px * (1 + Decimal(str(_CONTROL_TARGET))), 2)
        if not 0 < stop < px < target:
            raise ValueError("invalid proposal price relationship")
        params = row.get("params")
        expected = {
            "group": "ctrl_b", "intent": "random_baseline", "shares": 100,
            "stop_loss": float(stop), "target": float(target),
            "expectation": "分层随机基线；不作方向预测",
            "reason": "weekly stratified control " + bundle["seed"],
            "request_id": f"paper.ctrl_b.{bundle['seed']}.{sym}",
            "proposal_id": bundle["proposal_id"],
        }
        if _canonical(_normalized_order(params)) != _canonical(_normalized_order(expected)):
            raise ValueError("invalid proposal parameters")
    return day


def _read_bundle(root):
    p = _proposal_path(root)
    if not p.exists():
        return None
    if p.stat().st_size > 65536:
        raise ValueError("oversized weekly evidence")
    envelope = json.loads(p.read_bytes())
    if not isinstance(envelope, dict) or set(envelope) != {"bundle", "sha256"}:
        raise ValueError("invalid proposal evidence")
    bundle = envelope["bundle"]
    digest = sha256(_canonical(bundle).encode("utf-8")).hexdigest()
    if digest != envelope["sha256"]:
        raise ValueError("weekly evidence digest mismatch")
    _validate_bundle(bundle)
    return bundle


def issue_weekly(root, params, host, market_check):
    """Run the sampler first. Only a complete result may become executable."""
    from copy import deepcopy
    from datetime import datetime, timezone, timedelta, time
    from uuid import uuid4
    from ledger_io import atomic_write_bytes
    from ledger_recovery import RecoveryStore

    if isinstance(params, dict) and "read_existing" in params:
        if set(params) != {"read_existing"} or params["read_existing"] is not True:
            return {"status": "blocked", "reason": "invalid_read_existing",
                    "proposal_only": True}
        with host["DATA_LOCK"].acquire(timeout=5):
            p = _proposal_path(root)
            journal = p.parent / RecoveryStore.JOURNAL
            if journal.exists() or journal.is_symlink():
                return {"status": "blocked", "reason": "paper_recovery_pending",
                        "proposal_only": True}
            bundle = _read_bundle(root)
            if bundle is None:
                return {"status": "not_found", "proposal_only": True}
            now = datetime.now(timezone(timedelta(hours=8)))
            active_day = _validate_bundle(bundle) == now.date()
            in_window = (time(9, 30) <= now.time() < time(11, 30)
                         or time(13) <= now.time() < time(14, 57))
            return {
                "status": "ready_for_recheck" if active_day and in_window else "preview",
                "proposal_only": True, "recovered_existing": True,
                "proposal_persisted": True,
                "sample_day": bundle["sample_day"], "seed": bundle["seed"],
                "source_day": bundle["source_day"],
                "proposal_id": bundle["proposal_id"],
                "proposals": deepcopy(bundle["proposals"]),
                "note": "已签发原提案读回；参考价不是当前行情，不代表尚未成交。",
            }
    result = propose(root, params, host, market_check)
    if result.get("status") != "ready_for_recheck":
        return result

    def blocked(reason):
        return {"status": "blocked", "reason": reason, "proposal_only": True}

    if (params.get("ticket_budget") != _CONTROL_BUDGET
            or params.get("stop_pct") != _CONTROL_STOP
            or params.get("target_pct") != _CONTROL_TARGET):
        return blocked("control_policy_mismatch")
    with host["DATA_LOCK"].acquire(timeout=5):
        now = datetime.now(timezone(timedelta(hours=8)))
        if (result["sample_day"] != now.date().isoformat()
                or not (time(9, 30) <= now.time() < time(11, 30)
                        or time(13) <= now.time() < time(14, 57))):
            return blocked("proposal_window_expired")
        p = _proposal_path(root)
        journal = p.parent / RecoveryStore.JOURNAL
        if journal.exists() or journal.is_symlink():
            return blocked("paper_recovery_pending")
        old = _read_bundle(root)
        if old is not None:
            old_day = _validate_bundle(old)
            if old_day > now.date():
                return blocked("proposal_clock_conflict")
            if old["seed"] == result["seed"]:
                return blocked("weekly_proposal_already_issued")
        bundle = {key: result[key] for key in (
            "sample_day", "source_day", "seed", "eligible_sha256")}
        bundle.update(schema=_PROPOSAL_SCHEMA,
                      proposal_id="weekly." + uuid4().hex,
                      ticket_budget=_CONTROL_BUDGET,
                      stop_pct=_CONTROL_STOP, target_pct=_CONTROL_TARGET,
                      proposals=deepcopy(result["proposals"]))
        for row in bundle["proposals"]:
            row["params"]["proposal_id"] = bundle["proposal_id"]
        _validate_bundle(bundle)
        encoded = _canonical(bundle).encode("utf-8")
        envelope = {"bundle": bundle, "sha256": sha256(encoded).hexdigest()}
        atomic_write_bytes(p, _canonical(envelope).encode("utf-8"))
        verified = _read_bundle(root)
        if verified != bundle:
            raise ValueError("proposal persistence verification failed")
        return {**result, "proposals": deepcopy(bundle["proposals"]),
                "proposal_id": bundle["proposal_id"],
                "proposal_persisted": True,
                "note": "仅提案，不预留资金；成交入口重新校验原始参数、实时价与含费预算。"}


def verified_control_proposal(root, symbol, params, *, today):
    """Caller must hold the shared paper ledger lock."""
    if type(today) is not date or not isinstance(params, dict):
        raise ValueError("invalid control purchase")
    bundle = _read_bundle(root)
    if bundle is None or _validate_bundle(bundle) != today:
        raise ValueError("missing or expired weekly proposal")
    if params.get("proposal_id") != bundle["proposal_id"]:
        raise ValueError("proposal ID mismatch")
    row = next((p for p in bundle["proposals"] if p["symbol"] == symbol), None)
    if (row is None or _canonical(_normalized_order(row["params"]))
            != _canonical(_normalized_order(params))):
        raise ValueError("purchase differs from issued proposal")
    return row


def check_control_execution(proposal, quote, fee):
    """Return a reason if the final observed one-lot execution is invalid."""
    from decimal import Decimal
    if not isinstance(proposal, dict) or not isinstance(quote, dict):
        return "control_quote_unavailable"
    if quote.get("代码") != proposal.get("symbol"):
        return "control_quote_identity_mismatch"
    price = quote.get("最新价")
    if (type(price) not in (int, float) or not math.isfinite(price) or price <= 0
            or type(fee) not in (int, float) or not math.isfinite(fee) or fee < 0):
        return "control_quote_or_fee_invalid"
    params = proposal["params"]
    if type(params.get("shares")) is not int or params["shares"] != 100:
        return "control_one_lot_required"
    px = Decimal(str(price))
    if not Decimal(str(params["stop_loss"])) < px < Decimal(str(params["target"])):
        return "control_price_outside_plan"
    if px * 100 + Decimal(str(fee)) > Decimal(str(_CONTROL_BUDGET)):
        return "control_ticket_budget_exceeded"
    return None
