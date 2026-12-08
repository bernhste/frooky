import textwrap
from pathlib import Path

import pytest

TARGET_APP = "value-passing-native"
MODULE_VALUE = "libreceiveFundamentalValue.so"
SCRIPTS = Path(__file__).parent / "scripts"
MODULE_LOAD_TIMEOUT = 30


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestValuePassingNative:
    def test_by_value_fundamental_types(self, run_frooky, count_matched_events):
        hook_file = textwrap.dedent(f"""\
            hookCollections:
              - module: {MODULE_VALUE}
                hooks:
                  - symbol: receive_bool
                    returns: bool
                    params:
                      - [bool, minValue]
                      - [bool, maxValue]
                  # declared as "char" (by value): NativeValueDecoder treats it as a signed byte, not a C string.
                  - symbol: receive_char
                    returns: char
                    params:
                      - [char, minValue]
                      - [char, maxValue]
                  - symbol: receive_schar
                    returns: "signed char"
                    params:
                      - ["signed char", minValue]
                      - ["signed char", maxValue]
                  - symbol: receive_uchar
                    returns: "unsigned char"
                    params:
                      - ["unsigned char", minValue]
                      - ["unsigned char", maxValue]
                  - symbol: receive_short
                    returns: short
                    params:
                      - [short, minValue]
                      - [short, maxValue]
                  - symbol: receive_ushort
                    returns: "unsigned short"
                    params:
                      - ["unsigned short", minValue]
                      - ["unsigned short", maxValue]
                  - symbol: receive_int
                    returns: int
                    params:
                      - [int, minValue]
                      - [int, maxValue]
                  - symbol: receive_uint
                    returns: "unsigned int"
                    params:
                      - ["unsigned int", minValue]
                      - ["unsigned int", maxValue]
            """)

        run_frooky(hook_file, TARGET_APP)

        cases = [
            ("receive_bool", False, True),
            ("receive_char", ord("A"), ord("Z")),
            ("receive_schar", -128, 127),
            ("receive_uchar", 0, 255),
            ("receive_short", -32768, 32767),
            ("receive_ushort", 0, 65535),
            ("receive_int", -2147483648, 2147483647),
            ("receive_uint", 0, 4294967295),
        ]
        for symbol, min_value, max_value in cases:
            expected = {
                "type": "hook-native",
                "module": MODULE_VALUE,
                "symbol": symbol,
                "argsIn": [{"name": "minValue", "value": min_value}, {"name": "maxValue", "value": max_value}],
                "returnValue": {"value": min_value},
            }
            assert count_matched_events(expected) == 1, f"{symbol} did not decode as expected."

    def _receive_int_events(self, run_frooky, find_matched_events, hook_settings, expect_events=True):
        hook_file = textwrap.dedent(f"""\
            hookCollections:
              - module: {MODULE_VALUE}
                hookSettings: {hook_settings}
                hooks:
                  - receive_int
            """)
        run_frooky(hook_file, TARGET_APP, expect_events=expect_events)
        return find_matched_events({"module": MODULE_VALUE, "symbol": "receive_int"})

    def test_native_and_java_stack_traces_are_capped_separately(self, run_frooky, find_matched_events):
        limit = 3
        events = self._receive_int_events(run_frooky, find_matched_events, f"{{nativeStackTrace: true, javaStackTrace: true, maxStackFrames: {limit}}}")

        assert len(events) == 1
        assert 0 < len(events[0]["stackTrace"]["javaStackTrace"]) <= limit
        assert 0 < len(events[0]["stackTrace"]["nativeStackTrace"]) <= limit

    def test_hook_on_a_loading_library_records_its_constructor_while_another_thread_is_in_a_hook(self, run_frooky_spawn, find_matched_events):
        """A hook on a function of a library that frooky installs while the library loads is active before its
        constructor runs, also while another thread is in a hook callback, which keeps Frida from committing it."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libloadTime.so
                hookSettings:
                  early: true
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
                hookSettings:
                  early: true
                hooks:
                  - symbol: load_time_constructor
              - module: libloadStage.so
                hookSettings:
                  early: true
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
                hookSettings:
                  early: true
                  javaStackTrace: true
                hooks:
                  - symbol: write
        """)
        run_frooky_spawn(hook_file, TARGET_APP)

        traces = [event["stackTrace"] for event in find_matched_events({"module": "libc.so", "symbol": "write"})]
        # No Java frames before targetReady; Java frames on later calls confirm the app continued normally.
        assert any(trace.get("skipped") == "before-ready" for trace in traces)
        assert any(trace.get("javaStackTrace") for trace in traces)

    @pytest.mark.parametrize("function", ["mmap", "munmap"])
    def test_caller_filter_next_to_a_hook_on_mmap_when_spawning(self, run_frooky_spawn, find_matched_events, function):
        """A hook with a `callerFilter` is installed after one on `mmap` or `munmap`: the code of the native filter
        is compiled before, as compiling it maps memory."""
        hook_file = textwrap.dedent(f"""\
            hookCollections:
              - module: libc.so
                hooks:
                  - symbol: {function}
              - module: libc.so
                hookSettings:
                  callerFilter: ['^libreceiveString\\.so$']
                hooks:
                  - symbol: fopen
                    params:
                      - ["const char *", pathname]
            """)

        run_frooky_spawn(hook_file, TARGET_APP)

        assert len(find_matched_events({"module": "libc.so", "symbol": function})) > 0
