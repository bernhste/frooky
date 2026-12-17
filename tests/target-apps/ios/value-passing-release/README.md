# Value Passing, Release (iOS)

The [`value-passing`](../value-passing/README.md) app (beta), built like an app in the App Store: the Release configuration, optimized and with all symbols stripped (`app.mk`). `MastgTest.swift` is a link to the one of `value-passing`, so both apps run the same code.

The app id is `value_passing_release.frooky.target.app`.

The integration tests in `tests/host/integration/ios/test_stripped_app.py` check what frooky finds in such an app:

- Apple's APIs, e.g. `URL(string:)`: their frameworks keep their symbols, so these hooks work as in the Debug build.
- The app's own Swift structs and enums: without symbols, frooky finds none of their methods and warns that the app's module has no Swift symbols.
- Objective-C classes: the Objective-C runtime names their methods, so these hooks work as in the Debug build. This includes the `@objc` methods of a Swift class derived from `NSObject`, by the class's mangled name, e.g. `_TtC10MASTestApp12MastgSession`, for the calls through the Objective-C runtime.
- The public API of the embedded [`MastgSDK`](../MastgSDK/MastgSDK.swift) framework: it exports its symbols, so these hooks work as in the Debug build.

The examples in [`docs/examples/ios/swift/08_stripped_apps`](../../../../docs/examples/ios/swift/08_stripped_apps) show each of these, and a native hook by offset of the app's own Swift function `MastgLicense.isValid(_:)`, whose offset fits only one build (see the `update-native-offsets` skill).

The optimizer may inline the app's own functions into their callers, so the tests don't rely on them being called.
