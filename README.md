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

frooky is a [Frida](https://www.frida.re/)-based dynamic analysis tool for Android and iOS apps. You bring a Frida target and declare in a YAML file what to hook. frooky takes care of the rest and records every call as JSON.

## Features of frooky

- **Structured input and output:** hook files are YAML without code, checked against a [JSON schema](./docs/schema/frooky-config.schema.json). Methods and types are written as in the platform's documentation, e.g. `byte[]` or `-setObject:forKey:`, so you can copy them. Events are JSON with a [documented structure](./docs/output.md).
- **Automatic hook installation:** frooky finds and hooks the declared methods and functions, also with [wildcards](./docs/java-hook-declaration.md#class-wildcards) and in classes and libraries that load later. With [`--watch`](./docs/cli.md#watch-mode), changes to a hook file apply while the app runs.
- **Simple or detailed hooks:** a method name alone, e.g. `- doFinal`, is a complete hook. For exact data, e.g. in a vulnerability scanner, [declare more](./docs/design-goals.md#simple-by-default-detailed-when-needed): overloads, parameters, decoders and filters.
- **Decoding:** common types and classes, e.g. `Intent` or `NSDictionary`, are decoded to their contents. frooky looks up what it can by itself, e.g. the parameters and flags of [common C functions](./docs/known-functions.md) or the path of a file descriptor. Other flags and enums can be [shown by their names](./docs/decoders.md#constant-and-bitmask-decode-named-constants).
- **Filters:** record only the calls you are interested in, [by their caller](./docs/filters-and-stack-traces.md#caller-filters) or [the values of their arguments](./docs/filters-and-stack-traces.md#argument-filters), without the noise of the platform's own calls.
- **Changing app behavior:** a hook file can [set an argument or a return value](./docs/set-values.md) to a fixed value. For more, e.g. bypassing root detection or certificate pinning, [your own Frida scripts](./docs/cli.md#custom-scripts) run together with the hook files.
- **Fast:** frooky is [optimized for performance](./docs/performance.md), so the app stays responsive. It uses [caches](./docs/under-the-hood/README.md#caching) extensively, works asynchronously where possible and uses native code to drop filtered calls early.
- **Stable and tested:** frooky [avoids what is known to crash apps](./docs/startup-and-stability.md), and `-v` shows [which call ended the app](./docs/startup-and-stability.md#why-the-session-ended) if it ends itself. The tests run inside apps on [Android and iOS](#tested-platforms).

For what frooky is meant for, and what not, read the [Design Goals](./docs/design-goals.md).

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
git clone https://github.com/frooky-org/frooky.git
cd frooky
uv run scripts/compile_agent.py
uv run frooky -h
```

[Development](./docs/develop.md) describes the development setup, the tests and the scripts.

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
- [Skill for AI agents](./skills/README.md): rules for hook files that are readable, quiet and fast, for you and for a coding agent
- [frooky on Android](./docs/android.md) and [frooky on iOS](./docs/ios.md): setups and limits
- [Filters and Stack Traces](./docs/filters-and-stack-traces.md): record only certain calls, and where they come from
- [Startup and Stability](./docs/startup-and-stability.md): early hooking, performance, crashes
- [Output Format](./docs/output.md): the fields of each event
- [Security](./docs/security.md): what frooky trusts, and what it doesn't
- [Design Goals](./docs/design-goals.md) and [Under the Hood](./docs/under-the-hood/README.md): what frooky is intended to be, and how it works internally
- [Development](./docs/develop.md): build and test frooky

## Thanks

frooky would not exist without:

- [Redguard](https://www.redguard.ch/en/), where the idea started at a [hackathon in 2023](https://www.redguard.ch/blog/2023/10/25/laufzeitanalyse-einer-mobile-app-in-paris/), and which has supported the development since then.
- [OWASP Mobile Application Security (MAS)](https://mas.owasp.org/), which picked up the idea for the demos of the MASTG, and supports frooky with development and technical reviews.
