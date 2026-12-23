"""Scoped interpretation of an injected existing gate, not a new policy engine.

No thresholds, production paths, network or ledger writes in this module.
A callback must use explicit inputs; this adapter cannot sandbox arbitrary IO.
"""
import copy
import inspect
import json
from datetime import datetime

def assess_policy(fill, *, assessor, now, ledger_view=None):
    """Interpret the first gate result at assessment time, not trade time.

    None from the gate means its implemented checks passed, NOT exhaustive
    compliance. Exceptions and malformed output never become approval.
    """
    if not isinstance(now, datetime) or now.utcoffset() is None:
        raise ValueError("aware assessment clock required")
    result = {
        "state": "UNKNOWN",
        "policy_substate": "unknown",
        "needs_exit_plan": False,
        "complete": False,
        "scope": "existing_gate_first_result",
        "assessment_as_of": now.isoformat(timespec="seconds"),
        "trade_time_verified": False,
        "reason_code": "assessor_unavailable",
        "gate_result": None,
    }
    if assessor is None:
        return result
    if not callable(assessor):
        result["reason_code"] = "invalid_assessor"
        return result
    try:
        try:
            takes_context = len(inspect.signature(assessor).parameters) >= 2
        except (TypeError, ValueError):
            takes_context = False
        if takes_context:
            gate = assessor(copy.deepcopy(fill), copy.deepcopy(ledger_view))
        else:
            gate = assessor(copy.deepcopy(fill))
        if gate is None:
            result.update(state="PASS", policy_substate="checked_pass",
                          needs_exit_plan=False, reason_code="implemented_gate_passed")
            return result
        if (isinstance(gate, dict)
                and gate.get("status") == "unknown"
                and gate.get("gate") == "market_regime"
                and gate.get("reason_code") == "fill_market_evidence_unverified"):
            json.dumps(gate, ensure_ascii=False, allow_nan=False)
            calc = gate.get("calc")
            if (not isinstance(calc, dict)
                    or calc.get("market_evidence") != "unverified"
                    or calc.get("market_gate_checked") is not False
                    or not isinstance(calc.get("budget_scenarios"), list)):
                result["reason_code"] = "gate_result_unknown"
                return result
            result.update(
                state="UNKNOWN", policy_substate="unknown",
                reason_code="fill_market_evidence_unverified",
                scope="assessment_time_offline_market_unverified",
                market_gate_checked=False,
                gate_result=copy.deepcopy(gate))
            return result
        if (isinstance(gate, dict) and gate.get("status") == "rejected"
                and gate.get("gate") in ("open_risk_unknown", "fee_estimate_unavailable")):
            json.dumps(gate, ensure_ascii=False, allow_nan=False)
            result.update(reason_code=gate["gate"], gate_result=copy.deepcopy(gate))
            return result
        if (not isinstance(gate, dict) or gate.get("status") != "rejected"
                or not isinstance(gate.get("gate"), str)
                or not gate["gate"].strip()):
            result["reason_code"] = "gate_result_unknown"
            return result
        # Reject invalid serialization rather than retaining NaN or arbitrary objects.
        json.dumps(gate, ensure_ascii=False, allow_nan=False)
        calc = gate.get("calc") if isinstance(gate.get("calc"), dict) else {}
        stop_unset = (
            gate.get("gate") == "pre_trade_risk"
            and calc.get("stop_loss") == 0
            and not (isinstance(fill, dict) and fill.get("stop_loss"))
        )
        result.update(
            state="FAIL",
            policy_substate="stop_loss_unset" if stop_unset else "rule_violation",
            needs_exit_plan=stop_unset,
            reason_code="implemented_gate_rejected",
            gate_result=copy.deepcopy(gate))
        return result
    except Exception:
        # Upstream exception messages can contain private deployment information.
        result["reason_code"] = "assessment_failed"
        return result
