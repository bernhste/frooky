# Additional Features

How to work with a running frooky, the settings that apply to every hook (stack traces, caller filters, early hooking), and the runtime options.

<!-- TOC -->

- [Interacting with frooky](#interacting-with-frooky)
  - [Watch Mode (`-w` / `--watch`)](#watch-mode--w----watch)
  - [Interactive Manual Reload (`r` / `R` Key)](#interactive-manual-reload-r--r-key)
  - [Hook Statistics (`s` / `S` Key)](#hook-statistics-s--s-key)
  - [Show or Hide Events (`e` / `E` Key)](#show-or-hide-events-e--e-key)
- [Settings Precedence](#settings-precedence)
  - [All Settings](#all-settings)
- [Multiple Hooks on the Same Method or Function](#multiple-hooks-on-the-same-method-or-function)
- [Stack Traces](#stack-traces)
  - [General Settings](#general-settings)
  - [Skipped Stack Traces](#skipped-stack-traces)
  - [Java vs. Native Stack Traces](#java-vs-native-stack-traces)
- [Caller Filters](#caller-filters)
  - [Java Hooks](#java-hooks)
  - [Native, Objective-C and Swift Hooks](#native-objective-c-and-swift-hooks)
  - [Performance](#performance)
  - [Pitfalls](#pitfalls)
- [Early Hooking](#early-hooking)
  - [Spawn vs. Attach](#spawn-vs-attach)
  - [Reaching iOS Apps (Beta)](#reaching-ios-apps-beta)
  - [`targetReady`](#targetready)
  - [`installEarly: true`](#installearly-true)
- [Dangerous Low-Level and High-Frequency Hooks](#dangerous-low-level-and-high-frequency-hooks)
  - [Blocked Functions](#blocked-functions)
- [Custom User Scripts](#custom-user-scripts)
  - [Script Types](#script-types)
    - [1. Java Bridge Scripts](#1-java-bridge-scripts)
    - [2. Native Frida Scripts](#2-native-frida-scripts)
    - [3. Objective-C and Swift Bridge Scripts (iOS, beta)](#3-objective-c-and-swift-bridge-scripts-ios-beta)
    - [4. Hybrid Scripts](#4-hybrid-scripts)
- [JavaScript Runtime: QuickJS vs. V8](#javascript-runtime-quickjs-vs-v8)
- [Native Crash Reporter](#native-crash-reporter)
- [Why the Session Ended](#why-the-session-ended)

<!-- /TOC -->

## Interacting with frooky

When writing or testing hook definitions, restarting the app or re-running frooky repeatedly slows down analysis. While frooky runs, it can reload the hook files, either when they change (watch mode) or when you press a key. Other keys show the state of the hooks and turn printing the events on or off.

### Watch Mode (`-w` / `--watch`)

Run frooky with `-w` (or `--watch`) to have it monitor hook YAML files on disk:

```bash
frooky -U -f com.example.app -w hooks.yaml
```

Whenever a hook file is modified and saved, frooky computes an incremental diff between the currently installed hooks and the updated configuration:

- **Unchanged hooks** continue running without interruption.
- **Removed hooks** are detached cleanly from the target process.
- **New or modified hooks** are parsed, validated, and installed immediately.

If a syntax error or schema violation is introduced in the hook file, frooky displays the validation error in the terminal while keeping all previously valid hooks active.

### Interactive Manual Reload (`r` / `R` Key)

While frooky is running in the terminal, pressing `r` or `R` triggers an immediate reload:

- Re-reads and applies the current hook YAML files.
- **Retries hooks that were not found:** Any hooks whose method or symbol wasn't found (for instance, because it was misspelled) are retried immediately. Hooks that wait for their class or native library keep waiting.

### Hook Statistics (`s` / `S` Key)

While frooky is running in the terminal, pressing `s` or `S` prints one row per hooked method or function, and one per hook declaration that is waiting for its class or module or not found: its state, how many overloads it hooks (Java hooks only, `-` for native hooks), how many events these recorded so far, how many calls their `callerFilter` or `argFilter`s dropped, how much time went into decoding the values of the recorded events, and the target. Below a waiting target is what it waits for. The states are explained in [Hook Initialization](./under-the-hood/README.md#hook-initialization) in Under the Hood. The decode time is summed from millisecond timestamps, so it is only accurate over many events. A hook with many filtered calls and few events still costs time on every call, see [Caller Filters](#caller-filters).

A declaration with a [class](./java-hook-declaration.md#class-wildcards), [method](./java-hook-declaration.md#method-wildcards), [symbol](./native-hook-declaration.md#symbol-wildcards) or [module](./native-hook-declaration.md#module-wildcards) wildcard gets one row per method or function it matched, with `via` and the pattern below the target; only the method or symbol pattern if the class or module is the same. A target too long for the terminal wraps, with its further lines indented. A function or overload that another declaration hooks too, in the same or another hook file, gets an `also hooked` line for each of them, e.g. `also hooked via SSL_*`, `also hooked in other.yaml` or `also hooked: 2 of 3 overloads via com.example.*.b*`. Each declaration records its own event per call, so these calls show up more than once in the output. `also hooked as libc.so!memmove` is the same function under another name, e.g. `memcpy` and `memmove` in some libcs.

```text
Hook statistics
                                         Decoding
                                             time
State      Overloads  Events  Filtered      (sum)  Target                                       File
hooked             3      41         0       3 ms  javax.crypto.Cipher.init                     hooks.yaml
hooked             -      12         0       0 ms  libc.so!inet_pton                            hooks.yaml
                                                     via inet_*
                                                     also hooked in other.yaml
hooked             -   1,234    56,789      2.3 s  libc.so!open                                 hooks.yaml
hooked             -       7         0       4 ms  libssl3.so!SSL_write                         hooks.yaml
                                                     via libssl*.so!SSL_write
hooked             2       5         0       1 ms  org.owasp.net.HttpClient.send                hooks.yaml
                                                     via org.owasp.*.HttpClient.send*
hooked             1       2         0       0 ms  org.owasp.net.HttpClient.sendAsync           hooks.yaml
                                                     via org.owasp.*.HttpClient.send*
waiting            -       -         -          -  com.example.Plugin.run                       hooks.yaml
                                                     waits for Java class 'com.example.Plugin'
not found          -       -         -          -  libc.so!nope                                 hooks.yaml
```

### Show or Hide Events (`e` / `E` Key)

While frooky is running in the terminal, pressing `e` or `E` turns printing the captured events to the terminal on or off, as `-e`/`--print-events` does at startup. Events are written to the output file either way.

## Settings Precedence

`settings` are defaults. They configure how calls are recorded, e.g. [stack traces](#stack-traces) and [caller filters](#caller-filters), and how values are decoded, e.g. [`byteFormat` and `maxLength`](./decoders.md#decoder-settings). They can be set at multiple levels of a hook file, from farthest to closest:

1. **Defaults**: the hard-coded values in the tables below and in [Decoders](./decoders.md#decoder-settings)
2. **File**: the top-level `settings`, apply to every hook in the file
3. **Hook collection**: the `javaClass`/`module` entry in `hookCollections`, applies to every hook in it
4. **Hook**: the `method`/`symbol`/`offset` entry, applies to that hook only
5. **Parameter or return value**: applies to that value only. It can override the limits `maxDepth`, `maxItems` and `maxLength`

Each level only needs to set the fields it wants to override; anything it leaves out falls through to the next level out. The closest level always wins for the fields it sets.

Some settings only apply to some kinds of hooks, e.g. `javaStackTrace` and `nativeStackTrace`. A file with several kinds can set them all: on a hook they don't apply to, they have no effect.

A parameter or return value also has settings of its own, which only make sense for a single value, e.g. `decoder` or `slice`. Its `decoder` wins over `byteFormat`.

A setting frooky doesn't know, e.g. a misspelled `callerFilters`, or one with an invalid value is an error, not a default: frooky rejects the hook file before connecting to the device (or keeps the previous version on a reload), naming the invalid field. Only `metadata` may contain custom fields of your own.

The same goes for a key that is set twice in one block, e.g. because the `-` of the second hook is missing. frooky names the line:

```yaml
hooks:
  - symbol: open
    symbol: close   # error: `- symbol: close` is a second hook
```

**Example:**

```yaml
settings:
  javaStackTrace: true
  maxStackFrames: 1
  maxLength: 10

hookCollections:
  - javaClass: org.owasp.mastestapp.MastgTest
    settings:
      maxStackFrames: 2
      maxLength: 15
    hooks:
      - method: receiveString
        settings:
          maxStackFrames: 3
          maxLength: 20
        params:
          - [java.lang.String, arg, { maxLength: 25 }]
        returns: { maxLength: 30 }
```

For `receiveString`, the event has 3 Java stack frames: the hook's `maxStackFrames` wins, and `javaStackTrace: true` still comes from the file. The argument is decoded up to 25 characters (parameter level), the return value up to 30 (return value level).

The examples in [`examples/android/java/06_settings_precedence/`](./examples/android/java/06_settings_precedence/) and [`examples/android/native/06_settings_precedence/`](./examples/android/native/06_settings_precedence/) add one level per file and document the resulting event. They hook the target apps in `tests/target-apps/android`.

### All Settings

`settings` has the same names and meaning everywhere, but not every setting makes sense everywhere: an argument has no caller, and a `slice` needs the parameters of one function. frooky rejects a setting in a place where it can't work, and says where it belongs.

| Setting                                                             | What it does                                              | File, collection, hook | Parameter | Return value |
| ------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------- | --------- | ------------ |
| **The call**                                                        |                                                           |                        |           |              |
| [`callerFilter`](#caller-filters)                                   | Only record the calls of this caller                      | ✅                     | –         | –            |
| [`javaStackTrace`](#general-settings)                               | Record the Java stack of the call                         | ✅                     | –         | –            |
| [`nativeStackTrace`](#general-settings)                             | Record the native stack of the call                       | ✅                     | –         | –            |
| [`maxStackFrames`](#general-settings)                               | How many frames of a stack to record                      | ✅                     | –         | –            |
| [`installEarly`](#installearly-true)                                | Install the hook before the app's own code runs           | ✅                     | –         | –            |
| **How much to show**                                                |                                                           |                        |           |              |
| [`maxLength`](./decoders.md#decoder-settings)                       | Characters of a text, or bytes of a buffer                | ✅                     | ✅        | ✅           |
| [`maxItems`](./decoders.md#decoder-settings)                        | Elements of a list                                        | ✅                     | ✅        | ✅           |
| [`maxDepth`](./decoders.md#decoder-settings)                        | Levels of nested objects                                  | ✅                     | ✅        | ✅           |
| [`byteFormat`](./decoders.md#decoder-settings)                      | Show buffers as text or hex                               | ✅                     | `decoder` | `decoder`    |
| **One value**                                                       |                                                           |                        |           |              |
| [`decoder`](./decoders.md#decoder-override-the-default-decoder)     | How to decode the value                                   | –                      | ✅        | ✅           |
| [`direction`](./decoders.md#direction-declare-the-time-of-decoding) | Decode it when the function is called, or when it returns | –                      | ✅        | –            |
| [`slice`](./decoders.md#slice-decode-only-the-part-with-the-data)   | Which part of it holds the data                           | –                      | ✅        | –            |
| [`argFilter`](./decoders.md#decoder-settings)                       | Only record the calls with this value                     | –                      | ✅        | –            |
| [`errno`](./decoders-native.md#errno)                               | Add why a call failed                                     | –                      | –         | Native hooks |

## Multiple Hooks on the Same Method or Function

A Java method or native function can be hooked more than once, e.g. by two hook files that both hook `javax.crypto.Cipher.init`, or by two declarations in one file with different parameters, filters or settings. Every hook records its own event on each call, decoded with its own `params`, `returns` and `settings`. Java and native hooks behave the same:

- The hooked method or function still runs once per call. Only the number of events changes.
- Each hook applies its own filters. If one hook's `argFilter` or `callerFilter` doesn't match, the other hooks still record the call.
- Removing a hook, e.g. by deleting it from a hook file while frooky runs with `--watch`, stops only that hook's events. The method or function is restored once no hook is left on it.
- A declaration that is repeated identically in the same hook file is only hooked once.
- The events of all hooks on one call carry the same [`hashCode`](./output.md): of the Java instance, or of the native function's address.
- Two native symbols can be the same function, e.g. `memcpy` and `memmove` in some libcs. Hooking both records each call twice, and frooky warns: `libc.so!memmove is the same function as libc.so!memcpy`.

**Example:** record every `Cipher.init` call, and additionally decode `opmode` of the `init(int, Key)` overload with the `constant` decoder:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - init
      - method: init
        params:
          - [int, opmode, { decoder: constant }]
          - [java.security.Key, key]
```

A call to `init(int, Key)` produces two events: one from the first hook with the raw `opmode` (e.g. `1`), and one from the second hook with the constant name (e.g. `"ENCRYPT_MODE"`). Calls to other `init` overloads produce one event.

See [`examples/android/java/07_multiple_hooks/`](./examples/android/java/07_multiple_hooks/), [`examples/android/native/07_multiple_hooks/`](./examples/android/native/07_multiple_hooks/), [`examples/ios/objc/07_multiple_hooks/`](./examples/ios/objc/07_multiple_hooks/) and [`examples/ios/swift/07_multiple_hooks/`](./examples/ios/swift/07_multiple_hooks/) for full examples.

## Stack Traces

Capturing stack traces provides visibility into the execution path leading up to a hooked method or function. They are [settings](#settings-precedence) of a file, a hook collection or a hook.

### General Settings

These `settings` control stack traces and which callers a hook records, independent of argument/return value decoding:

| Setting            | Type      | Default | Description                                                                                                                                                                                                                                                                                                                                                        |
| ------------------ | --------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxStackFrames`   | `number`  | `5`     | A whole number, at least `0`. Limits the number of frames captured per event, separately for the native and the Java stack trace. It doesn't limit the caller filters.                                                                                                                                                                                             |
| `nativeStackTrace` | `boolean` | `false` | Whether to capture native (C/C++) stack frames. Native, Objective-C and Swift (iOS, beta) hooks only: Java hooks have no native context, so it has no effect on them.                                                                                                                                                                                              |
| `javaStackTrace`   | `boolean` | `false` | Whether to capture the Java stack frames that led to the call. Android only (for a native hook, the Java frames that led to the native call, if called from Java); no effect on iOS.                                                                                                                                                                               |
| `callerFilter`     | `object`  | `null`  | Only records a call if its caller matches a condition, e.g. `{ startsWith: com.myapp. }` or `{ equals: libapp.so }`, or doesn't match it, e.g. `{ not: { equals: libapp.so } }`. Java hooks compare the methods on the Java stack; native, Objective-C and Swift (iOS, beta) hooks compare the module of the direct caller. See [Caller Filters](#caller-filters). |
| `installEarly`     | `boolean` | `false` | Whether Android native hooks are installed before [`targetReady`](#targetready) instead of waiting for it, so they record what runs before it, e.g. the libraries an app's component factory loads. No effect on Java hooks and on iOS.                                                                                                                            |

In the output events, captured stack traces appear in the `stackTrace` object with separate arrays for `javaStackTrace` and `nativeStackTrace` (see [Output Format](./output.md)):

```json
"stackTrace": {
  "javaStackTrace": [
    "org.owasp.mastestapp.MastgTest.receiveString (MastgTest.kt:-1)",
    "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:98)"
  ]
}
```

Stack traces are disabled by default (`nativeStackTrace: false`, `javaStackTrace: false`) because capturing them introduces runtime overhead and unwinding can cause instability on low-level functions.

### Skipped Stack Traces

Some calls happen where walking the stack can crash or hang the app. frooky detects these per call and leaves out the frames it can't capture safely. If requested frames are missing, the `stackTrace` object has a `skipped` field with the reason:

| `skipped`      | When                                                                                                                | Frames captured                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `signal-stack` | The call runs in a signal handler, on its small alternate signal stack.                                             | none                                                                  |
| `linker-busy`  | Android only: another thread is loading or unloading a library (`dlopen()`/`dlclose()`), e.g. while the app starts. | approximate native frames; Java frames from shortly after start-up on |
| `low-stack`    | Less than 64KB are left on the thread's stack. Native, Objective-C and Swift (iOS, beta) hooks only.                | none                                                                  |
| `before-ready` | Android only: the call happens before [`targetReady`](#targetready), while a spawned app starts.                    | native hooks: native frames only; Java hooks: everything              |

At `linker-busy`, the `skipped` field is only set if the Java frames are missing. The native frames are approximate and can include addresses that aren't return addresses. Calls from a library's constructor, inside `dlopen()` on their own thread, get full stack traces. See [Native Hooks: Stack Traces](./under-the-hood/native.md#stack-traces) for how frooky detects these calls and why a stack walk in them is unsafe.

```json
"stackTrace": {
  "skipped": "signal-stack"
}
```

A Java hook or a [swizzled](./under-the-hood/objc.md#swizzling) Objective-C hook (iOS, beta) with a `callerFilter` drops a call whose stack can't be walked, as the filter can't be checked, e.g. at `linker-busy` right after start-up on Android or on `signal-stack`/`low-stack`. Before `targetReady` (`before-ready`), a Java hook's filter is checked as usual. Native, Swift and Interceptor Objective-C hooks check the direct caller's return address without a stack walk, in every call.

### Java vs. Native Stack Traces

frooky distinguishes between Java frames and native C/C++ frames:

- **`javaStackTrace` (Java / Kotlin):**
  - Captures frames from the Android runtime (ART), innermost (the hooked method) first.
  - Frame format: `<class>.<method> (<file>:<line>)`, for example:
    `org.owasp.mastestapp.MastgTest.receiveString (MastgTest.kt:-1)`
  - **Java hooks:** Captures the Java caller hierarchy that called the hooked method.
  - **Native hooks:** If the native function was invoked from Java via JNI, captures the Java frames that led to the native call. If the native function was called from a native thread without Java on its stack, `javaStackTrace` is omitted (or `[]` with `--keep-empty-fields`).

- **`nativeStackTrace` (C / C++ Native Context):**
  - Captures the C/C++ return addresses of the call, resolved to their module and symbol.
  - Frame format: `<symbol>+<offset> (<module>:<address>)`, for example:
    `Java_org_owasp_mastestapp_MastgTest_receiveStringsJNI+0x42 (libreceiveString.so:0x763e4c3a33b4)`
  - **Native hooks:** Starts with the direct caller of the hooked function (the hooked function itself is at the hook point and not in the backtrace).
  - **Java hooks:** `nativeStackTrace` is omitted (or `[]` with `--keep-empty-fields`).

- **Independent Limits:**
  - `maxStackFrames` applies to `javaStackTrace` and `nativeStackTrace` independently. If both are enabled and `maxStackFrames: 2`, the event contains up to 2 Java frames and up to 2 native frames (4 frames total).

See [`examples/android/java/05_hook_settings/01_java_stack_trace.yaml`](./examples/android/java/05_hook_settings/01_java_stack_trace.yaml) and [`examples/android/native/05_hook_settings/01_native_and_java_stack_traces.yaml`](./examples/android/native/05_hook_settings/01_native_and_java_stack_traces.yaml) for complete examples.

## Caller Filters

Widely used methods and functions (such as `SharedPreferences`, crypto APIs, or libc's `fopen` and `strstr`) generate a lot of noise, because the framework, system libraries and third-party SDKs call them constantly. `callerFilter` records a call only if it comes from code you are interested in, usually the app's own packages or native libraries. It is one of the `settings` and has one condition on the name of the caller, with the same syntax as an [`argFilter`](./decoders.md#argfilter-capture-only-matching-values):

| Condition                               | Matches                                                                                                    |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `{ equals: libapp.so }`                 | The whole name                                                                                             |
| `{ startsWith: com.myapp. }`            | A name that starts with this text                                                                          |
| `{ contains: crypto }`                  | A name that contains this text                                                                             |
| `{ matches: '^lib(app\|crypto)\.so$' }` | A JavaScript regular expression, anywhere in the name unless it uses `^` and `$`. Use it for several names |

All of them are case-sensitive. `not` around a condition records exactly the calls the condition wouldn't, e.g. `{ not: { equals: libc.so } }`. `null`, the default, is no filter, e.g. on a hook that should not inherit the filter of its collection. An invalid regular expression, e.g. `org.owasp.**`, skips its hooks with a warning.

What the condition is compared with depends on the hook:

| Hook                                                                   | Matches                                 | Searches                                               | Cost per call                                                                   |
| ---------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Java                                                                   | Java methods as `<class>.<method>`      | Any Java frame on the stack (except the hooked method) | A walk of the Java stack up to the first match                                  |
| Native, Objective-C (Interceptor, iOS beta), Swift (iOS beta)          | Module names, e.g. `libapp.so`, `MyApp` | The direct caller's return address only                | Address comparisons (in native C code for Native and Objective-C when eligible) |
| Objective-C ([swizzled](./under-the-hood/objc.md#swizzling), iOS beta) | Module names, e.g. `MyApp`              | The direct caller only                                 | A native stack walk inside the swizzled callback                                |

A call that doesn't match is dropped before its values are decoded and before any stack trace is built. `callerFilter` doesn't need `nativeStackTrace` or `javaStackTrace`; those only decide what the recorded event contains.

As Java hooks compare Java methods and all others compare modules, set the filter on the collections of a hook file that has both.

### Java Hooks

For a Java hook, `callerFilter` searches the Java stack of the call for a matching method:

- Each Java frame is compared as `<class>.<method>`, e.g. `org.owasp.mastestapp.MastgTest.mastgTest`, without file and line. `startsWith` with a package selects an app's or SDK's code, `equals` with a method selects single call sites.
- A nested class can be written with `.` or `$`, and a constructor as `$init`, which stack traces call `<init>`. In a regular expression too, `$` before a name is the one of a nested class, not the end of the text.
- The whole Java stack is searched, not only the direct caller, and `maxStackFrames` doesn't limit it. A call the app makes through a library (e.g. the app → OkHttp → Conscrypt → `Cipher.init`) is recorded, because the app's method is further down the stack.
- With `not`, no method on the stack may match. `{ not: { startsWith: com.sdk. } }` drops the calls an SDK causes. `{ not: { startsWith: android. } }` drops nearly all calls, as the framework is at the bottom of most stacks.
- The hooked method itself, on top of the stack, isn't searched.
- It walks the Java stack in every call, which costs as much as `javaStackTrace: true`. In the calls in which the Java frames are left out, see [Skipped Stack Traces](#skipped-stack-traces), it can't be checked, and these calls are dropped.

| Condition                                                                     | Matches callers in               |
| ----------------------------------------------------------------------------- | -------------------------------- |
| `{ startsWith: org.owasp.mastestapp. }`                                       | The package and its subpackages  |
| `{ startsWith: org.owasp.mastestapp.MastgTest. }`                             | The class and its nested classes |
| `{ equals: org.owasp.mastestapp.VulnerableActivity.onActivityResult }`        | One method                       |
| `{ equals: org.owasp.mastestapp.PluginClassLoader.$init }`                    | The constructors                 |
| `{ startsWith: androidx.security.crypto.EncryptedSharedPreferences.Editor. }` | A nested class                   |
| `{ matches: '^(com\.myapp\|com\.sdk)\.' }`                                    | One of two packages              |
| `{ matches: '^(?!(android\|androidx\|java\|kotlin)\.)' }`                     | Any code outside these packages  |

**Example:** record the `trackEvent` calls that go through an SDK:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
settings:
  callerFilter: { startsWith: org.owasp.mastestapp.ThirdPartySdk. }
hooks:
  - trackEvent
```

The app calls `trackEvent` directly from `mastgTest` and through `ThirdPartySdk.flush`. Only the second call is recorded. `{ startsWith: org.owasp.mastestapp.MastgTest. }` would record both, as `mastgTest` is on the stack of both.

The same applies to library code the app uses: `EncryptedSharedPreferences` (Google Tink) calls `SharedPreferences.Editor.putString` when it creates its keyset. With `callerFilter: { startsWith: org.owasp.mastestapp. }`, that call is recorded if the app called `EncryptedSharedPreferences.create`. A `putString` of a framework component on its own thread has no app method on its stack and is dropped.

### Native, Objective-C and Swift Hooks

For a native hook, and on iOS (beta) for an Objective-C or Swift hook, `callerFilter` checks the module of the call's return address, i.e. the module that called the function or method directly:

- It needs no stack walk (except on [swizzled](./under-the-hood/objc.md#swizzling) Objective-C methods, where Apple's `dyld` shared cache cannot be patched by Frida's Interceptor), so it's cheap and is also checked in the calls whose stack traces are [skipped](#skipped-stack-traces).
- Only the modules loaded at the time of the call count. Before a matching module is loaded, no call is recorded, and frooky warns that the filter matches no loaded module, which can also mean a misspelled name.
- With `not`, all other callers are recorded, also code outside any module, e.g. JIT-compiled code.
- The condition is compared with module names (e.g. `libreceiveString.so` on Android, or the app binary `MyApp`, `Foundation` or `libsystem_c.dylib` on iOS), not paths.
- Java frames aren't searched: on Android, a native function that Java code calls through JNI has `libart.so`, the JNI method's library or JIT-compiled code as its caller. On iOS, messages sent via `objc_msgSend` have their sender's module as the direct caller, while calls made inside a framework method have that framework as the caller.

**Example:** record the files the app's own native library opens, and drop every `fopen` and `unlink` of ART, the framework and the system libraries:

```yaml
module: libc.so
settings:
  callerFilter: { equals: libreceiveString.so }
hooks:
  - symbol: fopen
    returns: "void *"
    params:
      - ["const char *", pathname]
      - ["const char *", mode]
  - symbol: unlink
    returns: [int, { errno: true }]
    params:
      - ["const char *", pathname]
```

| Caller                               | Return address in                         | Recorded |
| ------------------------------------ | ----------------------------------------- | -------- |
| `read_status()` → `fopen`            | `libreceiveString.so`                     | yes      |
| `delete_cache()` → `unlink`          | `libreceiveString.so`                     | yes      |
| ART or a framework library → `fopen` | e.g. `libart.so`, `libandroid_runtime.so` | no       |

To record native calls that the app's Java code causes, hook the Java API instead (e.g. `FileInputStream` instead of `open`), or capture `javaStackTrace` and filter the events afterwards.

### Performance

The figures below are orders of magnitude on an arm64 device, not measurements:

| Per call                                           | Cost                                         |
| -------------------------------------------------- | -------------------------------------------- |
| An unhooked `memset` on a small buffer             | ~10 ns                                       |
| Entering a hook's JavaScript code                  | ~2-5 µs, and the threads wait for each other |
| `callerFilter` of a native hook                    | + well under 1 µs                            |
| A call that a native `callerFilter` drops in C     | ~0.2 µs in total, no JavaScript              |
| Decoding the values and sending the event          | + ~10-50 µs                                  |
| Native stack trace                                 | + ~35 µs per frame to symbolize              |
| Java stack trace, or `callerFilter` of a Java hook | + 100 µs to several ms                       |

On a native hook, a call that `callerFilter` drops is never decoded, gets no stack walk and no event. It is cheapest, without entering the JavaScript engine at all, if every hook of the function has a `callerFilter`, none records native stack traces and none decodes `float` or `double` values. This makes hooks on functions that run millions of times, such as `malloc` or `free`, affordable. Otherwise every call still costs a few µs, which is fine for functions such as `open` or `strstr` but takes seconds of CPU time per second on `malloc`.

On iOS (beta), the same holds for Objective-C methods that frooky hooks with Frida's Interceptor, e.g. a hot method like `-[NSString length]`: if every hook of the method has a `callerFilter` and none records stack traces, the dropped calls never enter JavaScript. Swift hooks check the direct caller's return address in JavaScript via `Swift.Interceptor`, and a swizzled Objective-C method walks the stack to find its caller instead, see [Objective-C Hooks](./under-the-hood/objc.md#caller-filters).

`frooky -vv` logs which case applies to a function. See [Caller Filters in Under the Hood](./under-the-hood/README.md#caller-filters) for how it works.

### Pitfalls

- **Prefixes without the last dot:** `{ startsWith: com.myapp }` also matches `com.myapp2`. End a package or class with a dot.
- **Escaped dots before nested classes:** in `matches`, `Outer\.Inner` finds no Java caller, as the name on the stack is `Outer$Inner`. Write `Outer.Inner` or `Outer$Inner`.
- **Calls inside libc:** a native hook's `callerFilter` only sees the direct caller. When the app calls `fopen`, libc's `fopen` calls `open` itself, so the caller of that `open` is `libc.so`. Hook the function the app calls, here `fopen`. Also matching `libc.so` records the calls of the whole process.
- **Fortified calls:** apps built with `_FORTIFY_SOURCE` call checked variants for some functions, e.g. `__open_2` for `open` without a mode, or `__memset_chk` for `memset`. A hook on `open` doesn't see these calls, with or without a filter. Hook the variants as well.
- **Inlined calls:** compilers replace small calls such as `memset(buf, 0, 16)` with a few instructions. These never reach libc and can't be hooked.
- **Tail calls:** if a function ends with `return memset(...)`, the compiler can jump to `memset` instead of calling it. The return address then belongs to the caller's caller.

See [`examples/android/java/05_hook_settings/02_caller_filter.yaml`](./examples/android/java/05_hook_settings/02_caller_filter.yaml), [`examples/android/native/05_hook_settings/02_caller_filter.yaml`](./examples/android/native/05_hook_settings/02_caller_filter.yaml), [`examples/ios/objc/05_hook_settings/02_caller_filter.yaml`](./examples/ios/objc/05_hook_settings/02_caller_filter.yaml) and [`examples/ios/swift/05_hook_settings/02_caller_filter.yaml`](./examples/ios/swift/05_hook_settings/02_caller_filter.yaml) for full examples.

## Early Hooking

Many checks that matter for a security analysis run while the app starts, before its first screen: anti-tampering, root and Frida detection in ELF constructors (`.init_array`) or `JNI_OnLoad`, integrity checks of the APK, or libraries that unpack code at startup. To record them, the hooks must be installed before this code runs.

### Spawn vs. Attach

- **Spawn (`-f`):** on Android and on jailbroken iOS devices with `frida-server`, frooky starts the app suspended, installs the hooks, and resumes it. Only a suspended spawn records the app's earliest startup.
- **Attach (`-p`, `-n`, `-N`, `-F`):** frooky attaches to an app that already runs. Its startup code has already run and isn't recorded.

### Reaching iOS Apps (Beta)

What frooky can hook and which runtime features are available on iOS depend on how the target app runs:

#### Hooking Support per Configuration

| Configuration                                                          | ObjC: App & Apple SDK                    | Swift: App (unstripped)     | Swift: Embedded `.framework`        | Swift: Apple SDK                 | Swift: `async` return / `throws`        | Native C/C++: App & embedded libs     | Native C/C++: System (`libc`, `CommonCrypto`) |
| ---------------------------------------------------------------------- | ---------------------------------------- | --------------------------- | ----------------------------------- | -------------------------------- | --------------------------------------- | ------------------------------------- | --------------------------------------------- |
| **Jailbroken iPhone** (`frida-server`, any app)                        | ✅ Interceptor                           | ✅ Interceptor              | ✅ Interceptor                      | ✅ Interceptor (all callers)     | ✅ JIT trampoline                       | ✅ Any symbol or `offset`             | ✅ All callers                                |
| **iOS Simulator** (local on macOS, or `FridaGadget`)                   | ✅ Interceptor                           | ✅ Interceptor              | ✅ Interceptor                      | ✅ Interceptor (all callers)     | ✅ JIT trampoline                       | ✅ Any symbol or `offset`             | ✅ All callers                                |
| **Jailed iPhone + Gadget + debugger** (`get-task-allow`, `lldb`/Xcode) | ✅ App / 🔄 Swizzled (SDK, no struct val) | ✅ Interceptor              | ✅ Interceptor                      | ⚠️ Patchable or imported calls   | ✅ JIT trampoline                       | ✅ Any symbol or `offset`             | ⚠️ Patchable or imported calls                |
| **Jailed iPhone + Gadget + `gum-graft`** (no debugger)                 | 🔄 Swizzled (no struct-by-value)         | ✅ Grafted (function starts) | 🔧 Grafted `.framework` or imported | ⚠️🔧 Calls from grafted binaries | ❌ `attachAsync` uses JIT (`onEnter` ✅) | ⚠️ Symbols and function-start offsets | ⚠️ Calls from grafted binaries                |
| **Jailed iPhone + Gadget only** (no `gum-graft`, no debugger)          | 🔄 Swizzled (no struct-by-value)         | ❌ No                       | ❌ No                               | ❌ No                            | ❌ No                                   | ❌ No                                 | ❌ No                                         |
| **Jailed iPhone: direct USB (`-U`)** (`get-task-allow`, no Gadget)     | 🔄 Swizzled (no struct-by-value)         | ❌ No                       | ❌ No                               | ❌ No                            | ❌ No                                   | ❌ No                                 | ❌ No                                         |
| **Stock iPhone: App Store / TestFlight** (unmodified, no Gadget)       | ❌ No (repackage with Gadget)            | ❌ No                       | ❌ No                               | ❌ No                            | ❌ No                                   | ❌ No                                 | ❌ No                                         |

#### CLI Modes and Runtime Features

| Configuration                                                          | CLI connection                             | Early startup                                    | `callerFilter`                            | `nativeStackTrace`  | ObjC `includeSubclasses`             | Swift decoding (`URL`, `Data`, structs) | Self-termination (`-v`)             | Native Crash Reporter                |
| ---------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------ | ----------------------------------------- | ------------------- | ------------------------------------ | --------------------------------------- | ----------------------------------- | ------------------------------------ |
| **Jailbroken iPhone** (`frida-server`, any app)                        | ✅ `-U` (`-f`, `-p`, `-N`, `-n`, `-F`)     | ✅ Suspended `-f`                                | ✅ Native `CModule` (~0.2 µs)             | ✅ Full             | ✅ Native `CModule`                  | ✅ Full                                 | ✅ Native `CModule`                 | ✅ Mach exception handler            |
| **iOS Simulator on macOS** (local, no `-U`)                            | ✅ `-f <bundle-id>`, `-N <bundle-id>`, `-p` | ⚠️ `simctl launch` + attach                      | ✅ Native `CModule` (~0.2 µs)             | ✅ Full             | ✅ Native `CModule`                  | ✅ Full                                 | ✅ Native `CModule`                 | ✅ Mach exception handler            |
| **iOS Simulator** (`FridaGadget`)                                      | ✅ `-H <host:port> -n Gadget`              | ⚠️ Attach only (`on_load: "wait"` if configured) | ✅ Native `CModule` (~0.2 µs)             | ✅ Full             | ✅ Native `CModule`                  | ✅ Full                                 | ✅ Native `CModule`                 | ✅ Mach exception handler            |
| **Jailed iPhone + Gadget + debugger** (`get-task-allow`, `lldb`/Xcode) | ✅ `-H <host:port> -n Gadget`              | ⚠️ Attach only (`on_load: "wait"` if configured) | ✅ Native `CModule` (~0.2 µs)             | ✅ Full             | ✅ Native `CModule`                  | ✅ Full                                 | ✅ Native `CModule`                 | ⚠️ Debugger intercepts signals first |
| **Jailed iPhone + Gadget + `gum-graft`** (no debugger)                 | ✅ `-H <host:port> -n Gadget`              | ⚠️ Attach only (`on_load: "wait"` if configured) | 🔄🔧 JS fallback (`CModule` disabled)     | ✅ Full             | 🔄🔧 JS `objc_getClassList` fallback | 🔧 Native `_bridgeAnythingToObjectiveC` | 🔄🔧 Disabled (`CModule` forbidden) | ✅ Mach exception handler            |
| **Jailed iPhone + Gadget only** (no `gum-graft`, no debugger)          | ✅ `-H <host:port> -n Gadget`              | ⚠️ Attach only (`on_load: "wait"` if configured) | 🔄🔧 JS fallback (ObjC swizzle backtrace) | ✅ On swizzled ObjC | 🔄🔧 JS `objc_getClassList` fallback | N/A                                     | 🔄🔧 Disabled (`CModule` forbidden) | ✅ Mach exception handler            |
| **Jailed iPhone: direct USB (`-U`)** (`get-task-allow`, no Gadget)     | ✅ `-U` on macOS (`-f`, `-n`, `-N`, `-p`)  | ✅ Via `debugserver` Gadget injection            | 🔄🔧 JS fallback (ObjC swizzle backtrace) | ✅ On swizzled ObjC | 🔄🔧 JS `objc_getClassList` fallback | N/A                                     | 🔄🔧 Disabled (`CModule` forbidden) | ✅ Mach exception handler            |
| **Stock iPhone: App Store / TestFlight** (unmodified, no Gadget)       | ❌ Not reachable without repackaging       | N/A                                              | N/A                                       | N/A                 | N/A                                  | N/A                                     | N/A                                 | N/A                                  |

#### Practical Notes per Configuration

- **Debuggable (`get-task-allow`) vs. non-debuggable (App Store / TestFlight / Enterprise) apps on stock phones:**
  - **Unmodified App Store and TestFlight builds** are signed for distribution without `get-task-allow` and without `FridaGadget.dylib` (App Store Connect rejects `get-task-allow = true` uploads): on a stock (non-jailbroken) iPhone, neither frooky nor a debugger can attach to them as-is. To instrument one on a stock iPhone, you need an unencrypted IPA, embed `FridaGadget.dylib` (plus `gum-graft` for Swift and C/C++ hooks), and re-sign it with an Apple Development profile (note that re-signing changes the signing Team ID, Keychain access groups, and entitlements tied to the original vendor account). On a jailbroken iPhone (`frida-server`), unmodified App Store and TestFlight apps work directly without repackaging.
  - **`get-task-allow = true` (Apple Development / internal QA builds):** Having the `get-task-allow` entitlement in the binary only _permits_ a debugger (`lldb` / Xcode) to attach: **launching a `get-task-allow` app normally from the home screen without a debugger actively attached still runs under strict code signing**, so without `gum-graft` only Objective-C hooks are available. Conversely, if a QA/TestFlight/Enterprise build embeds `FridaGadget.dylib` without `get-task-allow`, no debugger can attach, so it always runs in the `Gadget + gum-graft` or `Gadget only` row.
  - **Direct USB injection (`frooky -U` into a `get-task-allow` app without embedded `FridaGadget`):** When an internal QA or Xcode Development build has `get-task-allow = true` and no embedded `FridaGadget.dylib`, running `frooky -U` natively on macOS (not reachable from inside a Linux container) uses Frida's USB `debugserver` injector to load `~/.cache/frida/gadget-ios.dylib` (which must be signed with the same Apple Development Team ID and paired with `~/.cache/frida/gadget-ios.config` setting `"code_signing": "required"`). Because Frida detaches `debugserver` right after loading the Gadget, `CS_DEBUGGED` is cleared and modern `arm64e` iOS forbids runtime JIT/patching; because the app binary was not `gum-graft`ed, **only Objective-C swizzling works** (no Swift or C/C++ hooks). To hook Swift or C/C++ in a debuggable QA build on a stock iPhone, either repackage it with `FridaGadget.dylib` + `gum-graft` or embed `FridaGadget.dylib` and keep `lldb`/Xcode attached.
- **Jailed devices without a debugger (`FridaGadget`):**
  - **`"code_signing": "required"` vs. `"optional"` (`FridaGadget.config`):** Frida Gadget defaults to `"code_signing": "optional"`, which works in the Simulator, on jailbroken devices, or while `lldb`/Xcode is actively attached (`CS_DEBUGGED`). On a jailed physical iPhone **without** an attached debugger (both with and without `gum-graft`), `FridaGadget.config` **must** set `"code_signing": "required"` so `Process.codeSigningPolicy` is `"required"`, telling Frida to use pre-signed `gum-graft` trampolines and telling frooky to skip runtime JIT (`CModule` and `Memory.patchCode`) and swizzle Objective-C methods directly. Leaving `"code_signing": "optional"` without a debugger causes the app to crash immediately on hook installation or `CModule` compilation.
  - **Objective-C:** Both app classes and Apple frameworks (`Foundation`, `UIKit`, `Security`, ...) work with or without `gum-graft`, except methods that pass or return C structs or unions by value, which are skipped (see [Swizzling](./under-the-hood/objc.md#swizzling)).
  - **Swift and Native C/C++ (`gum-graft`):** Building the app (and any embedded `Frameworks/*.framework` binaries you want to instrument directly) with `gum-graft --ingest-function-starts --ingest-imports` enables Swift and C/C++ hooks without a debugger:
    - **App and grafted frameworks:** Every function start is hookable by name, symbol, or `offset:`. Mid-function instruction offsets cannot be hooked.
    - **Apple SDK Swift and system C libraries (`libc`, `CommonCrypto`, BoringSSL):** Hooks record **calls made from grafted binaries** (through their Mach-O imports). Calls made internally between system frameworks, `dlsym`-resolved calls, and inlined `@inlinable` Swift generics are not recorded.
    - **`async` Swift methods:** Arguments on entry are recorded, while return values and thrown errors on completion are unavailable without a debugger or jailbreak.
  - **`callerFilter` cost:** Filtering runs in JavaScript rather than native C code (~2–5 µs per call, or one stack-frame walk on Objective-C hooks), so avoid hooking ultra-high-frequency functions such as `malloc` or `free` on jailed devices.
  - **[Why the Session Ended](#why-the-session-ended):** Self-termination tracking (`exit`, `_exit`, `kill`, `raise`) is unavailable on jailed devices without a debugger.
- **Stripped Release apps:** In any configuration, Release builds strip the app's local Swift symbols, leaving Objective-C / `@objc` methods, exported framework APIs, and native `offset:` hooks (see [`08_stripped_apps`](./examples/ios/swift/08_stripped_apps)).
- **Startup and Gadget ports:**
  - On the **Simulator (local)**, `-f` launches via `xcrun simctl launch` and attaches right away (not suspended), so the earliest startup calls can run before hooks install.
  - On **Frida Gadget**, start the app before attaching (`-n Gadget`); **only one Gadget app can listen on a port at a time** (default `27042`). Default builds use `on_load: "resume"`; to hold startup until frooky attaches, set `on_load: "wait"` in `FridaGadget.config`.
  - Dynamically loaded frameworks register Objective-C and Swift types ~50 ms after load settles, so their `+load` or module initializers can be missed.

See [Testing on iOS](./develop.md#testing-on-ios-beta) for building Gadget and `gum-graft` apps and connecting from the devcontainer.

### `targetReady`

`targetReady` is the point in a spawned app's startup at which the app's own code is loaded and about to run: Android has created the app's class loader and is about to load the app's `Application` class.

- **Before `targetReady`**, the Android runtime and framework set up the process. The app's own classes can't be looked up yet. One piece of the app's code already runs here: its component factory, if the manifest declares one (`android:appComponentFactory`). Android creates it together with the class loader.
- **From `targetReady` on**, Android loads and runs the app's code: its `Application` class, its content providers and activities, and the native libraries they load.

By default, frooky waits for `targetReady` with everything that isn't possible or safe before:

| What waits                                 | Why                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Java hooks on the app's own classes        | They are only found through the app's class loader.                                                   |
| Native hooks without `installEarly: true`  | Hooks on functions like `read` or `close` can deadlock the runtime (ART) while it starts its threads. |
| Java frames in a native hook's stack trace | Walking the Java stack of a thread that is still attaching to the Java VM crashes the app.            |

Java hooks on framework classes, e.g. `javax.crypto.Cipher`, don't wait: they are installed before the app is resumed.

When attaching, the app is already past `targetReady` and nothing waits. In Under the Hood, the [Platforms and `targetReady`](./under-the-hood/README.md#platforms-and-targetready) explains how frooky detects it and [Native Hooks: Timing](./under-the-hood/native.md#timing) shows what can be hooked before and after.

### `installEarly: true`

By default, native hooks wait for `targetReady`, since hooks on functions like `read` or `close` can deadlock the runtime (ART) while it starts its own threads. For most apps, nothing is lost by waiting: an app loads its native libraries after `targetReady`, from its `Application` class, a content provider or an activity. A hook on such a library is installed while the linker loads it, before its constructors and `JNI_OnLoad` run, with or without `installEarly` (see [`02_calls_while_loading.yaml`](./examples/android/native/08_early_hooking/02_calls_while_loading.yaml)).

With `installEarly: true` in `settings`, native hooks don't wait: a hook on a library that is already loaded, e.g. `libc.so`, is installed before the app is resumed, and a hook on a library that loads before `targetReady` is installed while the linker loads it. Only these hooks record what runs before `targetReady`:

- **The app's component factory** (`android:appComponentFactory`), the app's earliest code. A library it loads runs its constructors and `JNI_OnLoad` before `targetReady`, so without `installEarly: true` they run unhooked, and so do their calls into libraries like `libc.so`.
- **The runtime's and the framework's own startup**, e.g. the files and libraries they open for the app.

```yaml
hookCollections:
  - module: libstartupFactory.so
    settings:
      installEarly: true
    hooks:
      - symbol: startup_step
```

You don't have to inspect the app first: if a library you hook loads before `targetReady` and the hook waits for it, frooky warns that the library's constructors and `JNI_OnLoad` ran unhooked, and to set `installEarly: true`.

`installEarly` only changes when an Android native hook is installed. A hook is resolved, filtered and decoded the same way with and without it; on Java hooks and iOS hooks it has no effect. A Java hook on a framework class is always installed before the app is resumed. One on the app's own class is installed at `targetReady`, so it misses the calls of the component factory.

`installEarly` only matters when spawning (`-f`): when attaching, the app is already past `targetReady`.

When using `installEarly: true`:

- **Give high-frequency libc functions a `callerFilter`** (e.g. `open`, `read`, `write`, `malloc`). Without one, early hooks intercept the runtime's and the linker's own threads, which can deadlock the app or make it stop responding (ANR). frooky warns about such a hook.
- **Expect fewer stack frames before `targetReady`.** A native hook's calls before `targetReady` get native frames only (`skipped: before-ready`), see [Skipped Stack Traces](#skipped-stack-traces).
- **Hook the loader with care.** Hooking `android_dlopen_ext` in `libdl.so` shows which libraries the app loads, but intercepting the dynamic linker can break loads across Android linker namespaces.

See [`04_before_target_ready.yaml`](./examples/android/native/08_early_hooking/04_before_target_ready.yaml) for an app whose component factory loads a library, with and without `installEarly: true`. [`01_spawn_vs_attach.yaml`](./examples/android/native/08_early_hooking/01_spawn_vs_attach.yaml), [`02_calls_while_loading.yaml`](./examples/android/native/08_early_hooking/02_calls_while_loading.yaml) and [`03_stack_traces_while_loading.yaml`](./examples/android/native/08_early_hooking/03_stack_traces_while_loading.yaml) record an app's startup without it. [Timing](./under-the-hood/native.md#timing) in Under the Hood shows what can be hooked in each stage of the startup.

## Dangerous Low-Level and High-Frequency Hooks

Hooks on low-level libc functions that the app calls very often, such as `open`, `openat`, `close`, `read`, `write`, `mmap`, `mprotect`, `malloc`, `free`, `memcpy` or `memset`, can break or slow down the app, especially with stack traces:

- **Crashes:** these functions often run on threads with small stacks (512KB–1MB) or in signal handlers (32–64KB). The hook, a stack walk and, under QuickJS, the JavaScript engine itself use that stack and can overflow it (`SIGSEGV` / `SEGV_ACCERR`). frooky leaves out the stack traces of such calls (see [Skipped Stack Traces](#skipped-stack-traces)), but the hook still runs.
- **Hangs:** a Java stack trace (`javaStackTrace`) in a native hook enters the Java VM from inside the hooked call. If the caller holds a lock the VM waits for, the app hangs (ANR).
- **Slowdowns:** symbolizing native frames takes ~35µs per frame. On functions called thousands of times per second, the app stutters or stops responding.

**Recommendations for low-level and high-frequency hooks:**

1. **Keep `installEarly: false` (the default)** unless you need to record code that runs during startup, and then give these functions a `callerFilter`, see [Early Hooking](#early-hooking).
2. **Keep stack traces disabled** on high-frequency libc functions (`nativeStackTrace: false`, `javaStackTrace: false`).
3. **Use `callerFilter`** to record only the calls of the app's own native libraries (e.g. `callerFilter: { equals: libapp.so }`). The calls of every other module are dropped before decoding, see [Caller Filters](#performance).
4. **Use `argFilter`** to restrict capture to specific paths, descriptors, or buffers of interest (e.g. `argFilter: { matches: '^/data/' }`). `argFilter` is evaluated before any stack trace is captured, keeping non-matching calls fast and avoiding OS noise.
5. **Switch to V8 (`--runtime v8`)** if hooking many native functions or dealing with deep native call stacks, as V8's execution model requires significantly less native C-stack memory than QuickJS.

### Blocked Functions

A few functions and methods break the app however they are hooked. frooky doesn't install these hooks, or leaves out their stack traces, and logs a warning instead:

| Native function                              | Platforms    | Description                                                                  | Runtime | Blocked      | Reason                                                                                  | Instead                                                                   |
| -------------------------------------------- | ------------ | ---------------------------------------------------------------------------- | ------- | ------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `pthread_getspecific`, `pthread_setspecific` | Android, iOS | Gets and sets thread-local storage (TLS) values by key.                      | all     | hook         | Used by Frida's Interceptor; hooking hangs the app                                      | –                                                                         |
| `dlopen` (`libdl.so`)                        | Android      | Dynamically loads a shared library into the process address space.           | all     | hook         | Changes caller address, breaking linker namespace selection and library loading         | –                                                                         |
| `memset`, `clock_gettime`                    | Android, iOS | `memset` fills memory with a byte; `clock_gettime` reads current clock time. | V8      | hook         | Called by V8 during hooks; causes recursive re-entry and crashes (`SIGTRAP`)            | QuickJS, the default runtime                                              |
| `sigprocmask`                                | Android      | Examines or changes the calling thread's blocked signal mask.                | all     | stack traces | Called from ART's signal chain wrapper; stack walk crashes the app (`SIGSEGV`)          | A `callerFilter` still works (checks return address without a stack walk) |
| `mmap`, with `installEarly: true`            | Android      | Maps files or anonymous virtual memory into the process address space.       | V8      | stack traces | Stack trace before `targetReady` under V8 stalls startup (`targetReady` never resolves) | QuickJS, or `installEarly: false`                                         |

A function is matched by its symbol and module. Except for `dlopen`, the module is the C library: `libc.so` on Android; on iOS (beta) `libSystem.B.dylib` or the `libsystem_*.dylib` that defines the function, e.g. `libsystem_pthread.dylib`. The functions were measured on Android; on iOS they are blocked as a precaution, as the same cause is likely. A hook by `offset:` on one of these functions isn't detected.

| Java method                                                                                                                      | Overloads            | Reason                                                                                                                                | Instead                                                   |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `java.lang.String.$init`                                                                                                         | all                  | ART routes constructors to `StringFactory`; hook never runs or aborts                                                                 | The `newStringFrom*` methods of `java.lang.StringFactory` |
| `java.lang.Object.$init`                                                                                                         | all                  | Called on every allocation; floods events and destabilizes ART                                                                        | –                                                         |
| `java.lang.Object.getClass`                                                                                                      | all                  | frida-java-bridge calls it while it checks the type of an object; the hook calls itself until the stack overflows (Android 12 and 14) | –                                                         |
| `java.lang.Class.forName`                                                                                                        | `(java.lang.String)` | Caller becomes boot class loader; app classes not found (`ClassNotFoundException`)                                                    | The overload with a `ClassLoader` parameter               |
| `java.lang.System.loadLibrary`                                                                                                   | all                  | Caller becomes boot class loader; app libraries not found (`UnsatisfiedLinkError`)                                                    | –                                                         |
| `newUpdater` of `java.util.concurrent.atomic.AtomicIntegerFieldUpdater`, `AtomicLongFieldUpdater`, `AtomicReferenceFieldUpdater` | all                  | Caller becomes updater class; throws `IllegalAccessException` on private fields                                                       | –                                                         |
| `dalvik.system.VMStack.getStackClass2`, `sun.reflect.Reflection.getCallerClass`                                                  | all                  | Hook adds stack frame, returning wrong caller to caller-sensitive methods                                                             | –                                                         |

A hook with the `params` of a blocked overload is skipped; a hook on every overload, e.g. `- forName`, skips them. Whether a hook breaks the app can also depend on whether it's installed before the app's first call, e.g. during start-up. Android 17 isn't among the API levels CI tests (see [CI](./develop.md#ci)); on its emulator, Frida 17.22.1 couldn't hook Java methods in a spawned app at all. To check it with a newer Frida, run the [agent tests](./develop.md#running-agent-tests) and the integration tests on its emulator (`uv run scripts/devices.py test-agent` and `test-integration`).

Why each one is blocked is explained in [Blocked Native Functions](./under-the-hood/native.md#danger-zone-blocked-native-functions) and [Blocked Java Methods](./under-the-hood/java.md#danger-zone-blocked-java-methods) in Under the Hood.

See [`03_low_level_functions.yaml`](./examples/android/native/05_hook_settings/03_low_level_functions.yaml).

## Custom User Scripts

frooky allows loading custom Frida JavaScript or TypeScript files into the target process before the frooky agent is initialized and installs its hooks:

```bash
frooky -U -f com.example.app -l unpin.js -l bypass_root.js hooks.yaml
```

The `-l` (or `--load`) option can be specified multiple times to execute several scripts in the order provided on the command line.

A script is code that runs inside the app: only load scripts you have read or trust (see [Security](./security.md)).

**Common use cases:**

- **SSL/TLS Certificate Unpinning:** Injecting standard universal Android SSL pinning bypass scripts before any network connections are initiated.
- **Root and Integrity Bypass:** Overriding common detection checks (e.g. `File.exists` checks for `/system/bin/su` or root beer detectors) before application logic runs.
- **Environment Setup:** Setting global variables, configuring instrumentation hooks, or monkey-patching libraries before the frooky agent installs its YAML-declared hooks.

User scripts can be written in JavaScript (`.js`) or TypeScript (`.ts`), which frooky compiles using Frida's built-in compiler into an IIFE.

### Script Types

#### 1. Java Bridge Scripts

Scripts interacting with the Android runtime can access `frida-java-bridge` using any standard import or require style:

```typescript
// unlock.ts
import Java from "frida-java-bridge";

interface UnlockConfig {
  premium: boolean;
}

const config: UnlockConfig = { premium: true };

Java.perform(() => {
  const MainActivity = Java.use("com.example.app.MainActivity");
  MainActivity.isPremium.implementation = () => config.premium;
});
```

All common import and require patterns are supported:

- **Default import:**

  ```javascript
  import Java from "frida-java-bridge";
  Java.perform(() => { ... });
  ```

- **Named global import:**

  ```javascript
  import { Java } from "frida-java-bridge";
  Java.perform(() => { ... });
  ```

- **Named method imports (automatically bound):**

  ```javascript
  import { perform, use } from "frida-java-bridge";
  perform(() => {
    const MainActivity = use("com.example.app.MainActivity");
    MainActivity.isPremium.implementation = () => true;
  });
  ```

- **Namespace import:**

  ```javascript
  import * as Java from "frida-java-bridge";
  Java.perform(() => { ... });
  ```

- **CommonJS require:**

  ```javascript
  const Java = require("frida-java-bridge");
  // or destructuring:
  const { Java, perform, use } = require("frida-java-bridge");
  ```

- **Global reference (no import required):**

  ```javascript
  Java.perform(() => { ... });
  ```

A script using the Java bridge runs inside the frooky agent's script context and shares the agent's bridge instance, so it works reliably in both spawn (`-f`) and attach modes without bridge conflict or stack overflow.

A script that uses the Java bridge:

- **Shares hooks with the hook files:** a Java method has one replacement at a time. If a script and a hook file hook the same method, the one installed later replaces the other. frooky logs a warning when loading a `-l` script that uses `frida-java-bridge`, and also logs a method-specific warning if a hook file replaces an already-hooked method. When frooky spawns the app, the script's `Java.perform()` callbacks run once the app is ready: a script's hook replaces frooky's hooks on framework classes, which frooky installs before, and frooky's hooks on the app's classes replace the script's.
- **Prints its output with its name:** `console.log()` and `send()` show up in the terminal tagged with the script's file name, e.g. `[unlock.ts]`.
- **Has no `rpc.exports`:** they would replace the agent's, so a script's `rpc.exports` are ignored.

#### 2. Native Frida Scripts

Scripts that only use Frida's native APIs (e.g. `Interceptor`, `Memory`, `Process`, or `Module`) run as their own independent Frida script with their own JavaScript lock:

```javascript
// patch_memory.js
const module = Process.findModuleByName("libnative.so");
if (module) {
  Memory.protect(module.base, 4096, "rwx");
}

Interceptor.attach(Process.getModuleByName("libc.so").getExportByName("open"), {
  onEnter(args) {
    console.log("Opening file:", args[0].readUtf8String());
  }
});
```

#### 3. Objective-C and Swift Bridge Scripts (iOS, beta)

On iOS, a script that imports `frida-objc-bridge` or `frida-swift-bridge`, or uses the global `ObjC` or `Swift`, runs inside the frooky agent's script like a Java bridge script on Android: it shares the agent's bridges (`frida-swift-bridge` is bundled at `4.0.0-preview.1`, the v4 preview), prints its output with its name and has no `rpc.exports`. The same import styles work, e.g. `import ObjC from "frida-objc-bridge"`, `import { classes } from "frida-objc-bridge"` or the global `ObjC`:

```javascript
// jailbreak.js
import ObjC from "frida-objc-bridge";

const isJailbroken = ObjC.classes.JailbreakDetector["- isJailbroken"];
isJailbroken.implementation = ObjC.implement(isJailbroken, () => 0);
```

frooky installs its hooks after the scripts have run, so if a hook file hooks a method that a script replaced, frooky hooks the script's replacement and both run.

The bridges a script can use depend on the platform: on Android only `frida-java-bridge`, on iOS only `frida-objc-bridge` and `frida-swift-bridge`. A script that imports a bridge of the other platform is loaded as its own script and fails with `Dynamic require of "<bridge>" is not supported`.

#### 4. Hybrid Scripts

Scripts can freely mix native Frida APIs with a bridge. When a bridge of the platform is referenced, e.g. `frida-java-bridge` or `Java` on Android, the script runs in the agent's context where all Frida globals (`Interceptor`, `Memory`, `Process`, `ptr`) remain fully accessible:

```javascript
// hybrid.js
import { perform, use } from "frida-java-bridge";

Interceptor.attach(Process.getModuleByName("libc.so").getExportByName("access"), {
  onEnter(args) {
    console.log("access:", args[0].readUtf8String());
  }
});

perform(() => {
  const Security = use("com.example.app.Security");
  Security.isTampered.implementation = () => false;
});
```

See [User Scripts](./under-the-hood/README.md#user-scripts) in Under the Hood for how frooky loads them.

See [`examples/android/native/09_custom_scripts/`](./examples/android/native/09_custom_scripts/) for an example using custom scripts.

## JavaScript Runtime: QuickJS vs. V8

Frida supports two JavaScript runtimes: **QuickJS** and **Google V8**. By default, frooky runs under QuickJS (`--runtime qjs`). You can switch to V8 using `--runtime v8`:

```bash
frooky -U -f com.example.app --runtime v8 hooks.yaml
```

QuickJS starts faster and needs less memory. V8 uses less of the hooked thread's stack, so low-level hooks crash less often, at the cost of more memory and a slower start. See [JavaScript Runtimes](./under-the-hood/README.md#javascript-runtimes) in Under the Hood.

**When to switch to V8:**

- **Low-level native hooks:** When hooking frequently called libc functions (e.g. `open`, `read`, `write`, `malloc`) or native code with deep call stacks, QuickJS can exhaust the thread stack and cause a crash (`SIGSEGV` / `SEGV_ACCERR`).
- **Complex decoders and heavy throughput:** If decoding large collections, high-frequency events, or running demanding user scripts loaded via `-l`.

**Limitations of V8:**

- Hooks on libc's `memset` and `clock_gettime` are skipped, see [Blocked Functions](#blocked-functions).
- The [Native Crash Reporter](#native-crash-reporter) is disabled.

## Native Crash Reporter

When hooking native functions or memory buffers, invalid pointers or hook side-effects can cause the target process to crash. frooky includes a built-in native exception handler that intercepts fatal signals:

- `SIGSEGV` / Access violation
- `SIGBUS` / Bus error
- `SIGABRT` / Abort
- `SIGILL` / Illegal instruction
- `SIGFPE` / Arithmetic exception

**Fault Attribution:**

When a crash occurs, frooky captures the native thread backtrace and matches the faulting instruction pointer and caller addresses against all installed native, Objective-C and Swift hooks (iOS beta):

- If the crash occurred inside an installed hook's function or method, frooky highlights the matching hook, e.g. `libfoo.so+0x1a2b4`, `-[NSUserDefaults setObject:forKey:]` or `MyApp.LoginViewModel.authenticate(user:password:)`, in the terminal and logs. Otherwise it names the hooks in the modules on the crashing stack.
- Access violations are only reported if the faulting instruction is in a module with a native, Objective-C or Swift hook, or in the code frooky runs for a [swizzled](./under-the-hood/objc.md#swizzling) Objective-C method, as ART raises and handles them itself all the time (e.g. implicit null checks). An access violation in code a hooked function calls, outside a hooked module, is not reported. On iOS, a hooked method is often in a system framework, e.g. Foundation, so an access violation that is handled there is reported too.
- Java hooks are not named: they have no native code of their own, and a Java exception isn't a native crash. On Android, frooky points to `adb logcat -d -b crash` for the full crash report.
- Safe termination: frooky reports the crash reason and faulting context before allowing the OS process to terminate.

The crash reporter is disabled under V8 (`--runtime v8`), see [Crash Reporter](./under-the-hood/README.md#crash-reporter) in Under the Hood for why. Frida still reports the crash signal, e.g. `process crashed (SIGTRAP SI_KERNEL)`, but without the backtrace and the hooked functions involved.

## Why the Session Ended

If the app terminates or frooky loses the connection to it, `-v` logs what is known about it before the summary. If the app ended itself, e.g. because it detected Frida, frooky also logs the call that ended it and its stack trace:

```txt
INFO   The app tries to end itself: kill(19240, SIGKILL)
       Java stack trace:
         android.os.Process.sendSignal (Process.java:-2)
         android.os.Process.killProcess (Process.java:1377)
         org.owasp.mastestapp.MastgTest.<init> (MastgTest.kt:22)
         ...
INFO   Session detached: process-terminated (pid 19240), 1.2 s after spawn, 0.6 s after hooks ready
INFO   No crash reported by Frida or the agent
```

`-vv` also logs the full crash report if there is one, the type and time of the last message from the agent, and the RPC calls that failed because the session was gone.

With `-v` or `-vv`, the agent watches the C library's `kill`, `tgkill`, `raise`, `exit`, `_exit`, `_Exit` and `quick_exit`, on Android and iOS (beta, not yet tested on iOS), from before the app is resumed. `Process.killProcess()`, `System.exit()` and Swift's `exit()` end up there too. What to expect:

- **The app ends slightly later:** its call waits until the host has the report and the events captured so far, usually ~20 ms for a call from Java code and ~400 ms for one from native code, whose symbols are looked up, and at most ~1 s. Without `-v`, these events can be lost.
- **The app can detect it:** like any native hook, it changes the first instructions of these functions.
- **An uncaught Java exception** is reported as well, as Android ends the app with `Process.killProcess()` then. The stack trace contains `RuntimeInit$KillApplicationHandler`.
- **Not reported:** an app that ends itself with a direct system call, and an app that the system or another process ends.
- **The report names the code that ended the app, not what it detected.** Hook what the app may check, e.g. the files it reads, to find that out.
- **Events of the ending call:** a hook on e.g. `Process.killProcess()` records no event for it, as the call never returns.
