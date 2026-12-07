# Swift Calling Convention (iOS, Beta)

Developer notes on what frooky needs to hook Swift functions: where a Swift function is, what its types are, in which registers or memory its values are, and how to decode them. frooky hooks Swift methods with Frida's `Interceptor` and reads their values itself ([`swiftArgLocator.ts`](../frooky/agent/src/ios/swift/swiftArgLocator.ts)); it uses [frida-swift-bridge](https://github.com/frida/frida-swift-bridge) for the types' metadata.

> [!IMPORTANT]
> frooky hooks and decodes Swift by rules, not by a list of known functions or types. For a method it finds, it reads the parameter and return types from the method's demangled symbol, the layout of each type from the Swift runtime's metadata in the running app, and applies the rules of the calling convention to that layout. This works for types frooky has never seen: the app's own, and those of any Apple framework, e.g. `Calendar.range(of:in:for:)`, which no part of frooky names.
>
> The functions and types this page names are examples that check a rule: one per rule, measured by the [Swift ABI probe](#the-swift-abi-probe) or tested by an agent test. They aren't what frooky is limited to. What frooky can't hook or decode yet is in the "skipped" and "open" rows of the [ABI matrix](#abi-matrix) and in [Open Questions](#open-questions).

## Contents

- [Four Layers](#four-layers)
- [The Rules](#the-rules)
- [ABI Matrix](#abi-matrix)
- [Passed Directly or by Address](#passed-directly-or-by-address)
- [Measured: Type Catalog](#measured-type-catalog)
- [Measured: Apple's APIs](#measured-apples-apis)
- [Measured: Type Layouts](#measured-type-layouts)
- [Demangled Names of Apple's APIs](#demangled-names-of-apples-apis)
- [Where the Swift Bridge Falls Short](#where-the-swift-bridge-falls-short)
- [Open Questions](#open-questions)
- [The Swift ABI Probe](#the-swift-abi-probe)

## Four Layers

| Layer     | Question                                   | Now                                                                                                                                                         |
| --------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Locate    | Where is the function?                     | frooky: the type descriptors of every loaded module (`__swift5_types`), a class's vtable, and a module's symbols and exported functions                     |
| Signature | What are its types?                        | the demangled symbol                                                                                                                                        |
| ABI       | Which register or memory holds each value? | frooky: the layout of each type (`swiftTypeLayout.ts`, from the runtime's metadata in `swiftRuntimeTypes.ts`), split into registers by `swiftArgLocator.ts` |
| Decode    | What is the value?                         | frooky's Swift decoders on the bytes the locator copies out of the registers                                                                                |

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

frooky implements them in [`swiftTypeLayout.ts`](../frooky/agent/src/ios/swift/swiftTypeLayout.ts) (a type's parts, and how they are merged), [`swiftRuntimeTypes.ts`](../frooky/agent/src/ios/swift/swiftRuntimeTypes.ts) (a type's layout from its metadata) and [`swiftArgLocator.ts`](../frooky/agent/src/ios/swift/swiftArgLocator.ts) (the registers of each argument and the return value). They have no list of functions, and no list of types but the two generated tables of Apple's SDK (`frozenSwiftTypes.ts` and `importedCTypes.ts`). The measurements below checked these rules; frooky's agent tests keep checking them.

## ABI Matrix

What frooky's Swift hooks read where, and what is still open: one row per kind of value. A row holds for every type of its kind, of the app or of a framework; the types in parentheses are examples. Measured: in the [type catalog](#measured-type-catalog) or [Apple's APIs](#measured-apples-apis) below. frooky: done in `swiftArgLocator.ts`, skipped (the method is skipped with a warning, or for a return value, hooked without it), or open. Tests: agent tests in `swiftArgLocator.test.ts` (locator) and `swiftHookManager.test.ts` (events), integration tests in `tests/host/integration/ios/`. Update a row with each step.

| Value                                                                               | Where (arm64)                                                                                  | frooky                                                                                   | Tested by                                                                                                                                             |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Integers, `Bool`                                                                    | the next x register, a narrow one in its low bits, a `Bool` in bit 0                           | done                                                                                     | locator; events of `passInt8`, `passInt16`, `passInt32`, `passInt64`, `passBool`                                                                      |
| Pointers (`Unsafe(Mutable)(Raw)Pointer`, `OpaquePointer`)                           | the next x register                                                                            | done                                                                                     | locator                                                                                                                                               |
| `Float`, `Double`, `CGFloat`                                                        | the next s or d register, counted apart from the x registers                                   | done                                                                                     | locator; events of `passFloat`, `passDouble`, `Date.init(timeIntervalSinceNow:)`; integration (`passDouble`, `Date`)                                  |
| `String`, `Character`                                                               | the next two x registers                                                                       | done                                                                                     | locator; events of `passString`, `Checksum.of(_:)`; integration                                                                                       |
| Class instance, Objective-C class (`__C.NSData`)                                    | the next x register, a reference                                                               | done                                                                                     | locator; `passDecimalNumber` resolved                                                                                                                 |
| `Optional` of a class instance or a pointer                                         | the next x register, 0 for `nil`                                                               | done                                                                                     | locator; event of `passOptionalBox(nil)`                                                                                                              |
| `self` of a class's instance method                                                 | x20                                                                                            | done, its `hashCode`                                                                     | event of `MastgBox.echo(_:)`; integration (`greet`, `authenticate`)                                                                                   |
| Return value of the types above                                                     | the registers of a first argument: x0, d0 or s0, x0 and x1                                     | done                                                                                     | locator; the events above; integration                                                                                                                |
| Arguments after x7 or d7                                                            | the stack from `sp`; a struct can start in x7 and end on the stack                             | skipped                                                                                  | locator                                                                                                                                               |
| Small struct, tuple (up to 4 parts)                                                 | split into its fields, each in the next x or d register                                        | done                                                                                     | layout, locator; events of `passMixed`, `passPair32`, `passFlags`, `passLabeled`, `passTuple`                                                         |
| Struct of more than 4 parts                                                         | by address in the next x register; returned at the address x8 held                             | done                                                                                     | locator; event of `passFiveInts`                                                                                                                      |
| `Optional` of a number                                                              | the value, then a tag register (1 for `nil`)                                                   | done                                                                                     | layout, locator; events of `passOptionalInt`, `passOptionalInt32`, `passOptionalDouble`                                                               |
| `Optional` of a `String`, `Data`, ...                                               | the value's registers, `nil` in bits the value doesn't use                                     | done, `nil` by the value witnesses                                                       | events of `passOptionalString`, `passOptionalData`, `passOptionalMixed`, `passOptionalColor`                                                          |
| Enum without payload                                                                | the next x register, the case's index                                                          | done, as the case's name                                                                 | layout; events of `passColor`, `passEnum`; integration (`passEnum`, `04_enums.yaml`)                                                                  |
| Enum with payloads                                                                  | the largest payload's words as integers, then a tag register                                   | done, as `{case: payload}`                                                               | layout; events of `passPayload`, `passOptionalColor`                                                                                                  |
| Struct or enum of a library, not `@frozen` (`URL`, `SymmetricKeySize`)              | by address in the next x register; returned at the address x8 held                             | done, by the `@frozen` table; decoded as its bridged object, else by its fields or case  | locator; events of `URL(string:)`, `Data.write(to:options:)`, `SymmetricKey(size:)`, `Calendar.date(byAdding:...)`; integration (`api_examples.yaml`) |
| Generic struct of a library, `@frozen` (`Range<Int>`)                               | split into its fields, as a struct of the app                                                  | done, its metadata from the Swift runtime by its mangled name                            | events of `Calendar.range(of:in:for:)`; integration (`api_examples.yaml`)                                                                             |
| `inout`                                                                             | its address in the next x register                                                             | done, in `argsIn` and `argsOut`                                                          | locator; event of `passInoutIncrement`                                                                                                                |
| `Array`, `Set`, `Dictionary`                                                        | the next x register, a reference to the storage                                                | done; an `Array` decoded element by element, a `Set` and a `Dictionary` as their address | layout; events of `passArray`, `passStringArray`; integration (`passStringArray`)                                                                     |
| Closure                                                                             | its function and its context, two x registers; a block or C function one                       | done, as its address                                                                     | layout                                                                                                                                                |
| Struct imported from C (`CGPoint`, `NSRange`), C enum, option set or typed constant | like a C struct; a C enum, option set or typed constant in the x or d/s register of its C type | done                                                                                     | layout, locator; event of `Data.write(to:options:)`                                                                                                   |
| Generic parameter                                                                   | by address; type metadata and witness tables after the arguments                               | open                                                                                     |                                                                                                                                                       |
| Existential `any P`                                                                 | by address (5 words); of a class-only protocol: reference, witness table                       | open                                                                                     |                                                                                                                                                       |
| `self` of a struct or enum                                                          | after the arguments, split like them; by address in x20                                        | not needed: moves no argument                                                            |                                                                                                                                                       |
| `throws`                                                                            | x21 = 0 on entry, the error on leave                                                           | no return value if it threw; the error isn't recorded                                    | resolution of `Data.write(to:options:)`                                                                                                               |
| `async`                                                                             | not measured                                                                                   | skipped                                                                                  | locator                                                                                                                                               |
| arm64e (Apple's frameworks on a device)                                             | the same registers and layouts as arm64; user apps run as arm64                                | done, pointers stripped (`strip()`)                                                      | device probe ([`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json)); `swiftBridgeWorkarounds`                                                 |

## Passed Directly or by Address

The layout doesn't tell whether a value is passed in registers or by address: `SymmetricKeySize` (8 bytes, POD) is passed by address, `Data` (16 bytes) in two registers. A public struct or enum of a framework built for library evolution, as Apple's are, is passed by address unless it is `@frozen`; the frameworks' `.swiftinterface` files in the Xcode SDK say which are.

frooky reads them from a table, [`frozenSwiftTypes.ts`](../frooky/agent/src/ios/swift/frozenSwiftTypes.ts), generated from the `.swiftinterface` files of the iOS SDK, with the types they are nested in. A developer generates it, and the table of the C types below, with `uv run scripts/generate_ios_sdk_tables.py` on a Mac with the newest Xcode and commits them; no CI workflow does (see the [`update-swift-abi`](../.agents/skills/update-swift-abi/SKILL.md) skill). A module counts as a library if its file isn't in an app bundle (`.app/`); the types of the app itself are laid out as their metadata says. Types imported from C (`__C.`, e.g. `CGPoint` or `NSDataWritingOptions`) follow the C layout and are never passed by address for this reason. Because Apple's frameworks emit no Swift metadata for C enums, option sets and typed constants unless a binary's Swift code happens to need it, frooky looks their underlying C types up in [`importedCTypes.ts`](../frooky/agent/src/ios/swift/importedCTypes.ts), generated from the SDK's C headers.

frooky splits a value passed directly by the rule of Clang's `SwiftCallingConv.cpp`: integer parts in the same 8-byte chunk are merged into one, the smallest aligned unit that covers them (two `Int32` into one x register), floating-point parts are never merged, and a value of more than 4 parts after merging is passed by address. A value's layout comes from its type's metadata: its size, alignment and extra inhabitants from the value witness table, its fields from the field descriptor of its type descriptor. frooky checks the fields' offsets and the cases' count against the size and the descriptor, and skips a method whose types it can't lay out. The metadata of a generic type, e.g. `Swift.Range<Swift.Int>`, comes from `swift_getTypeByMangledNameInContext` by a mangled name frooky builds from the demangled one (`s5RangeVys3IntVG`): the runtime finds the protocol conformances its generic arguments need.

A struct or enum that isn't `@frozen` is passed by address whatever its fields are, but its metadata still describes its layout in the version of the library that is loaded: the offsets of its fields and the names of its cases, if the library was built with reflection metadata. frooky decodes such a value as the Objective-C object it bridges to, else as an object of its fields or the name of its case, else as its address. Its fields are private to the library and may differ between iOS versions.

## Measured: Type Catalog

The evidence for [the rules](#the-rules), not a list of what frooky supports: each row is the one value the [Swift ABI probe](#the-swift-abi-probe) passes to check one rule, and the rule holds for every type of that kind. `struct of 4 Ints` checks that a struct of up to 4 parts is passed in registers, for any struct; `Int?` checks the tag register of an `Optional` of a type that uses all its bit patterns.

Measured by the type catalog of the probe: one function of the target app's `MastgAbiCatalog` per kind of value, which returns what it gets, called with markers, e.g. the Int `0x0A0A0A0A0A0A0A01` and the Double 1.5 (iOS 26.2 Simulator of Xcode 26.3, arm64, [`ios-simulator-arm64.json`](swift-abi/ios-simulator-arm64.json); and iPhone12,8, iOS 27.2.1, arm64 app with arm64e frameworks, [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json)). The reports also list copies of a marker the caller left in scratch registers such as x8 and in its own stack frame; this table lists only where the function gets and returns the value.

| Value                                      | Argument                                                         | Returned                             |
| ------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------ |
| `Int`                                      | `x0`                                                             | `x0`                                 |
| `Int8` -2, `Int32` -3                      | `x0` = `0xfffffffe`, `0xfffffffd`: only the low bits count       | `x0`, the same                       |
| `Int16` -4, `UInt8` 250, `UInt`, `Int64`   | `x0` = `0xfffffffc`, `0xfffffffa`, the whole word                | `x0`, the same                       |
| `Bool`, enum without payload (`.blue`)     | `x0` = 1, `x0` = 2 (the case's index)                            | `x0`                                 |
| `Double`, `Float`                          | `d0`, `s0`                                                       | `d0`, `s0`                           |
| `String` "frooky", `Character` "A"         | `x0`, `x1`                                                       | `x0`, `x1`                           |
| `Int?` with a value, `nil`                 | `x0` = the Int, `x1` = 0; `x0` = 0, `x1` = 1                     | the same                             |
| `Double?` 1.5, `nil`                       | `x0` = `0x3ff8000000000000`, `x1` = 0; `x0` = 0, `x1` = 1        | the same                             |
| `String?` "frooky", `nil`                  | `x0`, `x1` as the String; `x0` = 0, `x1` = 0                     | the same                             |
| `Data?` of "frooky", `nil`                 | `x0` = the bytes, `x1` = `0x0006000000000000`; `x1` = `0xf0...0` | the same                             |
| Optional of a class instance, `nil`        | `x0` = the reference; `x0` = 0                                   | the same                             |
| enum with payloads `.ratio(1.5)`           | `x0` = `0x3ff8000000000000`, `x1` = 0, `x2` = 1 (the tag)        | the same                             |
| enum with payloads `.pair(Int, Int)`       | `x0`, `x1` = the Ints, `x2` = 2                                  | the same                             |
| tuple `(Int, Double)`                      | `x0`, `d0`                                                       | `x0`, `d0`                           |
| struct of 4 Ints                           | `x0` to `x3`                                                     | `x0` to `x3`                         |
| struct of 5 Ints                           | the address of a copy in `x0`                                    | at the address x8 held               |
| `Array<Int>`, `Set<Int>`, `[Int: Int]`     | `x0`, a reference                                                | `x0`                                 |
| class instance                             | `x0`, a reference                                                | `x0`                                 |
| `self` of a class's instance method        | `x20`, the reference; the arguments from `x0`                    |                                      |
| `inout Int`                                | `x0` = its address                                               |                                      |
| closure `(Int) -> Int`                     | `x0` = its function, `x1` = its context, 0 without captures      | (returns an Int: `x0`)               |
| generic `T` = `Int`                        | `x0` = the address of the Int, `x1` = Int's type metadata        | at the address x8 held               |
| generic `T: Hashable` = `Int`              | `x0` = its address, `x1` = metadata, `x2` = witness table        | at the address x8 held               |
| generic `D: DataProtocol` = `Data`         | `x0` = its address, `x1` = metadata, `x2` = witness table        | at the address x8 held               |
| existential `any MastgShape` (a struct)    | `x0` = the address of its 5 words                                | at the address x8 held               |
| existential of a class-only protocol       | `x0` = the reference, `x1` = the witness table                   | `x0`, `x1`                           |
| `throws`                                   | `x21` = 0                                                        | `x21` = 0, or the error and `x0` = 0 |
| `(Int, Double, Int)`, `(Double, Int, Int)` | `x0`, `d0`, `x1`; `d0`, `x0`, `x1`                               |                                      |
| `(Bool, String, Double)`                   | `x0`, `x1` and `x2`, `d0`                                        |                                      |
| 9 Ints, 9 Doubles                          | `x0` to `x7`, the 9th at `sp`; `d0` to `d7`, the 9th at `sp`     |                                      |
| 7 Ints and a struct of 2 Ints              | `x0` to `x6`, the struct's first Int in `x7`, its second at `sp` |                                      |

## Measured: Apple's APIs

The same rules, checked on calls of Apple's frameworks as the app's compiled code makes them, e.g. that a struct of a library that isn't `@frozen` is passed by address even if it is 8 bytes. frooky hooks other APIs of these frameworks the same way: the hooks of `docs/examples/ios/swift/api_examples.yaml` and their agent tests are on APIs the probe never measured.

Measured by the [Swift ABI probe](#the-swift-abi-probe) in the iOS target app's `MastgSwiftApis`, with the registers on entry of each function. Reports: [`ios-simulator-arm64.json`](swift-abi/ios-simulator-arm64.json) (iOS 26.2 Simulator of Xcode 26.3, arm64, Frida 17.31.0) and [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json) (iPhone12,8, iOS 27.2.1, arm64 app with arm64e frameworks, Frida 17.31.0).

| Call                                                     | Registers on entry                                                                                                                                      | Rule                                                                                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MastgSwiftApis.passMixed(MastgMixed(0.5, 8))`           | `d0` = 0.5, `x0` = 8                                                                                                                                    | A small struct is split into its fields: integers into x registers, floating-point into d ones                                                                                             |
| `MastgMixed(0.5, 8).scaled(by: 3)`                       | `x0` = 3, `x1` = 8, `d0` = 0.5                                                                                                                          | `self` of a struct passed directly follows the arguments, split like them; it isn't in x20                                                                                                 |
| `MastgCrypto.Legacy.Checksum.of("frooky")`               | `x0` = `0x796b6f6f7266` (the bytes of "frooky"), `x1` = `0xe600000000000000` (small, ASCII, 6 bytes)                                                    | A `Swift.String` takes two x registers                                                                                                                                                     |
| `Date(timeIntervalSinceNow: 60)`                         | `d0` = 60                                                                                                                                               | A `Double` is in a d register                                                                                                                                                              |
| `URL(string: "https://mas.owasp.org/?token=abc")`        | `x0` = `0xd000000000000020` (32 bytes), `x1` = the string's storage                                                                                     | `__shared` changes nothing about the registers                                                                                                                                             |
| `SymmetricKey(size: .bits256)`                           | `x0` = an address on the stack                                                                                                                          | `SymmetricKeySize`, 8 bytes and POD, is passed by address: it is resilient                                                                                                                 |
| `md5.update(bufferPointer:)` of `Insecure.MD5`           | `x0`, `x1` = start and end of the 6 bytes, `x20` = the address of `md5`                                                                                 | `self` of a struct passed by address is that address, in x20                                                                                                                               |
| `md5.finalize()`                                         | `x20` = the address of `self`                                                                                                                           | the same                                                                                                                                                                                   |
| `Data("frooky swift".utf8).write(to: url)`               | `x0` = an address on the stack (`url`), `x1` = 0 (`options`), `x2`, `x3` = the `Data`, `x21` = 0                                                        | `URL` is passed by address, `Data` directly in two registers, as `self` after the arguments                                                                                                |
| any `throws` function, e.g. `Data.write(to:options:)`    | `x21` = 0                                                                                                                                               | The error register is cleared on entry                                                                                                                                                     |
| `HMAC<SHA256>.authenticationCode(for: data, using: key)` | `x0`, `x1` = the addresses of the `Data` and the key, `x2`, `x3` = metadata of `SHA256` and `Data`, `x4` (by its position), `x5` = their witness tables | Generic values by address, then the metadata of the type's and the method's generic parameters, then their witness tables; `x5` is the `Data : DataProtocol` table `passDataProtocol` gets |

`self` of a class method is in x20, which frooky reads for the `hashCode` of an event. Static methods of structs and enums get no `self`.

### Return Values

A function returns a value passed directly in the registers it would pass it in as an argument, and writes one passed by address to the address its caller puts in x8. The probe logs the registers on leave and the bytes at the address x8 held on entry:

| Call                                       | x8 on entry    | Returned                                                                                        |
| ------------------------------------------ | -------------- | ----------------------------------------------------------------------------------------------- |
| `MastgMixed(0.5, 8).scaled(by: 3)`         | not an address | `x0` = 12                                                                                       |
| `Date(timeIntervalSinceNow: 60)`           | an address     | `d0` = the seconds since 2001: a `Date` is returned in a d register; x8 holds no result address |
| `URL(string: "https://mas.owasp.org/...")` | an address     | the `Swift.Optional<Foundation.URL>`, 16 bytes, at x8                                           |
| `Insecure.MD5()`                           | an address     | the `MD5`, 8 bytes, a reference to its state, at x8                                             |
| `md5.finalize()`                           | an address     | the `Insecure.MD5Digest` at x8: its 16 bytes are the digest                                     |
| `SymmetricKey(size: .bits256)`             | an address     | the `SymmetricKey`, 8 bytes, a reference to the key, at x8                                      |

The caller passes the address it put in x8 for `Insecure.MD5()` in x20 as `self` to `update(bufferPointer:)`: the `MD5` stays in the caller's stack frame.

## Measured: Type Layouts

From the value witness tables, measured by the probe for the structs it passes. frooky reads the layout of every other type from its metadata the same way, at run time:

| Type                     | Defined in                        | Size | POD | Bitwise takable |
| ------------------------ | --------------------------------- | ---- | --- | --------------- |
| `MASTestApp.MastgMixed`  | `MASTestApp.debug.dylib`          | 16   | yes | yes             |
| `Foundation.Date`        | `Foundation.framework/Foundation` | 8    | yes | yes             |
| `Foundation.URL`         | `Foundation.framework/Foundation` | 16   | no  | yes             |
| `Foundation.Data`        | `Foundation.framework/Foundation` | 16   | no  | yes             |
| `CryptoKit.Insecure.MD5` | `CryptoKit.framework/CryptoKit`   | 8    | no  | yes             |
| `CryptoKit.SymmetricKey` | `CryptoKit.framework/CryptoKit`   | 8    | no  | yes             |

- With Xcode's debug dylib setting, a Debug build of the target app has its code in `MASTestApp.debug.dylib`, otherwise in `MASTestApp`.
- In the simulator, the app and Apple's frameworks are arm64 (CPU subtype 0). On a device, user apps are arm64 while Apple's frameworks in the dyld shared cache are arm64e (CPU subtype `0x80000002`): every layout and register location in [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json) matches the simulator's. frooky strips pointer authentication bits (`strip()`) when reading metadata, value witness tables and indirect descriptors.

## Demangled Names of Apple's APIs

`swift_demangle` writes what the documentation of an API leaves out:

- ownership: `Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>`
- generic types without the sugar of Swift: `Swift.Optional<Foundation.URL>`, `Swift.Dictionary<K, V>`
- `inout`, `throws` and generic parameters: `Foundation.URL.init<A where A: Foundation.ParseStrategy, A.ParseOutput == Foundation.URL>(_: A.ParseInput, strategy: A) throws -> Foundation.URL`
- Objective-C types: `Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()`

A type's name alone can match types of several modules, also of private frameworks: `SymmetricKey` names `CryptoKit.SymmetricKey` and `CryptoKitPrivate.SymmetricKey`.

## Where the Swift Bridge Falls Short

frooky doesn't use the bridge's `Interceptor` and parser of demangled names: the `Interceptor` reads every argument from x0, x1, ... in turn, a value as many registers as its size takes, not from the d registers, not by address and not `self` of a struct; and the parser fails on ownership, generic types and `throws`. In their place, frooky parses demangled names itself (`parseSwiftMethodSignature()`) and locates the values with `swiftArgLocator.ts`.

frooky works around two more issues of frida-swift-bridge 3.0.2 in [`swiftBridgeWorkarounds.ts`](../frooky/agent/src/ios/swift/swiftBridgeWorkarounds.ts), described there with how to reproduce them:

- The bridge keeps one type per module and name without the enclosing types, so of nested types with the same name only one, e.g. one of CryptoKit's `P256.Signing.PrivateKey` and `P256.KeyAgreement.PrivateKey`. frooky reads the type descriptors itself.
- On an iOS device, `lib/macho.js` crashes on import when a protocol conformance has an unbound (`0x0`) indirect type descriptor (`readPointer()` returns Frida's `NULL`, not JS `null`), and indirect pointers aren't stripped of arm64e pointer authentication bits. frooky patches `TargetProtocolConformanceDescriptor.prototype.getTypeDescriptor` and `RelativeIndirectablePointer.prototype.get` before `lib/macho.js` runs.

Once a bridge release fixes an issue, its section goes and frooky calls the bridge again.

## Open Questions

- `async` functions, existentials (`any P`), generic functions with several parameters or protocol constraints (their witness tables), and closures that capture values.
- A Release build, whose optimizer can change the parameters of functions it sees every call of. A stripped build (the target app `value-passing-release`) has no symbols of the app's own Swift methods: frooky finds no method of its structs and enums and no name of its classes' methods, and warns that the module has no Swift symbols. Hooks of Apple's APIs and of Objective-C methods work as in a Debug build (`tests/host/integration/ios/test_stripped_app.py`).
- An arm64e process binary (system daemons): user apps on iOS run as arm64 against arm64e frameworks, measured in [`ios-device-arm64e.json`](swift-abi/ios-device-arm64e.json).

## The Swift ABI Probe

The probe finds out where a function's values really are, without frooky's rules: it calls functions with markers, values with bit patterns it can recognize, and searches the registers and the stack for them. It is how the rules were checked, and it is for:

- checking a rule before frooky implements it, e.g. for existentials or `async` functions, which are still open
- measuring a new platform or toolchain, e.g. a device's arm64e frameworks or a new iOS version
- finding the cause when an agent test of a Swift hook fails and it isn't clear whether frooky reads the wrong register or decodes the right one wrongly

It isn't needed to hook anything: frooky never reads its reports, and a function or type that isn't in them is hooked by the same rules. Neither is it a test: frooky's agent tests check its hooks (`swiftHookManager.test.ts`, `swiftArgLocator.test.ts`), also on a device (`npm run test:ios -- -U`).

It is a Frida script ([`swiftAbiProbe.ts`](../frooky/agent/probes/ios/swiftAbiProbe.ts)) that a small Node script ([`runSwiftAbiProbe.ts`](../frooky/agent/probes/ios/runSwiftAbiProbe.ts)) loads into the iOS target app. It has two parts:

- The type catalog ([`swiftAbiCatalog.ts`](../frooky/agent/probes/ios/swiftAbiCatalog.ts)): one function of the app's `MastgAbiCatalog` per kind of value, which returns what it gets: signed and unsigned integers of several sizes, `Bool`, `Double`, `Float`, `String`, `Character`, `Optional`s of `Int`, `Double`, `String`, `Data` and a class, enums with and without payloads, a tuple, structs of 4 and 5 words, an `Array`, a `Set`, a `Dictionary`, a class instance and `self` of its method, an `inout` parameter, a closure, generic parameters without and with a protocol constraint (`Hashable`, `DataProtocol`), existentials of a protocol and of a class-only protocol, and a throwing function, plus the same kinds in other orders and more parameters than argument registers. A value whose bits it can't predict, e.g. `nil` of a `String?`, it reports as "see the registers". The app calls each with markers, values whose bits the probe looks for: each part of each value, e.g. both words of a `String`, in the registers (x0–x8, x20, x21, d0–d7 and s0–s7) and the stack words on entry and in the registers on leave, directly or at an address one of them holds. The runner prints one line per entry, e.g. `String: x0, x1 -> x0, x1`.
- The special cases: `self` of a struct, a nested type, and Apple's APIs, whose structs a library passes by address unless they are `@frozen`, among them CryptoKit's `HMAC<SHA256>.authenticationCode(for:using:)`, generic over its hash function and its data. They report the registers on entry and leave and the bytes at x8 of the functions they hook.

It writes one JSON report, with the layouts of the structs it passes, and where it was measured:

- `environment`, read in the app: Frida's version and runtime, the iOS version, build and hardware model (`kern.osproductversion`, `kern.osversion`, `hw.machine`, `hw.model`), the simulated device and its runtime in the simulator (`SIMULATOR_*` variables; `kernel` is then the Mac's), and per module of the app, `libswiftCore`, Foundation and CryptoKit its architecture (arm64 or arm64e), platform, minimum OS and SDK, and library version, from its Mach-O header
- `host`, `device` and `date`, from the runner: the Mac's Xcode, Node and Frida, and a device's OS

It has no device names, identifiers or paths, so a report can be added to the repository.

```bash
cd frooky/agent
npm run probe:ios:simulator                  # the app in the booted simulator on a Mac, launched with simctl
npm run probe:ios -- -U                      # the app on a USB device, spawned, e.g. to measure arm64e
npm run probe:ios -- -H 192.168.1.10:27042 -n Gadget  # an app with FridaGadget on a device, attached
npm run probe:ios -- -U -o device.json       # another report file than swift-abi-probe.json
```

The app must be installed: the target app by default, another with `FRIDA_TEST_APP`. On a device, spawning needs a jailbreak with frida-server, as for `npm run test:ios`; without a jailbreak, `-n` or `-p` (with `-U`, `-D` or `-H`) attaches to a running app, e.g. with `FridaGadget`. The probe exits with 1 only if it can't call one of the app's functions or a function returns another value, e.g. a catalog function that didn't get its values back unchanged; what it measured is in the report either way.

No CI workflow runs the probe: a developer runs it, on a Mac for the simulator and on a device, when a new iOS, Xcode or Swift version comes out or frooky is to support a new kind of value. The [`update-swift-abi`](../.agents/skills/update-swift-abi/SKILL.md) skill describes the steps: regenerate the SDK's tables, run the probe, compare the reports, and update the rules, the tests and this page.

The reports this page is based on are in [`docs/swift-abi/`](swift-abi/), one per kind of device and architecture, e.g. `ios-simulator-arm64.json` or `ios-device-arm64e.json`. Replace one when a probe of the same kind measures something else, and update this page with it.

Facts that frooky's hooks rely on belong in agent tests that check them through frooky's hooks, so that a change fails a test, not only the probe. Add a catalog entry only for a rule the catalog doesn't check yet, not for another type of a kind it has.
