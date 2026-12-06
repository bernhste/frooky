#!/usr/bin/env python3
"""Collect the findings of the Swift ABI probe (frooky/agent/probes/ios) from frida-test's results, by test.

Usage: swift-abi-probe-report.py <results> <report>

- results: JSON written by `npm run probe:ios:simulator -- -o <results>` in frooky/agent
- report: JSON with each probe test, its status and the JSON it logged on lines starting with `swift-abi-probe`
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

PREFIX = "swift-abi-probe "


def finding(text: str) -> object:
    try:
        return json.loads(text[len(PREFIX) :])
    except json.JSONDecodeError:
        # e.g. cut by frida-test's limit on a test's output
        return {"unparsed": text}


def tests_of(result: dict, names: list[str]) -> list[dict]:
    names = [*names, result["name"]] if result.get("name") else names
    children = result.get("children") or []
    if children:
        return [test for child in children for test in tests_of(child, names)]
    findings = [finding(entry["text"]) for entry in result.get("output") or [] if entry.get("text", "").startswith(PREFIX)]
    return [{"test": " › ".join(names), "status": result["status"], "findings": findings}]


def main(results: Path, report: Path) -> None:
    data = json.loads(results.read_text(encoding="utf-8"))
    tests = []
    for suite in data.get("testSuitesResults", []):
        result = suite.get("testResult")
        if result is None:
            tests.append({"test": suite["name"], "status": suite["status"], "findings": []})
            continue
        # the suite's root result is the file itself, so its name is not repeated per test
        for child in result.get("children") or [result]:
            tests.extend(tests_of(child, []))
    report.write_text(json.dumps({"tests": tests}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{sum(len(test['findings']) for test in tests)} findings of {len(tests)} tests in {report}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(Path(sys.argv[1]), Path(sys.argv[2]))
