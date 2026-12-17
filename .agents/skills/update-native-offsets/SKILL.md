---
name: update-native-offsets
description: Use after changing or rebuilding a native target app (e.g. editing tests/target-apps/android/value-passing-native/cpp/*.c, or tests/target-apps/ios/value-passing/MastgTest.swift or Xcode for the iOS offsets), or when frooky skips an example's `offset:` hook with "The offset points into the section ...". Updates the hardcoded function offsets in docs/examples to the current build.
---

# Updating native offsets in the examples

Hooks declared with `offset:` only fit one build of a library. Any change to a target app's C code moves its functions, and the examples then hook into data sections, which frooky rejects. No test catches this: `test_examples.py` doesn't run these files.

The Android offsets are for the **x86_64** build, the ABI of the CI emulator. The iOS offsets are for the **arm64** slice of the iOS Simulator build, as the macOS runners of CI run it; see [iOS](#ios).

## Files with offsets

Find them with `grep -rn "offset:" docs/examples`.

Current files:

- `docs/examples/android/native/01_basic_hooking/02_hook_by_offset.yaml`: `receive_int` and `receive_short` in `libreceiveFundamentalValue.so`. Also update the offsets in its `# Expected` comment.
- `docs/examples/android/native/09_custom_scripts/01_crash.yaml`: `receive_cstring` and `receive_utf8` in `libreceiveString.so`, plus one offset that must lie in `.rodata` so frooky rejects it.

Each offset hook names its function in a comment next to it. Keep that so the next update knows which symbol to look up.

## Workflow

1. Rebuild and install the app: `uv run scripts/target_apps.py build -p android <app> && uv run scripts/devices.py install <app>` (`-c` on `target_apps.py build` for a clean build, `-d <id>` on `devices.py install` for one device).
2. Read the symbol offsets and section ranges from the build:

   ```bash
   LIB=tests/target-apps/android/<app>/build/app/build/intermediates/stripped_native_libs/debug/stripDebugDebugSymbols/out/lib/x86_64/<lib>.so
   nm -D --defined-only $LIB          # function offsets
   readelf -SW $LIB                   # section ranges, e.g. for the .rodata offset
   readelf -p .rodata $LIB            # pick an offset at the start of a string
   ```

3. Update every offset and any comment that repeats it (`# Expected`, "0x... lies in .rodata"). Keep the format of each value. A quoted hex string such as `"0x00000000000013C0"` stays a 16-digit uppercase string, because it shows the string form.
4. If a device is available, check that the installed app matches the build by reading the offsets from the running process, e.g. with `Process.getModuleByName(m).getExportByName(s).sub(m.base)`. Then run the example with `frooky` and confirm the hooks resolve: the status line shows no `not found` beyond the deliberately rejected ones.

## iOS

`docs/examples/ios/swift/08_stripped_apps/04_offsets.yaml` hooks `MastgLicense.isValid(_:)` in `MASTestApp`, the binary of the stripped Release build `value-passing-release`. Any change to `MastgTest.swift`, `MastgSDK.swift` or Xcode moves it. This needs a Mac with Xcode.

1. Build the app for the iOS Simulator: `uv run scripts/target_apps.py build -p ios value-passing-release` (`-c` for a clean build), then install it with `uv run scripts/devices.py install value-passing-release`.
2. The app's binary has no symbols, but the dSYM of the same build does. Read the function's address from its arm64 slice and subtract the `vmaddr` of `__TEXT`, usually `0x100000000`:

   ```bash
   PRODUCTS=tests/target-apps/ios/value-passing-release/build/derived-data-simulator/Build/Products/Release-iphonesimulator
   DWARF=$PRODUCTS/MASTestApp.app.dSYM/Contents/Resources/DWARF/MASTestApp
   nm -arch arm64 --defined-only $DWARF | xcrun swift-demangle | grep 'MastgLicense.isValid'
   otool -arch arm64 -l $PRODUCTS/MASTestApp.app/MASTestApp | grep -A3 'segname __TEXT' | grep vmaddr
   ```

   Without a dSYM, the linker's output before stripping has the symbols too: `build/derived-data-simulator/Build/Intermediates.noindex/MASTestApp.build/Release-iphonesimulator/MASTestApp.build/Objects-normal/arm64/Binary/MASTestApp`.

3. Write the offset as a YAML number, e.g. `offset: 0x4a2c`, remove the `TODO` comment above it, and keep the function named in the comment.
4. Run the example against the app in the Simulator: `frooky -f value_passing_release.frooky.target.app docs/examples/ios/swift/08_stripped_apps/04_offsets.yaml`, press "Start", and check the event: `code` `"9701"` and `returnValue` `true`. Then drop the `(iOS beta, not yet fully tested)` note of its `# Expected` comment.
