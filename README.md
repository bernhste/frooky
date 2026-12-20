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

`frooky` is a [Frida](https://www.frida.re/)-based dynamic analysis tool for Android and iOS (beta) apps that simplifies function hooking and runtime data decoding. Instead of writing custom Frida scripts, you define hooks in structured YAML files and receive structured NDJSON events.

- Structured YAML input for hook declarations
- Structured NDJSON output for easy event processing
- Argument and return value decoding across platform and native types
- Support for method overloads, wildcards, and stack trace capture
- Filtering by argument values (`argFilter`) or callers (`callerFilter`)
- Live reload (`-w`) to update hooks while the app keeps running

## Structured Input / Output

You declare what to hook in a YAML hook file (see [documented examples](./docs/examples/README.md), [Parameter Declaration](./docs/parameter-declaration.md), [Return Type Declaration](./docs/return-type-declaration.md), and [Decoders](./docs/decoders.md)):

```yaml
metadata:
  name: Android Cipher doFinal Hook
  platform: Android

hookCollections:
  - javaClass: javax.crypto.Cipher
    settings:
      javaStackTrace: true
    hooks:
      - [doFinal, { byteFormat: string }]
```

`frooky` writes captured calls to `output.json` as NDJSON (one JSON event per line, or one readable JSON array with `--format json`; see [Output Format](./docs/output.md)). A single event, pretty-printed:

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
      "value": ".5}....!(.L;(...KY.ly.Pd.`2.uT.....x.C?."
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

## Installation

Requirements:

- Python 3.12 or later on the host

Install the `frooky` CLI via `uv` or `pip`:

```bash
uv tool install frooky
# or
pip install frooky
```

Build it yourself (requires [uv](https://docs.astral.sh/uv/) and Node.js):

```bash
git clone https://github.com/bernhste/frooky.git
cd frooky
uv sync
uv run scripts/compile_agent.py
uv run frooky -h
```

## Usage

`frooky` uses the same CLI arguments as Frida. All you have to do is provide the hook file. A few examples:

```bash
# Spawn an app and write events to output.json
frooky -U -f org.owasp.mastestapp cipher_dofinal.yaml

# Attach by app name, print events to the terminal (-e), and watch hook files for changes (-w)
frooky -U -n org.owasp.mastestapp resilience.yaml -e -w

# Attach to the frontmost app, merge multiple hook files, and load an extra Frida script (-l)
frooky -U -F storage.yaml crypto.yaml -l unpin.js

# Write only the essential fields of each event (-m) as a readable JSON array (--format json), e.g. for a demo or a report
frooky -U -f org.owasp.mastestapp cipher_dofinal.yaml -m --format json

# Hook an app in the booted iOS Simulator on macOS (leave out -U; launches via simctl and attaches)
frooky -f org.owasp.mastestapp keychain.yaml -e
```

See `frooky -h` for all CLI options.

## Supported Platforms

`frooky` works with any 64-bit (`arm64` or `x86_64`) [Frida](https://www.frida.re/) target on **Android** and **iOS (beta)** (via `frida-server`, `frida-gadget`, debuggable apps, or the local iOS Simulator on macOS):

| Language / Runtime | Platform            | Documentation                                                                                |
| ------------------ | ------------------- | -------------------------------------------------------------------------------------------- |
| Java / Kotlin      | Android             | [Hook Declaration](./docs/java-hook-declaration.md), [Decoders](./docs/decoders-java.md)     |
| Native (C / C++)   | Android, iOS (beta) | [Hook Declaration](./docs/native-hook-declaration.md), [Decoders](./docs/decoders-native.md) |
| Objective-C        | iOS (beta)          | [Hook Declaration](./docs/objc-hook-declaration.md), [Decoders](./docs/decoders-objc.md)     |
| Swift              | iOS (beta)          | [Hook Declaration](./docs/swift-hook-declaration.md), [Decoders](./docs/decoders-swift.md)   |

> [!WARNING]
> **iOS support is in beta.** It is not fully tested yet and should be considered a feature preview (Swift hooks are built against the [`frida-swift-bridge`](https://github.com/frida/frida-swift-bridge) v4 preview, `4.0.0-preview.1`). Expect hooks that don't install, missing or wrong events, and changes to the Objective-C and Swift hook formats. Feedback and bug reports are welcome.

For details on tested OS versions and environments, see [Tested Environments](./docs/develop.md#tested-environments).

## More Information

- [Hook File Examples](./docs/examples/README.md)
- [Understanding Output Format](./docs/output.md)
- [Parameter Declaration](./docs/parameter-declaration.md), [Return Type Declaration](./docs/return-type-declaration.md), and [Decoders](./docs/decoders.md)
- [Additional Features](./docs/additional-features.md) (watch mode, stack traces, caller filters, early hooking, custom scripts)
- [frooky on iOS](./docs/ios.md) (beta: setups, and the limits of an iPhone without a jailbreak)
- [Security](./docs/security.md)
- [Development / Local Testing](./docs/develop.md)
- [Under the Hood: How frooky Works Internally](./docs/under-the-hood/README.md)
