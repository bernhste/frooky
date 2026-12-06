# Value Passing (iOS)

The iOS target app for frooky's Objective-C, Swift and native hooks (beta). `MastgTest.swift` replaces the file of the same name in [`mas-app-ios`](https://github.com/cpholguera/mas-app-ios), in the module `MASTestApp`. Pressing "Start" runs `MastgTest.mastgTest`, which calls every method below once, with the values in the tables. The examples in [`docs/examples/ios`](../../../../docs/examples/ios) hook them. It logs "mastgTest started" and "mastgTest finished" (subsystem `frooky-target`), which the integration tests wait for in the simulator's log.

The app id is `value_passing.frooky.target.app`. The Makefile builds the Debug configuration, which keeps the symbols frooky finds Swift struct and enum methods and mangled symbols by, and doesn't inline the methods.

## `MastgTest` (Swift struct)

| Methods                                                                                                            | For                                                                                       |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `passString`, `passBool`, `passInt8`, `passInt16`, `passInt32`, `passInt64`, `passFloat`, `passDouble`, `passChar` | Standard library types, one unlabeled argument each; `passInt64` gets `Int64.max`         |
| `passDecimalNumber`                                                                                                | An Objective-C class in Swift (`__C.NSDecimalNumber`)                                     |
| `passList`, `passMap`, `passSet`, `passStringArray`, `passBoolArray`, `passInt8Array`, ..., `passCharArray`        | Collections, whose arguments the Swift bridge can't map: frooky skips them with a warning |
| `passEnum`                                                                                                         | A nested Swift enum (`MastgTest.Direction`) passed by value                               |

## `MastgSwiftService` (Swift class) and `MastgDirection` (Swift enum)

| Method                                                     | For                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `init(name:)`                                              | An initializer, called with `"frooky"`                                |
| `greet(_:)`, `greet(_:times:)`                             | Two overloads, told apart by their argument labels (`"MAS"`, `2`)     |
| `authenticate(user:password:)`                             | Labeled arguments (`"admin"`, `"s3cr3t"`), returns `true`             |
| `log(_:)`                                                  | A method that returns nothing (`"logged in"`)                         |
| `token()`                                                  | A `final` method, not in the vtable: hooked by its mangled symbol     |
| `version()`                                                | A class method (`class func`), returns `2`                            |
| `MastgDirection.named(_:)`, `MastgDirection.turnedRight()` | A static and an instance method of an enum (`"SOUTH"`, then `.south`) |

## `MastgObjcTest` and `MastgObjcChild` (Objective-C classes)

Swift classes derived from `NSObject` with `@objc dynamic` methods: Swift calls them through `objc_msgSend`, so each call runs their Objective-C implementation as a call from Objective-C code would.

| Selector              | Called with                                                                    |
| --------------------- | ------------------------------------------------------------------------------ |
| `-receiveString:`     | `"Welcome OWASP MASCon"`; on `MastgObjcChild`, which overrides it, `"child"`   |
| `-receiveInt:`        | `2147483647` (`NSInteger`)                                                     |
| `-receiveBool:`       | `YES`                                                                          |
| `-receiveDouble:`     | `3.141592653589793`, in a floating point register                              |
| `-receiveData:`       | The bytes of `"frooky"` (`NSData`)                                             |
| `-receiveNumber:`     | `9007199254740993`, 2^53 + 1 (`NSNumber`)                                      |
| `-receiveArray:`      | `["alpha", "beta", "gamma"]`                                                   |
| `-receiveDictionary:` | `{user: "admin", roles: ["read", "write"], limits: {max: 3}}`                  |
| `-receiveURL:`        | `https://mas.owasp.org/MASTG/`                                                 |
| `-receiveRect:label:` | `CGRect(1, 2, 3, 4)`, a struct passed by value, then `"rect"`                  |
| `-receiveFlags:`      | `5` (`0b101`)                                                                  |
| `-receiveBase64:`     | `"ZnJvb2t5"`, base64 of `"frooky"`                                             |
| `-trackEvent:`        | `"button_click"`, then `"sdk_flush"`                                           |
| `-fillSecret:`        | An `NSError **` it writes an error into (code 42, `"no secret"`), returns `NO` |
| `+makeToken:`         | `8`, a class method, returns `"tttttttt"`                                      |

## System APIs (`MastgSystemApis`)

| API                                                    | Called with                                              |
| ------------------------------------------------------ | -------------------------------------------------------- |
| `-[NSUserDefaults setObject:forKey:]`, `stringForKey:` | `"secret-token"` for the key `"authToken"`               |
| `-[NSData writeToFile:atomically:]`                    | `"frooky data"` into `<tmp>/frooky.txt`                  |
| `-[NSString writeToFile:atomically:encoding:error:]`   | `"frooky text"` into the same file, UTF-8 (encoding 4)   |
| `-[NSURL initWithString:]`                             | `https://mas.owasp.org/?token=abc`                       |
| `-[LAContext canEvaluatePolicy:error:]`                | Biometrics (policy 1); `NO` with an error in a simulator |
| `CC_SHA256` (`libcommonCrypto.dylib`)                  | The 6 bytes of `"frooky"`                                |
