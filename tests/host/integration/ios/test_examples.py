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

        def only(swift_type, method):
            # the callerFilter keeps the app's own calls: one of each
            [event] = find_matched_events({"swiftType": swift_type, "method": method})
            return event

        # found by Foundation's exports; the callerFilter keeps the app's own calls only: callURL() and the URL it passes
        # to -receiveURL:
        urls = find_matched_events({"swiftType": "Foundation.URL", "method": "init"})
        assert sorted(url["argsIn"][0]["value"] for url in urls) == ["https://mas.owasp.org/?token=abc", "https://mas.owasp.org/MASTG/"]
        # the Optional<URL> returned at the address in x8, decoded as the NSURL it bridges to
        assert all(url["argsIn"][0]["name"] == "string" and url["returnValue"]["value"] == url["argsIn"][0]["value"] for url in urls)
        # a Double in d0, the Date returned in d0
        date = only("Foundation.Date", "init")
        assert date["argsIn"] == [{"type": "Swift.Double", "name": "timeIntervalSinceNow", "value": 60}]
        assert date["returnValue"]["type"] == "Foundation.Date" and date["returnValue"]["value"].endswith("Z")
        # CryptoKit's structs, passed and returned by address, their layout private to CryptoKit: by their fields
        key = only("CryptoKit.SymmetricKey", "init")
        assert key["argsIn"] == [{"type": "CryptoKit.SymmetricKeySize", "name": "size", "value": {"bitCount": "256"}}], key
        assert key["returnValue"]["type"] == "CryptoKit.SymmetricKey" and isinstance(key["returnValue"]["value"], dict), key
        # the URL by address, the option set imported from C in x1
        write = only("Foundation.Data", "write")
        assert write["argsIn"][0]["value"].startswith("file:///") and write["argsIn"][0]["value"].endswith("/frooky-swift.txt")
        assert write["argsIn"][1] == {"type": "__C.NSDataWritingOptions", "name": "options", "value": "0"}

        # an API request, built in callURLRequest(); Apple's structs returned at x8, decoded as the objects they bridge to
        components = only("Foundation.URLComponents", "init")
        assert _values(components["argsIn"]) == ["https://mas.owasp.org/api"]
        assert "mas.owasp.org" in components["returnValue"]["value"]
        item = only("Foundation.URLQueryItem", "init")
        assert _values(item["argsIn"]) == ["api_key", "s3cr3t"]
        request = only("Foundation.URLRequest", "init")
        assert _values(request["argsIn"]) == ["https://mas.owasp.org/api?api_key=s3cr3t", "1", 30]
        assert "api_key=s3cr3t" in request["returnValue"]["value"]
        header = only("Foundation.URLRequest", "setValue")
        assert _values(header["argsIn"]) == ["Bearer frooky-token", "Authorization"]

        path = only("Foundation.URL", "appendingPathComponent")
        assert _values(path["argsIn"]) == ["frooky-secret.key"]
        assert path["returnValue"]["value"].startswith("file:///") and path["returnValue"]["value"].endswith("/frooky-secret.key")

        # the file's contents as hex (default) and the decoded Base64 as UTF-8 text (decoder: string)
        data = {event["argsIn"][0]["value"].rsplit("/", 1)[-1]: event["returnValue"]["value"] for event in find_matched_events({"swiftType": "Foundation.Data", "method": "init"})}
        assert data == {"frooky-read.txt": "0x66726f6f6b792066696c65", "ZnJvb2t5": "frooky"}, data

        # types in no part of frooky and never measured by its ABI probe, laid out by their metadata alone: the enum that
        # isn't @frozen by address, named by its case, the Int and the Bool in x registers, the Date in d0, the
        # Optional<Date> returned in x0 and x1
        added = only("Foundation.Calendar", "date")
        assert [arg["name"] for arg in added["argsIn"]] == ["byAdding", "value", "to", "wrappingComponents"]
        assert _values(added["argsIn"]) == ["day", "7", "2001-01-01T00:00:00.000Z", False], added
        assert added["returnValue"] == {"type": "Swift.Optional<Foundation.Date>", "value": "2001-01-08T00:00:00.000Z"}, added
        # the standard library's Range, @frozen, in registers by its fields
        days = only("Foundation.Calendar", "range")
        assert _values(days["argsIn"]) == ["day", "month", "2001-01-01T00:00:00.000Z"], days
        assert days["returnValue"] == {"type": "Swift.Optional<Swift.Range<Swift.Int>>", "value": {"lowerBound": "1", "upperBound": "32"}}, days
        zone = only("Foundation.TimeZone", "init")
        assert _values(zone["argsIn"]) == ["Europe/Zurich"]
        assert "Europe/Zurich" in zone["returnValue"]["value"], zone

        uuid = only("Foundation.UUID", "init")
        assert _values(uuid["argsIn"]) == ["E621E1F8-C36C-495A-93FC-0C247A3E6E5F"]

        # the plaintext CryptoKit decrypted as UTF-8 text (decoder: string); the sealed box and the key by their private fields
        opened = only("CryptoKit.AES.GCM", "open")
        assert opened["returnValue"] == {"type": "Foundation.Data", "value": "frooky secret"}, opened
        assert [type(arg["value"]) for arg in opened["argsIn"]] == [dict, dict], opened

        # the app also encodes other data, e.g. in mastgTest()
        encoded = [event["returnValue"]["value"] for event in find_matched_events({"swiftType": "Foundation.Data", "method": "base64EncodedString"})]
        assert "ZnJvb2t5IGtleQ==" in encoded, encoded

    def test_native_api_examples(self, run_frooky, find_matched_events):
        run_frooky(_example("native/api_examples.yaml"), TARGET_APP)

        [digest] = find_matched_events({"module": "libcommonCrypto.dylib", "symbol": "CC_SHA256"})
        assert _values(digest["argsIn"]) == ["frooky", 6]
        # SHA-256 of "frooky"
        assert digest["argsOut"][0]["value"] == "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc"
