"""Validated plain-text account sections, not an entire report or send permit."""
from gl_brief_snapshot import SnapshotError
from gl_brief_tables import (
    GROUPS, _amount, _digest, _name, _percent, _price, render_tables,
)

SCHEMA = "guanlan.brief_plain.v1"


def _cash(value, *, signed=False):
    return "待核" if value is None else _amount(value, signed=signed) + "元"


def _holding(row, paper):
    label = row["symbol"] + " " + _name(row.get("name"))
    if paper:
        label += "（" + GROUPS[row["group"]] + "）"
    basis = _cash(row["cost_cents"])
    if row["basis_source"] == "legacy_unit_estimate_v1":
        basis += "（估）"
    parts = [label, str(row["shares"]) + "股", "剩余成本" + basis]
    if row["quote_available"]:
        parts.extend([
            "收盘" + _price(row["close"]) + "元",
            "市值" + _cash(row["market_value_cents"]),
            "持仓浮盈亏" + _cash(row["unrealized_pnl_cents"], signed=True)
            + "（" + _percent(row["unrealized_pct"]) + "）",
        ])
    else:
        parts.append("缺正式收盘价，市值和持仓浮盈亏待核")
    if paper and row.get("pending_action_present"):
        parts.append("有待办，须查原始记录")
    return "；".join(parts) + "。"


def _section(domain, section, day):
    paper = domain == "paper"
    account, valuation = section["account"], section["valuation"]
    rows = valuation["positions"]
    title = "模拟盘" if paper else "实盘"
    lines = [f"【{title}账户 · {day}】"]
    evidence = account.get("reconciliation")
    if account.get("scope") == "accounting_unavailable":
        lines.append("对账证据不可用，仅列在册持仓，不提供完整资产或累计收益。")
    else:
        if not isinstance(evidence, dict):
            raise SnapshotError("plain_account_evidence_missing")
        lines.append("内部对账：" + evidence["status"] + "。")
        if account["standard_report_eligible"] is not True:
            lines.append("本账户存在待核事项，以下仅为在册数据。")
        lines.append("本金基准" + _cash(account["capital_cents"])
                     + "；可用现金" + _cash(account["available_cash_cents"])
                     + "；持仓市值" + _cash(valuation["market_value_cents"])
                     + "；在册总资产" + _cash(account["total_assets_cents"]) + "。")
        lines.append("累计卖出已实现盈亏"
                     + _cash(evidence["realized_pnl_cents"], signed=True)
                     + "；当前持仓浮盈亏"
                     + _cash(valuation["unrealized_pnl_cents"], signed=True)
                     + "；账户累计盈亏"
                     + _cash(account["total_pnl_cents"], signed=True) + "。")
        if not paper:
            lines.append("累计净分红" + _cash(evidence["net_dividends_cents"], signed=True)
                         + "；余额校准" + _cash(evidence["calibration_cents"], signed=True)
                         + "（不计投资收益）。")
        if account.get("pnl_bridge_diff_cents"):
            lines.append("收益分解差额"
                         + _cash(account["pnl_bridge_diff_cents"], signed=True) + "，待核。")
        if account.get("position_cost_diff_cents"):
            lines.append("持仓成本合计差额"
                         + _cash(account["position_cost_diff_cents"], signed=True) + "，待核。")
    if rows:
        lines.append(f"在册持仓{len(rows)}只，取得正式收盘价{valuation['valued_count']}只。")
        lines.extend(_holding(row, paper) for row in rows)
        if valuation["missing_quotes"] and valuation["valued_count"]:
            lines.append("仅有报价部分：市值"
                         + _cash(valuation["known_market_value_cents"])
                         + "；浮盈亏"
                         + _cash(valuation["known_unrealized_pnl_cents"], signed=True)
                         + "。不代表全部持仓。")
        elif valuation["missing_quotes"]:
            lines.append("全部持仓缺价，不计算持仓市值和浮盈亏合计。")
    else:
        lines.append("在册活跃持仓0只。")
    if valuation["legacy_basis_symbols"]:
        lines.append("（估）为历史成本估算，非精确结算成本。")
    if valuation["display_rounding_cents"]:
        lines.append("展示舍入差额"
                     + _cash(valuation["display_rounding_cents"], signed=True) + "。")
    if paper:
        if account.get("performance_verified") is not True:
            lines.append("模拟盘绩效未完整核验，不据此评价策略表现。")
    else:
        lines.append("内部对账不代替券商核对；暂估费用以实际结算为准。")
    return "\n".join(lines)


def render_plain(facts):
    """Validate original capture before deriving the stable business identity."""
    render_tables(facts)
    business = {k: v for k, v in facts.items()
                if k not in ("facts_digest", "captured_at")}
    blocks = {domain: _section(domain, facts[domain], facts["report_date"])
              for domain in ("real", "paper")}
    if any("|" in text for text in blocks.values()):
        raise SnapshotError("unexpected_plain_table_delimiter")
    result = {
        "schema": SCHEMA,
        "report_date": facts["report_date"],
        "business_digest": _digest(business),
        "blocks": blocks,
    }
    result["plain_digest"] = _digest(result)
    return result


def verify_plain(trusted_facts, candidate):
    """Rebuild using trusted facts. This does not validate arbitrary commentary."""
    try:
        expected = render_plain(trusted_facts)
        if candidate != expected:
            return {"status": "blocked", "reason": "plain_account_mismatch"}
        return {"status": "verified", "scope": "account_sections_only",
                "business_digest": expected["business_digest"]}
    except (ValueError, TypeError, KeyError, ArithmeticError, RecursionError):
        return {"status": "blocked", "reason": "plain_source_unverified"}