from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_hooks import format_ns, markdown_table, problem_of  # noqa: E402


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
