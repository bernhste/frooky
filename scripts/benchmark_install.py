#!/usr/bin/env python3
"""Measure how long frooky takes to install hooks, per hook kind and pattern, on Android and iOS devices (docs/develop.md)."""

from __future__ import annotations

import argparse
import statistics
import sys
from pathlib import Path
from typing import Any

from _benchmark import App, Case, benchmark_parser, measure, run_as_worker, run_cases
from benchmark_hooks import format_ns, markdown_table

TABLES = {
    "totalNs": "Until all hooks are installed",
    "installNs": "Of this, installing them",
    "longestWaitNs": "Longest wait of another thread",
}
ROUND_TIMEOUT = 60
KINDS = {"android": ("native", "java"), "ios": ("native", "objc", "swift")}
STEPS = {"setup": "setup", "types": "find libraries or classes", "members": "find functions or methods", "decoders": "plan the decoding", "install": "install"}


def install_once(app: App, index: int) -> dict[str, Any]:
    script = app.session.create_script(Path(app.job["bundle"]).read_text(encoding="utf-8"), runtime=app.job["runtime"])
    script.load()
    exports = script.exports_sync
    if app.job["without_cmodule"]:
        exports.disable_c_module()
    with app.detached_after(ROUND_TIMEOUT):
        try:
            return exports.install(index)
        finally:
            exports.detach()
            script.unload()


def lookup_size(app: App, index: int) -> dict[str, int]:
    script = app.load_script()
    with app.detached_after(ROUND_TIMEOUT):
        try:
            return script.exports_sync.lookup_size(index)
        finally:
            script.unload()


def run_case(app: App, index: int) -> dict[str, Any]:
    rounds = [install_once(app, index) for _ in range(app.job["rounds"])]
    # Last, as it fills the caches of the system.
    return {"hooks": rounds[0]["hooks"], **{times: [result[times] for result in rounds] for times in TABLES}, "lookup": lookup_size(app, index)}


def install_in_steps(job: dict[str, Any], kind: str) -> dict[str, Any]:
    """In an app that was just started, so that no run finds what an earlier one left in a cache."""
    app = App(job)
    try:
        with app.detached_after(ROUND_TIMEOUT):
            return app.exports.install_in_steps(kind)
    finally:
        app.stop()


def merge_steps(rounds: list[dict[str, Any]]) -> dict[str, Any]:
    if failed := next((result for result in rounds if "error" in result), None):
        return failed
    return {"name": rounds[-1]["name"], "hooks": rounds[-1]["hooks"], "stepsNs": {step: [result["stepsNs"][step] for result in rounds] for step in STEPS}}


def measure_steps(app: App) -> list[dict[str, Any]]:
    cases: list[Case] = [(f"{kind} in steps", lambda kind=kind: install_in_steps(app.job, kind)) for kind in KINDS[app.job["device"]["platform"]]]
    rounds = [run_cases(app, cases, None, restart=lambda: None) for _ in range(app.job["rounds"])]
    results = [merge_steps(list(results_of_case)) for results_of_case in zip(*rounds, strict=True)]
    for result in results:
        print(f"{app.job['title']}: {describe(result)}", file=sys.stderr, flush=True)
    return results


def run_worker(job: dict[str, Any]) -> dict[str, Any]:
    app = App(job)
    cases = [(name, lambda index=index: run_case(app, index)) for index, name in enumerate(app.exports.case_names())]
    results = run_cases(app, cases, describe)
    app.stop()
    results += measure_steps(app)
    return {"device": job["title"], "results": results}


def describe(result: dict[str, Any]) -> str:
    if error := result.get("error"):
        return f"{result['name']}: {error}"
    if steps := result.get("stepsNs"):
        times = ", ".join(f"{STEPS[step]} {format_ns(statistics.median(values))}" for step, values in steps.items())
        return f"{result['name']}: {times} for {result['hooks']} hooks"
    times = ", ".join(format_ns(statistics.median(result[name])) for name in TABLES)
    return f"{result['name']}: {times} for {result['hooks']} hooked methods or functions"


def build_parser() -> argparse.ArgumentParser:
    parser = benchmark_parser(__doc__, case_example="java")
    parser.add_argument("--documented", action="store_true", help="Only run the cases of docs/performance.md")
    parser.add_argument("--rounds", type=int, default=3, help="Measurements per case, of which the median is shown (default: 3)")
    return parser


def main() -> int:
    if run_as_worker(run_worker):
        return 0
    args = build_parser().parse_args()
    reports, complete = measure(__file__, args, "install-{platform}", rounds=args.rounds)
    print("\n\n".join(markdown_table(reports, title, times, "ms") for times, title in TABLES.items()))
    return 0 if complete else 1


if __name__ == "__main__":
    raise SystemExit(main())
