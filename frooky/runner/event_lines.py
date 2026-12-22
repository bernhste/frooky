from __future__ import annotations

import json
from collections.abc import Callable


def split_events(ndjson: str) -> list[str]:
    # Not splitlines(): JSON strings can contain U+2028 and U+2029 unescaped.
    return [line for line in ndjson.split("\n") if line]


def is_call(line: str) -> bool:
    # Without parsing: the agent writes `type` after `id` and `timestamp`, and a quote inside a string is escaped.
    return '"type":"call"' in line[:128]


def parse_event(line: str) -> dict | None:
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        return None
    return event if isinstance(event, dict) else None


def serialize_event(event: dict, serialize: Callable[[dict, bool], str]) -> str:
    # The second argument of serialize() is json.dumps()'s ensure_ascii.
    text = serialize(event, False)
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        # Strings of the app can contain lone surrogates, which UTF-8 can't encode.
        return serialize(event, True)
    return text
