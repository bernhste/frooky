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
def _table() -> dict[str, Any]:
    return json.loads((files("frooky") / "ios-enums.json").read_text(encoding="utf-8"))


def _c_names(name: str) -> Iterator[tuple[str, bool]]:
    """What a name in C or Swift can be in C, e.g. `NSURLRequestCachePolicy` for `URLRequest.CachePolicy`, also without its module, and whether only Apple has a type of that name."""
    parts = name.split(".")
    for start in range(min(2, len(parts))):
        c_name = "".join(parts[start:])
        yield c_name, True
        # An app or SwiftUI can have e.g. a `TextAlignment` of its own, which isn't `NSTextAlignment`.
        yield f"NS{c_name}", len(parts) - start > 1


def find_enum(name: str) -> str | None:
    """The name in C of the enum that a hook file names."""
    return next((c_name for c_name, _ in _c_names(name) if c_name in _table()["enums"]), None)


def enum_of_type(c_type: str) -> str | None:
    """The name in C if the type of a parameter is an enum of Apple's."""
    return next((c_name for c_name, is_apples in _c_names(c_type.rstrip("?")) if is_apples and c_name in _table()["enums"]), None)


def _constants(decoder: str, enum: str) -> dict[str, Any]:
    return {decoder: _table()["enums"][enum]}


def _default_decoder(enum: str) -> dict[str, Any]:
    return _constants("bitmask" if enum in _table()["options"] else "constant", enum)


def _settings_of(value: Any) -> dict[str, Any]:
    if isinstance(value, list):
        return value[-1] if isinstance(value[-1], dict) else {}
    if isinstance(value, dict):
        return value.get("settings", {} if "type" in value else value)
    return {}


def _resolve_decoder(settings: dict[str, Any], c_type: str, location: str) -> None:
    decoder = settings.get("decoder")
    if decoder in _DECODERS:
        enum = find_enum(c_type.rstrip("?"))
        if enum is None:
            raise ValueError(f"{location}: '{c_type}' is no enum of Apple's, so '{decoder}' needs the enum, e.g. {{ {decoder}: {{ enum: LAPolicy }} }}, or the names and values, e.g. {{ {decoder}: {{ NAME: 1 }} }}")
        settings["decoder"] = _constants(decoder, enum)
    elif isinstance(decoder, dict):
        [(name, options)] = decoder.items()
        if isinstance(wanted := options.get("enum"), str):
            enum = find_enum(wanted)
            if enum is None:
                raise ValueError(f"{location}: frooky doesn't know the enum '{wanted}'. Write its names and values instead, e.g. {{ {name}: {{ NAME: 1 }} }}")
            settings["decoder"] = _constants(name, enum)


def _with_default_decoder(param: Any, own_types: dict[str, str]) -> Any:
    """A parameter or a native return value, with the names of its type if that is an enum of Apple's."""
    c_type = param if isinstance(param, str) else param["type"] if isinstance(param, dict) else param[0]
    enum = None if c_type in own_types else enum_of_type(c_type)
    settings = _settings_of(param)
    if enum is None or "decoder" in settings:
        return param
    settings = {**settings, "decoder": _default_decoder(enum)}
    if isinstance(param, dict):
        return {**param, "settings": settings}
    names = [item for item in param if isinstance(item, str)] if isinstance(param, list) else [param]
    return [*names, settings]


def resolve_enums(config: dict[str, Any]) -> dict[str, Any]:
    """Changes a valid hook file in place, and raises a ValueError for an enum that frooky doesn't know."""
    types = config.get("types", {})
    for i, collection in enumerate(config["hookCollections"]):
        own_types = types if "module" in collection else {}
        if "javaClass" in collection:
            continue
        for j, hook in enumerate(collection["hooks"]):
            if not isinstance(hook, dict):
                continue
            location = f"hookCollections[{i}].hooks[{j}]"
            for k, param in enumerate(hook.get("params", [])):
                _resolve_decoder(_settings_of(param), param["type"] if isinstance(param, dict) else param[0], f"{location}.params[{k}]")
            _resolve_decoder(_settings_of(hook.get("returns")), "", f"{location}.returns")
            if "params" in hook:
                hook["params"] = [_with_default_decoder(param, own_types) for param in hook["params"]]
            if "returns" in hook and "module" in collection:
                hook["returns"] = _with_default_decoder(hook["returns"], own_types)
    return config
