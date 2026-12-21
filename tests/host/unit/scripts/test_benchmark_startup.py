from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_startup import displayed_ms, markdown_table  # noqa: E402

LINE = "12-21 09:51:49.652   602   622 I ActivityTaskManager: Displayed {}/org.owasp.mastestapp.MainActivity for user 0: +{}"


@pytest.mark.parametrize(("time", "ms"), [("540ms", 540), ("1s524ms", 1524), ("2s7ms", 2007)])
def test_displayed_ms(time, ms):
    log = "\n".join([LINE.format("other.app", "99ms"), LINE.format("my.app", time)])
    assert displayed_ms(log, "my.app") == ms


def test_displayed_ms_without_a_first_screen():
    assert displayed_ms(LINE.format("other.app", "99ms"), "my.app") is None


def test_markdown_table_leaves_out_cases_and_devices_without_the_measurement():
    android = {"device": "emulator", "results": [{"name": "Without frooky", "memoryMb": [80]}, {"name": "1 method", "memoryMb": [100, 104, 102], "attachReadyMs": [500]}]}
    ios = {"device": "iphone", "results": [{"name": "1 method", "attachReadyMs": [700]}, {"name": "2 methods", "error": "ended"}]}

    assert markdown_table([android, ios], "memoryMb").splitlines()[2:] == ["| Without frooky | 80 |", "| 1 method | 102 |"]
    assert markdown_table([android, ios], "attachReadyMs").splitlines()[2:] == ["| 1 method | 500 | 700 |"]
