"""GuanLan sell_check command adapter; no IO at import."""
import os
import re
from pathlib import Path

from filelock import FileLock, Timeout

from sell_check_service import check_sell
from sell_market_worker import fetch_market
from sell_search_runner import make_runner


def _search_dependencies(root, env):
    if env.get("GUANLAN_SELL_SEARCH_ENABLED") != "1":
        return None, None
    node = env.get("GUANLAN_SELL_SEARCH_NODE")
    keys = {
        "YouSearch": env.get("GUANLAN_SELL_YOUSEARCH_KEY"),
        "TavilySearch": env.get("GUANLAN_SELL_TAVILY_KEY"),
    }
    if not node or not any(keys.values()):
        return None, None

    cache = root / ".sell-event-cache"
    try:
        runner = make_runner(root.parent, node, keys)
        cache.mkdir(exist_ok=True)
        if cache.is_symlink() or cache.resolve(strict=True) != cache:
            return None, None
        lock_path = cache / "search.lock"
        if lock_path.is_symlink():
            return None, None
        search_lock = FileLock(str(lock_path))
    except (OSError, ValueError, TypeError):
        return None, None

    def run(provider, payload, *, deadline):
        try:
            # Never queue behind another sell_check. Only the network attempt
            # holds this lock; it is independent of the ledger lock.
            with search_lock.acquire(timeout=0):
                return runner(provider, payload, deadline=deadline)
        except Timeout:
            return {"status": "unavailable", "reason": "search_busy"}
        except OSError:
            return {"status": "unavailable", "reason": "search_lock_unavailable"}

    return run, cache


def dispatch_sell_check(root, lock, symbol, params, *, fee_fn, env=None):
    """Validate the public command; do not accept paths or credentials as input."""
    if (not isinstance(symbol, str) or re.fullmatch(r"[0-9]{6}", symbol) is None
            or not isinstance(params, dict)
            or set(params) - {"domain", "fast", "force_refresh"}):
        return {"status": "error", "reason": "invalid_sell_check_parameters"}
    domain = params.get("domain", "real")
    fast = params.get("fast", False)
    force_refresh = params.get("force_refresh", False)
    if (domain not in ("real", "paper") or type(fast) is not bool
            or type(force_refresh) is not bool or (fast and force_refresh)):
        return {"status": "error", "reason": "invalid_sell_check_parameters"}

    root = Path(root).resolve()
    runner, cache = (None, None) if fast else _search_dependencies(
        root, os.environ if env is None else env)
    return check_sell(
        root, lock, domain=domain, symbol=symbol, market=fetch_market,
        fee_fn=fee_fn, runner=runner, cache_root=cache,
        fast=fast, force_refresh=force_refresh,
    )