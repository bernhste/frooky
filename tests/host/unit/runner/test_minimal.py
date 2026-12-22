import json

import pytest

from frooky.runner.minimal import minimal_event, minimize_ndjson
from frooky.runner.output import OutputWriter

COMMON = {"id": "1", "timestamp": "2026-12-18T00:00:00.000Z", "hashCode": "c437358"}


class TestMinimalEvent:
    def test_java_event(self):
        event = {
            **COMMON,
            "type": "call",
            "kind": "java",
            "javaClass": "a.B",
            "declaringClass": "a.Base",
            "method": "run",
            "methodType": "instance",
            "argsIn": [{"type": "int", "name": "count", "value": 1}, {"type": "boolean", "value": False}],
            "returnValue": {"type": "java.lang.String", "value": "done"},
            "stackTrace": {"javaStackTrace": ["a.B.run (B.kt:1)"]},
        }

        assert minimal_event(event) == {
            "javaClass": "a.B",
            "method": "run",
            "argsIn": [{"name": "count", "value": 1}, {"value": False}],
            "returnValue": {"value": "done"},
            "stackTrace": {"javaStackTrace": ["a.B.run (B.kt:1)"]},
        }

    @pytest.mark.parametrize("function", [{"symbol": "open"}, {"offset": "0x1a2b4"}])
    def test_native_event(self, function):
        event = {**COMMON, "type": "call", "kind": "native", "module": "libc.so", **function, "address": "0x7f", "argsOut": [{"type": "int *", "name": "n", "value": 2}]}

        assert minimal_event(event) == {"module": "libc.so", **function, "argsOut": [{"name": "n", "value": 2}]}

    def test_objc_event(self):
        event = {**COMMON, "type": "call", "kind": "objc", "objcClass": "NSUserDefaults", "method": "synchronize", "methodType": "instance"}

        assert minimal_event(event) == {"objcClass": "NSUserDefaults", "method": "synchronize"}

    def test_swift_event_has_no_mangled_symbol(self):
        event = {**COMMON, "type": "call", "kind": "swift", "swiftType": "App.Test", "swiftKind": "struct", "method": "run()", "methodType": "static", "symbol": "$s3App"}

        assert minimal_event(event) == {"swiftType": "App.Test", "method": "run()"}

    def test_decoded_object_has_no_hash_code(self):
        key = {"type": "java.security.Key", "name": "key", "value": "javax.crypto.spec.SecretKeySpec", "hashCode": "1f2e3d4"}
        event = {**COMMON, "javaClass": "a.B", "argsIn": [key], "returnValue": {"type": "a.B", "value": "a.B", "hashCode": "c437358"}}

        assert minimal_event(event) == {
            "javaClass": "a.B",
            "argsIn": [{"name": "key", "value": "javax.crypto.spec.SecretKeySpec"}],
            "returnValue": {"value": "a.B"},
        }

    def test_keeps_exception(self):
        assert minimal_event({**COMMON, "javaClass": "a.B", "exception": "a.Error: x"}) == {"javaClass": "a.B", "exception": "a.Error: x"}

    @pytest.mark.parametrize("value", [None, "", [], {}, 0, {"type": "NSString", "value": "x"}])
    def test_keeps_decoded_values_unchanged(self, value):
        event = {"argsIn": [{"type": "id", "value": value}], "returnValue": {"type": "id", "value": value}}

        assert minimal_event(event) == {"argsIn": [{"value": value}], "returnValue": {"value": value}}


class TestMinimizeNdjson:
    @pytest.mark.parametrize("value", ["📱", "a\u2028b", "line\nbreak", "\ud83d"])
    def test_keeps_one_encodable_event_per_line(self, value):
        line = json.dumps({"id": "1", "type": "call", "returnValue": {"type": "S", "value": value}}, ensure_ascii=value == "\ud83d")

        lines = minimize_ndjson(f"{line}\n{line}\n").encode("utf-8").split(b"\n")

        assert [json.loads(text) for text in lines] == [{"returnValue": {"value": value}}] * 2

    def test_keeps_a_line_that_is_not_json(self):
        assert minimize_ndjson('{broken\n{"id":"1","type":"call","method":"run"}') == '{broken\n{"method":"run"}'

    def test_leaves_out_the_records_that_are_no_calls(self):
        hook = '{"id":"1","type":"hook","state":"hooked","kind":"java","javaClass":"a.B","method":"run"}'
        call = '{"id":"2","type":"call","kind":"java","hookFiles":["a.yaml"],"javaClass":"a.B","method":"run"}'

        assert minimize_ndjson(f'{hook}\n{call}\n{{"id":"3","type":"session-end"}}') == '{"javaClass":"a.B","method":"run"}'


def test_output_writer_writes_minimal_events(tmp_path):
    writer = OutputWriter(tmp_path / "out.json", minimal=True)

    writer.append('{"id":"0","type":"session-start","hookFiles":[]}')
    writer.append('{"id":"1","type":"call","method":"a"}\n{"id":"2","type":"call","method":"b"}')
    writer.append('{"id":"3","type":"call","method":"c"}\n')

    assert writer.output_path.read_text(encoding="utf-8") == '{"method":"a"}\n{"method":"b"}\n{"method":"c"}\n'
