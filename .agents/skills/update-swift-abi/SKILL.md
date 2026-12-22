---
name: update-swift-abi
description: Use on a Mac with Xcode after a new Xcode, iOS or Swift version comes out, when frooky is to support a new kind of Swift value or function (e.g. `async`, existentials, typed throws, noncopyable types), when a Swift hook of an Apple API is skipped because frooky doesn't know where a type of the SDK is passed (e.g. a `__C.` enum or option set), or when an agent test of a Swift hook fails and it isn't clear whether frooky reads the wrong register or decodes the right one wrongly. Regenerates frooky's tables of the iOS SDK (the `@frozen` Swift types, the imported C enums and option sets, the known C functions) with scripts/generate_ios_sdk_tables.py, runs the Swift ABI probe in the iOS Simulator and on a device, compares the reports with those in docs/swift-abi/, and updates frooky's calling-convention rules, its tests and docs/swift-abi.md (iOS, preview).
---

# Updating frooky's Swift ABI: the SDK's tables and the probe

frooky hooks Swift by rules: `frida-swift-bridge` lays out each type by its metadata at run time and lowers its registers by the calling convention (`Swift.Interceptor.attach` / `attachAsync`, wrapped by `attachSwiftHook()` in `hook/swiftHook.ts`). Read the "The Rules" and "The Swift ABI Probe" sections of `docs/swift-abi.md` first. Three things the running app can't tell frooky or the bridge come from the iOS SDK instead, as generated tables:

- `frooky/agent/src/ios/swift/frozenSwiftTypes.ts`: the `@frozen` structs and enums of Apple's Swift modules, which callers pass in registers; their others are passed by address. From the SDK's `.swiftinterface` files.
- `frooky/agent/src/ios/swift/importedCTypes.ts`: the C enums, option sets and typed constants Swift imports (`__C.NSURLRequestCachePolicy`, `__C.NSDataReadingOptions`, `__C.NSURLResourceKey`), by the C type they are passed as. Swift keeps no metadata of them in the framework that declares them, only in a binary that happens to need it. From the SDK's C headers.
- `frooky/ios-enums.json`: the names and values of the SDK's C enums and option sets, for `{ constant: { enum: LAPolicy } }`. It isn't part of the agent: the host (`frooky/runner/sdk_enums.py`) and the standalone build (`frooky/agent/sdkEnums.js`) replace an enum in a hook file by its constants. `scripts/sdk_tables_lib/_c_enums.py` finds the names in the headers and lets clang compute the values. The script prints each change that an existing hook file would notice (`Changed: ...`), e.g. a constant that Apple renamed: mention these in the release notes. Generate it with a final Xcode, as Apple can change new enums until a beta ends.

The Swift ABI probe (`frooky/agent/probes/ios/`) checks the rules without them: it calls functions of the target app with markers, values with bit patterns it can recognize, and searches the registers and the stack for them. frooky never reads its reports.

All of this is the developer's job, on a Mac: no CI workflow generates the tables or runs the probe, so they stay as they are until someone runs this skill. Commit the tables and reports with the change that needs them. The Swift 5 ABI is stable on Apple platforms: a new version adds rules for new features, it doesn't change existing ones. A difference in an existing rule is far more likely a bug in frooky, a type missing from a table, or a mistake in the catalog than a change of the ABI.

## When to run it

- A new Xcode: regenerate the tables (step 0), then probe.
- A new iOS version (also a point release with a new Swift runtime) or Swift compiler: probe to confirm the rules, and replace the reports.
- frooky skips a Swift hook of an Apple API with `could not resolve type: __C.…`, or passes an Apple struct by address that the SDK declares `@frozen`: regenerate the tables (step 0); if the type still isn't in them, fix the script (see step 0).
- A new kind of value or function frooky should support, i.e. an item in "Open Questions" of `docs/swift-abi.md` or a new Swift feature (typed throws `throws(E)`, noncopyable `~Copyable` types, parameter packs): add catalog entries first, measure, then support or work around it.
- An agent test of a Swift hook fails with a wrong value and the cause isn't clear: the probe shows where the value really is.
- Not to support another type of a kind the catalog has: one entry per rule, not per type.

## What it needs

- A Mac with the newest Xcode, selected with `xcode-select` or `DEVELOPER_DIR`, and an Apple silicon CPU for the simulator; the devcontainer can't run it. Note the versions of Xcode, the simulator runtime and the device's iOS.
- The target app `value-passing` built and installed (`docs/develop.md#testing-on-ios`):

  ```bash
  cd tests/target-apps/ios
  make build TARGET_APP=value-passing && make install TARGET_APP=value-passing   # booted simulator
  ```

  On a device, install the app built for the device, with frida-server on a jailbroken device or `FridaGadget` in the app.

- `npm ci` in `frooky/agent`. Frida 17.15.0 to 17.31.0 crashes simulator apps as it attaches (frida/frida#3800): use 17.31.1 or newer.

## Workflow

0. **The SDK's tables**, from the repository root:

   ```bash
   uv run scripts/generate_ios_sdk_tables.py           # the tables from the iOS Simulator SDK of the selected Xcode
   uv run scripts/generate_ios_sdk_tables.py --check   # only compare: exits with 1 if a table differs
   git --no-pager diff --stat frooky/agent/src/ios/swift/frozenSwiftTypes.ts frooky/agent/src/ios/swift/importedCTypes.ts frooky/ios-enums.json
   ```

   It prints the SDK and Xcode, how many types each table has, and the C types of enums `generate_ios_sdk_tables.py` left out because they aren't in its `C_TYPE_KINDS`, e.g. a new integer typedef: add each with its kind, and run it again. Each table names its SDK in its header. Use the newest Xcode: one table of the newest SDK serves every iOS version, as whether a type is `@frozen` and a C enum's integer type are part of the ABI and never change, a new SDK only adds types, and an app built for an older iOS uses none of them.

   Read the diff before you commit it. Types may move between modules (e.g. from `SwiftUI` to `SwiftUICore`) and new ones appear, but a type that disappears from `frozenSwiftTypes.ts` while the SDK still has it is a parser bug: the interface files of a new Swift compiler may write declarations differently, e.g. `extension Combine::Subscribers` with a module selector, which `frozen_types()` in `generate_ios_sdk_tables.py` must read. Check such a type in its module's `.swiftinterface` (`<sdk>/System/Library/Frameworks/<Module>.framework/Modules/<Module>.swiftmodule/arm64-apple-ios-simulator.swiftinterface`), fix the script, and generate again. Never edit a table by hand.

1. **Measure**, from `frooky/agent`, into new files, which git ignores (`swift-abi-probe*.json`); don't overwrite the reports in `docs/swift-abi/` yet:

   ```bash
   npm run probe:ios:simulator -- -o swift-abi-probe-simulator.json       # the app in the booted simulator
   npm run probe:ios -- -U -o swift-abi-probe-device.json                 # the app on a USB device, spawned
   npm run probe:ios -- -H <ip>:27042 -n Gadget -o swift-abi-probe-device.json  # an app with FridaGadget, attached
   ```

   It prints one line per entry, e.g. `String: x0, x1 -> x0, x1`. It exits with 1 if it can't call a function of the app or a function returned another value; then fix the app or the catalog entry first, since that is no measurement.

2. **Compare**, from the repository root, each new report with the committed one of the same kind (`docs/swift-abi/ios-simulator-arm64.json`, `docs/swift-abi/ios-device-arm64e.json`), and the simulator's with the device's:

   ```bash
   python3 - docs/swift-abi/ios-simulator-arm64.json frooky/agent/swift-abi-probe-simulator.json <<'EOF'
   import json, sys
   old, new = (json.load(open(path)) for path in sys.argv[1:3])
   first = lambda entry: [(arg.get("summary") or "").split("|")[0] for arg in entry.get("arguments", [])]
   before = {entry["label"]: entry for entry in old["catalog"]}
   for entry in new["catalog"] + new["specialCases"]:
       if not entry.get("ok"):
           print("NOT OK", entry["label"])
   for entry in new["catalog"]:
       label = entry["label"]
       if label not in before:
           print("NEW", label, first(entry))
       elif first(entry) != first(before[label]):
           print("DIFF", label, first(before[label]), "->", first(entry))
   print("GONE", sorted(set(before) - {entry["label"] for entry in new["catalog"]}))
   EOF
   ```

   A `summary` lists every place a marker was found, e.g. `x0|x8|sp+0x38`: the first is where the function gets the value, the others are copies the caller left in scratch registers such as x8 and x6 and in its stack frame, which differ between builds and mean nothing. Compare the first places and the returned ones, and read `registersOnEntry` of an entry where they differ. The special cases (Apple's APIs) have no summary: compare their registers with the "Measured: Apple's APIs" table of `docs/swift-abi.md`.

3. **Act on what differs:**
   - **Nothing:** replace the reports (step 5) and update the versions in `docs/swift-abi.md`.
   - **An existing rule:** first rule out the usual causes. A struct or enum of Apple's that moved from by address to registers is likely `@frozen` now, and an imported C type whose layout the bridge doesn't know is likely missing from `importedCTypes.ts`: regenerate the tables (step 0). Otherwise check `frida-swift-bridge` (`runtime/calling-convention.ts`, `runtime/interceptor.ts`, `abi/instance.ts`), `hook/swiftHook.ts` and `swiftBridgeWorkarounds.ts`, and decoding in `decoders/swiftDecoders.ts`. Change the rule or workaround, not one type: frooky has no list of types besides the two tables of the SDK, and must keep none. If the old behavior still holds on older iOS versions, make the rule depend on what the metadata or the runtime says, not on the iOS version.
   - **An addition**, a new kind of value or function: add a `pass...` function and a `call...` function that calls it with the markers to `MastgAbiCatalog` in `tests/target-apps/ios/value-passing/MastgTest.swift`, with a comment and a row in the app's README, and an entry to `CATALOG` in `frooky/agent/probes/ios/swiftAbiCatalog.ts` with the parts to look for (see the comments at its top). Rebuild and reinstall the app, measure on the simulator and a device, and read the rule from the measurement together with Swift's `docs/ABI/`, Clang's `SwiftCallingConv.cpp` and LLVM's AArch64 calling convention. Then implement or wire it up where it belongs (above), or keep the method skipped with a warning that says why if frooky can't support it yet.

4. **Test** each rule you changed or added through frooky's hooks, so a regression fails a test, not only the probe: an event test of the catalog function in `frooky/agent/src/ios/swift/hook/swiftHookManager.values.test.ts`, or `.async.test.ts` for a throwing or async one (`eventsOfCallers` with `CATALOG`, both of `swiftHookTestSupport.ts`), and decoder or workaround unit tests in `decoders/swiftDecoders.test.ts`, `decoders/swiftDecoderResolver.test.ts` or `swiftBridgeWorkarounds.test.ts`. Where the rule shows in Apple's APIs, an API in `docs/examples/ios/swift/api_examples.yaml` with its `# Expected` events and a call in `MastgSwiftApis`; `tests/host/integration/ios/test_examples.py` checks that it resolves. Run on a Mac: `npm run test:ios:simulator`, and `npm run test:ios -- -U` on a device; in the devcontainer `npm run typecheck`, `npm run build:dev:ios`, and `npm run test:android -- -U` if shared or native code changed (see the `device-testing` skill). The iOS workflows run the iOS tests on a push.

5. **Record:**
   - Replace `docs/swift-abi/ios-simulator-arm64.json` and `docs/swift-abi/ios-device-arm64e.json` with the new reports, and add a report for a new kind of device or architecture (`ios-<simulator|device>-<arch>.json`). They contain no device names, identifiers or paths.
   - In `docs/swift-abi.md`: the rules in "The Rules", the row of the ABI matrix ("open" or "skipped" to "done", with its tests), the measured tables and the versions they name (iOS, Xcode, device, Frida), and "Open Questions". The page says that frooky works for every type of a kind: describe a rule, and name a type only as its example. Keep `docs/swift-hook-declaration.md` (Limitations) and `docs/decoders-swift.md` in step.
   - Format with `cd frooky/agent && npm run format`, which runs from the repository root and skips the generated files of `.prettierignore` such as `frozenSwiftTypes.ts`, `importedCTypes.ts` and `iosKnownFunctions.ts`. Never run Prettier on a folder from `frooky/agent`: it doesn't read the root's `.prettierignore` there and reformats the tables, which `generate_ios_sdk_tables.py --check` then reports as out of date. Then `npm run format:check` and `npm run lint:md`.
