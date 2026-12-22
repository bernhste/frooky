# Scripts notes

Development scripts, run from the repository root with `uv run scripts/<name>.py`. What each one does for a developer is in [docs/develop.md](../docs/develop.md#scripts), and `--help` shows its options. A file with a leading `_` is a module the scripts import, not a command.

## Where to change what

| Area                             | Commands                                                              | Modules                                                                                                                                                                                                  |
| -------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Devices                          | `devices.py`: one `cmd_*` function per subcommand                     | `_device.py` (`Device`, ids of the target apps), `_devices.py` (finds Android devices, Simulators and iPhones), `_device_config.py` (`frooky-devices.yaml`)                                              |
| Options `-d`, `-a`, Appium       | -                                                                     | `_device_selection.py`                                                                                                                                                                                   |
| `install`, `delete`              | `devices.py`                                                          | `_device_apps.py`                                                                                                                                                                                        |
| `test-agent`, `test-integration` | `devices.py`                                                          | `_device_tests.py` (the paths of the agent tests, one run per device)                                                                                                                                    |
| Appium, Frida Gadget             | -                                                                     | `_appium.py` (sessions, restarts an app), `_wda_bridge.py` (answers Appium calls with a WebDriverAgent), `_frida_gadget.py` (waits for the Gadget port), `_ios_host_discovery.py` (runs on the Mac host) |
| Android setup                    | `prepare_android_devices.py`                                          | -                                                                                                                                                                                                        |
| Target apps                      | `target_apps.py`: runs the Makefiles in `tests/target-apps/`          | -                                                                                                                                                                                                        |
| Agent build                      | `compile_agent.py`                                                    | -                                                                                                                                                                                                        |
| Checks                           | `format_and_lint.py`: add a check to `CHECKS`                         | -                                                                                                                                                                                                        |
| SDK tables                       | `generate_android_sdk_tables.py`, `generate_ios_sdk_tables.py`        | `_native_functions.py`, `_c_enums.py`, and the lists in `native_functions/*.yaml`                                                                                                                        |
| Benchmarks, performance pages    | `benchmark_*.py`, `stress_startup.py`, `generate_benchmark_tables.py` | `_benchmark.py`, `_performance_rows.py`, `_performance_sentences.py`, `_performance_charts.py`: see the `benchmarks` skill                                                                               |

## Rules

- **Only the standard library** in `format_and_lint.py`, `target_apps.py` and `_ios_host_discovery.py`: CI and the Mac host run them without `.venv`.
- **Tests** are in `tests/host/unit/scripts/test_<name>.py`. `uv run pytest tests/host/unit/scripts` runs them, and ruff and pyright of `uv run scripts/format_and_lint.py` cover this folder.
- **A new script** gets a first docstring line that says what it does, a row in the table of `docs/develop.md`, and a line under "Commands" in the root `AGENTS.md` if it is used often.
- **Addresses of devices** stay in the gitignored `frooky-devices.yaml`, never in a script or a test.
