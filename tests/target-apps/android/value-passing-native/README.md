# Value Passing Native

The app implements a native c library which passes various native values to functions which in turn return the same value again.

For the examples in `docs/examples/android/native/`, the libraries also have:

- `get_secret`, which writes into an output buffer, and `send_message`, which takes a buffer without a terminator
- `receive_base64`, which takes base64 text with its length, once text and once a key
- `track_event`, called both directly by the JNI method and through `sdk_flush`, for stack traces and stack trace filters
- `read_status`, which opens `/proc/self/status` through libc
- `count_args`, which takes a NULL-terminated `argv`
- `open_log`, `open_socket` and `write_log`, which open `/dev/null` and a UDP socket and write to both, for file descriptors and `open`/`socket` flags
- `report_load_stage` in `libloadStage.so`, called from `libloadTime.so`'s constructor and from its `JNI_OnLoad` while it loads. The app loads `libloadStage.so` first, so a hook on it is installed before these calls
- `limit_temperature`, whose parameters have the library's own type names `temperature_t` (a `float`) and `sensor_id_t`, for `types`
- `set_log_level`, `set_permissions` and `map_page`, which take an enum, a bitmask and `mmap` flags
- `startup_step` in `libstartupFactory.so`, `libstartupApplication.so` and `libstartupProvider.so`, built from `cpp/startupStage.c`. Each library calls it and libc's `getenv` from its constructor and from its `JNI_OnLoad`. The app loads them at three stages of its startup (`MastgTest.kt`, `AndroidManifest.xml`): from its component factory `StartupComponentFactory`, which Android creates before `targetReady`, from the static initializer of its `Application` class `StartupApplication`, and from `StartupProvider.onCreate()`. Only a hook with `installEarly: true` records the calls of the factory's library

For the benchmarks in `frooky/agent/benchmarks/`, `receive_request` in `libbenchmark.so` and `Benchmark.receive()` take a number, an object and a buffer, and work for 1 µs. `call_receive_request` and `Benchmark.callReceive()` call them in a loop. Nothing in the app calls them.

For the integration tests, `mastgTest()` logs `mastgTest started` when it starts and `mastgTest finished` once it has made all its calls, with the logcat tag `frooky-target`. The tests wait for these lines to know that the tap on "Start" arrived and that every hooked call has happened.
