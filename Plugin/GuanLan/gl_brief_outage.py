"""Read-only, evidence-bounded market-data outage notice.

An unavailable portfolio reader is not proof of a market-wide outage.
No transport, financial write, or caller-provided account data is accepted.
"""
import re

from gl_brief_delivery import DISCLAIMER
from gl_brief_plain import render_plain
from gl_brief_runs import fingerprint
from gl_brief_snapshot import _session, SnapshotError


def _stop(reason):
    return {
        "status": "blocked",
        "reason": reason,
        "send_permitted": False,
        "archived": False,
    }


def _watchlist_outage(report, day):
    if not isinstance(report, dict) or report.get("status") != "unavailable":
        raise SnapshotError("watchlist_outage_not_established")
    basis = report.get("hs300_basis")
    if (report.get("report_date") != day
            or not isinstance(basis, dict)
            or basis.get("calendar_verified") is not True
            or basis.get("verified_session") != day
            or basis.get("mode") != "completed_session"
            or basis.get("code") != "sh000300"):
        raise SnapshotError("watchlist_session_unverified")
    if (basis.get("status") != "unavailable"
            or basis.get("close") is not None
            or basis.get("pct_chg") is not None
            or report.get("hs300_change") is not None):
        raise SnapshotError("benchmark_outage_not_established")

    requested = report.get("requested")
    missing = report.get("missing_quotes")
    rows = report.get("stocks")
    valid = report.get("valid_quote_count")
    if (type(requested) is not int or requested <= 0
            or type(report.get("total")) is not int
            or report["total"] != requested
            or type(valid) is not int or valid != 0
            or not isinstance(missing, list)
            or len(missing) != requested
            or not isinstance(rows, list) or len(rows) != requested
            or report.get("coverage_complete") is not False):
        raise SnapshotError("watchlist_coverage_unverified")
    if (any(not isinstance(s, str) or not re.fullmatch(r"[0-9]{6}", s)
            for s in missing)
            or len(set(missing)) != requested):
        raise SnapshotError("watchlist_identity_unverified")

    symbols = []
    for row in rows:
        if not isinstance(row, dict):
            raise SnapshotError("watchlist_row_unverified")
        symbol = row.get("code")
        if (not isinstance(symbol, str) or symbol not in missing
                or row.get("price") is not None
                or "price" not in row
                or row.get("change_pct") is not None
                or row.get("quote_source") is not None
                or row.get("price_basis") is not None
                or row.get("trade_date") != day):
            raise SnapshotError("watchlist_row_unverified")
        symbols.append(symbol)
    if sorted(symbols) != sorted(missing):
        raise SnapshotError("watchlist_identity_unverified")
    if report.get("duplicate_watchlist_symbols") != []:
        raise SnapshotError("watchlist_duplicates_unverified")
    return sorted(symbols)


def build_missing_notice(facts, watchlist_report):
    """Require complete evidence of missing quotes in the monitored scope."""
    plain = render_plain(facts)
    day = _session(facts["report_date"])
    benchmark = facts["benchmark"]
    if (benchmark.get("status") != "unavailable"
            or benchmark.get("close") is not None
            or benchmark.get("change_pct") is not None):
        raise SnapshotError("benchmark_outage_not_established")

    counts = {}
    for domain in ("real", "paper"):
        valuation = facts[domain]["valuation"]
        count = valuation["position_count"]
        valid = valuation["valued_count"]
        if (type(count) is not int or count < 0
                or type(valid) is not int or valid != 0
                or len(valuation["missing_quotes"]) != count):
            raise SnapshotError("holding_outage_not_established")
        if count and valuation["valuation_complete"] is not False:
            raise SnapshotError("holding_outage_inconsistent")
        counts[domain] = count

    watched = _watchlist_outage(watchlist_report, day)
    scope_digest = fingerprint({
        "report_date": day,
        "business_digest": plain["business_digest"],
        "watchlist_missing": watched,
        "benchmark": "unavailable",
        "counts": counts,
    })
    text = [
        f"观澜日报 · {day}（行情数据缺失说明）",
        "本次已核实报告交易日，但未取得沪深300及所核查证券的有效正式收盘价。",
        f"自选证券：{len(watched)}只均缺正式收盘价。",
    ]
    for domain, label in (("real", "实盘"), ("paper", "模拟盘")):
        count = counts[domain]
        if count:
            text.append(f"{label}：在册持仓{count}只，均缺正式收盘价。")
        else:
            text.append(f"{label}：在册活跃持仓0只。")
    text.extend([
        "以上仅描述本次数据覆盖，不代表市场停牌或休市。",
        "本次不提供依赖缺失行情的持仓估值、收益、方向或买卖结论。",
        "该说明不代表其他复核、登记、通知或归档工作已经完成。",
        DISCLAIMER,
    ])
    copy = {
        "schema": "guanlan.daily_missing_notice.v1",
        "report_date": day,
        "scope_digest": scope_digest,
        "channels": {
            "email": {
                "subject": f"【观澜日报】{day} 自选股盘点",
                "body": "\n".join(text),
                "priority": "low",
                "senderName": "观澜",
            },
            "wecom": {
                "body": (
                    f"观澜日报 · {day}（行情缺失）\n"
                    "本次未取得沪深300及所核查证券的有效正式收盘价。"
                    "缺失行情不视为零收益或无风险，本次不据此提出买卖建议。"
                )
            },
        },
    }
    return {
        "status": "notice_prepared",
        "report_date": day,
        "coverage": {
            "watchlist": len(watched),
            "real": counts["real"],
            "paper": counts["paper"],
        },
        "scope_digest": scope_digest,
        "prepared_digest": fingerprint(copy),
        "copy": copy,
        "send_permitted": False,
        "archived": False,
        "scope": "verified_missing_market_observations_only",
    }


def prepare_missing_notice(params, *, real_host, paper_host, read_watchlist_report):
    """Caller supplies only a report date; the trusted host supplies both inputs."""
    from gl_daily_brief import daily_brief
    if not isinstance(params, dict) or set(params) != {"report_date"}:
        return _stop("invalid_notice_parameters")
    try:
        day = _session(params["report_date"])
        facts = daily_brief(
            {"view": "facts", "report_date": day},
            real_host=real_host, paper_host=paper_host)
        if (not isinstance(facts, dict)
                or facts.get("status") != "partial"
                or facts.get("report_date") != day):
            return _stop("account_outage_evidence_unavailable")
        # Do not launch watchlist collection when any account price is usable.
        if (facts["benchmark"].get("status") != "unavailable"
                or any(facts[d]["valuation"]["valued_count"] != 0
                       for d in ("real", "paper"))):
            return _stop("partial_market_data_still_available")
        report = read_watchlist_report()
        return build_missing_notice(facts, report)
    except SnapshotError:
        return _stop("outage_evidence_unverified")
    except Exception:
        return _stop("outage_collection_unavailable")