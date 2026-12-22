from __future__ import annotations

import json

from ..events import CALL
from .event_lines import parse_event, serialize_event, split_events

_KEPT_FIELDS = ("javaClass", "objcClass", "swiftType", "module", "method", "symbol", "offset", "argsIn", "argsOut", "returnValue", "exception", "stackTrace")


def _minimal_value(decoded: dict) -> dict:
    return {key: value for key, value in decoded.items() if key not in ("type", "hashCode")}


def minimal_event(event: dict) -> dict:
    minimal = {key: event[key] for key in _KEPT_FIELDS if key in event}
    # A Swift event's symbol is only the mangled form of its type and method.
    if "swiftType" in minimal:
        minimal.pop("symbol", None)
    # Only the declared types are removed: a nested `type` can be a key of the app's own data.
    for key in ("argsIn", "argsOut"):
        if key in minimal:
            minimal[key] = [_minimal_value(arg) for arg in minimal[key]]
    if "returnValue" in minimal:
        minimal["returnValue"] = _minimal_value(minimal["returnValue"])
    return minimal


def _serialize_minimal(event: dict, ensure_ascii: bool) -> str:
    return json.dumps(minimal_event(event), ensure_ascii=ensure_ascii, separators=(",", ":"))


def _minimize_line(line: str) -> str | None:
    event = parse_event(line)
    if event is None:
        return line
    return serialize_event(event, _serialize_minimal) if event.get("type") == CALL else None


def minimize_ndjson(ndjson: str) -> str:
    return "\n".join(line for line in map(_minimize_line, split_events(ndjson)) if line is not None)
