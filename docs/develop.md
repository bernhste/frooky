# Development / Local Testing

This document describes how to set up a local development environment for the repository on Linux or macOS. The [devcontainer](../.devcontainer/) comes with the build and test tools installed, except for `adb` and Appium, which run on the host (managed by `.devcontainer/host-services.sh`); the host unit tests also run on Windows.

<!-- TOC -->

- [Prerequisites](#prerequisites)
- [Running the CLI locally](#running-the-cli-locally)
- [Testing](#testing)
  - [Tested Environments](#tested-environments)
  - [Overview](#overview)
  - [Building and Installing Target Apps](#building-and-installing-target-apps)
  - [Running Agent Tests](#running-agent-tests)
  - [Writing Agent Tests](#writing-agent-tests)
  - [Running Tests in VS Code](#running-tests-in-vs-code)
- [Testing on iOS](#testing-on-ios)
  - [1. Native macOS Simulator (`fridaMode: local`, no Gadget)](#1-native-macos-simulator-fridamode-local-no-gadget)
  - [2. Devcontainer + iOS Simulator or Physical Device (`fridaMode: gadget`)](#2-devcontainer--ios-simulator-or-physical-device-fridamode-gadget)
  - [Notes on iOS Tests](#notes-on-ios-tests)
- [Development Scripts](#development-scripts)
  - [Remote Devices (`frooky-devices.yaml`)](#remote-devices-frooky-devicesyaml)
  - [target_apps.py](#target_appspy)
  - [devices.py](#devicespy)
  - [benchmark_hooks.py](#benchmark_hookspy)
  - [benchmark_install.py](#benchmark_installpy)
  - [benchmark_load.py](#benchmark_loadpy)
  - [stress_startup.py](#stress_startuppy)
  - [prepare_android_devices.py](#prepare_android_devicespy)
  - [CI](#ci)
  - [Releases](#releases)

<!-- /TOC -->

## Prerequisites

- Python 3.12 or later and [uv](https://docs.astral.sh/uv/), which manages the virtual environment and the dependencies
- Node.js 26 (LTS) with `npm`, to compile the agent (`scripts/compile_agent.py` runs `npm ci`) and run its tests
- For the integration tests: Appium 4 (`npm install -g "appium@4"`) with the `uiautomator2` driver for Android (`appium driver install "uiautomator2@^10"`, started with `--allow-insecure=uiautomator2:adb_shell`) and, on macOS, the `xcuitest` driver for iOS (`appium driver install "xcuitest@^13"`). Check installed drivers with `appium driver list --installed` (see `.github/scripts/android/install-appium.sh` and `.github/scripts/ios/install-appium.sh`). With the devcontainer, install `adb` and Appium with its drivers (plus `socat` on Linux, and `gum-graft` on macOS when building for physical iOS devices) on the host: VS Code runs `.devcontainer/host-services.sh start` on startup, which checks these requirements and warns if any are missing.
- A physical device or emulator with `frida-server` for rooted testing (common for Android)
- Frida Gadget for jailed/non-root iOS devices and for reaching an iOS Simulator or device from inside the devcontainer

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

### Tested Environments

| Platform                                                               | Version                           | Frida mode                                            |
| ---------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------- |
| Android emulator (`google_apis`, arm64 and x86_64)                     | Android 12 to 16 (API 31 to 36)   | `frida-server` (rooted)                               |
| Android emulator on GitHub Actions (`google_apis`, x86_64)             | Android 15 and 16 (API 35 and 36) | `frida-server` (rooted)                               |
| iOS Simulator on GitHub Actions (Avrea `avrea-macos-26-8-vcpu`, arm64) | iOS 26.5, Xcode 26.6              | Local (no Gadget)                                     |
| iOS Simulator (iPhone 18) on a Mac                                     | iOS 27.2 and 27.3                 | Local (no Gadget), and Gadget (from the devcontainer) |
| iPhone SE (2nd generation), not jailbroken                             | iOS 27.2 and 27.3                 | Frida Gadget, grafted with `gum-graft`                |

Android 17 isn't supported yet: with Frida 17.31.1, a debuggable app crashes once a hooked Java method runs, and when Frida spawns it. To check it with a newer Frida, run the [agent tests](#running-agent-tests) and the integration tests on its emulator.

### Overview

The project consists of two testable components: a Frida agent written in TypeScript and a Python host.

The agent has its own dedicated unit tests that run directly on a target device, as the agent's functionality is tied to the runtime environment Frida operates in.

The host has unit tests in `tests/host/unit`, which need no device (`uv run pytest tests/host/unit`), and integration tests in `tests/host/integration`, which run frooky with the agent against the target apps on a device.

The following chapters describe how to write tests and target apps the tests should run against.

### Building and Installing Target Apps

[`scripts/target_apps.py`](#target_appspy) builds the target apps (reusing cached artifacts and Gradle/Xcode build directories by default, or `-c` for a clean build), and [`scripts/devices.py`](#devicespy) installs or deletes them on attached devices:

```bash
uv run scripts/target_apps.py build -p android           # Android without Gadget (cached)
uv run scripts/target_apps.py build -p android --gadget  # Android with Frida Gadget
uv run scripts/devices.py install --platform android     # install built APKs on attached Android devices
uv run scripts/devices.py delete --platform android      # uninstall target apps from attached Android devices
```

You can find the target app sources in `tests/target-apps`, together with [details on how they are structured](../tests/target-apps/README.md). To invoke the underlying `Makefile` directly instead:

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

Then run the tests from `frooky/agent` (with `value-passing-java` [built and installed](#building-and-installing-target-apps) on the device):

```bash
npm run test:android -- -U                 # the USB device or emulator
npm run test:android -- -D emulator-5554   # one of several devices (serials: scripts/devices.py list)
```

- The device needs a running frida-server, which [`prepare_android_devices.py`](#prepare_android_devicespy) sets up, and `value-passing-java` installed (`uv run scripts/target_apps.py build -p android value-passing-java && uv run scripts/devices.py install value-passing-java`).
- The tests run in `$FRIDA_TEST_APP`, default `value_passing_java.frooky.target.app`. frida-test spawns the app, so it doesn't have to be running.
- frida-test takes the device like frida does: `-U`, `-D <serial>`, or `$FRIDA_DEVICE`. Without any of them it uses `$FRIDA_HOST`, else the local device, so pass `-U` or `-D`.
- Other arguments go to frida-test, e.g. `npm run test:android -- -U -t 300 -o out.json` lowers the timeout from 600 to 300 seconds and writes a JSON report.
- To run the tests on every attached device, use `uv run scripts/devices.py test-agent -a` (alias `test-unit`). It verifies that the target app is installed on Android and restarts Gadget apps via Appium on iOS.

`npm run test:android` is `npm run frida-test:android` (`frida-test -f ${FRIDA_TEST_APP:-value_passing_java.frooky.target.app}`, see `package.json`) with every test file under `src/android`, `src/shared`, `src/gum` and `src/native` and the tests of `src/FrookyAgent.ts`, none of `src/ios`; the iOS scripts run the same ones but those of `src/ios` instead of `src/android`. To run only some files while iterating, pass the paths to `frida-test:android`, and to run only some tests of them, a regex for their names with `-g`. It matches the titles of a test's `describe()` blocks and its own, joined by spaces, case-insensitively; frida-test reports the other tests as skipped:

```bash
npm run frida-test:android -- -U ./src/shared/utils.test.ts ./src/android/decoders
npm run frida-test:android -- -U -g "toHex\(\)" ./src/shared   # only the tests of describe("toHex()")
```

A failed comparison (`toBe`, `toEqual`, `toMatch`, `toMatchObject`, `toHaveBeenCalledWith`, ...) shows a diff of the expected and received values, and the JSON report of `-o` has, for every test, its file and line (`location`) and what it logged with `console.*` (`output`). In CI, `.github/scripts/summarize-test-results.py` shows both for each failed test, links it to its line and annotates the line.

frida-test caches the bundle in `.frida-test-cache/` and compiles again when a TypeScript file, `tsconfig.json` or the lockfile changes.

frida-test bundles the test files and the agent code they import on its own, so the agent tests don't need `npm run build:dev:android` first. The host and the integration tests do, because they load `dist/agent-android.js`.

For iOS, `npm run build:dev:ios` builds `dist/agent-ios.js` (bundling `frida-objc-bridge` and the `frida-swift-bridge` v4 preview, `4.0.0-preview.1`), and `npm run build:watch:ios` a standalone agent for the `frida` CLI. The iOS agent tests run with `npm run test:ios:simulator`, see [Testing on iOS](#testing-on-ios).

### Writing Agent Tests

Put the test next to the code it tests, e.g. `src/shared/utils.test.ts` for `src/shared/utils.ts`. `npm run test:android` picks it up without registering it anywhere. `describe`, `it` and `expect` are globals, typed through `frida-test` in `tsconfig.json`:

```typescript
import { wildcardPatternToRegExp } from "./utils";

describe("wildcardPatternToRegExp()", () => {
  it("matches '*' against exactly one dot-separated segment", () => {
    expect("org.owasp.network.HttpClient").toMatch(wildcardPatternToRegExp("org.owasp.*.HttpClient"));
  });
});
```

Assert on the values themselves, so a failure shows them: `expect(name).toMatch(/^ACTION_/)`, `expect(hooks).toHaveLength(1)`, `expect(names).toContain("int")` or `expect(decoder).toBeInstanceOf(ArrayDecoder)`, not `expect(...).toBe(true)` on a comparison, which only reports `Expected false to be true`. `toEqual()` compares Frida's `NativePointer`, `Int64` and `UInt64` by value, `ArrayBuffer`s by their bytes and errors by name and message, so `expect(hook.address).toEqual(libc.getExportByName("atoi"))` shows both addresses when it fails. Java and ObjC wrappers are equal only when they refer to the same object; to compare their contents, compare e.g. `a.toString()` or call `a.equals(b)`.

Although `value-passing-java` hosts the Android unit tests so they run in a predictable idle process across all devices and API levels, keep Android, `shared`, `gum`, and `native` unit tests independent of the target app's own `MastgTest` methods (use standard Android/Java classes, `libc`, or inline `CModule` fixtures). A test that needs a custom Java method or native function in a target app belongs in an integration test against a [target app](#building-and-installing-target-apps).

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

- All selected agent tests run in one frida-test run through `npm run frida-test:android`, on `$FRIDA_DEVICE`, else `$ANDROID_SERIAL`, else the USB device (`-U`), spawning `$FRIDA_TEST_APP` (default `value_passing_java.frooky.target.app`).
- The view lists the test files `npm run test:android` runs, so none of `src/ios`.
- Only the selected tests run: frida-test gets their files and a `-g` pattern of their names. A failure shows the diff of the expected and received values, and what the test logged under `Captured agent log`.
- The tests are found by reading the source, not by running it: a `describe(`, `it(`, `itOnAndroid(` or `itOnIos(` has to start its line and have its title on the same line. A title with `${...}` is one test in the view and passes if every test it creates passes. The results are matched to the tests by the file and line frida-test reports.
- `uv run pytest` without a path runs everything below `tests/`, so the agent tests too.

## Testing on iOS

Building and installing the iOS target apps needs a Mac with Xcode; Swift hooks need an arm64 process, i.e. a simulator on an Apple silicon Mac or a physical iOS device. Once the apps are installed on the Mac host, you can run the tests either natively on macOS (`fridaMode: local` in the Simulator) or from inside the devcontainer via an embedded Frida Gadget (`fridaMode: gadget`).

### 1. Native macOS Simulator (`fridaMode: local`, no Gadget)

In the iOS Simulator on macOS, apps run as processes of the Mac, so Frida reaches them through the local device (`frooky` without `-U`) and needs no frida-server or Gadget. Frida can't spawn simulator apps: `frooky -f <bundle id>` launches the app with `xcrun simctl launch` and attaches once it runs, so hooks miss what the app does while it starts. Frida 17.15.0 to 17.31.0 crash simulator apps as they attach ([frida/frida#3800](https://github.com/frida/frida/issues/3800)): use 17.31.1 or newer. Attaching to the processes of the simulator may need the developer mode of macOS (`sudo DevToolsSecurity -enable`).

Build the target app on macOS and install it in the booted simulator:

```bash
xcrun simctl boot "iPhone 16"     # any iOS simulator, if none is booted
cd tests/target-apps/ios
make build TARGET_APP=value-passing   # writes dist/value-passing.app
make install TARGET_APP=value-passing
```

`make build-all` and `make install-all` also build and install `value-passing-release`, the same app as a stripped Release build, which `tests/host/integration/ios/test_stripped_app.py` runs, and `self-terminating`, which ends itself, for `test_self_termination.py`. An app's `app.mk` sets its build configuration, extra build settings and `GADGET_ON_LOAD`: with `wait`, Frida Gadget holds the app at launch until a client resumes it. Every app embeds `MastgSDK.framework`, a third-party SDK that the Makefile builds from `tests/target-apps/ios/MastgSDK` with `swiftc` before the app and embeds into it afterwards (`prepare_ios_build.py build-sdk` and `embed-sdk`).

Then, on macOS from `frooky/agent` and the repository root:

```bash
npm run test:ios:simulator                                        # the agent tests, in the target app
uv run pytest tests/host/integration/ios                          # the integration tests
```

### 2. Devcontainer + iOS Simulator or Physical Device (`fridaMode: gadget`)

Inside the Linux devcontainer, `xcodebuild` and `xcrun` aren't available, and `frida` cannot attach directly to macOS Simulator PIDs or USB iOS devices. Instead, build and install the iOS target apps **on the macOS host** with an embedded `FridaGadget.dylib`, and connect to the Gadget TCP listener from inside the devcontainer:

**iOS Simulator:**

```bash
uv run scripts/target_apps.py build -p ios --gadget
uv run scripts/devices.py install --platform ios
```

- Needs Xcode. The build downloads `frida-gadget-*-ios-simulator-universal.dylib`, which listens on `127.0.0.1:27042`, and signs the app ad hoc: no `teamId` or `gum-graft`.
- `fridaHost` in the devcontainer: `host.docker.internal:27042`

**Physical jailed iOS device:**

```bash
uv run scripts/target_apps.py build -p ios --sdk device --gadget --gum-graft   # for Wi-Fi: --gadget-address 0.0.0.0
uv run scripts/devices.py install -d ios-device
```

- Needs Xcode, `gum-graft` on `PATH` and an Apple Development `teamId`. The build downloads `frida-gadget-*-ios-universal.dylib`, runs `gum-graft` and signs with the `teamId`.
- `fridaHost` in the devcontainer over USB: `host.docker.internal:27043`, which `host-services.sh` relays through `usbmuxd`
- `fridaHost` in the devcontainer over Wi-Fi: `<device-lan-ip>:27042` (`--frida-host`)

- **Gadget bind address (`127.0.0.1` by default):** By default, `FridaGadget.config` binds only to `127.0.0.1:27042` so neither Simulator nor USB device builds expose port `27042` on external networks (`host.docker.internal:27042` reaches the Simulator on macOS, and `.devcontainer/host-services.sh` bridges `host.docker.internal:27043+` over macOS `usbmuxd` to `127.0.0.1:27042` on USB-attached iOS devices). Pass `--gadget-address 0.0.0.0` (or `GADGET_ADDRESS=0.0.0.0` with `make`) and `--frida-host <device-ip>:27042` only when connecting to a physical device over Wi-Fi/LAN.

- **Why `gum-graft` is used on physical jailed iOS devices:** Non-jailbroken iOS forbids runtime `__TEXT` patching (`Interceptor`) without an attached debugger. `Makefile` runs `gum-graft --ingest-function-starts --ingest-imports` on the app binary and embedded `.framework` binaries before `codesign` and sets `"code_signing": "required"` in `FridaGadget.config`, so `Interceptor` works on all app/framework Swift and C functions plus imported Apple Swift and C symbols called from grafted binaries, while Apple framework ObjC classes swizzle automatically and `CModule` falls back to JS filtering. Calls made internally between frameworks inside the `dyld` shared cache cannot be hooked without a jailbreak (see [frooky on iOS](./ios.md)).
- **Automatic iOS discovery (`host-services.sh`):** On macOS, `.devcontainer/host-services.sh` starts `scripts/_ios_host_discovery.py` on `127.0.0.1:4724` (`IOS_DISCOVERY_URL`), which discovers booted Simulators (`simctl`) and paired physical devices (`devicectl`), detects the Apple Development `teamId` from Keychain (used both when signing target apps and by Appium's `XCUITest` driver as `appium:xcodeOrgId` for `WebDriverAgentRunner`), and opens a localhost TCP relay (`127.0.0.1:27043+` → USB `usbmuxd` → device `127.0.0.1:27042`) for each USB-attached iOS device. Pass `-d ios-simulator` or `-d ios-device` (or the UDID from `devices.py list`) to select a target.
- **Appium & Gadget restarts:** Because `FridaGadget` lives inside the app process, port `27042` closes whenever the app stops or crashes, and Frida cannot `spawn` (`-f`) a Gadget target on its own. `devices.py test-agent` and `devices.py test-integration` automatically restart the app through Appium on the host (`$APPIUM_URL`) and wait for the Gadget port before attaching. For manual `frooky` or `frida` runs from the devcontainer, start or recover a stopped/crashed Gadget app with:

  ```bash
  uv run scripts/devices.py restart -d ios-simulator
  uv run frooky -H host.docker.internal:27042 -n Gadget -e hooks.yaml
  ```

### Notes on iOS Tests

- `npm run test:ios:simulator` (or `uv run scripts/devices.py test-agent -d <ios-id>`) runs the tests of `src/ios`, and those of `src/shared`, `src/gum`, `src/native` and `src/FrookyAgent.ts` that `npm run test:android` runs too: the native and shared code is the same on both platforms. Tests of what only one platform has, e.g. bionic, the Android linker or ELF sections, are registered on that platform only (`itOnAndroid()`, `itOnIos()` in `src/shared/testSupport.ts`). On macOS (`fridaMode: local`) it launches `$FRIDA_TEST_APP` in the booted simulator with `xcrun simctl launch` and runs frida-test on its PID (`-D local -p <pid>`); on a Gadget target (`fridaMode: gadget`) `devices.py test-agent` restarts the app via Appium and runs `npx frida-test -H <host:port> -n Gadget`. `npm run test:ios -- -U` spawns the app on a jailbroken USB device with frida-server. `FRIDA_TEST_APP` defaults to `value_passing.frooky.target.app`, whose Swift types the Swift hook tests hook; in another app they fail.
- The integration tests use Appium with the `xcuitest` driver (`appium driver install "xcuitest@^13"`). `uv run scripts/devices.py test-integration -d <ios-id>` sets `DEVICE_UDID`, `IOS_FRIDA_HOST`, `IOS_FRIDA_TARGET` and `IOS_TEAM_ID` automatically from host discovery (or `IOS_FRIDA_DEVICE=<id>` for a jailbroken USB device).
- The first Appium session builds WebDriverAgent, which can outlast the XCUITest driver's start timeout. `WDA_DERIVED_DATA_PATH=<dir>` starts a WebDriverAgent built into that DerivedData folder beforehand instead, as CI does with `.github/scripts/ios/build-webdriveragent.sh <simulator UDID> <dir>`. CI caches the build under the key of `webdriveragent-cache-key.sh` and only builds again when the driver's WebDriverAgent, Xcode, the simulator's iOS version or the build script change.
- [Swift Calling Convention](./swift-abi.md) has the rules by which frooky finds where a Swift function gets its values, for any type, the measurements in the simulator and on a device that checked them, and where the Swift bridge falls short. `npm run probe:ios:simulator` measures again with the Frida script in `frooky/agent/probes/ios/`, a diagnostic for new rules and platforms, not a test and not needed to hook anything.

## Development Scripts

Target-app building and device operations are split into two standalone CLIs under `scripts/`:

- `scripts/target_apps.py`: builds Android and iOS target apps (with or without Frida Gadget and `gum-graft`, cached by default or `-c` for a clean build). Uses only the Python standard library, so `python3 scripts/target_apps.py ...` also runs directly on macOS without `.venv`.
- `scripts/devices.py`: discovers devices, sets up Android `frida-server`, installs or deletes built target apps, and runs agent unit and host integration tests across Android and iOS. Shared discovery and Appium helpers live in `scripts/_devices.py`, and `scripts/_wda_bridge.py` replaces Appium for remote iOS devices.

Android devices are discovered through `adb` (honoring `ADB_SERVER_SOCKET`, so it works from the devcontainer), and booted iOS Simulators plus connected physical iOS devices through `xcrun simctl`, `xcrun devicectl`, Keychain, and `usbmuxd` (directly on macOS, or via the discovery and USB relay server that `.devcontainer/host-services.sh` starts on `127.0.0.1:4724`, reached via `IOS_DISCOVERY_URL`). Pass `-d ios-simulator` or `-d ios-device` as shorthands when unambiguous, or `--frida-host <host:port>` for an ad-hoc Wi-Fi Gadget target. Devices you use regularly on another machine get a name in [`frooky-devices.yaml`](#remote-devices-frooky-devicesyaml).

A typical session:

```bash
uv run scripts/target_apps.py build -p android                   # build Android target apps (cached)
uv run scripts/devices.py list                                   # list Android + iOS targets
uv run scripts/devices.py prepare                                # root and frida-server on Android devices
uv run scripts/devices.py install --platform android             # install built Android target apps
uv run scripts/devices.py restart -d ios-simulator               # start/restart target app via Appium (waits for Gadget port)
uv run scripts/devices.py test-agent -d ios-device -g "toHex"    # agent unit tests (alias: test-unit)
uv run scripts/devices.py test-integration -d emulator-5554 -k early_hooking
```

### Remote Devices (`frooky-devices.yaml`)

Devices on another machine or in the network, which `devices.py` can't discover, go into `frooky-devices.yaml` in the repository root. The file is gitignored because it holds your addresses. Start from the example:

```bash
cp frooky-devices.yaml.example frooky-devices.yaml
```

```yaml
iphone: { gadget: 192.0.2.10 }
ios-simulator: { gadget: 192.0.2.20, simulator: true }
a16-arm64: { adb: 192.0.2.20, serial: emulator-5554 }
```

| Key         | Meaning                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `gadget`    | Address of an iOS device whose app embeds Frida Gadget, default port 27042. WebDriverAgent is on 8100. |
| `simulator` | `true` if the `gadget` entry is an iOS Simulator.                                                      |
| `adb`       | Address of the adb server an Android device with frida-server is attached to, default port 5037.       |
| `serial`    | Serial of the device on that adb server, required with `adb`.                                          |

Write another port as `<host>:<port>`. The name of an entry is what `-d` takes:

```bash
uv run scripts/devices.py list                                     # also shows the entries and whether they are reachable
uv run scripts/devices.py test-agent -d a16-arm64
uv run scripts/devices.py test-integration -d a16-arm64 -k early_hooking
uv run scripts/devices.py test-agent -d iphone
uv run scripts/devices.py test-integration -d ios-simulator
```

- A `gadget` entry shows as `ready (app closed)` while its target app isn't running, which is normal: the tests open the app through WebDriverAgent. `offline (no WebDriverAgent)` means that WebDriverAgent has to be started on the device.
- Entries count as attached devices: `-a` includes them, and so do `prepare`, `install` and `delete` without `-d`. An entry that isn't reachable counts as failed. iOS apps can't be installed or deleted through a `gadget` entry.
- A serial such as `emulator-5554` always means the local device, also if an entry has the same serial. Every device uses its own adb server, so one run can cover local and remote devices.
- Options win over the values of the entry named with `-d`, e.g. `--adb-host`, `--frida-host`, `--kind` or `--udid`.
- For an `adb` entry, Appium is expected on port 4723 of the same host, not at `$APPIUM_URL`, which is for the local devices. `--appium` overrides it for all devices of the run.
- A `gadget` entry needs no Appium server: `devices.py` answers the Appium calls itself with the WebDriverAgent of the device (`scripts/_wda_bridge.py`). `--appium` uses an Appium server instead. `test-agent --no-restart` needs neither if the target app is open.
- `frooky` itself doesn't read the file. Pass it the address: `ADB_SERVER_SOCKET=tcp:<ip>:5037 uv run frooky -D emulator-5554 ...` or `uv run frooky -H <ip>:27042 -n Gadget ...`.

What has to run on the remote side:

- **Android:** adb and, for the integration tests, Appium have to listen on the network. Run `.devcontainer/host-services.sh restart --lan` on that machine, also without a devcontainer: it restarts both on all interfaces and prints their address. `.devcontainer/host-services.sh restart` without `--lan` makes them local again. Ports that adb forwards are open to the network too while adb runs with `--lan`.
- **iOS:** the target app built with `--gadget`, and WebDriverAgent running on the device or in the simulator. On a physical device the Gadget has to listen on the network (`--gadget-address 0.0.0.0` when building). The Gadget of a simulator app listens on `127.0.0.1` of the Mac, so forward port 27042, or build with `--gadget-address 0.0.0.0` too.

Give the machines and devices fixed addresses in your router (DHCP reservation), otherwise the entries stop working when an address changes.

> [!WARNING]
> adb, Frida Gadget, WebDriverAgent and Appium have no authentication. Anyone who reaches their ports controls the device, and with Appium or adb can also run commands or read files on it. Open them only in a trusted network, never to the internet, and stop them when you are done.

### target_apps.py

- `build [<app> ...] -p <android|ios> [-c|--clean]`: builds target apps into `tests/target-apps/android/dist/<app>.apk`, `tests/target-apps/ios/dist/<app>.app` (Simulator), or `tests/target-apps/ios/dist/device/<app>.app` (iOS device). Reuses cached outputs when sources and options match, and reuses Gradle/Xcode build directories when rebuilding; pass `-c` / `--clean` to rebuild from scratch.
  - **Android variants:** plain (`-p android`) or with Frida Gadget (`-p android --gadget`, staging `arm64-v8a` and `x86_64` `libfrida-gadget.so`).
  - **iOS variants (macOS):** Simulator (`-p ios`, default `--sdk simulator`, without Gadget or with `--gadget`) or physical device (`-p ios --sdk device`, without Gadget, with `--gadget`, or with `--gum-graft`, which implies `--gadget` and sets `"code_signing": "required"`). `--gum-graft` applies only to `--sdk device` (the Simulator never needs `gum-graft`). Signing uses the Apple Development `teamId` from Keychain automatically (or pass `--team-id <id>`); pass `--gadget-address 0.0.0.0` only when connecting over Wi-Fi/LAN instead of USB (`127.0.0.1`).
- `clean [<app> ...] [-p <android|ios>]`: removes `<app>/build/` directories and `dist/` artifacts.

### devices.py

- `list [--platform android|ios]`: lists discovered Android devices, booted iOS Simulators, connected physical iOS devices, and the entries of [`frooky-devices.yaml`](#remote-devices-frooky-devicesyaml) with their state, OS, arch, Frida mode/target, and model.
- `prepare [-d <id> ...] [--frida-version <version>]`: prepares Android devices (delegates to [`prepare_android_devices.py`](#prepare_android_devicespy), which also stays standalone for CI) and provisions/verifies Appium `WebDriverAgentRunner` + Frida Gadget on iOS targets.
- `install [<app> ...] [-d <id> ...] [--platform android|ios] [-f|--force]`: installs already-built target apps from `dist/`. On Android it compares the SHA-256 of the installed `base.apk` with `dist/<app>.apk` and skips matching installs unless `-f` is passed; several Android devices are installed in parallel. On iOS (run on macOS) it installs into the target Simulator or physical device.
- `delete [<app> ...] [-d <id> ...] [--platform android|ios]` (alias `uninstall`): uninstalls target apps from selected Android or iOS devices.
- `restart [-d <id> ...] [--bundle-id <id>] [-a]`: launches or restarts a target app via Appium and, on Gadget targets, waits for `fridaHost` to accept connections again (useful before manual `frooky` / `frida` runs or after an app crash).
- `test-agent [-d <id> ...] [--platform android|ios] [-a] [-g <regex>] [--no-restart]` (alias `test-unit`): runs `frida-test` on selected devices. On Android `server` targets it spawns `value_passing_java.frooky.target.app` (failing with an install hint if missing); on Gadget targets it restarts the app via Appium (`--no-restart` to skip), waits for the Gadget port, and runs `frida-test -H <host:port> -n Gadget`.
- `test-integration [-d <id> ...] [--platform android|ios] [-a] [<pytest args>...]`: checks Appium reachability (`--appium`, else `$APPIUM_URL`, else `127.0.0.1:4723`; see [Remote Devices](#remote-devices-frooky-devicesyaml) for those) and runs `pytest tests/host/integration/<platform>` with `ANDROID_SERIAL` / `DEVICE_UDID` / `IOS_FRIDA_HOST` / `IOS_FRIDA_TARGET` / `IOS_TEAM_ID` set per device. Failed tests save screenshots and logs to `test-failures/`.

### benchmark_hooks.py

Measures what a hooked call costs on the calling thread, per hook kind and setting (`callerFilter`, stack traces, `argFilter`, strings), on one or several Android and iOS devices with the installed target apps. Run it before and after a change to code that runs on every hooked call.

```bash
uv run scripts/benchmark_hooks.py -a                                      # all devices, about 1.5 minutes
uv run scripts/benchmark_hooks.py -d emulator-5554 -k callerFilter        # only the cases whose name contains the text
uv run scripts/benchmark_hooks.py -d ios-simulator --without-cmodule      # hook as on an iPhone without a jailbreak
```

It compiles `frooky/agent/benchmarks/` with the current agent sources, restarts the target app and prints two Markdown tables: the median time per call in a loop, and the time of the first call on a new thread. `-o <file>` writes every measurement as JSON. A time is marked with `(!)` if frooky didn't record, or drop, every call as the case expects. Only compare times of the same device, as emulators and phones differ. Update the tables in [Performance](./under-the-hood/README.md#performance) when a change makes them wrong.

### benchmark_install.py

Measures how long frooky takes to install hooks, from a single method to class patterns, on the same devices. Calls before a hook is installed are missed, so run it before and after a change to how hooks are searched or installed.

```bash
uv run scripts/benchmark_install.py -a                                    # all devices, about 2 minutes
uv run scripts/benchmark_install.py -d emulator-5554 -k java              # only the cases whose name contains the text
```

Each measurement loads the agent again, as its caches are empty when frooky starts. The script prints three Markdown tables: the time until all hooks are installed, the part of it that installs them instead of searching for them, and the longest time that another thread waited for the JavaScript lock, which is how long the app can hang. `-o <file>` writes every measurement as JSON. It shows how many methods or functions each case hooks while it runs: this differs between OS versions.

### benchmark_load.py

Measures what happens when the app calls hooks faster than frooky can record them, on the same devices: several threads call one hooked method or function as often as they can, while one more calls it every 5 ms, like a UI thread. Run it before and after a change to the event queue, the events' text, or how `output.json` is written.

```bash
uv run scripts/benchmark_load.py -a                                       # all devices, about 2 minutes
uv run scripts/benchmark_load.py -d emulator-5554 -k "4 threads"          # only the cases whose name contains the text
uv run scripts/benchmark_load.py --host-only                              # only the host, without a device
```

`--stress` checks stability instead of speed and ends with an error if a case fails. Several threads call hooked functions for 5 seconds per case while something difficult happens:

| What happens                                                                                              | Hooks                                      |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| frooky removes the hooks and installs them again                                                          | Java, native, Objective-C, Swift           |
| frooky stops, as with Ctrl+C                                                                              | Java, native, Objective-C, Swift           |
| Every call runs on a new thread, which ends after it                                                      | Java, native, Objective-C, Swift           |
| Libraries load, and a pattern hooks each of them                                                          | Native (Android)                           |
| Patterns hook all methods of many classes                                                                 | Java, native (Android), Objective-C, Swift |
| The hooked method throws an exception                                                                     | Java                                       |
| The hooked method or function calls itself                                                                | Java, native (Android)                     |
| The call runs on a small stack or in a signal handler                                                     | Native (Android)                           |
| frooky, Frida and ART use the function themselves: `HashMap`, file functions, `read`, allocator and locks | Java, native (Android)                     |
| An `argFilter` drops other calls or the calls of another hook on the same method or function              | Java, native (Android), Objective-C        |

A case passes if the app survives, every call is recorded or counted as dropped, the hooks still work afterwards, and no thread waits longer than 2 seconds for a call. A case without a result after 40 seconds counts as a hang. Run it after a change to how hooks are installed, removed or called, and for native hooks with `--runtime v8` too:

```bash
uv run scripts/benchmark_load.py --stress -a   # all devices: ARM64 and x86_64 differ in stack traces and hook code
```

The first table shows how many events per second the host writes with `--minimal`, `--format json` and `--print-events`. The others show, per device, how many calls of the hook per second the app makes (for the cases with a filter that drops them all), how many events per second frooky records and sends, how many it drops because the queue is full, and how long the calm thread waits in a call (median and 95th percentile). `-o <file>` writes every measurement as JSON. The waits vary between runs, so only a large difference means something.

### stress_startup.py

Starts an Android app with the real `frooky` command 20 times without and 20 times with [`installEarly`](./startup-and-stability.md#installearly-true), with patterns for the app's classes, `javax.crypto` and native libraries. Some problems only show up in a few of many starts. A start fails if the app shows no screen, ends, or frooky doesn't stop cleanly.

```bash
uv run scripts/stress_startup.py -a --platform android     # all Android devices with frida-server
uv run scripts/stress_startup.py -d emulator-5554 -n 5     # fewer starts
```

### prepare_android_devices.py

Sets up each Android device for frooky (also invoked by CI and by `scripts/devices.py prepare`):

1. Gets root, with `adb root` or else `su`.
2. Sets SELinux to permissive.
3. Installs the newest frida-server with the host frida's major version to `/data/local/tmp/frida-server-<version>`. A download is checked against the SHA-256 that GitHub publishes for the release asset (a release from before GitHub published them gets a warning), and a frida-server already on the device is only used if it is the same file, as it runs as root. `GITHUB_TOKEN`, if set, authenticates the GitHub API calls, whose unauthenticated limit CI runners share.
4. Stops frida-servers of other versions and starts that one.
5. Checks that frida can reach it.

Within a major version, client and server are compatible, and newer servers carry fixes for newer Android versions. Downloads are cached in `~/.cache/frooky/frida-server/`. The script is safe to rerun. Run it again after restarting an emulator, because frida-server doesn't survive a restart.

```bash
uv run scripts/prepare_android_devices.py                            # every attached device
uv run scripts/prepare_android_devices.py -s emulator-5554           # one device
uv run scripts/prepare_android_devices.py --frida-version 17.19.0    # a specific frida-server
```

Run it when frida reports `unable to connect to remote frida-server` or `Need Gadget to attach on jailed Android`, or when the app crashes right after spawn with `Agent connection closed unexpectedly`.

frooky only supports 64-bit app processes (`arm64`, `x86_64`). The agent refuses to start in a 32-bit process.

### CI

A push runs the tests on Linux with Python 3.14 for the host unit tests, x86_64 emulators with API 35 and 36 (Android 15 and 16) for the Android agent and integration tests, and an iOS Simulator on a macOS runner for the iOS ones. A pull request from a fork runs the same, with the host unit tests on every OS and Python version; a pull request from a branch of this repository runs nothing extra, its pushes are tested already. A manual run (`workflow_dispatch`) of an Android workflow tests API 29 and 31 to 36, or the levels given.

**Verify frooky host** runs on every push, also of a tag. The emulator and simulator workflows don't run for tags, whose commit its branch already tested. They run only when a file their tests use changes, as listed in the `paths:` of each workflow, e.g. a change to `frooky/agent/src/ios/` runs no Android tests, a change to an Android example runs only **Test Android**, and a change to Markdown files, `frooky/agent/benchmarks/`, `probes/` or `scripts/` alone runs none of them. When a test starts to depend on another file, add it there.

**Test Android** runs the agent tests and then the integration tests on the same emulator (`.github/scripts/android/run-tests.sh`), as starting one takes longer than the agent tests. The integration tests run even if the agent tests fail, and the job fails if either does.

The target apps are cached: their build runs only when the app's sources (except Markdown files), its build workflow (`build-target-apps-android.yml`, `build-target-apps-ios.yml`) or the newest commit of the upstream base app change. For iOS, a Linux job looks the apps up, so a cached build takes no macOS runner. The macOS jobs and that lookup run on [Avrea](https://docs.avrea.com/runners/) runners (`avrea-macos-26-8-vcpu`, `avrea-ubuntu-24.04-1-vcpu`), whose `actions/cache` is Avrea's own cache: a job that saves or restores what a macOS job cached must run on Avrea too. The iOS jobs pin macOS 26 (the runner label), Xcode 26.6 (`DEVELOPER_DIR`) and the iOS 26.5 Simulator (`IOS_SIMULATOR_VERSION`, read by `.github/scripts/ios/boot-simulator.sh`), so an update of the runner image doesn't change them. Change them together: changing `build-target-apps-ios.yml` also rebuilds the iOS target apps.

**Verify frooky host** also runs the static checks, which you can run locally from `frooky/agent` after `npm ci`:

```bash
npm run typecheck      # tsc --noEmit over the whole agent project, including the *.test.ts files and scripts/
npm run format:check   # Prettier on the TypeScript, JavaScript, JSON and Markdown files of the repository; `npm run format` fixes them
npm run lint:md        # markdownlint with .markdownlint.json
python3 ../../.agents/skills/write-docs/check_docs.py   # links and tables of contents of all Markdown files; `--fix` writes the tables
```

It also checks that the generated schemas are up to date and builds the standalone agent (`node build.js android -t frida`) with every hook file in `docs/examples/`.

The workflows hold no secrets, and their token can only read, except in `sync-labels.yml`, which may label pull requests. Actions are pinned to their exact version, e.g. `actions/checkout@v7.0.1`; Dependabot (`.github/dependabot.yml`) proposes each new version. Pin a new action the same way, and pass inputs and other values to `run:` scripts through `env:`, not as `${{ }}` in the script.

### Releases

> [!NOTE]
> Releases are disabled for now: `release.yml` runs only when started by hand, and then fails its version check without publishing. To enable them, trigger it on `release: types: [published]` again.

When enabled, publishing a GitHub release for a tag such as `v0.5.0` runs `release.yml`: it builds the agent and the package from the tag, checks that the version is the tag's and that the wheel has the agent, and publishes to PyPI with [trusted publishing](https://docs.pypi.org/trusted-publishers/), which needs no API token and attests the files. The `publish` job waits for a reviewer of the `pypi` environment. Don't upload releases from your own computer: its `frooky/agent/dist/` may hold another agent than the tag's.

Set up once by an owner of the PyPI project: add `release.yml` of this repository with the environment `pypi` as a trusted publisher of `frooky` on PyPI, and create the environment `pypi` in the repository's settings, with required reviewers and only `v*` tags allowed to deploy.

To test the other configurations, run the workflows manually under **Actions → Run workflow**:

- **Verify frooky host**: host unit tests on Linux, macOS and Windows, each with Python 3.12 and 3.14.
- **Test Android**: emulators with API 29 and 31 to 36, or the levels given as a comma-separated list, e.g. `36` or `29, 36`.
- **Test agent iOS** and **Test host iOS**: the agent and integration tests in an iOS Simulator on a macOS runner, against the target app that **Build iOS target app** builds. They also run on a push.
