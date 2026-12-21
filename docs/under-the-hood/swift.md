# Under the Hood: Swift Hooks (iOS, Preview)

How frooky hooks methods of Swift classes, structs and enums (`swiftClass:`, `swiftStruct:` and `swiftEnum:` collections) on iOS. Swift hooks are a preview, because version 4 of `frida-swift-bridge`, which they build on, is itself a preview. What all hook kinds share, e.g. reloading, events and user scripts, is in [Under the Hood](./README.md). How to write Swift hooks is in [Swift Hook Declaration](../swift-hook-declaration.md); the calling convention and how it was measured are in [Swift Calling Convention](../swift-abi.md).

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Load the Swift Bridge](#load-the-swift-bridge)
  - [Resolve the Type](#resolve-the-type)
  - [Resolve the Method](#resolve-the-method)
  - [Install the Hook](#install-the-hook)
  - [Timing](#timing)
- [Filters](#filters)
- [Decoders](#decoders)
  - [Values and Bridging](#values-and-bridging)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`SwiftHookManager` resolves and installs Swift hooks. A Swift hook declaration names a type, by its kind (`swiftClass`, `swiftStruct` or `swiftEnum`) and its name or a pattern, and a method, by its name, its name with argument labels, or its mangled symbol. It installs one hook per method (overload) it resolves to.

Swift has no runtime like Objective-C's that names methods and their types, and no type encodings. frooky finds types and methods from the metadata and symbol tables of the loaded modules, and builds against the v4 preview of [frida-swift-bridge](https://github.com/frida/frida-swift-bridge) to lower the Swift calling convention and read runtime values:

| Step      | Question                                   | Where frooky gets it from                                                                                               |
| --------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Locate    | Where is the type, where is the method?    | `Swift.enumerateTypes()` per Swift module (`__swift5_types`), and the module's symbols and exported functions           |
| Signature | What are its argument and return types?    | the method's demangled symbol (`Swift.demangle`), e.g. `MyApp.Api.login(user: Swift.String) throws -> Swift.Bool`       |
| ABI       | Which register or memory holds each value? | `Swift.Interceptor.attach` / `attachAsync` (via `attachSwiftHook()`), plus the generated SDK tables for `@frozen` and C |
| Decode    | What is the value?                         | frooky's Swift decoders, formatting the bridge's values and Objective-C bridged structs into bounded NDJSON             |

frooky multiplexes every hook on the same method address through one listener (`FunctionListeners`) wrapping `attachSwiftHook()`.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts)
- [`iosHookKinds.ts`](../../frooky/agent/src/ios/iosHookKinds.ts), [`inputSwiftHookCollection.ts`](../../frooky/agent/src/shared/inputParsing/inputSwiftHookCollection.ts)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)
- [Swift Calling Convention](../swift-abi.md)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|"type name<br/>or pattern"| idx["type index of the<br/>loaded modules"]
    idx -->|match| found(["found"])
    idx -->|no match| wait(["waiting"])
    wait -->|"a module loads<br/>that has it"| found
    found --> m["methods: by mangled symbol,<br/>or module symbols & exports"]
    m --> sig["parse the demangled symbol,<br/>match name and labels"]
    sig --> att["attachSwiftHook():<br/>Swift.Interceptor.attach / attachAsync,<br/>or registers for plain values"]
    att -->|supported| hooks(["one hook per method"])
    att -->|unsupported| skip(["skipped, warning"])
    m -->|none| nf(["not found"])
```

### Load the Swift Bridge

The iOS agent checks `Swift.available` only when a hook file has Swift hooks (`ensureSwiftAvailable()`). If the Swift runtime is unavailable in the process, every Swift declaration is `not found` with a warning.

[`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) works around bugs of the `frida-swift-bridge` preview until upstream fixes them; see [Where the Swift Bridge Falls Short](../swift-abi.md#where-the-swift-bridge-falls-short) for these, the open bugs, and possible upstream enhancements:

- **`Optional<T>` interceptor values:** unwraps `MetadataKind.Optional` values (`"none"` / `{ some: value }` and non-POD `SwiftValueObject`s of `Swift.Optional<T>`) that `Swift.Interceptor` leaves wrapped.
- **Metadata-less imported C types (`__C.*`):** falls back to a register reader backed by [`importedCTypes.ts`](../../frooky/agent/src/ios/swift/importedCTypes.ts) when `Swift.Interceptor.attach` cannot resolve a C enum, option set, or typed constant that has no Swift type descriptor.
- **`Swift.Character` values:** unwraps the `{ _str: string }` field object the bridge returns for a `Character` into its string.
- **Dispatch thunks:** names the dispatch thunk of a class method as its method while the bridge attaches, as the bridge can't parse the signature of a thunk (`attachToDispatchThunk()`). Some methods of Apple's frameworks have no other symbol on a device.
- **Dropped calls:** wraps the listener that the bridge attaches, as the bridge reads all arguments before a hook can look at the caller (`attachWithoutDroppedCalls()`, see [Filters](#filters)).

frooky's own code adds what the bridge doesn't do by design:

- **`@frozen` SDK types:** seeds `Swift.markFrozen()` from the generated [`frozenSwiftTypes.ts`](../../frooky/agent/src/ios/swift/frozenSwiftTypes.ts) table so generic and `@inlinable`-only `@frozen` structs in Apple's library-evolution frameworks are lowered directly in registers rather than treated as resilient (`seedFrozenSdkTypes()` in `swiftRuntimeTypes.ts`).
- **Non-POD `String`-field struct snapshots:** reconstructs a temporary `ValueInstance` for structs such as `Foundation.URLQueryItem` when `Swift.Interceptor` returns a plain field object instead of a `SwiftValueObject` facade, allowing `_bridgeToObjectiveC()` bridging (`swiftBridging.ts`).
- **Thrown errors:** describes the error, in `x21` or, for an `async` method, in `x20`, as the `NSError` it bridges to, as the bridge passes an Objective-C object as a bare pointer (`hook/swiftHook.ts`).
- **`async` results without a jailbreak:** hooks the function where the caller continues, whose address is in the call's `AsyncContext` (`ResumeParent`), as the bridge would redirect that address to machine code it creates at runtime, which iOS forbids. If `gum-graft` didn't prepare that function, the call is recorded without its result (`attachAsyncWithoutNewCode()`).
- **`async` calls:** keeps a call's state from enter to completion by its `AsyncContext` (`x22`), as `attachAsync` calls `onComplete` with a fresh `this` (`hook/swiftHook.ts`).
- **Methods without exports:** finds an app's `internal` and `private` methods in its symbol table (`LC_SYMTAB`, `findTypeMethods()` in `swiftMethodSymbols.ts`), which the bridge's member index doesn't read.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`ensureSwiftAvailable()`)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)
- [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (`attachSwiftHook()`), [`swiftBridging.ts`](../../frooky/agent/src/ios/swift/decoders/swiftBridging.ts), [`swiftRuntimeTypes.ts`](../../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (`seedFrozenSdkTypes()`)

### Resolve the Type

`SwiftHookManager.resolveHooks()` groups the declarations by their kind and type and looks each one up once. The lookup uses a **type index** of the loaded Swift modules (`Swift.images()` and `Swift.enumerateTypes()`), reading each module once (`indexModules()`): every resolution pass first adds the modules loaded since the last one (`refreshTypeIndex()`), and a lookup that waits adds the modules each module load brings.

- Each type is indexed under its qualified name and each shorter name down to its own (`typeNameSuffixes()`): `CryptoKit.Insecure.MD5`, `Insecure.MD5` and `MD5`. A name finds the types of its kind that have it, e.g. `MD5` the types of that name in every module.
- A pattern, e.g. `MyApp.*ViewModel`, is matched against all these names of every type of the kind.
- A type in an extension or a private one has no descriptor chain that names what encloses it, so it is indexed by its module and own name only, e.g. `MyApp.Bar`.

The lookup goes through `lookUpTypes()`, as for [Objective-C classes](./objc.md#resolve-the-class), which looks the type up right away and, if needed, again whenever a module loads (see [iOS](./README.md#ios-no-targetready)):

- **A type name** that matches no indexed type logs a warning, and its declarations are `waiting` until a module load brings a type of that name. The lookup then searches the types of the newly loaded modules only.
- **A pattern** keeps matching for the rest of the session: on each module load, against the types of the newly loaded modules only. The hooks of later matches are installed and added to the same declaration (`LaterHooks`). A removed declaration stops looking (`wanted()`, `onRemoved()`).
- A lookup that found its type and has no pattern stops: it doesn't listen to module loads any more.

The symbol caches of `swiftMethodSymbols.ts` are cleared after each resolution pass and after the lookups of each module load (`clearSymbolCaches()`).

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`resolveHooks()`, `findTypes()`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`), [`moduleRegistry.ts`](../../frooky/agent/src/gum/moduleRegistry.ts) (`onLoadSettled()`)
- [`swiftRuntimeTypes.ts`](../../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (`indexModules()`, `refreshTypeIndex()`, `typeEntriesMatchingName()`, `typeEntriesOf()`)

### Resolve the Method

For each type found, `candidateMethods()` lists the methods a declaration can match, each with its demangled symbol and address:

| Declared method                                 | Candidates                                                                                                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A mangled symbol, e.g. `$s5MyApp3ApiC5loginyyF` | that one method (`findMethodBySymbol()`), looked up in the type's module, else in every module, e.g. for a method of an extension in another module                                      |
| A name or pattern                               | every symbol and export of the type's module that demangles to `<type>.<method>(...) -> ...` (`findTypeMethods()`), covering classes (including `final` and `static`), structs and enums |

The symbols of a module come from its symbol table (`enumerateSymbols()`), skipping undefined (`0x0`) entries, then its exported functions (`enumerateExports()`) not already listed: a framework's public methods are exported even when its symbol table doesn't list them, e.g. Apple's frameworks in the dyld shared cache, while an app binary keeps its internal methods in `LC_SYMTAB`. For classes, an initializer hook attaches to both `init` and `__allocating_init` when both exist (release callers invoke `init` directly after allocating, while unoptimized and vtable callers invoke `__allocating_init`, which may inline `init`), suppressing the inner `init` call when `__allocating_init` delegates to it so each construction is recorded once with the returned instance's `hashCode`. Before anything else, symbols are filtered by the subwords of the names of the type and its outer types (or standard-library `S` substitutions), so that word-substituted mangled names still match: Foundation alone has over 100,000 symbols, and only those left are demangled. Searching all these names takes several milliseconds, so the symbols found for a word are kept for the next types (`candidateSymbols()`): a pattern such as `Foundation.URL*` searches once for `URL` and then finds the methods of `URL.Template.Value` among the results.

Each candidate's demangled symbol is parsed (`parseSwiftMethodSignature()`) into the method's name, argument labels, argument types, return type, and whether it is `async` or `throws`; ownership modifiers such as `__shared`, `borrowing`, `consuming`, `sending` and `isolated` are dropped, `inout` stays. Then it must match the declaration (`matchesSwiftMethodDeclaration()`): `login` matches every overload, `login(user:password:)` only the one with these labels, `_` being an unlabeled argument, and a `*` matches any characters. A symbol frooky can't parse is skipped with a warning if its name matches.

Without `params`, the parameters are built from the signature: the argument types (without `inout`), the argument labels as names, `inout` arguments as `direction: inout` and the rest as `in`, each with the decoder settings of the declaration. With `params`, there must be one per argument (without `self`), else the method is skipped with a warning.

If no method matches, frooky warns, and the declaration is `not found`. If the type's module has no Swift symbols, e.g. an app built for release, the warning says so (`strippedReason()`): its structs', enums' and classes' methods have no symbols. The symbol caches are cleared after each resolution pass, so large frameworks' symbol tables aren't kept.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`candidateMethods()`, `resolveMethods()`, `strippedReason()`)
- [`swiftMethodSymbols.ts`](../../frooky/agent/src/ios/swift/swiftMethodSymbols.ts) (`findMethodBySymbol()`, `findTypeMethods()`, `hasSwiftSymbols()`, `clearSymbolCaches()`)
- [`swiftMethodDeclaration.ts`](../../frooky/agent/src/ios/swift/swiftMethodDeclaration.ts) (`parseSwiftMethodSignature()`, `matchesSwiftMethodDeclaration()`)

### Install the Hook

`registerHooks()` installs each hook (`install()`): it resolves the decoders of the parameters and the return value once (see [Decoders](#decoders)), creates its `NativeCallerFilter` if it has a `callerFilter`, and builds the hook's `enter` and `leave` callbacks (`createCallbacks()`). Then the hook is added to the `FunctionListeners` multiplexer at the method's address, which attaches once via `attachSwiftHook()` (a listener that reads the registers itself for methods that only take and return plain values, i.e. integers, `Bool`, `Double`, `Float`, `String`, `Data`, arrays, and optionals of these, otherwise `Swift.Interceptor.attach` for synchronous methods, `Swift.Interceptor.attachAsync` for `async` methods, or the imported-C fallback for metadata-less `__C.*` types). The listener for plain values exists because the bridge takes about 35 µs per call, most of a hook's time (Issue 6 in [Where the Swift Bridge Falls Short](../swift-abi.md#where-the-swift-bridge-falls-short)). If the bridge cannot lower the method's signature, `registerHooks()` logs a warning and skips that hook.

A hook is described by its type, method and argument labels in logs and the hook statistics, e.g. `MyApp.Api.login(user:password:)`. Unhooking removes the hook from the listener, and the last hook of a method detaches it.

Swift hooks are never swizzled: Swift methods have no `Method` to swizzle, and a class's vtable isn't changed. On an iPhone without a jailbreak, where an Objective-C method of iOS is [swizzled](./objc.md#swizzling) instead, a Swift hook therefore needs an app prepared with `gum-graft`, and a hook of one of Apple's Swift methods only records the calls from the app's own binaries, see [Missing Events](../ios.md#missing-events).

**Source:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`install()`, `createCallbacks()`)
- [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (`attachSwiftHook()`)

### Timing

iOS has no `targetReady` point (see [iOS](./README.md#ios-no-targetready)):

- A type of a module that is loaded when the hook file loads is hooked right away, before `loadFrookyConfigs` returns, i.e. before a spawned app is resumed. That covers the types of the app's main executable and of the frameworks it links.
- A type of a module that loads later is hooked on the JS thread, 50ms after the last module load settled. Its first calls, e.g. from the module's initializers, can happen before that and are missed.

## Filters

A Swift hook's `callerFilter` matches the module of the **direct caller** by the call's return address, with the same `NativeCallerFilter` and address ranges as a native hook (see [Native Hooks: Caller Filters](./native.md#caller-filters)). Because Swift hooks attach through `Swift.Interceptor` rather than raw `Interceptor`, `FunctionListeners` runs in JavaScript mode. The bridge reads the arguments of a call before it calls the hook, which takes most of a call's time, so frooky wraps the listener: if the filters of all hooks on the method drop a call (`dropsCall()`), the bridge doesn't see it. If any hook wants the call, each hook checks its own filter again at the start of `enter`, before the re-entry guard, stack walk and decoder pass.

`argFilter` works as for every hook kind, see [Argument Filters](./README.md#argument-filters). There are no blocked Swift methods.

## Decoders

`SwiftDecoderResolver` picks each decoder when the hook is installed, from the parameter's type, the one in the symbol or the declared one. A type of the standard library can be declared without its module, e.g. `Int64` for `Swift.Int64` (`qualifySwiftType()`).

| Type                              |       Decoder        | Output                                                                                        |
| --------------------------------- | :------------------: | --------------------------------------------------------------------------------------------- |
| `Swift.String`, `Swift.Character` | `SwiftStringDecoder` | the text, truncated cleanly on UTF-8 code-point boundaries at `maxLength` bytes               |
| Any other Swift or C type         | `SwiftValueDecoder`  | the value formatted by `decodeSwiftValue()` (see [Values and Bridging](#values-and-bridging)) |

A `decoder:` overrides the table: `string` (`SwiftDataStringDecoder` for `Data` or `Optional<Data>` as UTF-8 text, `SwiftStringDecoder` otherwise, which also decodes a runtime `Data` in a generic or existential parameter as UTF-8 text), `hex` (`SwiftHexDecoder` for `Data`, `String`, integers and floats), `base64` (`SwiftBase64Decoder` for `String` and `Data`), and `constant` / `bitmask` (`SwiftConstantsDecoder` / `SwiftBitmaskDecoder` for Swift integers and imported C enums or option sets). On generic parameters (`A`) and existentials (`Any`), the custom decoders inspect the runtime value.

**Sources:**

- [`swiftDecoderResolver.ts`](../../frooky/agent/src/ios/swift/decoders/swiftDecoderResolver.ts)
- [`swiftDecoders.ts`](../../frooky/agent/src/ios/swift/decoders/swiftDecoders.ts)

### Values and Bridging

`Swift.Interceptor` materializes arguments and return values as JS primitives, `Int64`/`UInt64`, plain field/enum/tuple snapshots, or borrowed `SwiftObject` facades (`SwiftClassObject` for class instances, `SwiftValueObject` for non-POD value types and `inout` storage). For `Data`, arrays and `Optional`s of plain values, [`swiftMemoryReaders.ts`](../../frooky/agent/src/ios/swift/decoders/swiftMemoryReaders.ts) reads the memory of the value itself, also if the value comes from the bridge: it's faster than calling Swift functions for each value, and an array stops at `maxItems`, while `$container()` reads all elements first. `decodeSwiftValue()` turns the values into bounded NDJSON values:

| Value                                            | Output                                                                                                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Int`, `Int64`, `UInt`, `UInt64`, `Int128`       | a decimal string (`Int64`/`UInt64`/`bigint` `.toString()`)                                                                                                                 |
| Narrow integers, `Float`, `Double`, `CGFloat`    | a number (`CGFloat`'s `native` field unwrapped)                                                                                                                            |
| `Bool`                                           | `true` or `false`                                                                                                                                                          |
| `String`, `Character`                            | the string, up to `maxLength` UTF-8 bytes                                                                                                                                  |
| `Foundation.Date`                                | ISO 8601 from `_time` + `978307200` seconds                                                                                                                                |
| `Foundation.Data`                                | printable UTF-8 text or hex (`byteFormat`), up to `maxLength` bytes, read from its storage (`SwiftData`)                                                                   |
| `Array`, `ContiguousArray`                       | elements read from the array's storage, up to `maxItems` and `maxDepth` (`SwiftArray`); Cocoa-backed storage decoded via the Objective-C decoders                          |
| `Set`, `Dictionary`                              | elements or `{key: value}` entries from `value.$container()`, up to `maxItems` and `maxDepth`; Cocoa-backed storage decoded via the Objective-C decoders                   |
| Bridged Apple structs (`URL`, `URLRequest`, ...) | the Objective-C object returned by `value.$call("_bridgeToObjectiveC")` (checked via `instanceMethods()` so non-bridged structs aren't boxed into `_SwiftValue`), released |
| Structs, tuples, enums, `Optional`s              | structs as field objects, labeled tuples as objects and unlabeled tuples as arrays, enums as case name or `{case: payload}`, `Optional`s as `null` or the unwrapped value  |
| Existentials (`any P`) and generic values (`T`)  | projected by `frida-swift-bridge` to the dynamic value or class reference                                                                                                  |
| Objective-C classes and typed constants (`__C.`) | Objective-C objects [by their class](./objc.md#objects), C integers/floats by their underlying C type (`importedCTypes.ts`)                                                |
| Swift class instances, closures                  | the instance or code address as `0x...` (`null` for `nil`)                                                                                                                 |

**Sources:**

- [`swiftDecoders.ts`](../../frooky/agent/src/ios/swift/decoders/swiftDecoders.ts) (`decodeSwiftValue()`)
- [`swiftMemoryReaders.ts`](../../frooky/agent/src/ios/swift/decoders/swiftMemoryReaders.ts) (`plainReaderOf()`, `SwiftData`, `SwiftArray`)
- [`swiftBridging.ts`](../../frooky/agent/src/ios/swift/decoders/swiftBridging.ts) (`bridgedObject()`, `bridgedSnapshotFields()`)
- [`frozenSwiftTypes.ts`](../../frooky/agent/src/ios/swift/frozenSwiftTypes.ts), [`importedCTypes.ts`](../../frooky/agent/src/ios/swift/importedCTypes.ts) (generated, see the `update-swift-abi` skill)

## Capture

A recorded call of a Swift hook goes through the [common steps](./README.md#capture-an-event), in the callbacks of `createCallbacks()`:

1. **On enter:** the `callerFilter` first (see [Filters](#filters)), then the re-entry guard (`enterHookCode()`). `self` of a class's instance method is read from `x20` for the event's `hashCode` (a hash of its address). Then the `in` and `inout` arguments passed by `Swift.Interceptor` are decoded and checked against their `argFilter`, and then the stack trace is built if the hook needs one. An `inout` argument arrives as a borrowed `SwiftValueObject` pointing at the caller's storage, so keeping it on the call state lets `leave` read the mutated value after the callee runs.
2. **The original runs** and returns (or, for an `async` method, continues in its caller, which `Swift.Interceptor.attachAsync` or, without a jailbreak, `attachAsyncWithoutNewCode()` observes, correlated by the `AsyncContext` pointer in `x22`).
3. **On leave:** if the method threw (`error !== undefined`), the thrown error (in `x21`, or in `x20` for an `async` method) is formatted via Objective-C (`NSError` description) or `SwiftError` into the event's `exception` field, with no `returnValue`. Otherwise the return value is decoded first, then any `out` and `inout` arguments from their live storage.
4. **Event:** `SwiftHookEvent` with `swiftType` (specialized with runtime type arguments on generic types), `swiftKind`, `method` (with its argument labels), `methodType` (`static` or `instance`), and the binary's mangled `symbol`, if known, to declare the hook by.

A synchronous method without a return value, without `throws` and without `out` or `inout` arguments records its event on enter and has no leave callback.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`createCallbacks()`, `leave()`, `formatSwiftException()`)
- [`swiftHook.ts`](../../frooky/agent/src/ios/swift/hook/swiftHook.ts) (`attachSwiftHook()`)
- [`swiftHookEvent.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookEvent.ts)

## Stack Traces

A Swift hook captures native frames only, with `nativeStackTrace: true`; `javaStackTrace` has no effect. The stack is walked from the call's CPU context, after `detectUnsafeContext()`, like an Objective-C hook with the Interceptor: on `signal-stack` or `low-stack` the stack trace is skipped with that reason (see [Native Hooks: Unsafe Calls](./native.md#unsafe-calls)). Swift methods show up by their demangled symbols, as `DebugSymbol` names Swift functions demangled on Darwin.

**Sources:**

- [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/gum/nativeStackTrace.ts)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                              | Cached per                                                          | Where                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------- |
| Type index: every type of the loaded modules by each of its names | module, read once: at a resolution pass or a module load            | `swiftRuntimeTypes.ts`                  |
| Symbols and exports of a module, type methods, mangled names      | module (symbols of up to 8 modules); cleared after each lookup pass | `swiftMethodSymbols.ts`                 |
| Demangled symbols                                                 | symbol, for the session                                             | `frida-swift-bridge` (`Swift.demangle`) |
| Struct field types and enum case payload types                    | type name                                                           | `swiftDecoders.ts` (`memberTypesOf()`)  |
| Decoders and caller filters                                       | hook, when it is installed                                          | `SwiftHookManager.install()`            |
| Whether a type declares `_bridgeToObjectiveC()`                   | type name                                                           | `swiftBridging.ts`                      |

**Source:** the files in the `Where` column
