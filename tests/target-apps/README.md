# Target Apps

frooky uses target apps to test features that must run in a real runtime environment. Some behavior only exists on the actual operating system and can't be reproduced on the host OS alone. Decoders are one example, since they have to be checked against the real Android implementations.

The agent unit tests (`value-passing-java`), integration tests, and the examples in [`docs/examples/`](../../docs/examples/) use these Android apps:

| App                                                       | Package id                               | What it does                                                                        |
| --------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------- |
| [`value-passing-java`](./android/value-passing-java/)     | `value_passing_java.frooky.target.app`   | Passes values of many Java and Android types to Kotlin methods that return them     |
| [`value-passing-native`](./android/value-passing-native/) | `value_passing_native.frooky.target.app` | Passes values to native C functions through JNI, and runs code while libraries load |
| [`self-terminating`](./android/self-terminating/)         | `self_terminating.frooky.target.app`     | Ends itself on every start, unless a script loaded with `-l` stops its two checks   |

Each app's `README.md` lists what its methods or functions are for.

> [!IMPORTANT]
> The package id of an app is `<app with - replaced by _>.frooky.target.app`, e.g. `value_passing_java.frooky.target.app` for `value-passing-java`.

## Building, Installing, and Deleting

From the repository root, build with [`scripts/target_apps.py`](../../docs/develop.md#target_appspy) (cached by default; pass `-c` for a clean build) and install or delete with [`scripts/devices.py`](../../docs/develop.md#devicespy):

```bash
uv run scripts/target_apps.py build -p android                        # all Android apps without Gadget (cached)
uv run scripts/target_apps.py build -p android --gadget               # all Android apps with Frida Gadget
uv run scripts/target_apps.py build -p android value-passing-native   # one app
uv run scripts/target_apps.py build -p android -c                     # clean build

uv run scripts/devices.py install --platform android                  # install built APKs on attached Android devices
uv run scripts/devices.py install value-passing-native -d emulator-5554
uv run scripts/devices.py delete --platform android                   # uninstall target apps from attached Android devices
```

`devices.py install` compares the installed APK on each Android device with `android/dist/<app>.apk` and skips apps that are already up to date (pass `-f` to reinstall anyway). Use `-c` on `target_apps.py build` when you want a full clean rebuild instead of reusing `<app>/build/`.

Building needs a JDK and the Android SDK and NDK, e.g. from [Android Studio](https://developer.android.com/studio). Rooted/emulator tests also need a running frida-server on the device, which `uv run scripts/devices.py prepare` sets up.

## How an App Is Built

The apps are [MASTG demo apps](https://mas.owasp.org/MASTG/demos/) based on [`mas-app-android`](https://github.com/cpholguera/mas-app-android). An app's folder holds only what differs from the base app: `MastgTest.kt`, native sources in `cpp/`, `build.gradle.kts.*` snippets and an optional `AndroidManifest.xml`.

The build clones the base app into `<app>/build/`, copies the app's files into it, sets the package id, optionally stages `libfrida-gadget.so` (`--gadget`), and runs Gradle. It checks the upstream repository on every build: when upstream has a newer commit, the clone is reset to it and the app is built from scratch, so a local build uses the same base app and toolchain (Gradle plugin, NDK) as CI. Without network access, the build warns and uses the existing clone. `<app>/build/` and `dist/` are generated; don't edit them.

`target_apps.py` calls the Makefile in `tests/target-apps/android`, which you can also use directly (`GADGET=1` embeds Frida Gadget, `ANDROID_SERIAL` picks the device for `make install`):

```bash
cd tests/target-apps/android
make build TARGET_APP=value-passing-java       # writes dist/value-passing-java.apk
make uninstall TARGET_APP=value-passing-java
make install TARGET_APP=value-passing-java
```

`make build-all`, `make uninstall-all` and `make install-all` do the same for every app, and `make clean TARGET_APP=<app>` removes an app's build.

## iOS

`tests/target-apps/ios/` holds [`value-passing`](./ios/value-passing/README.md) (`value_passing.frooky.target.app`), `value-passing-release` (`value_passing_release.frooky.target.app`, stripped Release build), and [`self-terminating`](./ios/self-terminating/README.md) (`self_terminating.frooky.target.app`, ends itself when you press "Start", and with Gadget already at launch), based on [`mas-app-ios`](https://github.com/cpholguera/mas-app-ios). Building and installing runs on macOS with Xcode; Swift hooks need an arm64 process, i.e. a simulator on an Apple silicon Mac or a device:

```bash
# From the repository root on macOS (`python3` works directly if `.venv` isn't on the host):

# iOS Simulator without Gadget (used by CI and `fridaMode: local`):
uv run scripts/target_apps.py build -p ios

# iOS Simulator with Frida Gadget (listens on 127.0.0.1:27042 by default; no gum-graft or teamId needed):
uv run scripts/target_apps.py build -p ios --gadget

# iOS physical device without Gadget (e.g. jailbroken device with frida-server):
uv run scripts/target_apps.py build -p ios --sdk device

# Non-jailbroken physical iOS device with Frida Gadget + gum-graft (listens on 127.0.0.1:27042 over USB by default;
# signs with Keychain Apple Development teamId or --team-id; pass --gadget-address 0.0.0.0 only for Wi-Fi/LAN):
uv run scripts/target_apps.py build -p ios --sdk device --gadget --gum-graft

# Install or delete built iOS target apps on macOS:
uv run scripts/devices.py install --platform ios
uv run scripts/devices.py delete --platform ios
```

Simulator apps are written to `ios/dist/<app>.app` and physical device apps to `ios/dist/device/<app>.app`. Downloaded Frida Gadget binaries are verified against GitHub's published SHA-256 digests and cached in `~/.cache/frooky/frida-gadget/`. The iOS agent and integration tests and `docs/examples/ios/` run against these apps; see [Testing on iOS](../../docs/develop.md#testing-on-ios).
