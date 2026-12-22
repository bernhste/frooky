# Objective-C Hooks (iOS)

An `objcClass` collection hooks methods of one Objective-C class, or of every class that matches a pattern. frooky reads the parameter and return types from the method's type encoding, so a selector alone is a complete hook.

```yaml
hookCollections:
  # Docs: https://developer.apple.com/documentation/foundation/userdefaults/set(_:forkey:)-8ab6d?language=objc
  - objcClass: NSUserDefaults
    includeSubclasses: true
    settings:
      callerFilter: { startsWith: MyApp }
    hooks:
      - "-setObject:forKey:" # short form
      - ["-stringForKey:", { maxLength: 64 }] # short form with settings

  # Docs: https://developer.apple.com/documentation/localauthentication/lacontext/canevaluatepolicy(_:error:)?language=objc
  - objcClass: LAContext
    hooks:
      - method: "-canEvaluatePolicy:error:" # long form
        params:
          - [LAPolicy, policy]
          - ["NSError **", error, { direction: out }]
```

## Classes and Methods

- **A method is its selector as in Apple's documentation, in quotes:** `"-setObject:forKey:"` for an instance method, `"+URLWithString:"` for a class method. Without `-` or `+`, frooky hooks both if the class implements both. Use the Objective-C page of Apple's documentation (`?language=objc`), also for an app written in Swift.
- **A `*` in `objcClass` or in the selector matches any characters**, e.g. `NSURLSession*` with `"-dataTask*"`. A selector pattern only matches the methods a class implements itself.
- **frooky hooks the method of the class itself.** A subclass that implements the method again isn't hooked.
- **Class clusters need `includeSubclasses: true`.** For `NSData`, `NSString`, `NSArray` or `NSURLSession`, the public class is a facade, and the objects an app uses are private subclasses (e.g. `__NSCFData`) that implement most methods themselves. frooky warns if loaded subclasses implement a hooked method and the setting is missing. Don't use it for a class with many subclasses, e.g. `NSObject`.
- **A Swift class derived from `NSObject` is an Objective-C class too**, named `<Module>.<Class>`, e.g. `MyApp.Session`, with its `@objc` methods. This also works in a stripped app. Only calls through the Objective-C runtime are recorded, e.g. from `NotificationCenter` or a selector: Swift code calls the Swift implementation directly, unless the method is `@objc dynamic`.

## Parameters and Return Values

- **`params` only names the arguments and sets their settings.** It selects nothing, so names cost no overloads. There must be one per argument, without `self` and `_cmd`; otherwise frooky skips the method with a warning.
- **Write the method's own types**, and quote pointer types: `["NSString *", path]`, `[BOOL, atomically]`, `["NSError **", error, { direction: out }]`.
- **`returns` only takes settings**, e.g. `returns: { decoder: string }`.
- **Objects are decoded by their runtime class:** `NSString` as text, `NSData` as text or hex, `NSNumber` as a number, `NSArray` and `NSDictionary` with their elements, `NSURL` as its absolute string, any other object as its `-description`.
- **C values** (`int`, `BOOL`, `NSInteger`, `const char *`, ...) are decoded like native values, so `slice` and the native decoders work, see [native.md](./native.md).
- **An enum of Apple's is shown by name if the parameter declares its type**, e.g. `[LAPolicy, policy]` as `"LAPolicyDeviceOwnerAuthenticationWithBiometrics"`. To get the number, declare `NSInteger`.
- **`decoder` for an object:** `string`, `hex`, `base64` or `hashCode`. `constant` and `bitmask` only decode integers.
- **A union, a bit field, a vector or a C++ class passed by value** isn't decoded, nor are the arguments after it. Variadic methods (e.g. `+stringWithFormat:`) only have their fixed arguments.

## Timing and Filters

- **Loaded classes are hooked right away**, in a suspended app before it is resumed. A class that loads later is `waiting` and is hooked shortly after its module loads, so the first calls can be missed.
- **`callerFilter`** compares the module that sends the message, e.g. `{ startsWith: MyApp }` for the app's own code. A call from inside a framework has that framework as its caller, so a method the app only reaches through a framework isn't recorded with this filter.
- **Stack traces:** only `nativeStackTrace`. It names Objective-C frames by their symbols, e.g. `-[NSURLSession dataTaskWithRequest:]`. `javaStackTrace` and `installEarly` have no effect.
- **An iPhone without a jailbreak** has limits: `callerFilter` is slower, and some of Apple's methods can't be hooked, see [frooky on iOS](https://github.com/frooky-org/frooky/blob/main/docs/ios.md#limits-without-a-jailbreak).

More: [Objective-C Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/objc-hook-declaration.md), [Decoders for Objective-C Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders-objc.md), [examples](https://github.com/frooky-org/frooky/tree/main/docs/examples/ios/objc).
