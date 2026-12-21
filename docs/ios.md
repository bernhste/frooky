# frooky on iOS

What frooky can do on iOS depends less on the hook file than on how the app runs. This page explains the possible setups, what works in each, and what to expect on an iPhone without a jailbreak.

> [!NOTE]
> frooky is tested in the iOS Simulator and on an iPhone without a jailbreak, with Frida Gadget and `gum-graft` ([Tested Environments](./develop.md#tested-environments)). What this page says about the other setups follows from how Frida and iOS work, and isn't tested.

<!-- TOC -->

- [Which Setup Do I Need?](#which-setup-do-i-need)
- [What Works Where](#what-works-where)
- [Why an iPhone Without a Jailbreak Is Different](#why-an-iphone-without-a-jailbreak-is-different)
- [Limits Without a Jailbreak](#limits-without-a-jailbreak)
  - [Missing Events](#missing-events)
  - [Features That Work Differently](#features-that-work-differently)
  - [What Crashes the App](#what-crashes-the-app)
- [Setups in Detail](#setups-in-detail)
  - [Jailbroken iPhone](#jailbroken-iphone)
  - [iOS Simulator](#ios-simulator)
  - [Frida Gadget With `gum-graft`](#frida-gadget-with-gum-graft)
  - [Frida Gadget Only](#frida-gadget-only)
  - [Frida Gadget With a Debugger](#frida-gadget-with-a-debugger)
  - [Direct USB Without Frida Gadget](#direct-usb-without-frida-gadget)
- [Apps From the App Store and TestFlight](#apps-from-the-app-store-and-testflight)
- [Release Builds](#release-builds)
- [Timing](#timing)
  - [Apps That Wait for frooky](#apps-that-wait-for-frooky)

<!-- /TOC -->

## Which Setup Do I Need?

| You have                                     | Use                                                                                  | Connect with                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------- |
| A jailbroken iPhone                          | [`frida-server`](#jailbroken-iphone), with any app                                   | `frooky -U -f <bundle-id> hooks.yaml`        |
| A Mac, and the app's source or simulator app | [The iOS Simulator](#ios-simulator)                                                  | `frooky -f <bundle-id> hooks.yaml`           |
| An iPhone without a jailbreak                | [Frida Gadget with `gum-graft`](#frida-gadget-with-gum-graft)                        | `frooky -H <host:port> -n Gadget hooks.yaml` |
| Only an app from the App Store               | A jailbroken iPhone, or [repackage the app](#apps-from-the-app-store-and-testflight) |                                              |

A jailbroken iPhone has the fewest limits. The simulator comes next, as long as the app runs there.

## What Works Where

"Without a jailbreak" means an iPhone that runs the app with Frida Gadget and without a debugger.

| Symbol | Meaning                                                                                                                             |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| ✅     | Works                                                                                                                               |
| ⚠️     | Works with limits                                                                                                                   |
| ❌     | Doesn't work                                                                                                                        |
| 🔄     | Hooked by [swizzling](./under-the-hood/objc.md#swizzling) instead of changing the method's code                                     |
| 🔧     | Works through a workaround: `gum-graft` prepares the app, or [JavaScript replaces compiled C code](#features-that-work-differently) |

| Hooks                                | Jailbroken | Simulator |          Without a jailbreak, with `gum-graft`          | Without a jailbreak, no `gum-graft` |
| ------------------------------------ | :--------: | :-------: | :-----------------------------------------------------: | :---------------------------------: |
| Objective-C methods                  |     ✅     |    ✅     |                          🔄 ✅                          |                🔄 ✅                |
| Swift methods of the app             |     ✅     |    ✅     |                          🔧 ✅                          |                 ❌                  |
| Native functions of the app          |     ✅     |    ✅     |           🔧 ⚠️<br>At the start of a function           |                 ❌                  |
| Swift methods and C functions of iOS |     ✅     |    ✅     |   🔧 ⚠️<br>[Only calls from the app](#missing-events)   |                 ❌                  |
| Result of an `async` Swift method    |     ✅     |    ✅     | 🔧 ⚠️<br>[If the app's code awaits it](#missing-events) |                 ❌                  |

| Features                                                                  | Jailbroken |           Simulator            |        Without a jailbreak, with `gum-graft`         |         Without a jailbreak, no `gum-graft`          |
| ------------------------------------------------------------------------- | :--------: | :----------------------------: | :--------------------------------------------------: | :--------------------------------------------------: |
| Start the app with `-f`                                                   |     ✅     | ⚠️<br>[Not suspended](#timing) | ❌<br>[The app can wait](#apps-that-wait-for-frooky) | ❌<br>[The app can wait](#apps-that-wait-for-frooky) |
| `callerFilter`                                                            |     ✅     |               ✅               |                   🔧 ⚠️<br>Slower                    |                   🔧 ⚠️<br>Slower                    |
| `includeSubclasses`                                                       |     ✅     |               ✅               |                        🔧 ✅                         |                        🔧 ✅                         |
| `nativeStackTrace`                                                        |     ✅     |               ✅               |                          ✅                          |                          ✅                          |
| [Why the session ended](./startup-and-stability.md#why-the-session-ended) |     ✅     |               ✅               |           🔧 ⚠️<br>Only calls from the app           |                          ❌                          |
| [Crash reporter](./startup-and-stability.md#native-crash-reporter)        |     ✅     |               ✅               |                          ✅                          |                          ✅                          |

## Why an iPhone Without a Jailbreak Is Different

iOS only runs machine code that was signed before the app started. An app that creates or changes machine code while it runs is ended at once, whoever wrote the code and whichever compiler made it. Only a jailbreak or an attached debugger lifts this rule. The Simulator doesn't have it.

Frida normally hooks a function by changing its first instructions, which is exactly what is forbidden. These ways remain:

- **Objective-C methods** are found through a table that isn't code. frooky replaces the method's entry there ([Swizzling](./under-the-hood/objc.md#swizzling)), which works without any preparation of the app.
- **Swift methods and native functions** need [`gum-graft`](#frida-gadget-with-gum-graft). It adds the code that hooks need to the app's binaries before they are signed.
- **Functions of iOS itself** can't be prepared, as they belong to Apple's signed libraries. But the app's calls to them go through the app's own binaries, where `gum-graft` can redirect them.

## Limits Without a Jailbreak

This section is about Frida Gadget with `gum-graft`. The limits were measured on an iPhone, and the same hooks record everything in the Simulator.

### Missing Events

| What you hook                                                                                                                            | What happens                                                                               | Does frooky tell you?                               |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| A Swift method or C function of iOS, e.g. `CC_SHA256`                                                                                    | Only calls from the app's own binaries are recorded, not those from another library of iOS | ⚠️ With a warning if the app doesn't call it at all |
| An Objective-C method of iOS with a union, a vector, a C++ class or a [struct on the stack](./under-the-hood/objc.md#the-swizzle) (rare) | The hook isn't installed. Structs such as `CGRect` and `NSRange` work                      | ✅ Yes, with a warning                              |
| An `async` Swift method that is awaited by a library of iOS, or by a framework that wasn't prepared with `gum-graft`                     | Only the arguments are recorded, not the return value or a thrown error                    | ✅ Yes, with a warning at the first such call       |
| An `offset` inside a function                                                                                                            | The hook isn't installed. Use the offset of the function's start                           | ✅ Yes, with a warning                              |

The app's own binaries are its main binary and the frameworks embedded in it, if they were built with `gum-graft`. Calls that the app makes through an address from `dlsym()` aren't recorded either, nor are functions that the compiler copied into the app (`@inlinable` in Swift).

If none of the app's own binaries calls a function of iOS, its hook can't record anything, and frooky warns once per hook file:

```text
WARN  8 hooked functions of hooks.yaml can't record anything (libsqlite3.dylib!sqlite3_prepare_v2,
      libsqlite3.dylib!sqlite3_step, ...). No binary of the app that was prepared with gum-graft calls them
      directly, and without a jailbreak frooky can't see other calls. Hook the API that the app uses instead.
```

That doesn't mean that nobody calls the function. An app that stores its data with Core Data uses SQLite, but it's Core Data that calls it. So hook Core Data, or try the Simulator, which records the calls of all libraries. If the app loads a framework later that calls the function, the hook records these calls in spite of the warning.

### Features That Work Differently

Where frooky normally uses compiled C code, it needs a replacement here:

| Feature                                                                         | Without a jailbreak                                                                                                                                                           |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`callerFilter`](./filters-and-stack-traces.md#caller-filters)                  | Runs in JavaScript, which takes [longer per call](./under-the-hood/performance.md#caller-filter). Don't filter functions as frequent as `malloc`                              |
| [`includeSubclasses`](./objc-hook-declaration.md#subclasses-and-class-clusters) | Looks up the subclasses in JavaScript, with the same result                                                                                                                   |
| [Why the session ended](./startup-and-stability.md#why-the-session-ended)       | Runs in JavaScript. frooky reports an `exit()` or `kill()` that the app's own code calls, which is how apps usually react to Frida, but not one from a library of iOS         |
| [Removing a hook](./cli.md#watch-mode)                                          | Its events stop, but a Swift method or native function stays hooked until frooky ends, which slows its calls down. Restoring it could crash the app because of a bug in Frida |

### What Crashes the App

iOS ends the app without an error message if something creates machine code:

- **Your own scripts (`-l`):** `new CModule(...)` ends the app immediately. So do functions that compile C code themselves, such as `ObjC.choose()`, and code you write into memory, as soon as it runs. frooky can't prevent this. `NativeCallback`, `NativeFunction` and `Interceptor.attach()` work, the latter with the same [missing calls](#missing-events) as a hook.
- **A wrong Gadget setting:** Frida Gadget needs `"code_signing": "required"` in `FridaGadget.config`, see [Frida Gadget With `gum-graft`](#frida-gadget-with-gum-graft). Its default is `"optional"`, and frooky then can't know that it has to avoid creating code.

## Setups in Detail

### Jailbroken iPhone

`frida-server` runs on the iPhone, and frooky works with any installed app, also one from the App Store:

```bash
frooky -U -f com.example.app hooks.yaml
```

`-f` starts the app suspended and installs the hooks before its code runs. `-p`, `-n`, `-N` and `-F` attach to an app that already runs.

### iOS Simulator

On the Mac, the apps of the Simulator are normal processes, so no Gadget and no `-U` are needed:

```bash
frooky -f com.example.app hooks.yaml
```

Frida can't start an app suspended here: frooky starts it with `xcrun simctl launch` and attaches right away. Attach to a running app with `-N <bundle-id>` or `-p <pid>`. From a container or another computer, the app needs Frida Gadget (`-H <host:port> -n Gadget`), but no `gum-graft`.

### Frida Gadget With `gum-graft`

The best setup for an iPhone without a jailbreak. You need a Mac with Xcode, an Apple Development team, and the app as a `.app` folder: built from source, or from a decrypted IPA (`Payload/<App>.app`). Use the Frida version of frooky for Gadget and `gum-graft`: the header of `frooky` shows it as `Frida host`.

1. **Get Gadget and `gum-graft`** from [Frida's releases](https://github.com/frida/frida/releases): `frida-gadget-<version>-ios-universal.dylib.xz` and `gum-graft-<version>-macos-<arch>.xz`. Unpack both with `xz -d`, make `gum-graft` executable, and set the Gadget's install name:

   ```bash
   mv frida-gadget-*-ios-universal.dylib FridaGadget.dylib
   install_name_tool -id @rpath/FridaGadget.dylib FridaGadget.dylib
   ```

2. **Make the app load Gadget.** Built from source: link it, e.g. with `OTHER_LDFLAGS = -Wl,-needed_library,<path>/FridaGadget.dylib` in Xcode. A finished app needs a load command for `@rpath/FridaGadget.dylib` in its binary, added with a tool such as `insert_dylib`. Copy `FridaGadget.dylib` to `<App>.app/Frameworks/`.

3. **Run `gum-graft`** on the binary with the app's code and on each embedded framework you want to hook:

   ```bash
   gum-graft --ingest-function-starts --ingest-imports <App>.app/<App>
   gum-graft --ingest-function-starts --ingest-imports <App>.app/Frameworks/<Name>.framework/<Name>
   ```

   A debug build of Xcode 16 or later has the app's code in `<App>.app/<App>.debug.dylib`. For a dylib or framework, `gum-graft` doesn't update the segment count of its chained fixups, and iOS refuses to load it with `chained fixups, seg_count does not match number of segments`. frooky's build corrects the count afterwards, see `_fix_chained_fixups_seg_count()` in [`prepare_ios_build.py`](../tests/target-apps/ios/prepare_ios_build.py).

4. **Write `<App>.app/FridaGadget.config`.** With `"address": "127.0.0.1"`, the Gadget is only reachable over USB. Use `"address": "0.0.0.0"` to connect over Wi-Fi, where everyone in the network can connect to it and control the app:

   ```json
   {
     "interaction": { "type": "listen", "address": "127.0.0.1", "port": 27042, "on_load": "resume" },
     "code_signing": "required"
   }
   ```

5. **Sign** every dylib and framework first, then the app with its entitlements. A repackaged app also needs a provisioning profile of your team as `<App>.app/embedded.mobileprovision`:

   ```bash
   codesign -d --entitlements - --xml <App>.app > app.entitlements
   codesign --force --sign "Apple Development: <name>" --timestamp=none <App>.app/Frameworks/*
   codesign --force --sign "Apple Development: <name>" --timestamp=none --entitlements app.entitlements <App>.app
   ```

6. **Install and start the app**, e.g. with `xcrun devicectl device install app --device <UDID> <App>.app`, then attach:

   ```bash
   frooky -H <iphone-ip>:27042 -n Gadget hooks.yaml    # Wi-Fi, with "address": "0.0.0.0"
   frooky -H 127.0.0.1:27042 -n Gadget hooks.yaml      # USB, with the port relayed to the computer
   ```

   Over USB, relay the Gadget's port through `usbmuxd` to the computer first, e.g. with `iproxy 27042 27042` of libimobiledevice.

frooky's target apps are built this way from source by `scripts/target_apps.py build -p ios --sdk device --gum-graft`, and tested on an iPhone, see [Testing on iOS](./develop.md#testing-on-ios). Adding the load command to a finished app (step 2) isn't tested.

### Frida Gadget Only

Without `gum-graft`, only Objective-C hooks work. `"code_signing": "required"` is needed here too.

### Frida Gadget With a Debugger

While `lldb` or Xcode is attached, iOS allows new machine code, so nearly everything works as in the Simulator, with `"code_signing": "optional"`. Two differences remain: some functions of iOS still can't be changed, and the debugger sees a crash before frooky does. The app must be signed with the `get-task-allow` entitlement, as Xcode does for development builds.

The entitlement alone isn't enough: without an attached debugger, the same app has all [limits of this page](#limits-without-a-jailbreak).

### Direct USB Without Frida Gadget

On a Mac, `frooky -U` can also load the Gadget into a development build (`get-task-allow`) that doesn't contain it. Frida uses the iPhone's debug service for this and detaches from it right away. Only Objective-C hooks work then, as with [Frida Gadget only](#frida-gadget-only), because the app wasn't prepared with `gum-graft`.

Frida takes the Gadget from `~/.cache/frida/gadget-ios.dylib`. Sign it with the app's development team, and set `"code_signing": "required"` in `~/.cache/frida/gadget-ios.config`. This doesn't work from inside a Linux container.

## Apps From the App Store and TestFlight

On a jailbroken iPhone, these apps work as they are. On any other iPhone, neither frooky nor a debugger can attach to them. They must be repackaged:

1. Get a decrypted IPA of the app.
2. Embed Frida Gadget and run `gum-graft`, as [above](#frida-gadget-with-gum-graft).
3. Sign the app with your own Apple Development team.

The new signature changes the app's team ID, Keychain access groups and entitlements, so features that depend on them can fail, and the app can notice it.

## Release Builds

A release build contains no names of the app's own Swift methods, in every setup. These hooks still work, see [`08_stripped_apps`](./examples/ios/swift/08_stripped_apps):

- Objective-C methods, including Swift methods marked `@objc`
- the public API of Apple's and of embedded frameworks
- native hooks by `offset`

## Timing

- **`-f` in the Simulator** doesn't suspend the app, so its very first calls can be missed.
- **Frida Gadget** can't start apps, so frooky attaches after the startup and doesn't record it, unless the [app waits for frooky](#apps-that-wait-for-frooky).
- **The app can freeze, which is rare,** if frooky looks up the names for a stack trace (`-v`, `nativeStackTrace`) while the app loads a library. This is a [deadlock in Frida](./under-the-hood/native.md#known-deadlock-on-ios): restart the app.
- **Only one Gadget app per port** can run at a time (default `27042`). Close the other one first.
- **Objective-C and Swift hooks on frameworks that load later** are installed about 50 ms after the framework loaded. Calls before that, e.g. from its initializers, are missed. Native hooks are installed while it loads.
- **iOS has no `targetReady`**, and `installEarly` has no effect, see [Early Hooking on iOS](./startup-and-stability.md#early-hooking-on-ios).

### Apps That Wait for frooky

Gadget can hold the app before its own code runs, so that frooky records its whole startup. Set `on_load` to `wait` in the `FridaGadget.config` you embed:

```json
{
  "interaction": { "type": "listen", "address": "127.0.0.1", "port": 27042, "on_load": "wait" }
}
```

Open the app, which shows a blank screen, and connect with `-f re.frida.Gadget`:

```bash
frooky -H <host:port> -f re.frida.Gadget hooks.yaml
```

- **Not with `-n Gadget`:** the app then goes on as soon as frooky attaches, before the hooks are installed.
- **On an iPhone, keep `"code_signing": "required"`** in the file, see [What Crashes the App](#what-crashes-the-app).
- **On an iPhone, connect soon:** iOS ends an app that takes too long to start. The Simulator waits.

See [Apps That End Themselves](./startup-and-stability.md#apps-that-end-themselves) for what this shows of an app that ends itself while it starts.
