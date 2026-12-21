---
name: device-testing
description: Use when running or debugging frooky tests that need an Android emulator or device, meaning the agent tests (`npm run test:android`) and the host integration tests (`pytest tests/host/integration/android`), or when checking a change end to end with the real `frooky` CLI against an app. Also when frooky can't connect to a device, hooks don't fire, or agent changes have no effect.
---

# Testing against a device

Device runs are the slowest checks: start them in the background and run `uv run scripts/check.py` (host unit tests and static checks) meanwhile, but never two runs on the same device (see "Run in Parallel, Don't Block" in `AGENTS.md`).

**Run a finished change on all devices** (`-a`): the x86_64 and ARM64 Android emulators, the iOS Simulator and the iPhone, not only the local emulator. Phones are ARM64, and stack traces, thread suspension and hook code differ there. The user may be using a device, so say which devices a long run takes, and name each device that wasn't reachable.

## 1. Check the environment

In the devcontainer, adb and Appium run on the **host machine**, managed on the host via `.devcontainer/host-services.sh {status|start|stop|restart|check}` (run automatically with `start` on container startup, which checks host requirements and warns if `adb`, `appium`, its drivers, `socat` on Linux, or `gum-graft` on macOS are missing). Appium 4 (`npm install -g "appium@4"`) needs `uiautomator2` (`appium driver install "uiautomator2@^10"`) and, on macOS for iOS, `xcuitest` (`appium driver install "xcuitest@^13"`), checked via `appium driver list --installed`. The container reaches them via environment variables:

- `ADB_SERVER_SOCKET=tcp:host.docker.internal:5037`
- `APPIUM_URL=http://host.docker.internal:4723`
- `IOS_DISCOVERY_URL=http://host.docker.internal:4724` (started by `host-services.sh` on macOS hosts to expose `xcrun simctl` + `devicectl` discovery, Keychain `teamId`, and USB `usbmuxd` Gadget relays)

```bash
timeout 10 adb devices                                  # expect e.g. "emulator-5554  device"
uv run scripts/devices.py list                          # list Android & iOS targets
adb shell 'ps -A | grep -i frida'                       # frida-server must run (name may carry a version suffix)
frida-ps -U | head -3                                   # host frida can talk to it
frida --version; adb shell 'for f in /data/local/tmp/frida-server*; do $f --version; done'   # mismatch is the usual cause of connect errors
```

Remote devices come from the gitignored `frooky-devices.yaml` (`docs/develop.md#remote-devices`): `devices.py list` shows each entry with its state, and `-d <name>` selects it. A serial such as `emulator-5554` always means the local device. Appium for an `adb` entry is expected on port 4723 of its host, where the user runs `.devcontainer/host-services.sh restart --lan`; a `gadget` entry uses the WebDriverAgent on port 8100 of the device, without Appium. Only the user can start WebDriverAgent again if it stops.

If no device is listed, stop and tell the user. The emulator and host services have to be started on the host, and you can't do that from inside the container.

If frida-server isn't running, or `frida` reports `Need Gadget to attach on jailed Android`, prepare the devices (they must be rooted, as on emulator `google_apis` images):

```bash
uv run scripts/devices.py prepare                # all attached Android devices; -d <id> for one
```

For each device it gets root (`adb root`, else `su`), sets SELinux to permissive, installs the newest frida-server with the host frida's major version to `/data/local/tmp/frida-server-<version>` (`--frida-version` to pick one), stops servers of other versions, starts it and checks that frida reaches it. It's safe to rerun. frida-server doesn't survive an emulator restart.

## 2. Agent tests (TypeScript)

```bash
uv run scripts/target_apps.py build -p android value-passing-java   # build host app once (cached)
uv run scripts/devices.py install value-passing-java                # install on attached Android devices
cd frooky/agent
npm run test:android -- -U                                          # -D <serial> with several devices
```

This spawns `value_passing_java.frooky.target.app` (`FRIDA_TEST_APP=<package>` overrides it) and runs every `*.test.ts` under `src/` except `src/ios/` inside it with `frida-test`. Keep Android, shared, gum, and native unit tests independent of `MastgTest` methods in the target app; the target app is used purely as a clean, consistent host process across devices and API levels. On iOS, native macOS runs use `npm run test:ios:simulator` (`fridaMode: local`), while from the devcontainer you build and install the target app on macOS (`uv run scripts/target_apps.py build -p ios --gadget` or `--sdk device --gadget --gum-graft`, then `uv run scripts/devices.py install`), and run `uv run scripts/devices.py test-agent -d <ios-id>` (alias `test-unit`, which restarts the Gadget app via Appium and attaches over `-H <fridaHost> -n Gadget`); see `docs/develop.md#testing-on-ios`.

frida-test takes the device like frida does: `-U`, `-D <serial>`, or `$FRIDA_DEVICE`. Without any of them it uses `$FRIDA_HOST`, else the local device, so pass `-U` or `-D`. `uv run pytest tests/agent/unit` and `scripts/devices.py test-agent` pick the device themselves and check that the target app is installed. To run on every device in parallel (running `./src/shared` and `./src/FrookyAgent.test.ts` once unless `--full` is passed), use `uv run scripts/devices.py test-agent -a` (`-j 1` for sequential). While iterating, run only the affected tests, and the whole suite once when the change is finished ("Testing Guide" in `AGENTS.md`): pass explicit paths to `frida-test:android`, which spawns the same app, and `-g <regex>` to run only the tests whose `describe()` and `it()` titles, joined by spaces, match it (case-insensitively; the others are reported as skipped):

```bash
npm run frida-test:android -- -U ./src/android/decoders/android/os
npm run frida-test:android -- -U -g "BundleDecoder" ./src/android
```

A failed comparison prints a diff of the expected and received values. `-o <report>` writes a JSON report with each test's `location` (file and line), `output` (what it logged) and, for a failed comparison, `error.expected` and `error.actual`. `uv run pytest tests/agent/unit -k <pattern>` runs the same selection through pytest and shows the diff and the test's log.

## 3. Host integration tests (Python)

These need the **target apps** installed and **Appium** reachable. Each test launches an app via Appium, attaches `frooky -p <pid>` with an inline hook file, taps "Start", and asserts on `output.ndjson`. Tests of code that runs while the app starts use `run_frooky_spawn`, which lets frooky spawn the app (`-f`) and taps nothing. frooky gets `-D <serial>` when `ANDROID_SERIAL` is set, else `-U`.

```bash
uv run scripts/target_apps.py build -p android   # builds Android apps (cached; --gadget for Gadget, -c for clean build)
uv run scripts/devices.py install --platform android   # installs built APKs where missing or outdated (`delete` to uninstall)
uv run scripts/compile_agent.py --dev && uv sync   # the host must bundle the current agent
uv run scripts/devices.py test-integration -k <pattern>   # -d <id> | --platform android|ios | -a, --appium <ip>[:<port>]; other args go to pytest
```

- The script chooses the device like adb (`-s <serial>`, else `$ANDROID_SERIAL`, else the only attached one; `-a` runs Android and iOS in parallel while serializing multiple Android devices on the shared `adb` server unless `-j N` is passed explicitly, and prints a summary) and passes it to the tests as `ANDROID_SERIAL` (with distinct `APPIUM_SYSTEM_PORT` values across multiple Android devices), so frooky, frida, adb and Appium all use that device. Plain `pytest tests/host/integration/android` works too, with `ANDROID_SERIAL` set when several devices are attached.
- Appium is `$APPIUM_URL`, else `127.0.0.1:4723`; `--appium <ip>[:<port>]` overrides it. The script stops right away if Appium isn't reachable.
- `uv run scripts/target_apps.py build -p android <app>` and `uv run scripts/devices.py install <app> -d <id>` narrow building and installing to one app or device (`-c` on `target_apps.py build` forces a clean rebuild). `uv run scripts/devices.py delete [<app>] -d <id>` uninstalls them.
- Package ids are `<target-app with - replaced by _>.frooky.target.app`, e.g. `value_passing_java.frooky.target.app`.
- Test methods in the target app live in `tests/target-apps/android/<app>/MastgTest.kt` (or the C sources for `value-passing-native`). Assertions compare against the literal values in those files, so change both together.
- Fixtures (`run_frooky`, `run_frooky_spawn`, `find_matched_events`, `count_matched_events`) are in `tests/host/integration/conftest.py`. `output.ndjson` is NDJSON: each line is one event object.
- The fixtures wait for states, not for times: the app's main activity has the focus in the expected process (`dumpsys window`), `mastgTest()` logged `mastgTest started` and `mastgTest finished` (logcat tag `frooky-target`), and frooky exited on Ctrl+C, which writes every queued event. Their timeouts only detect a hang. Use these gates in new fixtures instead of a `time.sleep()`.

## 4. Manual end-to-end check

```bash
uv run scripts/compile_agent.py --dev
uv run frooky -U -f <package> -e -vv hooks.yaml   # Android (-e prints events, -vv adds agent debug logs)

# iOS Gadget target (Simulator or physical device): start/recover the app via Appium first if stopped or crashed
uv run scripts/devices.py restart -d ios-simulator
uv run frooky -H host.docker.internal:27042 -n Gadget -e -vv hooks.yaml
```

## Troubleshooting

- `(N waiting)` in the status bar (`Hooks ready: …` when output is piped): the class or module isn't loaded yet, or its name is wrong. Waiting hooks are installed when it loads, e.g. after pressing "Start". Check the name with `frida -U <app>` → `Java.use("...")`. `(N not found)` means the class or module was found but the method or symbol wasn't.
- `unable to connect to remote frida-server`, a version-mismatch error, or the app crashing with `Agent connection closed unexpectedly` right after spawn: run `uv run scripts/devices.py prepare` to install a current frida-server.
- Appium session errors in integration tests: the host relay can drop connections, and the tests retry a few times. Check that Appium is running on the host (`curl $APPIUM_URL/status`) and that the required driver (`uiautomator2` or `xcuitest`) is installed on the host (`appium driver list --installed`).
- **Agent changes have no effect:** `frooky/agent/dist/agent-<platform>.js` is stale. Rebuild it.
- **Import errors or the wrong `frooky`:** `which frooky` must point into the venv, not a global install.
- **Hook file rejected:** the Python host validates hook files against `frooky/frooky-config.schema.json` in `frooky/runner/config.py` (see the `write-hook-file` skill).
- **Hooks not firing:** run `frooky -vv` for agent debug logs. Hooks whose class or module hasn't loaded show up as `waiting` in the status bar; they are installed when it loads, so a waiting hook usually means a misspelled name or code the app hasn't run yet.
- **Cannot connect or cannot hook:** check each layer in order:

  ```bash
  adb devices                                  # 1. device listed as "device" (not "offline"/"unauthorized")
  adb shell 'ps -A | grep -i frida'            # 2. frida-server runs (binary may be named e.g. frida-server-17.17.0)
  frida-ps -U | head -3                        # 3. host frida can talk to it (lists processes)
  frida --version                              # 4. compare with the server version:
  adb shell 'for f in /data/local/tmp/frida-server*; do $f --version; done'
  frida-ps -Uai | grep <package>               # 5. target app installed ("-" in the PID column = not running)
  adb shell pidof <package>                    # 6. app running, only needed for attach (-n/-p), not spawn (-f)
  ```

  If step 2 or 3 fails, run `uv run scripts/devices.py prepare` (or `prepare_android_devices.py`): it installs and starts the newest frida-server with the host frida's major version. A server of another major version can't talk to the host, and an older server can crash the app on newer Android versions. Android test apps are built with `uv run scripts/target_apps.py build -p android` and installed with `uv run scripts/devices.py install`; their package ids are `<app with - replaced by _>.frooky.target.app`.
