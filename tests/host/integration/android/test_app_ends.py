from __future__ import annotations

import json
import signal

import pytest

TARGET_APP = "value_passing_java.frooky.target.app"

HOOKS = """\
hookCollections:
  - module: libc.so
    hooks:
      - symbol: atoi
        params:
          - ["const char *", text]
        returns: int
"""

CALL_ATOI = """\
const atoi = new NativeFunction(Process.getModuleByName("libc.so").getExportByName("atoi"), "int", ["pointer"]);
const text = Memory.allocUtf8String("42");
setInterval(() => { for (let i = 0; i < 50; i++) atoi(text); }, 5);
"""


@pytest.fixture(params=["android"])
def platform(request):
    return request.param


@pytest.mark.parametrize("end_signal", [signal.SIGKILL, signal.SIGABRT], ids=lambda end_signal: end_signal.name)
def test_app_ends_while_events_stream(end_signal, tmp_path, start_android_app, adb, run_frooky_until_app_ends, output_file_path):
    pid = start_android_app(TARGET_APP)
    (tmp_path / "hooks.yaml").write_text(HOOKS, encoding="utf-8")
    (tmp_path / "call_atoi.js").write_text(CALL_ATOI, encoding="utf-8")

    output, code = run_frooky_until_app_ends(
        ["-p", str(pid), "-l", str(tmp_path / "call_atoi.js"), str(tmp_path / "hooks.yaml")],
        lambda: adb("shell", f"su 0 kill -{end_signal.value} {pid} || kill -{end_signal.value} {pid}"),
    )

    assert code == 1, output
    records = [json.loads(line) for line in output_file_path.read_text(encoding="utf-8").splitlines()]
    events = [record for record in records if record["type"] == "call"]
    assert len(events) >= 1000
    assert {event["symbol"] for event in events} == {"atoi"}
    assert (records[0]["type"], records[-1]["type"], records[-1]["reason"]) == ("session-start", "session-end", "process-terminated")
    assert "hooks" not in records[-1]
