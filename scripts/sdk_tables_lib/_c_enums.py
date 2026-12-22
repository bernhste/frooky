"""The names and values of the C enums and options in an iOS SDK (`NS_ENUM`, `NS_OPTIONS`, `CF_ENUM`, `CF_OPTIONS`).

The headers only say which names an enum has. Their values can be macros or expressions, so the SDK's clang computes them.
"""

from __future__ import annotations

import re
import subprocess
import sys
from collections import defaultdict
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from sdk_tables_lib._native_functions import Toolchain

CONSTANT_PREFIX = "frooky_enum_constant_"
COMMENT = re.compile(r"//[^\n]*|/\*.*?\*/", re.S)
# An attribute macro can stand between the enum's name and its `{`, a forward declaration ends with `;`.
ENUM_BODY = re.compile(r"\b(?:NS|CF)_(?:CLOSED_ENUM|ENUM|OPTIONS)\s*\(\s*[A-Za-z_][\w\s]*?\s*,\s*([A-Za-z_]\w*)\s*\)[^{};]*\{([^{}]*)\}")
OPTION_SET = re.compile(r"\b(?:NS|CF)_OPTIONS\s*\(\s*[A-Za-z_][\w\s]*?\s*,\s*([A-Za-z_]\w*)\s*\)")
PREPROCESSOR = re.compile(r"^[ \t]*#(?:[^\n\\]|\\.|\\\n)*", re.M)
COMPILED_VALUE = re.compile(rf"^@{CONSTANT_PREFIX}(\w+) = .*?\bconstant i64 (-?\d+)", re.M)
ERROR = re.compile(r"^(.*?):(\d+):\d+: (?:fatal )?error:", re.M)
MAX_ATTEMPTS = 4
TIMEOUT_SECONDS = 60


def enumerators(text: str) -> dict[str, list[str]]:
    """The names of each enum's constants in their order, also of those that only exist on another platform."""
    found: dict[str, list[str]] = {}
    for name, body in ENUM_BODY.findall(PREPROCESSOR.sub("", COMMENT.sub(" ", text))):
        # Commas in the arguments of e.g. `API_AVAILABLE(ios(8.0), macos(10.10))` separate no constants.
        while body != (flat := re.sub(r"\([^()]*\)", " ", body)):
            body = flat
        constants = [match[0] for item in body.split(",") if (match := re.match(r"\s*([A-Za-z_]\w*)", item)) and (match := re.search(r"\w+", match[0]))]
        if constants:
            found.setdefault(name, constants)
    return found


def option_sets(texts: Iterable[str]) -> set[str]:
    """The names of the enums whose constants are flags that can be combined."""
    return {name for text in texts for name in OPTION_SET.findall(COMMENT.sub(" ", text))}


def include_of(header: Path, sdk: Path) -> tuple[str, str]:
    """The framework of a header, or the header itself outside of one, and how it is included."""
    parts = header.relative_to(sdk).parts
    frameworks = [i for i, part in enumerate(parts) if part.endswith(".framework")]
    if frameworks:
        framework = parts[frameworks[-1]].removesuffix(".framework")
        return framework, f"{framework}/{'/'.join(parts[frameworks[-1] + 2 :])}"
    include = "/".join(parts[2:])
    return include, include


def compile_constants(toolchain: Toolchain, includes: list[str], names: Iterable[str], args: list[str]) -> dict[str, int]:
    """The values of those `names` that the headers declare for this platform, or nothing if a header has errors itself."""
    names = list(names)
    command = [toolchain.clang, *toolchain.args, *args, "-w", "-ferror-limit=0", "-x", "objective-c", "-S", "-emit-llvm", "-o", "-", "-"]
    for _ in range(MAX_ATTEMPTS):
        if not names:
            break
        lines = [*(f"#import <{include}>" for include in includes), *(f"const long long {CONSTANT_PREFIX}{name} = (long long)({name});" for name in names)]
        try:
            result = subprocess.run(command, input="\n".join(lines) + "\n", capture_output=True, text=True, check=False, timeout=TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            break
        if result.returncode == 0:
            return {name: int(value) for name, value in COMPILED_VALUE.findall(result.stdout)}
        errors = ERROR.findall(result.stderr)
        rejected = {int(line) - len(includes) - 1 for file, line in errors if file == "<stdin>"}
        if not rejected or min(rejected) < 0 or any(file != "<stdin>" for file, _ in errors):
            break
        names = [name for i, name in enumerate(names) if i not in rejected]
    return {}


def enum_constants(sdk: Path, headers: list[Path], toolchain: Toolchain) -> tuple[dict[str, dict[str, dict[str, int]]], dict[str, list[str]]]:
    """By framework, the constants of each enum, and the names of the enums without any value."""
    enums: dict[str, dict[str, list[str]]] = defaultdict(dict)
    sources: dict[str, dict[str, str]] = defaultdict(dict)
    for header in headers:
        framework, include = include_of(header, sdk)
        if found := enumerators(header.read_text(errors="replace")):
            for name, constants in found.items():
                enums[framework].setdefault(name, constants)
                sources[framework].setdefault(name, include)
    known_includes = {include_of(header, sdk)[1] for header in headers}
    nested = [f"-F{path}" for path in sorted(sdk.glob("System/Library/Frameworks/*.framework/Frameworks"))]

    def values_of(framework: str) -> dict[str, int]:
        by_enum = enums[framework]
        umbrella = [include for include in [f"{framework}/{framework}.h"] if include in known_includes]
        own = sorted({*sources[framework].values()} - {*umbrella})
        values: dict[str, int] = {}

        # An enum with some values is complete: its other constants don't exist on iOS.
        def missing() -> set[str]:
            return {name for name, constants in by_enum.items() if not values.keys() & set(constants)}

        def add(includes: list[str], names: set[str]) -> None:
            values.update(compile_constants(toolchain, includes, sorted({constant for name in names for constant in by_enum[name]}), nested))

        add([*umbrella, *own], missing())
        # One header with errors spoils the rest, and some headers aren't in the umbrella header.
        if umbrella and own and missing():
            add(umbrella, missing())
        for include in own if len(own) > 1 or umbrella else []:
            if names := {name for name in missing() if sources[framework][name] == include}:
                add([*umbrella, include], names)
        return values

    values: dict[str, dict[str, int]] = {}
    with ThreadPoolExecutor() as pool:
        results = {pool.submit(values_of, framework): framework for framework in enums}
        for done, result in enumerate(as_completed(results), 1):
            values[results[result]] = result.result()
            print(f"\r{done} of {len(results)} frameworks and headers", end="" if done < len(results) else "\n", file=sys.stderr, flush=True)
    valued: dict[str, dict[str, dict[str, int]]] = {}
    without_values: dict[str, list[str]] = {}
    for framework in sorted(enums):
        known = {name: {constant: values[framework][constant] for constant in constants if constant in values[framework]} for name, constants in enums[framework].items()}
        if with_values := {name: known[name] for name in sorted(known) if known[name]}:
            valued[framework] = with_values
        if missing_enums := sorted(name for name in known if not known[name]):
            without_values[framework] = missing_enums
    return valued, without_values
