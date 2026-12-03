"""Integration tests for Java/Kotlin hooking against the value-passing-java target app.

The app's `MastgTest.mastgTest()` (triggered by clicking "Start") calls each `receiveXxx` method
exactly once with a fixed, known argument (see tests/target-apps/android/value-passing-java/MastgTest.kt),
so every assertion below is checked against a literal value from that source file.

Hook files are declared here as real YAML text (not Python dicts serialized to JSON), so these
tests exercise frooky's actual yaml.safe_load parsing path end to end.

Only what needs the host, the agent and a real app together: the events of one run end to end, and timing
during start-up and library loading. Single Java hook-file features and decoders are covered by the agent tests
next to the code in frooky/agent/src/.
"""

import textwrap

import pytest

TARGET_APP = "value-passing-java"
MASTG_CLASS = "org.owasp.mastestapp.MastgTest"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestValuePassingJava:
    """Tests for Java/Kotlin method hooking on Android."""

    def test_short_form_hooks_primitive_and_string_arguments(self, run_frooky, count_matched_events):
        """Basic usage: short-form `hooks: [<method name>]` with unnamed reflected parameters."""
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

        # short-form hooks resolve params via reflection, so argsIn entries have no "name" key.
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

    # Stack traces (see additional-features.md#stack-traces) are opt-in via `javaStackTrace` and
    # `nativeStackTrace`. A Java hook has no CPU context, so it only ever captures platform (Java) frames.

    def test_removing_one_of_several_hooks_keeps_the_others(self, run_frooky_watch):
        """Multiple hooks + `--watch`: removing a hook on a method from the hook file while frooky runs only
        stops that hook's events, and adding it back hooks it again."""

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
