"""Integration tests for Swift hooking (beta) against the iOS target app.

`MastgTest.mastgTest()` (triggered by pressing "Start") calls the static methods of the struct `MastgTest`, the
methods of the class `MastgSwiftService` and of the enum `MastgDirection` once each with a fixed value (see
tests/target-apps/ios/value-passing/README.md).
"""

import textwrap

import pytest

TARGET_APP = "value-passing"
MODULE = "MASTestApp"


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestValuePassingSwift:
    def test_struct_methods_decode_standard_library_types(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - swiftStruct: MastgTest
                hooks:
                  - passString
                  - passBool
                  - passInt8
                  - passInt64
                  - passDouble
                  # an Array: a reference to its storage, decoded element by element
                  - passStringArray
                  # an enum without payload: its case's index in one byte, decoded as the case's name
                  - passEnum
            """)

        run_frooky(hook_file, TARGET_APP)

        cases = [
            ("passString", "Swift.String", "Test String"),
            ("passBool", "Swift.Bool", True),
            ("passInt8", "Swift.Int8", 127),
            ("passInt64", "Swift.Int64", "9223372036854775807"),
            ("passDouble", "Swift.Double", 3.141592653589793),
        ]
        for method, swift_type, value in cases:
            [event] = find_matched_events({"type": "hook-swift", "swiftType": f"{MODULE}.MastgTest", "method": method})
            assert event["swiftKind"] == "struct"
            assert event["argsIn"] == [{"type": swift_type, "value": value}], method
            assert event["returnValue"] == {"type": swift_type, "value": value}, method
            assert event["mangledSymbol"].startswith("$s")
        [array] = find_matched_events({"method": "passStringArray"})
        assert array["argsIn"] == [{"type": "Swift.Array<Swift.String>", "value": ["a", "b", "c"]}]
        [direction] = find_matched_events({"method": "passEnum"})
        assert direction["returnValue"] == {"type": f"{MODULE}.MastgTest.Direction", "value": "north"}

    def test_class_methods_with_labels_and_overloads(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - swiftClass: MastgSwiftService
                hooks:
                  - greet(_:times:)
                  - authenticate(user:password:)
                  - log
            """)

        run_frooky(hook_file, TARGET_APP)

        [greet] = find_matched_events({"method": "greet"})
        assert greet["argsIn"][1] == {"type": "Swift.Int", "name": "times", "value": "2"}
        [auth] = find_matched_events({"method": "authenticate"})
        assert auth["argsIn"] == [
            {"type": "Swift.String", "name": "user", "value": "admin"},
            {"type": "Swift.String", "name": "password", "value": "s3cr3t"},
        ]
        assert auth["returnValue"] == {"type": "Swift.Bool", "value": True}
        assert auth["hashCode"] == greet["hashCode"]
        # returns nothing: recorded on entry, without returnValue
        [log] = find_matched_events({"method": "log"})
        assert log["argsIn"] == [{"type": "Swift.String", "value": "logged in"}]
        assert "returnValue" not in log

    def test_mangled_symbol_finds_a_final_method(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - swiftClass: MastgSwiftService
                hooks:
                  # final: not in the vtable, so not found by its name
                  - token
                  - $s10MASTestApp17MastgSwiftServiceC5tokenSSyF
            """)

        run_frooky(hook_file, TARGET_APP)

        [token] = find_matched_events({"method": "token"})
        assert token["mangledSymbol"] == "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"
        assert token["returnValue"] == {"type": "Swift.String", "value": "tkn-42"}
