import json

import pytest

from frooky.runner.output import OutputWriter
from frooky.runner.pretty import prettify_ndjson, pretty_event

EVENT = {
    "javaClass": "android.security.keystore.KeyProtection$Builder",
    "method": "setBlockModes",
    "argsIn": [{"value": ["ECB"]}],
    "returnValue": {"value": "android.security.keystore.KeyProtection$Builder@d05dd8c"},
}
PRETTY_EVENT = """\
{
  "javaClass": "android.security.keystore.KeyProtection$Builder",
  "method": "setBlockModes",
  "argsIn": [{ "value": ["ECB"] }],
  "returnValue": { "value": "android.security.keystore.KeyProtection$Builder@d05dd8c" }
}"""


def read_values(text: str) -> list:
    decoder = json.JSONDecoder()
    values = []
    while text:
        value, end = decoder.raw_decode(text)
        values.append(value)
        text = text[end:].removeprefix("\n")
    return values


class TestPrettyEvent:
    def test_keeps_short_values_on_one_line(self):
        assert pretty_event(EVENT) == PRETTY_EVENT

    def test_always_expands_the_top_level(self):
        assert pretty_event({"a": 1}) == '{\n  "a": 1\n}'

    def test_value_of_exactly_100_characters_stays_on_one_line(self):
        fits = "x" * (100 - len('  "argsIn": [""],'))

        lines = pretty_event({"argsIn": [fits], "last": 1}).split("\n")

        assert lines == ["{", f'  "argsIn": ["{fits}"],', '  "last": 1', "}"]
        assert len(lines[1]) == 100

    def test_value_of_101_characters_is_expanded(self):
        too_long = "x" * (101 - len('  "argsIn": [""],'))

        assert pretty_event({"argsIn": [too_long], "last": 1}) == f'{{\n  "argsIn": [\n    "{too_long}"\n  ],\n  "last": 1\n}}'

    def test_array_item_counts_its_indentation_and_comma(self):
        fits = "x" * (100 - len('    { "v": "" },'))

        lines = pretty_event({"a": [{"v": fits}, {"v": fits + "x"}]}).split("\n")

        assert lines == ["{", '  "a": [', f'    {{ "v": "{fits}" }},', "    {", f'      "v": "{fits}x"', "    }", "  ]", "}"]
        assert len(lines[2]) == 100

    def test_expands_nested_values_only_where_needed(self):
        long = "x" * 90
        event = {"returnValue": {"type": "Map", "value": {"short": {"a": [1, None, True]}, "long": [long, {"b": 2.5}]}}}

        assert pretty_event(event) == "\n".join(
            [
                "{",
                '  "returnValue": {',
                '    "type": "Map",',
                '    "value": {',
                '      "short": { "a": [1, null, true] },',
                '      "long": [',
                f'        "{long}",',
                '        { "b": 2.5 }',
                "      ]",
                "    }",
                "  }",
                "}",
            ]
        )

    def test_empty_values(self):
        assert pretty_event({"a": {}, "b": [], "c": [{}, []]}) == '{\n  "a": {},\n  "b": [],\n  "c": [{}, []]\n}'
        assert pretty_event({}) == "{}"

    def test_keeps_empty_values_behind_a_long_key_on_one_line(self):
        key = "k" * 120

        assert pretty_event({key: {}}) == f'{{\n  "{key}": {{}}\n}}'

    def test_does_not_wrap_long_strings(self):
        long = "word " * 50

        assert pretty_event({"exception": long}) == f'{{\n  "exception": "{long}"\n}}'


class TestPrettifyNdjson:
    def test_keeps_the_events_and_their_order(self):
        events = [
            EVENT,
            {"z": 1, "a": {"y": [[], {}, ""], "b": None}},
            {"returnValue": {"value": ["x" * 60, {"k": "y" * 60, "n": [0, -1, 1.5, 2**64]}]}},
        ]

        values = read_values(prettify_ndjson("\n".join(json.dumps(event) for event in events)))

        assert [json.dumps(value) for value in values] == [json.dumps(event) for event in events]

    @pytest.mark.parametrize("value", ["📱❤️", "a\u2028b\u2029c", "line\nbreak\r\n"])
    def test_keeps_special_characters_unescaped(self, value):
        line = json.dumps({"returnValue": {"value": value}}, ensure_ascii=False)
        encoded = json.dumps(value, ensure_ascii=False)

        assert prettify_ndjson(f"{line}\n{line}\n") == "\n".join([f'{{\n  "returnValue": {{ "value": {encoded} }}\n}}'] * 2)

    def test_escapes_an_event_with_lone_surrogates(self):
        line = json.dumps({"key\ud83d": ["\ud83d", "é"]})

        text = prettify_ndjson(line)

        assert text == '{\n  "key\\ud83d": ["\\ud83d", "\\u00e9"]\n}'
        assert json.loads(text.encode("utf-8")) == json.loads(line)

    def test_measures_the_escaped_text(self):
        text = prettify_ndjson(json.dumps({"a": ["\ud83d" * 20]}))

        assert text == '{\n  "a": [\n    "' + "\\ud83d" * 20 + '"\n  ]\n}'

    @pytest.mark.parametrize("line", ["{broken", "[1,2]", '"text"', "1"])
    def test_keeps_a_line_that_is_not_an_event(self, line):
        assert prettify_ndjson(f'{line}\n{{"a":1}}') == f'{line}\n{{\n  "a": 1\n}}'


class TestOutputWriterWithPretty:
    def test_writes_events_of_one_and_several_calls_without_blank_lines(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json", pretty=True)
        line = json.dumps(EVENT)

        writer.append(f"{line}\n{line}\n")
        writer.append(line)
        writer.append(f"{line}\n")

        assert writer.output_path.read_text(encoding="utf-8") == f"{PRETTY_EVENT}\n" * 4

    def test_minimizes_before_formatting(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json", minimal=True, pretty=True)

        # Only without the left-out `type` does the argument fit on one line.
        writer.append(json.dumps({"id": "1", "method": "run", "argsIn": [{"type": "T" * 50, "value": "x" * 50}]}))

        assert writer.output_path.read_text(encoding="utf-8") == f'{{\n  "method": "run",\n  "argsIn": [{{ "value": "{"x" * 50}" }}]\n}}\n'

    def test_minimal_with_lone_surrogates(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json", minimal=True, pretty=True)

        writer.append(json.dumps({"id": "1", "returnValue": {"type": "S", "value": "\ud83d"}}))

        assert writer.output_path.read_text(encoding="utf-8") == '{\n  "returnValue": { "value": "\\ud83d" }\n}\n'

    def test_keeps_the_empty_fields_of_keep_empty_fields(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json", pretty=True)

        writer.append('{"argsIn":[],"argsOut":[],"returnValue":{"type":"void"},"stackTrace":{"javaStackTrace":[]}}')

        assert writer.output_path.read_text(encoding="utf-8") == ('{\n  "argsIn": [],\n  "argsOut": [],\n  "returnValue": { "type": "void" },\n  "stackTrace": { "javaStackTrace": [] }\n}\n')

    def test_default_output_is_unchanged(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        ndjson = '{"b":1,  "a":"\\u00e9 é \u2028"}\n{broken\n{}\n'

        writer.append(ndjson)

        assert writer.output_path.read_bytes() == ndjson.encode("utf-8")
