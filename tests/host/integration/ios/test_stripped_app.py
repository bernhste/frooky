import textwrap

import pytest

TARGET_APP = "value-passing-release"
MODULE = "MASTestApp"
FROOKY_LOG = "frooky.log"


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestStrippedApp:
    def test_hooks_of_apple_apis_and_objc_methods_work_and_the_apps_swift_methods_are_warned_about(self, run_frooky, find_matched_events, tmp_path):
        hook_file = textwrap.dedent("""\
            hookCollections:
              # Foundation exports its methods
              - swiftStruct: Foundation.URL
                hooks:
                  - init(string:)
              # the Objective-C runtime names the methods of an Objective-C class, also one written in Swift
              - objcClass: MastgObjcTest
                hooks:
                  - "-receiveString:"
              # the app's own Swift class: found by its type metadata, which heap allocation keeps in a release build,
              # but its methods have no symbols
              - swiftClass: MastgSwiftService
                hooks:
                  - greet
              - module: libcommonCrypto.dylib
                hookSettings:
                  callerFilter: { startsWith: MASTestApp }
                hooks:
                  - symbol: CC_SHA256
                    params:
                      - [const void *, data, { slice: { length: len }, decoder: string }]
                      - [uint32_t, len]
                      - [unsigned char *, md, { direction: out, slice: { length: 32 }, decoder: hex }]
            """)

        run_frooky(hook_file, TARGET_APP)

        urls = {url["argsIn"][0]["value"] for url in find_matched_events({"swiftType": "Foundation.URL", "method": "init(string:)"})}
        assert {"https://mas.owasp.org/?token=abc", "https://mas.owasp.org/MASTG/"} <= urls, urls
        received = find_matched_events({"objcClass": "MastgObjcTest", "method": "receiveString:"})
        received_args = [event.get("argsIn") for event in received]
        assert [{"type": "id", "value": {"type": "NSString", "value": "Welcome OWASP MASCon"}}] in received_args, received_args
        [digest] = find_matched_events({"module": "libcommonCrypto.dylib", "symbol": "CC_SHA256"})
        assert [arg.get("value") for arg in digest["argsIn"]] == ["frooky", 6]
        assert digest["argsOut"][0]["value"] == "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc"
        assert not find_matched_events({"swiftType": f"{MODULE}.MastgSwiftService"})

        # Collapse terminal line wraps before substring checks.
        output = " ".join((tmp_path / FROOKY_LOG).read_text(encoding="utf8", errors="replace").split())
        assert "No hookable method of Swift class 'MastgSwiftService' matches greet: " in output, output
        assert "has no Swift symbols, as a build for release strips them" in output, output

    def test_hooks_of_an_embedded_frameworks_api_and_of_an_objc_method_of_a_swift_class_work(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              # the framework exports its public API, also when the app is stripped
              - swiftClass: MastgSDK.MastgAnalytics
                hooks:
                  - init(apiKey:)
                  - track(event:properties:)
              # an @objc method of a Swift class, by the class's mangled Objective-C name
              - objcClass: _TtC10MASTestApp12MastgSession
                hooks:
                  - "-didLogIn:"
            """)

        run_frooky(hook_file, TARGET_APP)

        [init_event] = find_matched_events({"swiftType": "MastgSDK.MastgAnalytics", "method": "init(apiKey:)"})
        assert [arg.get("value") for arg in init_event["argsIn"]] == ["frooky-api-key"], init_event
        [track] = find_matched_events({"swiftType": "MastgSDK.MastgAnalytics", "method": "track(event:properties:)"})
        assert [arg.get("value") for arg in track["argsIn"]] == ["login", {"user": "admin"}], track
        assert track["returnValue"]["value"] is True, track
        assert init_event["hashCode"] == track["hashCode"], (init_event, track)
        # Only the call through NotificationCenter: Swift code calls the method's Swift implementation directly.
        [login] = find_matched_events({"objcClass": "MASTestApp.MastgSession", "method": "didLogIn:"})
        assert "MastgSessionDidLogIn" in str(login["argsIn"]), login
