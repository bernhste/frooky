# Development

How to build and test frooky on Linux or macOS. The [devcontainer](../.devcontainer/) has the build and test tools; `adb` and Appium run on the host, managed by `.devcontainer/host-services.sh`. The host unit tests also run on Windows.

<!-- TOC -->

- [Setup](#setup)
- [Tested Environments](#tested-environments)
- [Tests](#tests)
  - [Agent Tests](#agent-tests)
  - [Writing Agent Tests](#writing-agent-tests)
  - [Tests in VS Code](#tests-in-vs-code)
- [Testing on iOS](#testing-on-ios)
  - [In the Simulator on the Mac](#in-the-simulator-on-the-mac)
  - [From the Devcontainer, Through Frida Gadget](#from-the-devcontainer-through-frida-gadget)
- [Scripts](#scripts)
  - [Remote Devices](#remote-devices)
  - [Benchmarks](#benchmarks)
- [CI](#ci)
- [Releases](#releases)

<!-- /TOC -->

## Setup

You need Python 3.12 or later with [uv](https://docs.astral.sh/uv/), and Node.js 26 with `npm`:

```bash
uv sync                                   # .venv with frooky in editable mode
uv run scripts/compile_agent.py --dev     # build the agent (runs npm ci)
uv run frooky --help
```

Rebuild the agent after each change to it: the host loads `frooky/agent/dist/`.

For the device tests you also need:

- **A device:** an Android emulator or device with `frida-server` (`scripts/devices.py prepare` sets it up), or an iOS app with Frida Gadget, see [Testing on iOS](#testing-on-ios).
- **Appium 4** for the integration tests, with the drivers `uiautomator2@^10` (Android, started with `--allow-insecure=uiautomator2:adb_shell`) and, on macOS, `xcuitest@^13` (iOS). `.github/scripts/*/install-appium.sh` install them.
- **With the devcontainer:** `adb` and Appium on the host, plus `socat` on Linux and `gum-graft` on macOS for iPhone builds. `host-services.sh start` runs when VS Code starts, and warns about what is missing.

## Tested Environments

| Platform                                                               | Version                           | Frida mode                                            |
| ---------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------- |
| Android emulator (`google_apis`, arm64 and x86_64)                     | Android 15 and 16 (API 35 and 36) | `frida-server` (rooted)                               |
| Android emulator on GitHub Actions (`google_apis`, x86_64)             | Android 15 and 16 (API 35 and 36) | `frida-server` (rooted)                               |
| iOS Simulator on GitHub Actions (Avrea `avrea-macos-26-8-vcpu`, arm64) | iOS 26.5, Xcode 26.6              | Local (no Gadget)                                     |
| iOS Simulator (iPhone 18) on a Mac                                     | iOS 27.2 and 27.3                 | Local (no Gadget), and Gadget (from the devcontainer) |
| iPhone SE (2nd generation), not jailbroken                             | iOS 27.2 and 27.3                 | Frida Gadget, grafted with `gum-graft`                |

## Tests

| Tests                       | Where                                | Needs                         | Run                                                               |
| --------------------------- | ------------------------------------ | ----------------------------- | ----------------------------------------------------------------- |
| Host unit tests             | `tests/host/unit/`                   | Nothing                       | `uv run pytest tests/host/unit`                                   |
| [Agent tests](#agent-tests) | `*.test.ts` next to the code         | A device, a target app        | `npm run test:android -- -U` in `frooky/agent`                    |
| Integration tests           | `tests/host/integration/<platform>/` | A device, target apps, Appium | `uv run scripts/devices.py test-integration -d <id> -k <pattern>` |

The integration tests and `docs/examples/` run against frooky's own [target apps](../tests/target-apps/README.md), which the [scripts](#scripts) build and install:

```bash
uv run scripts/target_apps.py build -p android      # cached, -c for a clean build, --gadget with Frida Gadget
uv run scripts/devices.py install --platform android
```

### Agent Tests

The agent tests run with [frida-test](https://www.npmjs.com/package/frida-test) inside `value_passing_java.frooky.target.app` on the device (`$FRIDA_TEST_APP`), so `Java.use`, `Process` and `Module` work in them. frida-test bundles the agent code itself, so they need no agent build:

```bash
cd frooky/agent
npm ci                                                     # once, and after package-lock.json changes
npm run test:android -- -U                                 # all, on the USB device or emulator; -D <serial> for one of several
npm run frida-test:android -- -U ./src/shared ./src/android/decoders   # only these files
npm run frida-test:android -- -U -g "toHex\(\)" ./src/shared            # only tests whose describe/it titles match
uv run scripts/devices.py test-agent -a                    # all devices, from the repository root
```

- `test:android` runs the tests of `src/android`, `src/shared`, `src/gum`, `src/native` and `src/FrookyAgent.ts`. The iOS scripts run `src/ios` instead of `src/android`.
- frida-test takes the device like frida: `-U`, `-D <serial>` or `$FRIDA_DEVICE`, else `$FRIDA_HOST`, else the local device.
- `-o out.json` writes a report with the file, line and log of each test. A failed comparison shows a diff.
- `--reporter failures` or `FRIDA_TEST_REPORTER=failures` prints only the failed tests and the summary, instead of one line per test. `devices.py test-agent` sets it when it runs several devices at once, unless the variable is already set.

### Writing Agent Tests

Put a test next to its code, e.g. `src/shared/namePattern.test.ts`. `describe`, `it` and `expect` are globals:

```typescript
import { compileClassPattern } from "./namePattern";

describe("compileClassPattern()", () => {
  it("matches '*' against exactly one dot-separated segment", () => {
    expect(compileClassPattern("org.owasp.*.HttpClient").test("org.owasp.network.HttpClient")).toBe(true);
  });
});
```

- **Assert on the values,** so a failure shows them: `expect(name).toMatch(/^ACTION_/)`, not `expect(...).toBe(true)`. `toEqual()` compares `NativePointer`, `Int64` and `ArrayBuffer` by value; Java and Objective-C wrappers only when they are the same object.
- **Stay independent of the target app:** use Android and Java classes, `libc` or an inline `CModule`, not the app's `MastgTest` methods. A test that needs a method of a target app is an integration test.
- **Large modules have one test file per topic,** e.g. `nativeHookManager.resolve.test.ts` and `nativeHookManager.filters.test.ts`, with their shared helpers in `nativeHookTestSupport.ts`. Add a test to the file of its topic.
- **One platform only:** `itOnAndroid()` and `itOnIos()` in `src/shared/testSupport.ts` register a test on one platform, e.g. for bionic or ELF sections.

### Tests in VS Code

The **Testing** view lists the host tests and the agent tests (through the pytest plugin `tests/agent/unit/frida_test.py`), with the Python extension the devcontainer installs. The same works on the command line:

```bash
uv run pytest tests/agent/unit -k "toHex"
```

The agent tests run on `$FRIDA_DEVICE`, else `$ANDROID_SERIAL`, else the USB device. A `describe(` or `it(` has to start its line, with its title on the same line, to be found.

## Testing on iOS

Building the iOS target apps needs a Mac with Xcode. Swift hooks need an arm64 process: a Simulator on Apple silicon or an iPhone.

### In the Simulator on the Mac

Simulator apps are processes of the Mac, so frooky reaches them without `-U`, frida-server or Gadget. Attaching may need `sudo DevToolsSecurity -enable`.

```bash
xcrun simctl boot "iPhone 18"                    # if no Simulator runs
uv run scripts/target_apps.py build -p ios       # value-passing, value-passing-release (stripped), self-terminating
uv run scripts/devices.py install --platform ios
(cd frooky/agent && npm run test:ios:simulator)
uv run pytest tests/host/integration/ios
```

An app's `app.mk` sets its build configuration and `GADGET_ON_LOAD`. Every app embeds `MastgSDK.framework`, built from `tests/target-apps/ios/MastgSDK`.

### From the Devcontainer, Through Frida Gadget

The devcontainer can't reach Simulator processes or USB devices directly. Build the apps on the Mac with Frida Gadget, and connect to it:

```bash
uv run scripts/target_apps.py build -p ios --gadget                            # Simulator
uv run scripts/target_apps.py build -p ios --sdk device --gum-graft            # iPhone; --gadget-address 0.0.0.0 for Wi-Fi
uv run scripts/devices.py install --platform ios
```

| Target    | Address from the devcontainer                                                                     |
| --------- | ------------------------------------------------------------------------------------------------- |
| Simulator | `host.docker.internal:27042`                                                                      |
| iPhone    | `host.docker.internal:27043` over USB (relayed by `host-services.sh`), or `<ip>:27042` over Wi-Fi |

- **The Gadget listens on `127.0.0.1`** by default. Build with `--gadget-address 0.0.0.0` only for Wi-Fi.
- **An iPhone build** needs `gum-graft` on `PATH` and an Apple Development team, which is read from the Keychain. Why `gum-graft` is needed: [frooky on iOS](./ios.md#why-an-iphone-without-a-jailbreak-is-different).
- **The Gadget port closes when the app stops.** `devices.py test-agent` and `test-integration` restart the app through Appium and wait for the port. Before a manual run: `uv run scripts/devices.py restart -d ios-simulator`.
- **WebDriverAgent:** the first Appium session builds it, which can outlast the driver's timeout. `WDA_DERIVED_DATA_PATH=<dir>` uses one built beforehand, as CI does with `.github/scripts/ios/build-webdriveragent.sh`.
- **The Swift ABI probe** (`npm run probe:ios:simulator`) checks the rules of [Swift Calling Convention](./swift-abi.md). It isn't a test.

## Scripts

All in `scripts/`, run with `uv run scripts/<name>`. `--help` shows all options. `-d <id>` selects a device (`devices.py list` shows the ids), `-a` all of them.

| Script                     | What it does                                                                                                                                                                                                        | Example                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `format_and_lint.py`       | Runs the static checks (lint, formatting, types, docs) at the same time, with one line per check. `-l` lists them                                                                                                   | `prettier docs`                                      |
| `target_apps.py`           | Builds the target apps into `tests/target-apps/<platform>/dist/`, cached. Also runs on macOS without `.venv`                                                                                                        | `build -p ios --sdk device --gum-graft`              |
| `devices.py`               | Lists devices, prepares Android devices (root, SELinux permissive, and the matching `frida-server`, checked against GitHub's SHA-256), installs, deletes and restarts target apps, runs agent and integration tests | `test-integration -d emulator-5554 -k early_hooking` |
| `benchmark.py hooks`       | Time per hooked call, see [Benchmarks](#benchmarks)                                                                                                                                                                 | `-d emulator-5554 -k callerFilter`                   |
| `benchmark.py install`     | Time to search and install hooks, also for each step                                                                                                                                                                | `-a`                                                 |
| `benchmark.py load`        | Events per second and dropped events under load; `--stress` for stability                                                                                                                                           | `--stress -a`                                        |
| `benchmark.py startup`     | Time to start or attach to an app with frooky, and its memory                                                                                                                                                       | `-d emulator-5554 -n 3`                              |
| `benchmark.py stress`      | Starts an Android app 20 times with and without `installEarly`                                                                                                                                                      | `-d emulator-5554 -n 5`                              |
| `benchmark.py tables`      | Writes the numbers of the performance pages, with `--measure` after running all benchmarks                                                                                                                          | `--measure results`                                  |
| `generate_*_sdk_tables.py` | Tables of the Android NDK and the iOS SDK, see [AGENTS.md](../AGENTS.md)                                                                                                                                            | `--check`                                            |

Run `prepare` again after an emulator restarts, as `frida-server` doesn't survive it, and when frida reports `unable to connect to remote frida-server`.

### Remote Devices

Devices that `devices.py` can't discover, e.g. on another machine, get a name in `frooky-devices.yaml` in the repository root. It is gitignored, as it holds your addresses. Start from `frooky-devices.yaml.example`:

```yaml
iphone: { gadget: 192.0.2.10 }                       # an app with Frida Gadget, port 27042; WebDriverAgent on 8100
ios-simulator: { gadget: 192.0.2.20, simulator: true }
a16-arm64: { adb: 192.0.2.20, serial: emulator-5554 } # an adb server, port 5037, and Appium on 4723 of the same host
```

- **The name is what `-d` takes,** and `-a`, `prepare`, `install` and `delete` include the entries. `list` shows whether they are reachable.
- **A `gadget` entry needs no Appium:** `devices.py` talks to WebDriverAgent itself. `ready (app closed)` is normal; `offline (no WebDriverAgent)` means it has to be started on the device. iOS apps can't be installed through it.
- **frooky doesn't read the file:** `ADB_SERVER_SOCKET=tcp:<ip>:5037 uv run frooky -D emulator-5554 ...` or `uv run frooky -H <ip>:27042 -n Gadget ...`.
- **On the remote machine,** `.devcontainer/host-services.sh restart --lan` opens adb and Appium to the network. An iPhone app needs `--gadget-address 0.0.0.0`.

> [!WARNING]
> adb, Frida Gadget, WebDriverAgent and Appium have no authentication: anyone who reaches their ports controls the device. Open them only in a trusted network, and stop them when you are done.

### Benchmarks

Run a benchmark before and after a change to the code it measures, with nothing else running on the machine or the device. Compare only the times of one device.

| Command                | Measures                                                                                                                                                     | Run it after a change to                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `benchmark.py hooks`   | Median time per hooked call, and of the first call on a new thread, per hook kind and setting                                                                | Code that runs on every hooked call                |
| `benchmark.py install` | Time until all hooks are installed, and the longest time another thread waits for the JavaScript lock. `-k "in steps"` measures each step of an installation | How hooks are searched or installed                |
| `benchmark.py startup` | Time until the hooks are ready and until an Android app shows its first screen, and the app's memory                                                         | How the agent loads and starts                     |
| `benchmark.py load`    | Events and MB per second in the output file, and dropped events, when the app calls hooks non-stop                                                           | The event queue, the events' text, the output file |

Each prints Markdown tables, and `-o <file>` writes every measurement as JSON. Show results in the style of the `write-messages` skill.

To update [Performance](./performance.md) and [Additional Performance Measurements](./under-the-hood/performance.md), one command runs the cases of these pages on all devices, one device per machine at a time. Whenever a device is done, it writes its numbers into the pages:

```bash
uv run scripts/benchmark.py tables --measure results
```

- **What it writes:** the numbers in the tables, the charts, the number of runs below them, the numbers in the overview and in the text, the versions, and the systems of the devices. Those that need all devices, e.g. the overview, come last.
- **What it keeps:** everything else, also the numbers of a device that wasn't measured. A failed case shows `…`.
- **The page comes first:** to add, rename or remove a row, change the page, then `scripts/benchmark_lib/_performance_rows.py`, and `scripts/benchmark_lib/_performance_sentences.py` for a sentence with numbers. If the two don't fit together, the script says so and leaves the page as it is.
- **To check by hand:** text that explains or compares numbers, and the devices and machines in the test environment.
- **The folder** gets one JSON file per benchmark. A file that exists isn't measured again, so the same command goes on after an interruption. Use a new folder for new measurements.
- **Only some benchmarks:** `--only hooks install` measures these again.
- **Only some devices:** run the single benchmark with `-d <id>` and `-o <file>`, for the cases of the page with `--documented`, and pass the files: `benchmark.py tables results/*.json <file>`. If two files have the same case of a device, the last one counts.

`benchmark.py load --stress` checks stability instead: for 5 seconds per case, threads call hooked functions while hooks are removed and installed again, frooky stops, libraries load, or a hooked function throws or calls itself. A case passes if the app survives, no call is lost, and no thread waits longer than 2 seconds. Run it on all devices after a change to how hooks are installed, removed or called, for native hooks with `--runtime v8` too.

## CI

| Workflow                                  | Runs                                                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `verify-host.yml`                         | Every push: wheel, host unit tests, the static checks, generated schemas, standalone agent with all examples |
| `test-android.yml`                        | Agent and integration tests on emulators with Android 15 and 16                                              |
| `test-agent-ios.yml`, `test-host-ios.yml` | Agent and integration tests in an iOS Simulator on an Avrea macOS runner                                     |
| `build-target-apps-*.yml`                 | The target apps, cached until their sources or the upstream base app change                                  |

- **The device workflows run only when a file their tests use changes,** as listed in their `paths:`. Add a file there when a test starts to depend on it.
- **The static checks** run locally too: `uv run scripts/format_and_lint.py`. A failed check prints its output and the command it ran.
- **More configurations** by hand (**Actions → Run workflow**): the host tests on Linux, macOS and Windows with Python 3.12 and 3.14, or Android API levels such as `29, 36`.
- **The iOS jobs pin** macOS 26, Xcode 26.6 and the iOS 26.5 Simulator. Change them together.
- **Security:** no secrets, read-only tokens, actions pinned to exact versions (Dependabot updates them). Pass values to `run:` scripts through `env:`, not as `${{ }}`.

## Releases

> [!NOTE]
> Releases are disabled: `release.yml` only runs when started by hand, and then fails its version check.

Once enabled, a GitHub release for a tag such as `v0.5.0` runs `release.yml`. It builds the agent and the wheel from the tag, checks the version and that the wheel has the agent, and publishes to PyPI with [trusted publishing](https://docs.pypi.org/trusted-publishers/) after a reviewer of the `pypi` environment approves. Don't upload from your own computer: its `frooky/agent/dist/` may hold another agent.
