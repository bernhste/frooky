# Integration test notes

Tests of the host, the agent and a real target app together, in `android/` and `ios/`. What belongs here, and what is an agent test instead, is in the Testing Guide of the root `AGENTS.md`. How to run them is in the `device-testing` skill.

## Fixtures

All in `conftest.py`. A test asks for one fixture that runs frooky, calls it with an inline hook file and the name of a target app (e.g. `"value-passing-java"`), and asserts on the events.

| Fixture                                                         | What it does                                                                                                                     | Returns                     |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `run_frooky(yaml, app)`                                         | Starts the app, attaches frooky, taps "Start", waits until `mastgTest()` has finished and stops frooky. The common case          | Path of `output.ndjson`     |
| `run_frooky_spawn(yaml, app, press_start=False)`                | Lets frooky spawn the app (`-f`), for code that runs while the app starts. Skipped on iOS with Frida Gadget                      | Path of `output.ndjson`     |
| `run_frooky_on_waiting_gadget(yaml, app)`                       | iOS: starts an app whose Gadget waits on load, so that frooky installs its hooks before the app goes on                          | Output of frooky, exit code |
| `run_frooky_until_start_ends_app(yaml, app)`                    | Taps "Start" until the app ends, for apps that end themselves                                                                    | Output of frooky, exit code |
| `run_frooky_until_app_ends(args, end_app)`                      | Waits for 1000 events, calls `end_app()` and expects frooky to end by itself                                                     | Output of frooky, exit code |
| `run_frooky_until_ready(args)`                                  | Runs frooky with these options until it prints `Hooks ready`, for tests of the CLI                                               | Output of frooky, exit code |
| `run_frooky_watch(yaml, app)`                                   | Runs `--watch`. `update_hook_file()` rewrites the hook file, `click_start_and_collect()` returns the events of one more run      | `WatchedFrooky`             |
| `find_matched_events(pattern)`, `count_matched_events(pattern)` | The recorded calls of `output.ndjson` that contain `pattern`: a dict matches if its keys match, a list only with the same length | Events, or their number     |
| `output_records()`                                              | Every record of `output.ndjson`, also `session-start`, `hook` and `session-end`, which the two fixtures above leave out          | Records                     |
| `check_example_configs(paths, app)`                             | Loads the built agent into the app and resolves these hook files, without running frooky                                         | What the agent reports      |
| `adb`, `start_android_app`, `ensure_android_app`                | Android only: an `adb` call on the selected device, and an app that is started again or left running                             | -                           |

`run_frooky` and the fixtures like it also take `user_scripts` (for `-l`) and `frooky_args`. `platform` says which platform a test runs on: the test modules of `android/` set it, and `ios/conftest.py` skips the iOS tests where no iOS device is configured.

## Rules

- **Inline YAML:** a behavioral test writes its hook file in the test. Only `test_examples.py` reads `docs/examples/`.
- **The target apps are the only apps.** Assertions compare against the literal values in `tests/target-apps/<platform>/<app>/` (`MastgTest.kt`, the C sources, `MastgTest.swift`), so change both together (`target-apps` skill).
- **Wait for states, not for times.** The fixtures wait until the app's main activity has the focus, `mastgTest()` logged `mastgTest started` and `mastgTest finished` (log tag `frooky-target`), and frooky has exited after Ctrl+C, which writes every queued event. An iOS app reached through Frida Gadget has no log to read, so there they wait until the app shows its result. Their timeouts only detect a hang. Use `_wait_for()` in a new fixture, not `time.sleep()`.
- **A failed test** leaves frooky's log and the device's state in `test-failures/` in the repository root.
- **`-l` scripts of tests** are in `<platform>/scripts/`.
