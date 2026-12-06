# Swift Calling Convention (iOS, Beta)

Developer notes on what frooky needs to hook Swift functions without the Swift bridge's `Interceptor`: where a Swift function is, what its types are, in which registers or memory its values are, and how to decode them. frooky's Swift hooks still go through [frida-swift-bridge](https://github.com/frida/frida-swift-bridge); this page records the facts measured so far and where the bridge falls short.

## Contents

- [Four Layers](#four-layers)
- [Registers on arm64, Measured](#registers-on-arm64-measured)
- [Type Layouts](#type-layouts)
- [Passed Directly or by Address](#passed-directly-or-by-address)
- [Demangled Names of Apple's APIs](#demangled-names-of-apples-apis)
- [Where the Swift Bridge Falls Short](#where-the-swift-bridge-falls-short)
- [Open Questions](#open-questions)
- [Running the Probe](#running-the-probe)

## Four Layers

| Layer     | Question                                   | Now                                                                                                                                     |
| --------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Locate    | Where is the function?                     | frooky: the type descriptors of every loaded module (`__swift5_types`), a class's vtable, and a module's symbols and exported functions |
| Signature | What are its types?                        | the demangled symbol                                                                                                                    |
| ABI       | Which register or memory holds each value? | the bridge's `Interceptor`                                                                                                              |
| Decode    | What is the value?                         | frooky's Swift decoders on the bridge's values                                                                                          |

The rules of the calling convention are spread over Arm's AAPCS64 and Apple's deviations from it ("Writing ARM64 code for Apple platforms"), the Swift registers of LLVM's AArch64 backend (`swiftself` in x20, `swifterror` in x21, `swiftasync` in x22), Clang's `SwiftCallingConv.cpp`, which splits a value into registers, and the Swift compiler's `lib/IRGen`. The Swift repository's `docs/ABI/` explains them, but not completely. The Swift 5 ABI is stable on Apple platforms: new Swift features add rules, existing rules don't change.

## Registers on arm64, Measured

Measured by [`swiftAbiProbe.test.ts`](../frooky/agent/src/ios/swift/swiftAbiProbe.test.ts) in the iOS target app's `MastgSwiftApis` (iOS 26 Simulator of Xcode 26.3, arm64), with the registers on entry of each function as the app's compiled code calls it.

| Call                                                  | Registers on entry                                                                                   | Rule                                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `MastgSwiftApis.passMixed(MastgMixed(0.5, 8))`        | `d0` = 0.5, `x0` = 8                                                                                 | A small struct is split into its fields: integers into x registers, floating-point into d ones |
| `MastgMixed(0.5, 8).scaled(by: 3)`                    | `x0` = 3, `x1` = 8, `d0` = 0.5                                                                       | `self` of a struct passed directly follows the arguments, split like them; it isn't in x20     |
| `MastgCrypto.Legacy.Checksum.of("frooky")`            | `x0` = `0x796b6f6f7266` (the bytes of "frooky"), `x1` = `0xe600000000000000` (small, ASCII, 6 bytes) | A `Swift.String` takes two x registers                                                         |
| `Date(timeIntervalSinceNow: 60)`                      | `d0` = 60                                                                                            | A `Double` is in a d register                                                                  |
| `URL(string: "https://mas.owasp.org/?token=abc")`     | `x0` = `0xd000000000000020` (32 bytes), `x1` = the string's storage                                  | `__shared` changes nothing about the registers                                                 |
| `SymmetricKey(size: .bits256)`                        | `x0` = an address on the stack                                                                       | `SymmetricKeySize`, 8 bytes and POD, is passed by address: it is resilient                     |
| `md5.update(bufferPointer:)` of `Insecure.MD5`        | `x0`, `x1` = start and end of the 6 bytes, `x20` = the address of `md5`                              | `self` of a struct passed by address is that address, in x20                                   |
| `md5.finalize()`                                      | `x20` = the address of `self`                                                                        | the same                                                                                       |
| `Data("frooky swift".utf8).write(to: url)`            | `x0` = an address on the stack (`url`), `x1` = 0 (`options`), `x2`, `x3` = the `Data`, `x21` = 0     | `URL` is passed by address, `Data` directly in two registers, as `self` after the arguments    |
| any `throws` function, e.g. `Data.write(to:options:)` | `x21` = 0                                                                                            | The error register is cleared on entry                                                         |

`self` of a class method is in x20, which frooky reads for the `hashCode` of an event. Static methods of structs and enums get no `self`.

Not measured yet: results returned through the address in x8. `SymmetricKey.init(size:)`, `Insecure.MD5.init()` and `finalize()` get an address on the stack in x8, so they probably write their result there; the probe logs the registers on leave and the bytes at that address to confirm it.

## Type Layouts

From the value witness tables, measured by the probe:

| Type                     | Defined in                        | Size | POD | Bitwise takable |
| ------------------------ | --------------------------------- | ---- | --- | --------------- |
| `MASTestApp.MastgMixed`  | `MASTestApp.debug.dylib`          | 16   | yes | yes             |
| `Foundation.Date`        | `Foundation.framework/Foundation` | 8    | yes | yes             |
| `Foundation.URL`         | `Foundation.framework/Foundation` | 16   | no  | yes             |
| `Foundation.Data`        | `Foundation.framework/Foundation` | 16   | no  | yes             |
| `CryptoKit.Insecure.MD5` | `CryptoKit.framework/CryptoKit`   | 8    | no  | yes             |
| `CryptoKit.SymmetricKey` | `CryptoKit.framework/CryptoKit`   | 8    | no  | yes             |

- A Debug build of the target app has its code in `MASTestApp.debug.dylib`, not in the app's main binary.
- In the simulator, the app and Apple's frameworks are arm64 (CPU subtype 0). On a device, Apple's frameworks are arm64e: the pointers in their metadata are signed and must be stripped before use. Only a device run can test that.

## Passed Directly or by Address

The layout doesn't tell whether a value is passed in registers or by address: `SymmetricKeySize` (8 bytes, POD) is passed by address, `Data` (16 bytes) in two registers. A public struct of a framework built for library evolution, as Apple's are, is passed by address unless it is `@frozen`; the frameworks' `.swiftinterface` files in the Xcode SDK say which are. frooky needs a table of these, generated from the SDK.

## Demangled Names of Apple's APIs

`swift_demangle` writes what the documentation of an API leaves out:

- ownership: `Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>`
- generic types without the sugar of Swift: `Swift.Optional<Foundation.URL>`, `Swift.Dictionary<K, V>`
- `inout`, `throws` and generic parameters: `Foundation.URL.init<A where A: Foundation.ParseStrategy, A.ParseOutput == Foundation.URL>(_: A.ParseInput, strategy: A) throws -> Foundation.URL`
- Objective-C types: `Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()`

A type's name alone can match types of several modules, also of private frameworks: `SymmetricKey` names `CryptoKit.SymmetricKey` and `CryptoKitPrivate.SymmetricKey`.

## Where the Swift Bridge Falls Short

- It keeps one type per module and name without the enclosing types, so of nested types with the same name only one, e.g. one of CryptoKit's `P256.Signing.PrivateKey` and `P256.KeyAgreement.PrivateKey`. frooky reads the type descriptors itself.
- Its parser of demangled names fails on ownership, generic types and `throws`, so frooky skips most methods of Apple's frameworks.
- Its `Interceptor` looks up the symbol of a function's address again with CoreSymbolication, which doesn't find it for a method of Apple's frameworks: `Can't find symbol at 0x...`. frooky knows the symbol already.
- Its `Interceptor` reads every argument from x0, x1, ... in turn, a value as many registers as its size takes: not from the d registers, not by address, and not `self` of a struct.

## Open Questions

- Results through x8, see above.
- Three hooks on one Swift method record no call, two do. Whether Frida, the bridge or frooky causes it is not known yet.
- `async` functions, generic functions (their type metadata follows the arguments), existentials and closures.
- Pointer authentication of arm64e on a device.

## Running the Probe

The probe runs with the other iOS agent tests (`npm run test:ios:simulator`, see [Testing on iOS](./develop.md#testing-on-ios-beta)), or alone:

```bash
cd frooky/agent
npm run frida-test:ios:simulator -- ./src/ios/swift/swiftAbiProbe.test.ts
```

It logs each finding as JSON on a line starting with `swift-abi-probe`, also in the `output` of its tests in the results of `-o <file>`, which CI uploads as the `test-results-agent-ios` artifact. A probe test only fails if the target app's function can't be called or returns another value.
