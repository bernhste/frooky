# Frooky

```txt
   ___    ____
  / __\  / _  |    _     _    _  _   _   _
 / _\   | (_) |  / _ \ / _ \ | / /  | | | |
/ /     / / | | | (_) | (_) ||  <   | |_| |
\/     /_/  |_|  \___/ \___/ |_|\_\  \__, |
                                     |___/
```

![PyPI - Version](https://img.shields.io/pypi/v/frooky?color=fuchsia) [![Verify host](https://github.com/bernhste/frooky/actions/workflows/verify-host.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/verify-host.yml) [![Test host Android](https://github.com/bernhste/frooky/actions/workflows/test-host-android.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/test-host-android.yml) [![Test agent Android](https://github.com/bernhste/frooky/actions/workflows/test-agent-android.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/test-agent-android.yml) [![Test host iOS (beta)](https://github.com/bernhste/frooky/actions/workflows/test-host-ios.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/test-host-ios.yml) [![Test agent iOS (beta)](https://github.com/bernhste/frooky/actions/workflows/test-agent-ios.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/test-agent-ios.yml)

`frooky` is a [Frida](https://www.frida.re/)-based dynamic analysis tool for Android and iOS (beta) apps with the purpose of simplifying function hooking and runtime data decoding.

- Hook Java/Kotlin methods and native C/C++ functions on Android
- Hook Objective-C and Swift methods and native functions on iOS (beta, see below)
- Structured YAML input for hook declarations
- Structured NDJSON output for easy event processing
- Support for method overloads and stack trace capture
- Argument capture with various data types
- Return value capture with various data types
- Filter hooks by argument values or stack trace patterns

## Installation

Requirements:

- Python 3.12 or later on the host
- [Frida](https://github.com/frida/frida/releases) target such as
  - `frida-server` on a device
  - `frida-gadget` ebedded into the app
  - directly injected into the debuggable app
- A 64-bit app process (`arm64` or `x86_64`)

frooky is tested on:

| Platform                                                   | Version                           | Frida mode                                            |
| ---------------------------------------------------------- | --------------------------------- | ----------------------------------------------------- |
| Android emulator (`google_apis`, arm64 and x86_64)         | Android 12 to 16 (API 31 to 36)   | `frida-server` (rooted)                               |
| Android emulator on GitHub Actions (`google_apis`, x86_64) | Android 15 and 16 (API 35 and 36) | `frida-server` (rooted)                               |
| iOS Simulator on GitHub Actions (`macos-15`, arm64), beta  | iOS 26.2, Xcode 26.3              | Local (no Gadget)                                     |
| iOS Simulator (iPhone 18) on a Mac, beta                   | iOS 27.2, Xcode 27.2              | Local (no Gadget), and Gadget (from the devcontainer) |
| iPhone SE (2nd generation), not jailbroken, beta           | iOS 27.2, Xcode 27.2              | Frida Gadget, grafted with `gum-graft`                |

Android 17 isn't supported yet: with Frida 17.31.1, a debuggable app crashes once a hooked Java method runs, and when Frida spawns it (see [Blocked Functions](./docs/additional-features.md#blocked-functions)).

> [!WARNING]
> **iOS support is in beta.** It is not fully tested yet and should be considered as feature preview (Swift hooks are built against the [`frida-swift-bridge`](https://github.com/frida/frida-swift-bridge) v4 preview, `4.0.0-preview.1`). Expect hooks that don't install, missing or wrong events, and changes to the Objective-C and Swift hook formats. Feedback and bug reports are welcome.

Install the `frooky` CLI tool via uv or pip:

```bash
uv tool install frooky
# or
pip install frooky
```

## Usage

Create a hook file (e.g., `hooks.yaml`) with the functions and/or methods you want to hook.

Read all about the [Structure of a Hook File](#structure-of-a-hook-file) or use the [documented examples](./docs/examples/README.md) as a quick starting point.

After you created the desired hook file, run `frooky`:

```bash
# Attach by app name and show the events on the terminal
frooky -U -n org.owasp.mastestapp resilience.yaml -e

# Attach to the frontmost application and load an additional script
frooky -U -F webview.yaml -l disable-flutter-tls.js

# Spawn and load multiple hook files (hooks are merged) and show very verbose output
frooky -U -f org.owasp.mastestapp storage.yaml crypto.yaml -vv

# Spawn and load multiple hook files using globs (hooks are merged) and use V8 JavaScript engine
frooky -U -f org.owasp.mastestapp hooks_platform_*.yaml --runtime v8

# Watch the hook files and apply changes while the app keeps running
frooky -U -f org.owasp.mastestapp biometry.yaml -w
```

See `frooky -h` for all options.

On a Mac, frooky also hooks apps in the booted iOS Simulator (beta). Leave out `-U`: the simulator's apps run as processes of the Mac and need no frida-server. Frida can't spawn them, so `-f` launches the app with `xcrun simctl launch` and attaches once it runs; hooks miss what the app does while it starts.

```bash
frooky -f org.owasp.mastestapp keychain.yaml -e
```

## Structure of a Hook File

frooky uses _hook files_, which are structured YAML files including declarations of methods or functions to be hooked.

```yaml
schemaVersion: 1                  # Optional. Version of the hook-file format, default 1

metadata:                         # Optional and informational; may contain fields of your own
  name: <name>                    # Name of the hook file
  platform: Android               # Target platform: Android or iOS
  description: <description>      # Description of what the hooks capture
  category: <category>            # Category of the hook file
  author: <author>                # Your name or organization
  version: <version>              # Version number of the hook file (e.g., 1)

hookSettings: { ... }             # Optional. Default hook settings for all hook declarations
decoderSettings: { ... }          # Optional. Default decoder settings for all parameters and return values

hookCollections:                  # Hook collections, each for one Java class, Objective-C class, Swift type or native module
  - <hook_declaration>
```

## Hook Declaration

Depending on the platform, the `<hook_declaration>` may look different. Please read the linked platform-specific documentation for more information.

At the moment, frooky supports these types of hooks:

| Hook Type        | Platform          | Description                                          | Documentation                                                   |
| ---------------- | ----------------- | ---------------------------------------------------- | --------------------------------------------------------------- |
| Java hook        | Android           | Hook for Java/Kotlin methods                         | [Java Hook Declaration](./docs/java-hook-declaration.md)        |
| Native hook      | Android, iOS beta | Hook for native functions (C/C++)                    | [Native Hook Declaration](./docs/native-hook-declaration.md)    |
| Objective-C hook | iOS beta          | Hook for Objective-C methods                         | [Objective-C Hook Declaration](./docs/objc-hook-declaration.md) |
| Swift hook       | iOS beta          | Hook for methods of Swift classes, structs and enums | [Swift Hook Declaration](./docs/swift-hook-declaration.md)      |

A collection of a kind the device's platform doesn't have, e.g. an Objective-C hook on Android, is skipped with a warning.

## Parameter- and Return-Type Declaration

frooky can decode data passed to functions or methods via arguments, including their return values.

Depending on the value types, this can be simple or more complex. frooky tries to decode arguments and return values by itself if possible. But in some cases, e.g. when the value is simply a native pointer, it is necessary to provide information about the types used. Before writing a hook declaration, it is therefore recommended to read the following documentation:

- [Parameter Declaration](docs/parameter-declaration.md)
- [Return Type Declaration](docs/return-type-declaration.md)
- [Decoders](docs/decoders.md)
  - [Decoders for Android Java Hooks](docs/decoders-java.md)
  - [Decoders for Native Hooks](docs/decoders-native.md)
  - [Decoders for Objective-C Hooks (iOS, beta)](docs/decoders-objc.md)
  - [Decoders for Swift Hooks (iOS, beta)](docs/decoders-swift.md)

## Example

We'll use the OWASP MAS [MASTG-DEMO-0106](https://mas.owasp.org/MASTG/demos/android/MASVS-RESILIENCE/MASTG-DEMO-0106/MASTG-DEMO-0106/) app to demonstrate hooking a cryptographic en-/decryption method.

First you need to create a hook file, e.g., `cipher_dofinal.yaml`:

```yaml
metadata:
  name: Android Cipher doFinal Hook
  platform: Android
  description: Captures the plaintext/ciphertext passed to Cipher#doFinal during en-/decryption decoded as string.
  category: CRYPTO
  author: frooky dev team
  version: 1

hookCollections:
  - javaClass: javax.crypto.Cipher
    hookSettings:
      javaStackTrace: true
    hooks:
      - [doFinal, { decoder: string }]
```

Then run `frooky` with the hook file against your target app:

```bash
frooky -U -f org.owasp.mastestapp cipher_dofinal.yaml
```

Events are written to the output file as NDJSON, one JSON event object per line (see [Understanding Output Format](./docs/output.md) for the full schema). A single event, pretty-printed:

```json
{
    "id": "0a6c400a-a7fe-44ab-8842-d1e4a67e0487",
    "timestamp": "2026-09-16T06:20:33.163Z",
    "type": "hook-java",
    "javaClass": "javax.crypto.Cipher",
    "method": "doFinal",
    "methodType": "instance",
    "hashCode": "c437358",
    "argsIn": [
        {
            "type": "[B",
            "value": ".5}....!(.L;(...KY.ly.Pd.`2.uT.....x.C?."
        }
    ],
    "argsOut": [],
    "returnValue": {
        "type": "[B",
        "value": "We ❤️ OWASP MAS 📱"
    },
    "stackTrace": {
      "javaStackTrace": [
        "javax.crypto.Cipher.doFinal (Cipher.java:2066)",
        "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:58)",
        "org.owasp.mastestapp.MainActivityKt.MainScreen$lambda$12$lambda$11 (MainActivity.kt:101)",
        "org.owasp.mastestapp.MainActivityKt.$r8$lambda$Pm6AsbKBmypP53K-UABM21E_Xxk (MainActivity.kt:-1)",
        "org.owasp.mastestapp.MainActivityKt$$ExternalSyntheticLambda3.run (D8$$SyntheticClass:0)"
      ],
      "nativeStackTrace": []
    }
}
```

## More Information

Please refer to the following documentation for more information about various topics:

- [Understanding Output Format](./docs/output.md)
- [Additional Features](./docs/additional-features.md)
- [Security](./docs/security.md)
- [Development / Local Testing](./docs/develop.md)
- [Under the Hood: How frooky Works Internally](./docs/under-the-hood/README.md)
