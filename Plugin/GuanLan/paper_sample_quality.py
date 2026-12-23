"""Read-only experimental sample eligibility. Never changes accounting."""
import hashlib
import json
import os
import re
import stat
from datetime import date, datetime
from pathlib import Path

FILENAME = "paper_sample_exclusions_v1.json"
MAX_BYTES = 1024 * 1024
GROUPS = frozenset(("exp", "ctrl_a", "ctrl_b"))
REASONS = frozenset((
    "invalid_sampling_proposal",
    "execution_contamination",
    "duplicate_experiment",
    "invalid_experimental_basis",
))


def _unique_object(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("duplicate exclusion field")
        out[key] = value
    return out


def _validate(document):
    if (not isinstance(document, dict)
            or set(document) != {"schema", "excluded"}
            or type(document.get("schema")) is not int
            or document["schema"] != 1
            or not isinstance(document.get("excluded"), list)):
        raise ValueError("invalid sample exclusion document")
    result = {}
    for row in document["excluded"]:
        required = {
            "domain", "position_id", "symbol", "group", "entry_date",
            "reason_code", "evidence_ref", "recorded_at",
        }
        if not isinstance(row, dict) or set(row) != required:
            raise ValueError("invalid sample exclusion fields")
        if not all(isinstance(v, str) and v.strip() == v and v for v in row.values()):
            raise ValueError("invalid sample exclusion value")
        pid = row["position_id"]
        if (row["domain"] != "paper" or row["group"] not in GROUPS
                or row["reason_code"] not in REASONS
                or not re.fullmatch(r"pos\.paper\.[0-9a-f]{32}", pid)
                or not re.fullmatch(r"[0-9]{6}", row["symbol"])
                or pid in result or len(row["evidence_ref"]) > 512):
            raise ValueError("invalid or duplicate sample identity")
        entry = date.fromisoformat(row["entry_date"])
        stamp = datetime.fromisoformat(row["recorded_at"])
        if (entry.isoformat() != row["entry_date"]
                or stamp.tzinfo is None or stamp.utcoffset() is None):
            raise ValueError("invalid exclusion chronology")
        from datetime import timezone, timedelta
        if stamp.astimezone(timezone(timedelta(hours=8))).date() < entry:
            raise ValueError("exclusion predates purchase")
        result[pid] = dict(row)
    return result


def read_registry(root):
    """No registry is not evidence that every historical sample is clean."""
    path = Path(root) / FILENAME
    try:
        if not os.path.lexists(path):
            return {"status": "not_configured", "records": {}, "sha256": None}
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or path.is_symlink()
                or getattr(info, "st_file_attributes", 0) & 1024
                or info.st_size > MAX_BYTES):
            raise ValueError("unsafe registry")
        raw = path.read_bytes()
        if len(raw) > MAX_BYTES:
            raise ValueError("registry too large")
        doc = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_unique_object)
        records = _validate(doc)
        return {"status": "ok", "records": records,
                "sha256": hashlib.sha256(raw).hexdigest()}
    except (OSError, ValueError, TypeError, OverflowError, RecursionError):
        return {"status": "unavailable", "records": None, "sha256": None}


def classify(registry, *, domain, position_id, symbol, group, entry_date=None):
    """Eligibility for comparative statistics only, not for booking."""
    if domain == "real":
        return "not_applicable"
    if domain != "paper" or group not in GROUPS:
        return "unverified"
    if not isinstance(position_id, str) or not position_id:
        return "unverified"
    status = registry.get("status")
    if status == "not_configured":
        return "not_configured"
    if status != "ok" or not isinstance(registry.get("records"), dict):
        return "unverified"
    row = registry["records"].get(position_id)
    if row is None:
        return "not_excluded"
    if (row["symbol"] != symbol or row["group"] != group
            or (entry_date is not None and row["entry_date"] != entry_date)):
        return "identity_conflict"
    return "excluded"


def public_summary(registry):
    """Return counts and provenance without exposing private evidence."""
    records = registry.get("records")
    return {
        "status": registry.get("status", "unavailable"),
        "configured_exclusions": len(records) if isinstance(records, dict)
                                 and registry.get("status") == "ok" else None,
        "registry_sha256": registry.get("sha256"),
        "scope": "experiment_comparison_only_accounting_unchanged",
    }