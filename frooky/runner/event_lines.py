from __future__ import annotations

import json
from typing import Callable, Optional


def split_events(ndjson: str) -> list[str]:
    # Not splitlines(): JSON strings can contain U+2028 and U+2029 unescaped.
    return [line for line in ndjson.split("\n") if line]


def parse_event(line: str) -> Optional[dict]:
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
