# Agent (TypeScript) notes

This is the Frida agent that runs inside the target process. It is compiled with `frida-compile` through `build.js` (`node build.js <android|ios>`), once per platform into `dist/agent-<platform>.js`. It copies `src/<platform>` into `src/build/`, which imports `src/shared`, `src/gum`, `src/native` and `src/FrookyAgent.ts` through `../`. The Android build never includes `src/ios` and the iOS build never includes `src/android`.

## Target Platforms

Target platforms to support (ensure changes remain compatible across Linux x86_64 and macOS Apple Silicon / M1):

- Android devices (ARM64)
- Android Emulator (macOS ARM64, x86_64)
- iOS devices (ARM64)
- iOS Simulator (ARM64)
- Linux x86_64 (Debian)

## Layout

- `src/shared/`: platform-agnostic code: hook-file input types (`inputParsing/`), settings, events, decoder and hook base classes, `TargetPlatform` and `Readiness` (`platform.ts`), and shared RPC/standalone entry-point builders (`entryPoint.ts`).
- `src/android/`: Java/Kotlin hooking via `frida-java-bridge`, plus Java decoders. `platform.ts` wires Android's `PlatformSpec` (`TargetReady`, `AndroidStackTrace`, `androidHookKinds` from `javaHookKind.ts`).
- `src/ios/`: `objc/` hooks Objective-C methods via `frida-objc-bridge`, `swift/` Swift methods via `frida-swift-bridge` (`4.0.0-preview.1` preview, arm64 only). Shared iOS code sits directly in `src/ios/`: `platform.ts` wires iOS's `PlatformSpec` (`ImmediateReadiness`, `IosStackTrace`, `iosHookKinds.ts`), `typeLookup.ts` looks classes and types up again when `ModuleRegistry` settles after a module load (iOS has no `targetReady`), `iosStackTrace.ts` builds native-only stack traces.
- `src/gum/`: shared `frida-gum` primitives (listener multiplexing, CModule caller filter, FP registers, `ModuleRegistry`, code index, backtraces and unsafe-context checks) used across hook kinds.
- `src/native/`: native (C/C++) hooking and decoders, shared across platforms (`nativeHookKind.ts`).
- `src/FrookyAgent.ts`: entry class that wires hook normalization, managers and the event sender together from the platform's `HookKindDefinition[]` (`src/shared/hook/hookKind.ts`). Fingerprints and `ConfigDiff.toResolve` are keyed by `HookKind` (`src/shared/hook/hook.ts`).

## Things that bite

- **Input vs. normalized types.** Hook files allow shorthands (`- getKeyPair`, `[type, name, {settings}]`) and partial settings. `src/shared/inputParsing/Input*` types describe them and generate the JSON schema; the Python host validates hook files before sending them to the agent. The `normalize*` functions turn each hook into a `JavaHookDeclaration`, `ObjcHookDeclaration`, `SwiftHookDeclaration` or `NativeHookDeclaration` (`src/shared/hook/hookDeclaration.ts`) with complete settings. Internal code only ever sees these. Never reuse a normalized type in an input type. See `src/shared/inputParsing/README.md`.
- **Generated JSON schema.** `docs/schema/frooky-config.schema.json` and `frooky/frooky-config.schema.json` come from `npm run build:jsonSchema` (`scripts/generateJsonSchema.ts`).
- **Settings are merged, not replaced.** Decoder and hook settings cascade file → group → hook → param. See `FrookyAgent.ts`, `inputParsing/input*HookCollection.ts`, and `docs/additional-features.md#settings-precedence`.
- **Hot paths.** Hooks and decoders run on every intercepted call inside the target app. Cache `Java.use(...)` lookups and reflective results at module level (see `BundleDecoder.ts`), avoid per-call Frida↔Java round-trips, and respect `maxDepth` and `maxItems`.
- **Tests run in a live process.** `*.test.ts` files use `frida-test` (`describe`/`it`/`expect`) and execute inside `value_passing_java.frooky.target.app` on Android (`FRIDA_TEST_APP=<package>` overrides the host app), so `Java.use` works in them without coupling tests to the target app's own classes. Keep Android, shared, gum, and native unit tests self-contained (use standard Android/Java classes, `libc`, and inline `CModule` fixtures rather than `MastgTest` methods). They cannot run without a device. `npm run test:ios:simulator` runs the tests under `src/ios` and those of `src/shared`, `src/gum`, `src/native` and `src/FrookyAgent.test.ts` in an iOS Simulator app on a Mac (`FRIDA_TEST_APP=<bundle id>`, default the iOS target app `value_passing.frooky.target.app`), `npm run test:ios -- -U` on a USB device; the devcontainer can't run them. Shared and native tests run on both platforms: take the module of a C function with `moduleDefining()` or `LIBC` (`libc.so` on Android, e.g. `libsystem_c.dylib` on iOS) instead of naming `libc.so`, and register a test of what only one platform has (bionic, the Android linker, ELF) with `itOnAndroid()` or `itOnIos()` (`src/shared/testSupport.ts`), which reports it as skipped on the other platform. While changing agent code, run the affected tests with `npm run frida-test:android -- -U <paths>`, and all of them once at the end with `npm run test:android -- -U`, or `-- -D <serial>` with several devices attached (frida-test's device options, see `package.json`). A test that creates a `JavaHookManager` uses `createTestHookManager()` (`src/android/hook/testHookManager.ts`), whose `prepareDetach()` takes 0.1 s instead of 1 s.
- **Assert on values, not on booleans.** `expect(name).toMatch(/^ACTION_/)`, `toHaveLength()`, `toContain()`, `toBeInstanceOf()` and `toEqual()` show the values (and a diff) when they fail; `expect(a === b).toBe(true)` only shows `false`. `toEqual()` compares `NativePointer`s, `Int64`s and `ArrayBuffer`s by value, but Java and ObjC wrappers only by identity (the same object), so compare their contents explicitly, e.g. `expect(a.toString()).toBe(b.toString())`.
- `node_modules` in the devcontainer is a Docker volume. If dependencies look wrong, run `npm ci` rather than deleting the folder.
