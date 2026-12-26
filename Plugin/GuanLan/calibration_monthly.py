# -*- coding: utf-8 -*-
"""GuanLan v4.2 calibration monthly join.
judgments.jsonl + results.jsonl -> Brier Score + reliability curve.
Usage: python calibration_monthly.py [YYYY-MM]   (no arg = all months)
Ledgers are append-only; join key = (symbol, time_window_end/window_end).
Correction semantics: if multiple judgment lines share a key, the one with
  the latest timestamp wins (corrects-pointer compensation, never deletion).
Outcome semantics: outcome=1 iff actual_direction == judgment.direction.
Brier = (probability - outcome)^2, averaged over matched pairs.
Scoring convention (23c, 2026-09-06 瑶序裁定 - Nova复核通过 2026-09-07 四层全绿): one-vs-rest per direction -
每条判断按"该方向 vs 非该方向"二元计分 (flat判断 = flat vs 非flat), 与judgments
"方向+单概率"的记录形态匹配; 三分类全概率公式需完整分布{p_up,p_down,p_flat},
替判断者假设剩余概率分配=编造信念. 月报纪律: Brier只做纵比(自身历史), 不可横比
不同标的(Base Rate与不可约误差差异 - 2026-09-06调研入档).
First-month rule: matched < 30 -> Brier only, curve suppressed.
diary-import lines without evidence field are EXCLUDED (flagged in report).
W-refeed to kelly is OUT OF SCOPE here (GuanLan command layer decides windowing).
Design: Nova #3 (schema) | Compensation clause: 观澜勘误帖 2026-08-21 | Pipe: 瑶序
"""
import json, sys
from pathlib import Path
from filelock import FileLock
from ledger_guard import recovered_access

BASE = Path(__file__).parent
J_FILE = BASE / "judgments.jsonl"
R_FILE = BASE / "results.jsonl"

def load(path):
    rows, bad = [], 0
    if not path.exists():
        return rows, bad
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            bad += 1
            continue
        if not isinstance(obj, dict):
            bad += 1
            continue
        if "_meta" in obj or "_example" in obj:
            continue
        rows.append(obj)
    return rows, bad

def latest_by_key(rows, key_fields, ts_field="timestamp"):
    """Keep the latest-timestamp line per key (compensation semantics)."""
    out = {}
    for r in rows:
        key = tuple(str(r.get(f, "")) for f in key_fields)
        if key not in out or str(r.get(ts_field, "")) >= str(out[key].get(ts_field, "")):
            out[key] = r
    return out

def month_filter(rows, ym, key="timestamp"):
    return [r for r in rows if str(r.get(key, ""))[:7] == ym] if ym else rows

def _main_locked():
    ym = sys.argv[1] if len(sys.argv) > 1 else None
    report = build_report(J_FILE, R_FILE, ym)
    print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))


def build_report(judgment_path, result_path, ym=None):
    import re

    if ym is not None and (not isinstance(ym, str)
                           or not re.fullmatch(r"[0-9]{4}-(?:0[1-9]|1[0-2])", ym)):
        raise ValueError("expected YYYY-MM")
    judgments, j_bad = load(judgment_path)
    results, r_bad = load(result_path)
    if j_bad or r_bad:
        raise ValueError("damaged judgment/result ledger; calibration refused")
    import math
    grouped = {}
    invalid_pairs = 0

    excluded_no_evidence = [
        j for j in judgments
        if j.get("source") == "diary-import" and not j.get("evidence")
    ]
    from judgment_identity import (
        select_judgments, result_index, matching_result, key, is_scoreable_forecast)
    selected = select_judgments(judgments)
    usable = [
        j for j in selected.values()
        if is_scoreable_forecast(j)
        and not (j.get("source") == "diary-import" and not j.get("evidence"))]
    usable = month_filter(usable, ym)
    j_idx = {key(j): j for j in usable}
    r_idx = result_index(results)

    briers, buckets = [], {i: [0.0, 0, 0] for i in range(5)}
    stop_settlements = []
    exact_groups = {}
    matched_versions = {"v2_horizon": 0, "legacy": 0}
    legacy_stop_excluded = 0
    path_unknown = 0
    for identity_key, j in j_idx.items():
        r = matching_result(j, r_idx)
        if r is None:
            continue
        _jm = r.get("judge_meta") or {}
        version = r.get("result_schema_version", 1)
        if type(version) is not int or version not in (1, 2):
            invalid_pairs += 1
            continue
        path = r.get("path_outcome")
        if version == 2:
            direction = r.get("horizon_direction")
            first_event = path.get("first_event") if isinstance(path, dict) else None
            if first_event == "coverage_unknown":
                path_unknown += 1
            elif first_event == "stop_hit":
                stop_settlements.append({
                    "symbol": j.get("symbol"), "direction": j.get("direction"),
                    "probability": j.get("probability"),
                    "settled_as": r.get("actual_direction"),
                    "stop_hit_day": path.get("stop_hit_day"),
                    "stop_return": path.get("stop_return"),
                    "horizon_direction": direction,
                    "horizon_return": r.get("horizon_return"),
                    "recovered_direction": (
                        direction == j.get("direction")
                        if direction in ("up", "down", "flat") else None),
                })
        else:
            direction = r.get("actual_direction")
            if "stop_scan" in str(_jm.get("source", "")):
                legacy_stop_excluded += 1
                stop_settlements.append({
                    "symbol": j.get("symbol"), "direction": j.get("direction"),
                    "probability": j.get("probability"), "settled_as": direction,
                    "recovered_direction": None,
                    "note": "旧止损记录无窗口终点，不参与方向评分",
                })
                continue
        try:
            raw_probability = j.get("probability")
            if isinstance(raw_probability, bool) or raw_probability is None:
                raise ValueError("probability required")
            p = float(raw_probability)
            if not math.isfinite(p) or not 0 <= p <= 1:
                raise ValueError("invalid probability")
            if (j.get("direction") not in ("up", "down", "flat")
                    or direction not in ("up", "down", "flat")):
                raise ValueError("invalid direction")
        except (TypeError, ValueError, OverflowError):
            invalid_pairs += 1
            continue
        outcome = int(direction == j["direction"])
        counts = exact_groups.setdefault(p, [0, 0])
        counts[0] += 1
        counts[1] += outcome
        matched_versions["v2_horizon" if version == 2 else "legacy"] += 1
        score = (p - outcome) ** 2
        briers.append(score)
        group_key = (
            str(j.get("model_version") or "legacy"),
            str(j.get("group") or j.get("state") or "unspecified"),
            j["direction"])
        grouped.setdefault(group_key, []).append(score)
        b = min(int(p * 5), 4)
        buckets[b][0] += p; buckets[b][1] += 1; buckets[b][2] += outcome

    matched = len(briers)
    report = {"month": ym or "all", "judgments_total": len(judgments),
              "judgments_usable": len(usable),
              "excluded_no_evidence": len(excluded_no_evidence),
              "matched": matched,
              "parse_errors": {"judgments": j_bad, "results": r_bad},
              # 23c scoring convention (裁定 2026-09-06 瑶序; Nova复核通过 2026-09-07 四层全绿):
              # one-vs-rest per direction; Brier纵比only不可横比 - 见docstring
              "scoring_convention": "one-vs-rest per direction (23c, approved 2026-09-07)",
              # Nova 23c复核发现⑤: base rate层积披露 — flat判断的base rate天然高于up/down
              # (A股周窗横盘为常态), 跨方向Brier不可比; 跨方向比较须按方向分组做可靠性曲线
              "base_rate_note": "flat的base rate高于up/down(横盘常态): 跨方向分数不可比, 仅纵比",
              "stop_settlements_separated": len(stop_settlements),
              "stop_settlements_detail": stop_settlements[:10]}  # r14分账: 止损路径结算单独成列, 不进Brier
    recovered = [row["recovered_direction"] for row in stop_settlements
                 if row["recovered_direction"] is not None]
    report["matched_by_result_schema"] = matched_versions
    report["legacy_stop_excluded"] = legacy_stop_excluded
    report["path_coverage_unknown"] = path_unknown
    report["stop_recovery"] = {
        "eligible": len(recovered),
        "direction_hit_at_horizon": sum(recovered),
        "rate": sum(recovered) / len(recovered) if recovered else None,
        "note": "按原预测方向统计窗口末命中；不是实际成交收益，也不否定执行止损纪律",
    }
    if matched:
        bs = sum(briers) / matched
        report["brier"] = round(bs, 4)
        base_rate = sum(hits for _, hits in exact_groups.values()) / matched
        report["observed_hit_rate"] = base_rate
        report["probability_bin_counts"] = [
            {"bucket": f"{i*20}-{(i+1)*20}%", "n": v[1], "hits": v[2]}
            for i, v in sorted(buckets.items())]
        if matched >= 30:
            rel = sum(n * (p - hits / n) ** 2
                      for p, (n, hits) in exact_groups.items()) / matched
            res = sum(n * (hits / n - base_rate) ** 2
                      for n, hits in exact_groups.values()) / matched
            unc = base_rate * (1 - base_rate)
            report["murphy"] = {
                "REL": rel, "RES": res, "UNC": unc,
                "BSS": 1 - bs / unc if unc else None,
                "n": matched, "probability_groups": len(exact_groups),
                "estimator": "empirical_exact_probability_groups",
                "note": "样本内描述性分解，未作小样本偏差校正；稀疏概率组不作改进证据",
            }
        else:
            report["murphy"] = None
        # v1.2 sample gate (2026-11-16, 实施修正): 数值保留作纵比锚点,
        # 但强制降级标签 - 小样本Brier不构成校准评价, 日报读到标签即止语
        if matched < 30:
            report["sample_status"] = "insufficient"
            report["sample_warning"] = (
                f"matched={matched} < 30: Brier数值仅供基线记录, "
                "样本不足, 暂不评价校准好坏; 不与历史月份以外对象横比")
        else:
            report["sample_status"] = "ok"
        if matched >= 30:
            report["reliability_curve"] = [
                {"bucket": f"{i*20}-{(i+1)*20}%",
                 "avg_pred": round(v[0]/v[1], 3) if v[1] else None,
                 "actual_hit_rate": round(v[2]/v[1], 3) if v[1] else None,
                 "n": v[1]}
                for i, v in sorted(buckets.items()) if v[1]]
        else:
            report["note"] = f"matched={matched} < 30: reliability curve suppressed (first-month rule)"
    else:
        report["note"] = "no matched judgment-result pairs yet"
    report["directional"] = {
        "month": ym or "all",
        "matched": matched,
        "usable_judgments": len(usable),
        "brier_score": report.get("brier"),
        "hit_rate": report.get("observed_hit_rate"),
        "sample_status": report.get("sample_status") or "insufficient",
    }
    report["excluded_invalid_pairs"] = invalid_pairs
    report["by_model_group_direction"] = [
        {"model_version": key[0], "group": key[1], "direction": key[2],
         "matched": len(scores), "brier": round(sum(scores) / len(scores), 4)}
        for key, scores in sorted(grouped.items())]
    report["reviews"] = review_summary(result_path.with_name("reviews.jsonl"), ym)
    return report


def review_summary(path, ym):
    from collections import Counter
    from datetime import datetime

    if path.is_symlink() or (path.exists() and not path.is_file()):
        return {"status": "invalid", "counts": None}
    if not path.is_file():
        return {"status": "missing", "counts": None}
    reviews, bad = load(path)
    if bad:
        return {"status": "invalid", "counts": None}
    import math
    from statistics import mean

    from paper_sample_quality import read_registry, classify, public_summary
    registry = read_registry(path.parent)
    counts, seen = Counter(), set()
    groups = {name: [] for name in ("real", "paper:exp", "paper:ctrl_a", "paper:ctrl_b")}
    missing_group = 0
    excluded = Counter()
    unresolved = Counter()
    raw_group_count = Counter()
    excluded_quadrants = Counter()

    def numeric(value):
        return type(value) in (int, float) and math.isfinite(value)

    def summarize(values):
        return {"n": len(values), "mean": mean(values) if values else None}

    valid_quadrants = ("compliant_win", "compliant_loss",
                       "lucky_violation", "violation_loss")
    for row in reviews:
        identity, domain, quadrant = (
            row.get("position_id"), row.get("domain"), row.get("quadrant"))
        if (domain not in ("real", "paper")
                or not isinstance(identity, str) or not identity
                or quadrant not in (None, *valid_quadrants)):
            return {"status": "invalid", "counts": None}
        marker = (domain, identity)
        if marker in seen:
            return {"status": "invalid", "counts": None}
        seen.add(marker)
        try:
            stamp = datetime.fromisoformat(row.get("recorded_at"))
            if stamp.utcoffset() is None:
                raise ValueError("review timestamp requires timezone")
        except (TypeError, ValueError):
            return {"status": "invalid", "counts": None}
        if ym is None or stamp.strftime("%Y-%m") == ym:
            counts[quadrant or "unclassified"] += 1
            group = row.get("execution_group")
            if domain == "real" and group in (None, "real"):
                group = "real"
            elif domain != "paper" or group not in ("paper:exp", "paper:ctrl_a", "paper:ctrl_b"):
                missing_group += 1
                continue
            raw_group_count[group] += 1
            if domain == "paper":
                facts = row.get("facts_digest")
                entry_day = facts.get("entry_date") if isinstance(facts, dict) else None
                eligibility = classify(
                    registry, domain=domain, position_id=identity,
                    symbol=row.get("symbol"), group=group.split(":", 1)[1],
                    entry_date=entry_day)
                if eligibility == "excluded":
                    excluded[group] += 1
                    excluded_quadrants[quadrant or "unclassified"] += 1
                    continue
                if eligibility in ("unverified", "identity_conflict"):
                    unresolved[group] += 1
                    continue
            groups[group].append(row)
    execution = {}
    for group, records in groups.items():
        returns, multiples, risks, fee_rates = [], [], [], []
        delay_rates = {"exec_delayed": [], "delayed_execution": []}
        delay_events = Counter()
        group_counts = Counter()
        delay_covered = 0
        for row in records:
            group_counts[row.get("quadrant") or "unclassified"] += 1
            facts = row.get("facts_digest")
            if not isinstance(facts, dict) or facts.get("execution_history_complete") is not True:
                continue
            risk = facts.get("planned_r_amount")
            if numeric(risk) and risk > 0:
                risks.append(risk)
                if numeric(facts.get("realized_r_multiple")):
                    multiples.append(facts["realized_r_multiple"])
            debit = facts.get("buy_debit_total")
            if not numeric(debit) or debit <= 0:
                continue
            if numeric(facts.get("net_return_on_buy_debit")):
                returns.append(facts["net_return_on_buy_debit"])
            fees = facts.get("fees_total")
            if numeric(fees) and fees >= 0:
                fee_rates.append(fees / debit)
            delays = facts.get("delay_by_recorded_class")
            if not isinstance(delays, dict) or facts.get("unclassified_delay_events") != 0:
                continue
            delay_covered += 1
            for label, rates in delay_rates.items():
                if label not in delays:
                    continue
                item = delays[label]
                if not isinstance(item, dict):
                    continue
                n = item.get("events")
                if type(n) is int and n > 0:
                    delay_events[label] += n
                    if item.get("measured") == n and numeric(item.get("signed_cost")):
                        rates.append(item["signed_cost"] / debit)
        classified_here = sum(group_counts[k] for k in valid_quadrants)
        execution[group] = {
            "reviews": len(records), "quadrants": dict(group_counts),
            "lucky_violation_share": (group_counts["lucky_violation"] / classified_here
                                     if classified_here else None),
            "equal_weight_net_return": summarize(returns),
            "realized_net_r_multiple": summarize(multiples),
            "opening_planned_r_yuan": summarize(risks),
            "fee_to_buy_debit": summarize(fee_rates),
            "delay_classification_covered_holdings": delay_covered,
            "sell_delay_by_class": {
                label: {"recorded_events": delay_events[label] if delay_covered else None,
                        "affected_holding_cost_to_buy_debit": summarize(rates)}
                for label, rates in delay_rates.items()},
        }
    for group, metrics in execution.items():
        if group == "real":
            continue
        unresolved_registry = registry.get("status") == "unavailable"
        blocked = unresolved_registry or unresolved[group] > 0 or missing_group > 0
        quality_state = ("comparison_blocked" if blocked
                         else "raw_unfiltered" if registry.get("status") != "ok"
                         else "explicit_exclusions_applied")
        return_count = metrics["equal_weight_net_return"]["n"]
        eligible = (not blocked and registry.get("status") == "ok"
                    and return_count > 0)
        metrics["sample_quality"] = {
            "status": quality_state,
            "raw_reviews": raw_group_count[group],
            "excluded_reviews": excluded[group],
            "unverified_reviews": unresolved[group],
            "included_reviews": len(groups[group]),
            "usable_return_samples": None if blocked else return_count,
            "comparison_eligible": eligible,
            "statistical_evidence": (
                "unavailable" if not eligible
                else "insufficient" if return_count < 30
                else "minimum_sample_count_met"),
            "comparison_scope": "eligibility_is_not_statistical_superiority",
        }
        if blocked:
            for field in ("equal_weight_net_return", "realized_net_r_multiple",
                          "opening_planned_r_yuan", "fee_to_buy_debit"):
                metrics[field] = {"n": None, "mean": None}
            metrics["lucky_violation_share"] = None
            metrics["sell_delay_by_class"] = None
            metrics["delay_classification_covered_holdings"] = None
    classified = sum(counts[k] for k in valid_quadrants)
    return {
        "status": "ok", "counts": dict(counts), "classified": classified,
        "discipline_scope": "all_recorded_reviews_including_excluded_experiments",
        "sample_quality": {
            **public_summary(registry),
            "excluded_reviews_by_group": dict(excluded),
            "excluded_review_quadrants": dict(excluded_quadrants),
            "unverified_reviews_by_group": dict(unresolved),
            "accounting_changed": False,
        },
        "lucky_violation_share": (
            counts["lucky_violation"] / classified if classified else None),
        "month_basis": "review_recorded_at",
        "execution_by_group": execution, "unassigned_group_reviews": missing_group,
        "execution_scope": "仅统计已复盘平仓，不代表全部成交。原始纪律计数包含实验污染；组内统计按sample_quality披露排除范围。未配置时仅为未净化参考，不比较策略优劣；身份冲突或排除登记损坏时暂停相关比较。各项n独立计算，收益率及费用率为小数。顺延价差正值为不利。",
    }


def calibration_report(root, lock, month=None):
    from ledger_recovery import RecoveryStore

    root = Path(root)
    with lock:
        journal = root / RecoveryStore.JOURNAL
        if journal.exists() or journal.is_symlink():
            return {"status": "blocked", "reason": "ledger_recovery_required"}
        paths = (root / "judgments.jsonl", root / "results.jsonl")
        if any(path.is_symlink() or (path.exists() and not path.is_file()) for path in paths):
            return {"status": "unavailable", "reason": "invalid_source"}
        missing = [path.name for path in paths if not path.is_file()]
        if missing:
            return {"status": "unavailable", "missing_sources": missing}
        report = {"status": "ok", **build_report(*paths, ym=month)}
        try:
            import gl_blind_eval
            blind_appendix = gl_blind_eval.build_blind_monthly_report(root, month=month)
        except Exception as exc:
            blind_appendix = {"status": "unavailable", "reason": type(exc).__name__}
        matched_n = report.get("matched") if isinstance(report.get("matched"), int) else 0
        blind_n = ((blind_appendix.get("paired_summary") or {}).get("matured_paired_count")
                   if isinstance(blind_appendix, dict) and blind_appendix.get("status") == "ok"
                   else 0)
        exec_by_group = (
            (report.get("reviews") or {}).get("execution_by_group")
            if isinstance(report.get("reviews"), dict) else None
        ) or report.get("execution_by_group")
        six_dim_index = {
            "strategy_return": {
                "source": "execution_by_group + cross_cycle_ablation_report_20261219.md",
                "status": "ready" if isinstance(exec_by_group, dict) else "unavailable",
            },
            "indicator_ablation": {
                "source": "gl_ablation_research.py (C1/C5)",
                "status": "archived_report",
            },
            "screening_funnel": {
                "source": "final_pool_*.json + left_pool_*.json",
                "status": "ready",
            },
            "timing_execution": {
                "source": "stop_settlements + sell_delay_by_class",
                "status": "ready" if isinstance(exec_by_group, dict) else "unavailable",
            },
            "independent_judgment": {
                "source": "blind_eval_ledger.jsonl",
                "matured_paired_count": blind_n,
                "verdict": blind_appendix.get("verdict") if isinstance(blind_appendix, dict) else "unavailable",
                "statistical_ready": isinstance(blind_n, int) and blind_n >= 30,
            },
            "market_regime": {
                "source": "gl_breadth.py + market_check()",
                "directional_matched": matched_n,
                "statistical_ready": matched_n >= 30,
            },
        }
        report["blind_eval_appendix"] = blind_appendix
        report["six_dim_index"] = six_dim_index
        return report

def main():
    root = J_FILE.parent
    if R_FILE.parent.resolve() != root.resolve():
        raise ValueError("judgment and result ledgers must share a directory")
    allowed = {
        "paper_positions.json", "paper_trades.jsonl",
        "paper_account.json", J_FILE.name,
    }
    lock = FileLock(str(root / "guanlan.lock"), timeout=60)
    with recovered_access(root, allowed, lock):
        return _main_locked()


if __name__ == "__main__":
    main()
