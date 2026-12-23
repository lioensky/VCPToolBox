"""Bounded search routing for sell_check; no provider IO at import.

The injected runner owns authorized configuration, subprocess lifetime and
output limits. The injected inspector classifies provider output as leads,
not as evidence that changes a trading plan.
"""
import math
import re
from time import monotonic


PRIMARY = "YouSearch"
SECONDARY = "VSearch"
BACKUP = "TavilySearch"
_MAX_RESULT_CHARS = 64000
_FAILURES = frozenset(("timeout", "error", "unavailable", "unverified_leads"))
_INSPECTED = frozenset(("leads", "no_relevant_leads", "unverified_leads"))


def public_requests(symbol, company, sector=None):
    """Use only a public symbol, company name, and optional public sector anchor."""
    if not isinstance(symbol, str) or re.fullmatch(r"[0-9]{6}", symbol) is None:
        raise ValueError("invalid public symbol")
    if not isinstance(company, str):
        raise ValueError("invalid public company name")
    company = " ".join(company.split())
    if not 1 <= len(company) <= 80 or "|" in company:
        raise ValueError("invalid public company name")
    sector_anchor = ""
    if sector is not None:
        if not isinstance(sector, str):
            raise ValueError("invalid public sector")
        sector_anchor = " ".join(sector.split())
        if len(sector_anchor) > 60 or "|" in sector_anchor:
            raise ValueError("invalid public sector")
    subject = (f"{symbol} {company}（行业/产业链：{sector_anchor}）"
               if sector_anchor else f"{symbol} {company}")
    topics = (
        "行业与产业链突发热点：海外/国内龙头与关键人物最新表态、技术路线变动、行业政策、关税与地缘冲突、上下游供需与订单异动",
        "个股突发舆情与经营变化：管理层/大股东动向、突发社会舆情、经营事故、供应链与产能异动",
        "公司及交易所公告：财报业绩、监管问询、更正或减持",
    )
    prefix = f"{company} {symbol} {sector_anchor}".strip()
    return {
        PRIMARY: {
            "SearchTopic": (
                f"聚焦近7-14天可能影响上市公司 {subject} 的突发时事与产业链催化（不等公司公告）："
                + "；".join(topics)
                + "。优先最新一手新闻，列标题、发布时间、原始出处和链接；区分独立报道、转载与待核传闻。"
                  "不提供交易建议；没有可核实内容就说明覆盖局限。"
            ),
            "research_effort": "standard",
        },
        SECONDARY: {
            "SearchTopic": (
                f"聚焦近7-14天可能影响上市公司 {subject} 的突发时事与产业链催化（不等公司公告）："
                + "；".join(topics)
                + "。优先最新一手新闻并附来源链接，不给交易建议。"
            ),
            "Keywords": f"{prefix} 最新 行业热点 产业链 政策 关税 龙头表态, {company} {symbol} 突发舆情 经营 业绩 公告",
            "ShowURL": True,
        },
        BACKUP: {
            "query": f"{prefix} 最新 行业热点 产业链 政策 关税 突发舆情 龙头表态 业绩",
            "topic": "news",
            "time_range": "month",
            "search_depth": "advanced",
            "max_results": 8,
        },
    }


def provider_text(provider, reply):
    """Normalize the known stdio reply shapes, rejecting oversized text."""
    if not isinstance(reply, dict) or reply.get("status") != "success":
        return None
    result = reply.get("result")
    if provider in (PRIMARY, SECONDARY):
        blocks = result.get("content") if isinstance(result, dict) else None
        if (not isinstance(blocks, list) or len(blocks) != 1
                or not isinstance(blocks[0], dict) or blocks[0].get("type") != "text"):
            return None
        result = blocks[0].get("text")
    elif provider != BACKUP:
        return None
    if not isinstance(result, str) or not result.strip() or len(result) > _MAX_RESULT_CHARS:
        return None
    return result


def search_event_leads(symbol, company, *, run, inspect, deadline,
                       primary_seconds, backup_reserve_seconds, clock=monotonic):
    """Use the caller's absolute deadline; reserve time for at most one backup.

    run(provider, payload, deadline=...) returns a status and optional reply.
    inspect(provider, text, deadline=...) returns status and optional leads.
    Both must enforce their deadlines; a result arriving late is discarded here.
    """
    numbers = (deadline, primary_seconds, backup_reserve_seconds)
    if (any(type(value) not in (int, float) or not math.isfinite(value)
            for value in numbers)
            or primary_seconds <= 0 or backup_reserve_seconds <= 0):
        raise ValueError("invalid search budget")
    requests = public_requests(symbol, company)
    attempts = []

    def attempt(provider, until):
        started = clock()
        if until <= started:
            return {"status": "unavailable", "reason": "no_time_remaining"}
        attempts.append({"provider": provider})
        try:
            response = run(provider, requests[provider], deadline=until)
            if clock() >= until:
                return {"status": "timeout"}
            if not isinstance(response, dict):
                return {"status": "error", "reason": "invalid_runner_reply"}
            state = response.get("status")
            if state in ("timeout", "error", "unavailable"):
                return {"status": state}
            text = provider_text(provider, response.get("reply")) if state == "ok" else None
            if text is None:
                return {"status": "error", "reason": "invalid_provider_reply"}
            result = inspect(provider, text, deadline=until)
            if clock() >= until:
                return {"status": "timeout"}
            if not isinstance(result, dict) or result.get("status") not in _INSPECTED:
                return {"status": "unverified_leads"}
            if result["status"] == "leads":
                leads = result.get("leads")
                if (not isinstance(leads, list) or not leads
                        or any(not isinstance(lead, dict) for lead in leads)):
                    return {"status": "unverified_leads"}
                return {"status": "leads", "leads": leads[:5]}
            return {"status": result["status"]}
        except Exception:
            # Do not expose subprocess stderr, provider credentials or queries.
            return {"status": "error", "reason": "search_adapter_failed"}

    primary_end = min(clock() + primary_seconds, deadline - backup_reserve_seconds)
    result = attempt(PRIMARY, primary_end)
    if attempts:
        attempts[-1]["status"] = result["status"]
    provider = PRIMARY
    if result["status"] in _FAILURES and clock() < deadline:
        provider = BACKUP
        count = len(attempts)
        result = attempt(BACKUP, deadline)
        if len(attempts) > count:
            attempts[-1]["status"] = result["status"]

    if result["status"] == "leads":
        return {"status": "leads", "provider": provider, "attempts": attempts,
                "leads": result["leads"], "scope": "research_leads_not_trade_signals"}
    if result["status"] == "no_relevant_leads":
        return {"status": "no_relevant_leads", "provider": provider, "attempts": attempts,
                "scope": "no_relevant_leads_in_this_search_only"}
    return {"status": "unverified", "attempts": attempts,
            "reason": result.get("reason", result["status"])}