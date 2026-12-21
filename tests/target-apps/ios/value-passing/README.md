# Value Passing (iOS)

The iOS target app for frooky's Objective-C, Swift and native hooks. `MastgTest.swift` replaces the file of the same name in [`mas-app-ios`](https://github.com/cpholguera/mas-app-ios), in the module `MASTestApp`. Pressing "Start" runs `MastgTest.mastgTest`, which calls every method below once, with the values in the tables, except the functions for the agent tests, whose sections say so. The examples in [`docs/examples/ios`](../../../../docs/examples/ios) hook them. Where a Swift API of Apple's frameworks shows a feature, the examples hook that API instead of the app's own methods, as a build for the App Store strips their symbols. It logs "mastgTest started" and "mastgTest finished" (subsystem `frooky-target`), which the integration tests wait for in the simulator's log.

The app id is `value_passing.frooky.target.app`. The Makefile builds the Debug configuration, which keeps the symbols frooky finds Swift struct and enum methods and mangled symbols by, and doesn't inline the methods. [`value-passing-release`](../value-passing-release/README.md) is the same app as a stripped Release build.

The app embeds [`MastgSDK`](../MastgSDK/MastgSDK.swift), a third-party SDK as a dynamic framework, which the Makefile builds with `swiftc` and embeds into the app (see [SDK Framework](#sdk-framework-mastgsdk)).

## `MastgTest` (Swift struct)

| Methods                                                                                                            | For                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `passString`, `passBool`, `passInt8`, `passInt16`, `passInt32`, `passInt64`, `passFloat`, `passDouble`, `passChar` | Standard library types, one unlabeled argument each; `passInt64` gets `Int64.max`                              |
| `passDecimalNumber`                                                                                                | An Objective-C class in Swift (`__C.NSDecimalNumber`)                                                          |
| `passList`, `passMap`, `passSet`, `passStringArray`, `passBoolArray`, `passInt8Array`, ..., `passCharArray`        | Collections: an `Array` or `Set` is decoded element by element, a `Dictionary` as an object of key-value pairs |
| `passEnum`                                                                                                         | A nested Swift enum (`MastgTest.Direction`) passed by value                                                    |
| `increment(_:)`                                                                                                    | An `inout Int`, `41`, which it changes to `42`                                                                 |
| `echoUser(_:)`                                                                                                     | A tuple with labels, `(name: "admin", isAdmin: true)`                                                          |
| `transform(_:with:)`                                                                                               | A closure, `{ $0 * 2 }`, applied to `21`                                                                       |
| `area(of:)`                                                                                                        | An existential, `any MastgShape`: a `MastgSquare` of side `3`, returns `9`                                     |
| `fetchToken(user:)`                                                                                                | An `async` method: called with `"admin"`, sleeps 10 ms, returns `"token-admin"`; `mastgTest` finishes after it |

### Values for the Swift decoder tests

Functions without arguments that return a value frida-swift-bridge can't write from JS, for the agent tests of frooky's Swift decoders, which call them through the bridge. `mastgTest` doesn't call them.

| Function       | Returns                                       |
| -------------- | --------------------------------------------- |
| `textData()`   | `Data("frooky".utf8)`                         |
| `binaryData()` | `Data([0x00, 0xFF, 0x41])`, not UTF-8 text    |
| `base64Data()` | `Data("ZnJvb2t5".utf8)`, base64 of `"frooky"` |
| `url()`        | `URL(string: "https://mas.owasp.org/MASTG/")` |
| `intSet()`     | `[7]` as `Set<Int>`                           |
| `dictionary()` | `["port": 8080]` as `[String: Int]`           |
| `box()`        | a `MastgBox` with `7`, a class instance       |

### Callers for the Swift hook tests

Like the `call...` functions of `MastgAbiCatalog`: each calls one function above and returns `1` if the values came back unchanged, so that the agent tests of frooky's Swift hooks see a call from Swift code. `mastgTest` doesn't call them.

| Function                                                                      | Calls                       | With                                                                     |
| ----------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------ |
| `callChar()`, `callCharArray()`                                               | `passChar`, `passCharArray` | `"é"`, `["x", "é"]`                                                      |
| `callDecimalNumber()`                                                         | `passDecimalNumber`         | `NSDecimalNumber(string: "3.141592653589793238462643383")`               |
| `callList()`, `callMap()`, `callSet()`                                        | `passList`, `passMap`, ...  | `["a", "b", "c"]`, `["key": "value"]`, `["a"]` as `Set<String>`          |
| `callEnum()`                                                                  | `passEnum`                  | `.north`                                                                 |
| `callBoolArray()`                                                             | `passBoolArray`             | `[true, false]`                                                          |
| `callInt8Array()`, `callInt16Array()`, `callInt32Array()`, `callInt64Array()` | `passInt8Array`, ...        | a negative number and the type's `.max`: `[-2, 127]`, `[-4, 32767]`, ... |
| `callFloatArray()`, `callDoubleArray()`                                       | `passFloatArray`, ...       | `[2.5, -0.5]`, `[1.5, -2.25]`                                            |
| `callEchoUser()`                                                              | `echoUser(_:)`              | `(name: "admin", isAdmin: true)`                                         |

## `MastgSwiftService` (Swift class) and `MastgDirection` (Swift enum)

| Method                                                     | For                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `init(name:)`                                              | An initializer, called with `"frooky"`                                |
| `greet(_:)`, `greet(_:times:)`                             | Two overloads, told apart by their argument labels (`"MAS"`, `2`)     |
| `format(_:)`                                               | Two overloads, told apart by their argument's type (`7`, `"seven"`)   |
| `authenticate(user:password:)`                             | Labeled arguments (`"admin"`, `"s3cr3t"`), returns `true`             |
| `token()`                                                  | A `final` method, not in the vtable: hooked by its mangled symbol     |
| `version()`                                                | A class method (`class func`), returns `2`                            |
| `MastgDirection.named(_:)`, `MastgDirection.turnedRight()` | A static and an instance method of an enum (`"SOUTH"`, then `.south`) |

## Swift APIs, nested types and value types in registers (`MastgSwiftApis`)

Each `call...` function takes no argument and returns an `Int`, so an agent test can call it and see the registers of the call it makes, as the compiler set them. `mastgTest` calls each once.

| Function                | Calls                                                                                                                                                                                                                                                                                                                                            |    Returns     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------: |
| `callPassMixed()`       | `passMixed(_:)` with `MastgMixed(ratio: 0.5, count: 8)`, a struct of a `Double` and `Int`                                                                                                                                                                                                                                                        |      `8`       |
| `callScaled()`          | `MastgMixed.scaled(by: 3)`, an instance method of a struct, on the same value                                                                                                                                                                                                                                                                    |      `12`      |
| `callDate()`            | `Foundation.Date.init(timeIntervalSinceNow: 60)`, a `Double` argument                                                                                                                                                                                                                                                                            |      `60`      |
| `callURL()`             | `Foundation.URL.init(string:)` with `https://mas.owasp.org/?token=abc`                                                                                                                                                                                                                                                                           |      `13`      |
| `callMD5()`             | `CryptoKit.Insecure.MD5`: `init()`, `update(data:)` with `"frooky"`, `finalize()`                                                                                                                                                                                                                                                                | `33` (`0x21`)  |
| `callSymmetricKey()`    | `CryptoKit.SymmetricKey.init(size: .bits256)`                                                                                                                                                                                                                                                                                                    |     `256`      |
| `callDataWrite()`       | `Foundation.Data.write(to:options:)` of `"frooky swift"` into `<tmp>/frooky-swift.txt`                                                                                                                                                                                                                                                           |      `1`       |
| `callChecksum()`        | `MastgCrypto.Legacy.Checksum.of(_:)` with `"frooky"`, a type nested two levels deep                                                                                                                                                                                                                                                              |  `3028871706`  |
| `callHMAC()`            | `CryptoKit.HMAC<SHA256>.authenticationCode(for:using:)` of `"frooky"`, key 32 bytes `0x01`                                                                                                                                                                                                                                                       | `202` (`0xCA`) |
| `callURLRequest()`      | `Foundation.URLComponents.init(string:)` with `https://mas.owasp.org/api`, `Foundation.URLQueryItem.init(name: "api_key", value: "s3cr3t")`, `Foundation.URLRequest.init(url:cachePolicy:timeoutInterval:)` with that URL, `.reloadIgnoringLocalCacheData` and `30`, then `setValue("Bearer frooky-token", forHTTPHeaderField: "Authorization")` |      `30`      |
| `callAppendPath()`      | `Foundation.URL.appendingPathComponent(_:)` with `"frooky-secret.key"`, on the temporary directory                                                                                                                                                                                                                                               |      `17`      |
| `callReadFile()`        | `Foundation.Data.init(contentsOf:options:)` of `<tmp>/frooky-read.txt`, which holds `"frooky file"`                                                                                                                                                                                                                                              |      `11`      |
| `callBase64()`          | `Foundation.Data.init(base64Encoded:options:)` with `"ZnJvb2t5"`, the bytes of `"frooky"`                                                                                                                                                                                                                                                        |      `6`       |
| `callUUID()`            | `Foundation.UUID.init(uuidString:)` with `"E621E1F8-C36C-495A-93FC-0C247A3E6E5F"`                                                                                                                                                                                                                                                                |      `36`      |
| `callAESGCMOpen()`      | `CryptoKit.AES.GCM.open(_:using:)` of `"frooky secret"`, sealed with a key of 32 bytes `0x02`                                                                                                                                                                                                                                                    |      `13`      |
| `callBase64Encode()`    | `Foundation.Data.base64EncodedString(options:)` of `"frooky key"` with the options `[.lineLength64Characters, .endLineWithLineFeed]` (`33`)                                                                                                                                                                                                      |      `16`      |
| `callCalendarAdd()`     | `Foundation.Calendar.date(byAdding: .day, value: 7, to:wrappingComponents:)` of 2001-01-01, Gregorian: a non-`@frozen` enum, an `Int`, a `Date` and a `Bool`; types frooky knows only from their metadata                                                                                                                                        |      `7`       |
| `callCalendarRange()`   | `Foundation.Calendar.range(of: .day, in: .month, for:)` of 2001-01-01, Gregorian: returns `1..<32` as an `Optional<Range<Int>>`, a `@frozen` struct of the standard library                                                                                                                                                                      |      `31`      |
| `callTimeZone()`        | `Foundation.TimeZone.init(identifier: "Europe/Zurich")`                                                                                                                                                                                                                                                                                          |     `3600`     |
| `callAppendDirectory()` | `Foundation.URL.appendingPathComponent(_:isDirectory:)` with `"keys"` and `true`, the overload of `appendingPathComponent(_:)` with another label                                                                                                                                                                                                |      `4`       |
| `callBase64Data()`      | `Foundation.Data.init(base64Encoded:options:)` with the `Data` `"ZnJvb2t5"`: the overload with the same labels for a `Data` instead of a `String`                                                                                                                                                                                                |      `6`       |
| `callReadMissingFile()` | `Foundation.Data.init(contentsOf:options:)` of `<tmp>/frooky-missing.txt`, which doesn't exist: it throws                                                                                                                                                                                                                                        |      `1`       |
| `callJSONEncoder()`     | `Foundation.JSONEncoder.init()`, a class, and its generic `encode(_:)` of `["user": "admin", "token": "frooky-token"]` with sorted keys                                                                                                                                                                                                          |      `39`      |
| `callSession()`         | `MastgSession.didLogIn(_:)` through `NotificationCenter` with the userInfo `["user": "admin"]`, then from Swift with `["user": "swift"]` (see [`MastgSession`](#mastgsession-and-mastglicense))                                                                                                                                                  |      `2`       |
| `callAnalytics()`       | `MastgSDK.MastgAnalytics.init(apiKey: "frooky-api-key")`, then `track(event: "login", properties: ["user": "admin"])`                                                                                                                                                                                                                            |      `1`       |
| `callTokenVault()`      | `MastgSDK.MastgTokenVault.store(token: "frooky-token", account: "admin")`, which returns `"vault/admin/12"`                                                                                                                                                                                                                                      |      `14`      |
| `callLicense()`         | `MastgLicense.isValid(_:)` with `9701`, valid as `9701 % 97 == 1` (see [`MastgLicense`](#mastgsession-and-mastglicense))                                                                                                                                                                                                                         |      `1`       |

`MastgCrypto.Legacy.Checksum` is a struct in an enum used as a namespace, as CryptoKit's `Insecure.MD5`. Its `of(_:)` computes `h = h * 31 + byte` over the UTF-8 bytes, wrapping.

## `MastgSession` and `MastgLicense`

Code of the app for the hooks that work in a stripped build ([`docs/examples/ios/swift/08_stripped_apps`](../../../../docs/examples/ios/swift/08_stripped_apps)):

- `MastgSession` is a Swift class derived from `NSObject` with an `@objc` method without `dynamic`, `didLogIn(_:)`, as an app has for a selector. The Objective-C runtime names the class by its mangled name, `_TtC10MASTestApp12MastgSession`, and its method `-didLogIn:`. `NotificationCenter` calls it through `objc_msgSend`, which runs its Objective-C implementation; Swift code calls its Swift implementation directly, which an Objective-C hook doesn't see.
- `MastgLicense.isValid(_:)` is a function for a native hook by offset. `@inline(never)` and `@_optimize(none)` keep it a function of its own in the Release build, with the `Int` in `x0` and the returned `Bool` in `w0`.

## SDK Framework (`MastgSDK`)

[`MastgSDK.swift`](../MastgSDK/MastgSDK.swift) is a third-party SDK as an app embeds one: the Makefile builds it with `swiftc` and library evolution into `MastgSDK.framework`, strips its local symbols as Xcode strips a framework (`strip -x`), links the app against it and embeds it into the app's `Frameworks` folder (`prepare_ios_build.py build-sdk` and `embed-sdk`). Its binary keeps the symbols of its public API, also in the stripped Release build, but not those of its internal functions.

| Method                                                     | For                                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `MastgAnalytics.init(apiKey:)`, `track(event:properties:)` | A public `final` class: a `String`, then a `String` and a `[String: String]` |
| `MastgAnalytics.payload(event:properties:)`                | An internal method: the framework's binary has no symbol for it              |
| `MastgTokenVault.store(token:account:)`                    | A static method of a public enum, returns `"vault/<account>/<token length>"` |

## Type catalog of the Swift ABI probe (`MastgAbiCatalog`)

One `pass...` function per kind of value, which returns what it gets, for frooky's Swift agent tests and the type catalog of the Swift ABI probe ([`docs/swift-abi.md`](../../../../docs/swift-abi.md#the-swift-abi-probe)): one per rule of the calling convention, not a list of the types frooky supports. Each `call...` function calls one with markers, values whose bits the probe looks for in the registers and memory of the call: the Ints `0x0A0A0A0A0A0A0A01` to `...09` (`int(1)` to `int(9)`) and the Doubles 1.5 to 9.5 (`double(1)` to `double(9)`). It returns `1` if the values came back unchanged. `mastgTest` doesn't call them.

| Function                                                       | Values                                                                                                                                                |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `passInt`, `passInt8`, `passInt32`, `passBool`                 | `int(1)`, `-2`, `-3`, `true`                                                                                                                          |
| `passInt16`, `passInt64`, `passUInt`, `passUInt8`              | `-4`, `int(1)`, `0x8A0A0A0A0A0A0A01`, `250`                                                                                                           |
| `passDouble`, `passFloat`                                      | `double(1)`, `2.5`                                                                                                                                    |
| `passString`, `passCharacter`                                  | `"frooky"`, `"A"`: Strings of up to 15 bytes, which Swift keeps in the String's two words                                                             |
| `passOptionalInt`, `passOptionalDouble`                        | `int(1)` and `nil`; `double(1)` and `nil`                                                                                                             |
| `passOptionalString`, `passOptionalBox`, `passOptionalData`    | `"frooky"`, a `MastgBox` with `int(1)`, `Data("frooky".utf8)`, each also `nil`                                                                        |
| `passColor`, `passPayload`                                     | `MastgColor.blue`, an enum without payload; `MastgPayload.ratio(double(1))` and `.pair(int(1), int(2))`                                               |
| `passTuple`, `passFourInts`, `passFiveInts`                    | `(int(1), double(1))`; structs of `int(1)` to `int(4)` and `int(1)` to `int(5)`                                                                       |
| `passArray`, `passBox`                                         | `[int(1), int(2)]`; a `MastgBox`, a class instance, with `int(1)`                                                                                     |
| `passSet`, `passDictionary`                                    | `[int(1), int(2)]` as `Set<Int>`; `[int(1): int(2)]`                                                                                                  |
| `MastgBox.echo(_:)`                                            | `int(1)`, on a `MastgBox` with `int(2)` as `self`                                                                                                     |
| `passInout`                                                    | `int(1)` as `inout Int`                                                                                                                               |
| `passInoutIncrement`                                           | `int(1)` as `inout Int`, which it changes to `int(2)`                                                                                                 |
| `passPair32`, `passFlags`                                      | a struct of two `Int32` (`-3`, `7`), merged into one x register; of a `Bool`, an `Int8` and a `Float` (`true`, `-2`, `2.5`)                           |
| `passLabeled`                                                  | a struct in a struct: a `MastgMixed` of `double(1)` and `int(1)`, and `"frooky"`                                                                      |
| `passOptionalInt32`, `passOptionalMixed`, `passOptionalColor`  | `-3`, a `MastgMixed` of `double(1)` and `int(1)`, `MastgColor.blue`, each also `nil`                                                                  |
| `passData`, `passDate`, `passURL`                              | `Data("frooky".utf8)` and `Date(timeIntervalSinceReferenceDate: double(1))`, `@frozen`; `https://mas.owasp.org/MASTG/`, a `URL`, passed by address    |
| `passStringArray`                                              | `["a", "frooky"]`                                                                                                                                     |
| `passClosure`, `passGeneric`                                   | `{ $0 + 1 }`, which it calls with 41; `int(1)` as `T`                                                                                                 |
| `passHashable`, `passDataProtocol`                             | `int(1)` as `T: Hashable`; `Data("frooky".utf8)` as `D: DataProtocol`, the constraint of CryptoKit's functions                                        |
| `passExistential`, `passClassExistential`                      | a `MastgSquare` with `int(1)` as `any MastgShape`; a `MastgBox` with `int(2)` as `any MastgNamed`, a class-only protocol                              |
| `passThrowing(_:fail:)`                                        | `int(1)`, returned with `fail: false`, thrown as `MastgAbiError` with `fail: true`                                                                    |
| `passAsync`                                                    | `int(1)`, returned after a 1 ms sleep; `callAsync` starts it in a `Task` and returns at once                                                          |
| `passAsyncThrowing(_:fail:)`                                   | like `passThrowing`, after a 1 ms sleep                                                                                                               |
| `passAsyncFiveInts`, `passAsyncGeneric`, `passAsyncDouble`     | `async` results in memory (a `MastgFiveInts` of `int(1)` to `int(5)`), of a generic type (`int(1)`) and in d0 (`double(1)`)                           |
| `passAsyncImmediate`, `passAsyncNested`                        | `int(1)`; `passAsyncImmediate` never suspends, and `passAsyncNested` awaits it                                                                        |
| `passAsyncIndex`                                               | `0` to `99`, each returned after a 1 ms sleep; `callAsyncMany` starts all 100 calls at once                                                           |
| `passIntDoubleInt`, `passDoubleIntInt`, `passBoolStringDouble` | the same kinds of values in other orders                                                                                                              |
| `passNineInts`, `passNineDoubles`, `passSevenIntsAndPair`      | more values than argument registers: `int(1)` to `int(9)`, `double(1)` to `double(9)`, and a `MastgTwoInts` of `int(8)` and `int(9)` after seven Ints |

## Functions for the benchmarks (`MastgBenchmark`)

For the benchmarks in `frooky/agent/benchmarks/`, the C function `receive_request` takes a number, an address and a buffer, and `MastgBenchmark.receive` a `Bool`, a `String` and a `Double`. Both work for 1 µs. `MastgBenchmark.callReceive` calls the second one. `mastgTest` doesn't call them.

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
