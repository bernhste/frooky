from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_load import stress_failure  # noqa: E402

PASSED = {"name": "native", "calls": 100, "eventsPerCall": 2, "recorded": 150, "dropped": 50, "longestWaitNs": 1e6, "callsAfterwards": 10, "recordedAfterwards": 20}


@pytest.mark.parametrize(
    "changes",
    [{}, {"dropped": 80}, {"reloads": 5, "dropped": 0}, {"eventsPerCall": 0, "recorded": 0, "recordedAfterwards": 0}],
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
        ({"longestWaitNs": 3e9}, "waited 3000 ms"),
    ],
)
def test_stress_fails(changes, failure):
    assert failure in stress_failure(PASSED | changes)
