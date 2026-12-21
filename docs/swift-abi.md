# Swift Calling Convention (iOS, Preview)

Developer notes on what frooky needs to hook Swift functions: where a Swift function is, what its types are, in which registers or memory its values are, and how to decode them. frooky hooks Swift methods with the v4 preview of [frida-swift-bridge](https://github.com/frida/frida-swift-bridge) (`4.0.0-preview.1`, `Swift.Interceptor.attach` / `attachAsync`, wrapped by `attachSwiftHook()` in [`swiftHook.ts`](../frooky/agent/src/ios/swift/hook/swiftHook.ts)) and formats the resulting values in [`swiftDecoders.ts`](../frooky/agent/src/ios/swift/decoders/swiftDecoders.ts).

> [!IMPORTANT]
> frooky hooks and decodes Swift by rules, not by a list of known functions or types. For a method it finds, it reads the parameter and return types from the method's demangled symbol, the layout of each type from the Swift runtime's metadata in the running app, and applies the rules of the calling convention to that layout. This works for types frooky has never seen: the app's own, and those of any Apple framework, e.g. `Calendar.range(of:in:for:)`, which no part of frooky names.
>
> The functions and types this page names are examples that check a rule: one per rule, measured by the [Swift ABI probe](#the-swift-abi-probe) or tested by an agent test. They aren't what frooky is limited to. What frooky can't hook or decode yet is in the "skipped" and "open" rows of the [ABI matrix](#abi-matrix) and in [Open Questions](#open-questions).

<!-- TOC -->

- [Four Layers](#four-layers)
  - [Locate](#locate)
  - [Signature](#signature)
  - [ABI](#abi)
  - [Decode](#decode)
- [The Rules](#the-rules)
- [ABI Matrix](#abi-matrix)
- [Passed Directly or by Address](#passed-directly-or-by-address)
- [Measured: Type Catalog](#measured-type-catalog)
- [Measured: Apple's APIs](#measured-apples-apis)
  - [Return Values](#return-values)
- [Measured: Type Layouts](#measured-type-layouts)
- [Demangled Names of Apple's APIs](#demangled-names-of-apples-apis)
- [Where the Swift Bridge Falls Short](#where-the-swift-bridge-falls-short)
  - [Bugs Worked Around in frooky](#bugs-worked-around-in-frooky)
  - [Open Bugs](#open-bugs)
  - [Possible Upstream Enhancements](#possible-upstream-enhancements)
- [Open Questions](#open-questions)
- [The Swift ABI Probe](#the-swift-abi-probe)

<!-- /TOC -->

## Four Layers

To record a call of a Swift method, frooky does four tasks, one after the other. Each one is a layer: it needs the result of the layer before it. Every layer uses `frida-swift-bridge`, imported as `Swift`, for access to the Swift runtime; frooky adds what the bridge doesn't do.

| Layer                   | Task                                                                           | Bridge API                                | What frooky adds                                                        |
| ----------------------- | ------------------------------------------------------------------------------ | ----------------------------------------- | ----------------------------------------------------------------------- |
| [Locate](#locate)       | Find the method's code.                                                        | `Swift.enumerateTypes()`                  | `findTypeMethods()`, matching to the hook file                          |
| [Signature](#signature) | Get the types of its arguments and return value.                               | `Swift.demangle()`                        | `parseSwiftMethodSignature()`                                           |
| [ABI](#abi)             | Find each value in the registers or memory when the method starts and returns. | `Swift.Interceptor.attach`, `attachAsync` | Two SDK tables, a register reader for imported C types and plain values |
| [Decode](#decode)       | Turn each value into the event's JSON.                                         | Reads each value into JavaScript          | Swift decoders, unwrapping `Optional`s and `Character`s                 |

### Locate

- **Bridge:** `Swift.enumerateTypes()` gives the types of each loaded Swift module, from the type descriptors of its `__swift5_types` section.
- **frooky:** finds each type's methods and their addresses in the module's symbols and exported functions, also methods the module doesn't export (`findTypeMethods()` in [`swiftMethodSymbols.ts`](../frooky/agent/src/ios/swift/swiftMethodSymbols.ts), see [Possible Upstream Enhancements](#possible-upstream-enhancements)), and matches them to the hook file's declarations.

### Signature

- **Bridge:** `Swift.demangle()` demangles the method's symbol, e.g.

  ```text
  $s10Foundation4DataV5write2to7optionsyAA3URLV_So20NSDataWritingOptionsVtKF
  Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()
  ```

- **frooky:** parses the demangled symbol into argument labels, parameter types and the return type (`parseSwiftMethodSignature()` in [`swiftMethodDeclaration.ts`](../frooky/agent/src/ios/swift/swiftMethodDeclaration.ts)).

### ABI

- **Bridge:** `Swift.Interceptor.attach` (`attachAsync` for an `async` method) hooks the method and finds each value by the layout of its type, from the Swift runtime's metadata in the app, and [the rules](#the-rules) of the calling convention.
- **frooky:**
  - Two tables of the iOS SDK for what the app can't tell: which of Apple's types are `@frozen`, passed to `Swift.markFrozen()`, and the C types of imported C enums ([Passed Directly or by Address](#passed-directly-or-by-address)).
  - The workaround of Issue 2 in [`swiftBridgeWorkarounds.ts`](../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts) ([Bugs Worked Around in frooky](#bugs-worked-around-in-frooky)): a register reader for methods with imported C types, which the bridge can't hook.

### Decode

- **Bridge:** reads each value into JavaScript: a number or string, an object of a struct's fields, or a `SwiftObject` that refers to the value in memory.
- **frooky:**
  - Swift decoders ([`swiftDecoders.ts`](../frooky/agent/src/ios/swift/decoders/swiftDecoders.ts)) turn that into the event's JSON, e.g. a `Data` into UTF-8 text or hex, or a `URL` into its string.
  - The workarounds of Issues 1 and 3 ([Bugs Worked Around in frooky](#bugs-worked-around-in-frooky)): unwrapping `Optional`s and `Character`s, which the bridge leaves wrapped.

The rest of this page is about the ABI layer: the rules of the calling convention, the measurements that checked them, and where the bridge falls short. How frooky locates methods and decodes values is in [Under the Hood: Swift Hooks](./under-the-hood/swift.md).

## The Rules

The rules of the calling convention are spread over Arm's AAPCS64 and Apple's deviations from it ("Writing ARM64 code for Apple platforms"), the Swift registers of LLVM's AArch64 backend (`swiftself` in x20, `swifterror` in x21, `swiftasync` in x22), Clang's `SwiftCallingConv.cpp`, which splits a value into registers, and the Swift compiler's `lib/IRGen`. The Swift repository's `docs/ABI/` explains them, but not completely. The Swift 5 ABI is stable on Apple platforms: new Swift features add rules, existing rules don't change.

The registers of a value follow from its type's layout and the parameters before it, whatever the type is:

- Each value is split into parts. A struct or tuple is split into its fields, a `String` into its two words, an `Optional` into its value and a tag. An enum with payloads is split into the words of its largest payload, as integers even for a `Double` payload, and a tag. Integer parts in the same 8 bytes are merged into one ([Passed Directly or by Address](#passed-directly-or-by-address)).
- Each part takes the next free register: integer and pointer parts from x0 to x7, floating-point parts from d0 to d7. The two counters are independent, so the order of the parameters changes the registers by this rule alone. A part narrower than its register is in its low bits; of a `Bool`, only bit 0 counts.
- Parts that find no free register go to the stack from `sp`, one by one: a struct can start in x7 and end on the stack, unlike a C struct, which AAPCS64 puts on the stack whole.
- A value of more than 4 parts is passed by address, and returned at the address the caller puts in x8; so is a struct or enum of a library that isn't `@frozen`, whatever its size. A return value passed directly is in the registers of a first argument.
- `self` of a class method is in x20, as is `self` of a struct passed by address; `self` of a struct passed directly follows the arguments. A throwing function gets x21 = 0 and returns the error in it.
- A generic value is passed by address; after the arguments come the type metadata of each generic parameter, then a witness table per protocol constraint. A library built for library evolution, as Apple's frameworks are, instantiates the witness tables of its conformances at run time, e.g. `Data : DataProtocol`: they have no symbol, the Swift runtime gives them (`swift_conformsToProtocol`).
- An existential (`any P`) is a 3-word buffer for the value, its type's metadata and a witness table per protocol: 5 words, so passed by address. One of a class-only protocol is the reference and the witness tables.

`frida-swift-bridge` implements these calling-convention rules at run time from the Swift metadata in the target process, supplemented by frooky's two generated SDK tables: `frozenSwiftTypes.ts`, passed to `Swift.markFrozen()`, and `importedCTypes.ts`, read by the workaround of [Issue 2](#bugs-worked-around-in-frooky) in [`swiftBridgeWorkarounds.ts`](../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts). They have no list of functions, and no list of types beyond those two generated SDK tables. The measurements below checked these rules; frooky's agent tests keep checking them.

## ABI Matrix

What frooky's Swift hooks read where, and what is still open: one row per kind of value. A row holds for every type of its kind, of the app or of a framework; the types in parentheses are examples. Measured: in the [type catalog](#measured-type-catalog) or [Apple's APIs](#measured-apples-apis) below. frooky: done, skipped (the hook is skipped with a warning), or open. Tests: agent tests in `swiftHookManager.*.test.ts`, `swiftDecoders.test.ts` and `swiftDecoderResolver.test.ts`, integration tests in `tests/host/integration/ios/`, which check that the examples resolve and record one event of `passString`. Update both tables with each step.

| Value                                                                               | Where (arm64)                                                                                                                                                                 | frooky                                                                                        |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Integers, `Bool`                                                                    | the next x register, a narrow one in its low bits, a `Bool` in bit 0                                                                                                          | done                                                                                          |
| Pointers (`Unsafe(Mutable)(Raw)Pointer`, `OpaquePointer`)                           | the next x register                                                                                                                                                           | done                                                                                          |
| `Float`, `Double`, `CGFloat`                                                        | the next s or d register, counted apart from the x registers                                                                                                                  | done                                                                                          |
| `String`, `Character`                                                               | the next two x registers                                                                                                                                                      | done                                                                                          |
| Class instance, Objective-C class (`__C.NSData`)                                    | the next x register, a reference                                                                                                                                              | done                                                                                          |
| `Optional` of a class instance or a pointer                                         | the next x register, 0 for `nil`                                                                                                                                              | done                                                                                          |
| `self` of a class's instance method                                                 | x20                                                                                                                                                                           | done, its `hashCode`                                                                          |
| Return value of the types above                                                     | the registers of a first argument: x0, d0 or s0, x0 and x1                                                                                                                    | done                                                                                          |
| Arguments after x7 or d7                                                            | the stack from `sp`;<br>a struct can start in x7 and end on the stack                                                                                                         | done                                                                                          |
| Small struct, tuple (up to 4 parts)                                                 | split into its fields, integer fields in the same 8 bytes merged, each part in the next x or d register                                                                       | done                                                                                          |
| Struct of more than 4 parts                                                         | by address in the next x register;<br>returned at the address x8 held                                                                                                         | done                                                                                          |
| `Optional` of a number or of a struct of numbers                                    | the value in x registers, a `Double` too, then the tag (1 for `nil`): in the next x register, or in the value's last register if they share 8 bytes (`Int32?`: bits 32 to 39) | done                                                                                          |
| `Optional` of a `String`, `Data`, an enum, ...                                      | the value's registers, `nil` in bits the value doesn't use                                                                                                                    | done, `nil` by its bits (`String`, `Data`, arrays), otherwise by the value witnesses          |
| Enum without payload                                                                | the next x register, the case's index                                                                                                                                         | done, as the case's name                                                                      |
| Enum with payloads                                                                  | the largest payload's words as integers, then a tag register                                                                                                                  | done, as `{case: payload}`                                                                    |
| Struct or enum of a library, not `@frozen` (`Date`, `URL`, `SymmetricKeySize`)      | by address in the next x register;<br>returned at the address x8 held                                                                                                         | done, decoded as its bridged object, else by its fields or case                               |
| Generic struct of a library, `@frozen` (`Range<Int>`)                               | split into its fields, as a struct of the app                                                                                                                                 | done                                                                                          |
| `inout`                                                                             | its address in the next x register                                                                                                                                            | done, in `argsIn` and `argsOut`                                                               |
| `Array`, `Set`, `Dictionary`                                                        | the next x register, a reference to the storage                                                                                                                               | done;<br>`Array` and `Set` decoded as arrays, `Dictionary` as `{key: value}` up to `maxItems` |
| Closure                                                                             | its function and its context, two x registers;<br>a block or C function one                                                                                                   | done, as its code address                                                                     |
| Struct imported from C (`CGPoint`, `NSRange`), C enum, option set or typed constant | like a C struct;<br>a C enum, option set or typed constant in the x or d/s register of its C type                                                                             | done                                                                                          |
| Generic parameter                                                                   | by address;<br>type metadata and witness tables after the arguments                                                                                                           | done                                                                                          |
| Existential `any P`                                                                 | by address (5 words);<br>of a class-only protocol: reference, witness table                                                                                                   | done                                                                                          |
| `self` of a struct or enum                                                          | after the arguments, split like them;<br>by address in x20                                                                                                                    | done (`frida-swift-bridge` probes or lowers `self` before trailing generic metadata)          |
| `throws`                                                                            | x21 = 0 on entry, the error on leave                                                                                                                                          | done: no return value if it threw;<br>the error, bridged to `NSError`, in `exception`         |
| `async`                                                                             | `AsyncContext` in x22;<br>completion via continuation, with the thrown error in x20                                                                                           | done (`Swift.Interceptor.attachAsync`)                                                        |
| arm64e (Apple's frameworks on a device)                                             | the same registers and layouts as arm64;<br>user apps run as arm64                                                                                                            | done, pointers stripped (`strip()`)                                                           |

The tests of each kind of value:

| Value                                                                               | Tested by                                                                                                 |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Integers, `Bool`                                                                    | events of `passInt8`, `passInt16`, `passInt32`, `passInt64`, `passBool`                                   |
| Pointers (`Unsafe(Mutable)(Raw)Pointer`, `OpaquePointer`)                           | none yet                                                                                                  |
| `Float`, `Double`, `CGFloat`                                                        | events of `passFloat`, `passDouble`, `Date.init(timeIntervalSinceNow:)`                                   |
| `String`, `Character`                                                               | events of `passString`, `Checksum.of(_:)`; decoder unit tests; integration (`passString`)                 |
| Class instance, Objective-C class (`__C.NSData`)                                    | event of `MastgBox.echo(_:)`; decoder unit tests (an Objective-C object)                                  |
| `Optional` of a class instance or a pointer                                         | event of `passOptionalBox`                                                                                |
| `self` of a class's instance method                                                 | event of `MastgBox.echo(_:)`                                                                              |
| Return value of the types above                                                     | the events above                                                                                          |
| Arguments after x7 or d7                                                            | events of `passNineInts`, `passNineDoubles`, `passSevenIntsAndPair`                                       |
| Small struct, tuple (up to 4 parts)                                                 | events of `passMixed`, `passPair32`, `passFlags`, `passLabeled`, `passTuple`                              |
| Struct of more than 4 parts                                                         | event of `passFiveInts`                                                                                   |
| `Optional` of a number or of a struct of numbers                                    | events of `passOptionalInt`, `passOptionalInt32`, `passOptionalDouble`, `passOptionalMixed`               |
| `Optional` of a `String`, `Data`, an enum, ...                                      | events of `passOptionalString`, `passOptionalData`, `passOptionalColor`                                   |
| Enum without payload                                                                | event of `passColor`; decoder unit tests                                                                  |
| Enum with payloads                                                                  | events of `passPayload`, `passOptionalColor`                                                              |
| Struct or enum of a library, not `@frozen` (`Date`, `URL`, `SymmetricKeySize`)      | events of `URL(string:)`, `Data.write(to:options:)`, `SymmetricKey(size:)`, `Calendar.date(byAdding:...)` |
| Generic struct of a library, `@frozen` (`Range<Int>`)                               | event of `Calendar.range(of:in:for:)`                                                                     |
| `inout`                                                                             | event of `passInoutIncrement`                                                                             |
| `Array`, `Set`, `Dictionary`                                                        | events of `passArray`, `passSet`, `passDictionary`, `passStringArray`                                     |
| Closure                                                                             | none yet                                                                                                  |
| Struct imported from C (`CGPoint`, `NSRange`), C enum, option set or typed constant | events of `Data.write(to:options:)`, `Data.base64EncodedString(options:)`                                 |
| Generic parameter                                                                   | events of `passGeneric`, `passHashable`, `passDataProtocol`, `HMAC.authenticationCode(for:using:)`        |
| Existential `any P`                                                                 | events of `passExistential`, `passClassExistential`                                                       |
| `self` of a struct or enum                                                          | events of `Data.write(to:options:)`, `Calendar.date(byAdding:...)`                                        |
| `throws`                                                                            | events of `passThrowing`, `Data.write(to:options:)`                                                       |
| `async`                                                                             | event of `passAsync`                                                                                      |
| arm64e (Apple's frameworks on a device)                                             | device probe ([`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json))                               |

## Passed Directly or by Address

The layout doesn't tell whether a value is passed in registers or by address: `SymmetricKeySize` (8 bytes, POD) is passed by address, `Data` (16 bytes) in two registers. A public struct or enum of a framework built for library evolution, as Apple's are, is passed by address unless it is `@frozen`; the frameworks' `.swiftinterface` files in the Xcode SDK say which are.

frooky seeds `Swift.markFrozen()` from [`frozenSwiftTypes.ts`](../frooky/agent/src/ios/swift/frozenSwiftTypes.ts), generated from the `.swiftinterface` files of the iOS SDK, with the types they are nested in. A developer generates it, and the table of the C types below, with `uv run scripts/generate_ios_sdk_tables.py` on a Mac with the newest Xcode and commits them; no CI workflow does (see the [`update-swift-abi`](../.agents/skills/update-swift-abi/SKILL.md) skill). Types imported from C (`__C.`, e.g. `CGPoint` or `NSDataWritingOptions`) follow the C layout and are never passed by address for this reason. Because Apple's frameworks emit no Swift metadata for C enums, option sets and typed constants unless a binary's Swift code happens to need it, frooky looks their underlying C types up in [`importedCTypes.ts`](../frooky/agent/src/ios/swift/importedCTypes.ts), generated from the SDK's C headers.

`frida-swift-bridge` splits a value passed directly by the rule of Clang's `SwiftCallingConv.cpp`: integer parts in the same 8-byte chunk are merged into one, the smallest aligned unit that covers them (two `Int32` into one x register), floating-point parts are never merged, and a value of more than 4 parts after merging is passed by address. A value's layout comes from its type's metadata: its size, alignment and extra inhabitants from the value witness table, its fields from the field descriptor of its type descriptor, and generic metadata from `buildGenericMetadata` / `swift_getTypeByMangledNameInContext`.

A struct or enum that isn't `@frozen` is passed by address whatever its fields are, but its metadata still describes its layout in the version of the library that is loaded: the offsets of its fields and the names of its cases, if the library was built with reflection metadata. frooky decodes such a value as the Objective-C object it bridges to, else as an object of its fields or the name of its case, else as its address. Its fields are private to the library and may differ between iOS versions.

## Measured: Type Catalog

The evidence for [the rules](#the-rules), not a list of what frooky supports: each row is the one value the [Swift ABI probe](#the-swift-abi-probe) passes to check one rule, and the rule holds for every type of that kind. `struct of 4 Ints` checks that a struct of up to 4 parts is passed in registers, for any struct; `Int?` checks the tag register of an `Optional` of a type that uses all its bit patterns.

Measured by the type catalog of the probe: one function of the target app's `MastgAbiCatalog` per kind of value, which returns what it gets, called with markers, e.g. the Int `0x0A0A0A0A0A0A0A01` and the Double 1.5 (iOS 27.2 Simulator, app built with the iOS 27.2 SDK, arm64, [`ios-simulator-arm64.json`](swift-abi/ios-simulator-arm64.json); and iPhone12,8, iOS 27.2.1, arm64 app with arm64e frameworks, [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json)). The reports also list copies of a marker the caller left in scratch registers such as x8 and in its own stack frame; this table lists only where the function gets and returns the value.

| Value                                                   | Argument                                                                                   | Returned                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `Int`                                                   | `x0`                                                                                       | `x0`                                                   |
| `Int8` -2, `Int32` -3                                   | `x0` = `0xfffffffe`, `0xfffffffd`: only the low bits count                                 | `x0`, the same                                         |
| `Int16` -4, `UInt8` 250, `UInt`, `Int64`                | `x0` = `0xfffffffc`, `0xfffffffa`, the whole word                                          | `x0`, the same                                         |
| `Bool`, enum without payload (`.blue`)                  | `x0` = 1, `x0` = 2 (the case's index)                                                      | `x0`                                                   |
| `Double`, `Float`                                       | `d0`, `s0`                                                                                 | `d0`, `s0`                                             |
| `String` "frooky", `Character` "A"                      | `x0`, `x1`                                                                                 | `x0`, `x1`                                             |
| `Int?` with a value, `nil`                              | `x0` = the Int, `x1` = 0; `x0` = 0, `x1` = 1                                               | the same                                               |
| `Int32?` -3, `nil`                                      | `x0`: the Int32 in bits 0 to 31, the tag in bits 32 to 39 (0; 1 for `nil`)                 | `x0`, the same                                         |
| `Double?` 1.5, `nil`                                    | `x0` = `0x3ff8000000000000`, `x1` = 0; `x0` = 0, `x1` = 1                                  | the same                                               |
| `String?` "frooky", `nil`                               | `x0`, `x1` as the String; `x0` = 0, `x1` = 0                                               | the same                                               |
| `Data?` of "frooky", `nil`                              | `x0` = the bytes, `x1` = `0x0006000000000000`; `x1` = `0xf0...0`                           | the same                                               |
| Optional of a class instance, `nil`                     | `x0` = the reference; `x0` = 0                                                             | the same                                               |
| Optional of a struct `(Double, Int)`, `nil`             | `x0` = `0x3ff8000000000000` (the Double as an integer), `x1` = the Int, `x2` = 0; `x2` = 1 | the same                                               |
| Optional of an enum without payload `.blue`, `nil`      | `x0` = 2; `x0` = 3, a case index the enum doesn't use                                      | the same                                               |
| enum with payloads `.ratio(1.5)`                        | `x0` = `0x3ff8000000000000`, `x1` = 0, `x2` = 1 (the tag)                                  | the same                                               |
| enum with payloads `.pair(Int, Int)`                    | `x0`, `x1` = the Ints, `x2` = 2                                                            | the same                                               |
| tuple `(Int, Double)`                                   | `x0`, `d0`                                                                                 | `x0`, `d0`                                             |
| struct of 4 Ints                                        | `x0` to `x3`                                                                               | `x0` to `x3`                                           |
| struct of 5 Ints                                        | the address of a copy in `x0`                                                              | at the address x8 held                                 |
| struct of two `Int32` -3 and 7                          | `x0` = `0x00000007fffffffd`: both in one register                                          | `x0`                                                   |
| struct of a `Bool`, an `Int8` and a `Float`             | `x0` = `0xfe01` (true in byte 0, -2 in byte 1), `s0` = 2.5                                 | `x0`, `s0`                                             |
| struct of a struct `(Double, Int)` and a `String`       | `d0`, `x0`, then the String in `x1`, `x2`                                                  | the same                                               |
| `Data` of "frooky"                                      | `x0` = the bytes, `x1` = `0x0006000000000000`                                              | the same                                               |
| `Date`, `URL`                                           | the address of a copy in `x0`: they aren't `@frozen`                                       | at the address x8 held; of a `Date`, `d0` holds a copy |
| `Array<Int>`, `Array<String>`, `Set<Int>`, `[Int: Int]` | `x0`, a reference                                                                          | `x0`                                                   |
| class instance                                          | `x0`, a reference                                                                          | `x0`                                                   |
| `self` of a class's instance method                     | `x20`, the reference; the arguments from `x0`                                              |                                                        |
| `inout Int`                                             | `x0` = its address                                                                         |                                                        |
| closure `(Int) -> Int`                                  | `x0` = its function, `x1` = its context, 0 without captures                                | (returns an Int: `x0`)                                 |
| generic `T` = `Int`                                     | `x0` = the address of the Int, `x1` = Int's type metadata                                  | at the address x8 held                                 |
| generic `T: Hashable` = `Int`                           | `x0` = its address, `x1` = metadata, `x2` = witness table                                  | at the address x8 held                                 |
| generic `D: DataProtocol` = `Data`                      | `x0` = its address, `x1` = metadata, `x2` = witness table                                  | at the address x8 held                                 |
| existential `any MastgShape` (a struct)                 | `x0` = the address of its 5 words                                                          | at the address x8 held                                 |
| existential of a class-only protocol                    | `x0` = the reference, `x1` = the witness table                                             | `x0`, `x1`                                             |
| `throws`                                                | `x21` = 0                                                                                  | `x21` = 0, or the error and `x0` = 0                   |
| `(Int, Double, Int)`, `(Double, Int, Int)`              | `x0`, `d0`, `x1`; `d0`, `x0`, `x1`                                                         |                                                        |
| `(Bool, String, Double)`                                | `x0`, `x1` and `x2`, `d0`                                                                  |                                                        |
| 9 Ints, 9 Doubles                                       | `x0` to `x7`, the 9th at `sp`; `d0` to `d7`, the 9th at `sp`                               |                                                        |
| 7 Ints and a struct of 2 Ints                           | `x0` to `x6`, the struct's first Int in `x7`, its second at `sp`                           |                                                        |

## Measured: Apple's APIs

The same rules, checked on calls of Apple's frameworks as the app's compiled code makes them, e.g. that a struct of a library that isn't `@frozen` is passed by address even if it is 8 bytes. frooky hooks other APIs of these frameworks the same way: the hooks of `docs/examples/ios/swift/api_examples.yaml` and their agent tests are on APIs the probe never measured.

Measured by the [Swift ABI probe](#the-swift-abi-probe) in the iOS target app's `MastgSwiftApis`, with the registers on entry of each function. Reports: [`ios-simulator-arm64.json`](swift-abi/ios-simulator-arm64.json) (iOS 27.2 Simulator, app built with the iOS 27.2 SDK, arm64, Frida 17.31.1) and [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json) (iPhone12,8, iOS 27.2.1, arm64 app with arm64e frameworks, Frida 17.31.0).

| Call                                                       | Registers on entry                                                                                                                                          | Rule                                                                                                                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MastgSwiftApis.passMixed(MastgMixed(0.5, 8))`             | `d0` = 0.5, `x0` = 8                                                                                                                                        | A small struct is split into its fields: integers into x registers, floating-point into d ones                                                                                                 |
| `MastgMixed(0.5, 8).scaled(by: 3)`                         | `x0` = 3, `x1` = 8, `d0` = 0.5                                                                                                                              | `self` of a struct passed directly follows the arguments, split like them; it isn't in x20                                                                                                     |
| `MastgCrypto.Legacy.Checksum.of("frooky")`                 | `x0` = `0x796b6f6f7266` (the bytes of "frooky"), `x1` = `0xe600000000000000` (small, ASCII, 6 bytes)                                                        | A `Swift.String` takes two x registers                                                                                                                                                         |
| `Date(timeIntervalSinceNow: 60)`                           | `d0` = 60                                                                                                                                                   | A `Double` is in a d register                                                                                                                                                                  |
| `URL(string: "https://mas.owasp.org/?token=abc")`          | `x0` = `0xd000000000000020` (32 bytes), `x1` = the string's storage                                                                                         | `__shared` changes nothing about the registers                                                                                                                                                 |
| `SymmetricKey(size: .bits256)`                             | `x0` = an address on the stack                                                                                                                              | `SymmetricKeySize`, 8 bytes and POD, is passed by address: it is resilient                                                                                                                     |
| `md5.update(bufferPointer:)` of `Insecure.MD5` (simulator) | `x0`, `x1` = start and end of the 6 bytes, `x20` = the address of `md5`                                                                                     | `self` of a struct passed by address is that address, in x20                                                                                                                                   |
| `md5.finalize()`                                           | `x20` = the address of `self`                                                                                                                               | the same                                                                                                                                                                                       |
| `Data("frooky swift".utf8).write(to: url)`                 | `x0` = an address on the stack (`url`), `x1` = 0 (`options`), `x2`, `x3` = the `Data`, `x21` = 0                                                            | `URL` is passed by address, `Data` directly in two registers, as `self` after the arguments                                                                                                    |
| any `throws` function, e.g. `Data.write(to:options:)`      | `x21` = 0                                                                                                                                                   | The error register is cleared on entry                                                                                                                                                         |
| `HMAC<SHA256>.authenticationCode(for: data, using: key)`   | `x0`, `x1` = the addresses of the `Data` and the key<br>`x2`, `x3` = metadata of `SHA256` and `Data`<br>`x4` (by its position), `x5` = their witness tables | Generic values by address<br>Then the metadata of the type's and the method's generic parameters<br>Then their witness tables: `x5` is the `Data : DataProtocol` table `passDataProtocol` gets |

`self` of a class method is in x20, which frooky reads for the `hashCode` of an event. Static methods of structs and enums get no `self`.

### Return Values

A function returns a value passed directly in the registers it would pass it in as an argument, and writes one passed by address to the address its caller puts in x8. The probe logs the registers on leave and the bytes at the address x8 held on entry:

| Call                                       |  x8 on entry   | Returned                                                                                  |
| ------------------------------------------ | :------------: | ----------------------------------------------------------------------------------------- |
| `MastgMixed(0.5, 8).scaled(by: 3)`         | not an address | `x0` = 12                                                                                 |
| `Date(timeIntervalSinceNow: 60)`           |   an address   | the `Date`, 8 bytes, the seconds since 2001, at x8: it isn't `@frozen`; `d0` holds a copy |
| `URL(string: "https://mas.owasp.org/...")` |   an address   | the `Swift.Optional<Foundation.URL>`, 16 bytes, at x8                                     |
| `Insecure.MD5()`                           |   an address   | the `MD5`, 8 bytes, a reference to its state, at x8                                       |
| `md5.finalize()`                           |   an address   | the `Insecure.MD5Digest` at x8: its 16 bytes are the digest                               |
| `SymmetricKey(size: .bits256)`             |   an address   | the `SymmetricKey`, 8 bytes, a reference to the key, at x8                                |

The caller passes the address it put in x8 for `Insecure.MD5()` in x20 as `self` to `update(bufferPointer:)`: the `MD5` stays in the caller's stack frame.

## Measured: Type Layouts

From the value witness tables, measured by the probe for the structs it passes. frooky reads the layout of every other type from its metadata the same way, at run time:

| Type                       |        Defined in        | Size | POD | Bitwise takable |
| -------------------------- | :----------------------: | :--: | :-: | :-------------: |
| `MASTestApp.MastgMixed`    | `MASTestApp.debug.dylib` |  16  | ✅  |       ✅        |
| `MASTestApp.MastgFourInts` | `MASTestApp.debug.dylib` |  32  | ✅  |       ✅        |
| `MASTestApp.MastgFiveInts` | `MASTestApp.debug.dylib` |  40  | ✅  |       ✅        |
| `Foundation.Date`          |       `Foundation`       |  8   | ✅  |       ✅        |
| `Foundation.URL`           |       `Foundation`       |  16  | ❌  |       ✅        |
| `Foundation.Data`          |       `Foundation`       |  16  | ❌  |       ✅        |
| `CryptoKit.Insecure.MD5`   |       `CryptoKit`        |  8   | ❌  |       ✅        |
| `CryptoKit.SymmetricKey`   |       `CryptoKit`        |  8   | ❌  |       ✅        |

- With Xcode's debug dylib setting, a Debug build of the target app has its code in `MASTestApp.debug.dylib`, otherwise in `MASTestApp`.
- In the simulator, the app and Apple's frameworks are arm64 (CPU subtype 0). On a device, user apps are arm64 while Apple's frameworks in the dyld shared cache are arm64e (CPU subtype `0x80000002`): every layout and register location in [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json) matches the simulator's. Only `md5.update(bufferPointer:)` wasn't entered on the device, so its row in [Apple's APIs](#measured-apples-apis) is measured in the simulator alone. frooky strips pointer authentication bits (`strip()`) when reading metadata, value witness tables and indirect descriptors.

## Demangled Names of Apple's APIs

`swift_demangle` writes what the documentation of an API leaves out:

- ownership: `Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>`
- generic types without the sugar of Swift: `Swift.Optional<Foundation.URL>`, `Swift.Dictionary<K, V>`
- `inout`, `throws` and generic parameters: `Foundation.URL.init<A where A: Foundation.ParseStrategy, A.ParseOutput == Foundation.URL>(_: A.ParseInput, strategy: A) throws -> Foundation.URL`
- Objective-C types: `Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()`

A type's name alone can match types of several modules, also of private frameworks: `SymmetricKey` names `CryptoKit.SymmetricKey` and `CryptoKitPrivate.SymmetricKey`.

## Where the Swift Bridge Falls Short

frooky uses `frida-swift-bridge` (`4.0.0-preview.1`). What it lacks falls in three groups: bugs frooky works around, bugs frooky doesn't run into, and enhancements upstream could add that would make frooky's own code simpler. The bugs, and the enhancements without which every call is slow (Issue 5 and Issue 6) or the result of an `async` method is missing (Issue 7), get a workaround in [`swiftBridgeWorkarounds.ts`](../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts), each in the `Issue N` section of its number; once an upstream release fixes one, its workaround can be removed.

- **Bug:** Issue 1: `Swift.Interceptor` doesn't unwrap an `Optional` (`runtime/interceptor.ts`, `decodeBorrowedValue`)
  - Workaround: turns `"none"`, `{ some: value }` and a `SwiftValueObject` of an `Optional` into `null` or the value
  - In frooky: `unwrapInterceptorValue()` in `swiftBridgeWorkarounds.ts`, called by the decoders
- **Bug:** Issue 2: `attach()` throws on imported C types (`runtime/symbolication.ts`, `resolveObjCType`)
  - Workaround: on that error, hooks the method with Gum's `Interceptor` and reads the registers itself, with the C types of `importedCTypes.ts` (arm64, register arguments only)
  - In frooky: `attachWithImportedCFallback()` in `swiftBridgeWorkarounds.ts`, by `attachSwiftHook()`
- **Bug:** Issue 3: a `Character` arrives as `{ _str: string }` (`abi/instance.ts`, `PRIMITIVE_READERS`)
  - Workaround: unwraps it into its string
  - In frooky: `unwrapSwiftCharacter()` in `swiftBridgeWorkarounds.ts`, called by the decoders
- **Open bug:** A `Bool` is read from its whole byte (`abi/instance.ts`, `PRIMITIVE_READERS`)
  - Nothing: the events of `passBool` are right
- **Open bug:** `Swift.markFrozen()` is ignored on enums (`runtime/calling-convention.ts`, `isResilientNominal`)
  - Nothing: marks the `@frozen` enums of `frozenSwiftTypes.ts` too, but the bridge decides by whether an enum exports its case tags
  - In frooky: `seedFrozenSdkTypes()` in `swiftRuntimeTypes.ts`
- **Open bug:** An unbound indirect type descriptor is `NULL`, not `null` (`image/sections.ts`, `resolveTypeMetadataRecord`)
  - Nothing: if listing a module's types faults, frooky catches it and skips that module's types
  - In frooky: `indexModules()` in `swiftRuntimeTypes.ts`
- **Enhancement:** No list of the `@frozen` types of Apple's SDKs (`runtime/calling-convention.ts`, `isResilientNominal`)
  - Bypass: marks every type of the generated `frozenSwiftTypes.ts` with `Swift.markFrozen()`
  - In frooky: `seedFrozenSdkTypes()` in `swiftRuntimeTypes.ts`
- **Enhancement:** `isSwiftObject()` only accepts a `CallResult` (`runtime/method.ts`)
  - Bypass: a type guard of `unknown` that casts
  - In frooky: `isSwiftBridgeObject()` in `decoders/swiftBridging.ts`
- **Enhancement:** A struct of only `String`s and primitives arrives as a plain field object (`abi/instance.ts`, `embedsManagedReference`)
  - Bypass: rebuilds the struct from its fields to call `_bridgeToObjectiveC()`
  - In frooky: `withReconstructedSwiftStruct()` in `decoders/swiftBridging.ts`
- **Enhancement:** `onComplete` of `attachAsync` gets a new `this` (`runtime/interceptor.ts`, `attachAsync`)
  - Bypass: keeps a call's state under its async context, `onEnter`'s second argument and `x22` in `onComplete`
  - In frooky: `attachAsyncSwiftHook()` in `hook/swiftHook.ts`
- **Enhancement:** The member index misses methods without exports (`runtime/symbol-index.ts`, `enumerateMethods`)
  - Bypass: finds a type's methods in the module's symbol table and exports itself
  - In frooky: `findTypeMethods()` in `swiftMethodSymbols.ts`
- **Enhancement:** `planWrite()` can't write tuple fields (`abi/instance.ts`)
  - Nothing: a `Foundation.UUID` is decoded as its field array, not as the `NSUUID` it bridges to
- **Enhancement:** No name for a type in an extension whose extended type isn't resolved (`abi/context-descriptor.ts`)
  - Nothing needed: `$type.name` falls back to the name in the type's metadata
  - In frooky: `indexModules()` in `swiftRuntimeTypes.ts`
- **Enhancement:** Issue 5: `attach()` and `attachAsync()` read all arguments before `onEnter` (`runtime/interceptor.ts`)
  - Workaround: wraps the listener that the bridge attaches, so that a call the `callerFilter` drops never reaches the bridge
  - In frooky: `attachWithoutDroppedCalls()` in `swiftBridgeWorkarounds.ts`, by `attachSwiftHook()`
- **Enhancement:** Issue 6: `attach()` looks up how each value is passed again in every call (`runtime/interceptor.ts`)
  - Workaround: reads the registers itself if a function only takes and returns plain values in registers (arm64)
  - In frooky: `attachToPlainFunction()` in `swiftBridgeWorkarounds.ts`, by `attachSwiftHook()`
- **Enhancement:** Issue 7: `attachAsync()` creates machine code to see a call complete, which iOS forbids without a jailbreak (`runtime/interceptor.ts`, `getCompletionTrampoline`)
  - Workaround: hooks the function where the caller continues, if `gum-graft` prepared it, and passes the registers to the bridge's own callback
  - In frooky: `attachAsyncWithoutNewCode()` in `swiftBridgeWorkarounds.ts`, by `attachSwiftHook()`
- **Enhancement:** `$container()` reads every element of a collection (`abi/container.ts`, `decodeArray`)
  - Bypass: reads arrays itself, up to `maxItems`; `Set` and `Dictionary` still come from `$container()`
  - In frooky: `SwiftArray` in `decoders/swiftMemoryReaders.ts`
- **Enhancement:** `frida-swift-bridge/abi` doesn't export its lowering (`abi.ts`)
  - Bypass: reimplements it for the fallback of Issue 2 (`loweredScalarsOf()`, `floatClassOf()`)
  - In frooky: `swiftBridgeWorkarounds.ts`
- **By design:** A thrown Objective-C error arrives as a bare pointer (`runtime/thrown-error.ts`)
  - Describes the error in `x21` as the `NSError` it bridges to
  - In frooky: `describeThrownError()` in `hook/swiftHook.ts`

### Bugs Worked Around in frooky

- **Issue 1: `Optional<T>` unwrapping in `Swift.Interceptor` (`runtime/interceptor.ts`, `decodeBorrowedValue`):** Unlike `decodeReturn()` in `runtime/method.ts`, `decodeBorrowedValue()` omits `MetadataKind.Optional` unwrapping, surfacing POD optionals via `readEnum()` as `"none"` / `{ some: value }` and non-POD optionals (e.g. `Optional<Foundation.URL>`, `Optional<Foundation.Data>`) as a `SwiftValueObject` of `Swift.Optional<T>`. Worked around by `unwrapInterceptorValue()`.
- **Issue 2: Metadata-less imported C types (`runtime/symbolication.ts`, `resolveObjCType` / `resolveType`):** Only checks Objective-C classes (`So<len><name>C`), Objective-C protocols (`So<len><name>_p`), and `__swift5_types`, assuming that a C struct or enum under `__C` has a descriptor. Apple SDK frameworks emit no Swift type descriptors for `NS_ENUM`, `NS_OPTIONS`, and `NS_TYPED_ENUM` (e.g. `__C.NSDataWritingOptions`, `__C.NSDataBase64EncodingOptions`, `__C.NSURLRequestCachePolicy`, `__C.NSURLResourceKey`), causing `Swift.Interceptor.attach()` to throw `could not resolve type: __C.<Name>`. Upstream could try `So<len><name>V` / `O` manglings and expose a C-type registration hook; worked around on arm64 (for register-passed arguments) by `attachWithImportedCFallback()`, backed by `importedCTypes.ts`.
- **Issue 3: `Swift.Character` omitted from `PRIMITIVE_READERS` (`abi/instance.ts`):** `PRIMITIVE_READERS` decodes `Swift.String` as a JS string via `readString()`, but omits `Swift.Character` (`@frozen public struct Character { var _str: String }`), surfacing `{ _str: string }` field snapshots instead. Worked around by `unwrapSwiftCharacter()`.

### Open Bugs

frooky's hooks don't run into these yet:

- **`PRIMITIVE_READERS["Swift.Bool"]` reads the full byte (`abi/instance.ts`):** Uses `p.readU8() !== 0` instead of `(p.readU8() & 1) !== 0` (`swiftcc` `i1` only defines bit 0).
- **`Swift.markFrozen()` ignored on enums (`runtime/calling-convention.ts`, `isResilientNominal`):** Returns `exportsOwnEnumCase(...)` for `ContextDescriptorKind.Enum` before checking `frozenTypes.has(fullName)`.
- **Unbound (`0x0`) indirect type descriptors (`image/sections.ts`, `resolveTypeMetadataRecord`):** For `INDIRECT_TYPE_DESCRIPTOR`, `direct.readPointer().strip()` returns Frida `NULL` (`ptr("0x0")`) instead of JS `null` on weak-linked unbound symbols, so `enumerateTypeRecords()` yields it and a reader of the descriptor faults.

### Possible Upstream Enhancements

The bridge works as designed here, but frooky needs more and adds it in its own code:

- **`@frozen` types of Apple's SDKs (`runtime/calling-convention.ts`, `isResilientNominal`):** A binary doesn't record which public structs of a library are `@frozen`, so the bridge assumes a generic public struct of a library-evolution module is passed by address, and so does a struct whose members are all `@inlinable` (no exported symbols for `probeValueConvention()` to disassemble), e.g. `Combine.AnyPublisher`. `Swift.markFrozen()` is the API to tell it; frooky calls it for every type of `frozenSwiftTypes.ts` (`seedFrozenSdkTypes()` in `swiftRuntimeTypes.ts`). Upstream could ship such a list of the SDK, as it does for the standard library (`RESILIENT_STDLIB_STRUCTS`), or probe generic instantiations.
- **`isSwiftObject()` parameter type (`runtime/method.ts`):** `isSwiftObject(value: CallResult): value is SwiftObject` rejects `unknown` and `$call()`'s own `CallResult | Promise<CallResult>` union under strict TypeScript (`TS2345`). Widening it to `unknown` would replace `isSwiftBridgeObject()` in `swiftBridging.ts`.
- **A `SwiftValueObject` of any non-POD struct (`abi/instance.ts`, `embedsManagedReference`; `runtime/interceptor.ts`, `decodeBorrowedValue`):** The interceptor copies a value out into JavaScript unless it holds a reference it can't copy, and a `String` it can, so a struct whose fields are only `String`s and primitives (e.g. Swift 6 `Foundation.URLQueryItem`) arrives as a plain field object, on which `$call("_bridgeToObjectiveC")` isn't possible. An option to get a `SwiftValueObject` instead would replace `withReconstructedSwiftStruct()` in `swiftBridging.ts`, which rebuilds the struct from its fields.
- **One `this` for `onEnter` and `onComplete` of `attachAsync` (`runtime/interceptor.ts`, `attachAsync`):** Unlike `onEnter` and `onLeave` of `attach`, `onComplete` gets a new `this`, so a call's state from `onEnter` must be kept elsewhere. frooky keys it on the call's async context, which `onEnter` gets as its second argument and `onComplete` finds in `this.context.x22` (`attachAsyncSwiftHook()` in `hook/swiftHook.ts`).
- **Methods without exports (`runtime/method.ts` & `runtime/symbol-index.ts`, `enumerateMethods`):** The member index reads a module's exports and, of its symbol table, only the initializers (`fC`/`fc`), because the whole table of a framework costs megabytes; so it misses the `internal` and `private` methods of an app, which only its symbol table (`LC_SYMTAB`) lists. Reading the symbol table of the main executable, which is small, would replace `findTypeMethods()` in `swiftMethodSymbols.ts`.
- **Tuple fields in `planWrite()` (`abi/instance.ts`):** Throws `writeValue: unsupported metadata kind` on `MetadataKind.Tuple` (e.g. `Foundation.UUID`'s 16-element `UInt8` tuple field), though `readValue()` reads tuples, so a `Foundation.UUID` can't be rebuilt to bridge to `NSUUID` and is decoded as its field array.
- **Names of types in an extension (`abi/context-descriptor.ts`, `computeFullTypeName`):** Returns `null` when `extendedTypeName(ctx)` can't resolve the extended type. A type's facade then falls back to the name in its metadata (`$type.name`), which frooky indexes (see [Under the Hood: Swift Hooks](./under-the-hood/swift.md#resolve-the-type)).
- **Lazy arguments and more of `/abi` (`runtime/interceptor.ts` & `abi.ts`):** `Swift.Interceptor.attach()` reads all arguments (`materializeArgs()`, `values()`) before `onEnter`, with no way to skip a call first (Issue 5 works around it for the caller filter) and no byte limit before `readString()`. It also goes through the metadata of every type again in each call, and defines `self` and `typeArguments` as new properties of the invocation context, which adds ~35 µs to a call; planning the registers and readers once in `attach()` would save most of it. Until then, frooky itself reads the values of a function that only takes and returns integers, `Bool`, `Double`, `Float`, `String`, `Data`, arrays, and optionals of these (Issue 6). Functions with a generic type or parameter, `async`, typed throws or stack arguments stay with the bridge. `frida-swift-bridge/abi` doesn't export `loweredScalars`, `ArgumentAllocator`, `placeResultScalars`, or `floatClass`, which the fallback of Issue 2 reimplements.
- **A limit for `$container()` (`abi/container.ts`):** Decodes every element of an array, `Set` or `Dictionary` before it returns, so the thread that calls a function with a buffer of a million bytes (`[UInt8]`) waits for all of them, though a hook records only `maxItems`. frooky reads arrays itself (`SwiftArray` in `decoders/swiftMemoryReaders.ts`).

A thrown error that is an Objective-C object arrives as a bare pointer, as every Objective-C object does from the bridge, to be wrapped in `ObjC.Object`; frooky describes it as the `NSError` it bridges to (`describeThrownError()` in `hook/swiftHook.ts`).

## Open Questions

- Generic signatures with same-type `where` clauses (e.g. `where A.ParseOutput == Foundation.URL`), parameter packs (`repeat each T`), and noncopyable (`~Copyable`) types.
- A Release build, whose optimizer can change the parameters of functions it sees every call of. A stripped build (the target app `value-passing-release`) has no symbols of the app's own Swift methods: frooky finds no method of its structs, enums and classes, and warns that the module has no Swift symbols. Hooks of Apple's APIs and of Objective-C methods work as in a Debug build (`tests/host/integration/ios/test_stripped_app.py`).
- An arm64e process binary (system daemons): user apps on iOS run as arm64 against arm64e frameworks, measured in [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json).

## The Swift ABI Probe

The probe finds out where a function's values really are, without frooky's rules: it calls functions with markers, values with bit patterns it can recognize, and searches the registers and the stack for them. It is how the rules were checked, and it is for:

- checking a rule, e.g. for typed throws, parameter packs, or `async` functions
- measuring a new platform or toolchain, e.g. a device's arm64e frameworks or a new iOS version
- finding the cause when an agent test of a Swift hook fails and it isn't clear whether the bridge reads the wrong register or frooky decodes the right one wrongly

It isn't needed to hook anything: frooky never reads its reports, and a function or type that isn't in them is hooked by the same rules. Neither is it a test: frooky's agent tests check its hooks (`swiftHookManager.*.test.ts`, `swiftDecoders.test.ts`), also on a device (`npm run test:ios -- -U`).

It is a Frida script ([`swiftAbiProbe.ts`](../frooky/agent/probes/ios/swiftAbiProbe.ts)) that a small Node script ([`runSwiftAbiProbe.ts`](../frooky/agent/probes/ios/runSwiftAbiProbe.ts)) loads into the iOS target app. It has two parts:

- The type catalog ([`swiftAbiCatalog.ts`](../frooky/agent/probes/ios/swiftAbiCatalog.ts)): one function of the app's `MastgAbiCatalog` per kind of value, which returns what it gets: signed and unsigned integers of several sizes, `Bool`, `Double`, `Float`, `String`, `Character`, `Data`, `Date`, `URL`, `Optional`s of `Int`, `Int32`, `Double`, `String`, `Data`, a struct, an enum and a class, enums with and without payloads, a tuple, structs of 4 and 5 words, of two `Int32`, of a `Bool`, an `Int8` and a `Float`, and of a struct and a `String`, an `Array` of `Int` and of `String`, a `Set`, a `Dictionary`, a class instance and `self` of its method, an `inout` parameter, a closure, generic parameters without and with a protocol constraint (`Hashable`, `DataProtocol`), existentials of a protocol and of a class-only protocol, and a throwing function, plus the same kinds in other orders and more parameters than argument registers. A value whose bits it can't predict, e.g. `nil` of a `String?`, it reports as "see the registers". The app calls each with markers, values whose bits the probe looks for: each part of each value, e.g. both words of a `String`, in the registers (x0–x8, x20, x21, d0–d7 and s0–s7) and the stack words on entry and in the registers on leave, directly or at an address one of them holds. The runner prints one line per entry, e.g. `String: x0, x1 -> x0, x1`.
- The special cases: `self` of a struct, a nested type, and Apple's APIs, whose structs a library passes by address unless they are `@frozen`, among them CryptoKit's `HMAC<SHA256>.authenticationCode(for:using:)`, generic over its hash function and its data. They report the registers on entry and leave and the bytes at x8 of the functions they hook.

It writes one JSON report, with the layouts of the structs it passes, and where it was measured:

- `environment`, read in the app: Frida's version and runtime, the iOS version, build and hardware model (`kern.osproductversion`, `kern.osversion`, `hw.machine`, `hw.model`), the simulated device and its runtime in the simulator (`SIMULATOR_*` variables; `kernel` is then the Mac's), and per module of the app, `libswiftCore`, Foundation and CryptoKit its architecture (arm64 or arm64e), platform, minimum OS and SDK, and library version, from its Mach-O header
- `host`, `device` and `date`, from the runner: the platform, Node and Frida of the machine it ran on, Xcode's version if that is a Mac, and the device's OS

It has no device names, identifiers or paths, so a report can be added to the repository.

```bash
cd frooky/agent
npm run probe:ios:simulator                  # the app in the booted simulator on a Mac, launched with simctl
npm run probe:ios -- -U                      # the app on a USB device, spawned, e.g. to measure arm64e
npm run probe:ios -- -H 192.168.1.10:27042 -n Gadget  # an app with FridaGadget on a device, attached
npm run probe:ios -- -U -o device.json       # another report file than swift-abi-probe.json
```

The app must be installed: the target app by default, another with `FRIDA_TEST_APP`. In the simulator, `DEVICE_UDID` picks another simulator than the booted one. On a device, spawning needs a jailbreak with frida-server, as for `npm run test:ios`; without a jailbreak, `-n` or `-p` (with `-U`, `-D` or `-H`) attaches to a running app, e.g. with `FridaGadget`. The probe exits with 1 only if it can't call one of the app's functions or a function returns another value, e.g. a catalog function that didn't get its values back unchanged; what it measured is in the report either way.

No CI workflow runs the probe: a developer runs it, on a Mac for the simulator and on a device, when a new iOS, Xcode or Swift version comes out or frooky is to support a new kind of value. The [`update-swift-abi`](../.agents/skills/update-swift-abi/SKILL.md) skill describes the steps: regenerate the SDK's tables, run the probe, compare the reports, and update the rules, the tests and this page.

The reports this page is based on are in [`docs/swift-abi/`](swift-abi/), one per kind of device and architecture, e.g. `ios-simulator-arm64.json` or `ios-device-arm64e.json`. Both were measured by attaching to the app's `FridaGadget` from a Linux host (`-H`), so their `host` names no Xcode. Replace one when a probe of the same kind measures something else, and update this page with it.

Facts that frooky's hooks rely on belong in agent tests that check them through frooky's hooks, so that a change fails a test, not only the probe. Add a catalog entry only for a rule the catalog doesn't check yet, not for another type of a kind it has.
