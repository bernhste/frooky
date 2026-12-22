from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from frooky.runner import RunnerOptions
from frooky.runner.session_records import check_unique_hook_file_ids, describe_device, describe_target, hook_file_id, session_end, session_start

UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"


def _options(**overrides) -> RunnerOptions:
    return RunnerOptions(**{"hook_paths": [], "output_path": Path("out.ndjson"), **overrides})


class TestHookFileId:
    def test_is_the_id_of_the_metadata(self):
        assert hook_file_id({"metadata": {"id": "crypto-ecb-mode"}, "hookCollections": []}, "rules/ecb.yaml") == "crypto-ecb-mode"

    @pytest.mark.parametrize("config", [{"hookCollections": []}, {"metadata": {"name": "n"}, "hookCollections": []}])
    def test_is_the_name_of_a_file_without_one(self, config):
        assert hook_file_id(config, "rules/ecb.yaml") == "rules/ecb.yaml"


class TestCheckUniqueHookFileIds:
    def test_accepts_files_with_ids_of_their_own(self):
        check_unique_hook_file_ids({Path("/a.yaml"): ("a.yaml", {"metadata": {"id": "x"}}), Path("/b.yaml"): ("b.yaml", {"metadata": {"id": "y"}}), Path("/c.yaml"): ("c.yaml", {})})

    def test_rejects_two_files_with_the_same_id(self):
        with pytest.raises(ValueError, match=r"The hook files a\.yaml and b\.yaml have the same id 'x'"):
            check_unique_hook_file_ids({Path("/a.yaml"): ("a.yaml", {"metadata": {"id": "x"}}), Path("/b.yaml"): ("b.yaml", {"metadata": {"id": "x"}})})

    def test_rejects_an_id_that_is_the_name_of_another_file(self):
        with pytest.raises(ValueError, match=r"the same id 'b\.yaml'"):
            check_unique_hook_file_ids({Path("/a.yaml"): ("a.yaml", {"metadata": {"id": "b.yaml"}}), Path("/b.yaml"): ("b.yaml", {})})


class TestSessionStart:
    def test_names_the_versions_the_device_the_target_and_each_hook_file(self, tmp_path, monkeypatch):
        monkeypatch.setattr("frooky.runner.session_records.frooky_version", "1.2.3")
        monkeypatch.setattr("frooky.runner.session_records.agent_frida_version", lambda: "17.0.2")
        monkeypatch.setattr("frooky.runner.session_records.frida.__version__", "17.0.1")
        with_metadata = tmp_path / "ecb.yaml"
        with_metadata.write_text("metadata: { id: crypto-ecb-mode }\nhookCollections: []\n")
        without = tmp_path / "plain.yaml"
        without.write_text("hookCollections: []\n")
        metadata = {"id": "crypto-ecb-mode", "severity": "high", "tags": ["CWE-327"], "custom": {"cwe": 327}}
        hook_files = {with_metadata: ("rules/ecb.yaml", {"metadata": metadata, "hookCollections": []}), without: ("plain.yaml", {"hookCollections": []})}

        line = session_start(_options(runtime="v8"), hook_files, {"name": "Pixel 9", "platform": "Android"}, {"identifier": "com.example.shop", "pid": 7, "spawned": True}, "17.0.0")

        assert "\n" not in line
        record = json.loads(line)
        assert re.fullmatch(UUID, record.pop("id"))
        assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", record.pop("timestamp"))
        assert record == {
            "type": "session-start",
            "frooky": "1.2.3",
            "frida": {"host": "17.0.1", "device": "17.0.0", "agent": "17.0.2"},
            "runtime": "v8",
            "device": {"name": "Pixel 9", "platform": "Android"},
            "target": {"identifier": "com.example.shop", "pid": 7, "spawned": True},
            "hookFiles": [
                {"id": "crypto-ecb-mode", "path": "rules/ecb.yaml", "sha256": hashlib.sha256(with_metadata.read_bytes()).hexdigest(), "metadata": metadata},
                {"id": "plain.yaml", "path": "plain.yaml", "sha256": hashlib.sha256(without.read_bytes()).hexdigest()},
            ],
        }

    def test_of_a_run_that_reached_no_device_has_neither_device_nor_target(self, tmp_path):
        record = json.loads(session_start(_options(), {tmp_path / "gone.yaml": ("gone.yaml", {"hookCollections": []})}))

        assert record["runtime"] == "qjs"
        assert record["frida"]["device"] == "unknown"
        assert "device" not in record and "target" not in record
        assert record["hookFiles"] == [{"id": "gone.yaml", "path": "gone.yaml"}]

    def test_keeps_text_that_utf8_cannot_encode(self, tmp_path):
        line = session_start(_options(), {tmp_path / "a.yaml": ("a.yaml", {"metadata": {"name": "\ud83d"}})})

        line.encode("utf-8")
        assert json.loads(line)["hookFiles"][0]["metadata"] == {"name": "\ud83d"}


class TestDescribeDevice:
    def test_has_the_version_and_the_architecture_of_the_device(self):
        device = MagicMock()
        device.name = "Pixel 9"
        device.query_system_parameters.return_value = {"os": {"id": "android", "version": "15"}, "arch": "arm64"}

        assert describe_device(device, "android") == {"name": "Pixel 9", "platform": "Android", "os": "15", "arch": "arm64"}

    def test_has_no_version_of_the_mac_for_an_app_in_the_ios_simulator(self):
        device = MagicMock()
        device.name = "Local System"
        device.query_system_parameters.return_value = {"os": {"id": "macos", "version": "26.1"}, "arch": "arm64"}

        assert describe_device(device, "ios") == {"name": "Local System", "platform": "iOS", "arch": "arm64"}

    def test_of_a_device_that_does_not_answer(self):
        device = MagicMock()
        device.name = "Pixel 9"
        device.query_system_parameters.side_effect = RuntimeError("timeout")

        assert describe_device(device, "android") == {"name": "Pixel 9", "platform": "Android"}


class TestDescribeTarget:
    def test_of_a_spawned_app_has_its_version(self):
        device = MagicMock()
        app = MagicMock(identifier="com.example.shop", pid=7, parameters={"version": "2.4", "build": "118"})
        app.name = "Shop"
        device.enumerate_applications.return_value = [app]

        target = describe_target(device, _options(spawn="com.example.shop"), 7, spawned=True)

        assert target == {"identifier": "com.example.shop", "name": "Shop", "pid": 7, "spawned": True, "version": "2.4", "build": "118"}
        device.enumerate_applications.assert_called_once_with(identifiers=["com.example.shop"], scope="metadata")

    def test_of_a_process_id_finds_the_app_that_runs_as_it(self):
        device = MagicMock()
        running = MagicMock(identifier="com.example.shop", pid=7)
        app = MagicMock(identifier="com.example.shop", pid=7, parameters={"version": "2.4"})
        app.name = "Shop"
        device.enumerate_applications.side_effect = lambda **options: [app] if options else [MagicMock(identifier="other", pid=3), running]

        assert describe_target(device, _options(attach_pid=7), 7, spawned=False) == {"identifier": "com.example.shop", "name": "Shop", "pid": 7, "spawned": False, "version": "2.4"}

    def test_keeps_what_the_options_say_when_the_device_does_not_list_the_app(self):
        device = MagicMock()
        device.enumerate_applications.side_effect = RuntimeError("not supported")

        assert describe_target(device, _options(attach_name="Shop"), 7, spawned=False) == {"name": "Shop", "pid": 7, "spawned": False}
        assert describe_target(device, _options(attach_identifier="com.example.shop"), None, spawned=False) == {"identifier": "com.example.shop", "spawned": False}


class TestSessionEnd:
    def test_has_the_reason_the_duration_and_the_hooks(self):
        hooks = [{"hookFile": "crypto-ecb-mode", "kind": "java", "javaClass": "javax.crypto.Cipher", "method": "getInstance", "state": "hooked", "recorded": 2, "filtered": 1}]

        record = json.loads(session_end("user-interrupt", None, 111.4996, hooks))

        assert re.fullmatch(UUID, record.pop("id"))
        assert record.pop("timestamp").endswith("Z")
        assert record == {"type": "session-end", "reason": "user-interrupt", "duration": 111.5, "hooks": hooks}

    def test_has_the_message_of_an_error(self):
        record = json.loads(session_end("error", "unable to find process with pid 7", None, None))

        assert (record["reason"], record["message"]) == ("error", "unable to find process with pid 7")
        assert "duration" not in record and "hooks" not in record

    @pytest.mark.parametrize("summary", [None, "text", {"hookFile": "a"}, MagicMock()])
    def test_has_no_hooks_when_the_agent_gave_no_list(self, summary):
        assert "hooks" not in json.loads(session_end("process-terminated", None, 1.0, summary))

    def test_leaves_out_rows_of_the_agent_that_are_no_objects(self):
        assert json.loads(session_end("user-interrupt", None, 1.0, [{"state": "hooked"}, "x", None]))["hooks"] == [{"state": "hooked"}]
