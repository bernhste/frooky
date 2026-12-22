#!/usr/bin/env python3
"""Measure how many events per second frooky records, sends and writes to its output file, on Android and iOS devices (docs/develop.md)."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import statistics
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from _benchmark import App, AppHangs, benchmark_parser, device_table, measure, run_as_worker, run_cases, write_reports
from rich.console import Console

from frooky.runner.feed import Feed
from frooky.runner.messages import create_message_handler
from frooky.runner.output import OutputWriter

# Case of benchmark_hooks.py and the number of threads that call the hook as often as they can. Native hooks take the least
# time per call, so they give the most events.
LOADS = [("native: hook with an int", 1), ("native: hook with a string of 1000 bytes", 1), ("native: hook with an int", 4)]
CASE_TIMEOUT = 90
# For the events that are still in the queue of the app or on their way when the load ends.
ARRIVAL_TIMEOUT = 30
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


def rate(result: dict[str, Any], amount: str) -> float:
    """Of the events or bytes that arrived, per second."""
    return statistics.median(run[amount] / run["seconds"] for run in result["runs"])


TABLES = {"Recorded events": ("1,000/s", "events", 1e3), "Written to the output file": ("MB/s", "bytes", 1e6), "Dropped events": ("events", "dropped", 1)}


def value_of(result: dict[str, Any], title: str) -> str:
    _, amount, scale = TABLES[title]
    return str(sum(run["dropped"] for run in result["runs"])) if amount == "dropped" else f"{rate(result, amount) / scale:.3g}"


def title_of(name: str, threads: int) -> str:
    return f"{name}, {threads} thread{'s' if threads > 1 else ''}"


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


class Receiver:
    """Writes the events to a file as frooky does, and counts what arrives between the first and the last batch."""

    def __init__(self, output: OutputWriter):
        self.handle = create_message_handler(output, Feed(Console(file=io.StringIO())), lambda: False)
        self.times: list[float] = []
        self.events: list[int] = []

    def __call__(self, message: Any, data: bytes | None) -> None:
        self.handle(message, data)
        if isinstance(payload := message.get("payload"), str):
            self.events.append(payload.count("\n"))
            self.times.append(time.perf_counter())

    def wait_for(self, events: int) -> None:
        deadline = time.monotonic() + ARRIVAL_TIMEOUT
        while sum(self.events) < events and time.monotonic() < deadline:
            time.sleep(0.05)


def load_once(app: App, index: int, options: dict[str, int]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as directory:
        file = Path(directory) / "output.ndjson"
        with OutputWriter(file) as output:
            receiver = Receiver(output)
            app.script.on("message", receiver)
            try:
                result = app.exports.load(index, options)
                receiver.wait_for(result["calls"] - result["dropped"])
            finally:
                app.script.off("message", receiver)
        events, seconds = sum(receiver.events[1:]), receiver.times[-1] - receiver.times[0]
        size = file.stat().st_size * events / sum(receiver.events)
    lost = result["calls"] - result["dropped"] - sum(receiver.events)
    return {**result, "events": events, "bytes": round(size), "seconds": seconds, "lost": lost}


def load_cases(app: App, duration_ms: int) -> Iterator[tuple[str, Callable[[], dict[str, Any]]]]:
    names = app.exports.case_names()

    def load_repeatedly(index: int, options: dict[str, int]) -> dict[str, Any]:
        runs = [with_timeout(lambda: load_once(app, index, options), CASE_TIMEOUT) for _ in range(app.job["rounds"])]
        return {"runs": runs} | ({"error": f"{lost} events are lost"} if (lost := sum(abs(run["lost"]) for run in runs)) else {})

    for name, threads in LOADS:
        options = {"threads": threads, "durationMs": duration_ms}
        index = names.index(name)
        yield title_of(name, threads), lambda index=index, options=options: load_repeatedly(index, options)


def stress_cases(app: App, duration_ms: int) -> Iterator[tuple[str, Callable[[], dict[str, Any]]]]:
    for index, name in enumerate(app.exports.stress_case_names()):
        yield name, lambda index=index: with_timeout(lambda: app.exports.stress(index, {"threads": STRESS_THREADS, "durationMs": duration_ms}), STRESS_CASE_TIMEOUT)
        if name.endswith(RELOADED):
            yield name.replace(RELOADED, UNLOADED), lambda index=index: with_timeout(lambda: unload_under_load(app, index), STRESS_CASE_TIMEOUT)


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
    cases = (stress_cases if job["stress"] else load_cases)(app, job["round_ms"])
    results = run_cases(app, cases, describe_stress if job["stress"] else describe, restart=lambda: restart(app))
    app.stop()
    return {"device": job["title"], "results": results}


def describe(result: dict[str, Any]) -> str:
    if error := result.get("error"):
        return f"{result['name']}: {error}"
    return f"{result['name']}: {value_of(result, 'Recorded events')},000 events/s, {value_of(result, 'Written to the output file')} MB/s, {value_of(result, 'Dropped events')} events dropped"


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
    return device_table(reports, title, TABLES[title][0], lambda result: "-" if "error" in result else value_of(result, title))


def event_line(text: str) -> str:
    event = {
        "id": "00000000-0000-4000-8000-000000000000",
        "timestamp": "2026-01-01T00:00:00.000Z",
        "type": "call",
        "kind": "native",
        "hookFiles": ["hooks.yaml"],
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


def measure_host() -> dict[str, Any]:
    """The fastest of 3 runs for each output option, with events of 16 and of 1000 characters."""
    options: dict[str, dict[str, Any]] = {
        "default": {},
        "`--minimal`": {"minimal": True},
        "`--format json`": {"output_format": "json"},
        "`--print-events`": {"print_events": True},
    }
    results = [{"name": name, "eventsPerSecond": [max(host_events_per_second("x" * length, **option) for _ in range(3)) for length in (16, 1000)]} for name, option in options.items()]
    return {"device": "host", "results": results}


def host_table(report: dict[str, Any]) -> str:
    lines = ["| Events written by the host | 16 characters (1,000/s) | 1000 characters (1,000/s) |", "| --- | ---: | ---: |"]
    lines += [f"| {result['name']} | " + " | ".join(f"{rate / 1000:.0f}" for rate in result["eventsPerSecond"]) + " |" for result in report["results"]]
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = benchmark_parser(__doc__, case_example="'4 threads'")
    parser.add_argument("--host-only", action="store_true", help="Only measure how many events the host writes, without a device")
    parser.add_argument("--stress", action="store_true", help="Check that the app survives and no event is lost while hooks are reloaded and on functions that frooky calls itself")
    parser.add_argument("--rounds", type=int, default=1, help="Runs per case, of which the median is shown (default: 1; --stress always runs a case once)")
    parser.add_argument("--duration-ms", type=int, help=f"Milliseconds per case (default: {LOAD_MS}, with --stress {STRESS_LOAD_MS})")
    return parser


def main() -> int:
    if run_as_worker(run_worker):
        return 0
    args = build_parser().parse_args()
    host = [] if args.stress else [measure_host()]
    for report in host:
        print(host_table(report))
    if args.host_only:
        write_reports(args.output, host)
        return 0
    reports, complete = measure(__file__, args, first_reports=host, stress=args.stress, rounds=args.rounds, round_ms=args.duration_ms or (STRESS_LOAD_MS if args.stress else LOAD_MS))
    if not args.stress:
        for title in TABLES:
            print("\n" + markdown_table(reports, title))
    failures = [f"{report['device']}: {result['name']}: {failure}" for report in reports for result in report["results"] if (failure := stress_failure(result) if args.stress else result.get("error"))]
    if args.stress or failures:
        print(f"\n{len(failures)} of {sum(len(report['results']) for report in reports)} cases failed" + "".join(f"\n- {failure}" for failure in failures))
    return 0 if complete and not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
