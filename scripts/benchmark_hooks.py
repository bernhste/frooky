#!/usr/bin/env python3
"""Measure what a hooked call costs, per hook kind and setting, on Android and iOS devices (docs/develop.md)."""

from __future__ import annotations

import argparse
import re
import statistics
import subprocess
from datetime import date
from typing import Any

from _benchmark import App, benchmark_parser, device_table, measure, run_as_worker, run_cases
from _device import ROOT

CASE_TIMEOUT = 90
FRAMES = re.compile(r"(\d+) frames$")
# On an iPhone without a jailbreak, Frida's own frames take most of the 16 that a stack trace of an Objective-C hook can have.
MIN_SWIZZLED_FRAMES = 3


def run_case(app: App, index: int) -> dict[str, Any]:
    with app.detached_after(CASE_TIMEOUT):
        return app.exports.run(index, {"rounds": app.job["rounds"], "roundMs": app.job["round_ms"]})


def frooky_commit() -> str:
    return subprocess.run(["git", "rev-parse", "--short=7", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()


def run_worker(job: dict[str, Any]) -> dict[str, Any]:
    app = App(job)
    environment = {**app.exports.environment(), "frooky": frooky_commit(), "date": date.today().isoformat()}
    cases = [(name, lambda index=index: run_case(app, index)) for index, name in enumerate(app.exports.case_names())]
    results = run_cases(app, cases, describe)
    app.stop()
    return {"device": job["title"], "environment": environment, "results": results}


NANOSECONDS = {"µs": 1e3, "ms": 1e6}
PARTS = {"decodingNs": "Decoding", "stackTraceNs": "Stack trace"}


def format_ns(ns: float) -> str:
    if ns < 1000:
        return f"{ns:.0f} ns"
    return f"{ns / 1000:.3g} µs" if ns < 1e6 else f"{ns / 1e6:.3g} ms"


def problem_of(result: dict[str, Any]) -> str | None:
    """Why the times of a case can't be trusted: its calls weren't all recorded or all dropped, or its stack was too short."""
    if error := result.get("error"):
        return error
    if frames := FRAMES.search(name := result.get("name", "")):
        recorded = result.get("frames", 0)
        if recorded != int(frames[1]) and not (name.startswith("objc") and recorded >= MIN_SWIZZLED_FRAMES):
            return f"{recorded} frames"
    if "recorded" not in result:
        return None
    calls = result["count"]
    recorded, dropped = (calls, 0) if result["calls"] == "recorded" else (0, calls)
    if (result["recorded"], result["dropped"]) == (recorded, dropped):
        return None
    return f"{result['recorded']} recorded and {result['dropped']} dropped of {calls} calls"


def describe(result: dict[str, Any]) -> str:
    if error := result.get("error"):
        return f"{result['name']}: {error}"
    parts = [f"{title.lower()} {format_ns(statistics.median(result[times]))}" for times, title in PARTS.items() if times in result]
    if "wallNs" in result:
        parts.insert(0, f"{format_ns(statistics.median(result['wallNs']))} ({format_ns(min(result['wallNs']))} to {format_ns(max(result['wallNs']))})")
    if "seriesNs" in result:
        parts.append(" / ".join(format_ns(statistics.median(times)) for times in result["seriesNs"].values()) + f" for {' / '.join(result['seriesNs'])} calls")
    if "frames" in result:
        parts.append(f"{result['frames']} frames")
    if problem := problem_of(result):
        parts.append(f"UNRELIABLE: {problem}")
    return f"{result['name']}: {', '.join(parts)}"


def markdown_table(reports: list[dict[str, Any]], title: str, times: str, unit: str) -> str:
    def cell(result: dict[str, Any]) -> str:
        if times not in result:
            return "-"
        time = statistics.median(result[times]) / NANOSECONDS[unit]
        return (f"{time:.3g}" if time < 1000 else f"{time:,.0f}") + (" (!)" if problem_of(result) else "")

    return device_table(reports, title, unit, cell)


def build_parser() -> argparse.ArgumentParser:
    parser = benchmark_parser(__doc__, case_example="callerFilter", without_cmodule="no caller filter in C, swizzled Objective-C methods")
    parser.add_argument("--documented", action="store_true", help="Only run the cases of docs/performance.md")
    parser.add_argument("--rounds", type=int, default=5, help="Measurements per case, of which the median is shown (default: 5)")
    parser.add_argument("--round-ms", type=int, default=60, help="Milliseconds per measurement (default: 60)")
    return parser


def main() -> int:
    if run_as_worker(run_worker):
        return 0
    args = build_parser().parse_args()
    reports, complete = measure(__file__, args, rounds=args.rounds, round_ms=args.round_ms)
    print(markdown_table(reports, "Time per call", "wallNs", "µs"))
    print()
    for times, title in PARTS.items():
        print(markdown_table(reports, title, times, "µs"))
        print()
    print(markdown_table(reports, "First call on a thread", "firstCallNs", "µs"))
    return 0 if complete else 1


if __name__ == "__main__":
    raise SystemExit(main())
