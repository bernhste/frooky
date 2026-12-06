"""Runs the iOS example hook files in docs/examples/ios (beta) that hook system APIs against the iOS target app and
checks the values their `# Expected` comments document."""

import json
from pathlib import Path

import pytest

EXAMPLES = Path(__file__).parents[4] / "docs" / "examples" / "ios"
TARGET_APP = "value-passing"


def _example(path):
    return (EXAMPLES / path).read_text(encoding="utf8")


def _values(args):
    return [arg.get("value") for arg in args]


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestIosExamples:
    def test_objc_api_examples(self, run_frooky, find_matched_events):
        run_frooky(_example("objc/api_examples.yaml"), TARGET_APP)

        # the callerFilter keeps the app's own calls only
        [stored] = find_matched_events({"objcClass": "NSUserDefaults", "method": "setObject:forKey:"})
        assert [value["value"] for value in _values(stored["argsIn"])] == ["secret-token", "authToken"]
        # NSData or the private subclass of the bridged Swift Data whose implementation ran (includeSubclasses)
        written = find_matched_events({"method": "writeToFile:atomically:"})
        assert any(event["argsIn"][0]["value"].endswith("/frooky.txt") and event["returnValue"]["value"] is True for event in written), json.dumps(written, indent=1)
        [url] = [event for event in find_matched_events({"objcClass": "NSURL", "method": "initWithString:"}) if event["argsIn"][0]["value"] == "https://mas.owasp.org/?token=abc"]
        assert url["argsIn"][0]["name"] == "URLString"
        [policy] = find_matched_events({"objcClass": "LAContext", "method": "canEvaluatePolicy:error:"})
        assert policy["argsIn"][0]["value"] == "deviceOwnerAuthenticationWithBiometrics"
        assert policy["stackTrace"]["nativeStackTrace"]

    def test_swift_api_examples(self, run_frooky, find_matched_events):
        run_frooky(_example("swift/api_examples.yaml"), TARGET_APP)

        [string] = find_matched_events({"swiftType": "MASTestApp.MastgTest", "method": "passString"})
        assert string["argsIn"] == [{"type": "Swift.String", "value": "Test String"}]
        # from the hook without params and from the filtered one
        assert len(find_matched_events({"method": "passInt64"})) == 2
        assert find_matched_events({"method": "passStringArray"}) == []
        int8 = find_matched_events({"method": "passInt8"})
        assert int8 and int8[0]["stackTrace"]["nativeStackTrace"]

    def test_native_api_examples(self, run_frooky, find_matched_events):
        run_frooky(_example("native/api_examples.yaml"), TARGET_APP)

        [digest] = find_matched_events({"module": "libcommonCrypto.dylib", "symbol": "CC_SHA256"})
        assert _values(digest["argsIn"]) == ["frooky", 6]
        # SHA-256 of "frooky"
        assert digest["argsOut"][0]["value"] == "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc"
