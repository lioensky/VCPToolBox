"""Read operator-reviewed bank disclosures and explicit per-bank policy.

Does not fetch or authenticate reports. Values are stated percentages:
150.0 means 150%, not 1.5. No regulatory or strategy threshold is inferred.
"""
import json
import math
import re
import stat
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

_LIMIT = 2 * 1024 * 1024
_HOSTS = {"www.cninfo.com.cn", "static.cninfo.com.cn", "www.sse.com.cn",
          "static.sse.com.cn", "www.szse.cn", "disc.static.szse.cn"}
_FIELDS = {"symbol", "report_period", "disclosed_on", "scope",
           "metric", "value_pct", "source_url"}

def _date(text):
    if not isinstance(text, str) or not re.fullmatch(r"[0-9]{8}", text):
        raise ValueError("expected YYYYMMDD")
    if datetime.strptime(text, "%Y%m%d").strftime("%Y%m%d") != text:
        raise ValueError("noncanonical date")
    return text

def _percent(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("invalid percentage")
    return value

def _load(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or path.is_symlink()
            or getattr(info, "st_file_attributes", 0) & 1024
            or info.st_size > _LIMIT):
        raise ValueError("invalid local input file")
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate JSON key")
            result[key] = value
        return result
    with path.open("rb") as stream:
        raw = stream.read(_LIMIT + 1)
    if len(raw) > _LIMIT:
        raise ValueError("input too large")
    return json.loads(raw, object_pairs_hook=unique)

def inputs_fingerprint(root):
    from hashlib import sha256

    root = Path(root)
    digest = sha256()
    for name in ("bank_provision_policy.json", "bank_provision_disclosures.json"):
        path = root / name
        try:
            info = path.lstat()
        except FileNotFoundError:
            digest.update(b"\x00")
            continue
        if (not stat.S_ISREG(info.st_mode) or path.is_symlink()
                or getattr(info, "st_file_attributes", 0) & 1024
                or info.st_size > _LIMIT):
            raise ValueError("invalid local bank input file")
        with path.open("rb") as stream:
            raw = stream.read(_LIMIT + 1)
        if len(raw) > _LIMIT:
            raise ValueError("bank input too large")
        digest.update(b"\x01" + sha256(raw).digest())
    return digest.hexdigest()


def evaluate(root, symbol, report_period, *, as_of):
    """Return the verified-input state for this bank and selected report period."""
    result = {"state": "UNKNOWN", "value_pct": None, "threshold_pct": None,
              "configured": False, "reason": "no_reviewed_disclosure"}
    root = Path(root)
    try:
        if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}", symbol):
            raise ValueError("invalid symbol")
        cutoff = _date(as_of)
        try:
            policy = _load(root / "bank_provision_policy.json")
        except FileNotFoundError:
            policy = {}
        if not isinstance(policy, dict):
            raise ValueError("invalid bank policy")
        if symbol in policy:
            threshold = _percent(policy[symbol])
            if threshold <= 0:
                raise ValueError("bank threshold must be positive")
            result.update(configured=True, threshold_pct=threshold)
    except (OSError, ValueError, TypeError, OverflowError):
        result.update(reason="invalid_bank_policy_or_context", policy_error=True)
        return result
    if report_period is None:
        result["reason"] = "financial_report_period_unverified"
        return result
    try:
        period = _date(report_period)
        if period >= cutoff or period[-4:] not in ("0331", "0630", "0930", "1231"):
            raise ValueError("invalid report period")
        rows = _load(root / "bank_provision_disclosures.json")
        if not isinstance(rows, list):
            raise ValueError("expected list of bank disclosures")
        matches = []
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid disclosure row")
            if row.get("symbol") != symbol:
                continue
            if set(row) != _FIELDS:
                raise ValueError("missing or unexpected disclosure fields")
            end = _date(row["report_period"])
            disclosed = _date(row["disclosed_on"])
            if disclosed < end:
                raise ValueError("disclosure before report period")
            if end != period or disclosed >= cutoff:
                continue
            url = urlsplit(row["source_url"])
            if (row["scope"] != "consolidated"
                    or row["metric"] != "loan_loss_provision_coverage_pct"
                    or url.scheme != "https" or url.netloc.lower() not in _HOSTS
                    or url.path in ("", "/")):
                raise ValueError("unverified provenance or reporting scope")
            matches.append((_percent(row["value_pct"]), disclosed, row["source_url"]))
        if not matches:
            return result
        # No revision identifier is available: conflicting values are unknown,
        # rather than silently choosing one by file order or publication date.
        if len({item[0] for item in matches}) != 1:
            result["reason"] = "conflicting_disclosure_values"
            return result
        value, disclosed, source = max(matches, key=lambda row: (row[1], row[2]))
        result.update(value_pct=value, report_period=period, disclosed_on=disclosed,
                      source_url=source, source_kind="operator_reviewed_disclosure")
        if not result["configured"]:
            result["reason"] = "no_configured_bank_threshold"
        elif value >= result["threshold_pct"]:
            result.update(state="PASS", reason="meets_configured_bank_threshold")
        else:
            result.update(state="FAIL", reason="below_configured_bank_threshold")
    except FileNotFoundError:
        pass
    except (OSError, ValueError, TypeError, OverflowError, AttributeError):
        result["reason"] = "invalid_disclosure_source"
    return result