"""Guarded, read-only intake for the daily brief.

No host import, default production path, or market access at module load.
The caller supplies the same host modules used by the existing plugin.
"""

from pathlib import Path
import stat

from filelock import Timeout

import real_ledger
from ledger_guard import recovered_access
from ledger_recovery import RecoveryStore, RecoveryError
from gl_brief_snapshot import SnapshotError


REAL_FILES = {
    "POSITIONS_PATH": "positions.json",
    "TRADES_PATH": "trades.json",
    "ACCOUNT_PATH": "account.json",
}
PAPER_FILES = {
    "P_POSITIONS": "paper_positions.json",
    "P_TRADES": "paper_trades.jsonl",
    "P_ACCOUNT": "paper_account.json",
    "P_JUDGMENTS": "judgments.jsonl",
}


def _paths(module, required, root):
    result = {}
    for attribute, filename in required.items():
        path = Path(getattr(module, attribute))
        if path.name != filename or path.parent.resolve() != root:
            raise SnapshotError("ledger_root_mismatch")
        if path.is_symlink():
            raise SnapshotError("ledger_link_not_supported")
        result[attribute] = path
    return result


def _require_file(path, domain):
    try:
        info = path.lstat()
    except FileNotFoundError as exc:
        raise SnapshotError(domain + "_ledger_file_missing") from exc
    except OSError as exc:
        raise SnapshotError(domain + "_ledger_file_unavailable") from exc
    if not stat.S_ISREG(info.st_mode):
        raise SnapshotError(domain + "_ledger_file_invalid")


def _require_idle_journal(root, filename, domain):
    path = root / filename
    try:
        path.lstat()
    except FileNotFoundError:
        return
    except OSError as exc:
        raise SnapshotError(domain + "_journal_unverified") from exc
    # Reporting is not an authorization to repair pending transactions.
    raise SnapshotError(domain + "_recovery_pending")


def _check_journals(root):
    _require_idle_journal(
        root, real_ledger.RealRecoveryStore.JOURNAL, "real"
    )
    _require_idle_journal(root, RecoveryStore.JOURNAL, "paper")


def read_ledgers(*, real_host, paper_host, timeout=5):
    """Return validated documents from one shared-lock interval.

    All participating business writers must respect the canonical DATA_LOCK.
    The original ledger files are required even for zero holdings. Missing
    documents are not interpreted as an unbooked account.
    """
    if type(timeout) not in (int, float) or not (0 <= timeout <= 10):
        raise SnapshotError("invalid_ledger_timeout")

    try:
        root = Path(real_host.PLUGIN_DIR).resolve(strict=True)
        if not root.is_dir():
            raise SnapshotError("ledger_root_invalid")
        lock = real_host.DATA_LOCK
        lock_path = Path(lock.lock_file)
        if (lock_path.name != "guanlan.lock"
                or lock_path.parent.resolve() != root
                or lock_path.is_symlink()):
            raise SnapshotError("ledger_lock_mismatch")
        if real_ledger.current_batch() is not None:
            raise SnapshotError("nested_real_ledger_read")
        if paper_host._ACTIVE_BATCH.get() is not None:
            raise SnapshotError("nested_paper_ledger_read")

        with lock.acquire(timeout=timeout):
            real_paths = _paths(real_host, REAL_FILES, root)
            paper_paths = _paths(paper_host, PAPER_FILES, root)
            _check_journals(root)

            for path in real_paths.values():
                _require_file(path, "real")
            for key, path in paper_paths.items():
                if key != "P_JUDGMENTS":
                    _require_file(path, "paper")

            with real_ledger.access(tuple(real_paths.values()), lock) as batch:
                real = {
                    "account": real_host.read_account(),
                    "positions": real_host.read_positions(),
                    "trades": real_host.read_trades(),
                }
                if batch.changes:
                    raise SnapshotError("unexpected_real_staged_changes")

            with recovered_access(root, set(PAPER_FILES.values()), lock):
                paper = {
                    "account": paper_host.read_paper_account(),
                    "positions": paper_host.read_paper_positions(),
                    "trades": paper_host.read_paper_trades(),
                }

            _check_journals(root)
            return {"real": real, "paper": paper}

    except SnapshotError:
        raise
    except Timeout as exc:
        raise SnapshotError("ledger_busy") from exc
    except RecoveryError as exc:
        raise SnapshotError("ledger_recovery_unavailable") from exc
    except (OSError, ValueError, TypeError, AttributeError,
            UnicodeError, OverflowError) as exc:
        raise SnapshotError("ledger_read_unavailable") from exc