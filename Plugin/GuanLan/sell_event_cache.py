"""Short-lived cache for public research leads only; no IO at import."""
import hashlib
import json
import math
import os
import re
import stat
import tempfile
from pathlib import Path
from time import time
from urllib.parse import urlsplit


_SCHEMA = 1
_MAX_BYTES = 32768
_PROVIDERS = ("YouSearch", "VSearch", "TavilySearch")


def scope_key(symbol, public_requests):
    """Changes in public query scope or provider options isolate old entries."""
    if not isinstance(symbol, str) or re.fullmatch(r"[0-9]{6}", symbol) is None:
        raise ValueError("invalid symbol")
    if not isinstance(public_requests, dict) or set(public_requests) != set(_PROVIDERS):
        raise ValueError("invalid public request scope")
    raw = json.dumps([_SCHEMA, symbol, public_requests], ensure_ascii=False,
                     sort_keys=True, allow_nan=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _path(root, key):
    if not isinstance(key, str) or re.fullmatch(r"[0-9a-f]{64}", key) is None:
        raise ValueError("invalid cache key")
    return Path(root) / (key + ".json")


def _public_leads(result):
    """Allowlist fields; a cache hit must never upgrade verification status."""
    if not isinstance(result, dict) or result.get("status") != "leads":
        return None
    provider = result.get("provider")
    rows = result.get("leads")
    if (provider not in _PROVIDERS or not isinstance(rows, list)
            or not 1 <= len(rows) <= 5):
        return None
    leads = []
    for row in rows:
        if (not isinstance(row, dict)
                or row.get("verification") != "unverified_search_lead"
                or row.get("provider") != provider):
            return None
        title, url, snippet = row.get("title"), row.get("url"), row.get("snippet")
        if (not isinstance(title, str) or not 1 <= len(title) <= 180
                or not isinstance(url, str) or len(url) > 2048
                or any(ord(c) < 33 or c.isspace() for c in url) or "\\" in url
                or (snippet is not None
                    and (not isinstance(snippet, str) or len(snippet) > 450))):
            return None
        try:
            parsed = urlsplit(url)
            if (parsed.scheme not in ("https", "http") or not parsed.hostname
                    or parsed.username is not None or parsed.password is not None):
                return None
            parsed.port
        except ValueError:
            return None
        leads.append({"title": title, "url": url, "snippet": snippet,
                      "source_domain": parsed.hostname.lower().rstrip("."),
                      "provider": provider, "published_at": None,
                      "verification": "unverified_search_lead"})
    return {"status": "leads", "provider": provider, "leads": leads,
            "scope": "research_leads_not_trade_signals"}


def load(root, key, *, force_refresh=False, ttl_seconds=1200, clock=time):
    if force_refresh:
        return None
    if type(ttl_seconds) is not int or not 900 <= ttl_seconds <= 1800:
        raise ValueError("cache TTL must be 15 to 30 minutes")
    path = _path(root, key)
    try:
        if path.parent.is_symlink() or not stat.S_ISREG(path.lstat().st_mode):
            return None
        with path.open("rb") as file:
            raw = file.read(_MAX_BYTES + 1)
        if len(raw) > _MAX_BYTES:
            return None
        record = json.loads(raw)
        if (not isinstance(record, dict) or record.get("schema") != _SCHEMA
                or record.get("key") != key):
            return None
        stored = record.get("fetched_at_epoch")
        if type(stored) not in (int, float) or not math.isfinite(stored):
            return None
        age = clock() - stored
        if not 0 <= age < ttl_seconds:
            return None
        leads = _public_leads(record.get("event"))
        if leads is None:
            return None
        return dict(leads, cache="hit", cache_age_seconds=int(age),
                    fetched_at_epoch=stored)
    except (OSError, ValueError, OverflowError):
        return None


def save(root, key, result, *, fetched_at_epoch):
    """Atomic best-effort write to the dedicated cache; never touch a ledger."""
    path = _path(root, key)
    leads = _public_leads(result)
    if (leads is None or type(fetched_at_epoch) not in (int, float)
            or not math.isfinite(fetched_at_epoch)):
        return False
    record = {"schema": _SCHEMA, "key": key, "event": leads,
              "fetched_at_epoch": fetched_at_epoch}
    raw = json.dumps(record, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(raw) > _MAX_BYTES:
        return False
    temporary = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.parent.is_symlink() or path.is_symlink():
            return False
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=path.parent, prefix=".event-", suffix=".tmp", delete=False,
        ) as file:
            temporary = Path(file.name)
            file.write(raw)
        os.replace(temporary, path)
        temporary = None
        return True
    except OSError:
        return False
    finally:
        if temporary is not None:
            try:
                temporary.unlink()
            except OSError:
                pass