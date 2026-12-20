from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_hooks import format_ns, problem_of  # noqa: E402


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
