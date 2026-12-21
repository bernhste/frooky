# Agent (TypeScript) notes

This is the Frida agent that runs inside the target process. It is compiled with `frida-compile` through `build.js` (`node build.js <android|ios>`), once per platform into `dist/agent-<platform>.js`. It copies `src/<platform>` into `src/build/`, which imports `src/shared`, `src/gum`, `src/native` and `src/FrookyAgent.ts` through `../`. The Android build never includes `src/ios` and the iOS build never includes `src/android`.

## Layout

- `src/shared/`: platform-agnostic code: hook-file input types (`inputParsing/`), settings, events, decoder and hook base classes, `TargetPlatform` and `Readiness` (`platform.ts`), and shared RPC/standalone entry-point builders (`entryPoint.ts`).
- `src/android/`: Java/Kotlin hooking via `frida-java-bridge`, plus Java decoders. `platform.ts` wires Android's `PlatformSpec` (`TargetReady`, `AndroidStackTrace`, `androidHookKinds` from `javaHookKind.ts`).
- `src/ios/`: `objc/` hooks Objective-C methods via `frida-objc-bridge`, `swift/` Swift methods via `frida-swift-bridge` (`4.0.0-preview.1` preview, arm64 only). Shared iOS code sits directly in `src/ios/`: `platform.ts` wires iOS's `PlatformSpec` (`ImmediateReadiness`, `IosStackTrace`, `iosHookKinds.ts`), `typeLookup.ts` looks classes and types up again when `ModuleRegistry` settles after a module load (iOS has no `targetReady`), `iosStackTrace.ts` builds native-only stack traces.
- `src/gum/`: shared `frida-gum` primitives (listener multiplexing, CModule caller filter, FP registers, `ModuleRegistry`, code index, backtraces and unsafe-context checks) used across hook kinds.
- `src/native/`: native (C/C++) hooking and decoders, shared across platforms (`nativeHookKind.ts`).
- `src/FrookyAgent.ts`: entry class that wires hook normalization, managers and the event sender together from the platform's `HookKindDefinition[]` (`src/shared/hook/hookKind.ts`). Fingerprints and `ConfigDiff.toResolve` are keyed by `HookKind` (`src/shared/hook/hook.ts`).

## Decisions

Settled with the maintainer. Don't propose the opposite again without a new reason.

- **The hook managers stay separate.** `JavaHookManager`, `NativeHookManager`, `ObjcHookManager` and `SwiftHookManager` aren't merged to save lines: they differ for real reasons, and readability and architecture come before the smallest code. Ask before moving code of theirs into shared helpers.
- **`set` stays slim.** Overwriting arguments and return values isn't frooky's main feature (`docs/design-goals.md`, "Complex instrumentation"). It builds only what YAML has a form for (text, numbers, booleans, bytes, lists, maps, null) and logs a warning for everything else, leaving the call unchanged. Don't add a conversion for a single class (`NSURL`, `Uri`, `NSDate`): prefer the warning, and point to a `-l` script.
- **What a hook file names is looked up on the host.** The host replaces it before the agent gets the file (e.g. `enum` by the constants of `frooky/ios-enums.json`), so the agent stays small and works standalone. Only what the running app knows stays in the agent: the types of Swift methods, the functions a wildcard matches.

## Things that bite

- **Input vs. normalized types.** Hook files allow shorthands (`- getKeyPair`, `[type, name, {settings}]`) and partial settings. `src/shared/inputParsing/Input*` types describe them and generate the JSON schema; the Python host validates hook files before sending them to the agent. The `normalize*` functions turn each hook into a `JavaHookDeclaration`, `ObjcHookDeclaration`, `SwiftHookDeclaration` or `NativeHookDeclaration` (`src/shared/hook/hookDeclaration.ts`) with complete settings. Internal code only ever sees these. Never reuse a normalized type in an input type. See `src/shared/inputParsing/README.md`.
- **Settings are merged, not replaced.** Decoder and hook settings cascade file → group → hook → param. See `FrookyAgent.ts`, `inputParsing/input*HookCollection.ts`, and `docs/hook-files.md#settings-precedence`.
- **Hot paths.** Hooks and decoders run on every intercepted call inside the target app. Cache `Java.use(...)` lookups and reflective results at module level (see `BundleDecoder.ts`), avoid per-call Frida↔Java round-trips, and respect `maxDepth` and `maxItems`.
- **Tests run in a live process.** `*.test.ts` files use `frida-test` (`describe`/`it`/`expect`) and execute inside the target app on a device, so `Java.use` works in them, and they can't run without a device. When to run which tests is in the Testing Guide of the root `AGENTS.md`, the commands and device options in the `device-testing` skill.
- **Tests are self-contained.** Android, shared, gum and native tests use standard Android/Java classes, `libc` and inline `CModule` fixtures, not the `MastgTest` methods of the target app, which is only their host process. A test that creates a `JavaHookManager` uses `createTestHookManager()` (`src/android/hook/testHookManager.ts`), whose `prepareDetach()` takes 0.1 s instead of 1 s.
- **Shared and native tests run on Android and iOS.** Take the module of a C function with `moduleDefining()` or `LIBC` (`libc.so` on Android, e.g. `libsystem_c.dylib` on iOS) instead of naming `libc.so`, and register a test of what only one platform has (bionic, the Android linker, ELF) with `itOnAndroid()` or `itOnIos()` (`src/shared/testSupport.ts`), which reports it as skipped on the other platform. The devcontainer can't run the iOS tests locally (`npm run test:ios:simulator` on a Mac), only through Frida Gadget with `scripts/devices.py test-agent -d <ios-id>`.
- **Assert on values, not on booleans.** `expect(name).toMatch(/^ACTION_/)`, `toHaveLength()`, `toContain()`, `toBeInstanceOf()` and `toEqual()` show the values (and a diff) when they fail; `expect(a === b).toBe(true)` only shows `false`. `toEqual()` compares `NativePointer`s, `Int64`s and `ArrayBuffer`s by value, but Java and ObjC wrappers only by identity (the same object), so compare their contents explicitly, e.g. `expect(a.toString()).toBe(b.toString())`.
- `node_modules` in the devcontainer is a Docker volume. If dependencies look wrong, run `npm ci` rather than deleting the folder.
