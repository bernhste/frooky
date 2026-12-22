# Swift Hooks (iOS, Preview)

Swift hooks are a preview, as they build on `frida-swift-bridge` 4, which is one: some hooks may not install or may record wrong values, and the format can change. If an Objective-C or a native hook shows the same, prefer it.

A `swiftClass`, `swiftStruct` or `swiftEnum` collection hooks methods of one Swift type, or of every type that matches a pattern. frooky reads the types from the method's symbol and names the arguments by their labels, so a method name alone is a complete hook.

```yaml
settings:
  callerFilter: { startsWith: MyApp }

hookCollections:
  # Docs: https://developer.apple.com/documentation/foundation/url/init(string:)
  - swiftStruct: Foundation.URL
    hooks:
      - init(string:) # short form
      - [appendingPathComponent, { maxLength: 64 }] # short form with settings, every overload

  # Docs: https://developer.apple.com/documentation/foundation/urlqueryitem/init(name:value:)
  - swiftStruct: Foundation.URLQueryItem
    hooks:
      - method: init(name:value:) # long form
        params:
          - [String, name, { argFilter: { equals: api_key } }]
          - ["String?", value]
```

## Types and Methods

- **The key tells the kind of the type:** `swiftClass` for a class, `swiftStruct` for a struct, `swiftEnum` for an enum. Apple's documentation says which one a type is.
- **A type is named `<Module>.<Type>`**, e.g. `Foundation.URL` or `MyApp.LoginViewModel`. Without the module, the types of this name in every module are hooked. A nested type is named as in Swift, e.g. `CryptoKit.Insecure.MD5`. A `*` matches any characters.
- **A method is written as in Swift's documentation:**

  | Method                         | Hooks                                    |
  | ------------------------------ | ---------------------------------------- |
  | `authenticate`                 | Every overload of `authenticate`         |
  | `authenticate(user:password:)` | The overload with these argument labels  |
  | `passString(_:)`               | The overload with one unlabeled argument |
  | `logout()`                     | The overload without arguments           |
  | `pass*`                        | Every overload of every matching method  |

- **Initializers are `init(...)`**, and instance, `static`, `class` and `final` methods can be hooked.
- **A mangled symbol hooks exactly one method**, e.g. `$s10Foundation3URLV6stringACSgSSh_tcfC`. `swift demangle <symbol>` on a Mac shows the method.

## Parameters and Return Values

- **`params` selects the overloads with these types**, and names the arguments. Every argument needs its type as in the method's declaration, without `self`. Overloads with the same labels are told apart this way.
- **The types don't change how a value is decoded.** `String` matches `Swift.String`, `"Int?"` an Optional, `"[Int]"` an array, `inout Int` an `inout` argument. Quote Optional and array types.
- **`returns` only takes settings**, e.g. `returns: { decoder: string }`. A method that throws has an `exception` in its event and no `returnValue`.
- **Decoded by type:** `String`, numbers and `Bool`, `Optional`, `Array`, `Set`, `Dictionary`, `Foundation.Data` (text or hex), `Date`, `URL`, structs by their fields, enums by the name of their case. `Int` and `Int64` are decimal strings. A class instance or a closure is its address.
- **An enum or option set of Apple's that is imported from C**, e.g. `URLRequest.CachePolicy`, is shown by name without a decoder. An `OptionSet` written in Swift is a struct with a `rawValue`: name its bits with `{ decoder: { bitmask: { prettyPrinted: 1, sortedKeys: 2 } } }`.
- **`decoder`:** `string`, `hex`, `base64`, `constant`, `bitmask` or `hashCode`. `set` doesn't work on Swift hooks.
- **`async` methods** are recorded when they complete.

## Stripped Apps

In a stripped app, e.g. a release build, the app's own Swift methods have no symbols, so frooky can't find them by name. These hooks still work:

- **Swift hooks on Apple's frameworks**, and on the public API of embedded frameworks, e.g. a third-party SDK.
- **Objective-C hooks** on classes derived from `NSObject` and their `@objc` methods, see [objc.md](./objc.md).
- **Native hooks by `offset`**, which read the arguments as C values, see [native.md](./native.md).

## Timing and Filters

- **Loaded types are hooked right away.** A type that loads later is `waiting`, and is hooked about 50 ms after its module has loaded, so the first calls are missed.
- **`callerFilter`** compares the module of the direct caller, e.g. `{ startsWith: MyApp }`. Apple's frameworks call their own APIs too, so hooks on them usually need this filter.
- **Stack traces:** only `nativeStackTrace`. `javaStackTrace` and `installEarly` have no effect.
- **An iPhone without a jailbreak** needs an app that was prepared with `gum-graft`, and some calls are missing, see [frooky on iOS](https://github.com/frooky-org/frooky/blob/main/docs/ios.md#limits-without-a-jailbreak).

More: [Swift Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/swift-hook-declaration.md), [Decoders for Swift Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders-swift.md), [examples](https://github.com/frooky-org/frooky/tree/main/docs/examples/ios/swift).
