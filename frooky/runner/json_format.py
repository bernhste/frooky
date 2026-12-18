from __future__ import annotations

import json
from typing import Any, Optional

from .event_lines import parse_event, serialize_event

_MAX_LINE_LENGTH = 100
_INDENT = 2


def _one_line(value: Any, ensure_ascii: bool) -> str:
    if isinstance(value, dict) and value:
        return "{ " + ", ".join(f"{json.dumps(key, ensure_ascii=ensure_ascii)}: {_one_line(item, ensure_ascii)}" for key, item in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(_one_line(item, ensure_ascii) for item in value) + "]"
    return json.dumps(value, ensure_ascii=ensure_ascii)


def _expanded(value: dict | list, ensure_ascii: bool, indent: int) -> str:
    child_indent = indent + _INDENT
    if isinstance(value, dict):
        opening, closing = "{", "}"
        children = [(json.dumps(key, ensure_ascii=ensure_ascii) + ": ", item) for key, item in value.items()]
    else:
        opening, closing = "[", "]"
        children = [("", item) for item in value]

    rows = []
    for head, item in children:
        text = _one_line(item, ensure_ascii)
        # The comma is also counted for the last child, so the layout of a value doesn't depend on its position.
        if isinstance(item, (dict, list)) and item and child_indent + len(head) + len(text) + len(",") > _MAX_LINE_LENGTH:
            text = _expanded(item, ensure_ascii, child_indent)
        rows.append(" " * child_indent + head + text)
    return opening + "\n" + ",\n".join(rows) + "\n" + " " * indent + closing


def _array_item(event: dict, ensure_ascii: bool) -> str:
    return " " * _INDENT + (_expanded(event, ensure_ascii, _INDENT) if event else "{}")


def format_array_item(line: str) -> Optional[str]:
    event = parse_event(line)
    return None if event is None else serialize_event(event, _array_item)
