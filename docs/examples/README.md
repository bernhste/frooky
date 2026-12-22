# Hook File Examples

Each folder shows one topic, and each file one feature, with the events it produces in its `# Expected` comments.

| Hooks            | Examples                               | Target app                                                                                                                |
| ---------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Java (Android)   | [`android/java/`](./android/java/)     | [`value-passing-java`](../../tests/target-apps/android/value-passing-java/)                                               |
| Native (Android) | [`android/native/`](./android/native/) | [`value-passing-native`](../../tests/target-apps/android/value-passing-native/)                                           |
| Objective-C      | [`ios/objc/`](./ios/objc/)             | [`value-passing`](../../tests/target-apps/ios/value-passing/)                                                             |
| Swift (preview)  | [`ios/swift/`](./ios/swift/)           | `value-passing`, and [`value-passing-release`](../../tests/target-apps/ios/value-passing-release/) for `08_stripped_apps` |
| Native (iOS)     | [`ios/native/`](./ios/native/)         | `value-passing`                                                                                                           |

**To start your own hook file, take `api_examples.yaml`** of a folder. It hooks real APIs, such as `javax.crypto.Cipher`, libc's `read` or `CryptoKit`, and works with any app that uses them.

## Topics

| Folder                            | Java | Native (Android) | Objective-C | Native (iOS) | Swift | Shows                                                                                                     |
| --------------------------------- | :--: | :--------------: | :---------: | :----------: | :---: | --------------------------------------------------------------------------------------------------------- |
| `01_basic_hooking`                |  ✅  |        ✅        |     ✅      |      ✅      |  ✅   | Hooks by name, symbol, offset or pattern, overloads, constructors, inherited and nested types             |
| `02_parameters_and_return_values` |  ✅  |        ✅        |     ✅      |      ✅      |  ✅   | Named and output parameters (`direction`), return values, exceptions, `async` methods                     |
| `03_decoders`                     |  ✅  |        ✅        |     ✅      |      ❌      |  ✅   | What frooky decodes on its own, and custom decoders (`decoder`), `errno`, `types`                         |
| `04_decoder_settings`             |  ✅  |        ✅        |     ✅      |      ✅      |  ✅   | `maxItems`, `maxLength`, `maxDepth`, `argFilter`, `slice`, `byteFormat`                                   |
| `05_hook_settings`                |  ✅  |        ✅        |     ✅      |      ✅      |  ✅   | Stack traces, `callerFilter`, low-level functions such as `open`                                          |
| `06_settings_precedence`          |  ✅  |        ✅        |     ✅      |      ❌      |  ✅   | Settings of a file, hook collection, hook, parameter and return value                                     |
| `07_multiple_hooks`               |  ✅  |        ✅        |     ✅      |      ❌      |  ✅   | Several hooks on one method or function                                                                   |
| `08_early_hooking`                |  ✅  |        ✅        |     ❌      |      ❌      |  ❌   | Spawn (`-f`) vs. attach, hooks while a library loads, `installEarly`                                      |
| `08_stripped_apps`                |  ❌  |        ❌        |     ❌      |      ❌      |  ✅   | What still works in a release build: Apple's APIs, `@objc` methods, offsets                               |
| `09_custom_scripts`               |  ❌  |        ✅        |     ✅      |      ❌      |  ❌   | Your own Frida script with `-l`: a crash report, a return value the script changes                        |
| `10_set_values`                   |  ✅  |        ✅        |     ✅      |      ❌      |  ❌   | [`set`](../set-values.md): give the app another value than the caller passed, also bytes and text         |
| `11_metadata`                     |  ✅  |        ❌        |     ❌      |      ❌      |  ❌   | [`metadata`](../hook-files.md#metadata) of a hook file, and what the output says about several hook files |

## Running an Example

The examples and the target apps are in this repository, so clone it first, see [Installation](../../README.md#installation). Start frooky, and press "Start" in the target app once the status bar shows `# Hooks`, see [While frooky Runs](../cli.md#while-frooky-runs).

**Android**, with a device or emulator that runs `frida-server`:

```bash
uv run scripts/target_apps.py build -p android value-passing-java
uv run scripts/devices.py install value-passing-java
frooky -U -f value_passing_java.frooky.target.app docs/examples/android/java/01_basic_hooking/01_hook_by_name.yaml -e
```

**iOS Simulator**, on a Mac:

```bash
uv run scripts/target_apps.py build -p ios value-passing
uv run scripts/devices.py install --platform ios value-passing
frooky -f value_passing.frooky.target.app docs/examples/ios/objc/01_basic_hooking/01_hook_by_name.yaml -e
```

For an iPhone or Frida Gadget, see [frooky on iOS](../ios.md).

## How the Examples Are Tested

The host unit tests check that every example is a valid hook file. The integration tests for [Android](../../tests/host/integration/android/test_examples.py) and [iOS](../../tests/host/integration/ios/test_examples.py) check that the hooks of `api_examples.yaml` and the topics are found in the target apps. What the hooks record is tested by the agent tests.
