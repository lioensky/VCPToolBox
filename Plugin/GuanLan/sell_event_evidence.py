"""Extract bounded research leads without fetching or verifying URLs."""
import re
from time import monotonic
from urllib.parse import urlsplit


_MAX_TEXT = 64000
_HEADING = re.compile(
    r"^\s*(?:\d{1,3}\.|[-*])\s*(?:\*\*)?\[([^\]\r\n]{1,300})\]"
    r"\((?:<(https?://[^<>\s]{1,2048})>|(https?://[^()\s]{1,2048}))\)"
    r"(?:\*\*)?\s*$"
)
_CITE_LINE = re.compile(
    r"^\s*\[cite:\s*\d{1,3}\]\s*([^\r\n]{1,300}?):\s*(https?://\S{1,2048})\s*$"
)
_NUMBERED = re.compile(r"^\s*\d{1,3}\.\s+")
_CTRL = re.compile(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]")


def _label(value, size):
    return " ".join(_CTRL.sub(" ", value).split())[:size]


def _public_link(value):
    # This only validates the link shape for display. It is not source
    # authentication, fetch permission, or a network allowlist.
    try:
        parsed = urlsplit(value)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname
                or parsed.username is not None or parsed.password is not None
                or "\\" in value or _CTRL.search(value)):
            return None
        parsed.port  # Reject malformed ports.
        return parsed.hostname.lower().rstrip("."), parsed._replace(fragment="").geturl()
    except ValueError:
        return None


def inspect_search_reply(provider, text, *, deadline, clock=monotonic):
    """Return citations as unverified leads, never as a sell signal."""
    if (provider not in ("YouSearch", "VSearch", "TavilySearch")
            or not isinstance(text, str) or len(text) > _MAX_TEXT
            or clock() >= deadline):
        return {"status": "unverified_leads"}

    lines = text.splitlines()
    if provider == "YouSearch":
        # Do not take links in the generated narrative as provider citations.
        headings = [i for i, line in enumerate(lines)
                    if line.strip() == "### 参考来源"]
        if not headings:
            return {"status": "unverified_leads"}
        lines = lines[headings[-1] + 1:]
    elif provider == "TavilySearch" and text.strip() == "未找到相关搜索结果。":
        return {"status": "no_relevant_leads"}

    leads, seen = [], set()
    for index, line in enumerate(lines):
        if clock() >= deadline:
            return {"status": "unverified_leads"}
        raw_title = raw_url = None
        match = _HEADING.fullmatch(line)
        if match:
            raw_title = match.group(1)
            raw_url = match.group(2) or match.group(3)
        elif provider == "VSearch":
            cite_match = _CITE_LINE.fullmatch(line)
            if cite_match:
                raw_title = cite_match.group(1)
                raw_url = cite_match.group(2)
        if not raw_title or not raw_url:
            continue
        public = _public_link(raw_url)
        if public is None:
            continue
        domain, url = public
        title = _label(raw_title, 180)
        if not title or url in seen:
            continue
        seen.add(url)

        snippets = []
        for offset in range(index + 1, min(index + 7, len(lines))):
            tail = lines[offset].strip()
            if _NUMBERED.match(tail) or tail.startswith(("#", "---")):
                break
            if tail:
                snippets.append(_label(tail.lstrip("> "), 350))
        leads.append({
            "title": title,
            "url": url,
            "source_domain": domain,
            "provider": provider,
            "snippet": _label(" ".join(snippets), 450) or None,
            "published_at": None,
            "verification": "unverified_search_lead",
        })
        if len(leads) == 5:
            break
    if not leads or clock() >= deadline:
        return {"status": "unverified_leads"}
    return {"status": "leads", "leads": leads}