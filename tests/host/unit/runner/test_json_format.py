import json

import pytest

from frooky.runner.json_format import format_array_item
from frooky.runner.output import OutputWriter

EVENT = {
    "javaClass": "android.security.keystore.KeyProtection$Builder",
    "method": "setBlockModes",
    "argsIn": [{"value": ["ECB"]}],
    "returnValue": {"value": "android.security.keystore.KeyProtection$Builder@d05dd8c"},
}
FORMATTED_EVENT = """\
  {
    "javaClass": "android.security.keystore.KeyProtection$Builder",
    "method": "setBlockModes",
    "argsIn": [{ "value": ["ECB"] }],
    "returnValue": { "value": "android.security.keystore.KeyProtection$Builder@d05dd8c" }
  }"""


def format_event(event: dict) -> str:
    item = format_array_item(json.dumps(event))
    assert item is not None
    return item


class TestFormatArrayItem:
    def test_keeps_short_values_on_one_line(self):
        assert format_event(EVENT) == FORMATTED_EVENT

    def test_always_expands_the_event(self):
        assert format_event({"a": 1}) == '  {\n    "a": 1\n  }'

    def test_value_of_exactly_100_characters_stays_on_one_line(self):
        fits = "x" * (100 - len('    "argsIn": [""],'))

        lines = format_event({"argsIn": [fits], "last": 1}).split("\n")

        assert lines == ["  {", f'    "argsIn": ["{fits}"],', '    "last": 1', "  }"]
        assert len(lines[1]) == 100

    def test_value_of_101_characters_is_expanded(self):
        too_long = "x" * (101 - len('    "argsIn": [""],'))

        assert format_event({"argsIn": [too_long], "last": 1}) == f'  {{\n    "argsIn": [\n      "{too_long}"\n    ],\n    "last": 1\n  }}'

    def test_array_item_counts_its_indentation_and_comma(self):
        fits = "x" * (100 - len('      { "v": "" },'))

        lines = format_event({"a": [{"v": fits}, {"v": fits + "x"}]}).split("\n")

        assert lines == ["  {", '    "a": [', f'      {{ "v": "{fits}" }},', "      {", f'        "v": "{fits}x"', "      }", "    ]", "  }"]
        assert len(lines[2]) == 100

    def test_expands_nested_values_only_where_needed(self):
        long = "x" * 90
        event = {"returnValue": {"type": "Map", "value": {"short": {"a": [1, None, True]}, "long": [long, {"b": 2.5}]}}}

        assert format_event(event) == "\n".join(
            [
                "  {",
                '    "returnValue": {',
                '      "type": "Map",',
                '      "value": {',
                '        "short": { "a": [1, null, true] },',
                '        "long": [',
                f'          "{long}",',
                '          { "b": 2.5 }',
                "        ]",
                "      }",
                "    }",
                "  }",
            ]
        )

    def test_empty_values(self):
        assert format_event({"a": {}, "b": [], "c": [{}, []]}) == '  {\n    "a": {},\n    "b": [],\n    "c": [{}, []]\n  }'
        assert format_event({}) == "  {}"

    def test_does_not_wrap_long_strings(self):
        long = "word " * 50

        assert format_event({"exception": long}) == f'  {{\n    "exception": "{long}"\n  }}'

    @pytest.mark.parametrize("value", ["📱❤️", "a\u2028b\u2029c", "line\nbreak\r\n"])
    def test_keeps_special_characters_unescaped(self, value):
        encoded = json.dumps(value, ensure_ascii=False)

        assert format_event({"returnValue": {"value": value}}) == f'  {{\n    "returnValue": {{ "value": {encoded} }}\n  }}'

    def test_escapes_an_event_with_lone_surrogates(self):
        assert format_event({"key\ud83d": ["\ud83d", "é"]}) == '  {\n    "key\\ud83d": ["\\ud83d", "\\u00e9"]\n  }'

    def test_measures_the_escaped_text(self):
        assert format_event({"a": ["\ud83d" * 20]}) == '  {\n    "a": [\n      "' + "\\ud83d" * 20 + '"\n    ]\n  }'

    @pytest.mark.parametrize("line", ["{broken", "[1,2]", '"text"', "1"])
    def test_rejects_a_line_that_is_not_an_event(self, line):
        assert format_array_item(line) is None


class TestOutputWriterWithJsonFormat:
    @pytest.fixture
    def warnings(self):
        return []

    @pytest.fixture
    def writer(self, tmp_path, warnings):
        writer = OutputWriter(tmp_path / "out.json", output_format="json", warn=warnings.append)
        writer.output_path.write_text("old output\n")
        writer.truncate()
        with writer:
            yield writer

    @staticmethod
    def read(writer: OutputWriter) -> str:
        return writer.output_path.read_text(encoding="utf-8")

    def test_is_an_empty_array_without_events(self, writer):
        assert self.read(writer) == "[]\n"

    def test_writes_the_events_of_all_calls_into_one_array(self, writer):
        line = json.dumps(EVENT)

        writer.append(f"{line}\n{line}\n")
        writer.append(line)

        assert self.read(writer) == "[\n" + ",\n".join([FORMATTED_EVENT] * 3) + "\n]\n"

    def test_is_valid_after_every_call(self, writer):
        events = [EVENT, {"z": 1, "a": {"y": [[], {}, ""], "b": None}}, {"value": "é📱\u2028\n"}, {}, {"n": [0, -1, 1.5, 2**64], "s": "y" * 120}]

        for count, event in enumerate(events, start=1):
            writer.append(json.dumps(event, ensure_ascii=False))

            assert json.dumps(json.loads(self.read(writer))) == json.dumps(events[:count])

    def test_writes_without_a_persistent_file_handle(self, writer):
        writer._close_file()

        writer.append('{"a":1}')
        writer.append('{"a":2}')

        assert json.loads(self.read(writer)) == [{"a": 1}, {"a": 2}]

    def test_truncate_starts_a_new_array(self, writer):
        writer.append('{"old":1}')
        writer.truncate()
        assert self.read(writer) == "[]\n"

        writer.append('{"new":1}')

        assert json.loads(self.read(writer)) == [{"new": 1}]

    def test_drops_events_after_close(self, writer):
        writer.append('{"a":1}')
        writer.close()

        assert writer.append('{"late":1}') is False
        assert json.loads(self.read(writer)) == [{"a": 1}]

    def test_leaves_out_invalid_lines_with_a_warning(self, writer, warnings):
        writer.append("{broken")
        assert self.read(writer) == "[]\n"
        writer.append('{"a":1}\n{broken\n{"a":2}\n')
        writer.append("{broken")

        assert json.loads(self.read(writer)) == [{"a": 1}, {"a": 2}]
        assert warnings == ["Left 1 event(s) out of the output file, because they aren't valid JSON objects"] * 3

    def test_minimizes_before_formatting(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json", minimal=True, output_format="json")

        # Only without the left-out `type` does the argument fit on one line.
        writer.append(json.dumps({"id": "1", "type": "call", "method": "run", "argsIn": [{"type": "T" * 50, "value": "\ud83d" + "x" * 50}]}))

        assert self.read(writer) == f'[\n  {{\n    "method": "run",\n    "argsIn": [{{ "value": "\\ud83d{"x" * 50}" }}]\n  }}\n]\n'

    def test_keeps_the_empty_fields_of_keep_empty_fields(self, writer):
        writer.append('{"argsIn":[],"argsOut":[],"returnValue":{"type":"void"},"stackTrace":{"javaStackTrace":[]}}')

        assert self.read(writer) == ('[\n  {\n    "argsIn": [],\n    "argsOut": [],\n    "returnValue": { "type": "void" },\n    "stackTrace": { "javaStackTrace": [] }\n  }\n]\n')


def test_default_output_is_unchanged(tmp_path):
    writer = OutputWriter(tmp_path / "out.json")
    ndjson = '{"b":1,  "a":"\\u00e9 é \u2028"}\n{broken\n{}\n'

    writer.append(ndjson)

    assert writer.output_path.read_bytes() == ndjson.encode("utf-8")
