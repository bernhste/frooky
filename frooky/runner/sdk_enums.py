"""Replaces Apple's enums in a hook file by their names and values, which a running app doesn't have.

The agent only gets the constants, so it needs no table. frooky/agent/sdkEnums.js does the same for an agent that is built
with its hook files.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from functools import cache
from importlib.resources import files
from typing import Any

_DECODERS = ("constant", "bitmask")


@cache
def _enums() -> dict[str, dict[str, int]]:
    return json.loads((files("frooky") / "ios-enums.json").read_text(encoding="utf-8"))["enums"]


def enum_constants(name: str) -> dict[str, int] | None:
    """By the name in C, e.g. `NSURLRequestCachePolicy`, or in Swift, e.g. `URLRequest.CachePolicy`, also with its module."""
    parts = name.split(".")
    for start in range(min(2, len(parts))):
        c_name = "".join(parts[start:])
        for candidate in (c_name, f"NS{c_name}"):
            if candidate in _enums():
                return _enums()[candidate]
    return None


def _values(hook: dict[str, Any]) -> Iterator[tuple[str, str | None, dict[str, Any]]]:
    """Where each parameter and the return value is, its type, and its settings."""
    values = [(f"params[{i}]", param) for i, param in enumerate(hook.get("params", []))]
    if "returns" in hook:
        values.append(("returns", hook["returns"]))
    for where, value in values:
        if isinstance(value, list) and isinstance(value[-1], dict):
            yield where, value[0], value[-1]
        elif isinstance(value, dict):
            yield where, value.get("type"), value.get("settings", {} if "type" in value else value)


def resolve_enums(config: dict[str, Any]) -> dict[str, Any]:
    """Changes a valid hook file in place, and raises a ValueError for an enum that frooky doesn't know."""
    for i, collection in enumerate(config["hookCollections"]):
        if "javaClass" in collection:
            continue
        for j, hook in enumerate(collection["hooks"]):
            for where, c_type, settings in _values(hook) if isinstance(hook, dict) else ():
                decoder = settings.get("decoder")
                location = f"hookCollections[{i}].hooks[{j}].{where}"
                if decoder in _DECODERS:
                    constants = enum_constants(str(c_type).rstrip("?"))
                    if constants is None:
                        raise ValueError(f"{location}: '{c_type}' is no enum of Apple's, so '{decoder}' needs the enum, e.g. {{ {decoder}: {{ enum: LAPolicy }} }}, or the names and values, e.g. {{ {decoder}: {{ NAME: 1 }} }}")
                    settings["decoder"] = {decoder: constants}
                elif isinstance(decoder, dict):
                    [(name, options)] = decoder.items()
                    if isinstance(enum := options.get("enum"), str):
                        constants = enum_constants(enum)
                        if constants is None:
                            raise ValueError(f"{location}: frooky doesn't know the enum '{enum}'. Write its names and values instead, e.g. {{ {name}: {{ NAME: 1 }} }}")
                        settings["decoder"] = {name: constants}
    return config
