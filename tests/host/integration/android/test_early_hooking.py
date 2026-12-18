from __future__ import annotations

import textwrap

import pytest

JAVA_APP = "value-passing-java"
NATIVE_APP = "value-passing-native"
MASTG_CLASS = "org.owasp.mastestapp.MastgTest"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestEarlyHooking:
    def test_java_spawn_hooks_activity_on_create(self, run_frooky_spawn, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - javaClass: org.owasp.mastestapp.MainActivity
                hooks:
                  - method: onCreate
                    overloads:
                      - params:
                          - [android.os.Bundle, savedInstanceState]
            """)
        run_frooky_spawn(hook_file, JAVA_APP)

        [event] = find_matched_events({"javaClass": "org.owasp.mastestapp.MainActivity", "method": "onCreate"})
        assert event["argsIn"] == [{"type": "android.os.Bundle", "name": "savedInstanceState", "value": None}]

    def test_native_spawn_hooks_dlopen_ext(self, run_frooky_spawn, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libdl.so
                hookSettings:
                  early: true
                hooks:
                  - symbol: android_dlopen_ext
                    params:
                      - ["const char *", filename, { maxItems: 500, argFilter: { matches: '^/data/' } }]
                      - [int, flags, { decoder: dlopenFlags }]
            """)
        run_frooky_spawn(hook_file, NATIVE_APP)

        loads = find_matched_events({"module": "libdl.so", "symbol": "android_dlopen_ext"})
        libraries = [name for name in (event["argsIn"][0]["value"].rsplit("/", 1)[1] for event in loads) if name.endswith(".so")]
        assert libraries[0] == "libstartupFactory.so"
        assert "libreceiveString.so" in libraries
        assert all(event["argsIn"][1]["value"] == ["RTLD_NOW"] for event in loads)

    def test_stack_traces_while_library_loads(self, run_frooky_spawn, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libloadStage.so
                hookSettings:
                  early: true
                  nativeStackTrace: true
                  javaStackTrace: true
                hooks:
                  - symbol: report_load_stage
                    params:
                      - ["char *", stage]
            """)
        run_frooky_spawn(hook_file, NATIVE_APP)

        traces = {event["argsIn"][0]["value"]: event["stackTrace"] for event in find_matched_events({"module": "libloadStage.so", "symbol": "report_load_stage"})}
        assert set(traces) == {"constructor", "JNI_OnLoad"}
        # Assert only on the app's own frames because linker/ART/Runtime frames vary across Android versions.
        for trace in traces.values():
            assert "skipped" not in trace
            assert any(frame.startswith(f"{MASTG_CLASS}.<clinit> ") for frame in trace["javaStackTrace"])
        assert traces["constructor"]["nativeStackTrace"][0].startswith("load_time_constructor+0x")
        assert traces["JNI_OnLoad"]["nativeStackTrace"][0].startswith("JNI_OnLoad+0x")

    @pytest.mark.parametrize("early", [True, False])
    def test_code_before_target_ready(self, run_frooky_spawn, find_matched_events, early):
        early_flag = "true" if early else "false"
        hook_file = textwrap.dedent(f"""\
            hookSettings:
              nativeStackTrace: true
              javaStackTrace: true
            hookCollections:
              - module: "libstartup*.so"
                hookSettings:
                  early: {early_flag}
                hooks:
                  - symbol: startup_step
                    params:
                      - ["char *", stage]
                      - ["char *", step]
              - module: libc.so
                hookSettings:
                  early: {early_flag}
                hooks:
                  - symbol: getenv
                    params:
                      - ["const char *", name, {{ argFilter: {{ matches: '^FROOKY_STARTUP_' }} }}]
            """)
        run_frooky_spawn(hook_file, NATIVE_APP)

        # The component factory runs before targetReady; Application and ContentProvider run after it.
        stages = ["factory", "application", "provider"] if early else ["application", "provider"]
        steps = find_matched_events({"symbol": "startup_step"})
        expected_steps = [(f"libstartup{stage.capitalize()}.so", [stage, step]) for stage in stages for step in ("constructor", "JNI_OnLoad")]
        assert [(event["module"], [arg["value"] for arg in event["argsIn"]]) for event in steps] == expected_steps
        getenv_names = [event["argsIn"][0]["value"] for event in find_matched_events({"module": "libc.so", "symbol": "getenv"})]
        assert getenv_names == [f"FROOKY_STARTUP_{stage}" for stage in stages for _ in range(2)]

        java_frames = {
            "application": "org.owasp.mastestapp.StartupApplication.<clinit> ",
            "provider": "org.owasp.mastestapp.StartupProvider.onCreate ",
        }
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
