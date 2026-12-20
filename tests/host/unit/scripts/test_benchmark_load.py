from __future__ import annotations

import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_load import AppHangs, stress_failure, with_timeout  # noqa: E402

PASSED = {"name": "native", "calls": 100, "eventsPerCall": 2, "recorded": 150, "dropped": 50, "longestWaitNs": 1e6, "callsAfterwards": 10, "recordedAfterwards": 20}


@pytest.mark.parametrize(
    "changes",
    [{}, {"dropped": 80}, {"reloads": 5, "dropped": 0}, {"eventsPerCall": 0, "recorded": 0, "recordedAfterwards": 0}, {"meanwhile": 3}, {"unloadedEvents": [7, 9]}],
)
def test_stress_passes(changes):
    assert stress_failure(PASSED | changes) is None


@pytest.mark.parametrize(
    ("changes", "failure"),
    [
        ({"error": "the app ended"}, "the app ended"),
        ({"calls": 0}, "never called"),
        ({"dropped": 49}, "1 of 200 events are lost"),
        ({"recorded": 201}, "201 events of 200"),
        ({"reloads": 0}, "0 reloads"),
        ({"reloads": 5, "recorded": 0}, "5 reloads and 0 events"),
        ({"recordedAfterwards": 19}, "after the load"),
        ({"meanwhile": 0}, "never loaded"),
        ({"unloadedEvents": [7, 0]}, "[7, 0]"),
        ({"longestWaitNs": 3e9}, "waited 3000 ms"),
    ],
)
def test_stress_fails(changes, failure):
    assert failure in stress_failure(PASSED | changes)


def test_with_timeout_returns_the_result_or_raises_the_error():
    assert with_timeout(lambda: 1, 5) == 1
    with pytest.raises(ZeroDivisionError):
        with_timeout(lambda: 1 / 0, 5)


def test_with_timeout_leaves_a_call_that_never_returns():
    with pytest.raises(AppHangs, match="no result after 0.01 s"):
        with_timeout(threading.Event().wait, 0.01)
