"""Local daily-bar archive, readback and explicit opt-in cleanup; no ledger or network access."""
import argparse
import ctypes
import errno
import hashlib
import json
import os
import re
import stat
import tempfile
from datetime import datetime
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, BadZipFile

ARCHIVE = "kline_archive_v1"
LIMIT = 64 * 1024 * 1024

def _day(day):
    if not isinstance(day, str) or not re.fullmatch(r"[0-9]{8}", day):
        raise ValueError("invalid snapshot day")
    if datetime.strptime(day, "%Y%m%d").strftime("%Y%m%d") != day:
        raise ValueError("noncanonical snapshot day")
    return day

def _ordinary(path, directory=False):
    mode = path.lstat()
    if (path.is_symlink() or getattr(mode, "st_file_attributes", 0) & 1024
            or not (stat.S_ISDIR if directory else stat.S_ISREG)(mode.st_mode)):
        raise ValueError("unsafe snapshot path: " + path.name)

def _locations(root, day):
    root = Path(root)
    _ordinary(root, True)
    day = _day(day)
    folder = root / ARCHIVE
    if os.path.lexists(folder):
        _ordinary(folder, True)
    return folder / (day + ".zip"), {
        kind: root / f"kline_{kind}_{day}.json" for kind in ("daily", "adj")}

def _raw(path):
    _ordinary(path)
    if path.stat().st_size > LIMIT:
        raise ValueError("snapshot exceeds supported size")
    return path.read_bytes()

def _pair(path, names):
    _ordinary(path)
    try:
        with ZipFile(path) as z:
            members = z.infolist()
            if (len(members) != 3 or set(z.namelist()) != set(names) | {"sha256.json"}
                    or any(i.file_size > LIMIT for i in members)
                    or z.getinfo("sha256.json").file_size > 2048):
                raise ValueError("unexpected archive members")
            data = {name: z.read(name) for name in names}
            if json.loads(z.read("sha256.json")) != {
                    n: hashlib.sha256(b).hexdigest() for n,b in data.items()}:
                raise ValueError("archived snapshot digest mismatch")
            return data
    except (BadZipFile, EOFError, RuntimeError) as exc:
        raise ValueError("unreadable snapshot archive") from exc

def pending_path(root, day):
    return Path(root) / (".kline_pending_" + _day(day) + ".json")


def read(root, day, kind):
    _day(day)
    if not os.path.lexists(root):
        return None
    archive, paths = _locations(root, day)
    path = paths[kind]
    pending = pending_path(root, day)
    if os.path.lexists(pending):
        return None
    hot = [p for p in paths.values() if os.path.lexists(p)]
    if os.path.lexists(pending):
        return None
    if len(hot) == 1 and os.path.lexists(archive):
        pair = _pair(archive, [p.name for p in paths.values()])
        try:
            online = _raw(hot[0])
        except FileNotFoundError:
            # Cleanup may have removed the last verified online member.
            online = pair[hot[0].name]
        if online != pair[hot[0].name]:
            raise ValueError("partial online pair conflicts with archive")
        raw = pair[path.name]
    elif path in hot:
        try:
            raw = _raw(path)
        except FileNotFoundError:
            raw = _pair(archive, [p.name for p in paths.values()])[path.name]
    elif os.path.lexists(archive):
        raw = _pair(archive, [p.name for p in paths.values()])[path.name]
    else:
        return None
    doc = json.loads(raw)
    if not isinstance(doc, dict):
        raise ValueError("invalid snapshot document")
    return doc

def read_pair(root, day):
    _day(day)
    if not os.path.lexists(root):
        return None, None
    archive, paths = _locations(root, day)
    pending = pending_path(root, day)
    if os.path.lexists(pending):
        return None, None
    hot = [p for p in paths.values() if os.path.lexists(p)]
    if os.path.lexists(pending):
        return None, None
    names = [paths["daily"].name, paths["adj"].name]
    if len(hot) == 2:
        try:
            raw_map = {p.name: _raw(p) for p in (paths["daily"], paths["adj"])}
        except FileNotFoundError:
            if not os.path.lexists(archive):
                return None, None
            raw_map = _pair(archive, names)
    elif len(hot) == 1 and os.path.lexists(archive):
        raw_map = _pair(archive, names)
        try:
            online = _raw(hot[0])
        except FileNotFoundError:
            online = raw_map[hot[0].name]
        if online != raw_map[hot[0].name]:
            raise ValueError("partial online pair conflicts with archive")
    elif len(hot) == 0 and os.path.lexists(archive):
        raw_map = _pair(archive, names)
    else:
        return None, None
    docs = []
    for name in names:
        doc = json.loads(raw_map[name])
        if not isinstance(doc, dict):
            raise ValueError("invalid snapshot document")
        docs.append(doc)
    return docs[0], docs[1]

def days(root):
    root = Path(root)
    if not root.exists():
        return []
    _ordinary(root, True)
    found = set()
    for path in root.glob("kline_daily_*.json"):
        m = re.fullmatch(r"kline_daily_([0-9]{8})\.json", path.name)
        if m:
            found.add(_day(m[1]))
    folder = root / ARCHIVE
    if os.path.lexists(folder):
        _ordinary(folder, True)
        for path in folder.glob("*.zip"):
            found.add(_day(path.stem))
    return sorted(day for day in found if not os.path.lexists(pending_path(root, day)))

def _publish_exclusive(temp: Path, archive: Path) -> None:
    """Atomically publish temp -> archive without ever overwriting an existing archive."""
    try:
        os.link(temp, archive)
        return
    except PermissionError:
        if os.name != "nt":
            raise
    # Windows ACL-restricted sandboxes may deny CreateHardLinkW while allowing
    # same-directory rename. MoveFileExW with dwFlags=0 fails if destination exists.
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.MoveFileExW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32]
    kernel32.MoveFileExW.restype = ctypes.c_int
    if not kernel32.MoveFileExW(str(temp), str(archive), 0):
        err = ctypes.get_last_error()
        if err in (80, 183):  # ERROR_FILE_EXISTS / ERROR_ALREADY_EXISTS
            raise FileExistsError(errno.EEXIST, os.strerror(errno.EEXIST), str(archive))
        raise ctypes.WinError(err)


def archive_pair(root, day):
    archive, paths = _locations(root, day)
    if os.path.lexists(pending_path(root, day)):
        raise ValueError("snapshot publication is pending")
    data = {p.name: _raw(p) for p in paths.values()}
    for raw in data.values():
        doc = json.loads(raw)
        if not isinstance(doc, dict) or doc.get("_meta", {}).get("trade_date") != day:
            raise ValueError("source date not verified")
    archive.parent.mkdir(exist_ok=True)
    _ordinary(archive.parent, True)
    if os.path.lexists(archive):
        if _pair(archive, data) != data:
            raise ValueError("archive/source conflict; nothing overwritten")
        return "already_verified"
    fd, name = tempfile.mkstemp(dir=archive.parent, suffix=".tmp")
    os.close(fd)
    temp = Path(name)
    try:
        with ZipFile(temp, "w", compression=ZIP_DEFLATED) as z:
            for member, raw in data.items():
                z.writestr(member, raw)
            z.writestr("sha256.json", json.dumps({
                member: hashlib.sha256(raw).hexdigest() for member, raw in data.items()}))
        if (_pair(temp, data) != data
                or any(_raw(p) != data[p.name] for p in paths.values())):
            raise ValueError("archive verification failed or source changed")
        # Publish only a complete file, never replace another writer's archive.
        _publish_exclusive(temp, archive)
        return "archived_verified"
    finally:
        temp.unlink(missing_ok=True)

def plan(root, keep=120):
    if type(keep) is not int or keep < 60:
        raise ValueError("keep at least 60 observed dates")
    candidates, incomplete = [], []
    for day in days(root)[:-keep]:
        archive, pair = _locations(root, day)
        present = [os.path.lexists(p) for p in pair.values()]
        if all(present):
            candidates.append(day)
        elif any(present) or not archive.is_file():
            incomplete.append(day)
    return {"keep_observed_dates":keep,"candidate_days":candidates,
            "incomplete_hot_pairs":incomplete,"source_deletion":False}

def compact_copy(root, destination, keep=120):
    """Build a compact market_data copy. Never unlink a file in the input tree."""
    import shutil
    root = Path(root).resolve(strict=True)
    dst = Path(destination).absolute()
    parent = dst.parent.resolve(strict=True)
    dst = parent / dst.name
    if dst == root or root in dst.parents or dst in root.parents:
        raise ValueError("source and destination must be separate trees")
    selection = plan(root, keep)
    def inventory(folder):
        dirs, files = set(), {}
        def fail(exc):
            raise exc
        for base, children, names in os.walk(folder, onerror=fail, followlinks=False):
            base = Path(base)
            for name in children:
                p = base/name
                _ordinary(p, True)
                dirs.add(p.relative_to(folder))
            for name in names:
                p = base/name
                _ordinary(p)
                h = hashlib.sha256()
                with p.open("rb") as stream:
                    for block in iter(lambda: stream.read(1024 * 1024), b""):
                        h.update(block)
                files[p.relative_to(folder)] = (p.stat().st_size, h.digest())
        return dirs, files
    before = inventory(root)
    if Path("INCOMPLETE") in before[1] or Path("INCOMPLETE") in before[0]:
        raise ValueError("incomplete source tree")
    dst.mkdir(exist_ok=False)
    marker = dst/"INCOMPLETE"
    marker.touch(exist_ok=False)
    for rel in sorted(before[0]):
        (dst/rel).mkdir(exist_ok=False)
    for rel in before[1]:
        _ordinary(root/rel)
        shutil.copy2(root/rel, dst/rel)
    copied_dirs, copied_files = inventory(dst)
    copied_files.pop(Path("INCOMPLETE"))
    if (copied_dirs, copied_files) != before:
        raise ValueError("initial copy mismatch; incomplete destination retained")
    for day in selection["candidate_days"]:
        archive_pair(dst, day)
        archive, paths = _locations(dst, day)
        verified = _pair(archive, [p.name for p in paths.values()])
        for p in paths.values():
            if hashlib.sha256(verified[p.name]).digest() != before[1][Path(p.name)][1]:
                raise ValueError("archive differs from source inventory")
        for p in paths.values():
            p.unlink()  # only the private destination copy; archive already verified
    if inventory(root) != before:
        raise ValueError("source changed; incomplete destination retained")
    after = inventory(dst)[1]
    original_bytes = sum(v[0] for v in before[1].values())
    compact_bytes = sum(v[0] for k,v in after.items() if k != Path("INCOMPLETE"))
    marker.unlink()
    return {"status":"verified_market_data_copy", "archived_dates":selection["candidate_days"],
            "source_bytes":original_bytes, "copy_bytes":compact_bytes,
            "copy_bytes_saved":original_bytes-compact_bytes, "source_deletion":False}

def cleanup(root, keep=120):
    """Archive then remove only old online duplicates; never remove archives.

    A crash between the two unlinks leaves a verified archive and at most
    one matching online member. A subsequent run can finish that date.
    """
    from filelock import FileLock

    root = Path(root).absolute()
    _ordinary(root, True)
    lock = root / ".kline_cleanup.lock"
    if os.path.lexists(lock):
        _ordinary(lock)
    report = {"keep_observed_dates": keep, "removed": [], "skipped": [],
              "bytes_removed": 0}
    with FileLock(str(lock), timeout=0):
        selection = plan(root, keep)
        for day in sorted(selection["candidate_days"] + selection["incomplete_hot_pairs"]):
            archive, paths = _locations(root, day)
            hot = [p for p in paths.values() if os.path.lexists(p)]
            if not hot:
                continue
            if len(hot) == 2:
                archive_pair(root, day)
            elif not os.path.lexists(archive):
                report["skipped"].append({"date": day, "reason": "unarchived_partial_pair"})
                continue
            data = _pair(archive, [p.name for p in paths.values()])
            for p in paths.values():
                doc = json.loads(data[p.name])
                if (not isinstance(doc, dict) or not isinstance(doc.get("_meta"), dict)
                        or doc["_meta"].get("trade_date") != day):
                    raise ValueError("archive date not verified: " + day)
            if any(_raw(p) != data[p.name] for p in hot):
                raise ValueError("online pair differs from archive: " + day)
            for p in hot:
                # Recheck immediately before each unlink; only exact filenames
                # selected by the retention plan are eligible.
                if _raw(p) != data[p.name]:
                    raise ValueError("online snapshot changed: " + p.name)
                p.unlink()
                report["removed"].append(p.name)
                report["bytes_removed"] += len(data[p.name])
    report["archives_retained"] = True
    return report

if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("root", type=Path)
    cli.add_argument("--keep", type=int, default=120)
    action = cli.add_mutually_exclusive_group()
    action.add_argument("--archive", action="store_true", help="create verified copies only")
    action.add_argument("--compact-copy", type=Path,
                        help="build a compact market_data copy in a NEW directory; source untouched")
    action.add_argument("--apply-cleanup", action="store_true",
                        help="remove old online duplicates only after archive verification")
    args = cli.parse_args()
    if args.apply_cleanup:
        print(json.dumps(cleanup(args.root, args.keep), ensure_ascii=False))
        raise SystemExit(0)
    if args.compact_copy is not None:
        print(json.dumps(compact_copy(args.root, args.compact_copy, args.keep), ensure_ascii=False))
        raise SystemExit(0)
    report = plan(args.root, args.keep)
    if args.archive:
        report["results"] = {d: archive_pair(args.root, d) for d in report["candidate_days"]}
    print(json.dumps(report, ensure_ascii=False))