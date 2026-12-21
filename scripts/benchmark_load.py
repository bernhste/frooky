#!/usr/bin/env python3
"""Measure how many events per second frooky records and sends, and how long other threads wait, on Android and iOS devices (docs/develop.md)."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import statistics
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from _benchmark import App, AppHangs, benchmark_parser, device_table, measure, run_as_worker, run_cases
from rich.console import Console

from frooky.runner.feed import Feed
from frooky.runner.messages import create_message_handler
from frooky.runner.output import OutputWriter

# Case of benchmark_hooks.py, threads, calls per second (None: as many as possible).
LOADS: list[tuple[str, int, int | None]] = [
    ("native: hook with an int", 1, 10_000),
    ("native: hook with an int", 1, None),
    ("native: hook with an int", 4, None),
    ("native: hook with an int", 8, None),
    ("native: hook with a string of 1000 bytes", 4, None),
    ("native: hook with an int, nativeStackTrace", 4, None),
    ("java: hook with a string of 16 characters", 1, None),
    ("java: hook with a string of 16 characters", 4, None),
    ("java: hook, javaStackTrace", 1, None),
    ("java: hook, javaStackTrace", 4, None),
    ("native: argFilter drops", 4, None),
    ("native: callerFilter drops", 4, None),
    ("java: argFilter drops, javaStackTrace", 4, None),
    ("java: callerFilter drops", 4, None),
    ("objc: hook with an int", 4, None),
    ("swift: hook with an Int", 4, None),
]
TABLES = {
    "Hooked calls, also filtered ones": ("1,000/s", lambda result: result["calls"] / result["seconds"] / 1000),
    "Recorded events": ("1,000/s", lambda result: (result["calls"] - result["filtered"] - result["dropped"]) / result["seconds"] / 1000),
    "Dropped events": ("%", lambda result: 100 * result["dropped"] / result["calls"]),
    "Wait of a calm thread, median": ("ms", lambda result: statistics.median(result["waitNs"]) / 1e6),
    "Wait of a calm thread, 95th percentile": ("ms", lambda result: result["waitNs"][int(len(result["waitNs"]) * 0.95)] / 1e6),
}
CASE_TIMEOUT = 60
# More than the load and both waits for missing events, so that lost events don't count as a hang.
STRESS_CASE_TIMEOUT = 40
STOP_TIMEOUT = 10
LOAD_MS = 2000
STRESS_LOAD_MS = 5000
STRESS_THREADS = 4
MAX_STRESS_WAIT_MS = 2000
UNLOADS = 5
UNLOAD_AFTER_SECONDS = 0.3
RELOADED = ", hooks reloaded"
UNLOADED = ", frooky stops"
HOST_BATCHES = 100
EVENTS_PER_BATCH = 200


def title_of(name: str, threads: int, calls_per_second: int | None) -> str:
    rate = "" if calls_per_second is None else f", {calls_per_second:,} calls/s"
    return f"{name}, {threads} thread{'s' if threads > 1 else ''}{rate}"


def with_timeout(run: Callable[[], Any], seconds: float) -> Any:
    """A call into an app that hangs may never return, also not after detaching, so it runs on a thread that can be left behind."""
    outcome: dict[str, Any] = {}

    def target() -> None:
        try:
            outcome["result"] = run()
        except Exception as err:
            outcome["error"] = err

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(seconds)
    if thread.is_alive():
        raise AppHangs(f"no result after {seconds:g} s, the app hangs")
    if "error" in outcome:
        raise outcome["error"]
    return outcome["result"]


def restart(app: App) -> None:
    with contextlib.suppress(AppHangs):
        with_timeout(app.stop, STOP_TIMEOUT)
    app.start()


def load_cases(app: App, duration_ms: int) -> Iterator[tuple[str, Callable[[], dict[str, Any]]]]:
    names = app.exports.case_names()
    for name, threads, calls_per_second in LOADS:
        if name in names:
            options = {"threads": threads, "durationMs": duration_ms} | ({} if calls_per_second is None else {"callsPerSecond": calls_per_second})
            index = names.index(name)
            yield title_of(name, threads, calls_per_second), lambda index=index, options=options: app.exports.load(index, options)


def stress_cases(app: App, duration_ms: int) -> Iterator[tuple[str, Callable[[], dict[str, Any]]]]:
    for index, name in enumerate(app.exports.stress_case_names()):
        yield name, lambda index=index: app.exports.stress(index, {"threads": STRESS_THREADS, "durationMs": duration_ms})
        if name.endswith(RELOADED):
            yield name.replace(RELOADED, UNLOADED), lambda index=index: unload_under_load(app, index)


def unload_under_load(app: App, index: int) -> dict[str, Any]:
    """Stop frooky like Ctrl+C does, while the threads of another script call the hooked function."""
    app.exports.start_calls(index, STRESS_THREADS)
    events_per_script = []
    for _ in range(UNLOADS):
        script = app.load_script()
        events: list[int] = []
        script.on("message", lambda message, _, events=events: events.append(payload.count("\n")) if isinstance(payload := message.get("payload"), str) else None)
        script.exports_sync.hook_for_unload(index)
        time.sleep(UNLOAD_AFTER_SECONDS)
        script.exports_sync.prepare_detach()
        script.unload()
        events_per_script.append(sum(events))
    return {**app.exports.stop_calls(), "unloadedEvents": events_per_script}


def run_worker(job: dict[str, Any]) -> dict[str, Any]:
    app = App(job)
    timeout = STRESS_CASE_TIMEOUT if job["stress"] else CASE_TIMEOUT
    cases = (stress_cases if job["stress"] else load_cases)(app, job["round_ms"])
    results = run_cases(app, ((title, lambda run=run: with_timeout(run, timeout)) for title, run in cases), describe_stress if job["stress"] else describe, restart=lambda: restart(app))
    app.stop()
    return {"device": job["title"], "results": results}


def describe(result: dict[str, Any]) -> str:
    if error := result.get("error"):
        return f"{result['name']}: {error}"
    return f"{result['name']}: " + ", ".join(f"{value(result):.3g} {unit}" for unit, value in TABLES.values())


def stress_failure(result: dict[str, Any]) -> str | None:
    if error := result.get("error"):
        return error
    if (wait_ms := result["longestWaitNs"] / 1e6) > MAX_STRESS_WAIT_MS:
        return f"a thread waited {wait_ms:.0f} ms for one call"
    if "unloadedEvents" in result:
        return None if result["calls"] and all(result["unloadedEvents"]) else f"{result['calls']} calls, events before each stop: {result['unloadedEvents']}"
    if result.get("meanwhile") == 0:
        return "no library was loaded"
    expected = result["calls"] * result["eventsPerCall"]
    recorded, dropped = result["recorded"], result["dropped"]
    if not result["calls"]:
        return "the hooked function was never called"
    if recorded > expected:
        return f"{recorded} events of {expected} expected ones"
    if "reloads" in result:
        if not result["reloads"] or not recorded:
            return f"{result['reloads']} reloads and {recorded} events"
    elif recorded + dropped < expected:
        return f"{expected - recorded - dropped} of {expected} events are lost"
    if result["recordedAfterwards"] != result["callsAfterwards"] * result["eventsPerCall"]:
        return f"{result['recordedAfterwards']} events of {result['callsAfterwards']} calls after the load"
    return None


def describe_stress(result: dict[str, Any]) -> str:
    if failure := stress_failure(result):
        return f"FAILED {result['name']}: {failure}"
    if "unloadedEvents" in result:
        return f"passed {result['name']}: {result['calls']} calls, events before each stop: {result['unloadedEvents']}, longest wait {result['longestWaitNs'] / 1e6:.0f} ms"
    meanwhile = f", {result['reloads']} reloads" if "reloads" in result else ""
    meanwhile += f", {result['meanwhile']} libraries loaded" if "meanwhile" in result else ""
    return f"passed {result['name']}: {result['calls']} calls, {result['recorded']} recorded, {result['dropped']} dropped{meanwhile}, longest wait {result['longestWaitNs'] / 1e6:.0f} ms"


def markdown_table(reports: list[dict[str, Any]], title: str) -> str:
    unit, value = TABLES[title]
    return device_table(reports, title, unit, lambda result: "-" if "error" in result else f"{value(result):.3g}")


def event_line(text: str) -> str:
    event = {
        "id": "00000000-0000-4000-8000-000000000000",
        "timestamp": "2026-01-01T00:00:00.000Z",
        "type": "hook-native",
        "module": "libc.so",
        "symbol": "open",
        "address": "0x7000000000",
        "hashCode": "0x1",
        "argsIn": [{"type": "char *", "name": "path", "value": text}, {"type": "int", "name": "flags", "value": 0}],
        "returnValue": {"type": "int", "value": 3},
    }
    return json.dumps(event, separators=(",", ":"))


def host_events_per_second(text: str, print_events: bool = False, **output_options: Any) -> float:
    batch = {"type": "send", "payload": f"{event_line(text)}\n" * EVENTS_PER_BATCH}
    with (
        tempfile.TemporaryDirectory() as directory,
        open(os.devnull, "w", encoding="utf-8") as terminal,
        OutputWriter(Path(directory) / "output.ndjson", **output_options) as output,
    ):
        feed = Feed(Console(file=terminal, width=160, force_terminal=True))
        if print_events:
            feed.start()
        handle = create_message_handler(output, feed, lambda: print_events)
        start = time.perf_counter()
        for _ in range(HOST_BATCHES):
            handle(batch, None)
        seconds = time.perf_counter() - start
        if print_events:
            feed.stop()
    return HOST_BATCHES * EVENTS_PER_BATCH / seconds


def host_table() -> str:
    options: dict[str, dict[str, Any]] = {
        "default": {},
        "`--minimal`": {"minimal": True},
        "`--format json`": {"output_format": "json"},
        "`--print-events`": {"print_events": True},
    }
    lines = ["| Events written by the host | 16 characters (1,000/s) | 1000 characters (1,000/s) |", "| --- | ---: | ---: |"]
    for name, option in options.items():
        rates = [max(host_events_per_second("x" * length, **option) for _ in range(3)) / 1000 for length in (16, 1000)]
        lines.append(f"| {name} | " + " | ".join(f"{rate:.0f}" for rate in rates) + " |")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = benchmark_parser(__doc__, case_example="'4 threads'")
    parser.add_argument("--host-only", action="store_true", help="Only measure how many events the host writes, without a device")
    parser.add_argument("--stress", action="store_true", help="Check that the app survives and no event is lost while hooks are reloaded and on functions that frooky calls itself")
    parser.add_argument("--duration-ms", type=int, help=f"Milliseconds per case (default: {LOAD_MS}, with --stress {STRESS_LOAD_MS})")
    return parser


def main() -> int:
    if run_as_worker(run_worker):
        return 0
    args = build_parser().parse_args()
    if not args.stress:
        print(host_table())
    if args.host_only:
        return 0
    reports, complete = measure(__file__, args, stress=args.stress, round_ms=args.duration_ms or (STRESS_LOAD_MS if args.stress else LOAD_MS))
    if not args.stress:
        for title in TABLES:
            print("\n" + markdown_table(reports, title))
    failures = [f"{report['device']}: {result['name']}: {failure}" for report in reports for result in report["results"] if (failure := stress_failure(result) if args.stress else result.get("error"))]
    if args.stress or failures:
        print(f"\n{len(failures)} of {sum(len(report['results']) for report in reports)} cases failed" + "".join(f"\n- {failure}" for failure in failures))
    return 0 if complete and not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
