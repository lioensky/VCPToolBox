"""Read-only sell-check primitives. No production IO at import."""
import json
import math
import re
import stat
from datetime import datetime, time, timedelta, timezone
from pathlib import Path

from filelock import Timeout

from ledger_recovery import RecoveryStore
from real_ledger import RealRecoveryStore


_DOMAINS = ("real", "paper")


def _number(value, *, positive=False):
    return (
        type(value) in (int, float)
        and math.isfinite(value)
        and (not positive or value > 0)
    )


def _time(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.utcoffset() is not None else None


def _kind(path):
    try:
        return path.lstat().st_mode
    except FileNotFoundError:
        return None


def read_position_snapshot(root, lock, *, domain, symbol):
    """Read the selected holding without invoking a recovery or booking path."""
    if (domain not in _DOMAINS or not isinstance(symbol, str)
            or re.fullmatch(r"[0-9]{6}", symbol) is None):
        return {"status": "error", "reason": "invalid_position_selector"}

    root = Path(root)
    journal = RealRecoveryStore.JOURNAL if domain == "real" else RecoveryStore.JOURNAL
    name = "positions.json" if domain == "real" else "paper_positions.json"
    try:
        with lock.acquire(timeout=2):
            if _kind(root / journal) is not None:
                return {"status": "blocked", "reason": "ledger_recovery_required"}
            path = root / name
            kind = _kind(path)
            if kind is None:
                return {"status": "unavailable", "reason": "positions_missing"}
            if not stat.S_ISREG(kind):
                return {"status": "unavailable", "reason": "invalid_positions_source"}
            data = json.loads(path.read_text(encoding="utf-8"))
            rows = data.get("positions") if isinstance(data, dict) else None
            if not isinstance(rows, list) or any(
                not isinstance(row, dict)
                or not isinstance(row.get("symbol"), str)
                or row.get("status") not in ("active", "closed")
                for row in rows
            ):
                return {"status": "unavailable", "reason": "invalid_positions_data"}

            matches = [
                row for row in rows
                if row["symbol"] == symbol and row["status"] == "active"
            ]
            if not matches:
                return {"status": "not_found", "reason": "no_active_position"}
            if len(matches) != 1:
                return {"status": "blocked", "reason": "ambiguous_active_position"}
            position = matches[0]
            shares = position.get("shares")
            if type(shares) is not int or shares <= 0:
                return {"status": "unavailable", "reason": "invalid_position_quantity"}
            identity = position.get("position_id")
            return {
                "status": "ok",
                "position": dict(position, domain=domain),
                "identity_known": isinstance(identity, str) and bool(identity.strip()),
            }
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError):
        return {"status": "unavailable", "reason": "positions_unreadable"}


def evaluate_price(position, plan, quote, *, as_of=None, max_quote_age_seconds=120,
                   confirmed_trigger=None):
    """Evaluate an already classified quote; the adapter owns market/session checks.

    as_of, when supplied, must be an aware datetime. Historical callers use
    their explicit decision clock, not the time of replay.
    """
    domain = position.get("domain", "real")
    identity = position.get("position_id")
    quote = quote if isinstance(quote, dict) else {}
    observed = _time(quote.get("observed_at"))
    price = quote.get("price")
    valid_quote = observed is not None and _number(price, positive=True)
    kind = quote.get("kind")
    valid_quote = valid_quote and kind in ("intraday", "official_close")
    if as_of is not None:
        if not isinstance(as_of, datetime) or as_of.utcoffset() is None:
            raise ValueError("as_of must be an aware datetime")
        if not _number(max_quote_age_seconds, positive=True):
            raise ValueError("max_quote_age_seconds must be finite and positive")
        if valid_quote:
            age = (as_of - observed).total_seconds()
            if kind == "official_close":
                # Historical replay supplies its own clock. A prior day's
                # confirmed trigger must come from a record, not a stale close.
                valid_quote = (
                    age >= 0 and observed.astimezone(_CHINA).date()
                    == as_of.astimezone(_CHINA).date()
                )
            else:
                valid_quote = 0 <= age <= max_quote_age_seconds

    out = {
        "status": "plan_unconfirmed",
        "position_id": identity,
        "reference_price": price if valid_quote else None,
        "reference_observed_at": quote.get("observed_at") if valid_quote else None,
        "quote_status": "usable" if valid_quote else "unverified",
        "hard_trigger_confirmed": False,
    }
    if (domain not in _DOMAINS or not isinstance(identity, str)
            or not identity.strip() or not isinstance(plan, dict)):
        return out

    version = plan.get("version")
    effective = _time(plan.get("effective_at"))
    stop = plan.get("hard_stop")
    confirmation = plan.get("confirmation")
    if (plan.get("domain") != domain or plan.get("position_id") != identity
            or type(version) is not int or version < 1 or effective is None
            or not _number(stop, positive=True)
            or confirmation not in ("intraday", "close")):
        return out
    out.update(plan_version=version, trigger_price=stop, confirmation=confirmation)
    if as_of is not None and effective > as_of:
        return dict(out, status="plan_not_effective")

    prior = confirmed_trigger if isinstance(confirmed_trigger, dict) else {}
    confirmed_at = _time(prior.get("observed_at"))
    prior_price = prior.get("price")
    prior_kind = prior.get("kind")
    if (prior.get("domain") == domain and prior.get("position_id") == identity
            and type(prior.get("plan_version")) is int
            and prior.get("plan_version") == version
            and confirmed_at is not None and confirmed_at >= effective
            and (as_of is None or confirmed_at <= as_of)
            and _number(prior_price, positive=True) and prior_price <= stop
            and prior_kind in ("intraday", "official_close")
            and (confirmation != "close" or prior_kind == "official_close")):
        return dict(out, status="triggered", hard_trigger_confirmed=True,
                    trigger_observed_at=prior["observed_at"],
                    trigger_observed_price=prior_price, trigger_observation_kind=prior_kind,
                    trigger_source="confirmed_record")
    if not valid_quote:
        return dict(out, status="quote_unverified")
    if observed < effective:
        return dict(out, status="quote_precedes_plan")
    if confirmation == "close" and kind != "official_close":
        return dict(out, status="awaiting_close", observed_touch=price <= stop)
    if price <= stop:
        return dict(out, status="triggered", hard_trigger_confirmed=True,
                    trigger_observed_at=quote["observed_at"],
                    trigger_observed_price=price, trigger_observation_kind=kind,
                    trigger_source="current_observation")
    return dict(out, status="not_triggered")


def select_exit_plan(rows, position, *, as_of):
    """Select the latest effective, explicitly confirmed revision; never backfill."""
    if not isinstance(as_of, datetime) or as_of.utcoffset() is None:
        raise ValueError("as_of must be an aware datetime")
    domain, identity = position.get("domain"), position.get("position_id")
    if domain not in _DOMAINS or not isinstance(identity, str) or not identity.strip():
        return {"status": "unconfirmed", "reason": "position_identity_missing"}
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        return {"status": "unavailable", "reason": "invalid_plan_source"}

    candidates = []
    versions = set()
    for row in rows:
        if row.get("domain") != domain or row.get("position_id") != identity:
            continue
        if row.get("state") == "draft":
            continue
        version = row.get("version")
        confirmed = _time(row.get("confirmed_at"))
        effective = _time(row.get("effective_at"))
        if (row.get("state") != "confirmed" or type(version) is not int
                or version < 1 or confirmed is None or effective is None
                or confirmed > effective or version in versions
                or not _number(row.get("hard_stop"), positive=True)
                or row.get("confirmation") not in ("intraday", "close")):
            return {"status": "unavailable", "reason": "invalid_or_conflicting_plan"}
        versions.add(version)
        candidates.append((version, effective, row))

    candidates.sort(key=lambda entry: entry[0])
    if any(left[1] > right[1] for left, right in zip(candidates, candidates[1:])):
        return {"status": "unavailable", "reason": "nonmonotonic_plan_history"}
    eligible = [entry for entry in candidates if entry[1] <= as_of]
    if not eligible:
        return {"status": "unconfirmed", "reason": "no_effective_exit_plan"}
    return {"status": "ok", "plan": dict(eligible[-1][2])}


def summarize_recorded_sales(position, trades):
    """Report linked booked executions, not order completion or broker availability."""
    identity = position.get("position_id")
    if not isinstance(identity, str) or not identity.strip():
        return {"status": "unverified", "reason": "position_identity_missing"}
    if not isinstance(trades, list) or any(not isinstance(row, dict) for row in trades):
        return {"status": "unverified", "reason": "trade_source_unavailable"}

    executions, unlinked, seen = [], 0, set()
    domain = position.get("domain")
    for row in trades:
        if row.get("action") != "sell" or row.get("symbol") != position.get("symbol"):
            continue
        if row.get("domain", domain) != domain:
            continue
        if not row.get("position_id"):
            unlinked += 1
            continue
        if row["position_id"] != identity:
            continue
        shares, price = row.get("shares"), row.get("price")
        event_id = row.get("event_id")
        if (type(shares) is not int or shares <= 0 or not _number(price, positive=True)
                or not isinstance(event_id, str) or not event_id.strip() or event_id in seen):
            return {"status": "unverified", "reason": "invalid_or_duplicate_execution"}
        seen.add(event_id)
        executions.append({"event_id": event_id, "shares": shares, "price": price,
                           "date": row.get("date"), "executed_at": row.get("executed_at")})

    return {
        "status": "partial_coverage" if unlinked else "local_records_only",
        "recorded_sell_shares": sum(row["shares"] for row in executions),
        "executions": executions,
        "unlinked_same_symbol_rows": unlinked,
        "local_remaining_shares": position.get("shares"),
        "broker_sellable_shares": None,
        "broker_sellable_status": "unknown",
    }


def estimate_sell_proceeds(symbol, reference_price, shares, fee_fn):
    """Estimate an explicit quantity; never infer it from broker availability."""
    if (not _number(reference_price, positive=True) or type(shares) is not int
            or shares <= 0 or not callable(fee_fn)):
        return {"status": "unavailable", "reason": "price_or_quantity_unverified"}
    try:
        gross = reference_price * shares
        if not _number(gross, positive=True):
            raise ValueError("invalid gross amount")
        fees = fee_fn(symbol, reference_price, shares, "sell")
        total = fees.get("total_fee") if isinstance(fees, dict) else None
        if not _number(total) or total < 0:
            raise ValueError("invalid fee estimate")
    except (OSError, ValueError, TypeError, OverflowError):
        return {"status": "unavailable", "reason": "fee_estimate_unavailable"}
    return {"status": "estimate", "shares": shares, "gross": round(gross, 2),
            "fees": fees, "net": round(gross - total, 2),
            "dividend_tax_status": "not_estimated"}


_CHINA = timezone(timedelta(hours=8))
_PLAN_FILES = {"real": "real_exit_plans.jsonl", "paper": "paper_exit_plans.jsonl"}
_TRIGGER_FILES = {"real": "real_exit_triggers.jsonl", "paper": "paper_exit_triggers.jsonl"}
_TARGET_FILL_FILE = "real_target_fill_evidence.jsonl"


def _read_evidence_rows(path, *, jsonl):
    """Missing, unreadable and present-but-empty are distinct facts."""
    try:
        mode = _kind(path)
        if mode is None:
            return {"status": "missing", "rows": None}
        if not stat.S_ISREG(mode):
            return {"status": "unavailable", "rows": None}
        text = path.read_text(encoding="utf-8")
        rows = ([json.loads(line) for line in text.splitlines() if line.strip()]
                if jsonl else json.loads(text))
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError("invalid evidence rows")
        return {"status": "ok", "rows": rows}
    except (OSError, ValueError):
        return {"status": "unavailable", "rows": None}


def read_sell_snapshot(root, lock, *, domain, symbol, as_of):
    """Read under one instance of the shared reentrant FileLock; never recover."""
    if domain not in _DOMAINS:
        return {"status": "error", "reason": "invalid_position_selector"}
    root = Path(root)
    try:
        with lock.acquire(timeout=2):
            snapshot = read_position_snapshot(root, lock, domain=domain, symbol=symbol)
            if snapshot["status"] != "ok":
                return snapshot
            position = snapshot["position"]
            plan_source = _read_evidence_rows(root / _PLAN_FILES[domain], jsonl=True)
            if plan_source["status"] == "ok":
                selected = select_exit_plan(plan_source["rows"], position, as_of=as_of)
            elif plan_source["status"] == "missing":
                selected = {"status": "unconfirmed", "reason": "no_exit_plan_source"}
            else:
                selected = {"status": "unavailable", "reason": "exit_plan_source_unreadable"}
            trade_source = _read_evidence_rows(
                root / ("trades.json" if domain == "real" else "paper_trades.jsonl"),
                jsonl=domain == "paper",
            )
            trigger_source = _read_evidence_rows(root / _TRIGGER_FILES[domain], jsonl=True)
            positions_path = root / ("positions.json" if domain == "real" else "paper_positions.json")
            portfolio = []
            try:
                rows = json.loads(positions_path.read_text(encoding="utf-8"))["positions"]
                portfolio = [
                    {"symbol": row["symbol"], "shares": row.get("shares"), "cost": row.get("cost")}
                    for row in rows if row["status"] == "active"
                ]
            except (OSError, ValueError, KeyError, TypeError):
                pass
            broker_rows = _read_evidence_rows(root / "real_sellable_evidence.jsonl", jsonl=True) if domain == "real" else {}
            tax_rows = _read_evidence_rows(root / "real_dividend_lot_evidence.jsonl", jsonl=True) if domain == "real" else {}
            return dict(snapshot, exit_plan=selected, trigger_evidence=trigger_source,
                        executions=summarize_recorded_sales(position, trade_source["rows"]),
                        trade_source_status=trade_source["status"], portfolio_positions=portfolio,
                        broker_evidence=broker_rows, dividend_lot_evidence=tax_rows,
                        target_fill_evidence=(
                            _read_evidence_rows(root / _TARGET_FILL_FILE, jsonl=True)
                            if domain == "real" and selected.get("plan", {}).get("target_action") == "reduce"
                            else None),
                        catalyst_reviews=(
                            _read_position_catalysts(root, domain, position.get("position_id"))
                            if snapshot["identity_known"] else None
                        ),
                        position_plan_history=[
                            row for row in plan_source["rows"] or []
                            if row.get("domain") == domain
                            and snapshot["identity_known"]
                            and row.get("position_id") == position.get("position_id")
                        ])
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except OSError:
        return {"status": "unavailable", "reason": "snapshot_unreadable"}


def _read_position_catalysts(root, domain, position_id):
    try:
        from gl_catalyst_review import fold_catalyst_reviews
        folded = fold_catalyst_reviews(root)
    except ImportError:
        return None
    if folded.get("status") != "ok":
        return {"status": folded.get("status", "missing"), "items": []}
    return {
        "status": "ok",
        "items": list((folded.get("by_position") or {}).get((domain, position_id), ())),
    }


def normalize_live_quote(symbol, raw, *, confirmed_trade_day):
    """Normalize a source-timestamped observation; a tick is never a close."""
    if (not isinstance(raw, dict) or raw.get("error") or raw.get("代码") != symbol
            or raw.get("source") != "sina"):
        return None
    stamp = raw.get("时间戳")
    if not isinstance(stamp, str):
        return None
    try:
        if re.fullmatch(r"[0-9]{14}", stamp.strip()):
            observed = datetime.strptime(stamp.strip(), "%Y%m%d%H%M%S")
        else:
            observed = datetime.fromisoformat(stamp.strip())
        if observed.utcoffset() is None:
            observed = observed.replace(tzinfo=_CHINA)
        observed = observed.astimezone(_CHINA)
    except (ValueError, OverflowError):
        return None

    price = raw.get("最新价")
    if not _number(price, positive=True):
        return None
    clock = observed.time()
    continuous = time(9, 30) <= clock < time(11, 30) or time(13) <= clock < time(14, 57)
    return {
        "kind": ("intraday" if observed.date() == confirmed_trade_day and continuous
                 else "reference_only"),
        "price": price,
        "observed_at": observed.isoformat(),
        "source": "sina",
    }


def confirmed_trigger_history(position, plan_rows, records, *, as_of):
    """Historical observations stay attached to the revision in force then."""
    if records.get("status") != "ok":
        return {"status": records.get("status", "missing"), "observations": []}
    observations = []
    seen = set()
    for row in records.get("rows") or []:
        stamp = _time(row.get("observed_at"))
        version = row.get("plan_version")
        if (stamp is None or stamp > as_of or type(version) is not int
                or row.get("domain") != position.get("domain")
                or row.get("position_id") != position.get("position_id")
                or row.get("symbol", position["symbol"]) != position["symbol"]):
            continue
        selected = select_exit_plan(plan_rows, position, as_of=stamp)
        plan = selected.get("plan")
        if plan is None or plan["version"] != version:
            continue
        decision = evaluate_price(position, plan, None, as_of=as_of,
                                  confirmed_trigger=row)
        if not decision["hard_trigger_confirmed"]:
            continue
        key = (version, stamp, row["kind"], row["price"])
        if key in seen:
            continue
        seen.add(key)
        observations.append((stamp, {
            "plan_version": version, "trigger_price": decision["trigger_price"],
            "observed_price": row["price"], "observed_at": row["observed_at"],
            "observation_kind": row["kind"], "evidence_ref": row.get("evidence_ref"),
        }))
    observations.sort(key=lambda item: item[0], reverse=True)
    return {"status": "ok", "count": len(observations),
            "observations": [item[1] for item in observations[:10]],
            "scope": "historical_trigger_observations_not_orders_or_fills"}


def summarize_target_progress(plan, executions, source, *, as_of):
    """Count explicitly attributed, booked shares for this reduction revision."""
    unknown = {"status": "attribution_unverified", "executed_shares": None,
               "remaining_shares": None}
    planned = plan.get("target_shares")
    effective = _time(plan.get("effective_at"))
    if (plan.get("domain") != "real" or not plan.get("symbol") or effective is None
            or type(planned) is not int or planned <= 0
            or not source or source.get("status") != "ok"
            or not executions or executions.get("status") not in ("local_records_only", "partial_coverage")):
        return unknown

    links = {}
    for row in source["rows"]:
        if row.get("position_id") == plan["position_id"] and row.get("plan_version") == plan["version"]:
            event_id = row.get("event_id")
            if not isinstance(event_id, str) or not event_id or event_id in links:
                return unknown
            links[event_id] = row

    verified = 0
    pending = executions["status"] == "partial_coverage"
    for fill in executions["executions"]:
        event_id = fill["event_id"]
        row = links.pop(event_id, None)
        stamp = _time(fill.get("executed_at"))
        if stamp is None:
            if row is not None:
                return unknown
            day = fill.get("date")
            try:
                is_old = (isinstance(day, str) and date.fromisoformat(day).isoformat() == day
                          and date.fromisoformat(day) < effective.astimezone(_CHINA).date())
            except ValueError:
                is_old = False
            pending = pending or not is_old
            continue
        if not effective <= stamp <= as_of:
            if row is not None:
                return unknown
            pending = pending or stamp > as_of
            continue
        if row is None:
            pending = True
            continue
        ref = row.get("evidence_ref")
        if (row.get("domain") != "real" or row.get("symbol") != plan["symbol"]
                or type(row.get("plan_version")) is not int
                or row.get("verification_basis") != "operator_confirmed_target_fill"
                or type(row.get("shares")) is not int or row["shares"] != fill["shares"]
                or _time(row.get("executed_at")) != stamp
                or fill.get("date") != stamp.astimezone(_CHINA).date().isoformat()
                or not isinstance(ref, str) or not ref.strip()):
            return unknown
        verified += fill["shares"]
    if links:
        return unknown
    if verified > planned:
        return {"status": "confirmed_shares_exceed_plan", "executed_shares": verified,
                "remaining_shares": None}
    if pending:
        return dict(unknown, verified_attributed_shares=verified)
    return {"status": "complete" if verified == planned else "partially_executed" if verified else "no_attributed_sales",
            "executed_shares": verified, "remaining_shares": planned - verified}


def review_exit_conditions(plan, live, close_quote, *, as_of, max_quote_age_seconds,
                           executions, target_fill_evidence=None, catalyst_items=None):
    """Review additional plan conditions without claiming a fill or placing an order."""
    if not plan:
        return {"status": "plan_unconfirmed"}
    effective = _time(plan.get("effective_at"))
    if effective is None or effective > as_of:
        return {"status": "plan_not_effective"}

    def usable(obs):
        if not isinstance(obs, dict):
            return False
        stamp = _time(obs.get("observed_at"))
        if stamp is None or not effective <= stamp <= as_of:
            return False
        if stamp.astimezone(_CHINA).date() != as_of.astimezone(_CHINA).date():
            return False
        if not _number(obs.get("price"), positive=True):
            return False
        return (obs.get("kind") == "official_close" or
                (obs.get("kind") == "intraday"
                 and (as_of - stamp).total_seconds() <= max_quote_age_seconds))

    recent = live if usable(live) else None
    closing = (close_quote if usable(close_quote)
               and close_quote.get("kind") == "official_close" else None)
    structure_price = plan.get("structure_price")
    structure = {"status": "not_configured"}
    if plan.get("structure_review"):
        structure = {"status": "manual_evidence_review", "basis": plan["structure_review"]}
        if _number(structure_price, positive=True):
            structure.update(reference_level=structure_price, confirmation="official_close")
            if closing:
                structure.update(
                    status="review_due" if closing["price"] <= structure_price else "not_confirmed",
                    observed_price=closing["price"], observed_at=closing["observed_at"],
                )
            else:
                structure.update(
                    status="awaiting_close",
                    observed_intraday_touch=(recent["price"] <= structure_price) if recent else None,
                )

    target_price = plan.get("target")
    target = {"status": "not_configured"}
    target_quote = closing or recent
    if _number(target_price, positive=True):
        target = {"status": "quote_unverified", "reference_level": target_price,
                  "planned_action": plan.get("target_action") or "review"}
        if target_quote:
            reached = target_quote["price"] >= target_price
            target.update(status="target_reached_review" if reached else "not_reached_in_observation",
                          observed_price=target_quote["price"],
                          observed_at=target_quote["observed_at"])
        if target["planned_action"] == "reduce":
            target["planned_shares"] = plan.get("target_shares")
            target["recorded_sell_shares_this_position"] = (executions or {}).get("recorded_sell_shares")
            target["progress"] = summarize_target_progress(
                plan, executions, target_fill_evidence, as_of=as_of)
            if target["status"] == "target_reached_review":
                target["action_state"] = "review_prior_fills_before_reducing"

    review_day = plan.get("catalyst_review_date")
    expiry = {"status": "not_configured"}
    if isinstance(catalyst_items, dict) and catalyst_items.get("status") == "ok":
        try:
            from gl_catalyst_review import summarize_position_catalysts
            as_of_iso = as_of.astimezone(_CHINA).date().isoformat()
            cat_sum = summarize_position_catalysts(
                ".", domain=plan.get("domain") or "real",
                position_id=plan.get("position_id"),
                plan_catalyst_date=review_day,
                as_of_date=as_of_iso,
                folded={"status": "ok", "by_position": {(plan.get("domain") or "real", plan.get("position_id")): catalyst_items.get("items") or []}},
            )
            if cat_sum["catalyst_due"]:
                expiry = {"status": "review_due", "review_date": cat_sum["catalyst_review_date"],
                          "open_count": cat_sum["catalyst_open_count"], "due_count": cat_sum["due_count"]}
            elif cat_sum["catalyst_open_count"] > 0:
                expiry = {"status": "not_due", "review_date": cat_sum["catalyst_review_date"],
                          "open_count": cat_sum["catalyst_open_count"], "due_count": 0}
            elif cat_sum["verified_count"] > 0:
                expiry = {"status": "verified", "open_count": 0, "verified_count": cat_sum["verified_count"]}
        except ImportError:
            pass
    elif isinstance(review_day, str):
        try:
            day = datetime.strptime(review_day, "%Y-%m-%d").date()
        except ValueError:
            expiry = {"status": "unverified"}
        else:
            expiry = {"status": "review_due" if as_of.astimezone(_CHINA).date() >= day
                      else "not_due", "review_date": day.isoformat()}
    return {"status": "ok", "structure": structure, "target": target,
            "catalyst_date": expiry, "scope": "review_only_no_order_or_fill"}


def evaluate_market_snapshot(snapshot, raw_quote, calendar, *, as_of, close=None,
                             fee_fn=None, max_quote_age_seconds=120):
    """Combine already-fetched evidence; no network calls or ledger writes."""
    from sell_market_evidence import continuous_recheck_window

    if snapshot.get("status") != "ok":
        return {"status": snapshot.get("status", "unavailable"),
                "reason": snapshot.get("reason", "snapshot_unavailable")}
    if not isinstance(as_of, datetime) or as_of.utcoffset() is None:
        raise ValueError("as_of must be an aware datetime")
    now = as_of.astimezone(_CHINA)
    position = snapshot["position"]
    symbol = position["symbol"]
    selected = snapshot.get("exit_plan") or {}
    plan = selected.get("plan") if selected.get("status") == "ok" else None

    calendar = calendar if isinstance(calendar, dict) else {}
    exchange = ("SSE" if symbol.startswith(("60", "68")) else
                "SZSE" if symbol.startswith(("00", "30")) else None)
    if exchange is None or calendar.get("exchange") != exchange:
        calendar = {}
    flags = calendar.get("flags")
    open_today = (calendar.get("status") == "ok" and isinstance(flags, dict)
                  and flags.get(now.date()) is True)
    live = normalize_live_quote(
        symbol, raw_quote, confirmed_trade_day=now.date() if open_today else None
    )
    window = continuous_recheck_window(calendar, as_of=now)
    quote = live
    close_status = "not_requested"
    if plan and plan.get("confirmation") == "close":
        close_status = "missing"
        if isinstance(close, dict):
            close_status = close.get("status", "unknown")
            candidate = close.get("quote")
            if (close_status == "ok" and open_today
                    and isinstance(candidate, dict)
                    and candidate.get("kind") == "official_close"
                    and candidate.get("trade_date") == now.date().isoformat()):
                quote = candidate
            elif close_status == "ok":
                close_status = "unverified"

    records = snapshot.get("trigger_evidence") or {}
    prior = None
    if plan and records.get("status") == "ok":
        matches = []
        for row in records.get("rows") or []:
            stamp = _time(row.get("observed_at"))
            if (row.get("domain") == position.get("domain")
                    and row.get("position_id") == position.get("position_id")
                    and type(row.get("plan_version")) is int
                    and row["plan_version"] == plan["version"]
                    and stamp is not None):
                checked = evaluate_price(position, plan, None, as_of=now,
                                         confirmed_trigger=row)
                if checked["hard_trigger_confirmed"]:
                    matches.append((stamp, row))
        if matches:
            prior = min(matches, key=lambda match: match[0])[1]

    signal = evaluate_price(position, plan, quote, as_of=now,
                            max_quote_age_seconds=max_quote_age_seconds,
                            confirmed_trigger=prior)
    # Execution references and signal evidence have different lifetimes.
    live_check = evaluate_price(position, None, live, as_of=now,
                                max_quote_age_seconds=max_quote_age_seconds)
    execution_price = (live_check["reference_price"]
                       if window["status"] == "in_window" else None)
    execution = dict(window, reference_price=execution_price,
                     reference_observed_at=(live_check["reference_observed_at"]
                                            if execution_price is not None else None),
                     reference_kind=("last_trade_not_executable_quote"
                                     if execution_price is not None else None))
    from sell_execution_evidence import (
        broker_availability, dividend_tax_estimate, t_plus_1_estimate,
    )

    restrictions = {
        "continuous_window": window["status"],
        "suspension_status": "unverified",
        "sellability_basis": "broker_evidence_required_for_confirmed_quantity",
        "limit_down_status": "unverified",
    }
    if execution_price is not None:
        volume = raw_quote.get("成交量")
        if _number(volume) and volume >= 0:
            restrictions["volume_observation"] = (
                "zero_reported_not_proof_of_suspension" if volume == 0
                else "positive_session_volume_not_proof_of_current_liquidity"
            )
        limit = raw_quote.get("sell_limit_evidence")
        if (isinstance(limit, dict) and limit.get("trade_date") == now.date().isoformat()
                and _number(limit.get("down_limit"), positive=True)):
            last = execution_price
            down = limit["down_limit"]
            restrictions.update(down_limit=down, limit_source=limit.get("source"),
                                limit_trade_date=limit["trade_date"],
                                limit_down_status=(
                                    "at_limit_queue_unknown" if abs(last - down) < 1e-8
                                    else "above_limit" if last > down
                                    else "quote_conflicts_with_limit"))
    execution["restrictions"] = restrictions

    depth = raw_quote.get("depth") if execution_price is not None and isinstance(raw_quote, dict) else None
    if (isinstance(depth, dict) and depth.get("status") in ("ok", "partial")
            and depth.get("source_timestamp") == raw_quote.get("时间戳")):
        execution["depth"] = depth
        bids = depth.get("bids") or []
        if bids and bids[0].get("level") == 1 and _number(bids[0].get("price"), positive=True):
            execution_price = bids[0]["price"]
            execution.update(reference_price=execution_price,
                             reference_kind="displayed_best_bid_not_guaranteed_fill")
    else:
        execution["depth"] = {"status": "unavailable", "reason": "no_usable_timestamped_depth"}

    broker_rows = (snapshot.get("broker_evidence") or {}).get("rows") or []
    if position["domain"] == "real" and window["status"] == "in_window":
        receipts = []
        for row in broker_rows:
            available = broker_availability(position, row, as_of=now)
            if available["broker_sellable_status"] == "broker_confirmed":
                receipts.append(available)
        if receipts:
            latest = max(_time(row["broker_observed_at"]) for row in receipts)
            latest_rows = [row for row in receipts if _time(row["broker_observed_at"]) == latest]
            if len({row["broker_sellable_shares"] for row in latest_rows}) == 1:
                execution.update(latest_rows[0])

    sellable = execution.get("broker_sellable_shares")
    quantity = position["shares"] if sellable is None else sellable
    proceeds = estimate_sell_proceeds(symbol, execution_price, quantity, fee_fn)
    tax_source = snapshot.get("dividend_lot_evidence") or {}
    matching_tax = [row for row in tax_source.get("rows") or []
                    if row.get("position_id") == position.get("position_id")
                    and row.get("domain") == position["domain"] and row.get("symbol") == symbol
                    and row.get("as_of_sale_date") == now.date().isoformat()]
    lot_evidence = matching_tax[0] if len(matching_tax) == 1 else None
    restrictions["t_plus_1"] = t_plus_1_estimate(
        position, lot_evidence, sale_date=now.date(), open_today=open_today,
    )
    tax = dividend_tax_estimate(position, lot_evidence, sale_date=now.date(), shares=quantity)
    proceeds["dividend_tax"] = tax
    proceeds["dividend_tax_status"] = tax["status"]
    if proceeds["status"] == "estimate":
        proceeds["quantity_basis"] = ("local_holding_hypothetical_full_sale" if sellable is None
                                      else "broker_confirmed_sellable_quantity")
        if tax["status"] == "estimate":
            proceeds["net_after_estimated_dividend_tax"] = round(
                proceeds["net"] - tax["estimated_tax_cny"], 2)
    return {"status": "ok", "symbol": symbol, "domain": position["domain"],
            "as_of": now.isoformat(), "exit_plan": selected,
            "strategy_signal": signal,
            "confirmed_trigger_history": confirmed_trigger_history(
                position, snapshot.get("position_plan_history") or [], records, as_of=now,
            ),
            "exit_condition_review": review_exit_conditions(
                plan, live,
                close.get("quote") if isinstance(close, dict) and close.get("status") == "ok"
                and open_today else None,
                as_of=now, max_quote_age_seconds=max_quote_age_seconds,
                executions=snapshot.get("executions"),
                target_fill_evidence=snapshot.get("target_fill_evidence"),
                catalyst_items=snapshot.get("catalyst_reviews"),
            ),
            "execution": execution, "recorded_sales": snapshot.get("executions"),
            "coverage": {"calendar": calendar.get("status", "unknown"),
                         "official_close": close_status,
                         "confirmed_trigger": records.get("status", "missing"),
                         "trade_source": snapshot.get("trade_source_status", "missing")},
            "proceeds_estimate": proceeds}