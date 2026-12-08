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
            """)

        run_frooky(hook_file, TARGET_APP)

        urls = {url["argsIn"][0]["value"] for url in find_matched_events({"swiftType": "Foundation.URL", "method": "init"})}
        assert {"https://mas.owasp.org/?token=abc", "https://mas.owasp.org/MASTG/"} <= urls, urls
        received = find_matched_events({"objcClass": "MastgObjcTest", "method": "receiveString:"})
        received_args = [event.get("argsIn") for event in received]
        assert [{"type": "id", "value": {"type": "NSString", "value": "Welcome OWASP MASCon"}}] in received_args, received_args
        assert not find_matched_events({"swiftType": f"{MODULE}.MastgSwiftService"})

        # Collapse terminal line wraps before substring checks.
        output = " ".join((tmp_path / FROOKY_LOG).read_text(encoding="utf8", errors="replace").split())
        assert "No hookable method of Swift class 'MastgSwiftService' matches greet: " in output, output
        assert "has no Swift symbols, as a build for release strips them" in output, output
