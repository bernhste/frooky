# frooky on Android

frooky reaches an Android app through `frida-server` on a rooted device or emulator, or through Frida Gadget in the app. This page explains both setups and what differs between them.

<!-- TOC -->

- [Which Setup Do I Need?](#which-setup-do-i-need)
- [Rooted Device or Emulator](#rooted-device-or-emulator)
- [Frida Gadget in the App](#frida-gadget-in-the-app)
- [Requirements](#requirements)

<!-- /TOC -->

## Which Setup Do I Need?

| You have                        | Use                                                 | Connect with                        |
| ------------------------------- | --------------------------------------------------- | ----------------------------------- |
| A rooted device, or an emulator | [`frida-server`](#rooted-device-or-emulator)        | `frooky -U -f <package> hooks.yaml` |
| A device without root           | [Frida Gadget in the app](#frida-gadget-in-the-app) | `frooky -U -n Gadget hooks.yaml`    |

Hook files are the same in both setups.

## Rooted Device or Emulator

`frida-server` runs on the device as root, see [Frida's Android documentation](https://frida.re/docs/android/). frooky then works with any installed app:

```bash
frooky -U -f com.example.app hooks.yaml        # start the app, and record its startup
frooky -U -N com.example.app hooks.yaml        # attach to the running app
```

`-f` starts the app suspended and installs the hooks before its code runs, see [Early Hooking](./startup-and-stability.md#early-hooking). With several devices, choose one with `-D <serial>`, e.g. `-D emulator-5554`.

frooky is tested this way, on the emulators of [Supported Platforms](../README.md#supported-platforms).

## Frida Gadget in the App

Without root, `frida-server` can't run, and frooky reports `need Gadget to attach on jailed Android`. The app must load Frida Gadget itself:

1. Add `libfrida-gadget.so` of each ABI (`arm64-v8a`, `x86_64`) to the APK, see [Frida's Gadget documentation](https://frida.re/docs/gadget/).
2. Load it before the code you want to record, e.g. with `System.loadLibrary("frida-gadget")`.
3. Sign and install the APK.

Start the app on the device, then attach:

```bash
frooky -U -n Gadget hooks.yaml
```

Frida reaches the Gadget through adb, so `-U` and `-D <serial>` work as with `frida-server`. The differences:

- **The startup isn't recorded:** with `"on_load": "resume"` in Gadget's config file (`libfrida-gadget.config.so`), the app starts without waiting, and frooky attaches afterwards. Hooks of classes and libraries that load later are still installed when they load.
- **An app that waits:** with `"on_load": "wait"`, or without the config file, Gadget holds the app until frooky connects with `-f re.frida.Gadget`, as in [Apps That Wait for frooky](./ios.md#apps-that-wait-for-frooky). frooky then records the startup too.
- **Repackaging changes the signature:** an app that checks its signature, or features that depend on it, can fail.

The Gadget build of frooky's target app (`scripts/target_apps.py build -p android --gadget`) loads Gadget from a `ContentProvider`, before the app's own code. With it, both ways were checked on an Android 16 emulator without `frida-server`: attaching with `-n Gadget`, and recording `MainActivity.onCreate` with `-f re.frida.Gadget` and `"on_load": "wait"`. The integration tests don't cover this setup.

## Requirements

- **64-bit apps:** frooky hooks `arm64` and `x86_64` processes. The agent refuses to start in a 32-bit process.
- **Frida versions:** `frida-server` or Frida Gadget should have the version of the Frida that frooky uses. The header of `frooky` shows both as `Frida host` and `Frida device`.
