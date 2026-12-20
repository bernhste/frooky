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

![PyPI - Version](https://img.shields.io/pypi/v/frooky?color=fuchsia) [![Verify host](https://github.com/bernhste/frooky/actions/workflows/verify-host.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/verify-host.yml) [![Test Android](https://github.com/bernhste/frooky/actions/workflows/test-android.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/test-android.yml) [![Test host iOS](https://github.com/bernhste/frooky/actions/workflows/test-host-ios.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/test-host-ios.yml) [![Test agent iOS](https://github.com/bernhste/frooky/actions/workflows/test-agent-ios.yml/badge.svg)](https://github.com/bernhste/frooky/actions/workflows/test-agent-ios.yml)

frooky is a [Frida](https://www.frida.re/)-based dynamic analysis tool for Android and iOS apps. You declare in a YAML file what to hook, and get every call as a JSON event.

## What Is frooky?

- **Structured input and output:** hook files are YAML, checked against a [JSON schema](./docs/schema/frooky-config.schema.json), without code, and use the names of the platform's documentation, e.g. `byte[]` or `-setObject:forKey:`. Events are JSON with a [documented structure](./docs/output.md).
- **Automatic hook installation:** frooky finds the declared methods and functions, also with [wildcards](./docs/java-hook-declaration.md#class-wildcards) and in classes and libraries that load later, and installs the hooks. Types, decoders and filters are optional.
- **Decoding:** common classes, e.g. `Intent` or `NSDictionary`, are decoded to their contents. Flags and enums can be shown by their names.
- **Filters and stack traces:** [record only the calls](./docs/filters-and-stack-traces.md) from certain code or with certain values, and see where a call comes from.
- **Watch mode:** changes to hook files [apply while the app runs](./docs/cli.md#watch-mode).
- **Stability:** frooky leaves out stack traces where a stack walk can crash the app, and skips hooks that are known to break it.
- **Frida scripts:** [your own scripts](./docs/cli.md#custom-scripts) run together with the hook files, e.g. to bypass root detection or certificate pinning. Both are loaded before the app starts. With `-v`, frooky names the call that [ended the app](./docs/startup-and-stability.md#why-the-session-ended).
- **Tests:** frooky is tested inside running apps on an iPhone, the iOS Simulator and Android emulators, see [Tested Platforms](#tested-platforms).

For more on what frooky is and isn't, read the [Design Goals](./docs/design-goals.md).

## Structured Input / Output

You declare what to hook in a YAML hook file:

```yaml
metadata:
  name: Android Cipher doFinal Hook
  platform: Android

hookCollections:
  - javaClass: javax.crypto.Cipher
    settings:
      javaStackTrace: true
    hooks:
      - method: doFinal
        params:
          - ["byte[]", input, { maxLength: 20 }]
```

frooky writes every call to `output.ndjson`, one JSON event per line. One event, pretty-printed:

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
      "type": "byte[]",
      "name": "input",
      "value": "0xc409872cfbbf18ecc4f22edd77f02028fe6749c6..."
    }
  ],
  "returnValue": {
    "type": "byte[]",
    "value": "We ❤️ OWASP MAS 📱"
  },
  "stackTrace": {
    "javaStackTrace": [
      "javax.crypto.Cipher.doFinal (Cipher.java:2066)",
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:58)"
    ]
  }
}
```

Kickstart frooky by using [examples](./docs/examples/README.md), or read how [hook files](./docs/hook-files.md) and [events](./docs/output.md) are structured.

## Installation

frooky needs Python 3.12 or later, and a device that [Frida](https://frida.re/docs/installation/) can reach:

```bash
uv tool install frooky
# or
pip install frooky
```

To build it yourself, you need [uv](https://docs.astral.sh/uv/) and [Node.js](https://nodejs.org):

```bash
git clone https://github.com/bernhste/frooky.git
cd frooky
uv run scripts/compile_agent.py
uv run frooky -h
```

## Usage

Choose the device and the app as with Frida, and pass one or more hook files. [frooky for Frida Users](./docs/frida-users.md) shows how Frida's calls map to hook files.

```bash
# Start an app on a USB device or emulator, and also print the events (-e)
frooky -U -f org.owasp.mastestapp crypto.yaml -e

# Attach to a running app with several hook files, and apply changes to them while it runs (-w)
frooky -U -N org.owasp.mastestapp storage.yaml crypto.yaml -w

# Also load your own Frida script (-l), e.g. to bypass root detection
frooky -U -f org.owasp.mastestapp -l bypass.js crypto.yaml

# An iPhone without a jailbreak, through Frida Gadget in the app
frooky -H 192.0.2.10:27042 -n Gadget keychain.yaml
```

[frooky on Android](./docs/android.md) and [frooky on iOS](./docs/ios.md) describe the setups, e.g. how Frida Gadget gets into an app.

frooky records what an app does. A hook file can [set](./docs/set-values.md) an argument or a return value to a simple value, e.g. a number, a string or bytes, but that is not its main purpose: for anything beyond a fixed value, load [your own Frida script](./docs/cli.md#custom-scripts) with `-l`.

While frooky runs, press `s` for statistics of your hooks, `r` to reload the hook files and `e` to show or hide the events, see [While frooky Runs](./docs/cli.md#while-frooky-runs). [Command Line](./docs/cli.md) describes all options, e.g. `-m` and `--format json` for a short, readable output file.

## Supported Languages

frooky hooks 64-bit apps (`arm64`, `x86_64`) on Android and iOS:

| Language             | Platforms    | Hook collection                          | Documentation                                                                      |
| -------------------- | ------------ | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| **Java / Kotlin**    | Android      | `javaClass`                              | [Hooks](./docs/java-hook-declaration.md) · [Decoders](./docs/decoders-java.md)     |
| **Native (C / C++)** | Android, iOS | `module`                                 | [Hooks](./docs/native-hook-declaration.md) · [Decoders](./docs/decoders-native.md) |
| **Objective-C**      | iOS          | `objcClass`                              | [Hooks](./docs/objc-hook-declaration.md) · [Decoders](./docs/decoders-objc.md)     |
| **Swift (preview)**  | iOS          | `swiftClass`, `swiftStruct`, `swiftEnum` | [Hooks](./docs/swift-hook-declaration.md) · [Decoders](./docs/decoders-swift.md)   |

**Swift hooks are a preview**, as [`frida-swift-bridge`](https://github.com/frida/frida-swift-bridge) 4 is one. Some may not install or may record wrong values, and their format can change.

## Tested Platforms

frooky is tested on these targets:

| Target                         | OS                | Architecture      | Frida                          |
| ------------------------------ | ----------------- | ----------------- | ------------------------------ |
| **Android Emulator**, rooted   | Android 15 and 16 | `arm64`, `x86_64` | `frida-server`                 |
| **iOS Simulator**              | iOS 26 and 27     | `arm64`           | Frida Gadget                   |
| **iPhone** without a jailbreak | iOS 27            | `arm64`           | Frida Gadget, with `gum-graft` |

Other targets that [Frida supports](https://frida.re/docs/modes/), e.g. a jailbroken iPhone with `frida-server`, should work, but aren't tested. [Tested Environments](./docs/develop.md#tested-environments) has the exact versions.

**iPhones without a jailbreak** have [limits](./docs/ios.md#limits-without-a-jailbreak): some calls can't be recorded.

## More Information

The [documentation](./docs/README.md) lists all pages by topic, platform and language. The main pages:

- [frooky for Frida Users](./docs/frida-users.md): Frida's calls and their hook-file equivalents
- [Examples](./docs/examples/README.md): one hook file per feature, with the events it produces
- [Hook Files](./docs/hook-files.md): structure, parameters, return values and all settings
- [frooky on Android](./docs/android.md) and [frooky on iOS](./docs/ios.md): setups and limits
- [Filters and Stack Traces](./docs/filters-and-stack-traces.md): record only certain calls, and where they come from
- [Startup and Stability](./docs/startup-and-stability.md): early hooking, performance, crashes
- [Output Format](./docs/output.md): the fields of each event
- [Security](./docs/security.md): what frooky trusts, and what it doesn't
- [Design Goals](./docs/design-goals.md) and [Under the Hood](./docs/under-the-hood/README.md): what frooky is intended to be, and how it works internally
- [Development](./docs/develop.md): build and test frooky
