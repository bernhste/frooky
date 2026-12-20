---
name: target-apps
description: Use when changing, adding, building or installing a frooky target app (tests/target-apps/), e.g. adding a method or C function that a test or an example in docs/examples/ needs.
---

# Target apps

The integration tests and the examples in `docs/examples/` run against our own test apps in `tests/target-apps/android/<app>/` (`value-passing-java`, `value-passing-native`, `self-terminating`). Test frooky against these, not against system libraries or third-party apps: a situation a test needs (e.g. a call from a library constructor, a deep call chain, a class loader) belongs in a target app.

- **Sources:** `MastgTest.kt`, `cpp/*.c` with `cpp/CMakeLists.txt`, `build.gradle.kts.*`, an optional `AndroidManifest.xml` that replaces the base app's, and the app's `README.md`, which lists what each function or method is for. `<app>/build/` is a generated clone of the base app and `dist/` holds the APKs; both are gitignored, never edit them.
- **Rebuild with `uv run scripts/target_apps.py build` and install with `uv run scripts/devices.py install`** (or the Makefile they call), never with Gradle or `adb` directly. `target_apps.py build -p android` builds all Android apps (reusing cached builds unless `-c` is passed; `--gadget` embeds Frida Gadget), and `devices.py install` compares each device's installed APK with `dist/<app>.apk` and reinstalls the ones that are missing or differ (`devices.py delete` uninstalls them). Pass app names or `-d <id>` to narrow down. With the Makefile, `make install` only installs the last built APK, so build first, and uninstall the old app so nothing of the old build remains (`ANDROID_SERIAL` picks the device):

  ```bash
  cd tests/target-apps/android
  make build TARGET_APP=<app>        # copies the sources into <app>/build/, runs Gradle, writes dist/<app>.apk
  make uninstall TARGET_APP=<app>
  make install TARGET_APP=<app>
  # all apps: make build-all, make uninstall-all, make install-all; remove a build: make clean TARGET_APP=<app>
  ```

- **Adding a test situation:** add the method or function to the target app, with a comment on what it's for, and list it in the app's `README.md`. Then add or extend the example in `docs/examples/` with its `# Expected` events (see Conventions), and test the behavior with an agent test or, if it needs a real app run (see Testing Guide), in `tests/host/integration/android/`. Assert on the app's own values and frames, e.g. `JNI_OnLoad+0x... (libloadTime.so:...)` or `org.owasp.mastestapp.MastgTest...`, not on frames of the linker, ART or the Android framework, which differ between Android versions.
- **After changing a native app**, check its functions' offsets with the `update-native-offsets` skill and run the integration tests of that app.
