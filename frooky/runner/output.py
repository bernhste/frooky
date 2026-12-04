from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Optional, TextIO


def describe_event(event: dict) -> Optional[str]:
    """Build a short human-readable label for a hook event, for the live status line."""
    if event.get("objcClass"):
        kind = "+" if event.get("methodType") == "class" else "-"
        return f"{kind}[{event.get('objcClass')} {event.get('method')}]"
    if event.get("swiftType"):
        return f"{event.get('swiftType')}.{event.get('method')}"
    if event.get("symbol"):
        return f"{event.get('module')}: {event.get('symbol')}"
    if event.get("offset"):
        return f"{event.get('module')}+{event.get('offset')}"
    if event.get("method"):
        return f"{event.get('javaClass')}.{event.get('method')}"
    return None


class OutputWriter:
    """Appends hook events to the ndjson output file and tracks event stats for display.

    Frida calls append() on its own thread, also after a detach that timed out, so writes and close() are serialized
    and close() is final until the next open(): later appends are dropped instead of reopening the file."""

    def __init__(self, output_path: Path):
        self.output_path = output_path
        self.event_count = 0
        self.last_event = "Waiting for events..."
        self._file: Optional[TextIO] = None
        self._closed = False
        self._lock = threading.Lock()

    def open(self) -> None:
        with self._lock:
            self._closed = False
            if self._file is None:
                self._file = open(self.output_path, "a", encoding="utf-8")

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._close_file()

    def _close_file(self) -> None:
        if self._file is not None:
            self._file.close()
            self._file = None

    def __enter__(self) -> OutputWriter:
        self.open()
        return self

    def __exit__(self, *args) -> None:
        self.close()

    def truncate(self) -> None:
        with self._lock:
            was_open = self._file is not None
            self._close_file()
            with open(self.output_path, "w", encoding="utf-8"):
                pass
            if was_open:
                self._file = open(self.output_path, "a", encoding="utf-8")

    def append(self, payload: str | list[dict] | dict) -> bool:
        """Write events as ndjson lines. False if the writer was closed and the events were dropped."""
        if isinstance(payload, str):
            text = payload if payload.endswith("\n") else payload + "\n"
        elif isinstance(payload, list):
            text = "".join(json.dumps(event) + "\n" for event in payload)
        else:
            text = json.dumps(payload) + "\n"

        with self._lock:
            if self._closed:
                return False
            if self._file is not None:
                self._file.write(text)
                self._file.flush()
            else:
                with open(self.output_path, "a", encoding="utf-8") as f:
                    f.write(text)
        return True

    def record_event(self, event: dict) -> None:
        self.event_count += 1
        description = describe_event(event)
        if description:
            self.last_event = description

    def record_events(self, events: list[dict]) -> None:
        self.event_count += len(events)
        for event in reversed(events):
            description = describe_event(event)
            if description:
                self.last_event = description
                break

    def record_events_raw(self, lines: list[str]) -> None:
        self.event_count += len(lines)
        for line in reversed(lines):
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            description = describe_event(event)
            if description:
                self.last_event = description
                break
