"""Explicit exit-plan confirmation; sell_check never uses this write path."""
import json
import os
import tempfile
from datetime import date, datetime
from pathlib import Path

from filelock import Timeout

from sell_checker import (
    _CHINA, _PLAN_FILES, _number, _read_evidence_rows, _time,
    read_position_snapshot, select_exit_plan,
)


_REQUIRED = frozenset({
    "position_id", "expected_version", "thesis", "invalidation",
    "hard_stop", "confirmation",
})
_OPTIONAL = frozenset({
    "structure_review", "structure_price", "catalyst_review_date",
    "target", "target_action", "target_shares",
})
_ACTIONS = ("review", "reduce", "exit", "review_protection")
_AUTONOMOUS_REASONS = (
    "initial_plan_sync",
    "target_reached_trend_extend",
    "trail_profit_lock",
    "structure_tighten",
    "catalyst_refresh",
    "daily_review_sync",
)
_DIFF_FIELDS = (
    "hard_stop", "confirmation", "target", "target_action",
    "target_shares", "structure_price", "structure_review",
    "catalyst_review_date", "thesis", "invalidation",
)


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and len(value) <= 2000


def _validated(params):
    if not isinstance(params, dict) or not _REQUIRED <= params.keys():
        return None
    if params.keys() - (_REQUIRED | _OPTIONAL):
        return None
    row = dict(params)
    if (not all(_text(row[key]) for key in ("position_id", "thesis", "invalidation"))
            or type(row["expected_version"]) is not int or row["expected_version"] < 0
            or not _number(row["hard_stop"], positive=True)
            or row["confirmation"] not in ("intraday", "close")):
        return None
    if "structure_review" in row and not _text(row["structure_review"]):
        return None
    if "structure_price" in row and (
        not _number(row["structure_price"], positive=True)
        or row["structure_price"] <= row["hard_stop"]
        or not _text(row.get("structure_review"))
    ):
        return None
    if "catalyst_review_date" in row:
        value = row["catalyst_review_date"]
        if not isinstance(value, str):
            return None
        try:
            if date.fromisoformat(value).isoformat() != value:
                return None
        except ValueError:
            return None
    if ("target" in row) != ("target_action" in row):
        return None
    if "target" in row and (not _number(row["target"], positive=True)
                            or row["target"] <= row["hard_stop"]
                            or row["target_action"] not in _ACTIONS):
        return None
    if row.get("target_action") == "reduce":
        if type(row.get("target_shares")) is not int or row["target_shares"] <= 0:
            return None
    elif "target_shares" in row:
        return None
    return row


def validate_proposal_against_prev(root, *, domain, position, prev_plan, row, today_iso):
    """Shared validation for submit_review and confirm_exit_plan (no autonomous ratchet check)."""
    if (row.get("target_action") == "reduce"
            and isinstance(position, dict)
            and type(position.get("shares")) is int
            and row["target_shares"] >= position["shares"]):
        return {
            "status": "rejected",
            "reason": "reduction_must_be_partial",
            "message": "目标减仓股数必须小于当前持仓股数",
        }
    prev_cat = prev_plan.get("catalyst_review_date") if isinstance(prev_plan, dict) else None
    new_cat = row.get("catalyst_review_date")
    pid = position.get("position_id") if isinstance(position, dict) else row.get("position_id")
    try:
        from gl_catalyst_review import check_plan_catalyst_transition
    except ImportError:
        # Fallback for stripped test fixtures that do not copy gl_catalyst_review.py.
        if prev_cat is None:
            if new_cat and new_cat < today_iso:
                return {
                    "status": "rejected",
                    "reason": "catalyst_review_date_in_past",
                    "message": "新设催化复核日期不得早于今日",
                }
            return None
        if new_cat == prev_cat:
            return None
        if new_cat is None:
            return {
                "status": "rejected",
                "reason": "catalyst_silent_clear_forbidden",
                "message": "历史催化事项尚未核销，禁止在退出计划中静默清空日期",
            }
        if new_cat < today_iso:
            return {
                "status": "rejected",
                "reason": "catalyst_review_date_in_past",
                "message": "禁止将催化复核日期改为其他过去日期",
            }
        return {
            "status": "rejected",
            "reason": "unresolved_catalyst_date_overwrite_forbidden",
            "message": "原催化事项尚未核销或独立建档，不得直接改期替代复核",
        }
    return check_plan_catalyst_transition(
        root, domain=domain, position_id=pid,
        prev_cat=prev_cat, new_cat=new_cat, today_iso=today_iso,
    )


def _replace_history(path, rows):
    text = "".join(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n"
                   for row in rows)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent,
            prefix=".exit-plan-", suffix=".tmp", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            try:
                temporary.unlink()
            except OSError:
                pass


def confirm_exit_plan(root, lock, *, domain, symbol, params,
                      now=lambda: datetime.now(_CHINA), approval_ref=None,
                      autonomous=False, reason_code=None, basis_summary=None):
    """Called only by a separately authorized confirmation command."""
    row = _validated(params)
    if domain not in ("real", "paper") or row is None or not isinstance(autonomous, bool):
        return {"status": "rejected", "reason": "invalid_exit_plan_parameters",
                "message": "退出计划参数不合法，请核对必填字段与取值范围"}
    if autonomous:
        if not isinstance(reason_code, str) or reason_code not in _AUTONOMOUS_REASONS:
            return {"status": "rejected", "reason": "autonomous_reason_code_required",
                    "message": "自主棘轮模式必须提供合法 reason_code",
                    "allowed_reason_codes": list(_AUTONOMOUS_REASONS)}
    elif reason_code is not None and (
            not isinstance(reason_code, str) or not reason_code.strip()
            or len(reason_code.strip()) > 64):
        return {"status": "rejected", "reason": "invalid_exit_plan_parameters",
                "message": "reason_code 参数不合法"}
    if basis_summary is not None and (
            not isinstance(basis_summary, str) or not basis_summary.strip()
            or len(basis_summary.strip()) > 500):
        return {"status": "rejected", "reason": "invalid_exit_plan_parameters",
                "message": "basis_summary 参数不合法"}
    if approval_ref is not None:
        import re
        if (not isinstance(approval_ref, str)
                or re.fullmatch(r"followup\.[0-9a-f]{64}", approval_ref) is None):
            return {"status": "rejected", "reason": "invalid_plan_approval_reference",
                    "message": "计划审批引用编号格式不合法"}
    expected = row.pop("expected_version")
    root = Path(root)
    try:
        with lock.acquire(timeout=2):
            snapshot = read_position_snapshot(root, lock, domain=domain, symbol=symbol)
            if snapshot["status"] != "ok":
                return snapshot
            position = snapshot["position"]
            if not snapshot["identity_known"] or position.get("position_id") != row["position_id"]:
                return {"status": "blocked", "reason": "position_identity_changed_or_unknown"}
            if row.get("target_action") == "reduce" and row["target_shares"] >= position["shares"]:
                return {"status": "rejected", "reason": "reduction_must_be_partial",
                        "message": "目标减仓股数必须小于当前持仓股数"}

            path = root / _PLAN_FILES[domain]
            source = _read_evidence_rows(path, jsonl=True)
            if source["status"] == "unavailable":
                return {"status": "blocked", "reason": "exit_plan_history_unreadable"}
            history = source["rows"] or []
            if approval_ref is not None:
                previous = [item for item in history if item.get("approval_ref") == approval_ref]
                if previous:
                    if (len(previous) != 1 or previous[0].get("domain") != domain
                            or previous[0].get("symbol") != symbol
                            or previous[0].get("state") != "confirmed"
                            or previous[0].get("version") != expected + 1
                            or any(previous[0].get(k) != v for k, v in row.items())):
                        return {"status": "conflict", "reason": "plan_approval_reference_conflict"}
                    return {"status": "confirmed", "plan": previous[0], "replayed": True,
                            "scope": "original_plan_receipt_not_current_monitoring_state"}
            stamp = now()
            today_iso = stamp.astimezone(_CHINA).date().isoformat()
            selected = select_exit_plan(history, position, as_of=stamp)
            if selected["status"] == "unavailable":
                return {"status": "blocked", "reason": selected["reason"]}
            revisions = [
                item for item in history
                if item.get("domain") == domain
                and item.get("position_id") == row["position_id"]
                and item.get("state") == "confirmed"
            ]
            if any(_time(item["effective_at"]) > stamp for item in revisions):
                return {"status": "blocked", "reason": "future_revision_or_clock_regression"}
            current = max((item["version"] for item in revisions), default=0)
            if current != expected:
                return {"status": "conflict", "reason": "exit_plan_revision_changed",
                        "current_version": current}
            prev_plan = max(revisions, key=lambda item: item["version"]) if revisions else None
            proposal_issue = validate_proposal_against_prev(
                root, domain=domain, position=position, prev_plan=prev_plan,
                row=row, today_iso=today_iso,
            )
            if proposal_issue is not None:
                return proposal_issue
            changes = {}
            if prev_plan is not None:
                for field in _DIFF_FIELDS:
                    old_val = prev_plan.get(field)
                    new_val = row.get(field)
                    if old_val != new_val:
                        changes[field] = {"from": old_val, "to": new_val}
            if autonomous:
                if prev_plan is not None:
                    if row["hard_stop"] < prev_plan["hard_stop"]:
                        return {
                            "status": "rejected",
                            "reason": "autonomous_hard_stop_lowering_forbidden",
                            "previous_version": prev_plan["version"],
                            "previous_hard_stop": prev_plan["hard_stop"],
                            "requested_hard_stop": row["hard_stop"],
                            "hint": "自主棘轮模式仅允许维持或上移 hard_stop；下调止损须经用户明确确认并传 confirm=true",
                        }
                    if prev_plan.get("confirmation") == "intraday" and row["confirmation"] == "close":
                        return {
                            "status": "rejected",
                            "reason": "autonomous_confirmation_relaxation_forbidden",
                            "previous_version": prev_plan["version"],
                            "previous_confirmation": "intraday",
                            "requested_confirmation": "close",
                            "hint": "自主棘轮模式禁止将盘中确认(intraday)放宽为收盘确认(close)；须用户明确确认 confirm=true",
                        }
                    if not changes:
                        return {
                            "status": "unchanged",
                            "plan": prev_plan,
                            "current_version": current,
                            "scope": "exit_plan_already_matches_no_new_version_written",
                        }
                else:
                    ledger_stop = position.get("stop_loss")
                    if _number(ledger_stop, positive=True) and row["hard_stop"] < ledger_stop:
                        return {
                            "status": "rejected",
                            "reason": "autonomous_hard_stop_below_ledger_stop",
                            "ledger_stop_loss": ledger_stop,
                            "requested_hard_stop": row["hard_stop"],
                            "hint": "首版自主退出计划的 hard_stop 不得低于持仓账本既有 stop_loss；如需下调须用户确认 confirm=true",
                        }
            recorded = dict(
                row, domain=domain, symbol=symbol, state="confirmed",
                version=current + 1, confirmed_at=stamp.isoformat(),
                effective_at=stamp.isoformat(),
                revision_mode="autonomous_ratchet" if autonomous else "human_confirmed",
            )
            if reason_code is not None:
                recorded["reason_code"] = reason_code.strip()
            if basis_summary is not None:
                recorded["basis_summary"] = basis_summary.strip()
            if approval_ref is not None:
                recorded["approval_ref"] = approval_ref
            _replace_history(path, history + [recorded])
            result_payload = {
                "status": "confirmed",
                "plan": recorded,
                "previous_version": prev_plan["version"] if prev_plan is not None else 0,
                "changes": changes,
                "scope": "exit_plan_only_no_position_or_ledger_changes",
            }
            review_day = row.get("catalyst_review_date")
            if review_day and review_day < today_iso:
                result_payload["inherited_overdue_catalyst_date"] = review_day
            return result_payload
    except Timeout:
        return {"status": "blocked", "reason": "ledger_busy"}
    except (OSError, ValueError, OverflowError):
        return {"status": "unavailable", "reason": "exit_plan_not_confirmed"}