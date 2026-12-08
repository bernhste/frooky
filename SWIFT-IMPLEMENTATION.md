# Swift Implementation Archive (Pre-`frida-swift-bridge` v4)

This branch (`archive/swift-custom-abi`) preserves frooky's custom Swift ABI, reflection, and hook layer built on top of `frida-swift-bridge` `^3.0.2` (with `frida` `^17.31.1`), captured immediately before migrating `main` to `frida-swift-bridge` `4.0.0-preview.1`.

Use this document as a map of what existed, how all the pieces fit together, what worked vs. what was still open, and how to restore either the full implementation or individual pieces (such as the SDK C-enum table) if needed.

## Why This Custom Layer Existed

`frida-swift-bridge` `3.0.2` could not hook arbitrary Swift functions on arm64/arm64e iOS apps on its own:

- Its `Swift.Interceptor` assumed every argument sat sequentially in `x0, x1, ...` by raw byte size (ignoring `d0–d7` floating-point registers, indirect-by-address passing for >4-part or non-`@frozen` resilient types, `x8` indirect returns, trailing struct `self`, and `x21` `swifterror`).
- Its demangled-signature parser failed on ownership modifiers (`__shared`), generic types, and `throws`.
- Its module type map keyed types as `${module}.${name}` without enclosing types, colliding nested types like `CryptoKit.P256.Signing.PrivateKey` and `P256.KeyAgreement.PrivateKey`.
- Its `lib/macho.js` ran eagerly at import time and crashed on physical arm64e iOS devices when encountering unbound (`0x0`) weak-linked indirect protocol conformance descriptors or unstripped PAC pointers.

Because of those limitations, frooky only used `frida-swift-bridge` `3.0.2` for descriptor wrappers (`TargetClassDescriptor`, `TargetStructDescriptor`, `TargetEnumDescriptor`) and class vtable entries (`Class.$methods`), and implemented the rest of the Swift pipeline itself.

## Architecture Overview

1. **Bridge patches & descriptor scan (`swiftBridgeWorkarounds.ts`):**
   - Loaded before any import of `frida-swift-bridge` to strip arm64e PAC bits on `RelativeIndirectablePointer.prototype.get` and guard `NULL` (`0x0`) in `TargetProtocolConformanceDescriptor.prototype.getTypeDescriptor`.
   - Scanned each module's `__TEXT,__swift5_types` section directly via `getsectiondata` and walked parent context descriptors to build full nested names (e.g. `CryptoKit.Insecure.MD5`).
2. **Incremental type index & runtime metadata reader (`swiftRuntimeTypes.ts`):**
   - Indexed loaded modules incrementally (`indexModules()`), mapping every type under its qualified name and dot-separated suffixes (`CryptoKit.Insecure.MD5`, `Insecure.MD5`, `MD5`) while deferring `new Class/Struct/Enum(...)` construction until a hook matched.
   - Read Value Witness Tables (`size`, `alignment`, `extraInhabitants`, `getEnumTag`, `destructiveProjectEnumData`, `getEnumTagSinglePayload`) and field descriptors (`swift_getTypeByMangledNameInContext`) directly from runtime metadata.
   - Treated any module outside `.app/` as built for library evolution: its structs and enums passed indirectly by address unless listed in `frozenSwiftTypes.ts` (while still retaining current-process fields/cases under `shape.resilient` for decoding).
3. **Type layouts & Clang chunk lowering (`swiftTypeLayout.ts`):**
   - Modeled types as `SwiftLayout` (`size`, `alignment`, `extraInhabitants`, register `parts`, `SwiftShape`, optional `metadata`).
   - Implemented Clang's `SwiftAggLowering` rule (`lowerParts()`): adjacent integer parts within the same 8-byte chunk merge into the narrowest aligned power-of-two integer unit, floats stay in separate FP registers, and values exceeding `MAX_DIRECT_PARTS = 4` pass by address.
   - Resolved metadata-less SDK C structs (`CGPoint`, `CGSize`, `CGRect`, `CGVector`, `_NSRange`) and SDK C enums, option sets, and typed constants (`importedCTypes.ts`).
4. **Method discovery & signature matching (`swiftMethodSymbols.ts`, `swiftMethodDeclaration.ts`):**
   - Combined `module.enumerateSymbols()` and function entries from `module.enumerateExports()` (so both `internal` app symbols in `LC_SYMTAB` and public framework exports in the dyld shared cache were found), pre-filtering by length-prefixed mangled identifiers before calling `swift_demangle`.
   - Supported class vtable lookup (`Class.$methods`), direct mangled-symbol lookup (`$s...` / `_$s...`, including `final` methods and cross-module extensions), and explicit stripped-binary warnings (`hasSwiftSymbols()`).
   - Parsed demangled Swift signatures (`parseSwiftMethodSignature()`) and matched bare names, selector labels (`init(string:)`), and `*` wildcards.
5. **Register & indirect-buffer planning (`swiftArgLocator.ts`):**
   - Assigned independent `x0–x7` and `d0–d7`/`s0–s7` counters per lowered scalar part, indirect addresses for >4-part/resilient/`inout` values, and `x8` indirect return buffers (`locateSwiftReturnValue()`).
   - Reassembled register-split values into reusable per-hook scratch buffers (`readSwiftValue()`).
6. **Hook orchestration & native caller filtering (`hook/swiftHookManager.ts`):**
   - Installed hooks via `FunctionListeners` + `NativeFilteredListener` (CModule): when all hooks on a function had a `callerFilter` and none captured stack traces, non-matching callers were dropped in C without entering JS.
   - Tracked patched ranges in `HookedCodeIndex`, guarded callbacks with `enterHookCode()` / `leaveHookCode()`, read class `self` from `x20` for `hashCode`, and bridged thrown errors in `x21` to `NSError` for `exception`.
   - Skipped decoding unused parameters based on `inArgDecoders` / `outArgDecoders`.
7. **Bounded decoding & Objective-C bridging (`decoders/`):**
   - Enforced `maxItems` and `maxDepth` _before_ copying bytes out of `Swift.String`, `Swift.Array`, `Foundation.Data`, structs, tuples, and enums; masked `Swift.Bool` and `Optional` tag bytes with `& 1`; formatted 64-bit integers as decimal strings and `Foundation.Date` as ISO 8601.
   - Bridged Apple value types exporting `_bridgeToObjectiveC` (`Foundation.URL`, `Data`, `URLRequest`, `URLComponents`, `URLQueryItem`, `TimeZone`, `UUID`) via `swift_dynamicCast` to `AnyObject` (`swiftBridging.ts`), then ran frooky's Objective-C decoders and released the temporary object.
   - Provided `string`, `hex`, `base64`, `constants`, and `bitmask` custom Swift decoders.

## File Inventory

### Agent Swift Layer (`frooky/agent/src/ios/swift/`)

| File                                            | Role                                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `swiftBridgeWorkarounds.ts` (`.test.ts`)        | PAC stripping, `0x0` indirect conformance guard, `__swift5_types` reader, nested qualified names         |
| `swiftRuntimeTypes.ts`                          | Module type index, runtime metadata/VWT/field-descriptor reader, generic mangling, `@frozen` check       |
| `swiftTypeLayout.ts` (`.test.ts`)               | `SwiftLayout`/`SwiftShape` definitions, `lowerParts()` chunk merging, C struct & `importedCTypes` lookup |
| `swiftArgLocator.ts` (`.test.ts`)               | `planSwiftArgs()`, `locateSwiftReturnValue()`, `readSwiftValue()` on arm64 registers                     |
| `swiftMethodDeclaration.ts` (`.test.ts`)        | Demangled signature parser, selector/overload/wildcard matching                                          |
| `swiftMethodSymbols.ts`                         | Symbol-table + export-trie scanner, `swift_demangle` cache, value-type & mangled-symbol lookup           |
| `frozenSwiftTypes.ts`                           | Generated table of `@frozen` structs/enums per SDK module (from `.swiftinterface` files)                 |
| `importedCTypes.ts`                             | Generated table of SDK `__C.*` C enums, option sets, and typed constants (from SDK C headers)            |
| `hook/swiftHookManager.ts` (`.test.ts`)         | `SwiftHookManager`: resolution, `laterHooks`, `FunctionListeners` + CModule `callerFilter`, capture      |
| `hook/swiftHook.ts`                             | `SwiftHook` interface and `describeSwiftHook()`                                                          |
| `hook/swiftHookEvent.ts`                        | `SwiftHookEvent` NDJSON event representation                                                             |
| `hook/swiftHookNormalizer.ts`                   | Normalizes YAML `swiftClass` / `swiftStruct` / `swiftEnum` hook collections                              |
| `decoders/swiftDecoders.ts` (`.test.ts`)        | Bounded raw-memory decoders + `string`, `hex`, `base64`, `constants`, `bitmask`                          |
| `decoders/swiftDecoderResolver.ts` (`.test.ts`) | Maps Swift types and `decoder:` names to `Decoder<SwiftValue>` instances                                 |
| `decoders/swiftBridging.ts`                     | `bridgedObject()` via `_bridgeToObjectiveC` check + `swift_dynamicCast` to `AnyObject`                   |
| `inputSwiftHookCollection.test.ts`              | Input schema validation tests for Swift hook collections                                                 |

### Tooling, Probes, Docs & Tests

- **SDK table generator:** `scripts/generate_sdk_tables.py` (generates both `frozenSwiftTypes.ts` and `importedCTypes.ts` on macOS with Xcode).
- **Empirical ABI probe:** `frooky/agent/probes/ios/` (`runSwiftAbiProbe.ts`, `swiftAbiProbe.ts`, `swiftAbiCatalog.ts`, `probeSupport.ts`) and measured reports in `docs/swift-abi/ios-simulator-arm64.json` and `docs/swift-abi/ios-device-arm64e.json`.
- **Agent skill:** `.agents/skills/update-swift-abi/SKILL.md`.
- **Documentation:** `docs/swift-abi.md`, `docs/under-the-hood/swift.md`, `docs/swift-hook-declaration.md`, `docs/decoders-swift.md`, and examples under `docs/examples/ios/swift/` (including `api_examples.yaml`).
- **Target app & host integration tests:** `tests/target-apps/ios/value-passing/MastgTest.swift` and `tests/host/integration/ios/` (`test_value_passing_swift.py`, `test_examples.py`, `test_stripped_app.py`, `test_frida_flags.py`).
- **CI workflows:** `.github/workflows/test-agent-ios.yml`, `.github/workflows/test-host-ios.yml`, `.github/workflows/build-target-apps-ios.yml`.

## Capability Status in This Snapshot

| Capability                                                                                      | Status in This Branch                                                                                   |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Primitives, floats (`d0–d7`), `Bool` (bit 0), pointers, `String`, `Character`                   | Supported                                                                                               |
| Small structs/tuples (≤4 lowered parts) & large structs (>4 parts, indirect/`x8`)               | Supported                                                                                               |
| `Optional` (tag byte, null pointer, and VWT extra-inhabitant `getEnumTagSinglePayload`)         | Supported                                                                                               |
| Enums without payload & single/multi-payload enums (including `indirect` cases)                 | Supported                                                                                               |
| Non-`@frozen` Apple SDK structs/enums (`URL`, `Date`, `SymmetricKey`, `Calendar.Component`)     | Supported via `frozenSwiftTypes.ts` + ObjC bridging / resilient metadata                                |
| Concrete `@frozen` generic structs (`Swift.Range<Swift.Int>`, `Swift.Array<T>`)                 | Supported                                                                                               |
| Imported C structs (`CGPoint`, `CGRect`, `_NSRange`) & `__C.*` C enums / option sets            | Supported via `importedCTypes.ts`                                                                       |
| `inout` parameters (`argsIn` + `argsOut`) & untyped `throws` (`x21` → `NSError` in `exception`) | Supported                                                                                               |
| Native CModule `callerFilter` fast-path (`NativeFilteredListener`)                              | Supported                                                                                               |
| Memory-bounded `maxItems` / `maxDepth` before reading strings, arrays, or `Data`                | Supported                                                                                               |
| Physical arm64e framework / arm64 app execution on iOS devices                                  | Supported                                                                                               |
| Stack arguments (>8 GP or >8 FP registers, or straddling `x7`/`sp`)                             | Skipped with warning                                                                                    |
| Unspecialized generic functions/parameters (`<T>`, witness tables)                              | Skipped with warning                                                                                    |
| Existentials (`any P`, protocol compositions)                                                   | Open (skipped / address only)                                                                           |
| `async` functions & `modify` coroutine accessors                                                | Skipped with warning                                                                                    |
| Typed `throws(E)` (Swift 6)                                                                     | Not supported (untyped `throws` only)                                                                   |
| `Swift.Set` & `Swift.Dictionary` element decoding                                               | Decoded as storage address only                                                                         |
| Third-party `.xcframework` modules built with library evolution (not in Apple SDK table)        | Not detected unless in `frozenSwiftTypes.ts` (treated as library-evolution indirect if outside `.app/`) |

## Restoring From This Branch

To inspect or bring back specific files from this snapshot while on `main`:

```bash
# Inspect differences against this archive branch
git --no-pager diff archive/swift-custom-abi -- frooky/agent/src/ios/swift/

# Restore only the SDK C-enum table and generator (e.g. once upstream adds a __C.* type hook)
git checkout archive/swift-custom-abi -- \
  frooky/agent/src/ios/swift/importedCTypes.ts \
  scripts/generate_sdk_tables.py

# Full rollback of the Swift agent layer, docs, and SDK generator
git checkout archive/swift-custom-abi -- \
  frooky/agent/package.json \
  frooky/agent/package-lock.json \
  frooky/agent/src/ios/swift/ \
  scripts/generate_sdk_tables.py \
  .agents/skills/update-swift-abi/SKILL.md \
  docs/swift-abi.md \
  docs/under-the-hood/swift.md \
  docs/swift-hook-declaration.md \
  docs/decoders-swift.md \
  docs/examples/ios/swift/
```
