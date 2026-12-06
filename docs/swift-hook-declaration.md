# Swift Hook Declaration (iOS, Beta)

> [!WARNING]
> iOS support is in **beta** and not yet fully tested: expect hooks that don't install, missing or wrong events, and changes to the format below.

A Swift hook collection hooks methods of one Swift class, struct or enum, or of every one matching a pattern. frooky uses Frida's [Swift bridge](https://github.com/frida/frida-swift-bridge), which supports arm64 only: on other architectures, Swift hooks are not installed and frooky logs a warning.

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

See [`docs/examples/ios/swift/api_examples.yaml`](./examples/ios/swift/api_examples.yaml).

## Type Names

- `MyApp.LoginViewModel` is the type `LoginViewModel` of the module `MyApp`.
- `LoginViewModel`, without a module, is the type of that name in every module.
- A `*` matches any characters, also none, e.g. `MyApp.*ViewModel`. frooky hooks every matching type.

frooky finds the types of the modules that are loaded when it starts. A type that isn't among them makes its hooks `waiting`, and frooky warns: it doesn't find the Swift types of modules the app loads later yet (see [Limitations](#limitations)).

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
- Struct and enum methods are found by the symbols of their module, so they are only found in an app whose symbols are not stripped.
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

- The Swift bridge can't map the arguments of methods with array, dictionary, set or generic parameter types, e.g. `passList(_: [String])`. frooky skips them with a warning.
- The Swift bridge can't map an Objective-C class imported into Swift, e.g. `__C.NSDecimalNumber`, or a type nested in another one, e.g. `MastgTest.Direction`. frooky skips a method with such an argument or return type with a warning.
- The Swift bridge reads every argument and return value from the integer registers, while arm64 passes floating-point values in their own registers. frooky skips a method with a `Float`, `Double` or `CoreGraphics.CGFloat` argument or return type with a warning. A struct of only floating-point fields, e.g. a point of two `Double`s, is passed in those registers too, and its value is wrong.
- frooky finds the types of the modules that are loaded when the agent starts. Types of a module the app loads later are not found.
- The event of a method that returns nothing is recorded when the method is entered, so its `out` parameters are decoded on entry too.
- `javaStackTrace` is ignored. `callerFilter` matches the direct caller's module.
