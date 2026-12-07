---
name: update-swift-abi-probe
description: Use after a new iOS, Xcode or Swift version comes out, when frooky is to support a new kind of Swift value or function (e.g. `async`, existentials, typed throws, noncopyable types), or when an agent test of a Swift hook fails and it isn't clear whether frooky reads the wrong register or decodes the right one wrongly. Runs the Swift ABI probe in the iOS Simulator and on a device, compares the reports with those in docs/swift-abi/, and updates frooky's calling-convention rules, its tests and docs/swift-abi.md (iOS, beta).
---

# Updating the Swift ABI probe

frooky hooks Swift by rules: it lays out each type by its metadata at run time and puts its parts into registers by the calling convention (`swiftTypeLayout.ts`, `swiftRuntimeTypes.ts`, `swiftArgLocator.ts`). The Swift ABI probe (`frooky/agent/probes/ios/`) checks these rules without them: it calls functions of the target app with markers, values with bit patterns it can recognize, and searches the registers and the stack for them. frooky never reads its reports. Read the "The Rules" and "The Swift ABI Probe" sections of `docs/swift-abi.md` first.

No CI workflow runs the probe, so a new iOS or Swift version isn't checked unless someone runs it. The Swift 5 ABI is stable on Apple platforms: a new version adds rules for new features, it doesn't change existing ones. A difference in an existing rule is far more likely a bug in frooky, a type that became `@frozen`, or a mistake in the catalog than a change of the ABI.

## When to run it

- A new iOS version (also a point release with a new Swift runtime), a new Xcode or Swift compiler: run it to confirm the rules, and replace the reports.
- A new kind of value or function frooky should support, i.e. a row of the ABI matrix in `docs/swift-abi.md` that is "open" or "skipped" (`async`, existentials, generic parameters, arguments on the stack), or a new Swift feature (typed throws `throws(E)`, noncopyable `~Copyable` types, parameter packs): add catalog entries first, measure, then implement the rule.
- An agent test of a Swift hook fails with a wrong value and the cause isn't clear: the probe shows where the value really is.
- Not to support another type of a kind the catalog has: one entry per rule, not per type.

## What it needs

- A Mac with Xcode and an Apple silicon CPU for the simulator; the devcontainer can't run it. Note the versions of Xcode, the simulator runtime and the device's iOS.
- The target app `value-passing` built and installed (`docs/develop.md#testing-on-ios-beta`):

  ```bash
  cd tests/target-apps/ios
  make build TARGET_APP=value-passing && make install TARGET_APP=value-passing   # booted simulator
  ```

  On a device, install the app built for the device, with frida-server on a jailbroken device or `FridaGadget` in the app.

- `npm ci` in `frooky/agent`. Released Frida from 17.15.0 on crashes simulator apps as it attaches (frida/frida#3800, see the Frida note in `docs/develop.md`): use a release with the fix, or the Frida that `build-frida-ios-simulator.yml` builds, run as root as the `use-frida-ios-simulator` action does.

## Workflow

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
   - **An existing rule:** first rule out the usual causes. A struct or enum of Apple's that moved from by address to registers is likely `@frozen` now: run `generate-frozen-swift-types-ios.yml` with the new Xcode (bump `DEVELOPER_DIR` in it and in the other iOS workflows) and replace `frooky/agent/src/ios/swift/frozenSwiftTypes.ts` with its `frozen-swift-types-ios` artifact. Otherwise find the rule in the code: a type's parts and their merging in `swiftTypeLayout.ts` (`lowerParts()`, `MAX_DIRECT_PARTS`), a type's layout from its metadata in `swiftRuntimeTypes.ts`, the registers of the arguments and the return value in `swiftArgLocator.ts` (`planSwiftArgs()`, `locateSwiftReturnValue()`), reading and decoding in `decoders/swiftDecoders.ts`. Change the rule, not one type: frooky has no list of types besides the `@frozen` table, and must keep none. If the old behavior still holds on older iOS versions, make the rule depend on what the metadata or the runtime says, not on the iOS version.
   - **An addition**, a new kind of value or function: add a `pass...` function and a `call...` function that calls it with the markers to `MastgAbiCatalog` in `tests/target-apps/ios/value-passing/MastgTest.swift`, with a comment and a row in the app's README, and an entry to `CATALOG` in `frooky/agent/probes/ios/swiftAbiCatalog.ts` with the parts to look for (see the comments at its top). Rebuild and reinstall the app, measure on the simulator and a device, and read the rule from the measurement together with Swift's `docs/ABI/`, Clang's `SwiftCallingConv.cpp` and LLVM's AArch64 calling convention. Then implement it where it belongs (above), or keep the method skipped with a warning that says why if frooky can't support it yet.

4. **Test** each rule you changed or added through frooky's hooks, so a regression fails a test, not only the probe: an event test of the catalog function in `frooky/agent/src/ios/swift/hook/swiftHookManager.test.ts` (`eventsOfCallers` with `CATALOG`), and a locator or layout test in `swiftArgLocator.test.ts` or `swiftTypeLayout.test.ts`. Where the rule shows in Apple's APIs, an API in `docs/examples/ios/swift/api_examples.yaml` with its `# Expected` events, a call in `MastgSwiftApis` and the check in `tests/host/integration/ios/test_examples.py`. Run on a Mac: `npm run test:ios:simulator`, and `npm run test:ios -- -U` on a device; in the devcontainer `npm run typecheck`, `npm run build:dev:ios`, and `npm run test:android -- -U` if shared or native code changed (see the `device-testing` skill). The iOS workflows run the iOS tests on a push.

5. **Record:**
   - Replace `docs/swift-abi/ios-simulator-arm64.json` and `docs/swift-abi/ios-device-arm64e.json` with the new reports, and add a report for a new kind of device or architecture (`ios-<simulator|device>-<arch>.json`). They contain no device names, identifiers or paths.
   - In `docs/swift-abi.md`: the rules in "The Rules", the row of the ABI matrix ("open" or "skipped" to "done", with its tests), the measured tables and the versions they name (iOS, Xcode, device, Frida), and "Open Questions". The page says that frooky works for every type of a kind: describe a rule, and name a type only as its example. Keep `docs/swift-hook-declaration.md` (Limitations) and `docs/decoders-swift.md` in step.
   - Format from the repository root, `cd frooky/agent && npm run format`, which skips the generated files of `.prettierignore` such as `frozenSwiftTypes.ts`. Never run Prettier on a folder from `frooky/agent`: it doesn't read the root's `.prettierignore` there, and a reformatted `frozenSwiftTypes.ts` fails `generate-frozen-swift-types-ios.yml`. Then `npm run format:check` and `npm run lint:md`.
