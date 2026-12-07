"""Text from the agent, the target app and hook files, made safe to print to a terminal."""

from __future__ import annotations

import re
from typing import Any

# C0 and C1 control characters, e.g. ESC (`\x1b`) and CSI (`\x9b`), which start terminal escape sequences
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
# the same without tab and line feed, for text that is printed over several lines
_CONTROL_EXCEPT_LINES = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


def escape_controls(text: str, keep_lines: bool = False) -> str:
    """`text` with its control characters written as escapes, e.g. `\\x1b`, so it can't move the cursor, change the
    window title or write to the clipboard (OSC 52). `keep_lines` keeps tabs and line feeds."""
    pattern = _CONTROL_EXCEPT_LINES if keep_lines else _CONTROL
    return pattern.sub(lambda m: f"\\x{ord(m.group()):02x}", text)


def escape_strings(value: Any) -> Any:
    """A copy of a JSON value from the agent with escape_controls() applied to every string in it, keys included."""
    if isinstance(value, str):
        return escape_controls(value)
    if isinstance(value, dict):
        return {escape_strings(key): escape_strings(item) for key, item in value.items()}
    if isinstance(value, list):
        return [escape_strings(item) for item in value]
    return value
