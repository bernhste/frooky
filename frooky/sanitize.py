from __future__ import annotations

import re
from typing import Any

# C0 and C1 control characters (e.g. ESC, CSI) that can inject terminal escape sequences such as OSC 52.
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
# Same without tab and line feed, for multi-line text.
_CONTROL_EXCEPT_LINES = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


def escape_controls(text: str, keep_lines: bool = False) -> str:
    pattern = _CONTROL_EXCEPT_LINES if keep_lines else _CONTROL
    return pattern.sub(lambda m: f"\\x{ord(m.group()):02x}", text)


def escape_strings(value: Any) -> Any:
    if isinstance(value, str):
        return escape_controls(value)
    if isinstance(value, dict):
        return {escape_strings(key): escape_strings(item) for key, item in value.items()}
    if isinstance(value, list):
        return [escape_strings(item) for item in value]
    return value
