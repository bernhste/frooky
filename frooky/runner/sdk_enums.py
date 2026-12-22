"""The names of Apple's enums, which a running app doesn't have: for the enums a hook file names, and for those only an event does.

The agent only gets the constants of a hook file, so it needs no table. frooky/agent/sdkEnums.js does the same for an agent that is built
with its hook files.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from functools import cache
from importlib.resources import files
from typing import Any

from .event_lines import parse_event, serialize_event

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


def _constant_name(value: int, constants: dict[str, int], is_text: bool) -> str | None:
    # 32 bits are one number signed and another one unsigned. The agent sends 64-bit integers as text.
    same = {value} if is_text else {value, value - 2**32, value + 2**32}
    return next((name for wanted in sorted(same, key=lambda number: number != value) for name, constant in constants.items() if constant == wanted), None)


def _flag_names(bits: int, constants: dict[str, int]) -> list[str]:
    """As decodeBitmask() of the agent: a constant with several bits wins over those it includes, and bits without a name are shown in hex."""
    if bits == 0:
        return [name for name, constant in constants.items() if constant == 0][:1]
    found = set()
    for name, constant in sorted(constants.items(), key=lambda item: -item[1].bit_count()):
        if constant > 0 and bits & constant == constant:
            found.add(name)
            bits &= ~constant
    return [name for name in constants if name in found] + ([hex(bits)] if bits else [])


def _name_value(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    c_type = re.sub(r"^Swift\.Optional<(.*)>$", r"\1", str(value.get("type")))
    constants = _table()["enums"].get(c_type.removeprefix("__C.")) if c_type.startswith("__C.") else None
    number = value.get("value")
    is_text = isinstance(number, str)
    if constants is None or isinstance(number, bool) or not (isinstance(number, int) or (is_text and re.fullmatch(r"-?\d+", number))):
        return False
    integer = int(number)
    if c_type.removeprefix("__C.") in _table()["options"]:
        value["value"] = _flag_names(integer % 2 ** (64 if is_text else 32), constants)
        return True
    name = _constant_name(integer, constants, is_text)
    value["value"] = name or number
    return name is not None


def name_enums_in_events(ndjson: str) -> str:
    """Names the values of Apple's enums whose type only the event has, e.g. of a Swift hook without `params`."""
    if "__C." not in ndjson:
        return ndjson
    lines = ndjson.split("\n")
    for i, line in enumerate(lines):
        event = parse_event(line) if "__C." in line else None
        if not event:
            continue
        # Every value gets its name before any() looks at them: any() over a generator stops at the first one.
        named = [_name_value(value) for value in [*event.get("argsIn", []), *event.get("argsOut", []), event.get("returnValue")]]
        if any(named):
            lines[i] = serialize_event(event, lambda data, ensure_ascii: json.dumps(data, separators=(",", ":"), ensure_ascii=ensure_ascii))
    return "\n".join(lines)
