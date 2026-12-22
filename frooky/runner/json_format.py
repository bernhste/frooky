from __future__ import annotations

import json
from collections.abc import Callable
from json.encoder import encode_basestring, encode_basestring_ascii
from typing import Any

from .event_lines import parse_event, serialize_event

_MAX_LINE_LENGTH = 100
_INDENT = 2


# Takes the string encoder, as json.dumps() with ensure_ascii=False creates a new JSONEncoder for each value.
def _one_line(value: Any, encode: Callable[[str], str]) -> str:
    if isinstance(value, str):
        return encode(value)
    if isinstance(value, dict) and value:
        return "{ " + ", ".join(f"{encode(key)}: {_one_line(item, encode)}" for key, item in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(_one_line(item, encode) for item in value) + "]"
    return str(value) if type(value) is int else json.dumps(value)


def _expanded(value: dict | list, encode: Callable[[str], str], indent: int) -> str:
    child_indent = indent + _INDENT
    if isinstance(value, dict):
        opening, closing = "{", "}"
        children = [(encode(key) + ": ", item) for key, item in value.items()]
    else:
        opening, closing = "[", "]"
        children = [("", item) for item in value]

    rows = []
    for head, item in children:
        text = _one_line(item, encode)
        # The comma is also counted for the last child, so the layout of a value doesn't depend on its position.
        if isinstance(item, (dict, list)) and item and child_indent + len(head) + len(text) + len(",") > _MAX_LINE_LENGTH:
            text = _expanded(item, encode, child_indent)
        rows.append(" " * child_indent + head + text)
    return opening + "\n" + ",\n".join(rows) + "\n" + " " * indent + closing


def _array_item(event: dict, ensure_ascii: bool) -> str:
    encode = encode_basestring_ascii if ensure_ascii else encode_basestring
    return " " * _INDENT + (_expanded(event, encode, _INDENT) if event else "{}")


def format_array_item(line: str) -> str | None:
    event = parse_event(line)
    return None if event is None else serialize_event(event, _array_item)
