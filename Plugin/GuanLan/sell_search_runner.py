"""Local stdio runner for the two approved sell-check search providers."""
import json
import os
import subprocess
import threading
from pathlib import Path
from time import monotonic


_ENTRIES = {
    "YouSearch": ("YouSearch.js", "YouSearchKey"),
    "TavilySearch": ("TavilySearch.js", "TavilyKey"),
}
_OS_ENV = frozenset({"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"})
_MAX_OUTPUT = 256 * 1024
_MAX_INPUT = 16 * 1024
# Import only: the entry's require.main branch loads its private config.
_YOU_ENTRY = """
'use strict';
const fs = require('fs');
(async () => {
    try {
        const request = JSON.parse(fs.readFileSync(0, 'utf8'));
        const reply = await require(process.argv[1]).main(request);
        process.stdout.write(JSON.stringify(reply));
    } catch (_) {
        process.stdout.write(JSON.stringify({status: 'error'}));
    }
})();
"""


def _stop_and_reap(child):
    """These fixed entry points run one Node process, without a shell."""
    try:
        if child.poll() is None:
            child.kill()
        child.wait(timeout=0.5)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return True


def make_runner(plugin_root, node_executable, authorized_keys, *, clock=monotonic):
    """Inputs are trusted deployment configuration, never sell_check arguments."""
    root = Path(plugin_root).resolve(strict=True)
    node = Path(node_executable)
    if not node.is_absolute():
        raise ValueError("Node runtime must be configured as an absolute path")
    node = node.resolve(strict=True)
    if not node.is_file():
        raise ValueError("Node runtime unavailable")
    credentials = dict(authorized_keys)
    base_env = {key: value for key, value in os.environ.items()
                if key.upper() in _OS_ENV}

    def run(provider, payload, *, deadline):
        if provider not in _ENTRIES:
            return {"status": "unavailable", "reason": "provider_not_allowed"}
        filename, credential_name = _ENTRIES[provider]
        key = credentials.get(provider)
        if not isinstance(key, str) or not key.strip() or "\x00" in key:
            return {"status": "unavailable", "reason": "provider_not_configured"}
        directory = root / provider
        script = directory / filename
        try:
            if (directory.resolve(strict=True) != directory
                    or script.resolve(strict=True) != script
                    or not script.is_file()):
                return {"status": "unavailable", "reason": "provider_entry_unavailable"}
            data = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (OSError, ValueError, TypeError):
            return {"status": "unavailable", "reason": "invalid_local_provider_input"}
        if len(data) > _MAX_INPUT:
            return {"status": "error", "reason": "request_too_large"}

        launch_deadline = deadline - 0.75  # Reserve part of this attempt for cleanup.
        if clock() >= launch_deadline:
            return {"status": "timeout", "reason": "no_launch_budget"}
        argv = ([str(node), "-e", _YOU_ENTRY, str(script)] if provider == "YouSearch"
                else [str(node), str(script)])
        try:
            child = subprocess.Popen(
                argv, cwd=str(directory), env=dict(base_env, **{credential_name: key}),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                shell=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, ValueError):
            return {"status": "unavailable", "reason": "provider_start_failed"}

        completed = threading.Event()
        oversized = threading.Event()
        io_error = threading.Event()
        output = bytearray()

        def write_input():
            try:
                with child.stdin:
                    child.stdin.write(data)
            except OSError:
                io_error.set()

        def read_output():
            try:
                with child.stdout:
                    while True:
                        chunk = child.stdout.read1(8192)
                        if not chunk:
                            break
                        if len(output) + len(chunk) > _MAX_OUTPUT:
                            oversized.set()
                            break
                        output.extend(chunk)
            except OSError:
                io_error.set()
            finally:
                completed.set()

        writer = threading.Thread(target=write_input, daemon=True)
        reader = threading.Thread(target=read_output, daemon=True)
        try:
            writer.start()
            reader.start()
            if not completed.wait(max(0.0, launch_deadline - clock())):
                if not _stop_and_reap(child):
                    return {"status": "error", "reason": "provider_cleanup_unconfirmed"}
                return {"status": "timeout"}
            if oversized.is_set():
                if not _stop_and_reap(child):
                    return {"status": "error", "reason": "provider_cleanup_unconfirmed"}
                return {"status": "error", "reason": "provider_output_too_large"}
            try:
                code = child.wait(timeout=max(0.0, launch_deadline - clock()))
            except subprocess.TimeoutExpired:
                if not _stop_and_reap(child):
                    return {"status": "error", "reason": "provider_cleanup_unconfirmed"}
                return {"status": "timeout"}
            if clock() >= deadline:
                return {"status": "timeout"}
            if code != 0 or io_error.is_set():
                return {"status": "error", "reason": "provider_process_failed"}
            try:
                reply = json.loads(output.decode("utf-8"))
            except (UnicodeError, ValueError):
                return {"status": "error", "reason": "provider_invalid_json"}
            return {"status": "ok", "reply": reply}
        finally:
            if child.poll() is None:
                _stop_and_reap(child)
            if writer.ident is None:
                child.stdin.close()
            if reader.ident is None:
                child.stdout.close()

    return run