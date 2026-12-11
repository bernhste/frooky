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
                  - passChar
                  - passBool
                  - passInt8
                  - passInt64
                  - passDouble
                  # an Array, a Dictionary and a Set: references to their storage, decoded up to maxItems
                  - passStringArray
                  - passCharArray
                  - passMap
                  - passSet
                  # an enum without payload: its case's index in one byte, decoded as the case's name
                  - passEnum
            """)

        run_frooky(hook_file, TARGET_APP)

        cases = [
            ("passString", "Swift.String", "Test String"),
            ("passChar", "Swift.Character", "A"),
            ("passBool", "Swift.Bool", True),
            ("passInt8", "Swift.Int8", 127),
            ("passInt64", "Swift.Int64", "9223372036854775807"),
            ("passDouble", "Swift.Double", 3.141592653589793),
        ]
        for method, swift_type, value in cases:
            [event] = find_matched_events({"type": "hook-swift", "swiftType": f"{MODULE}.MastgTest", "method": method})
            assert event["swiftKind"] == "struct"
            assert event["methodType"] == "static"
            assert event["argsIn"] == [{"type": swift_type, "value": value}], method
            assert event["returnValue"] == {"type": swift_type, "value": value}, method
            assert event["mangledSymbol"].startswith("$s")
        [array] = find_matched_events({"method": "passStringArray"})
        assert array["argsIn"] == [{"type": "Swift.Array<Swift.String>", "value": ["a", "b", "c"]}]
        [char_array] = find_matched_events({"method": "passCharArray"})
        assert char_array["argsIn"] == [{"type": "Swift.Array<Swift.Character>", "value": ["x", "y", "z"]}]
        [dictionary] = find_matched_events({"method": "passMap"})
        assert dictionary["argsIn"] == [{"type": "Swift.Dictionary<Swift.String, Swift.String>", "value": {"key": "value"}}]
        [set_event] = find_matched_events({"method": "passSet"})
        assert sorted(set_event["argsIn"][0]["value"]) == ["a", "b", "c"]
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
                  - token
            """)

        run_frooky(hook_file, TARGET_APP)

        [greet] = find_matched_events({"method": "greet"})
        assert greet["argsIn"][1] == {"type": "Swift.Int", "name": "times", "value": "2"}
        [auth] = find_matched_events({"method": "authenticate"})
        assert auth["methodType"] == "instance"
        assert auth["argsIn"] == [
            {"type": "Swift.String", "name": "user", "value": "admin"},
            {"type": "Swift.String", "name": "password", "value": "s3cr3t"},
        ]
        assert auth["returnValue"] == {"type": "Swift.Bool", "value": True}
        assert auth["hashCode"] == greet["hashCode"]
        [log] = find_matched_events({"method": "log"})
        assert log["argsIn"] == [{"type": "Swift.String", "value": "logged in"}]
        assert "returnValue" not in log
        [token] = find_matched_events({"method": "token"})
        assert token["returnValue"] == {"type": "Swift.String", "value": "tkn-42"}

    def test_mangled_symbol_finds_a_final_method(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - swiftClass: MastgSwiftService
                hooks:
                  - $s10MASTestApp17MastgSwiftServiceC5tokenSSyF
              - swiftStruct: MastgTest
                hooks:
                  - _$s10MASTestApp9MastgTestV10passStringyS2SFZ
            """)

        run_frooky(hook_file, TARGET_APP)

        [token] = find_matched_events({"method": "token"})
        assert token["mangledSymbol"] == "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"
        assert token["returnValue"] == {"type": "Swift.String", "value": "tkn-42"}
        [passed] = find_matched_events({"method": "passString"})
        assert passed["mangledSymbol"] == "$s10MASTestApp9MastgTestV10passStringyS2SFZ"
        assert passed["argsIn"] == [{"type": "Swift.String", "value": "Test String"}]
