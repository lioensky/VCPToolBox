"""One-shot internal adapter for local inspection of host search replies."""
import json
import sys
from time import monotonic

from sell_event_evidence import inspect_search_reply
from sell_event_search import BACKUP, PRIMARY, provider_text


_MAX_FRAME_BYTES = 512 * 1024


def inspect_frame(frame, *, deadline):
    fallback = {"status": "unverified_leads"}
    if not isinstance(frame, dict) or set(frame) != {"provider", "reply"}:
        return fallback
    provider = frame["provider"]
    if provider not in (PRIMARY, BACKUP):
        return fallback
    text = provider_text(provider, frame["reply"])
    if text is None or monotonic() >= deadline:
        return fallback
    result = inspect_search_reply(provider, text, deadline=deadline)
    return result if monotonic() < deadline else fallback


def main():
    deadline = monotonic() + 2
    result = {"status": "unverified_leads"}
    try:
        raw = sys.stdin.buffer.read(_MAX_FRAME_BYTES + 1)
        if raw and len(raw) <= _MAX_FRAME_BYTES:
            frame = json.loads(raw.decode("utf-8"))
            result = inspect_frame(frame, deadline=deadline)
    except (OSError, ValueError, TypeError, RecursionError):
        pass
    sys.stdout.write(json.dumps(result, ensure_ascii=True, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()