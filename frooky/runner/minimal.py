from __future__ import annotations

import json

from .event_lines import rewrite_events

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


def _serialize_minimal(event: dict, ensure_ascii: bool) -> str:
    return json.dumps(minimal_event(event), ensure_ascii=ensure_ascii, separators=(",", ":"))


def minimize_ndjson(ndjson: str) -> str:
    return rewrite_events(ndjson, _serialize_minimal)
