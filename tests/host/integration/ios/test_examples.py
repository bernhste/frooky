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

        # found by Foundation's exports; the callerFilter keeps the app's own calls only: callURL() and the URL it passes
        # to -receiveURL:
        urls = find_matched_events({"swiftType": "Foundation.URL", "method": "init"})
        assert sorted(url["argsIn"][0]["value"] for url in urls) == ["https://mas.owasp.org/?token=abc", "https://mas.owasp.org/MASTG/"]
        # the Optional<URL> returned at the address in x8, decoded as the NSURL it bridges to
        assert all(url["argsIn"][0]["name"] == "string" and url["returnValue"]["value"] == url["argsIn"][0]["value"] for url in urls)
        # a Double in d0, the Date returned in d0
        [date] = find_matched_events({"swiftType": "Foundation.Date", "method": "init"})
        assert date["argsIn"] == [{"type": "Swift.Double", "name": "timeIntervalSinceNow", "value": 60}]
        assert date["returnValue"]["type"] == "Foundation.Date" and date["returnValue"]["value"].endswith("Z")
        # CryptoKit's structs, passed and returned by address, their layout private to CryptoKit
        [key] = find_matched_events({"swiftType": "CryptoKit.SymmetricKey", "method": "init"})
        assert [(arg["type"], arg["name"]) for arg in key["argsIn"]] == [("CryptoKit.SymmetricKeySize", "size")]
        assert key["returnValue"]["type"] == "CryptoKit.SymmetricKey" and key["returnValue"]["value"].startswith("0x")
        # the URL by address, the option set imported from C in x1
        [write] = find_matched_events({"swiftType": "Foundation.Data", "method": "write"})
        assert write["argsIn"][0]["value"].startswith("file:///") and write["argsIn"][0]["value"].endswith("/frooky-swift.txt")
        assert write["argsIn"][1] == {"type": "__C.NSDataWritingOptions", "name": "options", "value": "0"}

    def test_swift_network_crypto_api_examples(self, run_frooky, find_matched_events):
        run_frooky(_example("swift/api_examples_network_crypto.yaml"), TARGET_APP)

        def only(swift_type, method):
            # the callerFilter keeps the app's own calls: one of each
            [event] = find_matched_events({"swiftType": swift_type, "method": method})
            return event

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

        # the file's contents and the decoded Base64 as hex
        data = {event["argsIn"][0]["value"].rsplit("/", 1)[-1]: event["returnValue"]["value"] for event in find_matched_events({"swiftType": "Foundation.Data", "method": "init"})}
        assert data == {"frooky-read.txt": "0x66726f6f6b792066696c65", "ZnJvb2t5": "0x66726f6f6b79"}, data

        uuid = only("Foundation.UUID", "init")
        assert _values(uuid["argsIn"]) == ["E621E1F8-C36C-495A-93FC-0C247A3E6E5F"]

        # the plaintext CryptoKit decrypted; the keys and AES.GCM's sealed box are given as their addresses, ChaChaPoly's
        # @frozen sealed box as its field
        aes, chacha = only("CryptoKit.AES.GCM", "open"), only("CryptoKit.ChaChaPoly", "open")
        assert aes["returnValue"] == {"type": "Foundation.Data", "value": "0x66726f6f6b7920736563726574"}, aes
        assert chacha["returnValue"] == {"type": "Foundation.Data", "value": "0x66726f6f6b7920636861636861"}, chacha
        assert [aes["argsIn"][0]["value"][:2], aes["argsIn"][1]["value"][:2], chacha["argsIn"][1]["value"][:2]] == ["0x"] * 3, (aes, chacha)
        assert list(chacha["argsIn"][0]["value"]) == ["combined"], chacha

    def test_native_api_examples(self, run_frooky, find_matched_events):
        run_frooky(_example("native/api_examples.yaml"), TARGET_APP)

        [digest] = find_matched_events({"module": "libcommonCrypto.dylib", "symbol": "CC_SHA256"})
        assert _values(digest["argsIn"]) == ["frooky", 6]
        # SHA-256 of "frooky"
        assert digest["argsOut"][0]["value"] == "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc"
