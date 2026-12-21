"""Keeps the large integers of `set` exact on their way to the agent, whose JavaScript numbers round above 2^53.

frooky/agent/setIntegers.js does the same for an agent that is built with its hook files.
"""

from __future__ import annotations

from typing import Any

MAX_SAFE_INTEGER = 2**53 - 1

# A constant in the names and values of these decoders can be called `set`.
_NAMED_VALUES = ("constant", "bitmask")


def mark_large_integers(value: Any, in_set: bool = False, parent: str = "") -> Any:
    """The hook file with each large integer of a `set` as `{"$integer": "<text>"}`."""
    if isinstance(value, dict):
        return {key: mark_large_integers(item, in_set or (key == "set" and parent not in _NAMED_VALUES), key) for key, item in value.items()}
    if isinstance(value, list):
        return [mark_large_integers(item, in_set) for item in value]
    if in_set and type(value) is int and abs(value) > MAX_SAFE_INTEGER:
        return {"$integer": str(value)}
    return value
