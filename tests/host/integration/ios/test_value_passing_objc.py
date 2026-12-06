"""Integration tests for Objective-C hooking (beta) against the iOS target app.

`MastgTest.mastgTest()` (triggered by pressing "Start") calls each method of `MastgObjcTest` once with a fixed value
(see tests/target-apps/ios/value-passing/README.md). The methods are `@objc dynamic`, so Swift calls them through
objc_msgSend like Objective-C code does.
"""

import textwrap

import pytest

TARGET_APP = "value-passing"


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestValuePassingObjc:
    def test_short_form_decodes_by_type_encoding(self, run_frooky, find_matched_events):
        """Types from the type encoding: an object as `id` with its class, C values like native ones."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - objcClass: MastgObjcTest
                hooks:
                  - "-receiveString:"
                  - "-receiveInt:"
                  - "-receiveBool:"
                  - "-receiveDouble:"
            """)

        run_frooky(hook_file, TARGET_APP)

        cases = [
            ("receiveString:", {"type": "id", "value": {"type": "NSString", "value": "Welcome OWASP MASCon"}}),
            ("receiveInt:", {"type": "long long", "value": "2147483647"}),
            ("receiveBool:", {"type": "BOOL", "value": True}),
            # a double argument and return value are in floating point registers
            ("receiveDouble:", {"type": "double", "value": 3.141592653589793}),
        ]
        for selector, value in cases:
            [event] = find_matched_events({"type": "hook-objc", "objcClass": "MastgObjcTest", "method": selector})
            assert event["methodType"] == "instance"
            assert "hashCode" in event
            assert event["argsIn"] == [value], selector
            assert event["returnValue"] == value, selector

    def test_declared_params_decode_objects_and_out_parameters(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - objcClass: MastgObjcTest
                hooks:
                  - method: "-receiveData:"
                    params:
                      - [NSData *, data]
                  - method: "-receiveArray:"
                    params:
                      - [NSArray *, items]
                  - method: "-fillSecret:"
                    params:
                      - [NSError **, error, { direction: out }]
                  - method: "-receiveFlags:"
                    params:
                      - [NSInteger, flags, { decoder: bitmask, decoderOptions: { constants: { READ: 1, WRITE: 2, SHARE: 4 } } }]
            """)

        run_frooky(hook_file, TARGET_APP)

        [data] = find_matched_events({"method": "receiveData:"})
        assert data["argsIn"] == [{"type": "NSData *", "name": "data", "value": "0x66726f6f6b79"}]
        [items] = find_matched_events({"method": "receiveArray:"})
        assert [item["value"] for item in items["argsIn"][0]["value"]] == ["alpha", "beta", "gamma"]
        [secret] = find_matched_events({"method": "fillSecret:"})
        assert secret["argsIn"] == []
        assert secret["argsOut"][0]["value"]["type"] == "NSError"
        assert "Code=42" in secret["argsOut"][0]["value"]["value"]
        assert secret["returnValue"] == {"type": "BOOL", "value": False}
        [flags] = find_matched_events({"method": "receiveFlags:"})
        assert flags["argsIn"][0]["value"] == ["READ", "SHARE"]

    def test_class_method_and_class_wildcard(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - objcClass: MastgObjcTest
                hooks:
                  - "+makeToken:"
              - objcClass: MastgObjc*
                hooks:
                  - "-receiveString:"
            """)

        run_frooky(hook_file, TARGET_APP)

        [token] = find_matched_events({"method": "makeToken:"})
        assert token["methodType"] == "class"
        assert "hashCode" not in token
        assert token["returnValue"]["value"] == {"type": "NSString", "value": "tttttttt"}
        received = {event["objcClass"]: event["returnValue"]["value"]["value"] for event in find_matched_events({"method": "receiveString:"})}
        assert received == {"MastgObjcTest": "Welcome OWASP MASCon", "MastgObjcChild": "CHILD"}
