from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_lib import install as benchmark_install
from benchmark_lib.install import STEPS, describe, measure_steps


def measure(monkeypatch, failing: str = "") -> dict[str, dict]:
    runs = []

    def install(job, kind):
        runs.append(kind)
        return {"stepsNs": dict.fromkeys(STEPS, len(runs) * 1e6), "hooks": 3}

    def run_cases(app, cases, describe, restart):
        return [{"name": name, "error": "the app ended"} if name == failing and len(runs) < 2 else {**run(), "name": name} for name, run in cases]

    monkeypatch.setattr(benchmark_install, "install_in_steps", install)
    monkeypatch.setattr(benchmark_install, "run_cases", run_cases)
    app = SimpleNamespace(job={"device": {"platform": "android"}, "rounds": 2, "title": "emulator"})
    return {result["name"]: result for result in measure_steps(app)}  # pyright: ignore[reportArgumentType]


def test_the_steps_of_each_kind_are_measured_in_every_round(monkeypatch):
    results = measure(monkeypatch)
    assert results["native in steps"] == {"name": "native in steps", "hooks": 3, "stepsNs": {step: [1e6, 3e6] for step in STEPS}}
    assert results["java in steps"]["stepsNs"]["install"] == [2e6, 4e6]
    assert describe(results["native in steps"]).endswith("install 2 ms for 3 hooks")


def test_a_failed_run_is_an_error(monkeypatch):
    results = measure(monkeypatch, failing="native in steps")
    assert results["native in steps"]["error"] == "the app ended"
    assert "error" not in results["java in steps"]
