# Swift Hook Declaration (iOS, Beta)

> [!WARNING]
> iOS support is in **beta** and not yet fully tested: expect hooks that don't install, missing or wrong events, and changes to the format below.

A Swift hook collection hooks methods of one Swift class, struct or enum, or of every one matching a pattern. frooky uses Frida's [Swift bridge](https://github.com/frida/frida-swift-bridge), which supports arm64 only: on other architectures, Swift hooks are not installed and frooky logs a warning.

How frooky finds the types and methods, where it reads their values and how it decodes them is in [Under the Hood: Swift Hooks](./under-the-hood/swift.md).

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
hookSettings:                         # Optional. Override the file's settings for this collection
  <hook settings>
decoderSettings:                      # Optional
  <decoder settings>
hooks:
  - <method>                                          # short form
  - [<method>, { <decoder settings> }]                # short form with settings
  - method: <method>                                  # expanded form
    params:                           # Optional. One per argument, without self
      - <parameter declaration>
    returns: <decoder settings>       # Optional
    hookSettings:                     # Optional. Override the collection's settings for this hook
      <hook settings>
    decoderSettings:                  # Optional
      <decoder settings>
```

frooky reads the parameter and return types from the method's demangled symbol, so a hook needs no types.

## Basic Usage

```yaml
swiftStruct: MastgTest
hooks:
  - passString(_:)
  - passBool
```

The key tells the kind of the type: `swiftClass` for a class, `swiftStruct` for a struct, `swiftEnum` for an enum. Events name it in `swiftKind`.

See [`docs/examples/ios/swift/api_examples.yaml`](./examples/ios/swift/api_examples.yaml): URLs, API requests, files, Base64, dates and CryptoKit's keys and decryption.

## Type Names

- `MyApp.LoginViewModel` is the type `LoginViewModel` of the module `MyApp`.
- `LoginViewModel`, without a module, is the type of that name in every module.
- A type nested in other types has their names in front of its own, e.g. `CryptoKit.Insecure.MD5`, the struct `MD5` in the enum `Insecure` of the module `CryptoKit`. Its name can be shortened from the front: `Insecure.MD5` and `MD5` name it too, the latter with every other type named `MD5`.
- A `*` matches any characters, also none, e.g. `MyApp.*ViewModel`. frooky hooks every type whose name, or a name shortened from the front, matches.
- Events name a type by its full name, with its module and the types it is nested in, e.g. `CryptoKit.Insecure.MD5`.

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

- Class methods are those of the class's method table (vtable): methods, `class func` methods and initializers that can be overridden. Methods the compiler calls directly are not in it, e.g. `final` and `static` methods and those of a `final class`; declare them by their [mangled symbol](#mangled-symbols).
- Struct and enum methods are found by the symbols and exports of their module. The public methods of a framework, e.g. Apple's `Foundation.Date` or `CryptoKit.Insecure.MD5`, are exported, so they are always found. Those of an app are only found if its symbols are not stripped (see [Limitations](#limitations)).
- Events of class instance methods carry a `hashCode` of the instance (`self`).

## Mangled Symbols

A method can also be declared by its mangled symbol, as a symbol table, a disassembler or the `mangledSymbol` field of an event shows it. The symbol hooks exactly that method:

```yaml
swiftStruct: MastgTest
hooks:
  - $s10MASTestApp9MastgTestV10passStringyS2SFZ   # static MastgTest.passString(_: String) -> String
```

- Swift 5 symbols start with `$s`, those of Swift 4.2 with `$S`, those of Swift 4 with `_T0`. The `_` that Mach-O symbol tables put in front (`_$s...`) may be left out.
- frooky looks the symbol up in the module of the declared type, else in every loaded module, e.g. for a method of an extension in another module. It must demangle to a method of the declared type; otherwise frooky warns that no method matches.
- A symbol also finds methods that aren't in a class's vtable, e.g. `final` and `static` methods and those of a `final class`.
- The app's symbols must name the method, so this doesn't work for a stripped app either. `swift demangle <symbol>` on a Mac shows what a symbol stands for.

## Parameters and Return Values

Without `params`, every argument is decoded by its type from the method's symbol and named by its argument label. Declare `params` to name the arguments, set their decoders or filter calls by their values. There must be one per argument; otherwise frooky skips the method with a warning.

```yaml
swiftStruct: MastgTest
hooks:
  - method: passInt64(_:)
    params:
      - { type: Int64, name: value, argFilter: ["> 100"] }
```

- The declared type is the one the value is decoded as. Use the method's types. Types of the standard library can be written without `Swift.`, e.g. `Int64` for `Swift.Int64`.
- `returns` takes only decoder settings. A method returning nothing (`()`) has no `returnValue`.
- See [Decoders for Swift Hooks](./decoders-swift.md) for the types frooky decodes.

## Limitations

- frooky reads the arguments and the return value where the Swift calling convention on arm64 puts them, by the layout of their types, which it reads from the Swift runtime's metadata, for any type of the app or of a framework, also one frooky has never seen ([Swift calling convention](./swift-abi.md#the-rules)): numbers, `Bool`, pointers, `String`, class instances, structs, tuples, enums, `Optional`s, arrays, `Set`s, `Dictionary`s, closures and C types such as `CGPoint` or option sets, in registers or by address. An Apple struct or enum that isn't `@frozen`, e.g. `Foundation.URL`, is passed by address. It skips a method with an argument of a type whose layout it doesn't know, e.g. a generic parameter (`passGeneric<A>(_: A)`), or an existential (`any P`), and one with more arguments than fit into 8 integer or 8 floating-point registers. A method whose return value has such a type is hooked without it, with a warning.
- An `inout` argument is decoded on entry into `argsIn` and on leave into `argsOut`. A method that throws has no `returnValue` when it threw; the event's [`exception`](./output.md#common-event-fields) has the error it threw, bridged to `NSError` and described as Objective-C describes it.
- `async` methods are skipped with a warning.
- A type nested in an extension (`extension Foo { struct Bar {} }`) and a `private` or `fileprivate` type are found by their module and own name only, e.g. `MyApp.Bar` or `Bar`. The methods of such a class's vtable are found, but not the methods of such a struct or enum, nor any of their methods by mangled symbol.
- A type of a module the app loads later is hooked about 50ms after the module load settled: calls before that, e.g. from the module's initializers, are missed.
- The event of a method that returns nothing and has no `out` or `inout` parameter is recorded when the method is entered.
- In a stripped app, e.g. one built for release, the app's own Swift methods have no symbols: frooky finds no method of its structs and enums and no name of its classes' methods, and warns that the app's module has no Swift symbols. Apple's APIs, which their frameworks export, and Objective-C methods are found as in a debug build.
- `javaStackTrace` is ignored. `callerFilter` matches the direct caller's module.
