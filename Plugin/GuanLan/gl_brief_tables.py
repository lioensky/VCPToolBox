"""Deterministic Markdown account tables for GuanLan daily briefs.

The trusted facts must come from the internal collector, never from a
model-provided copy of an account. This module has no network or ledger IO.
"""

import hashlib
import json
import re

from decimal import Decimal, ROUND_HALF_EVEN

from gl_brief_snapshot import SnapshotError, _session
from gl_brief_valuation import money_cents


SCHEMA = "guanlan.daily_brief.v1"
TABLE_SCHEMA = "guanlan.brief_tables.v1"
UNKNOWN = "待核"
GROUPS = {"exp": "实验组", "ctrl_a": "对照A", "ctrl_b": "随机对照B"}


def _amount(cents, *, signed=False):
    if cents is None:
        return UNKNOWN
    if type(cents) is not int:
        raise SnapshotError("table_amount_requires_integer_cents")
    magnitude = abs(cents)
    sign = "-" if cents < 0 else ("+" if signed and cents > 0 else "")
    return f"{sign}{magnitude // 100:,}.{magnitude % 100:02d}"


def _name(value):
    if not isinstance(value, str):
        return "名称待核"
    text = value.strip()
    if not text or len(text) > 64 or not text.isprintable():
        return "名称待核"
    if not re.fullmatch(r"[\u3400-\u9fffA-Za-z0-9\uff10-\uff19\uff21-\uff3a\uff41-\uff5a .（）()·\-\*]+", text):
        return "名称待核"
    return text


def _price(value):
    if value is None:
        return UNKNOWN
    if not isinstance(value, str) or not re.fullmatch(
            r"[0-9]+(?:\.[0-9]+)?", value):
        raise SnapshotError("invalid_table_close")
    whole, _, fraction = value.partition(".")
    return whole + "." + fraction.ljust(2, "0")


def _percent(value):
    if value is None:
        return UNKNOWN
    if not isinstance(value, str) or not re.fullmatch(
            r"-?[0-9]+\.[0-9]{2}", value):
        raise SnapshotError("invalid_table_percentage")
    if value in ("0.00", "-0.00"):
        return "0.00%"
    return ("" if value.startswith("-") else "+") + value + "%"


def _digest(value):
    encoded = json.dumps(
        value, ensure_ascii=False, sort_keys=True,
        separators=(",", ":"), allow_nan=False
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _verify_facts(facts):
    if (not isinstance(facts, dict)
            or facts.get("schema") != SCHEMA
            or facts.get("money_unit") != "CNY_cent"
            or facts.get("valuation_basis") != "verified_session_close"
            or facts.get("price_basis") != "unadjusted"
            or facts.get("status") not in ("ok", "partial")):
        raise SnapshotError("table_facts_unverified")
    unsigned = {k: v for k, v in facts.items() if k != "facts_digest"}
    if facts.get("facts_digest") != _digest(unsigned):
        raise SnapshotError("table_facts_digest_mismatch")


def _positions(domain, valuation, session):
    rows = valuation["positions"]
    if (not isinstance(rows, list)
            or type(valuation["position_count"]) is not int
            or len(rows) != valuation["position_count"]
            or valuation["domain"] != domain):
        raise SnapshotError("table_positions_inconsistent")

    seen = set()
    missing = []
    known_market = 0
    known_pnl = 0
    total_cost = 0
    rounding = 0
    headers = ["证券代码", "账本名称"]
    if domain == "paper":
        headers.append("分组")
    headers.extend([
        "股数", "收盘价", "剩余成本", "持仓市值", "浮动盈亏", "收益率"
    ])
    lines = [
        "| " + " | ".join(headers) + " |",
        "| " + " | ".join(["---"] * len(headers)) + " |",
    ]

    for row in rows:
        symbol = row.get("symbol")
        if (not isinstance(symbol, str)
                or not re.fullmatch(r"[0-9]{6}", symbol)
                or symbol in seen):
            raise SnapshotError("table_position_identity_invalid")
        seen.add(symbol)
        shares = row.get("shares")
        if type(shares) is not int or shares <= 0:
            raise SnapshotError("table_quantity_invalid")
        cost = row["cost_cents"]
        if type(cost) is not int or cost <= 0:
            raise SnapshotError("table_cost_invalid")
        total_cost += cost
        origin = row.get("basis_source")
        if origin not in ("cash_debits_v1", "legacy_unit_estimate_v1"):
            raise SnapshotError("table_cost_source_invalid")
        cost_text = _amount(cost)
        if origin == "legacy_unit_estimate_v1":
            cost_text += "（估）"

        columns = [symbol, _name(row.get("name"))]
        if domain == "paper":
            group = GROUPS.get(row.get("group"))
            if not group:
                raise SnapshotError("table_group_unverified")
            columns.append(group)

        market = row["market_value_cents"]
        gain = row["unrealized_pnl_cents"]
        if row["quote_available"] is True:
            if (row.get("quote_date") != session
                    or row.get("quote_source") != "tushare.daily"
                    or type(market) is not int or market <= 0
                    or type(gain) is not int
                    or row.get("close") is None
                    or row.get("unrealized_pct") is None):
                raise SnapshotError("table_quote_unverified")
            close = Decimal(_price(row["close"]))
            gross = close * shares
            if close <= 0 or money_cents(gross) != market:
                raise SnapshotError("table_price_quantity_mismatch")
            gap = row.get("display_rounding_cents", 0)
            if (type(gap) is not int or abs(gap) > 1
                    or market - cost - gain != gap):
                raise SnapshotError("table_position_pnl_inconsistent")
            if origin == "cash_debits_v1":
                basis = Decimal(cost) / 100
                expected_gain = gross - basis
                expected_pct = (expected_gain * 100 / basis).quantize(
                    Decimal("0.01"), rounding=ROUND_HALF_EVEN)
                if (money_cents(expected_gain) != gain
                        or format(expected_pct, "f") != row["unrealized_pct"]):
                    raise SnapshotError("table_exact_return_inconsistent")
            rounding += gap
            known_market += market
            known_pnl += gain
        elif row["quote_available"] is False:
            if any(value is not None for value in (
                    market, gain, row.get("close"), row.get("unrealized_pct"))):
                raise SnapshotError("table_missing_quote_has_value")
            missing.append(symbol)
        else:
            raise SnapshotError("table_quote_state_unknown")

        columns.extend([
            str(shares), _price(row["close"]), cost_text,
            _amount(market), _amount(gain, signed=True),
            _percent(row["unrealized_pct"]),
        ])
        lines.append("| " + " | ".join(columns) + " |")

    complete = not missing
    if (valuation["valuation_complete"] is not complete
            or sorted(valuation["missing_quotes"]) != sorted(missing)
            or valuation["valued_count"] != len(rows) - len(missing)
            or valuation["cost_cents"] != total_cost
            or valuation["known_market_value_cents"] != known_market
            or valuation["known_unrealized_pnl_cents"] != known_pnl
            or valuation["display_rounding_cents"] != rounding
            or valuation["market_value_cents"] != (
                known_market if complete else None)
            or valuation["unrealized_pnl_cents"] != (
                known_pnl if complete else None)):
        raise SnapshotError("table_valuation_totals_inconsistent")

    if not rows:
        return "本账本在册活跃持仓：0只。"

    lines.append("")
    lines.append(
        f"在册持仓 {len(rows)} 只，已取得正式收盘价 "
        f"{len(rows) - len(missing)} 只。"
    )
    if missing:
        lines.append("缺失收盘价：" + "、".join(sorted(missing)) + "。")
        if len(missing) < len(rows):
            lines.append("下列已知合计仅覆盖有报价持仓，不代表全账户。")
    if len(missing) == len(rows):
        lines.append("全部持仓缺少正式收盘价，持仓市值及浮动盈亏待核。")
    else:
        lines.append(
            "已知持仓市值：" + _amount(known_market)
            + " 元；已知浮动盈亏：" + _amount(known_pnl, signed=True) + " 元。"
        )
    if valuation["legacy_basis_symbols"]:
        lines.append("（估）表示历史成本估算，不代表券商精确结算成本。")
    if rounding:
        lines.append("分项展示舍入差额：" + _amount(rounding, signed=True) + " 元。")
    return "\n".join(lines)


def _account(domain, account, valuation):
    if account.get("scope") == "accounting_unavailable":
        return "账户对账证据不可用，不生成完整资产和累计收益结论。"

    evidence = account["reconciliation"]
    status = evidence["status"]
    if status not in ("PASS", "WARN", "FAIL", "INCOMPLETE", "UNAVAILABLE"):
        raise SnapshotError("table_reconciliation_status_unknown")

    assets = account["total_assets_cents"]
    cash = account["available_cash_cents"]
    capital = account["capital_cents"]
    cumulative = account["total_pnl_cents"]
    market = valuation["market_value_cents"]
    if market is None:
        if assets is not None or cumulative is not None:
            raise SnapshotError("table_incomplete_valuation_has_totals")
    elif assets != cash + market:
        raise SnapshotError("table_assets_inconsistent")

    adjustment = evidence.get("calibration_cents", 0)
    if cumulative is not None:
        if (account["inventory_verified"] is not True
                or capital <= 0 or cumulative != assets - capital - adjustment):
            raise SnapshotError("table_cumulative_pnl_inconsistent")
        bridge = (
            cumulative - evidence["realized_pnl_cents"]
            - evidence.get("net_dividends_cents", 0)
            - valuation["unrealized_pnl_cents"]
        )
        if bridge != account["pnl_bridge_diff_cents"]:
            raise SnapshotError("table_pnl_bridge_inconsistent")

    lines = [
        "| 账户项目 | 金额（元） |",
        "| --- | ---: |",
        "| 本金基准 | " + _amount(capital) + " |",
        "| 可用现金 | " + _amount(cash) + " |",
        "| 在册持仓市值 | " + _amount(market) + " |",
        "| 在册资产合计 | " + _amount(assets) + " |",
        "| 累计卖出已实现盈亏 | "
        + _amount(evidence["realized_pnl_cents"], signed=True) + " |",
        "| 当前持仓浮动盈亏 | "
        + _amount(valuation["unrealized_pnl_cents"], signed=True) + " |",
    ]
    if domain == "real":
        lines.extend([
            "| 累计净分红 | "
            + _amount(evidence["net_dividends_cents"], signed=True) + " |",
            "| 余额校准（不计收益） | "
            + _amount(adjustment, signed=True) + " |",
        ])
    lines.append("| 账户累计盈亏 | " + _amount(cumulative, signed=True) + " |")
    lines.append("")
    lines.append("内部对账：" + status + "。")
    if account["standard_report_eligible"] is not True:
        lines.append("本账户存在待核事项，以上仅为在册事实，不能视作完整验收。")
    if domain == "real":
        lines.append("内部对账不代替券商交割单核对；未结算费用以实际结算为准。")
    elif account.get("performance_verified") is not True:
        lines.append("模拟盘绩效尚未完整核验，不据此评价实验策略表现。")
    difference = account.get("pnl_bridge_diff_cents")
    if difference:
        lines.append("收益分解差额：" + _amount(difference, signed=True) + " 元。")
    return "\n".join(lines)


def render_tables(facts):
    """Render the trusted, unmodified facts into deterministic tables."""
    _verify_facts(facts)
    day = _session(facts["report_date"])
    blocks = {}
    for domain, title in (("real", "实盘"), ("paper", "模拟盘")):
        section = facts[domain]
        valuation = section["valuation"]
        account = section["account"]
        positions = _positions(domain, valuation, day)
        summary = _account(domain, account, valuation)
        blocks[domain] = (
            "### " + title + "账户 · " + day + "\n\n"
            + summary + "\n\n" + positions
        )
    result = {
        "schema": TABLE_SCHEMA,
        "report_date": day,
        "facts_digest": facts["facts_digest"],
        "blocks": blocks,
    }
    result["tables_digest"] = _digest(result)
    return result


def verify_tables(trusted_facts, candidate):
    """Rebuild from the original trusted facts, not a supplied digest alone."""
    try:
        expected = render_tables(trusted_facts)
        return {
            "status": "verified" if candidate == expected else "blocked",
            "reason": None if candidate == expected else "table_content_mismatch",
        }
    except (ValueError, TypeError, KeyError, ArithmeticError):
        return {"status": "blocked", "reason": "table_source_unverified"}