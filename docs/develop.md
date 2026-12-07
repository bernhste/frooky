# Development / Local Testing

This document describes how to set up a local development environment for the repository on Linux or macOS. The [devcontainer](../.devcontainer/) comes with the build and test tools installed, except for `adb` and Appium, which run on the host (managed by `.devcontainer/host-services.sh`); the host unit tests also run on Windows.

## Prerequisites

- Python 3.12 or later and [uv](https://docs.astral.sh/uv/), which manages the virtual environment and the dependencies
- Node.js 26 (LTS) with `npm`, to compile the agent (`scripts/compile_agent.py` runs `npm ci`) and run its tests
- For the integration tests: Appium 4 (`npm install -g "appium@4"`) with the `uiautomator2` driver for Android (`appium driver install "uiautomator2@^10"`, started with `--allow-insecure=uiautomator2:adb_shell`) and, on macOS, the `xcuitest` driver for iOS (`appium driver install "xcuitest@^13"`). Check installed drivers with `appium driver list --installed` (see `.github/scripts/android/install-appium.sh` and `.github/scripts/ios/install-appium.sh`). With the devcontainer, install `adb` and Appium with its drivers (plus `socat` on Linux) on the host: VS Code runs `.devcontainer/host-services.sh start` on startup, which checks these requirements and warns if any are missing.
- A physical device or emulator with `frida-server` for rooted testing (common for Android)
- Frida Gadget only for jailed/non-root scenarios

## Running the CLI locally

1. **Sync dependencies and install frooky in editable mode**:

   ```bash
   uv sync
   ```

   This creates a virtual environment at `.venv` with all dependencies installed.

2. **Compile the frooky agent**:

   ```bash
   uv run scripts/compile_agent.py --dev
   ```

3. **Run the CLI**:

   Run `frooky` directly using `uv run`:

   ```bash
   uv run frooky --help
   ```

   Or activate the virtual environment:

   ```bash
   source .venv/bin/activate
   which frooky
   ```

   The output should be a path within `.venv`, typically ending with `.venv/bin/frooky`.

## Testing

The project consists of two testable components: a Frida agent written in TypeScript and a Python host.

The agent has its own dedicated unit tests that run directly on a target device, as the agent's functionality is tied to the runtime environment Frida operates in.

The host has unit tests in `tests/host/unit`, which need no device (`uv run pytest tests/host/unit`), and integration tests in `tests/host/integration`, which run frooky with the agent against the target apps on a device.

The following chapters describe how to write tests and target apps the tests should run against.

### Building Target App

Tests usually require a target app which implements the feature that should be tested.

You find them in the folder `tests/target-apps`, together with [instructions](../tests/target-apps/README.md) how to build them.

### Installing the Target App

[`sync_target_apps.py`](#sync_target_appspy) builds the Android apps and installs the latest build on every attached device:

```bash
uv run scripts/sync_target_apps.py
```

To build and install one app with the Makefile instead, see [Target Apps](../tests/target-apps/README.md):

```bash
cd tests/target-apps/android
make build TARGET_APP=<name>
make uninstall TARGET_APP=<name>
make install TARGET_APP=<name>
```

> [!NOTE]
> The tests also need a running frida-server on the device, which [`prepare_android_devices.py`](#prepare_android_devicespy) sets up.

### Running Agent Tests

The agent's unit tests are the `*.test.ts` files next to the code in `frooky/agent/src/`. They use [frida-test](https://www.npmjs.com/package/frida-test) (`describe`, `it`, `expect`) and run inside a live app process on a device, so `Java.use`, `Process` and `Module` work in them. They can't run without a device.

Install the Node.js dependencies once, and again after `package-lock.json` changes:

```bash
cd frooky/agent
npm ci
```

Then run the tests from `frooky/agent`:

```bash
npm run test:android -- -U                 # the USB device or emulator
npm run test:android -- -D emulator-5554   # one of several devices (serials: scripts/list_android_devices.py)
FRIDA_TEST_APP=com.android.dialer npm run test:android -- -U   # an image without the Google dialer, e.g. Android 12
```

- The device needs a running frida-server, which [`prepare_android_devices.py`](#prepare_android_devicespy) sets up.
- The tests run in `$FRIDA_TEST_APP`, default `com.google.android.dialer`. frida-test spawns the app, so it doesn't have to be running.
- frida-test takes the device like frida does: `-U`, `-D <serial>`, or `$FRIDA_DEVICE`. Without any of them it uses `$FRIDA_HOST`, else the local device, so pass `-U` or `-D`.
- Other arguments go to frida-test, e.g. `npm run test:android -- -U -t 300 -o out.json` lowers the timeout from 600 to 300 seconds and writes a JSON report.
- To run the tests on every attached device, use [`platform_check.py`](#checking-a-new-platform) with `--skip unit,integration`. It picks the dialer per device.

`npm run test:android` is `npm run frida-test:android` (`frida-test -f ${FRIDA_TEST_APP:-com.google.android.dialer}`, see `package.json`) with every test file under `src/android`, `src/shared` and `src/native` and the tests of `src/FrookyAgent.ts`, none of `src/ios`; the iOS scripts run the same ones but those of `src/ios` instead of `src/android`. To run only some files while iterating, pass the paths to `frida-test:android`, and to run only some tests of them, a regex for their names with `-g`. It matches the titles of a test's `describe()` blocks and its own, joined by spaces, case-insensitively; frida-test reports the other tests as skipped:

```bash
npm run frida-test:android -- -U ./src/shared/utils.test.ts ./src/android/decoders
npm run frida-test:android -- -U -g "toHex\(\)" ./src/shared   # only the tests of describe("toHex()")
```

A failed comparison (`toBe`, `toEqual`, `toMatch`, `toMatchObject`, `toHaveBeenCalledWith`, ...) shows a diff of the expected and received values, and the JSON report of `-o` has, for every test, its file and line (`location`) and what it logged with `console.*` (`output`). In CI, `.github/scripts/summarize-test-results.py` shows both for each failed test, links it to its line and annotates the line.

frida-test caches the bundle in `.frida-test-cache/` and compiles again when a TypeScript file, `tsconfig.json` or the lockfile changes.

frida-test bundles the test files and the agent code they import on its own, so the agent tests don't need `npm run build:dev:android` first. The host and the integration tests do, because they load `dist/agent-android.js`.

iOS support is in beta: `npm run build:dev:ios` builds `dist/agent-ios.js`, and `npm run build:watch:ios` a standalone agent for the `frida` CLI. The iOS agent tests run with `npm run test:ios:simulator`, see [Testing on iOS](#testing-on-ios-beta).

### Writing Agent Tests

Put the test next to the code it tests, e.g. `src/shared/utils.test.ts` for `src/shared/utils.ts`. `npm run test:android` picks it up without registering it anywhere. `describe`, `it` and `expect` are globals, typed through `frida-test` in `tsconfig.json`:

```ts
import { wildcardPatternToRegExp } from "./utils";

describe("wildcardPatternToRegExp()", () => {
  it("matches '*' against exactly one dot-separated segment", () => {
    expect("org.owasp.network.HttpClient").toMatch(wildcardPatternToRegExp("org.owasp.*.HttpClient"));
  });
});
```

Assert on the values themselves, so a failure shows them: `expect(name).toMatch(/^ACTION_/)`, `expect(hooks).toHaveLength(1)`, `expect(names).toContain("int")` or `expect(decoder).toBeInstanceOf(ArrayDecoder)`, not `expect(...).toBe(true)` on a comparison, which only reports `Expected false to be true`. `toEqual()` compares Frida's `NativePointer`, `Int64` and `UInt64` by value, `ArrayBuffer`s by their bytes and errors by name and message, so `expect(hook.symbolAddress).toEqual(libc.getExportByName("atoi"))` shows both addresses when it fails. Java and ObjC wrappers are equal only when they refer to the same object; to compare their contents, compare e.g. `a.toString()` or call `a.equals(b)`.

The test app is a system app, not one of the target apps. A test that needs a specific Java method or native function belongs in an integration test against a [target app](#building-target-app).

### Running Tests in VS Code

The **Testing** view of VS Code lists all tests below `tests/`. It needs the [Python extension](https://marketplace.visualstudio.com/items?itemName=ms-python.python), which the devcontainer installs.

| Folder in the view | Tests                                        |
| ------------------ | -------------------------------------------- |
| `host/unit`        | `tests/host/unit`, no device needed          |
| `host/integration` | `tests/host/integration`                     |
| `agent/unit`       | the `*.test.ts` files in `frooky/agent/src/` |

The agent tests stay next to the agent code. The pytest plugin `tests/agent/unit/frida_test.py`, which the `conftest.py` in the repository root loads, lists every `it()` of them as a pytest test, named after its `describe()` blocks, e.g. `Utils > toHex() > returns '0x' for an empty array`. The same works on the command line:

```bash
uv run pytest tests/agent/unit                 # all agent tests
uv run pytest tests/agent/unit -k "toHex"      # some of them
uv run pytest "frooky/agent/src/shared/utils.test.ts::Utils > toHex() > returns '0x' for an empty array"
```

- All selected agent tests run in one frida-test run through `npm run frida-test:android`, on `$FRIDA_DEVICE`, else `$ANDROID_SERIAL`, else the USB device (`-U`). Set `FRIDA_TEST_APP=com.android.dialer` on images without the Google dialer.
- The view lists the test files `npm run test:android` runs, so none of `src/ios`.
- Only the selected tests run: frida-test gets their files and a `-g` pattern of their names. A failure shows the diff of the expected and received values, and what the test logged under `Captured agent log`.
- The tests are found by reading the source, not by running it: a `describe(`, `it(`, `itOnAndroid(` or `itOnIos(` has to start its line and have its title on the same line. A title with `${...}` is one test in the view and passes if every test it creates passes. The results are matched to the tests by the file and line frida-test reports.
- `uv run pytest` without a path runs everything below `tests/`, so the agent tests too.

## Testing on iOS (Beta)

iOS support is in beta and not yet fully tested, so expect some of these tests to fail. They need a Mac with Xcode; the devcontainer can't run them. Swift hooks need an arm64 process, i.e. a simulator on an Apple silicon Mac or a device.

In the iOS Simulator, apps run as processes of the Mac, so Frida reaches them through the local device (`frooky` without `-U`) and needs no frida-server. Frida can't spawn simulator apps: `frooky -f <bundle id>` launches the app with `xcrun simctl launch` and attaches once it runs, so hooks miss what the app does while it starts. frooky and `npm run test:ios:simulator` attach to simulator apps without Frida's exit monitor (`exit_monitor=False` in `frooky/runner/simulator.py`, frida-test's `--disable-exit-monitor`): it hooks `_exit`, which Frida doesn't resolve through the nested re-exports of the simulator's libSystem, so it hooks NULL and crashes the app as soon as the agent loads ([frida/frida#3800](https://github.com/frida/frida/issues/3800)). Attaching to the processes of the simulator may need the developer mode of macOS (`sudo DevToolsSecurity -enable`).

Build the target app and install it in the booted simulator:

```bash
xcrun simctl boot "iPhone 16"     # any iOS simulator, if none is booted
cd tests/target-apps/ios
make build TARGET_APP=value-passing   # writes dist/value-passing.app
make install TARGET_APP=value-passing
```

`make build-all` and `make install-all` also build and install `value-passing-release`, the same app as a stripped Release build, which `tests/host/integration/ios/test_stripped_app.py` runs. An app's `app.mk` sets its build configuration and extra build settings.

Then, from `frooky/agent` and the repository root:

```bash
npm run test:ios:simulator                                        # the agent tests, in the target app
uv run pytest tests/host/integration/ios                          # the integration tests
```

- `npm run test:ios:simulator` runs the tests of `src/ios`, and those of `src/shared`, `src/native` and `src/FrookyAgent.ts` that `npm run test:android` runs too: the native and shared code is the same on both platforms. Tests of what only one platform has, e.g. bionic, the Android linker or ELF sections, are registered on that platform only (`itOnAndroid()`, `itOnIos()` in `src/shared/testSupport.ts`). It launches `$FRIDA_TEST_APP` in the booted simulator with `xcrun simctl launch` and runs frida-test on its PID on the local device (`-D local --disable-exit-monitor -p <pid>`), as frida-test can't spawn simulator apps. With several booted simulators, `booted` is one of them; boot only one. `npm run test:ios -- -U` spawns the app on a USB device instead, which needs a jailbroken device with frida-server. `FRIDA_TEST_APP` defaults to the target app, `value_passing.frooky.target.app`, whose Swift types the Swift hook tests hook; in another app they fail.
- The integration tests use the simulator through the local device and Appium with the `xcuitest` driver (`appium driver install "xcuitest@^13"`). `IOS_FRIDA_DEVICE=<id>` runs them on another Frida device instead, e.g. a USB device; on Linux they run only with it and are skipped otherwise.
- The first Appium session builds WebDriverAgent, which can outlast the XCUITest driver's start timeout. `WDA_DERIVED_DATA_PATH=<dir>` starts a WebDriverAgent built into that DerivedData folder beforehand instead, as CI does with `.github/scripts/ios/build-webdriveragent.sh <simulator UDID> <dir>`. CI caches the build under the key of `webdriveragent-cache-key.sh` and only builds again when the driver's WebDriverAgent, Xcode, the simulator's iOS version or the build script change.
- The `# Expected` events of `docs/examples/ios/` are derived from the target app's source and say `(iOS beta, not yet fully tested)`. Correct them against a real run and drop that note.
- [Swift Calling Convention](./swift-abi.md) has the rules by which frooky finds where a Swift function gets its values, for any type, the measurements in the simulator and on a device that checked them, and where the Swift bridge falls short. `npm run probe:ios:simulator` measures again with the Frida script in `frooky/agent/probes/ios/`, a diagnostic for new rules and platforms, not a test and not needed to hook anything.

## Development Scripts

The scripts in `scripts/` set up Android devices and run the tests on one or several of them. Run them with `uv run` from the repository root. Each one prints its options with `--help`. What several of them need, such as reading `adb devices`, checking Appium and the target apps' package ids, is in `scripts/_android.py`.

They reach the devices through adb and honor `ADB_SERVER_SOCKET`, so they also work from the devcontainer, where adb runs on the host. Most of them choose devices like adb does:

- `-s <serial>` picks a device. For `prepare_android_devices.py`, `sync_target_apps.py` and `platform_check.py` you can repeat it.
- Without `-s`, the setup scripts and `platform_check.py` work on every attached device. `run_integration_tests.py` uses `$ANDROID_SERIAL`, else the only attached device, and needs `-a` to run on all of them.

A typical session with several emulators:

```bash
uv run scripts/list_android_devices.py       # which serial is which Android version
uv run scripts/prepare_android_devices.py    # root and frida-server on every device
uv run scripts/sync_target_apps.py           # build and install the target apps everywhere
uv run scripts/run_integration_tests.py -s emulator-5556 -k early_hooking
```

### list_android_devices.py

Prints the serial, state, Android version, API level, ABI and model of every device that `adb devices` lists, sorted by API level. Use it to find the serial for `-s`:

```console
$ uv run scripts/list_android_devices.py
SERIAL         STATE   ANDROID  API  ABI        MODEL
emulator-5562  device  12       31   arm64-v8a  sdk_gphone64_arm64
emulator-5554  device  15       35   arm64-v8a  sdk_gphone16k_arm64
emulator-5558  device  17       37   arm64-v8a  sdk_gphone16k_arm64
```

Offline or unauthorized devices are listed with their state but without properties.

### prepare_android_devices.py

Sets up each device for frooky:

1. Gets root, with `adb root` or else `su`.
2. Sets SELinux to permissive.
3. Installs the newest frida-server with the host frida's major version to `/data/local/tmp/frida-server-<version>`.
4. Stops frida-servers of other versions and starts that one.
5. Checks that frida can reach it.

Within a major version, client and server are compatible, and newer servers carry fixes for newer Android versions. Downloads are cached in `~/.cache/frooky/frida-server/`. The script is safe to rerun. Run it again after restarting an emulator, because frida-server doesn't survive a restart.

CI prepares its emulators with this script too. It passes `--frida-version` with the host frida's version, so the script doesn't need to ask the GitHub API for the newest release, and it keeps the download cache between runs.

```bash
uv run scripts/prepare_android_devices.py                            # every attached device
uv run scripts/prepare_android_devices.py -s emulator-5554           # one device
uv run scripts/prepare_android_devices.py --frida-version 17.19.0    # a specific frida-server
```

```console
===== emulator-5554 =====
  ok    connected, Android 15, arm64-v8a
  ok    adbd runs as root
  ok    SELinux Permissive
  ok    /data/local/tmp/frida-server-17.22.0 installed
  ok    frida-server 17.22.0 running
  ok    frida connects (access: full)
===== Summary =====
ready   emulator-5554
```

Run it when frida reports `unable to connect to remote frida-server` or `Need Gadget to attach on jailed Android`, or when the app crashes right after spawn with `Agent connection closed unexpectedly`.

### sync_target_apps.py

Builds the Android [target apps](../tests/target-apps/README.md) with the Makefile in `tests/target-apps/android`. Then, on each device, it compares the SHA-256 of the installed APK with `dist/<app>.apk`. An app that is missing or differs is uninstalled, so nothing of the old build remains, and installed again. Apps that are up to date are left alone.

```bash
uv run scripts/sync_target_apps.py                                # all apps, all devices
uv run scripts/sync_target_apps.py value-passing-native           # one app
uv run scripts/sync_target_apps.py -s emulator-5554 -s emulator-5556
uv run scripts/sync_target_apps.py -c                             # clean build
```

Builds are incremental: they copy the sources over the previous build. Use `-c` after changing an app's `build.gradle.kts.*` or `AndroidManifest.xml` or removing a source file.

### run_integration_tests.py

Runs the Android integration tests in `tests/host/integration/android` with pytest. It passes the device to the tests as `ANDROID_SERIAL`, so frooky, frida, adb and Appium all use the same device. Arguments it doesn't know go to pytest. Without a test path, it runs the whole folder.

The integration tests only cover what needs the host, the agent and a real app together: the CLI and Frida options, `--watch`, the events of one run end to end, timing while the app starts or loads libraries, and the examples on framework and system APIs. A single hook-file feature or decoder is tested by the agent tests (see [Running Agent Tests](#running-agent-tests)), and the host unit tests check that every file in `docs/examples/` is a valid hook file.

```bash
uv run scripts/run_integration_tests.py -k early_hooking                    # the only attached device or $ANDROID_SERIAL
uv run scripts/run_integration_tests.py -s emulator-5554 -k early_hooking   # one of several devices
uv run scripts/run_integration_tests.py -a -x                             # every device, stop each run at the first failure
uv run scripts/run_integration_tests.py tests/host/integration/android/test_frida_flags.py
uv run scripts/run_integration_tests.py --appium 192.168.1.10             # another Appium server (default port 4723)
```

- With `-a`, the tests run once per device, one after another. The script then prints a summary and fails if any device failed.
- The Appium server is `--appium <ip>[:<port>]`, else `$APPIUM_URL`, else `127.0.0.1:4723`. The script stops right away if Appium isn't reachable.
- The tests need the target apps (`sync_target_apps.py`), a running frida-server (`prepare_android_devices.py`) and a current agent (`uv run scripts/compile_agent.py --dev && uv sync`).
- A failed test saves a screenshot of the device to `test-failures/<test>.png` and, if an app crashed, the crash log to `test-failures/<test>.crash.txt`. The test's output also shows the crash log and the focused window. In CI, the folder is part of the `test-results-android-api<level>` artifact.

Plain pytest works too. With several devices attached, set `ANDROID_SERIAL`:

```bash
ANDROID_SERIAL=emulator-5554 uv run pytest tests/host/integration/android -k early_hooking
```

### platform_check.py

Runs every test suite on the host and on every device and writes a report. See [Checking a New Platform](#checking-a-new-platform).

```bash
uv run scripts/platform_check.py                                   # host and every attached device
uv run scripts/platform_check.py -s emulator-5554 --skip unit      # one device, without the host unit tests
uv run scripts/platform_check.py --skip agent -k early_hooking       # only some integration tests
uv run scripts/platform_check.py --adb-host 192.168.1.20 --appium 192.168.1.20   # adb and Appium on another machine
```

The agent tests aren't in `scripts/`: run them with `npm run test:android -- -D <serial>` in `frooky/agent`, or on every device with `platform_check.py --skip unit,integration`.

## Checking a New Platform

To check frooky on a host OS, Android version or device it hasn't been tested on, run:

```bash
uv run scripts/platform_check.py
```

It records the host (OS, architecture, Python, Node, Frida) and each device (Android version, API level, architecture), builds the agent, runs the host unit tests, and then runs the agent tests and the Android integration tests on every attached device, one after another. `-s <serial>` checks only that device and can be repeated; `uv run scripts/list_android_devices.py` shows which serial belongs to which Android version and model. The report is written to `.platform-check/<timestamp>/report.md` with a section per device, together with the test results (`<serial>/`) and the full logs. Attach the folder to an issue or PR.

- Requires a running `frida-server` on each device: `uv run scripts/prepare_android_devices.py` installs and starts it.
- The integration tests also need Appium (`APPIUM_URL`) and the target apps: `uv run scripts/sync_target_apps.py` builds and installs them. Without them, the step is skipped and the report says why.
- On a device without the Google dialer, the agent tests run in `com.android.dialer` (`FRIDA_TEST_APP`).
- `--skip unit,agent,integration` skips steps, `-k <pattern>` runs only the matching integration tests.
- `--adb-host <ip>[:<port>]` uses the adb server on another machine (default port 5037), `--appium <ip>[:<port>]` the Appium server (default: `$APPIUM_URL`, else `127.0.0.1:4723`), and `--out <dir>` writes the report elsewhere.

frooky only supports 64-bit app processes (`arm64`, `x86_64`). The agent refuses to start in a 32-bit process.

### CI

A push runs the tests on Linux with Python 3.14 for the host unit tests, x86_64 emulators with API 34 and 35 (Android 14 and 15) for the Android agent and integration tests, and an iOS Simulator on a macOS runner for the iOS ones (beta). A pull request from a fork runs the same, with the host unit tests on every OS and Python version; a pull request from a branch of this repository runs nothing extra, its pushes are tested already. A manual run (`workflow_dispatch`) of an Android workflow tests API 29 and 31 to 36, or the levels given.

**Verify frooky host** runs on every push. The emulator and simulator workflows run only when a file their tests use changes, as listed in the `paths:` of each workflow, e.g. a change to `frooky/agent/src/ios/` runs no Android tests, a change to an Android example runs only **Test host Android**, and a change to Markdown files alone runs none of them. When a test starts to depend on another file, add it there.

The target apps are cached: their build runs only when the app's sources, its build workflow (`build-target-apps-android.yml`, `build-target-apps-ios.yml`) or the newest commit of the upstream base app change. For iOS, a Linux job looks the apps up, so a cached build takes no macOS runner.

Until a Frida release has the fix, the iOS workflows use Frida built from source with a fix for attaching to the Simulator's apps: released Frida from 17.15.0 on crashes them as it attaches ([frida/frida#3800](https://github.com/frida/frida/issues/3800)). `build-frida-ios-simulator.yml` builds the Python and Node.js bindings of the `frida` version of `frooky/agent/package-lock.json` with the frida-gum branch of the fix, and caches them like the target apps. The build is signed ad hoc, which macOS lets only root attach with, so the `use-frida-ios-simulator` action installs it and runs frooky and frida-test as root, with their `xcrun simctl` calls as the runner's user. The header of `build-frida-ios-simulator.yml` lists what to remove to go back to released Frida.

**Verify frooky host** also runs the static checks, which you can run locally from `frooky/agent` after `npm ci`:

```bash
npm run typecheck      # tsc --noEmit over the whole agent project, including the *.test.ts files and scripts/
npm run format:check   # Prettier on the TypeScript, JavaScript, JSON and Markdown files of the repository; `npm run format` fixes them
npm run lint:md        # markdownlint with .markdownlint.json
```

It also checks that the generated schemas are up to date and builds the standalone agent (`node build.js android -t frida`) with every hook file in `docs/examples/`.

To test the other configurations, run the workflows manually under **Actions → Run workflow**:

- **Verify frooky host**: host unit tests on Linux, macOS and Windows, each with Python 3.12 and 3.14.
- **Test agent Android** and **Test host Android**: emulators with API 29 and 31 to 36, or the levels given as a comma-separated list, e.g. `36` or `29, 36`.
- **Test agent iOS** and **Test host iOS** (beta): the agent and integration tests in an iOS Simulator on a macOS runner, against the target app that **Build iOS target apps** builds. They also run on a push.
