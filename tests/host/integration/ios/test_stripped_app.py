"""What frooky finds in a stripped Release build (beta): tests/target-apps/ios/value-passing-release, the value-passing
app as an app in the App Store is built. Apple's frameworks keep their symbols and the Objective-C runtime names its
methods, but the app's own Swift methods have no names: frooky warns about them. The optimizer may inline the app's own
functions, so these tests only rely on calls of Apple's APIs and of Objective-C methods."""

import textwrap

import pytest

TARGET_APP = "value-passing-release"
MODULE = "MASTestApp"
# what frooky prints, written by run_frooky into the test's temporary directory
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
              # the app's own Swift enum: found by its type metadata, which its conformance to RawRepresentable keeps in a
              # release build, but its methods have no symbols
              - swiftEnum: MastgDirection
                hooks:
                  - turnedRight
            """)

        run_frooky(hook_file, TARGET_APP)

        # no callerFilter, as the system parses URLs too: the app's own URLs are those of callURL() and of -receiveURL:
        urls = {url["argsIn"][0]["value"] for url in find_matched_events({"swiftType": "Foundation.URL", "method": "init"})}
        assert {"https://mas.owasp.org/?token=abc", "https://mas.owasp.org/MASTG/"} <= urls, urls
        received = find_matched_events({"objcClass": "MastgObjcTest", "method": "receiveString:"})
        # the linker of a release build folds methods of the same machine code into one implementation, e.g. -receiveString:,
        # -receiveNumber:, -receiveArray: and -receiveBase64:, which return their argument: the hook records their calls too,
        # and frooky warns about it
        received_args = [event.get("argsIn") for event in received]
        assert [{"type": "id", "value": {"type": "NSString", "value": "Welcome OWASP MASCon"}}] in received_args, received_args
        assert not find_matched_events({"swiftType": f"{MODULE}.MastgDirection"})

        # the output wraps lines at the terminal's width
        output = " ".join((tmp_path / FROOKY_LOG).read_text(encoding="utf8", errors="replace").split())
        # e.g. `...: MASTestApp has no Swift symbols, ...`, named after the app's executable
        assert "No hookable method of Swift enum 'MastgDirection' matches turnedRight: " in output, output
        assert "has no Swift symbols, as a build for release strips them" in output, output
        # the folded implementation of -receiveString:, e.g. `4 methods of MastgObjcTest share one implementation (...)`
        assert "methods of MastgObjcTest share one implementation (" in output, output
        assert "the hook of -receiveString: records the calls of all of them as its own" in output, output
