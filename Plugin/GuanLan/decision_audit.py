"""Position lifecycle evidence; no historical migration or external delivery."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4


_CHINA = timezone(timedelta(hours=8))
_SNAPSHOT_FIELDS = ("status", "shares", "cost", "stop_loss", "target", "atr_stop_loss")


def ensure_position_id(position, domain):
    """Assign an opaque ID to this holding, never infer one from ticker/date."""
    if domain not in ("real", "paper"):
        raise ValueError("invalid lifecycle domain")
    key = position.get("position_id")
    if key is None:
        key = f"pos.{domain}.{uuid4().hex}"
        position["position_id"] = key
    if not isinstance(key, str) or not key:
        raise ValueError("invalid position_id")
    return key


def stage_real_event(event_type, before, after, *, reason=None,
                     request_id=None, actor_type="unspecified", execution=None,
                     judgment_id=None, followup_intents=()):
    """Stage one real event in the active batch; do not commit it here."""
    from real_ledger import REAL_LIFECYCLE_NAME, current_batch

    batch = current_batch()
    if batch is None:
        raise ValueError("lifecycle write requires active real transaction")
    position_id = ensure_position_id(after, "real")
    if before is not None and any(before.get(field) != after.get(field)
                                  for field in ("stop_loss", "target", "atr_stop_loss")):
        previous = before.get("risk_version", 0)
        if type(previous) is not int or previous < 0:
            raise ValueError("invalid real holding risk version")
        # A manual edit may emit both STOP_AMENDED and TARGET_AMENDED.
        # Both events use the same before-image and assign the same version.
        after["risk_version"] = previous + 1
    event = {
        "event_id": "evt.real." + uuid4().hex,
        "event_type": event_type,
        "domain": "real",
        "position_id": position_id,
        "symbol": after["symbol"],
        "recorded_at": datetime.now(_CHINA).isoformat(timespec="seconds"),
        "actor_type": actor_type,
        "request_id": request_id,
        "reason_missing": not isinstance(reason, str) or not reason.strip(),
        "before": None if before is None else {
            k: before.get(k) for k in _SNAPSHOT_FIELDS},
        "after": {k: after.get(k) for k in _SNAPSHOT_FIELDS},
    }
    if not event["reason_missing"]:
        event["rationale"] = reason
    if before is not None and not before.get("position_id"):
        event["tracking_started_here"] = True
    if execution is not None:
        event["execution"] = {
            k: execution[k] for k in (
                "action", "date", "executed_at", "price", "shares", "fill_identity")
            if k in execution}
    link = judgment_link(
        batch.store.root, "real", event["symbol"], judgment_id,
        executed_at=execution.get("executed_at") if execution is not None
        else event["recorded_at"])
    event.update(link)
    if execution is not None:
        execution.update(link)
        if execution.get("action") == "buy" and followup_intents:
            timing = link.get("timing_class")
            rationale = {
                "scope": "initial_entry" if before is None else "increase",
                "status": {
                    "contemporaneous": "linked_pre_execution_judgment",
                    "retrospective_explanation": "retrospective_only",
                }.get(timing, "timing_unverified" if link.get("judgment_id")
                      else "original_rationale_not_verified"),
                "judgment_link_status": link["judgment_link_status"],
            }
            if link.get("judgment_id"):
                rationale["judgment_id"] = link["judgment_id"]
                rationale["timing_class"] = timing
            event["entry_rationale_evidence"] = rationale
    if followup_intents:
        event["followup_intents"] = list(followup_intents)
    batch.append_jsonl(REAL_LIFECYCLE_NAME, event)
    return event


def stage_real_booking_event(plan, before, *, imported=False, reason=None,
                             request_id=None, judgment_id=None):
    """Stage execution identity and follow-up intents in the booking batch."""
    after, execution = plan["position"], plan["event"]
    if execution["action"] == "buy":
        opened = before is None
        kind = "POSITION_OPENED" if opened else "POSITION_INCREASED"
        intents = ("initial_exit_plan_review",) if opened else ("increased_position_review",)
    else:
        reduced = bool(plan["remaining_shares"])
        kind = "POSITION_REDUCED" if reduced else "POSITION_CLOSED"
        intents = ("sale_evaluation",
                   "remaining_position_review" if reduced else "closed_position_review")
    event = stage_real_event(
        "CONFIRMED_FILL_IMPORTED" if imported else kind,
        before, after, reason=reason, request_id=request_id,
        actor_type="confirmed_fill_import" if imported else "booking",
        execution=execution, judgment_id=judgment_id, followup_intents=intents)
    execution.update(position_id=event["position_id"], event_id=event["event_id"])
    return event


def audit_queue(root, lock, *, domain="all", since_date=None, unlinked_days=None):
    """Read existing evidence without recovering or changing either ledger."""
    import json
    from datetime import date
    from pathlib import Path
    from judgment_identity import (
        is_scoreable_forecast, matching_result, result_index, select_judgments)
    from ledger_recovery import RecoveryStore
    from real_ledger import REAL_LIFECYCLE_NAME, RealRecoveryStore

    def day(value):
        if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
            raise ValueError("invalid audit date")
        return value

    def instant(value):
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None:
            raise ValueError("timezone required for verified timing")
        return stamp

    if domain not in ("all", "real", "paper"):
        raise ValueError("invalid audit domain")
    if since_date is not None:
        day(since_date)
    if unlinked_days is not None:
        if isinstance(unlinked_days, bool) or not isinstance(unlinked_days, int) or unlinked_days < 1:
            raise ValueError("invalid unlinked_days")
    today = datetime.now(_CHINA).date().isoformat()
    root = Path(root)
    domains = ("real", "paper") if domain == "all" else (domain,)
    report = {
        "status": "ok", "domain": domain, "since_date": since_date, "as_of": today,
        "missing_sources": [], "legacy_rows_without_position_id": {},
        "timing_unverified": 0, "unlinked_executions": [], "retrospective_links": [],
        "unreviewed_closed_positions": [], "today_parameter_changes": [],
        "pending_deferred_actions": [], "due_unsettled_judgments": [],
        "recorded_booking_followups": [],
        "scope": "仅核对本地可见记录；无历史编号不补造，缺来源不等于无待办。调参默认只查今日。",
    }

    def rows(name, layout="jsonl"):
        path = root / name
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise ValueError("unsafe audit source")
        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            report["missing_sources"].append(name)
            return []
        if layout == "jsonl":
            values = [json.loads(line) for line in text.splitlines() if line.strip()]
        elif layout == "positions":
            doc = json.loads(text)
            values = doc.get("positions") if isinstance(doc, dict) else None
        else:
            values = json.loads(text)
        if not isinstance(values, list) or any(not isinstance(row, dict) for row in values):
            raise ValueError("invalid audit source")
        return values

    def in_scope(value, lower=None):
        try:
            value = day(value)
        except (TypeError, ValueError):
            return False
        return (lower is None or value >= lower) and value <= today

    with lock:
        for name in (RealRecoveryStore.JOURNAL, RecoveryStore.JOURNAL):
            pending = root / name
            if pending.exists() or pending.is_symlink():
                return dict(report, status="blocked", reason="ledger_recovery_required")
        judgments = rows("judgments.jsonl")
        results = result_index(rows("results.jsonl"))
        reviews = {(row.get("domain"), row["position_id"])
                   for row in rows("reviews.jsonl")
                   if isinstance(row.get("position_id"), str) and row["position_id"]}
        selected = select_judgments(judgments)
        judgments_by_id = {row["judgment_id"]: row for row in judgments
                           if "judgment_id" in row}
        for kind in domains:
            prefix = "paper_" if kind == "paper" else ""
            positions = rows(prefix + "positions.json", "positions")
            trades = rows("paper_trades.jsonl" if kind == "paper" else "trades.json",
                          "jsonl" if kind == "paper" else "list")
            report["legacy_rows_without_position_id"][kind] = {
                "positions": sum(not row.get("position_id") for row in positions),
                "executions": sum(not row.get("position_id") for row in trades
                                  if row.get("action") in ("buy", "sell")),
            }
            for row in trades:
                if (kind == "paper" and row.get("action") == "update_params"
                        and in_scope(row.get("date"), since_date or today)):
                    report["today_parameter_changes"].append(dict(row, domain="paper"))
                if row.get("action") not in ("buy", "sell") or not in_scope(row.get("date"), since_date):
                    continue
                evidence = {k: row.get(k) for k in
                            ("symbol", "action", "date", "shares", "position_id", "event_id")}
                evidence["domain"] = kind
                jid = row.get("judgment_id")
                judgment = judgments_by_id.get(jid) if isinstance(jid, str) else None
                if judgment is None or judgment.get("symbol") != row.get("symbol"):
                    report["unlinked_executions"].append(dict(
                        evidence, reason="missing_or_unverified_judgment"))
                else:
                    try:
                        late = instant(row.get("executed_at")) < instant(judgment.get("timestamp"))
                    except (TypeError, ValueError):
                        report["timing_unverified"] += 1
                    else:
                        if late:
                            report["retrospective_links"].append(dict(evidence, judgment_id=jid))
            for row in positions:
                identity = row.get("position_id")
                closed_day = row.get("closed_date") or row.get("closed")
                if (row.get("status") == "closed" and isinstance(identity, str) and identity
                        and in_scope(closed_day, since_date) and (kind, identity) not in reviews):
                    report["unreviewed_closed_positions"].append({
                        "domain": kind, "symbol": row.get("symbol"),
                        "position_id": identity, "closed_date": closed_day})
                pending = row.get("pending_action")
                if (kind == "paper" and row.get("status") == "active"
                        and isinstance(pending, dict) and pending.get("type") == "sell"
                        and in_scope(pending.get("trigger_date"), since_date)):
                    report["pending_deferred_actions"].append({
                        "symbol": row.get("symbol"), "position_id": identity, **{
                            k: pending.get(k) for k in ("intent", "trigger_date", "trigger_price")}})
        if "real" in domains:
            for event in rows(REAL_LIFECYCLE_NAME):
                if "followup_intents" in event and in_scope(
                        str(event.get("recorded_at", ""))[:10], since_date):
                    event_id = event.get("event_id")
                    position_id = event.get("position_id")
                    intents = event["followup_intents"]
                    allowed = {"initial_exit_plan_review", "increased_position_review",
                               "sale_evaluation", "remaining_position_review",
                               "closed_position_review"}
                    if (event.get("domain") != "real"
                            or not isinstance(event_id, str) or not event_id
                            or not isinstance(position_id, str) or not position_id
                            or not isinstance(intents, list) or not intents
                            or any(not isinstance(item, str) or item not in allowed
                                   for item in intents)
                            or len(set(intents)) != len(intents)):
                        raise ValueError("invalid booking follow-up evidence")
                    for work_kind in intents:
                        report["recorded_booking_followups"].append({
                            "domain": "real", "event_id": event_id,
                            "position_id": position_id, "symbol": event.get("symbol"),
                            "work_kind": work_kind, "recorded_at": event["recorded_at"],
                            "scope": "intent_recorded_not_execution_result",
                        })
                if (event.get("event_type") in (
                        "STOP_AMENDED", "TARGET_AMENDED", "TRAILING_STOP_RATCHETED")
                        and in_scope(str(event.get("recorded_at", ""))[:10], since_date or today)):
                    report["today_parameter_changes"].append(event)
        for judgment in selected.values():
            if not is_scoreable_forecast(judgment):
                continue
            kind = judgment.get("domain")
            if kind is None:
                kind = ("paper" if str(judgment.get("model_version") or "").startswith("paper-")
                        or judgment.get("source") == "paper-trade"
                        or str(judgment.get("state") or "").startswith("paper_") else "real")
            end = judgment.get("time_window_end")
            if kind in domains and in_scope(end, since_date) and matching_result(judgment, results) is None:
                report["due_unsettled_judgments"].append({
                    "domain": kind, "symbol": judgment.get("symbol"),
                    "judgment_id": judgment.get("judgment_id"), "window_end": end})
    if unlinked_days is not None:
        cutoff = (datetime.now(_CHINA).date() - timedelta(days=unlinked_days - 1)).isoformat()
        all_unlinked = report["unlinked_executions"]
        kept = [item for item in all_unlinked
                if not isinstance(item.get("date"), str) or item["date"] >= cutoff]
        report["unlinked_executions"] = kept
        report["unlinked_executions_total"] = len(all_unlinked)
        report["unlinked_executions_omitted"] = len(all_unlinked) - len(kept)
        report["unlinked_days"] = unlinked_days
    if report["missing_sources"]:
        report["status"] = "partial"
    return report


def _prepare_judgment(symbol, params):
    """Validate and normalize a request without a clock, ledger or write."""
    import math
    import re
    from datetime import date

    import request_receipts as receipts
    from judgment_identity import explicit_id

    if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}", symbol):
        raise ValueError("six-digit symbol required")
    allowed = {"request_id", "domain", "record_kind", "thesis", "invalidation",
               "evidence_dims", "direction", "probability", "time_window_end",
               "planned_entry", "stop_loss", "target", "corrects", "recommendation"}
    if not isinstance(params, dict) or set(params) - allowed:
        raise ValueError("unsupported judgment fields")
    request_id = receipts.request_key(params.get("request_id"))
    if request_id is None:
        raise ValueError("request_id required")
    domain, kind = params.get("domain"), params.get("record_kind")
    if domain not in ("real", "paper") or kind not in (
            "directional_forecast", "action_rationale"):
        raise ValueError("invalid judgment domain or record kind")

    def text(key, limit):
        value = params.get(key)
        if not isinstance(value, str) or not value.strip() or len(value) > limit:
            raise ValueError(f"invalid {key}")
        return value.strip()

    def day(value):
        if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
            raise ValueError("invalid judgment date")
        return value

    def finite(value):
        return (type(value) in (int, float) and math.isfinite(value))

    thesis, invalidation = text("thesis", 2000), text("invalidation", 1000)
    dims = params.get("evidence_dims")
    allowed_dims = {"technical", "capital_flow", "sector", "market", "macro_catalyst"}
    if not isinstance(dims, dict) or not dims or set(dims) - allowed_dims:
        raise ValueError("invalid evidence dimensions")
    evidence = {}
    for name, item in dims.items():
        if not isinstance(item, dict) or set(item) != {"as_of", "summary"}:
            raise ValueError("invalid datum provenance")
        summary = item["summary"]
        if not isinstance(summary, str) or not summary.strip() or len(summary) > 1000:
            raise ValueError("invalid evidence summary")
        evidence[name] = {"as_of": day(item["as_of"]), "summary": summary.strip()}

    prediction = {k: params.get(k) for k in ("direction", "probability", "time_window_end")}
    if kind == "directional_forecast":
        p = prediction["probability"]
        if (prediction["direction"] not in ("up", "down", "flat")
                or not finite(p) or not 0 <= p <= 1):
            raise ValueError("invalid forecast")
        day(prediction["time_window_end"])
    elif any(value is not None for value in prediction.values()):
        raise ValueError("action rationale cannot carry forecast fields")

    plan = {}
    for key in ("planned_entry", "stop_loss", "target"):
        value = params.get(key)
        if value is not None and (not finite(value) or value <= 0):
            raise ValueError(f"invalid {key}")
        plan[key] = value
    corrects = None
    if "corrects" in params:
        corrects = explicit_id({"judgment_id": params["corrects"]})

    arguments = {"symbol": symbol, "domain": domain, "record_kind": kind,
                 "thesis": thesis, "invalidation": invalidation,
                 "evidence_dims": evidence, **prediction, **plan,
                 "corrects": corrects}
    if "recommendation" in params:
        from gl_recommendations import normalize_recommendation
        arguments["recommendation"] = normalize_recommendation(
            params["recommendation"], domain=domain, plan=plan)
    return request_id, arguments


def _check_judgment_dates(arguments, today):
    if any(item["as_of"] > today for item in arguments["evidence_dims"].values()):
        raise ValueError("future evidence date")
    if (arguments["record_kind"] == "directional_forecast"
            and arguments["time_window_end"] <= today):
        raise ValueError("forecast window must end after registration date")


def judgment_record(root, lock, symbol, params, *, agent, model_version,
                    framework_hash):
    """Register evidence and a judgment without touching the trade ledgers."""
    import json
    from hashlib import sha256
    from pathlib import Path

    import request_receipts as receipts
    from judgment_identity import select_judgments
    from ledger_batch import LedgerBatch
    from ledger_guard import recovered_access
    from ledger_io import atomic_write_bytes

    request_id, arguments = _prepare_judgment(symbol, params)
    domain = arguments["domain"]
    kind = arguments["record_kind"]
    corrects = arguments["corrects"]
    digest = receipts.fingerprint("judgment_record", arguments)
    root = Path(root)
    names = {"paper_positions.json", "paper_trades.jsonl", "paper_account.json",
             "judgments.jsonl"}
    with recovered_access(root, names, lock) as store:
        batch = LedgerBatch(store)
        raw_receipts = batch.read_bytes("decision_receipts.json")
        receipt_book = {} if raw_receipts is None else json.loads(raw_receipts)
        previous = receipts.lookup(receipt_book, request_id, digest)
        if previous is not None:
            return previous

        now = datetime.now(_CHINA)
        today = now.date().isoformat()
        # A valid replay may arrive after the original forecast deadline.
        # Never move this time-sensitive check before receipts.lookup().
        _check_judgment_dates(arguments, today)
        raw = batch.read_bytes("judgments.jsonl")
        existing = [json.loads(line) for line in (raw or b"").splitlines() if line.strip()]
        if any(not isinstance(row, dict) for row in existing):
            raise ValueError("invalid judgment ledger")

        identity = f"jdg.{domain}.{uuid4().hex}"
        evidence_path = f"decision_snapshots/{identity}.json"
        row = {**arguments, "schema_version": 2, "judgment_id": identity,
               "timestamp": now.isoformat(timespec="microseconds"),
               "timing_class": "contemporaneous" if kind == "directional_forecast"
                               else "not_applicable",
               "source": "plugin-direct", "agent": agent, "model_version": model_version,
               "framework_hash": framework_hash, "evidence": evidence_path}
        if corrects is None:
            row.pop("corrects")
        else:
            parent = next((item for item in existing
                           if item.get("judgment_id") == corrects), None)
            if (parent is None or parent.get("domain") != domain
                    or parent.get("record_kind", "directional_forecast") != kind):
                raise ValueError("correction domain or record kind mismatch")

        if "recommendation" in row:
            from gl_recommendations import validate_new_recommendation
            validate_new_recommendation(existing, row, today=today)
        payload = json.dumps(row, ensure_ascii=False, sort_keys=True,
                             allow_nan=False).encode("utf-8")
        row["evidence_sha256"] = sha256(payload).hexdigest()
        select_judgments([*existing, row])
        result = {"status": "recorded", "judgment_id": identity,
                  "record_kind": kind, "evidence": evidence_path,
                  "evidence_sha256": row["evidence_sha256"]}
        batch.append_jsonl("judgments.jsonl", row)
        batch.stage_json("decision_receipts.json",
                         receipts.record(receipt_book, request_id, digest, result))
        folder = root / "decision_snapshots"
        if folder.is_symlink() or (folder.exists() and not folder.is_dir()):
            raise ValueError("unsafe evidence directory")
        folder.mkdir(exist_ok=True)
        # An interrupted commit can leave an unreferenced snapshot. It is not
        # a registered judgment and must never be used as one.
        atomic_write_bytes(root / evidence_path, payload)
        batch.commit()
        return result


def review_submit(root, lock, params):
    """Record a process review; only complete holding histories yield PnL."""
    import json
    from datetime import date
    from decimal import Decimal
    from pathlib import Path

    import request_receipts as receipts
    from ledger_batch import LedgerBatch
    from ledger_guard import recovered_access
    from real_ledger import REAL_LIFECYCLE_NAME, RealRecoveryStore

    allowed = {"request_id", "domain", "position_id", "event_id", "plan_adherence",
               "thesis_verification", "lesson_hypothesis", "competing_explanation"}
    if not isinstance(params, dict) or set(params) - allowed:
        raise ValueError("unsupported review fields")

    def text(key, limit, *, optional=False):
        value = params.get(key)
        if value is None and optional:
            return None
        if not isinstance(value, str) or not value.strip() or len(value) > limit:
            raise ValueError(f"invalid {key}")
        return value.strip()

    request_id = receipts.request_key(params.get("request_id"))
    domain, adherence = params.get("domain"), params.get("plan_adherence")
    if request_id is None or domain not in ("real", "paper"):
        raise ValueError("review requires request_id and domain")
    if adherence not in ("followed_plan", "broke_plan", "unknown"):
        raise ValueError("invalid plan adherence")
    identity = text("position_id", 128, optional=True)
    event_id = text("event_id", 128, optional=True)
    if (identity is None) == (event_id is None):
        raise ValueError("supply exactly one position_id or event_id")
    verification = text("thesis_verification", 120)
    lesson = text("lesson_hypothesis", 2000)
    competing = text("competing_explanation", 2000, optional=True)
    digest = receipts.fingerprint("review_submit", {
        "domain": domain, "position_id": identity, "event_id": event_id,
        "plan_adherence": adherence, "thesis_verification": verification,
        "lesson_hypothesis": lesson, "competing_explanation": competing})

    def objects(raw, *, lines=False, wrapper=False):
        if raw is None:
            return []
        if lines:
            rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
        else:
            rows = json.loads(raw)
            if wrapper and isinstance(rows, dict):
                rows = rows.get("positions")
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError("invalid review source")
        return rows

    def money(value):
        if type(value) not in (int, float):
            raise ValueError("invalid review amount")
        amount = Decimal(str(value))
        if not amount.is_finite():
            raise ValueError("invalid review amount")
        return amount

    root = Path(root)
    paper_names = {"paper_positions.json", "paper_trades.jsonl",
                   "paper_account.json", "judgments.jsonl"}
    with recovered_access(root, paper_names, lock) as store:
        batch = LedgerBatch(store)
        receipt_raw = batch.read_bytes("decision_receipts.json")
        book = {} if receipt_raw is None else json.loads(receipt_raw)
        old = receipts.lookup(book, request_id, digest)
        if old is not None:
            return old

        if domain == "real":
            real = RealRecoveryStore(root, {"positions.json", "trades.json", "account.json"})
            if real.journal.exists() or real.journal.is_symlink():
                return {"status": "blocked", "reason": "real_ledger_recovery_required"}
            positions = objects(real._read("positions.json"), wrapper=True)
            trades = objects(real._read("trades.json"))
            events = objects(real._read(REAL_LIFECYCLE_NAME), lines=True)
        else:
            positions = objects(batch.read_bytes("paper_positions.json"), wrapper=True)
            trades = objects(batch.read_bytes("paper_trades.jsonl"), lines=True)
            events = trades

        if event_id is not None:
            linked = [row for row in events if row.get("event_id") == event_id]
            if len(linked) != 1 or not linked[0].get("position_id"):
                raise ValueError("review event missing or ambiguous")
            identity = linked[0]["position_id"]
        matching = [row for row in positions if row.get("position_id") == identity]
        if len(matching) != 1 or matching[0].get("status") != "closed":
            raise ValueError("review requires one identified closed position")
        position = matching[0]
        reviews = objects(batch.read_bytes("reviews.jsonl"), lines=True)
        if any(row.get("domain") == domain and row.get("position_id") == identity
               for row in reviews):
            return {"status": "conflict", "reason": "position_already_reviewed"}

        executions = [row for row in trades if row.get("position_id") == identity
                      and row.get("action") in ("buy", "sell")]
        balance, pnl = 0, Decimal(0)
        complete = bool(executions) and executions[0]["action"] == "buy"
        try:
            for index, row in enumerate(executions):
                quantity = row.get("shares")
                if (row.get("symbol") != position.get("symbol")
                        or type(quantity) is not int or quantity <= 0
                        or row.get("tracking_started_here")):
                    raise ValueError("incomplete position execution history")
                if row["action"] == "buy":
                    balance += quantity
                else:
                    balance -= quantity
                    pnl += money(row.get("pnl"))
                if balance < 0 or (balance == 0 and index + 1 < len(executions)):
                    raise ValueError("inconsistent holding sequence")
            complete = complete and balance == 0
        except (ValueError, ArithmeticError):
            complete = False
        net_pnl = float(pnl) if complete else None
        changes = [row for row in events if row.get("position_id") == identity and (
            row.get("event_type") in ("STOP_AMENDED", "TARGET_AMENDED", "TRAILING_STOP_RATCHETED")
            or row.get("action") == "update_params")]
        entries = [row for row in events if row.get("position_id") == identity
                   and row.get("event_type") == "POSITION_OPENED"]
        planned_r = None
        if complete and len(entries) == 1:
            opened = entries[0].get("after") or {}
            try:
                entry_cost, initial_stop = money(opened.get("cost")), money(opened.get("stop_loss"))
                qty = opened.get("shares")
                if type(qty) is int and qty > 0 and entry_cost > initial_stop > 0:
                    planned_r = float((entry_cost - initial_stop) * qty)
            except (ValueError, ArithmeticError):
                pass
        if complete and domain == "paper":
            opened = executions[0]
            try:
                stop = money(opened.get("initial_stop_loss"))
                debit = money(opened.get("cash_debit"))
                risk = debit - stop * opened["shares"]
                if stop > 0 and risk > 0:
                    planned_r = float(risk)
            except (ValueError, ArithmeticError):
                pass
        entry_day = position.get("entry_date")
        closed_day = position.get("closed_date") or position.get("closed")
        try:
            hold_days = (date.fromisoformat(closed_day) - date.fromisoformat(entry_day)).days
            if hold_days < 0:
                hold_days = None
        except (TypeError, ValueError):
            hold_days = None
        quadrant = None
        if complete and pnl != 0:
            quadrant = {
                ("followed_plan", True): "compliant_win",
                ("followed_plan", False): "compliant_loss",
                ("broke_plan", True): "lucky_violation",
                ("broke_plan", False): "violation_loss",
            }.get((adherence, pnl > 0))
        row = {
            "review_id": f"rev.{domain}.{uuid4().hex}", "request_id": request_id,
            "domain": domain, "position_id": identity, "symbol": position["symbol"],
            "recorded_at": datetime.now(_CHINA).isoformat(timespec="microseconds"),
            "process_evaluation": {"plan_adherence": adherence},
            "thesis_verification": verification, "lesson_hypothesis": lesson,
            "competing_explanation": competing, "quadrant": quadrant,
            "facts_digest": {
                "entry_date": entry_day, "closed_date": closed_day, "hold_days": hold_days,
                "net_pnl": net_pnl, "execution_history_complete": complete,
                "planned_r_amount": planned_r,
                "planned_r_scope": "opening cost-to-stop risk; excludes estimated exit fees",
                "realized_r_multiple": None if not planned_r else round(net_pnl / planned_r, 4),
                "parameter_amendment_count": len(changes),
                "linked_judgment_ids": sorted({item["judgment_id"] for item in executions
                    if isinstance(item.get("judgment_id"), str) and item["judgment_id"]}),
                "deferred_sell_count": sum(item.get("exec_type") == "deferred_sell"
                                          for item in executions),
            },
        }
        # One observation per closed holding. Net PnL already includes fees.
        group = position.get("group")
        row["execution_group"] = (
            "real" if domain == "real" else
            "paper:" + group if group in ("exp", "ctrl_a", "ctrl_b") else None)
        fees_total = Decimal(0)
        buy_debit = Decimal(0)
        fees_known = buys_known = complete
        delay = {}
        unknown_delay_class = 0
        for trade in executions:
            side = trade["action"]
            try:
                qty = trade["shares"]
                if type(qty) is not int or qty <= 0:
                    raise ValueError("invalid quantity")
                price = money(trade.get("price"))
                if price <= 0:
                    raise ValueError("invalid price")
                gross = price * qty
                # Prefer saved actual fees, then the recorded fee-engine result.
                if "fees_actual_total" in trade:
                    fee = money(trade["fees_actual_total"])
                elif isinstance(trade.get("fees"), dict):
                    fee = money(trade["fees"].get("total_fee"))
                elif side == "buy":
                    fee = money(trade.get("cash_debit")) - gross
                else:
                    fee = gross - money(trade.get("cash_credit"))
                fee = fee.quantize(Decimal("0.01"))
                if fee < 0:
                    raise ValueError("negative implied fee")
                fees_total += fee
                if side == "buy":
                    buy_debit += gross + fee
            except (ValueError, TypeError, ArithmeticError):
                fees_known = False
                if side == "buy":
                    buys_known = False
            label = trade.get("slippage_class")
            if label is None and trade.get("exec_type") != "deferred_sell":
                continue
            if label not in ("exec_delayed", "delayed_execution") or side != "sell":
                unknown_delay_class += 1
                continue
            item = delay.setdefault(label, {"events": 0, "measured": 0, "sum": Decimal(0)})
            item["events"] += 1
            try:
                trigger, actual = money(trade.get("trigger_price")), money(trade.get("price"))
                qty = trade.get("shares")
                if min(trigger, actual) <= 0 or type(qty) is not int or qty <= 0:
                    raise ValueError("invalid delay evidence")
                item["sum"] += (trigger - actual) * qty
                item["measured"] += 1
            except (ValueError, ArithmeticError):
                pass
        row["facts_digest"].update(
            fees_total=float(fees_total) if fees_known else None,
            buy_debit_total=float(buy_debit) if buys_known and buy_debit > 0 else None,
            net_return_on_buy_debit=float(pnl / buy_debit)
                if complete and buys_known and buy_debit > 0 else None,
            delay_by_recorded_class={
                label: {"events": item["events"], "measured": item["measured"],
                        "signed_cost": float(item["sum"])
                            if item["events"] == item["measured"] else None}
                for label, item in delay.items()},
            unclassified_delay_events=unknown_delay_class,
            execution_metric_scope="closed holding; cumulative buy debit, not time-weighted; "
                                   "positive sell delay cost is adverse; recorded events only")
        result = {"status": "recorded", "review": row}
        batch.append_jsonl("reviews.jsonl", row)
        batch.stage_json("decision_receipts.json",
                         receipts.record(book, request_id, digest, result))
        batch.commit()
        return result


def judgment_link(root, domain, symbol, judgment_id, *, executed_at=None):
    """Describe a link under the caller's ledger lock; never repair or write."""
    import json
    from pathlib import Path

    from judgment_identity import explicit_id, select_judgments
    from ledger_recovery import RecoveryStore

    if judgment_id is None:
        return {"judgment_link_status": "missing"}
    try:
        identity = explicit_id({"judgment_id": judgment_id})
        root = Path(root)
        journal = root / RecoveryStore.JOURNAL
        path = root / "judgments.jsonl"
        if journal.exists() or journal.is_symlink() or path.is_symlink():
            return {"judgment_link_status": "source_unavailable"}
        rows = [json.loads(line) for line in
                path.read_text(encoding="utf-8").splitlines() if line.strip()]
        if any(not isinstance(row, dict) for row in rows):
            return {"judgment_link_status": "source_unavailable"}
        select_judgments(rows)
        match = next((row for row in rows if row.get("judgment_id") == identity), None)
        if match is None:
            return {"judgment_link_status": "not_found"}
        kind = match.get("domain")
        if kind is None:
            kind = ("paper" if str(match.get("model_version") or "").startswith("paper-")
                    or match.get("source") == "paper-trade"
                    or str(match.get("state") or "").startswith("paper_") else "real")
        if kind != domain or match.get("symbol") != symbol:
            return {"judgment_link_status": "scope_mismatch"}
    except FileNotFoundError:
        return {"judgment_link_status": "source_unavailable"}
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return {"judgment_link_status": "invalid_or_unverified"}

    timing = "unverified"
    try:
        recorded = datetime.fromisoformat(match["timestamp"])
        executed = datetime.fromisoformat(executed_at)
        if recorded.utcoffset() is not None and executed.utcoffset() is not None:
            if executed < recorded:
                timing = "retrospective_explanation"
            elif executed > recorded and match.get("source") == "plugin-direct":
                timing = "contemporaneous"
    except (ValueError, TypeError, KeyError, OverflowError):
        pass
    return {"judgment_id": identity, "judgment_link_status": "linked",
            "timing_class": timing}


_JUDGMENT_COMPACT_FIELDS = (
    "judgment_id", "timestamp", "symbol", "domain", "record_kind",
    "direction", "probability", "time_window_end", "planned_entry",
    "stop_loss", "target", "thesis", "invalidation", "timing_class", "agent",
)
_JUDGMENT_FULL_EXTRA_FIELDS = (
    "evidence_dims", "evidence", "evidence_sha256",
    "model_version", "framework_hash", "schema_version", "source",
)


def _infer_judgment_domain(row):
    kind = row.get("domain")
    if kind in ("real", "paper"):
        return kind
    if (str(row.get("model_version") or "").startswith("paper-")
            or row.get("source") == "paper-trade"
            or str(row.get("state") or "").startswith("paper_")):
        return "paper"
    return "real"


def _judgment_local_date(row):
    ts = row.get("timestamp")
    if not isinstance(ts, str) or not ts.strip():
        return None
    try:
        dt = datetime.fromisoformat(ts)
        if dt.utcoffset() is not None:
            dt = dt.astimezone(_CHINA)
        return dt.strftime("%Y-%m-%d")
    except ValueError:
        return ts[:10] if len(ts) >= 10 else None


def _project_judgment_row(row, *, include_full=False):
    fields = _JUDGMENT_COMPACT_FIELDS + (_JUDGMENT_FULL_EXTRA_FIELDS if include_full else ())
    out = {k: row.get(k) for k in fields}
    if "recommendation" in row:
        out["recommendation"] = row["recommendation"]
    if out.get("domain") not in ("real", "paper"):
        out["domain"] = _infer_judgment_domain(row)
    return out


def judgment_list(root, lock, *, date=None, start_date=None, end_date=None,
                  symbol=None, domain=None, record_kind=None, judgment_id=None,
                  limit=20, offset=0, full=False, recommendation_date=None):
    """判断账本查询；可选当日建仓复核视图，不执行交易或发信。"""
    import json
    from datetime import date as _date
    from pathlib import Path

    def _check_day(val, name):
        if val is None or val == "":
            return None
        if not isinstance(val, str) or _date.fromisoformat(val).isoformat() != val:
            raise ValueError(f"invalid {name}")
        return val

    if type(full) is not bool:
        raise ValueError("full must be boolean")
    if type(limit) is not int or limit < 1 or limit > 100:
        raise ValueError("limit must be int in [1, 100]")
    if type(offset) is not int or offset < 0:
        raise ValueError("offset must be non-negative int")

    day = _check_day(date, "date")
    s_day = _check_day(start_date, "start_date")
    e_day = _check_day(end_date, "end_date")
    if day is not None:
        s_day = day
        e_day = day
    if s_day and e_day and s_day > e_day:
        raise ValueError("start_date > end_date")

    if domain is not None and domain != "" and domain not in ("real", "paper"):
        raise ValueError("invalid domain")
    if record_kind is not None and record_kind != "" and record_kind not in (
            "directional_forecast", "action_rationale"):
        raise ValueError("invalid record_kind")
    sym = str(symbol).strip() if symbol is not None and str(symbol).strip() else None
    jid = str(judgment_id).strip() if judgment_id is not None and str(judgment_id).strip() else None

    root = Path(root)
    path = root / "judgments.jsonl"
    if path.is_symlink():
        raise ValueError("judgments symlink not allowed")

    rec_day = _check_day(recommendation_date, "recommendation_date")
    if rec_day is not None:
        if (s_day or e_day or jid or record_kind or full
                or domain not in (None, "", "real")):
            raise ValueError("recommendation view does not accept historical filters")
        if rec_day != datetime.now(_CHINA).date().isoformat():
            raise ValueError("entry watch view requires current China date")
    skipped_malformed = 0
    rows = []
    source_mtime = None
    with lock.acquire(timeout=2):
        if rec_day is not None:
            from ledger_recovery import RecoveryStore
            from real_ledger import RealRecoveryStore
            from gl_recommendations import entry_view
            for journal_name in (RecoveryStore.JOURNAL, RealRecoveryStore.JOURNAL):
                journal_path = root / journal_name
                if journal_path.exists() or journal_path.is_symlink():
                    return {"status": "blocked", "reason": "ledger_recovery_required"}
            try:
                position_path = root / "positions.json"
                trades_path = root / "trades.json"
                for source_path in (path, position_path, trades_path):
                    if source_path.is_symlink() or not source_path.is_file():
                        return {"status": "unavailable", "reason": "recommendation_source_missing"}
                source_rows = [json.loads(line) for line in
                               path.read_text(encoding="utf-8").splitlines() if line.strip()]
                position_doc = json.loads(position_path.read_text(encoding="utf-8"))
                trade_rows = json.loads(trades_path.read_text(encoding="utf-8"))
                if not isinstance(position_doc, dict):
                    raise ValueError("invalid positions document")
                entries = entry_view(
                    source_rows, valid_on=rec_day,
                    positions=position_doc.get("positions"), trades=trade_rows)
                session_records = len(entries)
                if sym:
                    entries = [item for item in entries if item["symbol"] == sym]
                page = entries[offset:offset + limit]
                return {
                    "status": "ok",
                    "view": "entry_watch",
                    "valid_on": rec_day,
                    "session_records": session_records,
                    "coverage": ("structured_records_only" if session_records
                                 else "no_structured_records"),
                    "total_matched": len(entries), "returned": len(page),
                    "offset": offset,
                    "next_offset": offset + len(page) if offset + len(page) < len(entries) else None,
                    "items": page,
                    "scope": "entry_review_only_not_trade_authorization",
                    "calendar_verified": False,
                }
            except (OSError, ValueError, TypeError, KeyError, OverflowError):
                return {"status": "unavailable", "reason": "recommendation_evidence_unverified"}
        if not path.exists():
            return {
                "status": "ok",
                "source_file": "judgments.jsonl",
                "source_mtime": None,
                "total_matched": 0,
                "returned": 0,
                "offset": offset,
                "skipped_malformed": 0,
                "items": [],
                "scope": "recorded_snapshot_only_not_current_validity",
            }
        source_mtime = datetime.fromtimestamp(path.stat().st_mtime, _CHINA).isoformat(timespec="seconds")
        for idx, raw in enumerate(path.read_text(encoding="utf-8").splitlines()):
            if not raw.strip():
                continue
            try:
                obj = json.loads(raw)
            except ValueError:
                skipped_malformed += 1
                continue
            if not isinstance(obj, dict):
                skipped_malformed += 1
                continue
            rows.append((idx, obj))

    if jid is not None:
        match = next((obj for _, obj in reversed(rows) if obj.get("judgment_id") == jid), None)
        items = [_project_judgment_row(match, include_full=True)] if match is not None else []
        return {
            "status": "ok",
            "source_file": "judgments.jsonl",
            "source_mtime": source_mtime,
            "total_matched": len(items),
            "returned": len(items),
            "offset": 0,
            "skipped_malformed": skipped_malformed,
            "items": items,
            "scope": "recorded_snapshot_only_not_current_validity",
        }

    matched = []
    for idx, obj in rows:
        if sym and str(obj.get("symbol") or "").strip() != sym:
            continue
        if domain and _infer_judgment_domain(obj) != domain:
            continue
        if record_kind and obj.get("record_kind") != record_kind:
            continue
        if s_day or e_day:
            local_d = _judgment_local_date(obj)
            if not local_d:
                continue
            if s_day and local_d < s_day:
                continue
            if e_day and local_d > e_day:
                continue
        matched.append((idx, obj))

    matched.sort(key=lambda item: (str(item[1].get("timestamp") or ""), item[0]), reverse=True)
    total = len(matched)
    page = matched[offset:offset + limit]
    return {
        "status": "ok",
        "source_file": "judgments.jsonl",
        "source_mtime": source_mtime,
        "total_matched": total,
        "returned": len(page),
        "offset": offset,
        "skipped_malformed": skipped_malformed,
        "items": [_project_judgment_row(obj, include_full=full) for _, obj in page],
        "scope": "recorded_snapshot_only_not_current_validity",
    }
