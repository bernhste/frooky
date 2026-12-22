from __future__ import annotations

import json
import os
import stat
import threading
from collections.abc import Callable
from pathlib import Path
from typing import TextIO

from ..events import describe_event
from .event_lines import is_call, split_events
from .json_format import format_array_item
from .minimal import minimize_ndjson


def _open_output(path: Path, truncate: bool = False) -> TextIO:
    # Refuse symlinks and non-regular files so the default output.ndjson cannot clobber files outside the workspace.
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
    # Checked before os.open too because Windows has no O_NOFOLLOW and for a clearer error than ELOOP.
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
    """Thread-safe event writer for NDJSON or, with output_format "json", one JSON array.

    Writes and close() are serialized because Frida calls append() from its own thread even after a timed-out detach;
    close() drops subsequent appends instead of reopening the file.
    """

    def __init__(self, output_path: Path, minimal: bool = False, output_format: str = "ndjson", warn: Callable[[str], None] = lambda text: None):
        self.output_path = output_path
        self.minimal = minimal
        self.output_format = output_format
        self._warn = warn
        # File size up to the last event, where the closing bracket of the array is overwritten; 0 without events.
        self._array_end = 0
        self.event_count = 0
        self.last_event = "Waiting for events..."
        self._file: TextIO | None = None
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
            with _open_output(self.output_path, truncate=True) as f:
                if self.output_format == "json":
                    self._array_end = 0
                    f.write("[]\n")
            if was_open:
                self._file = _open_output(self.output_path)

    def append(self, ndjson: str) -> bool:
        if self.minimal:
            ndjson = minimize_ndjson(ndjson)
            if not ndjson:
                return not self._closed
        if self.output_format == "json":
            text = self._format_array_items(ndjson)
        else:
            text = ndjson if ndjson.endswith("\n") else ndjson + "\n"

        with self._lock:
            if self._closed:
                return False
            if self._file is not None:
                self._write(self._file, text)
            else:
                with _open_output(self.output_path) as f:
                    self._write(f, text)
        return True

    def _format_array_items(self, ndjson: str) -> str:
        lines = split_events(ndjson)
        items = [item for item in map(format_array_item, lines) if item is not None]
        if len(items) < len(lines):
            self._warn(f"Left {len(lines) - len(items)} event(s) out of the output file, because they aren't valid JSON objects")
        return ",\n".join(items)

    def _write(self, file: TextIO, text: str) -> None:
        if self.output_format == "json":
            self._write_array_items(file, text)
        else:
            file.write(text)
            file.flush()

    def _write_array_items(self, file: TextIO, items: str) -> None:
        # The array is closed after every batch, so the file is valid JSON even if frooky gets killed.
        if not items:
            return
        os.ftruncate(file.fileno(), self._array_end)
        file.write((",\n" if self._array_end else "[\n") + items)
        file.flush()
        self._array_end = os.fstat(file.fileno()).st_size
        file.write("\n]\n")
        file.flush()

    def record_events(self, lines: list[str]) -> None:
        self.event_count += sum(map(is_call, lines))
        for line in reversed(lines):
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            description = describe_event(event)
            if description:
                self.last_event = description
                break
