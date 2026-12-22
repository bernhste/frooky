from __future__ import annotations

import json
import os
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from .config import load_hook_config

# (mtime, size, inode): an atomic save (write + rename) changes the inode even if mtime and size match.
_FileStat = tuple[int, int, int]


def _stat(path: Path) -> _FileStat | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return st.st_mtime_ns, st.st_size, st.st_ino


def describe_reload_error(path: Path, error: Exception) -> str:
    return f"Not reloaded {path.name}, keeping the previous version: {error}"


def print_reload_error(path: Path, error: Exception) -> None:
    print(describe_reload_error(path, error), file=sys.stderr)


@dataclass
class _WatchedFile:
    path: Path
    stat: _FileStat | None
    config: Any


class HookFileWatcher:
    """Polls hook files and reports changes only when parsed content differs.

    Parse errors are reported via on_error while keeping the previous config in effect.
    """

    def __init__(self, hook_paths: list[Path], on_error: Callable[[Path, Exception], None] = print_reload_error):
        self._on_error = on_error
        self._files: dict[Path, _WatchedFile] = {}
        # Stat before reading so edits made during load are caught on the next poll.
        for path in hook_paths:
            if path not in self._files:
                stat = _stat(path)
                self._files[path] = _WatchedFile(path, stat, load_hook_config(path))
        self.configs: list[Any] = [self._files[path].config for path in hook_paths]

    def current(self) -> list[tuple[Path, Any]]:
        return [(watched.path, watched.config) for watched in self._files.values()]

    def poll(self) -> list[tuple[Path, Any]]:
        changed = []
        for watched in self._files.values():
            stat = _stat(watched.path)
            # A missing file usually indicates an editor's atomic save in progress; retry next poll.
            if stat is None or stat == watched.stat:
                continue
            watched.stat = stat
            try:
                config = load_hook_config(watched.path)
            except (OSError, UnicodeDecodeError, yaml.YAMLError, json.JSONDecodeError, ValueError) as e:
                self._on_error(watched.path, e)
                continue
            if config == watched.config:
                continue
            watched.config = config
            changed.append((watched.path, config))
        return changed
