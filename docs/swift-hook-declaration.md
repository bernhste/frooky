# Swift Hook Declaration (iOS, Beta)

> [!WARNING]
> iOS support is in **beta** and not yet fully tested: expect hooks that don't install, missing or wrong events, and changes to the format below.

A Swift hook collection hooks methods of one Swift class, struct or enum, or of every one matching a pattern. frooky is built against Frida's [Swift bridge](https://github.com/frida/frida-swift-bridge) v4 preview (`frida-swift-bridge` `4.0.0-preview.1`); when the Swift runtime isn't available in the process, Swift hooks are not installed and frooky logs a warning.

How frooky reaches an iOS app (Simulator on macOS, Frida Gadget, or `frida-server`) is covered in [Reaching iOS Apps](./additional-features.md#reaching-ios-apps-beta); how it finds the types and methods, where it reads their values and how it decodes them is in [Under the Hood: Swift Hooks](./under-the-hood/swift.md).

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
- [Type Names](#type-names)
- [Methods and Overloads](#methods-and-overloads)
- [Mangled Symbols](#mangled-symbols)
- [Parameters and Return Values](#parameters-and-return-values)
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

See [`docs/examples/ios/swift/api_examples.yaml`](./examples/ios/swift/api_examples.yaml): URLs, API requests, files, Base64, dates and CryptoKit's keys and decryption.

## Type Names

- `MyApp.LoginViewModel` is the type `LoginViewModel` of the module `MyApp`.
- `LoginViewModel`, without a module, is the type of that name in every module.
- A type nested in other types has their names in front of its own, e.g. `CryptoKit.Insecure.MD5`, the struct `MD5` in the enum `Insecure` of the module `CryptoKit`. Its name can be shortened from the front: `Insecure.MD5` and `MD5` name it too, the latter with every other type named `MD5`.
- A `*` matches any characters, also none, e.g. `MyApp.*ViewModel`. frooky hooks every type whose name, or a name shortened from the front, matches.
- Events name a type by its full name, with its module, the types it is nested in, and any runtime generic type arguments, e.g. `CryptoKit.Insecure.MD5` or `CryptoKit.HMAC<CryptoKit.SHA256>`.

See [`docs/examples/ios/swift/01_basic_hooking/08_nested_types.yaml`](./examples/ios/swift/01_basic_hooking/08_nested_types.yaml).

A type that isn't loaded yet makes its hooks `waiting`, with a warning, until the app loads a module that has it; frooky then hooks it. A pattern also hooks the matching types of modules the app loads later. A type of a module that loads later is hooked shortly after it loads, so its first calls can be missed (see [Limitations](#limitations)).

## Methods and Overloads

A method is written as in Swift's documentation:

| Method                         | Hooks                                                        |
| ------------------------------ | ------------------------------------------------------------ |
| `authenticate`                 | Every overload of `authenticate`                             |
| `authenticate(user:password:)` | The overload with the argument labels `user` and `password`  |
| `passString(_:)`               | The overload with one unlabeled argument (`_`)               |
| `logout()`                     | The overload without arguments                               |
| `pass*`                        | Every overload of every method whose name starts with `pass` |

- Overloads with the same argument labels, e.g. `Data(base64Encoded:options:)` of a `String` and of a `Data`, are told apart by the types of `params`, or by their [mangled symbols](#mangled-symbols):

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

- Class, struct and enum methods are found by the symbols and exports of their module: instance methods, `class` and `static` methods, `final` methods, and initializers. The public methods of a framework, e.g. Apple's `Foundation.Date` or `CryptoKit.Insecure.MD5`, are exported, so they are always found. Those of an app are only found if its symbols are not stripped (see [Limitations](#limitations)).
- Events set `methodType` to `static` (for `static` and `class` methods) or `instance`; events of class instance methods also carry a `hashCode` of the instance (`self`).

## Mangled Symbols

A method can also be declared by its mangled symbol, as a symbol table, a disassembler or the `symbol` field of an event shows it. The symbol hooks exactly that method:

```yaml
swiftStruct: Foundation.URL
hooks:
  - $s10Foundation3URLV6stringACSgSSh_tcfC   # init?(string: String)
```

- Swift 5 symbols start with `$s`, those of Swift 4.2 with `$S`, those of Swift 4 with `_T0`. The `_` that Mach-O symbol tables put in front (`_$s...`) may be left out.
- frooky looks the symbol up in the module of the declared type, else in every loaded module, e.g. for a method of an extension in another module. It must demangle to a method of the declared type; otherwise frooky warns that no method matches.
- A symbol hooks that exact overload without matching other methods of the same name.
- The app's symbols must name the method, so this doesn't work for a stripped app either. `swift demangle <symbol>` on a Mac shows what a symbol stands for.

## Parameters and Return Values

Without `params`, every argument is decoded by its type from the method's symbol and named by its argument label. Declare `params` to name the arguments, set their decoders or filter calls by their values, and `returns` to set how the return value is decoded. The parameters are declared as in Swift's documentation: one param per argument, without `self`, each with its type.

```yaml
swiftStruct: Foundation.URLQueryItem
hooks:
  - method: init(name:value:)
    # init(name: String, value: String?)
    params:
      - [String, { argFilter: { equals: api_key } }]
      - ["String?", secret]
```

- A parameter has its type in any of the [forms](./parameter-declaration.md#forms), e.g. `String`, `["String?", secret]` or `{ type: Int, settings: { argFilter: { min: 100 } } }`. Quote an Optional type inside `[...]`, as some YAML parsers reject the `?` there. A parameter without a `name` is named by its argument label, and one without a `direction` is decoded on entry, or on entry and on leave if it is `inout`.
- The declared types select the overload whose arguments have them, e.g. `[Int, value]` hooks `format(_ value: Int)` but not `format(_ value: String)`. They don't change how the values are read or decoded. A type matches the symbol's type by the end of its module-qualified name and with Swift's sugar, so `String` matches `Swift.String`, `Credentials` matches `MyApp.Credentials`, `[Int]` matches `Swift.Array<Swift.Int>` `Int?` matches `Swift.Optional<Swift.Int>` and `inout Int` matches an `inout` argument of `Swift.Int`. A C type imported from Objective-C matches by the name in Apple's documentation too: the symbol has its C name, e.g. `__C.NSDataWritingOptions`, which `Data.WritingOptions`, `NSData.WritingOptions` and `NSDataWritingOptions` all match. Foundation's `TimeInterval` matches `Swift.Double`; other type aliases aren't resolved, e.g. `NSErrorPointer`. A generic parameter of the method matches every type.
- A hook with `params` hooks every method of the name whose argument count and types match them. If no method takes them, frooky warns about each method with the types it takes (only in the debug log for a method name with `*`).
- Events show the type from the method's symbol, specialized with the call's concrete runtime type arguments on generic methods, e.g. `Swift.String` or `Foundation.Data`.
- `returns` only takes how the return value is decoded, e.g. `{ decoder: string }`, as its type comes from the symbol. Without `params`, it applies to every overload. A method returning nothing (`()`) has no `returnValue`.
- See [Decoders for Swift Hooks](./decoders-swift.md) for the types frooky decodes.

## Limitations

- frooky reads the arguments and the return value where the Swift calling convention puts them, via `frida-swift-bridge`, by the layout of their types from the Swift runtime's metadata ([Swift calling convention](./swift-abi.md#the-rules)): numbers, `Bool`, pointers, `String`, class instances, structs, tuples, enums, `Optional`s, `Array`s, `Set`s, `Dictionary`s, generic parameters, existentials (`any P`), closures, arguments passed on the stack, and C types such as `CGPoint` or option sets, in registers or by address. An Apple struct or enum that isn't `@frozen`, e.g. `Foundation.URL`, is passed by address. A method whose signature or type layout the bridge cannot lower (e.g. generic signatures with same-type `where` clauses or unindexed C types) is skipped with a warning when installed.
- An `inout` argument is decoded on entry into `argsIn` and on leave into `argsOut`. A method that throws has no `returnValue` when it threw; the event's [`exception`](./output.md#common-event-fields) has the error it threw, bridged to `NSError` and described as Objective-C describes it. `async` methods record their event when the call completes (`Swift.Interceptor.attachAsync`).
- A type nested in an extension (`extension Foo { struct Bar {} }`) and a `private` or `fileprivate` type are found by their module and own name only, e.g. `MyApp.Bar` or `Bar`.
- A type of a module the app loads later is hooked about 50ms after the module load settled: calls before that, e.g. from the module's initializers, are missed.
- The event of a synchronous method that returns nothing, cannot throw, and has no `out` or `inout` parameter is recorded when the method is entered.
- In a stripped app, e.g. one built for release, the app's own Swift methods have no symbols: frooky finds no method of its structs, enums and classes by name or symbol, and warns that the app's module has no Swift symbols. What works in such an app (see [`08_stripped_apps`](./examples/ios/swift/08_stripped_apps)):
  - Swift hooks of Apple's APIs, which their frameworks export, and of the public API of a framework the app embeds, e.g. a third-party SDK, which exports it too.
  - Objective-C hooks of the app's classes derived from `NSObject` and their `@objc` methods, which the Objective-C runtime names. Without `@objc(Name)`, both `<Module>.<Class>` (`MASTestApp.MastgSession`) and the binary's mangled name (`_TtC10MASTestApp12MastgSession`) resolve to the class, and events report `MASTestApp.MastgSession`. They record the calls through the Objective-C runtime only: Swift code calls the method's Swift implementation directly, unless it is `@objc dynamic`.
  - Native hooks by `offset` of the app's own functions, found by reverse engineering, which read the arguments as C values by the Swift calling convention, without Swift's type metadata.
- `javaStackTrace` and `installEarly` have no effect. `callerFilter` matches the direct caller's module.
- On non-jailbroken devices with Frida Gadget (without a debugger), Swift hooks require a `gum-graft`-instrumented binary: hooks on Apple's frameworks only record calls made from grafted binaries, and `async` methods only record arguments on entry (no return value or thrown error); see [Reaching iOS Apps](./additional-features.md#reaching-ios-apps-beta).
