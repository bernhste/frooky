from __future__ import annotations

import json
from typing import Callable


def _rewrite_line(line: str, serialize: Callable[[dict, bool], str]) -> str:
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        return line
    if not isinstance(event, dict):
        return line
    text = serialize(event, False)
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        # Strings of the app can contain lone surrogates, which UTF-8 can't encode.
        return serialize(event, True)
    return text


def rewrite_events(ndjson: str, serialize: Callable[[dict, bool], str]) -> str:
    # serialize() gets the event and json.dumps()'s ensure_ascii.
    # Not splitlines(): JSON strings can contain U+2028 and U+2029 unescaped.
    return "\n".join(_rewrite_line(line, serialize) for line in ndjson.split("\n") if line)
