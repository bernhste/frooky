from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_lib import hooks as benchmark_hooks
from benchmark_lib.hooks import cases_in_turns, format_ns, markdown_table, problem_of, run_in_turns


@pytest.mark.parametrize(("ns", "text"), [(185.4, "185 ns"), (7980, "7.98 µs"), (2_900_000, "2.9 ms")])
def test_format_ns(ns, text):
    assert format_ns(ns) == text


@pytest.mark.parametrize(
    ("calls", "recorded", "dropped", "reliable"),
    [("recorded", 10, 0, True), ("recorded", 9, 0, False), ("dropped", 0, 10, True), ("dropped", 1, 9, False)],
)
def test_problem_of_reports_calls_the_hook_missed(calls, recorded, dropped, reliable):
    result = {"calls": calls, "count": 10, "recorded": recorded, "dropped": dropped}
    assert (problem_of(result) is None) == reliable


@pytest.mark.parametrize(("name", "frames", "reliable"), [("native: 16 frames", 16, True), ("native: 16 frames", 13, False), ("objc: 16 frames", 3, True), ("objc: 5 frames", 0, False)])
def test_problem_of_reports_a_short_stack(name, frames, reliable):
    assert (problem_of({"name": name, "frames": frames, "stackTraceNs": [1]}) is None) == reliable


def test_markdown_table_states_the_unit_in_the_header_only():
    report = {"device": "emulator (API 36)", "results": [{"name": "java", "installNs": [1_500_000, 2_500_000, 1_500_000]}, {"name": "swift", "error": "no hook"}]}

    assert markdown_table([report], "Install", "installNs", "ms").splitlines() == [
        "| Install | emulator (API 36) (ms) |",
        "| --- | ---: |",
        "| java | 1.5 |",
        "| swift | - |",
    ]


@pytest.mark.parametrize(("device", "first"), [({"platform": "android", "kind": "emulator"}, "Frida alone"), ({"platform": "ios", "kind": "simulator"}, "Frida alone"), ({"platform": "ios", "kind": "device"}, "simple hook")])
def test_the_rows_of_a_chart_take_turns_unless_a_hook_would_change_them(device, first):
    names = ["java: hook", *(f"{kind} end to end: {step}" for kind in ("java", "native") for step in ("not hooked", "Frida alone", "simple hook"))]
    turns = cases_in_turns(names, device)
    assert list(turns) == ["java", "native"]
    assert turns["java"][0] == f"java end to end: {first}" and turns["java"][-1] == "java end to end: simple hook"


def test_the_cases_run_once_per_round(monkeypatch, capsys):
    order = []

    def run_cases(_, cases, describe):
        return [{**run(), "name": name} for name, run in cases]

    def case(name, fails_in_round=None):
        def run():
            order.append(name)
            number = order.count(name)
            return {"error": "the app ended"} if number == fails_in_round else {"calls": "recorded", "count": 10, "recorded": 10, "dropped": 0, "wallNs": [99, number], "cpuNs": [99, number], "firstCallNs": [99, number]}

        return name, run

    monkeypatch.setattr(benchmark_hooks, "run_cases", run_cases)
    app: Any = SimpleNamespace(job={"title": "emulator"})
    first, failed = run_in_turns(app, [case("a"), case("b", fails_in_round=2)], 3)
    assert order == ["a", "b", "a", "b", "a"]
    assert (first["wallNs"], first["count"], problem_of(first)) == ([1, 2, 3], 30, None)
    assert failed == {"name": "b", "error": "the app ended"}
    assert "UNRELIABLE" not in capsys.readouterr().err
