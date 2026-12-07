from __future__ import annotations

import io
import json
import logging
import re
from functools import cache
from importlib.resources import files
from pathlib import Path
from typing import Any, Optional

import frida
import yaml
from jsonschema import Draft7Validator

from .feed import Feed
from .messages import create_log_handler, create_user_script_message_handler

logger = logging.getLogger(__name__)

# left as require() calls, which frooky resolves, see load_user_scripts()
BRIDGE_MODULES = ["frida-java-bridge", "frida-objc-bridge", "frida-swift-bridge"]


def compile_user_script(script_path: Path) -> str:
    """Compile a JavaScript or TypeScript user script (-l/--load) using Frida's built-in compiler, into an IIFE."""
    compiler = frida.Compiler()
    diagnostics: list[dict] = []
    compiler.on("diagnostics", lambda d: diagnostics.extend(d))
    try:
        return compiler.build(
            str(script_path.resolve()),
            bundle_format="iife",
            type_check="none",
            externals=BRIDGE_MODULES,
        )
    except Exception as err:
        errors = "; ".join(d.get("text", "") for d in diagnostics if d.get("text"))
        raise ValueError(f"Failed to compile {script_path.name}: {errors or err}") from err


# The bridges that each platform's agent shares with -l scripts, by module and global name: see loadUserScript() in
# agent/src/<platform>/index.frooky.ts
AGENT_BRIDGES = {
    "android": {"frida-java-bridge": "Java"},
    "ios": {"frida-objc-bridge": "ObjC", "frida-swift-bridge": "Swift"},
}


def uses_bridge(source: str, module: str, global_name: str) -> bool:
    """Whether a compiled user script imports the bridge `module` or uses its global, e.g. `Java`."""
    return f'"{module}"' in source or re.search(rf"\b{global_name}\b", source) is not None


def uses_agent_bridge(source: str, platform: str) -> bool:
    """Whether a compiled user script uses a bridge that the agent of `platform` shares with it."""
    return any(uses_bridge(source, module, global_name) for module, global_name in AGENT_BRIDGES.get(platform, {}).items())


_YAML_TAG = "tag:yaml.org,2002:"
# The scalars of the YAML 1.2 core schema, which the JSON schema of hook files and its validators read hook files by
_YAML_SCALARS = {
    "bool": (r"true|True|TRUE|false|False|FALSE", "tTfF"),
    "int": (r"[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+", "-+0123456789"),
    "float": (r"[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)", "-+0123456789."),
}


def _construct_int(loader: yaml.Loader, node: yaml.ScalarNode) -> int:
    value = loader.construct_scalar(node)
    if value.startswith("0x"):
        return int(value, 16)
    if value.startswith("0o"):
        return int(value[2:], 8)
    # `012` is 12: YAML 1.2 has no octal numbers with a leading zero
    return int(value, 10)


def _hook_file_loader() -> type:
    """A safe YAML loader that reads booleans and numbers as YAML 1.2 does, like the JSON schema of hook files and
    the editors that use it. PyYAML reads YAML 1.1, in which `yes`, `no`, `on` and `off` are booleans, `012` is the
    octal number 10, `1:30` the number 90 and `2026-01-01` a date. In hook files these are names and numbers, e.g.
    the parameter `off` in `offset: off`, a method `on` of an obfuscated app or the offset `0001a2b4`."""
    base = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    replaced = {_YAML_TAG + name for name in (*_YAML_SCALARS, "timestamp")}

    class HookFileLoader(base):
        def construct_object(self, node, deep=False):
            # A node constructed before is an alias (`*name`): an alias can repeat a value exponentially often in a few
            # bytes, which the schema validator and the agent then walk through, or contain itself
            if node in self.constructed_objects or node in self.recursive_objects:
                raise yaml.constructor.ConstructorError(None, None, "this value is repeated with an alias (*name), which hook files can't use: quote a value that starts with `*`", node.start_mark)
            return super().construct_object(node, deep)

    HookFileLoader.yaml_implicit_resolvers = {first: [(tag, pattern) for tag, pattern in resolvers if tag not in replaced] for first, resolvers in base.yaml_implicit_resolvers.items()}
    # in this order: every int also matches the pattern of a float
    for name, (pattern, first) in _YAML_SCALARS.items():
        HookFileLoader.add_implicit_resolver(_YAML_TAG + name, re.compile(f"^(?:{pattern})$"), list(first))
    HookFileLoader.add_constructor(_YAML_TAG + "int", _construct_int)
    return HookFileLoader


_HOOK_FILE_LOADER = _hook_file_loader()

# far more than any real hook file, e.g. 13 KB for docs/examples/android/api_examples.yaml
MAX_HOOK_FILE_CHARS = 4 * 1024 * 1024


@cache
def _hook_config_validator() -> Draft7Validator:
    schema_path = files("frooky") / "frooky-config.schema.json"
    return Draft7Validator(json.loads(schema_path.read_text(encoding="utf-8")))


def _leaf_errors(error) -> list:
    if not error.context:
        return [error]
    return [leaf for sub in error.context for leaf in _leaf_errors(sub)]


def _format_schema_path(path: list[Any]) -> str:
    if not path:
        return "/"
    parts: list[str] = []
    for item in path:
        parts.append(f"[{item}]" if isinstance(item, int) else (str(item) if not parts else f".{item}"))
    return "".join(parts)


def validate_hook_config(config: Any) -> dict[str, Any]:
    """Validate a parsed hook configuration against frooky-config.schema.json."""
    errors = list(_hook_config_validator().iter_errors(config))
    if not errors:
        return config
    # `anyOf` unions fail with noisy outer errors; surface the deepest leaf errors first
    priority = {"additionalProperties": 0, "required": 1, "not": 1, "enum": 2, "const": 2, "minimum": 2, "minLength": 2, "pattern": 3}
    ranked = sorted(
        (leaf for err in errors for leaf in _leaf_errors(err)),
        key=lambda e: (-len(e.absolute_path), priority.get(e.validator, 5)),
    )
    max_depth = len(ranked[0].absolute_path)
    seen: set[tuple[str, str]] = set()
    lines: list[str] = []
    for err in ranked:
        if len(err.absolute_path) < max_depth - 1 and lines:
            break
        loc = _format_schema_path(list(err.absolute_path))
        if (loc, err.message) not in seen:
            seen.add((loc, err.message))
            lines.append(f"{loc}: {err.message}")
            if len(lines) >= 5:
                break
    raise ValueError("; ".join(lines))


class _NamedText(io.StringIO):
    """Text that PyYAML names by its file in error messages, e.g. `in "hooks.yaml", line 2, column 1`."""

    def __init__(self, text: str, name: str):
        super().__init__(text)
        self.name = name


def parse_hook_config(hook_path: Path) -> Any:
    """Parse a single hook YAML (or deprecated JSON) file without validating its schema."""
    with open(hook_path, "r", encoding="utf-8") as f:
        text = f.read(MAX_HOOK_FILE_CHARS + 1)
    if len(text) > MAX_HOOK_FILE_CHARS:
        raise ValueError(f"larger than {MAX_HOOK_FILE_CHARS // (1024 * 1024)} MiB")
    if Path(hook_path).suffix in (".yaml", ".yml"):
        try:
            return yaml.load(_NamedText(text, str(hook_path)), Loader=_HOOK_FILE_LOADER)
        except yaml.YAMLError as err:
            raise ValueError(str(err)) from err
    logger.warning("%s is in JSON format, which is deprecated. Please migrate to YAML.", Path(hook_path).name)
    return json.loads(text)


def load_hook_config(hook_path: Path) -> dict:
    """Load and validate a single hook YAML (or deprecated JSON) file."""
    try:
        return validate_hook_config(parse_hook_config(hook_path))
    except ValueError as err:
        raise ValueError(f"Invalid hook file {Path(hook_path).name}: {err}") from err


def load_hook_configs(hook_paths: list[Path]) -> list[dict]:
    """Load hook YAML (or deprecated JSON) files and return them as a list of hook configs."""
    return [load_hook_config(hook_path) for hook_path in hook_paths]


def load_user_scripts(
    session: frida.Session,
    agent: frida.Script,
    script_paths: list[Path],
    feed: Feed,
    platform: str,
    runtime: Optional[str] = None,
) -> list[frida.Script]:
    """Load the user scripts (-l/--load) in order, before the frooky agent is initialized. A script that uses a bridge
    of the agent of `platform` (AGENT_BRIDGES) runs in the agent's script and shares its bridges: a script of its own
    can't import them, and two Java bridges in one process recurse into each other's replacement of a method, which
    Java.perform() makes in a spawned app. Any other script is loaded as its own script, which is returned."""
    scripts = []
    warned_java_bridge = False
    for path in script_paths:
        source = compile_user_script(path)
        try:
            if uses_agent_bridge(source, platform):
                # The iOS agent hooks the IMP an ObjC method has once the -l scripts have run, so it hooks a script's
                # replacement and both run
                if platform == "android" and not warned_java_bridge:
                    feed.log(
                        "warn",
                        "A -l script uses frida-java-bridge: if it hooks a Java method also declared in your hook files, the later hook replaces the earlier one.",
                    )
                    warned_java_bridge = True
                agent.exports_sync.load_user_script(path.name, source)
                continue
            script = session.create_script(source, runtime=runtime)
            script.on("message", create_user_script_message_handler(path.name, feed))
            script.set_log_handler(create_log_handler(feed, path.name))
            script.load()
        except Exception as err:
            raise RuntimeError(f"Failed to load {path.name}: {err}") from err
        scripts.append(script)
    return scripts
