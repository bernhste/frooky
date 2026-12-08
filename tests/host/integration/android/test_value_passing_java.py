import textwrap

import pytest

TARGET_APP = "value-passing-java"
MASTG_CLASS = "org.owasp.mastestapp.MastgTest"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestValuePassingJava:
    def test_short_form_hooks_primitive_and_string_arguments(self, run_frooky, count_matched_events):
        hook_file = textwrap.dedent(f"""\
            hookCollections:
              - javaClass: {MASTG_CLASS}
                hooks:
                  - receiveString
                  - receiveBoolean
                  - receiveByte
                  - receiveShort
                  - receiveInt
                  - receiveDouble
            """)

        run_frooky(hook_file, TARGET_APP)

        # Short-form hooks resolve params via reflection, so argsIn entries have no "name" key.
        cases = [
            ("receiveString", "java.lang.String", "Welcome the first OWASP MASCon 📱❤️"),
            ("receiveBoolean", "boolean", True),
            ("receiveByte", "byte", 127),
            ("receiveShort", "short", 32767),
            ("receiveInt", "int", 2147483647),
            ("receiveDouble", "double", 3.141592653589793),
        ]
        for method, arg_type, value in cases:
            expected = {
                "type": "hook-java",
                "javaClass": MASTG_CLASS,
                "method": method,
                "argsIn": [{"type": arg_type, "value": value}],
                "returnValue": {"type": arg_type, "value": value},
            }
            assert count_matched_events(expected) == 1, f"{method} did not fire exactly once with the expected value."

    def test_removing_one_of_several_hooks_keeps_the_others(self, run_frooky_watch):
        def hook_file(*names):
            hooks = "".join(f"      - method: receiveString\n        overloads:\n          - params:\n              - [java.lang.String, {name}]\n" for name in names)
            return f"hookCollections:\n  - javaClass: {MASTG_CLASS}\n    hooks:\n{hooks}"

        def recorded_by(frooky):
            events = frooky.click_start_and_collect({"javaClass": MASTG_CLASS, "method": "receiveString"})
            return sorted(event["argsIn"][0]["name"] for event in events)

        frooky = run_frooky_watch(hook_file("A", "B", "C"), TARGET_APP)
        assert recorded_by(frooky) == ["A", "B", "C"]

        frooky.update_hook_file(hook_file("A", "C"))
        assert recorded_by(frooky) == ["A", "C"]

        frooky.update_hook_file(hook_file("C"))
        assert recorded_by(frooky) == ["C"]

        frooky.update_hook_file(hook_file("A", "B", "C"))
        assert recorded_by(frooky) == ["A", "B", "C"]
