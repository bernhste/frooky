# frooky

```text
   ___    ____                                Frooky v0.11.1
  / __\  / _  |    _     _    _  _   _   _
 / _\   | (_) |  / _ \ / _ \ | / /  | | | |   Frida host:   v17.32.1
/ /     / / | | | (_) | (_) ||  <   | |_| |   Frida device: v17.32.1
\/     /_/  |_|  \___/ \___/ |_|\_\  \__, |   Frida agent:  v17.32.1
                                     |___/
                                              Device:  iPhone 18
  .------.      .-------.      .------.       Target:  org.owasp.mastestapp (spawned)
  | YAML |----->| FRIDA |----->| JSON |       Output:  output.ndjson
  '------'      '-------'      '------'       Runtime: QuickJS
```

![PyPI - Version](https://img.shields.io/pypi/v/frooky?color=fuchsia) [![Verify host](https://github.com/frooky-org/frooky/actions/workflows/verify-host.yml/badge.svg)](https://github.com/frooky-org/frooky/actions/workflows/verify-host.yml) [![Test Android](https://github.com/frooky-org/frooky/actions/workflows/test-android.yml/badge.svg)](https://github.com/frooky-org/frooky/actions/workflows/test-android.yml) [![Test host iOS](https://github.com/frooky-org/frooky/actions/workflows/test-host-ios.yml/badge.svg)](https://github.com/frooky-org/frooky/actions/workflows/test-host-ios.yml) [![Test agent iOS](https://github.com/frooky-org/frooky/actions/workflows/test-agent-ios.yml/badge.svg)](https://github.com/frooky-org/frooky/actions/workflows/test-agent-ios.yml)

frooky is a [Frida](https://www.frida.re/)-based dynamic analysis tool for Android and iOS apps. You bring a Frida target and declare in a YAML file what to hook. frooky takes care of the rest and records every call as JSON. [Use it](./docs/design-goals.md#use-cases) during a penetration test, for automated dynamic application security testing (DAST), or during development to see what an app really does.

## Features

- **Hooks without code:** a method name alone, e.g. `- doFinal`, is a complete hook. For exact data, [declare more](./docs/design-goals.md#simple-by-default-detailed-when-needed): overloads, parameters, decoders.
- **Automatic installation:** frooky finds and hooks what you declare, also with [wildcards](./docs/java-hook-declaration.md#class-wildcards) and in classes and libraries that load later. With [`--watch`](./docs/cli.md#watch-mode), changes to a hook file apply while the app runs.
- **Decoding:** common types and classes, e.g. `Intent` or `NSDictionary`, are decoded to their contents. frooky knows the parameters and flags of [common C functions](./docs/known-functions.md), and can show other flags and enums [by their names](./docs/decoders.md#constant-and-bitmask-decode-named-constants).
- **Filters:** record only the calls you are interested in, [by their caller](./docs/filters-and-stack-traces.md#caller-filters) or [by their arguments](./docs/filters-and-stack-traces.md#argument-filters), without the noise of the platform's own calls.
- **Changing app behavior:** a hook file can [set an argument or a return value](./docs/set-values.md) to a fixed value. For more, [your own Frida scripts](./docs/cli.md#custom-scripts) run together with the hook files.
- **Stable and tested:** frooky [avoids what is known to crash apps](./docs/startup-and-stability.md), and `-v` shows [which call ended the app](./docs/startup-and-stability.md#why-the-session-ended) if it ends itself. The tests run inside apps on [Android and iOS](#supported-platforms).

For what frooky is meant for, and what not, read the [Design Goals](./docs/design-goals.md).

## Structured Input / Output

You declare what to hook in a YAML hook file. Methods and types are written as in the platform's documentation, e.g. `byte[]` or `-setObject:forKey:`, so you can copy them:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    settings:
      javaStackTrace: true
    hooks:
      - method: doFinal
        params:
          - ["byte[]", input, { maxLength: 20 }]
```

frooky writes every call to `output.ndjson`, one JSON event per line. One event with only the essential fields ([`-m`](./docs/output.md#minimal-output)), pretty-printed:

```json
{
  "javaClass": "javax.crypto.Cipher",
  "method": "doFinal",
  "argsIn": [{ "name": "input", "value": "0xc409872cfbbf18ecc4f22edd77f02028fe6749c6..." }],
  "returnValue": { "value": "We ❤️ OWASP MAS 📱" },
  "stackTrace": {
    "javaStackTrace": [
      "javax.crypto.Cipher.doFinal (Cipher.java:2066)",
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:58)"
    ]
  }
}
```

Kickstart frooky by using [examples](./docs/examples/README.md), or read how [hook files](./docs/hook-files.md) and [events](./docs/output.md) are structured. Hook files are checked against a [JSON schema](./docs/schema/frooky-config.schema.json).

## Installation

frooky needs Python 3.12 or later, and a device that [Frida](https://frida.re/docs/installation/) can reach:

```bash
uv tool install frooky
# or
pip install frooky
```

To build frooky from its source, see [Development](./docs/develop.md#setup).

## Usage

Choose the device and the app as with Frida, and pass one or more hook files:

```bash
# Start an app on a USB device or emulator, and also print the events (-e)
frooky -U -f org.owasp.mastestapp crypto.yaml -e

# An iPhone without a jailbreak, through Frida Gadget in the app
frooky -H 192.0.2.10:27042 -n Gadget keychain.yaml
```

[Command Line](./docs/cli.md) describes all options, [frooky for Frida Users](./docs/frida-users.md) how Frida's calls map to hook files, and [frooky on Android](./docs/android.md) and [frooky on iOS](./docs/ios.md) the setups, e.g. how Frida Gadget gets into an app.

## Supported Platforms

frooky hooks 64-bit apps on Android and iOS, and is tested on these targets:

| Platform    | Tested with                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Android** | Emulator, rooted: Android 15 and 16, `arm64` and `x86_64`                                                                                 |
| **iOS**     | Simulator: iOS 26 and 27, `arm64`<br>iPhone without a jailbreak: iOS 27, `arm64`, with [limits](./docs/ios.md#limits-without-a-jailbreak) |

Other targets that [Frida supports](https://frida.re/docs/modes/), e.g. a jailbroken iPhone with `frida-server`, should work, but aren't tested. [Tested Environments](./docs/develop.md#tested-environments) has the exact versions.

| Language             | Platforms    | Hook collection                          | Documentation                                                                      |
| -------------------- | ------------ | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| **Java / Kotlin**    | Android      | `javaClass`                              | [Hooks](./docs/java-hook-declaration.md) · [Decoders](./docs/decoders-java.md)     |
| **Native (C / C++)** | Android, iOS | `module`                                 | [Hooks](./docs/native-hook-declaration.md) · [Decoders](./docs/decoders-native.md) |
| **Objective-C**      | iOS          | `objcClass`                              | [Hooks](./docs/objc-hook-declaration.md) · [Decoders](./docs/decoders-objc.md)     |
| **Swift** ¹          | iOS          | `swiftClass`, `swiftStruct`, `swiftEnum` | [Hooks](./docs/swift-hook-declaration.md) · [Decoders](./docs/decoders-swift.md)   |

<sub>¹ Swift hooks are a preview, as [`frida-swift-bridge`](https://github.com/frida/frida-swift-bridge) 4 is one. Some may not install or may record wrong values, they can be slow and their format may change in future updates.</sub>

## More Information

The [documentation](./docs/README.md) lists all pages by topic, platform and language, and [Under the Hood](./docs/under-the-hood/README.md) describes how frooky works internally. The [skill for AI agents](./skills/README.md) has rules for hook files that are readable, quiet and fast, for you and for a coding agent.

## Thanks

frooky would not exist without:

- [Redguard](https://www.redguard.ch/en/), where the idea started at a [hackathon in 2023](https://www.redguard.ch/blog/2023/10/25/laufzeitanalyse-einer-mobile-app-in-paris/), and which has supported the development since then.
- [OWASP Mobile Application Security (MAS)](https://mas.owasp.org/), which picked up the idea for the demos of the MASTG, and supports frooky with development and technical reviews.
