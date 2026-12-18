from __future__ import annotations

import json

_KEPT_FIELDS = ("javaClass", "objcClass", "swiftType", "module", "method", "symbol", "offset", "argsIn", "argsOut", "returnValue", "exception", "stackTrace")


def _without_type(decoded: dict) -> dict:
    return {key: value for key, value in decoded.items() if key != "type"}


def minimal_event(event: dict) -> dict:
    minimal = {key: event[key] for key in _KEPT_FIELDS if key in event}
    # A Swift event's symbol is only the mangled form of its type and method.
    if "swiftType" in minimal:
        minimal.pop("symbol", None)
    # Only the declared types are removed: a nested `type` can be a key of the app's own data.
    for key in ("argsIn", "argsOut"):
        if key in minimal:
            minimal[key] = [_without_type(arg) for arg in minimal[key]]
    if "returnValue" in minimal:
        minimal["returnValue"] = _without_type(minimal["returnValue"])
    return minimal


def _minimize_line(line: str) -> str:
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        return line
    if not isinstance(event, dict):
        return line
    text = json.dumps(minimal_event(event), ensure_ascii=False, separators=(",", ":"))
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        # Strings of the app can contain lone surrogates, which UTF-8 can't encode.
        return json.dumps(minimal_event(event), separators=(",", ":"))
    return text


def minimize_ndjson(ndjson: str) -> str:
    # Not splitlines(): JSON strings can contain U+2028 and U+2029 unescaped.
    return "\n".join(_minimize_line(line) for line in ndjson.split("\n") if line)
