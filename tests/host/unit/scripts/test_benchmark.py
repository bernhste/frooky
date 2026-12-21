from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from _benchmark import App, measure_devices, run_cases  # noqa: E402
from _device import Device  # noqa: E402


def test_the_output_file_has_each_device_as_soon_as_it_is_done(tmp_path):
    output = tmp_path / "output.json"
    devices = [Device(id=name, platform="android", kind="emulator", frida_mode="server") for name in ("a", "b", "c")]
    written = []

    def run(device: Device) -> dict | None:
        written.append(json.loads(output.read_text()) if output.exists() else [])
        return None if device.id == "b" else {"device": device.id}

    reports = measure_devices(devices, run, output, first_reports=[{"device": "host"}])

    assert reports == [{"device": "a"}, {"device": "c"}]
    assert written == [[], [{"device": "host"}, {"device": "a"}], [{"device": "host"}, {"device": "a"}]]
    assert json.loads(output.read_text()) == [{"device": "host"}, *reports]


def test_only_the_documented_cases_run():
    app = App.__new__(App)
    app.job = {"pattern": None, "documented": True, "title": "a"}
    results = run_cases(app, [("native: hook with an int", dict), ("native: only for developers", dict)], lambda result: result["name"])
    assert results == [{"name": "native: hook with an int"}]
