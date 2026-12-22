import textwrap

import pytest

TARGET_APP = "value-passing-java"
MASTG_CLASS = "org.owasp.mastestapp.MastgTest"
WELCOME = "Welcome the first OWASP MASCon 📱❤️"


def _hook_file(tmp_path, name, metadata, hook):
    path = tmp_path / name
    path.write_text(f"{metadata}hookCollections:\n  - javaClass: {MASTG_CLASS}\n    hooks:\n{textwrap.indent(textwrap.dedent(hook), '      ')}", encoding="utf8")
    return path


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestOutputRecords:
    def test_output_names_the_session_the_hooks_and_the_hook_files_of_each_call(self, tmp_path, run_frooky, find_matched_events, output_records):
        """Several hook files on one method: a call they record in the same way is one record that lists them, and the
        output starts with the hook files and their metadata and ends with the calls of each hook."""
        receive_string = """\
            - method: receiveString
              params:
                - [java.lang.String, arg]
        """
        filtered = """\
            - method: receiveString
              params:
                - [java.lang.String, arg, { argFilter: { startsWith: never } }]
            - method: noSuchMethod
        """
        with_id = "metadata:\n  id: rule-a\n  severity: high\n  tags: [CWE-327]\n  custom:\n    cwe: 327\n"
        hook_files = [
            _hook_file(tmp_path, "a.yaml", with_id, receive_string),
            _hook_file(tmp_path, "b.yaml", "", receive_string),
            _hook_file(tmp_path, "c.yaml", "metadata:\n  id: rule-c\n", filtered),
        ]
        without_id = str(hook_files[1])

        run_frooky(hook_files, TARGET_APP)

        calls = find_matched_events({"javaClass": MASTG_CLASS, "method": "receiveString"})
        assert [(call["type"], call["kind"], sorted(call["hookFiles"]), call["argsIn"][0]["value"]) for call in calls] == [("call", "java", sorted(["rule-a", without_id]), WELCOME)]

        records = output_records()
        start, end = records[0], records[-1]
        assert (start["type"], end["type"], end["reason"]) == ("session-start", "session-end", "user-interrupt")
        assert start["device"]["platform"] == "Android"
        assert start["target"]["pid"] > 0
        assert [(hook_file["id"], hook_file["path"], hook_file.get("metadata")) for hook_file in start["hookFiles"]] == [
            ("rule-a", str(hook_files[0]), {"id": "rule-a", "severity": "high", "tags": ["CWE-327"], "custom": {"cwe": 327}}),
            (without_id, without_id, None),
            ("rule-c", str(hook_files[2]), {"id": "rule-c"}),
        ]
        assert all(len(hook_file["sha256"]) == 64 for hook_file in start["hookFiles"])

        states = sorted((record["hookFile"], record["method"], record["state"]) for record in records if record["type"] == "hook")
        assert states == sorted([("rule-a", "receiveString", "hooked"), (without_id, "receiveString", "hooked"), ("rule-c", "receiveString", "hooked"), ("rule-c", "noSuchMethod", "notFound")])
        hooked = next(record for record in records if record["type"] == "hook" and record["hookFile"] == "rule-a")
        assert (hooked["kind"], hooked["javaClass"], hooked["params"]) == ("java", MASTG_CLASS, ["java.lang.String"])

        summary = sorted((row["hookFile"], row["method"], row["state"], row["recorded"], row["filtered"]) for row in end["hooks"])
        assert summary == sorted(
            [
                ("rule-a", "receiveString", "hooked", 1, 0),
                (without_id, "receiveString", "hooked", 1, 0),
                ("rule-c", "receiveString", "hooked", 0, 1),
                ("rule-c", "noSuchMethod", "notFound", 0, 0),
            ]
        )
        assert end["duration"] > 0

    def test_minimal_output_has_only_the_calls(self, run_frooky, output_records):
        hook_file = f"metadata:\n  id: rule-a\nhookCollections:\n  - javaClass: {MASTG_CLASS}\n    hooks:\n      - method: receiveString\n"

        run_frooky(hook_file, TARGET_APP, frooky_args=["--minimal"])

        assert output_records() == [{"javaClass": MASTG_CLASS, "method": "receiveString", "argsIn": [{"value": WELCOME}], "returnValue": {"value": WELCOME}}]
