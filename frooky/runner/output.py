from __future__ import annotations

import json
import os
import stat
import threading
from pathlib import Path
from typing import Optional, TextIO

from ..events import describe_event
from .minimal import minimize_ndjson
from .pretty import prettify_ndjson


def _open_output(path: Path, truncate: bool = False) -> TextIO:
    # Refuse symlinks and non-regular files so the default output.json cannot clobber files outside the workspace.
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
    """Thread-safe event writer: NDJSON, or multi-line JSON values with pretty.

    Writes and close() are serialized because Frida calls append() from its own thread even after a timed-out detach;
    close() drops subsequent appends instead of reopening the file.
    """

    def __init__(self, output_path: Path, minimal: bool = False, pretty: bool = False):
        self.output_path = output_path
        self.minimal = minimal
        self.pretty = pretty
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

    def append(self, ndjson: str) -> bool:
        if self.minimal:
            ndjson = minimize_ndjson(ndjson)
        text = prettify_ndjson(ndjson) if self.pretty else ndjson
        if not text.endswith("\n"):
            text += "\n"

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

    def record_events(self, lines: list[str]) -> None:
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
