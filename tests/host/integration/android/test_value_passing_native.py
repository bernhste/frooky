import textwrap
from pathlib import Path

import pytest

TARGET_APP = "value-passing-native"
SCRIPTS = Path(__file__).parent / "scripts"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestValuePassingNative:
    def test_hook_on_a_loading_library_records_its_constructor_while_another_thread_is_in_a_hook(self, run_frooky_spawn, find_matched_events):
        """A hook on a function of a library that frooky installs while the library loads is active before its
        constructor runs, also while another thread is in a hook callback, which keeps Frida from committing it."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libloadTime.so
                settings:
                  installEarly: true
                hooks:
                  - symbol: load_time_constructor
                  - symbol: JNI_OnLoad
        """)
        run_frooky_spawn(hook_file, TARGET_APP, user_scripts=[SCRIPTS / "hold_interceptor_transaction.js"])

        assert len(find_matched_events({"module": "libloadTime.so", "symbol": "load_time_constructor"})) == 1
        assert len(find_matched_events({"module": "libloadTime.so", "symbol": "JNI_OnLoad"})) == 1

    def test_native_stack_trace_on_another_thread_while_a_library_loads(self, run_frooky_spawn, find_matched_events):
        """While frooky waits for its hooks on a loading library to be committed, another thread's hook still
        captures native frames: the fuzzy backtracer, as the loading thread holds the linker's lock (`linker-busy`)."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libloadTime.so
                settings:
                  installEarly: true
                hooks:
                  - symbol: load_time_constructor
              - module: libloadStage.so
                settings:
                  installEarly: true
                  nativeStackTrace: true
                hooks:
                  - symbol: report_load_stage
                    params:
                      - ["char *", stage]
        """)
        run_frooky_spawn(hook_file, TARGET_APP, user_scripts=[SCRIPTS / "walk_stack_while_loading.js"])

        assert len(find_matched_events({"module": "libloadTime.so", "symbol": "load_time_constructor"})) == 1
        [other] = find_matched_events({"symbol": "report_load_stage", "argsIn": [{"value": "other-thread"}]})
        assert len(other["stackTrace"]["nativeStackTrace"]) > 0
        assert "skipped" not in other["stackTrace"]

    @pytest.mark.skip(reason="the app hangs with Frida 17.30.1: the hook's Java stack walk on a binder thread blocks while the main thread waits for the agent")
    def test_early_hook_on_write_with_java_stack_traces(self, run_frooky_spawn, find_matched_events):
        """An early hook on libc's write() that walks the Java stack lets the app start. Frida calls write() itself
        on an app thread that sets a timer, and a Java stack walk inside that call hangs, so the agent sets its
        timers on Frida's own thread."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libc.so
                settings:
                  installEarly: true
                  javaStackTrace: true
                hooks:
                  - symbol: write
        """)
        run_frooky_spawn(hook_file, TARGET_APP)

        traces = [event["stackTrace"] for event in find_matched_events({"module": "libc.so", "symbol": "write"})]
        # No Java frames before targetReady; Java frames on later calls confirm the app continued normally.
        assert any(trace.get("skipped") == "before-ready" for trace in traces)
        assert any(trace.get("javaStackTrace") for trace in traces)

    def test_caller_filter_next_to_hooks_on_mmap_and_munmap_when_spawning(self, run_frooky_spawn, find_matched_events):
        """A hook with a `callerFilter` is installed after hooks on `mmap` and `munmap`: the code of the native filter
        is compiled before, as compiling it maps memory."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libc.so
                hooks:
                  - symbol: mmap
                  - symbol: munmap
              - module: libc.so
                settings:
                  callerFilter: { equals: libreceiveString.so }
                hooks:
                  - symbol: fopen
                    params:
                      - ["const char *", pathname]
            """)

        run_frooky_spawn(hook_file, TARGET_APP)

        assert len(find_matched_events({"module": "libc.so", "symbol": "mmap"})) > 0
        assert len(find_matched_events({"module": "libc.so", "symbol": "munmap"})) > 0
