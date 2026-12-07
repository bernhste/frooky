# Under the Hood: Swift Hooks (iOS, Beta)

How frooky hooks methods of Swift classes, structs and enums (`swiftClass:`, `swiftStruct:` and `swiftEnum:` collections) on iOS. Swift hooks are beta: this page describes what the source does, not all of it is tested on devices yet. What all hook kinds share, e.g. reloading, events and user scripts, is in [Under the Hood](./README.md). How to write Swift hooks is in [Swift Hook Declaration](../swift-hook-declaration.md); the calling convention and how it was measured are in [Swift Calling Convention](../swift-abi.md).

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Load the Swift Bridge](#load-the-swift-bridge)
  - [Resolve the Type](#resolve-the-type)
  - [Resolve the Method](#resolve-the-method)
  - [Locate the Arguments](#locate-the-arguments)
  - [Install the Hook](#install-the-hook)
  - [Timing](#timing)
- [Filters](#filters)
- [Decoders](#decoders)
  - [Layouts](#layouts)
  - [Values by Shape](#values-by-shape)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`SwiftHookManager` resolves and installs Swift hooks. A Swift hook declaration names a type, by its kind (`swiftClass`, `swiftStruct` or `swiftEnum`) and its name or a pattern, and a method, by its name, its name with argument labels, or its mangled symbol. It installs one hook per method (overload) it resolves to.

Swift has no runtime like Objective-C's that names methods and their types, and no type encodings. frooky finds everything from the metadata the Swift compiler leaves in each module and from the methods' symbols:

| Step      | Question                                   | Where frooky gets it from                                                                                        |
| --------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Locate    | Where is the type, where is the method?    | the type descriptors of every loaded module (`__swift5_types`), a class's vtable, a module's symbols and exports |
| Signature | What are its argument and return types?    | the method's demangled symbol, e.g. `MyApp.Api.login(user: Swift.String) throws -> Swift.Bool`                   |
| ABI       | Which register or memory holds each value? | the layout of each type, from the Swift runtime's metadata, and the rules of the calling convention on arm64     |
| Decode    | What is the value?                         | the Swift decoders, on the bytes copied out of the registers or memory                                           |

frooky hooks the method's code with Frida's Interceptor, with one listener per method for all its hooks (`FunctionListeners`). It uses [frida-swift-bridge](https://github.com/frida/frida-swift-bridge) for the types' metadata and a class's vtable, but not to hook or to read values: it reads the registers itself, by the [rules](../swift-abi.md#the-rules) in `swiftArgLocator.ts`.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts)
- [`swiftHookNormalizer.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookNormalizer.ts), [`inputSwiftHookCollection.ts`](../../frooky/agent/src/shared/inputParsing/inputSwiftHookCollection.ts)
- [Swift Calling Convention](../swift-abi.md)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|"type name<br/>or pattern"| idx["type index of the<br/>loaded modules"]
    idx -->|match| found(["found"])
    idx -->|no match| wait(["waiting"])
    wait -->|"a module loads<br/>that has it"| found
    found --> m["methods: by mangled symbol,<br/>vtable (class) or symbols<br/>(struct, enum)"]
    m --> sig["parse the demangled symbol,<br/>match name and labels"]
    sig --> loc["locate the arguments<br/>and the return value"]
    loc -->|known| hooks(["one hook per method"])
    loc -->|"unknown layout,<br/>async, stack"| skip(["skipped, warning"])
    m -->|none| nf(["not found"])
```

### Load the Swift Bridge

The iOS agent imports frida-swift-bridge only when a hook file has Swift hooks (`ensureSwiftAvailable()`): the bridge reads the metadata of every loaded module when it is imported, which an app without Swift hooks shouldn't pay for. If the bridge reports Swift as unavailable (it supports arm64 only), every Swift declaration is `not found` with a warning.

`swiftBridgeWorkarounds.ts` is imported before the bridge, as it patches parts of the bridge (frida-swift-bridge 3.0.2) that frooky runs into:

- **Nested types of the same name collide** in the bridge's type map, e.g. CryptoKit's `P256.Signing.PrivateKey` and `P256.KeyAgreement.PrivateKey`, both `CryptoKit.PrivateKey` there. frooky reads the type descriptors of every loaded module from `__swift5_types` itself and names each by walking its parent contexts (`qualifiedTypeName()`), e.g. `CryptoKit.Insecure.MD5`, as demangled symbols name them.
- **Weak-linked protocol conformances and arm64e pointers** crash the bridge when it is imported on a device: frooky patches the bridge's reading of indirect type descriptors and relative pointers.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`ensureSwiftAvailable()`)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts)

### Resolve the Type

`SwiftHookManager.resolveHooks()` groups the declarations by their kind and type and looks each one up once. The lookup uses a **type index** of the type descriptors of the loaded modules (`moduleTypeDescriptors()`), which reads each module once (`indexModules()`): every resolution pass first adds the modules loaded since the last one (`refreshTypeIndex()`), and a lookup that waits adds the modules each module load brings.

- Each type is indexed under its qualified name and each shorter name down to its own (`typeNameSuffixes()`): `CryptoKit.Insecure.MD5`, `Insecure.MD5` and `MD5`. A name finds the types of its kind that have it, e.g. `MD5` the types of that name in every module.
- A pattern, e.g. `MyApp.*ViewModel`, is matched against all these names of every type of the kind.
- The bridge's `Class`, `Struct` or `Enum` of a type is built only when a declaration matches it (`build()`): building one parses its vtable and fields, which for every type of every module would block the agent for many seconds.
- A type in an extension or a private one has no descriptor chain that names what encloses it, so it is indexed by its module and own name only, e.g. `MyApp.Bar`.

The lookup goes through `lookUpTypes()`, as for [Objective-C classes](./objc.md#resolve-the-class), which looks the type up right away and, if needed, again whenever a module loads (see [iOS](./README.md#ios-beta)):

- **A type name** that matches no indexed type logs a warning, and its declarations are `waiting` until a module load brings a type of that name. The lookup then searches the types of the newly loaded modules only.
- **A pattern** keeps matching for the rest of the session: on each module load, against the types of the newly loaded modules only. The hooks of later matches are installed and added to the same declaration (`LaterHooks`). A removed declaration stops looking (`wanted()`, `onRemoved()`).
- A lookup that found its type and has no pattern stops: it doesn't listen to module loads any more.

The symbol caches of `swiftMethodSymbols.ts` are cleared after each resolution pass and after the lookups of each module load (`clearSymbolCaches()`).

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`resolveHooks()`, `findTypes()`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`), [`moduleLoads.ts`](../../frooky/agent/src/ios/moduleLoads.ts)
- [`swiftRuntimeTypes.ts`](../../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (`indexModules()`, `refreshTypeIndex()`, `typeEntriesMatchingName()`, `typeEntriesOf()`)
- [`swiftBridgeWorkarounds.ts`](../../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) (`moduleTypeDescriptors()`, `qualifiedTypeName()`)

### Resolve the Method

For each type found, `candidateMethods()` lists the methods a declaration can match, each with its demangled symbol and address:

| Declared method                                 | Candidates                                                                                                                                                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A mangled symbol, e.g. `$s5MyApp3ApiC5loginyyF` | that one method (`findMethodBySymbol()`), looked up in the type's module, else in every module, e.g. for a method of an extension in another module. A symbol also finds methods the vtable doesn't list, e.g. a class's `final` methods |
| A name, of a class                              | the methods and initializers of the class's vtable that have a name (`$methods` of the bridge), named by their symbol                                                                                                                    |
| A name, of a struct or enum                     | every symbol and export of the type's module that demangles to `<type>.<method>(...) -> ...` (`findValueTypeMethods()`): struct and enum methods are dispatched statically, so they have no vtable                                       |

The symbols of a module come from its symbol table, then its exported functions not already listed: a framework's public methods are exported also when its symbol table doesn't list them, e.g. Apple's frameworks in the dyld shared cache. A symbol is demangled with the Swift runtime's `swift_demangle` only if it can belong to the type: in a mangled symbol, an identifier is prefixed with its length, a cheap check first.

Each candidate's demangled symbol is parsed (`parseSwiftMethodSignature()`) into the method's name, argument labels, argument types, return type, and whether it is `async` or `throws`; ownership modifiers such as `__shared` are dropped, `inout` stays. Then it must match the declaration (`matchesSwiftMethodDeclaration()`): `login` matches every overload, `login(user:password:)` only the one with these labels, `_` being an unlabeled argument, and a `*` matches any characters. A symbol frooky can't parse is skipped with a warning if its name matches.

Without `params`, the parameters are built from the signature: the argument types (without `inout`), the argument labels as names, `inout` arguments as `direction: inout` and the rest as `in`, each with the declaration's `decoderSettings`. With `params`, there must be one per argument (without `self`), else the method is skipped with a warning; the declared types are then the ones the values are decoded as, but where they are read from still comes from the symbol.

If no method matches, frooky warns, and the declaration is `not found`. If the type's module has no Swift symbols, e.g. an app built for release, the warning says so (`strippedReason()`): its structs' and enums' methods then aren't found at all, and its classes' methods have no names. The symbol caches are cleared after each resolution pass, so large frameworks' symbol tables aren't kept.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`candidateMethods()`, `resolveMethods()`, `strippedReason()`)
- [`swiftMethodSymbols.ts`](../../frooky/agent/src/ios/swift/swiftMethodSymbols.ts) (`findMethodBySymbol()`, `findValueTypeMethods()`, `hasSwiftSymbols()`, `clearSymbolCaches()`)
- [`swiftMethodDeclaration.ts`](../../frooky/agent/src/ios/swift/swiftMethodDeclaration.ts) (`parseSwiftMethodSignature()`, `matchesSwiftMethodDeclaration()`)

### Locate the Arguments

Before a method is hooked, `planSwiftArgs()` works out where each argument is on entry, and `locateSwiftReturnValue()` where the return value is on leave, from the [layout](#layouts) of each type in the signature:

- Each value is split into its parts, and each part takes the next free register, the integer parts from x0 to x7 and the floating-point parts from d0 to d7, counted separately. A value of more than 4 parts, or of a type whose layout its callers don't know (a library's struct that isn't `@frozen`), is passed by address in an x register, as is an `inout` argument.
- A return value is in the registers of a first argument, or, if it is passed by address, at the address the caller put in x8 on entry.
- `self` doesn't move the arguments: of a class method it is in x20.

A method is skipped with a warning if an argument's layout is unknown, e.g. a generic parameter or an existential (`any P`), as that argument would shift where the ones after it are; if it is `async`, whose calling convention frooky doesn't know yet; or if its arguments don't all fit into registers, as frooky doesn't read the stack yet. A return value of an unknown layout doesn't skip the method: it is hooked without its return value, with a warning. See [The Rules](../swift-abi.md#the-rules) and the [ABI matrix](../swift-abi.md#abi-matrix) for each rule and how it was measured.

**Source:**

- [`swiftArgLocator.ts`](../../frooky/agent/src/ios/swift/swiftArgLocator.ts) (`planSwiftArgs()`, `locateSwiftReturnValue()`, `readSwiftValue()`)

### Install the Hook

`registerHooks()` installs each hook (`install()`): it resolves the decoders of the parameters and the return value once (see [Decoders](#decoders)), creates its `NativeCallerFilter` if it has a `callerFilter`, and builds the hook's `enter` and `leave` callbacks (`createCallbacks()`). These plan once which arguments any decoder needs, as only those are read, and allocate scratch buffers for the register-passed `in` arguments and the return value, which every call reuses: the values are decoded right away, under the JS lock. Then the hook is added to the Interceptor listener of the method's address.

A hook is described by its type, method and argument labels in logs and the hook statistics, e.g. `MyApp.Api.login(user:password:)`. Unhooking removes the hook from the listener, and the last hook of a method detaches it.

Swift hooks are never swizzled: Swift methods have no `Method` to swizzle, and a class's vtable isn't changed. With Frida Gadget on a device that isn't jailbroken, Apple's Swift methods in the dyld shared cache therefore can't be hooked (see [Objective-C Hooks: Swizzling](./objc.md#swizzling)).

**Source:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`install()`, `createCallbacks()`)

### Timing

iOS has no `targetReady` point (see [iOS](./README.md#ios-beta)):

- A type of a module that is loaded when the hook file loads is hooked right away, before `loadFrookyConfigs` returns, i.e. before a spawned app is resumed. That covers the types of the app's main executable and of the frameworks it links.
- A type of a module that loads later is hooked on the JS thread, 50ms after the last module load settled. Its first calls, e.g. from the module's initializers, can happen before that and are missed.

## Filters

A Swift hook's `callerFilter` matches the module of the **direct caller** by the call's return address, with the same `NativeCallerFilter` and address ranges as a native hook (see [Native Hooks: Caller Filters](./native.md#caller-filters)). Each hook checks it at the start of `enter`, before the re-entry guard and before anything is read or decoded.

A method gets one listener for all of its hooks (`FunctionListeners`). If every hook of the method has a `callerFilter` and none records stack traces, that is the CModule listener of native hooks (`NativeFilteredListener`), which checks the filters in native code: a call that no filter matches never enters JavaScript. A Swift hook reads all of its values from registers, also `self` (x20), the return buffer (x8) and the thrown error (x21). The CModule passes the address of the call's registers on, on enter and on leave, and `cpuContextAt()` reads them by the names of Frida's `CpuContext` (see [Which Listener a Function Gets](./native.md#which-listener-a-function-gets)). A stack walk needs Frida's own `CpuContext`, so a method with a hook that records stack traces gets the JS listener, which checks each hook's filter in `enter`.

frooky swaps the listener when hooks are added or removed, as for [Objective-C hooks](./objc.md#which-listener-a-method-gets), and logs the choice with `-vv`:

```text
DEBUG  Caller filter on MyApp.Vault.store(_:): checked in native code
DEBUG  Caller filter on MyApp.Vault.load(): checked in JS, as a hook records stack traces
```

If the CModule can't be compiled, every method gets the JS listener.

`argFilter` works as for every hook kind, see [Argument Filters](./README.md#argument-filters). There are no blocked Swift methods.

## Decoders

`SwiftDecoderResolver` picks each decoder when the hook is installed, from the parameter's type, the one in the symbol or the declared one. A type of the standard library can be declared without its module, e.g. `Int64` for `Swift.Int64` (`qualifySwiftType()`).

| Type                                                              | Decoder                 | Output                                                                               |
| ----------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------ |
| `Swift.String`, `Swift.Character`                                 | `SwiftStringDecoder`    | the text, at most `maxItems` UTF-8 bytes                                             |
| An integer, `Bool` or floating-point type of the standard library | `SwiftPrimitiveDecoder` | the value; a 64-bit integer is a decimal string; a `Bool` reads only bit 0           |
| Any other type whose layout frooky knows                          | `SwiftValueDecoder`     | the value by its [shape](#values-by-shape), e.g. a struct as an object of its fields |
| A type whose layout frooky doesn't know                           | `SwiftFallbackDecoder`  | the address of the value                                                             |

A `decoder:` overrides the table: `string` (also a `Data` as UTF-8 text), `hex` and `base64` (the bytes of a `Data`, or the UTF-8 of a `String`), `constants` and `bitmask` (an integer, e.g. an option set); all but `string` need a type whose layout frooky knows.

**Sources:**

- [`swiftDecoderResolver.ts`](../../frooky/agent/src/ios/swift/decoders/swiftDecoderResolver.ts)
- [`swiftDecoders.ts`](../../frooky/agent/src/ios/swift/decoders/swiftDecoders.ts)

### Layouts

A **layout** (`SwiftLayout`) is what both the argument locator and the decoders need of a type: its size and alignment, its unused bit patterns (an `Optional` uses one for `nil` instead of a tag byte), its parts in registers, or none if it is passed by address, its **shape**, i.e. what its bytes mean, and its type metadata if known. `swiftLayoutOf()` finds the layout of a type by its demangled name, once per name:

1. **By name**, for the types frooky knows: the standard library's numbers, `Bool`, `String`, `Character`, Foundation's `Data` and `Date`, `CGFloat`, and the generic types of the standard library it knows by their arguments, e.g. `Swift.Optional<...>`, `Swift.Array<...>`, tuples and function types.
2. **Imported C types** (`__C.<name>`), which have no Swift metadata: the C structs of the SDK by their fields, and the C enums, option sets and typed constants of the SDK from the generated table `importedCTypes.ts`, as integers of their size.
3. **From the type metadata** of the Swift runtime, for any other struct, enum or class of a loaded module, also one frooky has never seen: its fields and their offsets, or its cases with their payloads, from the type's descriptor and its value witness table (`layoutOfMetadata()`). A generic type's metadata comes from the runtime by its mangled name.
4. **Library evolution:** a struct or enum of a module built for library evolution, as Apple's frameworks and the standard library are, that isn't `@frozen` (the generated table `frozenSwiftTypes.ts`), is passed by address, its layout private to its module. Its shape is `opaque`, with its fields or cases as its metadata gives them at run time, if the module has reflection metadata.

See [Passed Directly or by Address](../swift-abi.md#passed-directly-or-by-address) and [Measured: Type Layouts](../swift-abi.md#measured-type-layouts).

**Sources:**

- [`swiftTypeLayout.ts`](../../frooky/agent/src/ios/swift/swiftTypeLayout.ts) (`SwiftLayout`, `SwiftShape`, layouts by name)
- [`swiftRuntimeTypes.ts`](../../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (`swiftLayoutOf()`, `layoutOfMetadata()`, `isLibraryEvolution()`)
- [`frozenSwiftTypes.ts`](../../frooky/agent/src/ios/swift/frozenSwiftTypes.ts), [`importedCTypes.ts`](../../frooky/agent/src/ios/swift/importedCTypes.ts) (generated, see the `update-swift-abi` skill)

### Values by Shape

`decodeSwiftValue()` decodes the bytes at a value's address by its shape:

| Shape                           | Output                                                                                                                                                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `primitive`, `integer`, `float` | the number; 64-bit integers as decimal strings                                                                                                                                                                             |
| `string`                        | the text: small strings inline in the two words, native strings from their storage object, bridged ones from their `NSString`                                                                                              |
| `reference`                     | an Objective-C object [by its class](./objc.md#objects), a Swift object as its address, `nil` as `null`                                                                                                                    |
| `data`                          | a `Data` as hex, from the `NSData` it bridges to                                                                                                                                                                           |
| `date`                          | a `Date` as ISO 8601, e.g. `2026-12-06T10:00:00.000Z`                                                                                                                                                                      |
| `array`                         | the elements of a native array's storage, up to `maxItems`                                                                                                                                                                 |
| `struct`, `tuple`               | an object of the fields, or of a tuple's labels; a tuple without labels as a list, up to `maxDepth`                                                                                                                        |
| `optional`                      | `null` for `nil`, else the wrapped value; `nil` is told by the tag byte, a null reference, or the wrapped type's unused bit patterns                                                                                       |
| `enum`                          | the name of the case, e.g. `"blue"`, or an object of the case and its payload, e.g. `{ "ratio": 1.5 }`; the case comes from the value witness table                                                                        |
| `pointer`, `function`           | the address                                                                                                                                                                                                                |
| `opaque`                        | a library's struct or enum that isn't `@frozen`: the Objective-C object it bridges to, e.g. a `URL` as its `NSURL`, if its module has `_bridgeToObjectiveC()`; else its fields or case from its metadata; else its address |

Bridging casts the value to `AnyObject` with the Swift runtime (`swift_dynamicCast`), which calls the type's `_bridgeToObjectiveC()`. The value stays as it is; the object is released after decoding.

**Sources:**

- [`swiftDecoders.ts`](../../frooky/agent/src/ios/swift/decoders/swiftDecoders.ts) (`decodeSwiftValue()`, `readSwiftString()`)
- [`swiftBridging.ts`](../../frooky/agent/src/ios/swift/decoders/swiftBridging.ts) (`bridgedObject()`)

## Capture

A recorded call of a Swift hook goes through the [common steps](./README.md#capture-an-event), in the callbacks of `createCallbacks()`:

1. **On enter:** the `callerFilter` first, then the re-entry guard. `self` of a class's instance method is read from x20, for the event's `hashCode` (a hash of its address); a struct's or enum's `self` isn't read. Then the stack trace, if the hook needs one. Then the arguments that a decoder needs are read where the [argument locator](#locate-the-arguments) put them (`readSwiftValue()`): register parts are copied into a buffer at their offsets, a value passed by address is read where it points. An `in` or `inout` argument is decoded and checked against its `argFilter`. For a return value passed by address, x8 is kept.
2. **The original runs** and returns to the Interceptor.
3. **On leave:** a method that `throws` has the error it threw in x21, else 0. If it threw, the event gets no return value, and the error, bridged to an `NSError`, in its `exception` field. Otherwise the return value is read from the registers or the address kept from x8 and decoded first, then the `out` and `inout` arguments; an `inout` argument is read again from its address, as its value can change.
4. **Event:** `SwiftHookEvent` with `swiftType`, `swiftKind`, `method`, the demangled `symbol` of the hooked overload and its `mangledSymbol`, if known, to declare the hook by.

A method without a recorded return value, without `throws` and without `out` or `inout` arguments records its event on enter and has no leave callback.

**Sources:**

- [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (`createCallbacks()`, `leave()`, `describeSwiftError()`)
- [`swiftArgLocator.ts`](../../frooky/agent/src/ios/swift/swiftArgLocator.ts) (`readSwiftValue()`)
- [`swiftHookEvent.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookEvent.ts)

## Stack Traces

A Swift hook captures native frames only, with `nativeStackTrace: true`; `javaStackTrace` is ignored. The stack is walked from the call's CPU context, after `detectUnsafeContext()`, like an Objective-C hook with the Interceptor: on `signal-stack` or `low-stack` the stack trace is skipped with that reason (see [Native Hooks: Unsafe Calls](./native.md#unsafe-calls)). Swift methods show up by their demangled symbols, as `DebugSymbol` names Swift functions demangled on Darwin.

**Sources:**

- [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/native/nativeStackTrace.ts)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                               | Cached per                                               | Where                                |
| ------------------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------ |
| Type index: every type of the loaded modules by each of its names  | module, read once: at a resolution pass or a module load | `swiftRuntimeTypes.ts`               |
| The bridge's `Class`, `Struct` or `Enum` of a type                 | type, built when a declaration first matches it          | `swiftRuntimeTypes.ts` (`build()`)   |
| Layout of a type                                                   | demangled type name                                      | `swiftLayoutOf()`                    |
| Symbols and exports of a module, value type methods, mangled names | module, up to 8; cleared after each lookup pass          | `swiftMethodSymbols.ts`              |
| Demangled symbols                                                  | symbol, up to 10,000; cleared after each lookup pass     | `swiftMethodSymbols.ts`              |
| Argument locations, decoders, scratch buffers                      | hook, when it is installed                               | `SwiftHookManager.createCallbacks()` |
| Whether a type bridges to Objective-C                              | type metadata                                            | `swiftBridging.ts`                   |

**Source:** the files in the `Where` column
