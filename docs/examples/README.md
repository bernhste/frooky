# Hook File Examples

Each folder shows one topic, for Android Java hooks in [`android/java/`](./android/java/) and for Android native hooks in [`android/native/`](./android/native/). The examples hook the target apps in [`tests/target-apps/android`](../../tests/target-apps/android), and each file documents the events it produces in its `# Expected` comments. The host unit tests check that every example is a valid hook file, and [`tests/host/integration/android/test_examples.py`](../../tests/host/integration/android/test_examples.py) checks that `api_examples.yaml` and the `01`–`08` examples resolve against the target apps without missing hooks. Core hook features, decoders, platform APIs, and early-hooking timing are tested directly in the self-contained agent and integration suites.

To run an example, install the target app and press "Start" in it once frooky reports `Hooks ready`: in the status bar at the bottom of the terminal, or as a log line when the output isn't a terminal, e.g. piped to a file.

```sh
uv run scripts/target_apps.py build -p android value-passing-java
uv run scripts/devices.py install value-passing-java
frooky -U -f value_passing_java.frooky.target.app docs/examples/android/java/01_basic_hooking/01_hook_by_name.yaml -e
```

Java (Android):

| Topic                        | Examples                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Basic hooking                | By name, select overloads, constructors and static methods, custom class loaders (`classLoader`), method and class wildcards, inherited methods, the syntax of Frida |
| Parameters and return values | Named parameters, output parameters (`direction`), return values, exceptions                                                                                         |
| Decoders                     | Java types, Android types (Intent, Bundle, ...), custom decoders (`decoder`, `hex`, `constant`, `bitmask`), decoder resolution, crypto types                         |
| Decoder settings             | `maxItems`, `maxLength`, `maxDepth`, `argFilter`, `slice`, `byteFormat`                                                                                              |
| Hook settings                | Java stack trace, `callerFilter`                                                                                                                                     |
| Settings precedence          | Default, file, hook collection, hook, parameter/return value                                                                                                         |
| Multiple hooks               | Several hooks on one method                                                                                                                                          |
| Early hooking                | Spawn (`-f`) vs. attach                                                                                                                                              |

Native:

| Topic                        | Examples                                                                                                                                                                                                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Basic hooking                | By symbol, by offset, symbol and module wildcards                                                                                                                                                                                                                                            |
| Parameters and return values | Values and pointers, output parameters (`direction`), return values                                                                                                                                                                                                                          |
| Decoders                     | Strings, UTF-16 and buffers (`slice`, `decoder: utf16`, `decoder: string`), pointers and arrays (`decoder: nullTerminatedArray`), file descriptors (`decoder: fd`), constants, bitmasks and hex (`decoder: constant`, `decoder: bitmask`, `decoder: hex`), `errno`, own type names (`types`) |
| Decoder settings             | `maxItems`, `maxLength`, `argFilter`, `byteFormat`                                                                                                                                                                                                                                           |
| Hook settings                | Native and Java stack traces, `callerFilter`, low-level functions such as `open`                                                                                                                                                                                                             |
| Settings precedence          | Default, file, hook collection, hook, parameter/return value                                                                                                                                                                                                                                 |
| Multiple hooks               | Several hooks on one function                                                                                                                                                                                                                                                                |
| Early hooking                | Spawn (`-f`) vs. attach, calls and stack traces while a library loads, code before `targetReady` (`installEarly`)                                                                                                                                                                            |
| Custom scripts               | Load your own Frida script with `-l` (crash report)                                                                                                                                                                                                                                          |

The folders are numbered in reading order: `01_basic_hooking`, `02_parameters_and_return_values`, `03_decoders`, `04_decoder_settings`, `05_hook_settings`, `06_settings_precedence`, `07_multiple_hooks`, `08_early_hooking` and `09_custom_scripts`.

To put load on frooky, use [`benchmark_load.py --stress`](../develop.md#benchmark_loadpy) instead of an example.

`api_examples.yaml` in each kind folder (`android/java/`, `android/native/`) hooks real Android and library APIs, such as `javax.crypto.Cipher` or libc's `read`. Use them as a starting point for your own hook files. `test_examples.py` runs them against the target apps, as these APIs differ between Android versions.

## iOS

[`ios/objc/`](./ios/objc/) holds the Objective-C examples, [`ios/swift/`](./ios/swift/) the Swift ones, and [`ios/native/`](./ios/native/) the native ones, in the same numbered topics as Android. They hook the iOS target app in [`tests/target-apps/ios/value-passing`](../../tests/target-apps/ios/value-passing), whose README lists what each method gets. `api_examples.yaml` in `ios/objc/`, `ios/swift/` and `ios/native/` hooks Foundation, LocalAuthentication, CryptoKit and CommonCrypto APIs. [`tests/host/integration/ios/test_examples.py`](../../tests/host/integration/ios/test_examples.py) checks that the `api_examples.yaml` files and the `01`–`07` topic examples resolve without missing hooks, while the agent tests cover their runtime behavior directly.

To run an example on a Mac, install the app in the booted iOS Simulator and leave out `-U`, as the simulator's apps are processes of the Mac (`-f` launches the app via `simctl` and attaches immediately, so the earliest startup calls are missed; for Frida Gadget targets, launch the app first and attach with `-H <host:port> -n Gadget`, see [frooky on iOS](../ios.md)):

```sh
cd tests/target-apps/ios && make build install TARGET_APP=value-passing && cd -
frooky -f value_passing.frooky.target.app docs/examples/ios/objc/01_basic_hooking/01_hook_by_name.yaml -e
```

Objective-C:

| Topic                        | Examples                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------- |
| Basic hooking                | By selector, instance and class methods (`-`, `+`), selector and class wildcards |
| Parameters and return values | Named parameters, output parameters (`NSError **`), return values                |
| Decoders                     | Foundation types, custom decoders (`hex`, `base64`, `bitmask`), structs          |
| Decoder settings             | `maxItems`, `maxLength`, `maxDepth`, `argFilter`, `byteFormat`                   |
| Hook settings                | Native stack trace, `callerFilter`                                               |
| Settings precedence          | Default, file, hook collection, hook, parameter/return value                     |
| Multiple hooks               | Several hooks on one method                                                      |

Swift (preview):

| Topic                        | Examples                                                                                                                                                                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Basic hooking                | By name, select overloads by argument labels, classes (instance, class, final, init), enums, method and type wildcards, mangled symbols, nested types                                                                              |
| Parameters and return values | Named parameters, return values, `inout` parameters, thrown errors, `async` methods                                                                                                                                                |
| Decoders                     | Standard library types (collections, structs, enums), Foundation, Objective-C and generic types, custom decoders (`string`, `hex`, `base64`, `constant`, `bitmask`), Optionals, tuples, closures, generic parameters, existentials |
| Decoder settings             | `maxItems`, `maxLength`, `maxDepth`, `argFilter`, `byteFormat`                                                                                                                                                                     |
| Hook settings                | Native stack trace, `callerFilter`                                                                                                                                                                                                 |
| Settings precedence          | Default, file, hook collection, hook, parameter/return value                                                                                                                                                                       |
| Multiple hooks               | Several hooks on one method                                                                                                                                                                                                        |

Swift hooks are a preview, as they build on the preview of `frida-swift-bridge` 4. The host unit tests check that every example is a valid hook file. See [Objective-C Hook Declaration](../objc-hook-declaration.md) and [Swift Hook Declaration](../swift-hook-declaration.md).
