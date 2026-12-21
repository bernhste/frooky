# Swift Hook Declaration (iOS, Preview)

> [!WARNING]
> Swift support is a **preview**, as it builds on [`frida-swift-bridge`](https://github.com/frida/frida-swift-bridge) `4.0.0-preview.1`, which is a preview itself: expect hooks that don't install, missing or wrong events, and changes to the format below.

A Swift hook collection hooks methods of one Swift class, struct or enum, or of every one matching a pattern. If the app has no Swift runtime, frooky logs a warning and installs none of them.

How frooky reaches an iOS app (Simulator on macOS, Frida Gadget, or `frida-server`) is covered in [frooky on iOS](./ios.md); how it finds the types and methods, where it reads their values and how it decodes them is in [Under the Hood: Swift Hooks](./under-the-hood/swift.md).

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
- [Type Names](#type-names)
- [Methods and Overloads](#methods-and-overloads)
- [Mangled Symbols](#mangled-symbols)
- [Parameters and Return Values](#parameters-and-return-values)
- [Stripped Apps](#stripped-apps)
- [Limitations](#limitations)

<!-- /TOC -->

## Structure

```yaml
swiftClass: <type name or pattern>    # or swiftStruct or swiftEnum, exactly one of them
settings:                             # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <method>                          # short form
  - [<method>, { <settings> }]        # short form with settings
  - method: <method>                  # long form
    params:                           # Optional. Selects an overload. Default: all overloads
      - <parameter declaration>       # One per argument, without self, with its type as in the method's declaration
    returns: { <settings> }   # Optional
    settings:                         # Optional. Override the collection's settings for this hook
      <settings>
```

| Form                | Hooks                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| Short               | All overloads of the method                                                                                 |
| Short with settings | All overloads of the method, with its own `settings`                                                        |
| Long                | The overload with the types of `params`, or all overloads without it, with its own `returns` and `settings` |

frooky reads the parameter and return types from the method's demangled symbol, so a hook without `params` needs no types. `params` works as in [Java hooks](./java-hook-declaration.md#method-overloads): it declares one overload in full, every parameter with its type as in Swift's documentation.

## Basic Usage

```yaml
swiftStruct: Foundation.URL
hooks:
  - init(string:)
  - appendingPathComponent
```

The key tells the kind of the type: `swiftClass` for a class, `swiftStruct` for a struct, `swiftEnum` for an enum. Events name it in `swiftKind`.

See [`api_examples.yaml`](./examples/ios/swift/api_examples.yaml): URLs, API requests, files, Base64, dates and CryptoKit's keys and decryption.

## Type Names

| You write                | Hooks                                                                      |
| ------------------------ | -------------------------------------------------------------------------- |
| `MyApp.LoginViewModel`   | The type `LoginViewModel` of the module `MyApp`                            |
| `LoginViewModel`         | The types of this name in every module                                     |
| `CryptoKit.Insecure.MD5` | The type `MD5` nested in `Insecure`. `Insecure.MD5` and `MD5` match it too |
| `MyApp.*ViewModel`       | Every matching type. `*` matches any characters, also none                 |

Events always have the full name, see [`hook-swift` Events](./output.md#hook-swift-events-ios-preview). Nested types in an extension, and `private` and `fileprivate` types, are only found by their module and own name, e.g. `MyApp.Bar` or `Bar`.

A hook on a type that isn't loaded yet is `waiting`. frooky hooks it about 50 ms after the app has loaded the module, so the first calls are missed, e.g. those of the module's initializers.

See [`08_nested_types.yaml`](./examples/ios/swift/01_basic_hooking/08_nested_types.yaml).

## Methods and Overloads

A method is written as in Swift's documentation:

| Method                         | Hooks                                                        |
| ------------------------------ | ------------------------------------------------------------ |
| `authenticate`                 | Every overload of `authenticate`                             |
| `authenticate(user:password:)` | The overload with the argument labels `user` and `password`  |
| `passString(_:)`               | The overload with one unlabeled argument (`_`)               |
| `logout()`                     | The overload without arguments                               |
| `pass*`                        | Every overload of every method whose name starts with `pass` |

Instance, `static`, `class` and `final` methods and initializers can be hooked. frooky finds them by the symbols of their module. Public methods of frameworks always have one, those of an app only if it [isn't stripped](#stripped-apps).

Overloads with the same labels are told apart by the types of `params`, or by their [mangled symbols](#mangled-symbols):

```yaml
swiftStruct: Foundation.Data
hooks:
  - method: init(base64Encoded:options:)
    # init?(base64Encoded base64String: String, options: Data.Base64DecodingOptions = [])
    params: [[String, text], [Data.Base64DecodingOptions, options]]
    returns: { decoder: string }
  - method: init(base64Encoded:options:)
    # init?(base64Encoded base64Data: Data, options: Data.Base64DecodingOptions = [])
    params: [[Data, bytes, { maxLength: 4 }], [Data.Base64DecodingOptions, options]]
```

## Mangled Symbols

A mangled symbol, e.g. from a disassembler or the `symbol` field of an event, hooks exactly one method:

```yaml
swiftStruct: Foundation.URL
hooks:
  - $s10Foundation3URLV6stringACSgSSh_tcfC   # init?(string: String)
```

- Symbols start with `$s` (Swift 5), `$S` (4.2) or `_T0` (4). The additional `_` in Mach-O symbol tables can be left out.
- The symbol must belong to a method of the declared type. frooky searches the module of the type first, then all others, e.g. for an extension.
- `swift demangle <symbol>` on a Mac shows the method.

## Parameters and Return Values

Without `params`, frooky takes the types from the method's symbol and names the arguments by their labels. With `params`, every argument has its type, without `self`:

```yaml
swiftStruct: Foundation.URLQueryItem
hooks:
  - method: init(name:value:)
    # init(name: String, value: String?)
    params:
      - [String, { argFilter: { equals: api_key } }]
      - ["String?", secret]
```

The types only select the overloads, and don't change how a value is decoded. If none fits, frooky warns and lists the types that the methods take. Types are compared like this:

| In the hook file                                                       | Matches                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `String`, `Credentials`                                                | `Swift.String`, `MyApp.Credentials`                                       |
| `[Int]`, `"Int?"`                                                      | `Swift.Array<Swift.Int>`, `Swift.Optional<Swift.Int>`                     |
| `inout Int`                                                            | An `inout` argument of `Swift.Int`                                        |
| `Data.WritingOptions`, `NSData.WritingOptions`, `NSDataWritingOptions` | The C type `__C.NSDataWritingOptions`                                     |
| `TimeInterval`                                                         | `Swift.Double`. Other type aliases aren't resolved, e.g. `NSErrorPointer` |
| Any type                                                               | A generic parameter of the method                                         |

- Quote an Optional type inside `[...]`, as some YAML parsers reject the `?`.
- An `inout` argument is decoded on entry and on return, unless it has a `direction`.
- `returns` only has settings, e.g. `{ decoder: string }`. A method without a return value has no `returnValue`, and one that throws has an [`exception`](./output.md#common-event-fields) instead.
- `async` methods are recorded when they complete. On an iPhone without a jailbreak, some calls are [recorded without their result](./ios.md#missing-events).

[Decoders for Swift Hooks](./decoders-swift.md) lists the types that frooky decodes.

## Stripped Apps

In a stripped app, e.g. a release build, the app's own Swift methods have no symbols. frooky warns that the module has none, and can't find the methods by name or symbol. These hooks still work, see [`08_stripped_apps`](./examples/ios/swift/08_stripped_apps):

- **Swift hooks** of Apple's frameworks, and of the public API of embedded frameworks, e.g. a third-party SDK
- **Objective-C hooks** of classes derived from `NSObject` and their `@objc` methods, see [Swift Classes](./objc-hook-declaration.md#swift-classes)
- **Native hooks** by [`offset`](./native-hook-declaration.md#hooking-functions-without-a-symbol), which read the arguments as C values

## Limitations

- A method with a signature or type layout that `frida-swift-bridge` doesn't support is skipped with a warning, e.g. one with a same-type `where` clause. [Swift Calling Convention](./swift-abi.md#abi-matrix) lists what is supported.
- `javaStackTrace` and `installEarly` have no effect. `callerFilter` compares the module of the direct caller.
- On an iPhone without a jailbreak, the app must be prepared with `gum-graft`, and some calls are missing, see [Limits Without a Jailbreak](./ios.md#limits-without-a-jailbreak).
