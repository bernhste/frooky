"""pytest plugin that collects the agent's frida-test suites (`frooky/agent/src/**/*.test.ts`) as pytest items.

The tests stay next to the agent code. pytest lists them under this folder, so they sit next to the host tests,
e.g. in the VS Code Testing view: `tests/agent/unit/shared/utils.test.ts` stands for `frooky/agent/src/shared/utils.test.ts`.
It lists the files `npm run test:android` runs. All selected tests run in one frida-test run
(`npm run frida-test:android`, only the selected tests through `-g`) on `$FRIDA_DEVICE`, else `$ANDROID_SERIAL`,
else the USB device (`-U`).
"""

from __future__ import annotations

import difflib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import pytest

UNIT_DIR = Path(__file__).parent
AGENT_DIR = Path(__file__).parents[3] / "frooky" / "agent"
AGENT_SRC = AGENT_DIR / "src"

# `describe("title", ...`, `it("title", ...`, `it.skip("title", ...` or `itOnAndroid("title", ...` at the start of a
# line; Prettier's indentation gives the nesting
TEST_CALL = re.compile(r"""^(\s*)(describe|describeWithCModule|it|test|itOnAndroid|itOnIos|itWithCModule)(?:\.(?:skip|only))?\(\s*(["'`])((?:\\.|(?!\3).)*)\3""")
# e.g. `${kind}` in a template literal title
PLACEHOLDER = re.compile(r"\$\{[^}]*\}")
# lines of frida-test's output to show when it wrote no report, e.g. without a device or on a compile error
OUTPUT_TAIL_LINES = 30
# Longest `-g` pattern to pass; a larger selection runs its files whole. Linux takes up to 128 KiB per argument.
MAX_NAME_PATTERN = 64 * 1024

RUN_KEY = pytest.StashKey["AgentTestRun"]()


class AgentTestFailure(Exception):
    pass


def _android_test_files():
    """The `*.test.ts` files `npm run test:android` runs: its script in package.json names their files, folders and patterns."""
    script = json.loads((AGENT_DIR / "package.json").read_text(encoding="utf8"))["scripts"]["test:android"]
    files = set()
    for arg in script.split():
        if arg.startswith("./src"):
            for path in AGENT_DIR.glob(arg.removeprefix("./")):
                files.update(path.resolve().rglob("*.test.ts") if path.is_dir() else [path.resolve()])
    return sorted(files)


def _literals(quote, raw):
    """The literal parts of a `describe()`/`it()` title; a template literal's placeholders split them."""
    literals = PLACEHOLDER.split(raw) if quote == "`" else [raw]
    return [re.sub(r"\\(.)", r"\1", literal) for literal in literals]


def _title_pattern(literals):
    """Regex for the titles a `describe()`/`it()` title has at runtime; placeholders match anything."""
    return re.compile(".*".join(re.escape(literal) for literal in literals), re.DOTALL)


def _js_escape(literal):
    return re.sub(r"[.*+?^${}()|[\]\\/]", r"\\\g<0>", literal)


def _js_name_pattern(titles):
    """JavaScript regex for frida-test's `-g`, which matches the titles of a test and its describe()s joined by spaces."""
    return " ".join(".*".join(_js_escape(literal) for literal in literals) for literals in titles)


def _matches(patterns, titles):
    return len(patterns) == len(titles) and all(pattern.fullmatch(title) for pattern, title in zip(patterns, titles, strict=True))


def _diff(error):
    """frida-test's values of a failed comparison as a line diff, e.g. `- Expected`, `+ Received`, `-   b: 3,`."""
    if "expected" not in error or "actual" not in error:
        return ""
    lines = difflib.ndiff(error["expected"].splitlines(), error["actual"].splitlines())
    return "\n".join(["- Expected", "+ Received", "", *(line for line in lines if not line.startswith("? "))])


def _error_text(titles, result):
    error = result.get("error") or {}
    message = error.get("message") or result["status"]
    # the stack repeats the message, e.g. `Error: Expected ... to equal ...\n    at ...`
    stack = error.get("stack") or ""
    frames = stack[stack.find(message) + len(message) :].lstrip("\n") if message in stack else stack
    parts = [" > ".join(titles)]
    if "failureReason" in result:
        parts.append(f"frida-test: {result['failureReason']}")
    parts += [message, _diff(error), frames]
    return "\n".join(part for part in parts if part)


def _output_text(result):
    """What a test logged, e.g. `warning: Skipping the Swift hook collections ...`."""
    return "\n".join(f"{entry['level']}: {entry['text']}" for entry in result.get("output") or [])


def _device_args():
    """frida-test's device options; frida-test reads `$FRIDA_DEVICE` itself."""
    if os.environ.get("FRIDA_DEVICE"):
        return []
    serial = os.environ.get("ANDROID_SERIAL")
    return ["-D", serial] if serial else ["-U"]


def _flatten(result, parents=()):
    """Yields `(titles, result)` for a frida-test result and everything below it, e.g. `(("Utils", "matches '*'"), {...})`."""
    titles = (*parents, result["name"])
    yield titles, result
    for child in result.get("children") or []:
        yield from _flatten(child, titles)


def _location(result):
    """The source file and line of a result, e.g. `(Path(".../utils.test.ts"), 23)`; frida-test gives them relative to its working directory."""
    location = result.get("location")
    return ((AGENT_DIR / location["file"]).resolve(), location["line"]) if location else None


def _parse(source):
    """Yields `(name, patterns, name_pattern, line)` for every test declared in `source`."""
    # the open describe() blocks as (indentation, title, literals)
    describes = []
    for line_number, line in enumerate(source.read_text(encoding="utf8").splitlines(), 1):
        match = TEST_CALL.match(line)
        if not match:
            continue
        indentation, kind, quote, raw = len(match[1]), match[2], match[3], match[4]
        while describes and describes[-1][0] >= indentation:
            describes.pop()
        if kind in ("describe", "describeWithCModule"):
            describes.append((indentation, raw, _literals(quote, raw)))
            continue
        # pytest splits node ids at `::`, so a title can't contain it
        name = " > ".join([*(title for _, title, _ in describes), raw]).replace("::", ":")
        titles = [*(literals for _, _, literals in describes), _literals(quote, raw)]
        yield name, tuple(_title_pattern(literals) for literals in titles), _js_name_pattern(titles), line_number


class AgentTestRun:
    """One frida-test run over the selected agent tests."""

    def __init__(self, items):
        self.nodes = []
        self.output = ""
        files = sorted({item.path for item in items})
        selected = {(item.path, item.line) for item in items}
        args = [*_device_args()]
        if any((file, line) not in selected for file in files for *_, line in _parse(file)):
            pattern = f"^(?:{'|'.join(sorted({item.name_pattern for item in items}))})$"
            if len(pattern) <= MAX_NAME_PATTERN:
                args += ["-g", pattern]
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp) / "report.json"
            cmd = ["npm", "run", "--silent", "frida-test:android", "--", *args, "-o", str(report), *map(str, files)]
            process = subprocess.run(cmd, cwd=AGENT_DIR, env={"FRIDA_TEST_REPORTER": "failures", **os.environ}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False)
            self.output = process.stdout
            if report.exists():
                for suite in json.loads(report.read_text(encoding="utf8"))["testSuitesResults"]:
                    self.nodes.extend(_flatten(suite["testResult"]))
        self.tests = [(titles, result) for titles, result in self.nodes if not result.get("children")]
        claimed = {(item.path, item.line) for item in items}
        # failures no test in the source declares, e.g. an `afterAll hook`
        self.unclaimed = [(titles, result) for titles, result in self.tests if result["status"] == "failed" and _location(result) not in claimed and not any(_matches(item.patterns, titles) for item in items)]

    def results_for(self, item):
        """The results of a test (several for a test a loop declares), plus the failures around it that belong to no test."""
        results = [(titles, result) for titles, result in self.tests if _location(result) == (item.path, item.line)]
        if not results:
            results = [(titles, result) for titles, result in self.tests if _matches(item.patterns, titles)]
        if not results:
            # a describe() that threw reports nothing for the tests it didn't get to register
            results = [(titles, result) for titles, result in self.nodes if "error" in result and len(titles) < len(item.patterns) and _matches(item.patterns[: len(titles)], titles)]
        return results + [(titles, result) for titles, result in self.unclaimed if _matches(item.patterns[: len(titles) - 1], titles[:-1])]


class AgentTestItem(pytest.Item):
    def __init__(self, *, patterns, name_pattern, line, **kwargs):
        super().__init__(**kwargs)
        self.patterns = patterns
        self.name_pattern = name_pattern
        self.line = line

    def runtest(self):
        run = self.session.stash.get(RUN_KEY, None)
        if run is None:
            run = self.session.stash[RUN_KEY] = AgentTestRun([item for item in self.session.items if isinstance(item, AgentTestItem)])
            print(run.output)
        if not run.nodes:
            raise AgentTestFailure("frida-test reported no results:\n" + "\n".join(run.output.splitlines()[-OUTPUT_TAIL_LINES:]))
        results = run.results_for(self)
        if not results:
            raise AgentTestFailure("frida-test reported no result for this test")
        output = "\n".join(text for _, result in results if (text := _output_text(result)))
        if output:
            self.add_report_section("call", "agent log", output)
        failed = [_error_text(titles, result) for titles, result in results if result["status"] == "failed"]
        if failed:
            raise AgentTestFailure("\n\n".join(failed))
        if all(result["status"] == "skipped" for _, result in results):
            pytest.skip("skipped by frida-test")

    def repr_failure(self, excinfo, style=None):
        if isinstance(excinfo.value, AgentTestFailure):
            return str(excinfo.value)
        return super().repr_failure(excinfo, style)

    def reportinfo(self):
        return self.path, self.line - 1, self.name


class AgentTestFile(pytest.File):
    """A `*.test.ts` file: `source` itself, or its stand-in below tests/agent/unit."""

    def __init__(self, *, source, **kwargs):
        super().__init__(**kwargs)
        self.source = source

    def collect(self):
        source_id = self.source.relative_to(self.config.rootpath).as_posix()
        for name, patterns, name_pattern, line in _parse(self.source):
            # path and id are the source's, so a test opens and reruns as `frooky/agent/src/....test.ts::<name>`
            yield AgentTestItem.from_parent(self, name=name, path=self.source, nodeid=f"{source_id}::{name}", patterns=patterns, name_pattern=name_pattern, line=line)


class AgentUnitDirectory(pytest.Directory):
    def collect(self):
        for source in _android_test_files():
            yield AgentTestFile.from_parent(self, path=self.path / source.relative_to(AGENT_SRC), source=source)


def pytest_collect_directory(path, parent):
    if path == UNIT_DIR:
        return AgentUnitDirectory.from_parent(parent, path=path)
    return None


def pytest_collect_file(parent, file_path):
    # reached when a test is selected by its id
    if file_path.name.endswith(".test.ts") and file_path.resolve() in _android_test_files():
        return AgentTestFile.from_parent(parent, path=file_path, source=file_path)
    return None
