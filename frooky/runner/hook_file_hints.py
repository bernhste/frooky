"""Hints for common mistakes in a hook file, for which the errors of the JSON schema don't say what to write instead."""

from __future__ import annotations

import json
import re
from typing import Any

# The settings that only a single value can have, and which values.
_VALUE_SETTINGS = {
    "decoder": "a parameter or a return value",
    "direction": "a parameter",
    "slice": "a parameter",
    "argFilter": "a parameter",
    "set": "a parameter or a return value",
    "errno": "the return value of a native hook",
}


def resolve_ref(schema: dict[str, Any], node: dict[str, Any]) -> dict[str, Any]:
    while "$ref" in node:
        node = schema["definitions"][node["$ref"].removeprefix("#/definitions/")]
    return node


def _params_without_brackets(config: Any, err) -> str | None:
    """The hint for `params: [int, fd, { decoder: fd }]`, which lists a type, a type and settings without a type."""
    path = list(err.absolute_path)
    if path[-2:-1] != ["params"] or {"type", "name"} & err.instance.keys():
        return None
    index = path.pop()
    params = config
    for key in path:
        params = params[key]
    before = params[:index]
    settings = f"{{ {next(iter(err.instance))}: ... }}"
    if index in (1, 2) and index == len(params) - 1 and all(isinstance(param, str) for param in before):
        values = [value if re.fullmatch(r"[\w.]+", value) else f'"{value}"' for value in before]
        return f"a parameter with a name or settings needs its own brackets, i.e. params: [[{', '.join(values)}, {settings}]]"
    return f"a parameter with a name or settings needs its own brackets, e.g. [int, fd, {settings}]"


def _misplaced_settings(schema: dict[str, Any], config: Any, err) -> list[str]:
    """Where the settings belong that the schema only calls unexpected."""
    if err.validator != "additionalProperties":
        return []
    allowed = err.schema["properties"]
    hook_settings = resolve_ref(schema, schema["properties"]["settings"])["properties"]
    own_settings = resolve_ref(schema, allowed.get("settings", {})).get("properties", {})
    hints = []
    for key in err.instance:
        if key in allowed:
            continue
        if key in own_settings:
            if hint := _params_without_brackets(config, err):
                return [hint]
            hints.append(f"'{key}' belongs in 'settings', i.e. {{ settings: {{ {key}: ... }} }}")
        elif key in _VALUE_SETTINGS:
            hints.append(f"'{key}' is a setting of {_VALUE_SETTINGS[key]}, not possible here")
        elif key in hook_settings:
            hints.append(f"'{key}' is a setting of a hook, a hook collection or the file, not possible here")
    return hints


_MAP_EXAMPLES = {
    "constant": ("{ constant: { AF_INET: 2 } }", "{ constant: { enum: LAPolicy } }"),
    "bitmask": ("{ bitmask: { O_CREAT: 0x40 } }", "{ bitmask: { enum: NSDataWritingOptions } }"),
}


def _missing_constants(collection: Any, err) -> list[str]:
    """The schema only lists the other decoders for a `constant` or `bitmask` alone, and only wants numbers in their map."""
    if list(err.absolute_path)[-3:-2] == ["decoder"] and err.validator == "type" and isinstance(err.instance, str):
        if err.absolute_path[-1] == "enum":
            return ["'enum' is only for iOS hooks: a Java hook takes the constants of a class, e.g. { class: javax.crypto.Cipher }"]
        if err.absolute_path[-1] in ("class", "fields"):
            return [f"'{err.absolute_path[-1]}' is only for Java hooks: on iOS, name an enum of Apple's, e.g. {{ enum: LAPolicy }}, or write the names and values, e.g. {{ AF_INET: 2 }}"]
    if err.validator != "enum" or err.absolute_path[-1] != "decoder" or err.instance not in list(_MAP_EXAMPLES):
        return []
    names, enum = _MAP_EXAMPLES[err.instance]
    if "module" in collection:
        return [f"'{err.instance}' of a native hook needs the names and values, e.g. {names}, or on iOS an enum of Apple's, e.g. {enum}"]
    return [f"'{err.instance}' needs an enum of Apple's here, as 'returns' has no type, e.g. {enum}, or the names and values, e.g. {names}"]


def _yaml(value: Any) -> str:
    if isinstance(value, str):
        plain = re.fullmatch(r"[A-Za-z_/$][\w./$-]*", value) and value not in ("true", "false", "null")
        return value if plain else json.dumps(value, ensure_ascii=False)
    return json.dumps(value) if isinstance(value, (bool, int, float)) else "..."


def _first_setting(settings: Any, default: str) -> str:
    for key, value in settings.items() if isinstance(settings, dict) else ():
        return f"{{ {key}: {_yaml(value)} }}"
    return default


_CONDITIONS = ("equals", "min", "max", "startsWith", "contains", "matches", "not")


def _filter_hints(err) -> list[str]:
    key = err.absolute_path[-1] if err.absolute_path else None
    value = err.instance
    if key not in ("argFilter", "callerFilter", "not"):
        return []
    if err.validator == "type" and not isinstance(value, dict):
        if isinstance(value, list) and value and all(type(item) in (str, int) for item in value):
            pattern = "|".join(re.escape(str(item)) for item in value).replace("'", "''")
            return [f"'{key}' takes one condition. For one of several values: {key}: {{ matches: '^({pattern})$' }}"]
        others = "'min' and 'max'" if type(value) in (int, float) else "'startsWith', 'contains' or 'matches'"
        return [f"'{key}' needs a condition, e.g. {key}: {{ equals: {_yaml(value)} }}, or {others} instead of 'equals'"]
    if err.validator == "additionalProperties" and len(conditions := [name for name in _CONDITIONS if name in value]) > 1:
        names = " and ".join(f"'{name}'" for name in conditions)
        return [f"'{key}' takes one condition, not {names}. Only 'min' and 'max' of an 'argFilter' can be combined"]
    return []


def _returns_hints(collection: dict[str, Any], err) -> list[str]:
    if err.absolute_path[-1] != "returns":
        return []
    value = err.instance
    if "module" in collection:
        if not isinstance(value, dict) or "type" in value:
            return []
        settings = _first_setting(value.get("settings", value), "{ decoder: hex }")
        return [f"a native hook needs the type of the return value, e.g. returns: [int, {settings}]"]
    if isinstance(value, str):
        if value in ("string", "base64", "hex", "hashCode", "constant", "bitmask", "getters"):
            return [f"a decoder is a setting, i.e. returns: {{ decoder: {value} }}"]
        settings = "{ decoder: hex }"
    elif isinstance(value, list):
        settings = _first_setting(value[-1] if value else None, "{ decoder: hex }")
    elif isinstance(value, dict) and {"type", "name"} & value.keys():
        settings = _first_setting(value.get("settings"), "{ decoder: hex }")
    else:
        return []
    return [f"frooky finds the return type of a method itself, so 'returns' only has settings, e.g. returns: {settings}"]


def _hook_name_hints(collection: dict[str, Any], err) -> list[str]:
    path, hook = list(err.absolute_path), err.instance
    # A hook, or its name in the short form with settings.
    if len(path) not in (4, 5) or path[2] != "hooks" or path[4:] not in ([], [0]) or not isinstance(hook, dict):
        return []
    if "objcClass" in collection and len(hook) == 1 and list(hook.values()) == [None]:
        return [f"YAML reads a selector that ends with ':' as a key, so quote it: \"{next(iter(hook))}:\""]
    if "module" in collection and "method" in hook and not {"symbol", "offset"} & hook.keys():
        return ["a native hook names its function with 'symbol', not 'method'"]
    if "module" not in collection and "symbol" in hook and "method" not in hook:
        return ["'symbol' is only for native hooks: name the method with 'method'"]
    return []


def _metadata_hints(err) -> list[str]:
    if list(err.absolute_path) != ["metadata"] or err.validator != "additionalProperties":
        return []
    unknown = [key for key in err.instance if key not in err.schema["properties"]]
    names = ", ".join(f"'{key}'" for key in unknown)
    example = f"custom: {{ {unknown[0]}: ... }}"
    return [f"{names} {'is no field' if len(unknown) == 1 else 'are no fields'} of 'metadata'. Check the spelling, or put own fields into 'custom', i.e. {example}"]


def hints_of(schema: dict[str, Any], config: Any, err) -> list[str]:
    """What to write instead, or nothing if the error itself has to say it."""
    if not err.absolute_path:
        return []
    path = list(err.absolute_path)
    collection = config["hookCollections"][path[1]] if path[0] == "hookCollections" and len(path) > 1 else {}
    in_collection = isinstance(collection, dict) and bool(collection)
    return _metadata_hints(err) or _filter_hints(err) or (in_collection and (_returns_hints(collection, err) or _hook_name_hints(collection, err))) or _missing_constants(collection, err) or _misplaced_settings(schema, config, err)
