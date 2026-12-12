import re
from pathlib import Path

import pytest

EXAMPLES = Path(__file__).parents[4] / "docs" / "examples" / "android"
JAVA_APP = "value-passing-java"
NATIVE_APP = "value-passing-native"
MASTG_CLASS = "org.owasp.mastestapp.MastgTest"


def _example(path):
    return (EXAMPLES / path).read_text(encoding="utf8")


def _values(args):
    return [arg.get("value") for arg in args]


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestAndroidExamples:
    def _events(self, find_matched_events, method, java_class=MASTG_CLASS):
        return find_matched_events({"javaClass": java_class, "method": method})

    def test_api_examples(self, run_frooky, find_matched_events):
        run_frooky(_example("java/api_examples.yaml"), JAVA_APP)

        [user] = [event for event in find_matched_events({"javaClass": "android.os.Bundle", "method": "putString"}) if _values(event["argsIn"]) == ["user", "alice"]]
        assert user["declaringClass"] == "android.os.BaseBundle"
        key_specs = {event["javaClass"] for event in find_matched_events({"method": "$init"}) if event["javaClass"].startswith("javax.crypto.spec.")}
        assert key_specs == {"javax.crypto.spec.SecretKeySpec", "javax.crypto.spec.PBEKeySpec"}
        [builder] = find_matched_events({"javaClass": "android.security.keystore.KeyGenParameterSpec$Builder", "method": "$init"})
        assert _values(builder["argsIn"]) == ["TestKeyPair", ["PURPOSE_SIGN", "PURPOSE_VERIFY"]]
        [extra] = [event for event in find_matched_events({"javaClass": "android.content.Intent", "method": "putExtra"}) if _values(event["argsIn"]) == ["token", "abc123"]]
        assert "name" not in extra["argsIn"][0]
        [uri] = [event for event in find_matched_events({"javaClass": "android.net.Uri", "method": "parse"}) if event["argsIn"][0]["value"] == "https://example.org"]
        assert {"name": "host", "type": "java.lang.String", "value": "example.org"} in uri["returnValue"]["value"]

    def test_early_hooking_with_spawn(self, run_frooky_spawn, find_matched_events):
        run_frooky_spawn(_example("java/08_early_hooking/01_spawn_vs_attach.yaml"), JAVA_APP)

        [event] = self._events(find_matched_events, "onCreate", "org.owasp.mastestapp.MainActivity")
        assert event["argsIn"] == [{"type": "android.os.Bundle", "name": "savedInstanceState", "value": None}]

    def test_early_hooking_with_attach(self, run_frooky, find_matched_events):
        run_frooky(_example("java/08_early_hooking/01_spawn_vs_attach.yaml"), JAVA_APP, expect_events=False)

        assert self._events(find_matched_events, "onCreate", "org.owasp.mastestapp.MainActivity") == []


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestNativeExamples:
    def _events(self, find_matched_events, symbol, module=None):
        return find_matched_events({"symbol": symbol, **({"module": module} if module else {})})

    def test_low_level_functions(self, run_frooky, find_matched_events):
        run_frooky(_example("native/05_hook_settings/03_low_level_functions.yaml"), NATIVE_APP)

        events = self._events(find_matched_events, "open", "libc.so")
        assert len(events) >= 1
        for event in events:
            assert _values(event["argsIn"]) == ["/proc/self/status", 0]
            assert event["returnValue"]["value"] >= 0
            assert "stackTrace" not in event

    def test_early_hooking_with_spawn(self, run_frooky_spawn, find_matched_events):
        run_frooky_spawn(_example("native/08_early_hooking/01_spawn_vs_attach.yaml"), NATIVE_APP)

        libraries = sorted(event["argsIn"][0]["value"].rsplit("/", 1)[1] for event in self._events(find_matched_events, "android_dlopen_ext"))
        assert libraries == ["libreceiveFundamentalReference.so", "libreceiveFundamentalValue.so", "libreceiveString.so"]

    def test_early_hooking_with_attach(self, run_frooky, find_matched_events):
        run_frooky(_example("native/08_early_hooking/01_spawn_vs_attach.yaml"), NATIVE_APP, expect_events=False)

        assert self._events(find_matched_events, "android_dlopen_ext") == []

    def test_api_examples(self, run_frooky_spawn, find_matched_events):
        run_frooky_spawn(_example("native/api_examples.yaml"), NATIVE_APP)

        # Filter to .so files because some Android versions also load base.odex via android_dlopen_ext.
        loads = self._events(find_matched_events, "android_dlopen_ext", "libdl.so")
        libraries = [name for name in (event["argsIn"][0]["value"].rsplit("/", 1)[1] for event in loads) if name.endswith(".so")]
        assert libraries[0] == "libstartupFactory.so"
        assert "libreceiveString.so" in libraries
        assert all(event["argsIn"][1]["value"] == ["RTLD_NOW"] for event in loads)
        properties = self._events(find_matched_events, "__system_property_get", "libc.so")
        assert properties
        assert all(event["argsIn"][0]["name"] == "name" and event["argsOut"][0]["name"] == "value" for event in properties)
        mapped = self._events(find_matched_events, "mmap", "libc.so")
        assert mapped
        assert all(event["argsIn"][4]["value"]["path"].startswith("/data/") for event in mapped)

    def test_calls_while_loading(self, run_frooky_spawn, find_matched_events):
        run_frooky_spawn(_example("native/08_early_hooking/02_calls_while_loading.yaml"), NATIVE_APP)

        assert len(self._events(find_matched_events, "load_time_constructor", "libloadTime.so")) == 1
        events = self._events(find_matched_events, "report_load_stage", "libloadStage.so")
        assert [event["argsIn"] for event in events] == [
            [{"type": "char *", "name": "stage", "value": "constructor"}],
            [{"type": "char *", "name": "stage", "value": "JNI_OnLoad"}],
        ]

    def test_stack_traces_while_loading(self, run_frooky_spawn, find_matched_events):
        run_frooky_spawn(_example("native/08_early_hooking/03_stack_traces_while_loading.yaml"), NATIVE_APP)

        traces = {event["argsIn"][0]["value"]: event["stackTrace"] for event in self._events(find_matched_events, "report_load_stage", "libloadStage.so")}
        assert set(traces) == {"constructor", "JNI_OnLoad"}
        # Assert only on the app's own frames because linker/ART/Runtime frames vary across Android versions.
        for trace in traces.values():
            assert "skipped" not in trace
            assert any(frame.startswith(f"{MASTG_CLASS}.<clinit> ") for frame in trace["javaStackTrace"])
        assert traces["constructor"]["nativeStackTrace"][0].startswith("load_time_constructor+0x")
        assert traces["JNI_OnLoad"]["nativeStackTrace"][0].startswith("JNI_OnLoad+0x")

    @pytest.mark.parametrize("early", [True, False])
    def test_code_before_target_ready(self, run_frooky_spawn, find_matched_events, early):
        example = _example("native/08_early_hooking/04_before_target_ready.yaml")
        # Toggle only the two hook-collection settings, not comments mentioning `early: true`.
        without_early, early_settings = re.subn(r"(?m)^( +early:) true$", r"\1 false", example)
        assert early_settings == 2
        run_frooky_spawn(example if early else without_early, NATIVE_APP)

        # The component factory runs before targetReady; Application and ContentProvider run after it.
        stages = ["factory", "application", "provider"] if early else ["application", "provider"]
        steps = self._events(find_matched_events, "startup_step")
        expected_steps = [(f"libstartup{stage.capitalize()}.so", [stage, step]) for stage in stages for step in ("constructor", "JNI_OnLoad")]
        assert [(event["module"], [arg["value"] for arg in event["argsIn"]]) for event in steps] == expected_steps
        getenv_names = [event["argsIn"][0]["value"] for event in self._events(find_matched_events, "getenv", "libc.so")]
        assert getenv_names == [f"FROOKY_STARTUP_{stage}" for stage in stages for _ in range(2)]

        java_frames = {"application": "org.owasp.mastestapp.StartupApplication.<clinit> ", "provider": "org.owasp.mastestapp.StartupProvider.onCreate "}
        for event in steps:
            stage, step = (arg["value"] for arg in event["argsIn"])
            trace = event["stackTrace"]
            assert trace["nativeStackTrace"][0].startswith("startup_constructor+0x" if step == "constructor" else "JNI_OnLoad+0x")
            if stage == "factory":
                assert trace["skipped"] == "before-ready"
                assert "javaStackTrace" not in trace
            else:
                assert "skipped" not in trace
                assert any(frame.startswith(java_frames[stage]) for frame in trace["javaStackTrace"])
