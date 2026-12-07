from __future__ import annotations

import json
import os
import stat
import threading
from pathlib import Path
from typing import Optional, TextIO

from ..sanitize import escape_controls


def describe_event(event: dict) -> Optional[str]:
    """Build a short human-readable label for a hook event, for the live status line."""
    if not isinstance(event, dict):
        return None
    description = _describe_event(event)
    # the names come from the app, e.g. a module's file name
    return escape_controls(description) if description else None


def _describe_event(event: dict) -> Optional[str]:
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


def _open_output(path: Path, truncate: bool = False) -> TextIO:
    """Open the output file for appending. It must be a regular file, and a symbolic link is not followed: the default
    `output.json` is in the working directory, e.g. a cloned repository, where it could link to `~/.bashrc`."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
    # checked before too, as Windows has no O_NOFOLLOW, and for a clearer error than ELOOP
    if os.path.islink(path):
        raise OSError(f"The output file {path} is a symbolic link, give the file it links to instead")
    fd = os.open(path, flags, 0o644)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise OSError(f"The output file {path} is not a regular file")
    if truncate:
        os.ftruncate(fd, 0)
    return os.fdopen(fd, "a", encoding="utf-8")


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
                self._file = _open_output(self.output_path)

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
            _open_output(self.output_path, truncate=True).close()
            if was_open:
                self._file = _open_output(self.output_path)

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
                with _open_output(self.output_path) as f:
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
