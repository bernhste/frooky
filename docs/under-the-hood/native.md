# Under the Hood: Native Hooks

How frooky hooks functions of native libraries (`module:` collections), on Android and iOS. What all hook kinds share, e.g. reloading, events and user scripts, is in [Under the Hood](./README.md). How to write native hooks is in [Native Hook Declaration](../native-hook-declaration.md).

<!-- TOC -->

- [Overview](#overview)
  - [Android and iOS](#android-and-ios)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Module](#resolve-the-module)
  - [Resolve the Symbol or Offset](#resolve-the-symbol-or-offset)
  - [Install the Hook](#install-the-hook)
  - [Timing](#timing)
  - [Safe Default: Wait for `targetReady`](#safe-default-wait-for-targetready)
  - [Danger Zone: Early Hooking on Android](#danger-zone-early-hooking-on-android)
  - [Timing on iOS](#timing-on-ios)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
  - [The Path of a Native Call](#the-path-of-a-native-call)
  - [Which Listener a Function Gets](#which-listener-a-function-gets)
  - [Keeping the Module Ranges Current](#keeping-the-module-ranges-current)
  - [Danger Zone: Blocked Native Functions](#danger-zone-blocked-native-functions)
- [Decoders](#decoders)
  - [Known Functions](#known-functions)
  - [Platform-Dependent Decoders](#platform-dependent-decoders)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
  - [Unsafe Calls](#unsafe-calls)
  - [How Native Stack Traces Are Captured](#how-native-stack-traces-are-captured)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`NativeHookManager` resolves and installs native hooks on both platforms (`nativeHookKind.ts`, see [Hook Kinds per Platform](./README.md#hook-kinds-per-platform)). A native hook declaration names a module (`libc.so`, `libssl*.so`, `libsystem_kernel.dylib`) and a `symbol` or an `offset` in it; it installs one hook per function it resolves to.

frooky hooks a function with Frida's Interceptor: one listener per hooked function, no matter how many hooks and hook files declare it. The listener is one of two kinds (see [The Path of a Native Call](#the-path-of-a-native-call)):

- The **JS listener**: Frida enters the JavaScript engine for every call.
- A **`NativeFilteredListener`**: a small CModule (C code that Frida compiles in the app's process) checks the `callerFilter` and only calls into JavaScript for the calls that pass it.

A native value is just a number or an address, so its decoder is fixed by the type the hook file declares (see [Decoders](#decoders)): unlike a Java or Objective-C object, it has no runtime type to look at.

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/native/hook/nativeHookManager.ts)
- [`nativeHookChecks.ts`](../../frooky/agent/src/native/hook/nativeHookChecks.ts)
- [`functionListeners.ts`](../../frooky/agent/src/gum/functionListeners.ts), [`nativeFilteredListener.ts`](../../frooky/agent/src/gum/nativeFilteredListener.ts)

### Android and iOS

The native code is the same on both platforms. Where the platforms differ, it asks `Process.platform` (`linux` or `darwin`):

| Topic                           | Android (`linux`)                                                                                 | iOS (`darwin`)                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module format                   | ELF, with sections such as `.text` and `.plt`                                                     | Mach-O, sections named without the segment, e.g. `__text`, `__stubs`, `__auth_stubs`, `__objc_stubs`                                                                                                                                                                                                                             |
| Loader                          | Android's linker (`linker64`)                                                                     | dyld; system libraries are in the dyld shared cache                                                                                                                                                                                                                                                                              |
| `targetReady`                   | The app's class loader exists, see [Android](./README.md#android)                                 | Resolves right away, see [iOS](./README.md#ios)                                                                                                                                                                                                                                                                                  |
| `installEarly: true`            | Installs before `targetReady`, see [Early Hooking](#danger-zone-early-hooking-on-android)         | No effect: every hook is installed as soon as its module is found                                                                                                                                                                                                                                                                |
| C library                       | `libc.so`                                                                                         | libSystem, spread over `libsystem_*.dylib`; found with `Module.findGlobalExportByName()`                                                                                                                                                                                                                                         |
| Linker watch (`linker-busy`)    | `__loader_dlopen`, `__loader_android_dlopen_ext`, `__loader_dlclose` hooked                       | Not needed: no stack walk waits for dyld's lock while holding the agent's, see [Unsafe Calls](#unsafe-calls)                                                                                                                                                                                                                     |
| Stack bounds (`low-stack`)      | `pthread_getattr_np()`, without the guard pages                                                   | `pthread_get_stackaddr_np()` and `pthread_get_stacksize_np()`                                                                                                                                                                                                                                                                    |
| Java frames                     | From `targetReady` on                                                                             | None                                                                                                                                                                                                                                                                                                                             |
| `errno`, `fd`, constant presets | Linux values, `readlink("/proc/self/fd/<fd>")`                                                    | XNU values, `fcntl(F_GETPATH)`                                                                                                                                                                                                                                                                                                   |
| Blocked functions               | See [Blocked Native Functions](#danger-zone-blocked-native-functions): the C library is `libc.so` | The same list without the Android-only entries; the C library is `libSystem.B.dylib` and its `libsystem_*.dylib` libraries. Not measured on iOS                                                                                                                                                                                  |
| Calls a hook sees               | All                                                                                               | All, but on an iPhone without a jailbreak only those through an import of a binary prepared with `gum-graft`. Attaching succeeds for any function of iOS there, so `unrecordableHooks()` in [`appImports.ts`](../../frooky/agent/src/ios/appImports.ts) compares the hooked functions with these imports and `FrookyAgent` warns |

Objective-C and Swift methods are native code too: the Objective-C and Swift hook managers reuse the native pieces, i.e. `NativeCallerFilter`, `FunctionListeners`, the native stack trace and `detectUnsafeContext()`, and the Objective-C hook manager the native decoders for C values.

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|module| loaded{"loaded?"}
    loaded -->|yes| found(["found"])
    loaded -->|no| watch["NativeModuleWatcher:<br/>wait for it to load"]
    watch -->|loaded by<br/>targetReady| found
    watch -->|not loaded by<br/>targetReady| wait(["waiting"])
    wait -->|the app loads it| found
    pat(( )) -->|wildcard pattern| match["match the loaded modules,<br/>then each one that loads"]
    match -->|a match by<br/>targetReady| found
    match -->|no match by<br/>targetReady| wait
    found --> sym["symbol in the exports,<br/>or base + offset"]
    sym -->|exists| hooks(["one hook per function"])
    sym -->|missing| nf(["not found"])
```

### Resolve the Module

`NativeHookManager.resolveHooks()` groups the declarations by their module and looks each one up once, no matter how many hooks target it. frooky doesn't poll for modules and doesn't wait a fixed time for them: a module that isn't loaded yet is found when the app loads it.

A **module**, e.g. `libc.so` or `libnative-lib.so`, is looked up:

1. In the loaded modules with `Process.findModuleByName()`. The system libraries, e.g. `libc.so`, are found right away.
2. Otherwise `NativeModuleWatcher` subscribes to `ModuleRegistry.onLoadSync()` (which attaches one `Process.attachModuleObserver()` for the whole agent) and waits for a module with this name or path (`whenLoaded()`). Its `onAdded` callback runs on the thread that loads the module, inside the linker (Android) or dyld (iOS), before the module's constructors and, on Android, `JNI_OnLoad` run.
3. At `targetReady`, frooky doesn't look again, it only checks whether the observer has seen the module. If not, the declaration is `waiting` until it loads.

A **wildcard pattern**, e.g. `libssl*.so`, can match several modules: `resolveModulePatterns()` matches it against the loaded modules (`ModuleRegistry.modules()`), then `NativeModuleWatcher.whenEachLoaded()` against each module that loads, while it loads, for the rest of the session. The hooks of later matches are added to the same declaration. The exports of each module are read once for all patterns. A pattern without a match by `targetReady` is `waiting` until its first match.

As soon as the module is found, frooky resolves the [symbol or offset](#resolve-the-symbol-or-offset) in it, in the same callback: for a module that loads later, on the app's thread, before the app runs its code. That's also true for a hook that is then only installed at `targetReady`, so a misspelled name fails right away.

`ModuleRegistry` keeps its single observer for the rest of the session because re-attaching replays `onAdded()` for every loaded module, and runs callbacks in fixed order: update the loaded-module map, update `NativeCallerFilter` ranges (see [Keeping the Module Ranges Current](#keeping-the-module-ranges-current)), run `NativeModuleWatcher` hook installation, and schedule settled iOS type lookups.

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/native/hook/nativeHookManager.ts) (`resolveHooks()`, `resolveModulePatterns()`)
- [`nativeModuleWatcher.ts`](../../frooky/agent/src/native/nativeModuleWatcher.ts) (`whenLoaded()`, `whenEachLoaded()`)
- [`moduleRegistry.ts`](../../frooky/agent/src/gum/moduleRegistry.ts) (`ModuleRegistry`)

### Resolve the Symbol or Offset

A **native function** is resolved by `resolveNativeHook()`:

1. A `symbol` is looked up by `resolveSymbol()` in the module's exported (dynamic) symbols: with `findExportByName()` in a loaded module, and from the module's exports (`enumerateExports()`, read once per module) in a module that is loading, as `getExportByName()` makes Android's linker abort the process while it loads the module. `findExportByName()` searches like `dlsym()`, so it also finds the functions of the libraries the module links, e.g. libc's `malloc` from `libcutils.so`. An address outside the module is skipped with a warning that names the library that defines the function (see [Functions From Other Libraries](../native-hook-declaration.md#functions-from-other-libraries)), so a hook resolves the same in a loaded module and in one that is loading. An exported variable, e.g. a global, is skipped as well: the Interceptor would overwrite its data.
2. An `offset` is resolved by `resolveModuleOffset()` as `module.base + offset`. frooky only hooks the address if it is inside the module, behind the file header (the ELF header on Android, the Mach-O header on iOS), and in a code section: `.text`, `.plt`, `.init` or `.fini` (ELF), or `__text`, `__stubs`, `__auth_stubs`, `__stub_helper` or `__objc_stubs` (Mach-O). On Android, a library without section headers is accepted if the address is executable. Otherwise frooky skips the hook with a warning, e.g. for an offset from another build of the library, which can point into data: the Interceptor would overwrite that data and crash the app.

A symbol or offset that doesn't resolve is logged as a warning, and the declaration is `not found`.

**Source:**

- [`nativeAddressResolver.ts`](../../frooky/agent/src/native/hook/nativeAddressResolver.ts) (`resolveNativeHook()`, `resolveSymbol()`, `resolveModuleOffset()`, `moduleExports()`)

### Install the Hook

`registerHooks()` installs each hook (`createCallbacks()`): it resolves the decoders of its parameters and return value (see [Decoders](#decoders)), plans which `float` and `double` parameters are in FP registers, creates its `NativeCallerFilter` if it has a `callerFilter`, and adds it to the function's listener. The first hook of a function attaches the listener; later ones are added to it, and the listener is swapped if the hooks now need the other kind (see [Which Listener a Function Gets](#which-listener-a-function-gets)). Its `HookedCodeIndex` keeps the hooked modules and the patched bytes for the [crash reporter](./README.md#crash-reporter).

Unhooking removes the hook from its function's listener, and detaches the listener once no hook is left on the function.

### Timing

When a hook is installed decides which calls it can record: a call made before its hook is installed is missed. On Android, a spawned app goes through three stages:

1. **Paused at spawn:** Frida has started the process suspended. The agent loads the hook files, and none of the app's code runs.
2. **Resumed:** the host has resumed the app and the process starts up, but `targetReady` hasn't resolved yet. The linker can already load libraries.
3. **`targetReady`:** the app's class loader exists and the app's own code is about to run. From here on, the app runs normally.

When attaching, the app is already in stage 3. What can be hooked in each stage:

| Stage                  | Native hooks                                                                                                 | Java hooks                                                          | Stack traces                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------- |
| **1. Paused at spawn** | ⚠️ Only with `installEarly: true`, on modules that are already loaded (e.g. `libc.so`)                       | ✅ Classes of the default class loader (e.g. `javax.crypto.Cipher`) | ⚠️ No Java frames in native hooks (`before-ready`) |
| **2. Resumed**         | ⚠️ Only with `installEarly: true`, in the linker while a module loads, before `.init_array` and `JNI_OnLoad` | ⏳ App classes stay `resolving`                                     | ⚠️ No Java frames in native hooks (`before-ready`) |
| **3. `targetReady`**   | ✅ Every waiting hook on a loaded module is installed                                                        | ✅ App classes are looked up in the app's class loaders             | ✅ Java and native                                 |

In every stage, frooky skips the stack trace of a call it detects as unsafe, see [Stack Traces](#stack-traces). On iOS, there are no stages, see [Timing on iOS](#timing-on-ios).

### Safe Default: Wait for `targetReady`

Native hooks wait for `targetReady` by default, as hooks during startup can deadlock the app, see [Danger Zone: Early Hooking on Android](#danger-zone-early-hooking-on-android).

A native hook without `installEarly: true` is resolved as soon as its module is found, and installed once both its module is found and `targetReady` has resolved, whichever comes later:

| Module loaded in                                            | Resolved                                           | Installed                                                                                             |
| ----------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **1. Paused at spawn**, i.e. already loaded, e.g. `libc.so` | 1. Paused at spawn, right away                     | 3. `targetReady`                                                                                      |
| **2. Resumed**                                              | 2. Resumed, inside the linker while it loads       | 3. `targetReady`; the module's constructors and `JNI_OnLoad` run unhooked, and frooky warns about it  |
| **3. `targetReady`**                                        | 3. `targetReady`, inside the linker while it loads | 3. `targetReady`, right then inside the linker, before the module's constructors and `JNI_OnLoad` run |

When attaching, the app is already in stage 3, so every native hook is installed as soon as its module is found.

Java hooks don't wait: a class of the default class loader is hooked in stage 1, an app class in stage 3 at `targetReady`, or later while a new class loader that has it is created, see [Java Hooks: Timing](./java.md#timing).

**Source:**

- [`nativeHookManager.ts`](../../frooky/agent/src/native/hook/nativeHookManager.ts) (`resolveInLoadedModule()`, `installWhileLoading()`)

### Danger Zone: Early Hooking on Android

"Early" refers to any instrumentation executed **before `targetReady` resolves**. In a spawned process (`-f`), frooky advances through distinct startup phases before any app-controlled code runs.

The diagram below shows the high-level startup flow in **spawn mode** and identifies exactly when the app's native libraries (`lib*.so`) are loaded earliest:

```mermaid
sequenceDiagram
    autonumber
    participant Host as Frooky Host<br/>(CLI)
    participant Agent as Frooky Agent<br/>(Injected in app)
    participant App as App Process<br/>(Android Runtime)

    Note over Host,App: Phase 1: Paused at spawn - inject agent & stage 1 early hooks
    Host->>App: Spawn suspended & inject agent
    Agent->>App: Stage 1 hooks installed & queue Java.perform()

    Note over Host,App: Phase 2: Resumed - Android runtime startup
    Host->>App: resume()

    Note over Agent,App: Phase 3: targetReady (Java.perform() resolves)
    App->>App: BIND_APPLICATION creates PathClassLoader and the app's AppComponentFactory<br/>(its code and libraries run before targetReady: only installEarly: true hooks record them)
    App->>Agent: Java.perform() callback fires (targetReady resolves!)
    Agent->>App: Stage 3 hooks armed & module watcher ready,<br/>the main thread waits for it before LoadedApk.makeApplication()

    Note over Agent,App: Phase 4: App code & EARLIEST native library load (lib*.so)
    App->>App: LoadedApk.makeApplication() loads custom Application class
    Note over App: ⚡ EARLIEST POINT: static initializer (Application.<clinit>)<br/>calls System.loadLibrary("app")
    App->>Agent: dlopen("libapp.so") triggers linker hook
    Agent->>App: Attach native hooks inside linker<br/>BEFORE .init_array constructors and JNI_OnLoad run
    App->>App: Linker runs .init_array constructors (hooked!)
    App->>App: ART runs JNI_OnLoad (hooked!)
    App->>App: attachBaseContext() → ContentProvider.onCreate() → Application.onCreate()
    App->>App: UI thread enters Looper.loop() → Activity.onCreate()
```

#### What "Early" Means

There are two distinct periods of "early" hooking before app code executes:

1. **Stage 1 (Paused at spawn, Phase 1):** The app child process is physically paused immediately after the Zygote fork. Zero app bytecode has run, and not even `ActivityThread.main()` has started. Frooky installs hooks on preloaded Java framework classes (`Java.use()` via ART's boot ClassLoader) and native hooks with `installEarly: true` on already loaded system libraries (`libc.so`, `libcrypto.so`). App classes cannot be resolved yet because the app's `PathClassLoader` does not exist.
2. **Stage 2 (Resumed but pre-`targetReady`, Phase 2):** The host resumes the app. The process executes Android runtime initialization and enters `ActivityThread.main()`. Any native library loaded via `dlopen()` during this window triggers `NativeModuleWatcher`: with `installEarly: true`, the hook is installed inside the linker before constructors and `JNI_OnLoad` run.

#### Where Native Libraries (`lib*.so`) Are Loaded Earliest

Native libraries packaged inside the APK (`lib/<abi>/lib*.so`) **don't load before `targetReady`** under standard Android app startup, with one exception, the app's component factory (see below), because:

- In **Phase 1** (paused), the process is frozen at the Zygote fork. Only system libraries preloaded in Zygote (`libc.so`, `libart.so`) are in memory.
- In **Phase 2** (resumed), only Android framework code (`RuntimeInit`, `ActivityThread`) is running. The app's `PathClassLoader` and native library search paths have not been created yet.
- In **Phase 3**, `targetReady` resolves when the `Java.perform()` callback fires, as soon as `LoadedApk` and `PathClassLoader` are created. The app's main thread is held back until the hooks that waited for it are installed, so this is always **before** the app's `Application` class is loaded.

The earliest points where an app's native libraries load are:

0. **Before `targetReady`: the app's `AppComponentFactory` (Phase 3):**
   If the manifest declares one (`android:appComponentFactory`), Android creates it together with the `PathClassLoader`, before the `Java.perform()` callback fires. A library its static initializer or constructor loads runs its `.init_array` constructors and `JNI_OnLoad` before `targetReady`. This is the only app code that needs `installEarly: true`: without it, the hooks on that library and on e.g. `libc.so` are installed at `targetReady`, after this code ran. See [`04_before_target_ready.yaml`](../examples/android/native/08_early_hooking/04_before_target_ready.yaml).
1. **⚡ Earliest standard point: `Application.<clinit>` (Phase 4):**
   Immediately after `targetReady`, Android calls `LoadedApk.makeApplication()`, which loads the app's custom `Application` class. If the class has a static initializer (`static { System.loadLibrary("foo"); }`), it executes right then.
   Because `targetReady` has already resolved, frooky's module watcher intercepts the `dlopen("libfoo.so")` inside the linker. Frooky attaches native hooks **before** the library's `.init_array` constructors and `JNI_OnLoad` execute.
2. **Next earliest: `Application.attachBaseContext()`:**
   Called immediately after the class static initializer, often used by security SDKs or unpackers to load native code.
3. **Next earliest: `ContentProvider.<clinit>` / `onCreate()`:**
   Android initializes declared `ContentProvider` components _before_ `Application.onCreate()`. Many third-party analytics and security SDKs use custom providers to initialize native libraries early.
4. **`Application.onCreate()` and `Activity.onCreate()`:**
   Standard app-level initialization.

**Why early hooking is a danger zone:** Before `targetReady`, ART is actively spinning up runtime threads, setting up signal chains, and initializing binder. Interceptor hooks on high-frequency libc functions (`read`, `close`, `malloc`) without a `callerFilter` collide with ART startup threads and can cause the process to deadlock or trigger an Application Not Responding (ANR) timeout. Furthermore, stack walks cannot safely capture Java frames (`before-ready`) because threads are still attaching to the Java VM.

#### Installing While a Module Loads

```mermaid
sequenceDiagram
    autonumber
    participant FA as FrookyAgent
    participant NM as NativeHookManager
    participant MO as NativeModuleWatcher
    participant LK as Linker (app thread)

    FA->>NM: resolveHooks(native declarations with installEarly: true)

    alt module already loaded (e.g. libc.so): stage 1
        NM->>NM: resolve the symbol or offset
        NM-->>FA: hooks
        FA->>NM: registerHooks(): Interceptor attached,<br/>before the app is resumed
    else module not loaded yet: stage 2
        NM->>MO: whenLoaded(module)<br/>(module observer attached once)
        LK->>MO: later: onAdded(module), on the loading thread,<br/>before its constructors and JNI_OnLoad run
        MO->>NM: installWhileLoading(): resolve the symbol<br/>or offset (from the exports)
        NM->>NM: registerHooks() now, inside the linker
        MO->>MO: waitUntilCommitted()
        Note over LK: constructors and JNI_OnLoad run hooked
        NM-->>FA: hooks
        FA->>NM: registerHooks(): already installed, counted
    end
```

`installEarly: true` skips the wait for `targetReady` (see [Early Hooking](../additional-features.md#early-hooking) for when to use it). When attaching, the app is already past `targetReady`, so `installEarly` changes nothing.

A hook is installed as soon as its module is found: before the app is resumed (stage 1) if the module is already loaded, otherwise inside the linker while the module loads (stage 2), so its constructors and `JNI_OnLoad` run hooked.

Stage 2 relies on Frida's module observer (`Process.attachModuleObserver()`), which calls back on the loading thread for every module the linker loads. frooky uses it like this:

- `ModuleRegistry` attaches one observer and keeps it for the rest of the session; `NativeModuleWatcher` subscribes to `onLoadSync()` while hooks wait for modules.
- Each waiting hook is registered under the module name (or path) it declares (`whenLoaded()`). When a module with that name or path loads, the callback removes the waiting hooks and calls them.
- They resolve the symbol or offset and, with `installEarly: true` or after `targetReady`, install the hooks right there (`installWhileLoading()`).
- Before the callback returns, it waits until Frida has committed the new hooks (`waitUntilCommitted()`). Frida commits Interceptor changes only once no other thread is in a hook callback, of frooky or of a `-l` script. Otherwise a thread that entered one at that moment would delay the commit until after the module's constructors ran, and their calls would be missed. The callback gives up the JS lock in 1ms steps until the hooked functions' code is patched, for up to 1s, and logs a warning if that isn't enough. The loading thread holds the linker's lock meanwhile, so other threads' hooks use only the fuzzy backtracer (`linker-busy`), which doesn't need it.
- Calls that the new hooks record on this thread until `dlopen()` returns, e.g. from the module's constructors, get full stack traces: the thread holds the linker's lock itself. Other threads' hooks get only fuzzy native frames meanwhile (`linker-busy`), see [Stack Traces](#stack-traces).

The normalization step warns about an `installEarly: true` hook on a high-frequency function of the C library (e.g. `read`, `close`, `malloc`; on iOS in `libSystem.B.dylib` or a `libsystem_*.dylib`, e.g. `libsystem_kernel.dylib!read`) without a `callerFilter`, or with a `not` filter, which can deadlock the app or make it stop responding (ANR) during startup. It also notes (with `-v`) that a hook with `installEarly: true` and `javaStackTrace: true` gets no Java frames before `targetReady`.

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/native/hook/nativeHookManager.ts) (`installEarly`, `installWhileLoading()`)
- [`nativeModuleWatcher.ts`](../../frooky/agent/src/native/nativeModuleWatcher.ts) (`whenLoaded()`, `waitUntilCommitted()`)
- [`moduleRegistry.ts`](../../frooky/agent/src/gum/moduleRegistry.ts) (`onLoadSync()`)
- [`nativeHookChecks.ts`](../../frooky/agent/src/native/hook/nativeHookChecks.ts) (`warnOnHighFrequencyLibcHook()`, `noteEarlyPlatformStackTrace()`)
- [`Process.attachModuleObserver()`](https://frida.re/docs/javascript-api/#process) (Frida's module observer)

### Timing on iOS

On iOS, `targetReady` resolves right away (see [iOS](./README.md#ios)), so there are no stages and nothing waits:

- A hook on a module that is already loaded, e.g. `libsystem_kernel.dylib`, or the app's main executable, is installed before `loadFrookyConfigs` returns, i.e. before a spawned app is resumed.
- A hook on a module that loads later, e.g. an embedded framework, is installed by the same module observer as on Android, inside dyld's callback on the loading thread, before the module's initializers run. `waitUntilCommitted()` works the same.
- `installEarly: true` has no effect, and there is no protection against hooks during startup: a hook on a high-frequency function runs from the first call after the resume.

## Filters

### Caller Filters

A `callerFilter` of a native hook is matched against the names of the loaded modules. frooky turns the matching modules into address ranges sorted by address, and compares the return address of each call with them (a binary search in JavaScript, one after the other in C): the address `bl` stores in the link register on arm64, or `call` pushes onto the stack on x86_64, read when the function is entered, see [Keeping the Module Ranges Current](#keeping-the-module-ranges-current). This needs no stack walk, so the filter is also checked in calls in which stack traces are skipped, e.g. on an alternate signal stack (`signal-stack`) or near the end of a thread's stack (`low-stack`).

The return address is that of the direct caller only: a call from `libapp.so` through a wrapper in `libc++.so` has `libc++.so` as its caller. See [Caller Filters](../additional-features.md#caller-filters) for examples and pitfalls.

**Sources:**

- [`nativeCallerFilter.ts`](../../frooky/agent/src/gum/nativeCallerFilter.ts) (native `callerFilter` and its ranges)
- [`nativeFilteredListener.ts`](../../frooky/agent/src/gum/nativeFilteredListener.ts) (`callerFilter` in native code)
- [`functionListeners.ts`](../../frooky/agent/src/gum/functionListeners.ts) (which listener a function gets)

### The Path of a Native Call

```mermaid
flowchart TD
    call(["App thread calls a hooked function,<br/>e.g. malloc"]) --> icpt["Frida Interceptor"]
    icpt --> kind{"Listener of<br/>the function?"}

    kind -->|NativeFilteredListener| cmod["CModule on_enter:<br/>return address inside a<br/>matching module?"]
    cmod -->|no| cdrop["filtered++<br/>no JavaScript runs"]
    cmod -->|yes| cb["NativeCallback into JavaScript<br/>with the arguments, return address,<br/>a stack address and the address<br/>of the call's registers"]

    kind -->|JS listener| jsenter["JS onEnter:<br/>this.returnAddress, then<br/>passesAnyCallerFilter()"]
    jsenter -->|no| jsdrop["countFilteredCall()<br/>for every hook"]
    jsenter -->|yes| hooks

    cb --> hooks["each hook's enter() checks<br/>its own callerFilter again"]
    hooks --> recorded(["recorded by the matching hooks,<br/>see Capture"])
    cdrop --> orig(["the function runs, nothing recorded"])
    jsdrop --> orig
```

A function can have several hooks, e.g. from two hook files, with different filters. The listener lets a call through if any hook's filter matches it. Each hook's `enter()` then checks its own `callerFilter` again, so each hook records only its own calls.

Between `onEnter` and `onLeave`, the JS listener keeps a call's state on Frida's invocation context (`this`). The `NativeFilteredListener` stores a call ID in the Interceptor's per-call data instead, and JavaScript keeps the state in a map by that ID. A call with an ID of 0 never calls into JavaScript on leave.

### Which Listener a Function Gets

A call that the `NativeFilteredListener` passes on reaches JavaScript through a `NativeCallback`, not through the Interceptor. Inside it, `this.context` is the callback's own frame, not the hooked call's. The CModule passes the address of the call's registers (the Interceptor's `GumCpuContext`, on the stack until the callback returns), on enter and on leave, and on arm64 `cpuContextAt()` reads them by the names of Frida's `CpuContext` (`x0`-`x28`, `fp`, `lr`, `sp`, `pc`, `q`/`d`/`s` of each vector register), from offsets the CModule computes. That is enough for `float` and `double` values on arm64 and for [Objective-C](./objc.md#caller-filters) hooks, but not for a stack walk, which needs Frida's own `CpuContext`:

| All hooks of the function...                        | Why                                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| have a `callerFilter`                               | a hook without one records every call, which has to enter JavaScript anyway                                               |
| don't record native stack traces                    | the stack walk starts at the call's registers; from the callback, Frida's own frames are in the way                       |
| read no `float` or `double` values, or run on arm64 | they are in the FP registers, which the CModule passes on and `cpuContextAt()` reads on arm64; on x86_64 JS reads Frida's |
| read at most 16 integer/pointer arguments           | the CModule passes up to 16 arguments on                                                                                  |

Java stack traces (`javaStackTrace`), `argFilter`, `out` params, `errno` and the [checks for unsafe calls](#unsafe-calls) work on both listeners. For the stack checks, the CModule passes an address on the calling thread's stack.

When hooks are added or removed, frooky checks the rules again and swaps the listener if needed, e.g. to the JS listener while a second hook file adds a hook with `nativeStackTrace: true` to the same function, and back once it's removed. With `-vv`, frooky logs which listener a function got and why:

```text
DEBUG  Caller filter on libc.so!malloc: checked in JS, as a hook records native stack traces
DEBUG  Caller filter on libc.so!free: checked in native code
```

If the CModule can't be compiled, every function falls back to the JS listener. The hook statistics (`s` key) count the calls dropped by either listener in the `Filtered` column.

### Keeping the Module Ranges Current

A native `callerFilter` matches module names, but the listener compares addresses. Each filter keeps the address ranges of the loaded modules whose names match, or with `not` the ranges between them, and updates them when a module is loaded or unloaded:

```mermaid
sequenceDiagram
    participant Linker as Linker (app thread)
    participant MO as Module observer
    participant CF as NativeCallerFilter
    participant FLs as FunctionListeners
    participant FL as NativeFilteredListener
    participant C as CModule (any thread)

    Linker->>MO: library loaded, e.g. libapp.so
    MO->>CF: addModule(): name matches the condition?
    CF->>CF: update its ranges with [base, base + size)
    CF->>FLs: onChange()
    FLs->>FL: setRanges(ranges of all hooks of the function)
    FL->>FL: write a new table: count, then start and end per module
    FL->>C: replace the table pointer (one write)
    C->>C: next call reads the new table
```

Threads in the CModule read the table without a lock. `setRanges()` therefore never changes a table: it writes a new one and then replaces the pointer, so a thread sees either the old or the new table. The old tables stay allocated, as a thread may still be reading one. Before a matching module is loaded, the table is empty and every call is dropped.

The Objective-C and Swift hooks use the same `NativeCallerFilter` and its ranges. `FunctionListeners` gives an Objective-C method hooked with the Interceptor a `NativeFilteredListener` by the same rules and updates its table the same way; Swift hooks attach through `Swift.Interceptor` and check `NativeCallerFilter` in JavaScript.

### Danger Zone: Blocked Native Functions

Most risky hooks only need care, e.g. a `callerFilter` or no stack traces, and normalization warns about them. A few functions break the app however they are hooked, because Frida, the JavaScript engine or the stack walker depend on them themselves, or because hooking changes what they do. A warning wouldn't help there, so frooky drops hooks on these functions (or, for `sigprocmask`, their stack traces) while it [normalizes the hook declarations](./README.md#host-validation-and-normalization) and logs a warning instead:

| Function                                                 | Platforms    | Why                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pthread_getspecific`, `pthread_setspecific`             | Android, iOS | Frida's Interceptor uses them itself: installing the hook hangs the app.                                                                                                                                                    |
| `dlopen` (`libdl.so`)                                    | Android      | The linker picks the namespace by the caller's address, which the hook changes, so system libraries (e.g. graphics drivers) fail to load. iOS has no linker namespaces.                                                     |
| `memset`, `clock_gettime` under V8                       | Android, iOS | V8 calls them itself while it runs a hook, which re-enters V8 and crashes the app (`SIGTRAP`).                                                                                                                              |
| `sigprocmask` (stack traces)                             | Android      | Its calls come from ART's signal chain wrapper in `libsigchain.so`, and Frida's accurate stack walker crashes the app (`SIGSEGV`) when it walks from there, also after `targetReady`. A `callerFilter` needs no stack walk. |
| `mmap` with `installEarly: true` under V8 (stack traces) | Android      | Before `targetReady`, a stack trace in it stops the app's start-up: `targetReady` never resolves. On iOS, `targetReady` resolves right away.                                                                                |

`findBlockedFunction()` matches the symbol, the platform (`Process.platform`) and the module, ignoring case. An entry for the C library matches `libc.so` on Android (also without `.so`), and on iOS `libSystem.B.dylib` and every `libsystem_*.dylib`, e.g. `libsystem_pthread.dylib` for `pthread_getspecific` or `libsystem_platform.dylib` for `memset`. The name is enough there: a hook on a function in a module that doesn't define it is skipped anyway (see [Resolve the Symbol or Offset](#resolve-the-symbol-or-offset)), so only the module that defines it gets the hook. `dlopen` matches `libdl.so` (also without `.so`). The V8 entries only match under V8 (`Script.runtime`), the `mmap` entry only with `installEarly: true`.

The entries were measured on Android 15 (x86_64). The iOS entries are not measured: they are those whose cause is likely the same on iOS, and frooky skips them there as a precaution, saying so in the warning. Whether V8's Darwin build calls `clock_gettime` while it runs a hook is unknown. See [Blocked Functions](../additional-features.md#blocked-functions) for the list with alternatives.

**Source:**

- [`nativeHookChecks.ts`](../../frooky/agent/src/native/hook/nativeHookChecks.ts) (`BLOCKED_FUNCTIONS`, `findBlockedFunction()`, `applyBlockedFunctions()`)

## Decoders

```mermaid
flowchart LR
    value(["parameter or<br/>return value"]) --> type{"declared<br/>C type"}
    type -->|"decoder: ..."| custom["the named decoder,<br/>e.g. fd, hex"]
    type -->|"e.g. int, size_t"| val["NativeValueDecoder"]
    type -->|"e.g. char *, int *"| ref["NativeReferenceDecoder"]
    type -->|"e.g. const jchar *"| utf16["NativeUtf16Decoder"]
    type -->|"e.g. FILE *"| fb["NativeFallbackDecoder"]
```

A native value only has its declared decoder, fixed when the hook is installed: a native value is just a number or an address, with no runtime type to look at. Its declared type is the `type` in the hook file, which `parseNativeFridaType()` maps to a Frida type: it drops `const` and `volatile`, reads an array (`char *[]`) as a pointer, and knows the C and JNI names of the fundamental types, e.g. `uint8_t`, `long long` or `jint`. `NativeDecoderResolver` picks the decoder:

| Declared type                                                   | Decoder                  | Output                                                                                          |
| --------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------- |
| A fundamental type, e.g. `int`, `size_t` or `jint`              | `NativeValueDecoder`     | The value; a 64-bit value is a decimal string                                                   |
| A pointer to a fundamental type, e.g. `char *` or `int *`       | `NativeReferenceDecoder` | The value it points to: a string for `char *`, the number for `int *`, the address for `void *` |
| A pointer to UTF-16 units, e.g. `const jchar *` or `char16_t *` | `NativeUtf16Decoder`     | The string                                                                                      |
| Any other pointer, e.g. `FILE *` or `struct stat *`             | `NativeFallbackDecoder`  | The address, e.g. `0x7b2c4a1f00`                                                                |

A name of the file's [`types`](../decoders-native.md#own-type-names), e.g. `GLfloat`, gets the type it stands for as `cType` while the hook declarations are normalized (`applyTypeDefinitions()`), and a hook with any other unknown name is skipped there (`skipHooksWithUnknownTypes()`). Everything that reads the value, i.e. the registers (`planArgSlots()`), `errno` and the decoder, uses `cTypeOf()`, and only the event shows the name.

`NativeDecoderResolver` checks for UTF-16 first: `jchar` is also a fundamental type (`uint16`), so `const jchar *` would otherwise be read as a pointer to one number. A `decoder:` overrides the table, e.g. `hex` or `string` for a buffer with a `slice`, `fd` or a constant preset; see [Decoders for Native Hooks](../decoders-native.md).

Objective-C hooks decode their C values with these decoders too: `ObjcDecoderResolver` maps e.g. `BOOL` to `bool` and `NSInteger` to `long` and hands the value to `NativeDecoderResolver`, see [Objective-C Hooks: Decoders](./objc.md#decoders).

**Sources:**

- [`nativeDecoderResolver.ts`](../../frooky/agent/src/native/decoders/nativeDecoderResolver.ts)
- [`nativeFridaType.ts`](../../frooky/agent/src/native/decoders/nativeFridaType.ts) (`parseNativeFridaType()`)
- [`nativeTypes.ts`](../../frooky/agent/src/native/nativeTypes.ts) (`types` of a hook file)

### Known Functions

If the module and symbol of a hook are in the table of [known functions](../native-hook-declaration.md#known-functions), the `params` or `returns` that the hook leaves out come from that table, as if they were in the hook file. Anything else has to be declared: a compiled C function has no types that frooky could read, and guessing them from the registers would be wrong too often.

The tables are static parts of the agent, [`androidKnownFunctions.ts`](../../frooky/agent/src/android/androidKnownFunctions.ts) and [`iosKnownFunctions.ts`](../../frooky/agent/src/ios/iosKnownFunctions.ts), so frooky needs no SDK and no network for them. `scripts/generate_android_sdk_tables.py` and `scripts/generate_ios_sdk_tables.py` generate them from two sources:

- **C headers**, parsed by the clang of the SDK, have the types and the values of the constants.
- **The files in [`scripts/native_functions/`](../../scripts/native_functions)** have what headers don't say: the names of the parameters, which one is an output, which one is the length of which buffer, and which decoder fits.

| File               | Functions                                                                    | Headers                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `platform.yaml`    | The public API of Android and iOS, and `ptrace` of iOS                       | The NDK's and the iOS SDK's. `ptrace.h` is downloaded from Apple's open source, since the iOS SDK leaves it out. |
| `third_party.yaml` | BoringSSL (and OpenSSL) and SQLite, which both platforms ship, and SQLCipher | Those of Android's copies, and of WCDB's copy of SQLCipher, downloaded at a fixed version                        |

The functions of `platform.yaml` fit every version of Android and iOS, since the signature of a public C function can't change without breaking the apps that are already compiled. New versions only add functions. The third-party libraries don't all promise that: BoringSSL has no stable API, so only functions that OpenSSL has too are in the table.

Apps ship the third-party libraries under any file name, so their functions are known by name in every module. So only functions whose prefix no other library uses are in the table (`SSL_`, `EVP_`, `sqlite3_`), and not, for example, `SHA256` or `RAND_bytes`.

### Platform-Dependent Decoders

A few decoders read values whose meaning differs between Linux (Android) and Darwin (iOS). They pick their table or system call by `Process.platform`:

| Decoder          | Android (`linux`)                                                           | iOS (`darwin`)                                                                  |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `errno`          | names from the Linux UAPI headers                                           | names from the XNU headers; 1 to 34 are the same except 11 (`EAGAIN`/`EDEADLK`) |
| `fd`             | the path from `readlink("/proc/self/fd/<fd>")`; sockets as `socket:[inode]` | the path from `fcntl(fd, F_GETPATH)`; sockets have none                         |
| socket addresses | `sa_family` is a u16 at offset 0; abstract `AF_UNIX` names                  | `sa_len` and `sa_family` are u8 at offsets 0 and 1                              |
| constant presets | per architecture (arm64, x86_64), from the Linux headers and Bionic         | the same on every architecture, from the XNU and libSystem headers              |

A preset on another platform or architecture logs a warning and decodes the value as a number.

**Sources:**

- [`nativeErrno.ts`](../../frooky/agent/src/native/decoders/nativeErrno.ts)
- [`nativeFdDecoder.ts`](../../frooky/agent/src/native/decoders/nativeFdDecoder.ts)
- [`nativeConstantPresets.ts`](../../frooky/agent/src/native/decoders/nativeConstantPresets.ts)

## Capture

A recorded call of a native hook goes through the [common steps](./README.md#capture-an-event), in `enterHook()` and `leaveHook()`:

- **On enter:** the `callerFilter` first, then the `in` and `inout` arguments are decoded and checked against their `argFilter`, then the stack trace is built if the hook needs one. Decoding comes before the stack trace, so an `argFilter` saves the stack walk.
- **Arguments:** `planArgSlots()` plans where each argument is when the hook is installed, by the calling convention: integers and pointers in the first 8 integer registers (6 on x86_64), `float` and `double` in the first 8 FP registers, and the rest on the stack. There, an argument takes 8 bytes, except on iOS, which packs the arguments by their size. That's why frooky must know the type of every parameter. iOS also passes the [optional arguments](../parameter-declaration.md#optional-arguments) of a C function (`...`) on the stack, each in 8 bytes, even if registers are free. The plan doesn't cover them, as a declaration doesn't tell them from the others. Integer registers and the stack are read with Frida's `args`, the FP registers from the call's CPU context. For `out` arguments, the hook copies the argument pointers, as Frida's arguments are only valid in `onEnter`.
- **On leave:** the return value, then the `out` and `inout` arguments; `errno` is read right after the call, before frooky's code (e.g. the `readlink` of `decoder: fd`) can change it. A hook without `returns` or `out` parameters records its event on enter and has no leave callback.

**Sources:**

- [`nativeHookManager.ts`](../../frooky/agent/src/native/hook/nativeHookManager.ts) (`createCallbacks()`)
- [`nativeFloatArgs.ts`](../../frooky/agent/src/gum/nativeFloatArgs.ts) (registers and stack of each argument)

## Stack Traces

A native hook captures native frames with `nativeStackTrace: true` and, on Android, Java frames with `javaStackTrace: true`. A stack walk runs on the app's thread and stack, inside the hooked call. In some calls it can crash or hang the app, e.g. while another thread holds the linker's lock. Instead of capturing no stack traces at all until `targetReady`, frooky checks every call that needs one and only leaves out the frames whose walk is unsafe in that call. So hooks with `installEarly: true` can record stack traces during startup.

### Unsafe Calls

```mermaid
flowchart TD
    check["detectUnsafeContext()"]
    check -->|"signal-stack"| skip["skip stack<br/>traces"]
    check -->|"low-stack"| skip
    check -->|"linker-busy"| fallback["avoid linker lock:<br/>fuzzy backtrace"]
    check -->|"before-ready"| noJava["skip Java frames<br/>(native hooks)"]
    check -->|"undefined"| safe["capture full<br/>stack trace"]
```

`detectUnsafeContext()` runs once per call, if a hook needs a stack trace, or for a Java hook a `callerFilter`. On a native hook, it only runs once the call has passed the hook's [caller filter](#caller-filters). It returns the first of these reasons, or none:

| Reason         | How frooky detects it, and why it matters                                                                                                                                                                                                                                                                                                              | Native frames         | Java frames                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | --------------------------------------------------------------- |
| `signal-stack` | `sigaltstack()` reports that the thread runs on its alternate signal stack, or the call's stack pointer is inside it. These stacks are small, usually 32KB, and symbolizing the frames or a Java walk can overflow them.                                                                                                                               | none                  | none                                                            |
| `linker-busy`  | Another thread is inside `dlopen()` or `dlclose()`, and this one isn't. That thread can hold the linker's lock while it waits for the agent in a hook, e.g. in a library constructor or frooky's module observer. The accurate backtracer needs the lock (`dl_iterate_phdr()`) for return addresses it hasn't unwound before. Android only, see below. | fuzzy backtracer only | yes, once the Java stack walker is initialized                  |
| `low-stack`    | Less than 64KB are left between the call's stack pointer and the lowest usable address of the thread's stack. Native hooks only, as Java hooks have no CPU context.                                                                                                                                                                                    | none                  | none                                                            |
| `before-ready` | `targetReady` hasn't resolved yet. A native hook can fire on a thread that is still attaching to the Java VM: `Java.vm.tryGetEnv()` already returns its `JNIEnv`, but walking its Java stack crashes the app. Never on iOS, where `targetReady` resolves right away.                                                                                   | yes                   | in Java hooks, whose thread runs Java code; not in native hooks |

A thread that is inside `dlopen()` or `dlclose()` itself, e.g. in a library constructor, is no reason: it holds the linker's lock, which is recursive, so its own stack walks don't wait for it. `JNI_OnLoad` doesn't run inside the linker at all, ART calls it after `dlopen()` has returned. The linker never calls libc's functions while it loads a module, it has its own copies of e.g. `mmap` and `openat`, so the agent's code only runs inside the linker in library constructors and destructors, the functions they call, and Frida's module observer.

On iOS, `watchLinker()` does nothing and `linker-busy` is never reported, as no stack walk waits for dyld's lock while holding the agent's. dyld's `dlopen()` and `dlclose()` keep its API lock while they run the add-image callbacks, among them Frida's module observer, and the initializers, e.g. a C++ constructor or an Objective-C `+load`. So a thread inside them can wait for the agent while holding the lock, as on Android. But frooky's stack traces don't wait for that lock while holding the agent's:

- Frida's accurate backtracer on Darwin only follows the frame pointers on the thread's stack and calls nothing of dyld (`gumdarwinbacktracer.c`). The fuzzy one scans the stack against memory ranges it read from the kernel.
- `DebugSymbol.fromAddress()` uses CoreSymbolication, which Frida loads with `dlopen()` the first time, and which it creates again after each module that loads. While it runs, it releases the agent's lock (`gumquicksymbol.c`), so the thread inside dyld can go on, and the hooked call waits at most until that thread's `dlopen()` returns. One case remains inside Frida, which no linker watch avoids: the very first symbolization in the process loads CoreSymbolication under Frida's symbolicator lock, and if another thread is inside `dlopen()` right then, Frida's callback on that thread waits for the same lock (`gumsymbolutil-darwin.c`).
- `ModuleMap`, which the caller filters use, reads Frida's module registry, and Frida doesn't hold the registry's lock while it calls the module observer.

The stack bounds come from `pthread_get_stackaddr_np()` and `pthread_get_stacksize_np()`, and libSystem's `sigaltstack()` has its `stack_t` fields in another order, which the check knows.

These checks cover the known ways a stack walk crashes or hangs the app, not every one. That's why frooky still warns about stack traces on high-frequency libc functions, and why stack traces of `sigprocmask` are [blocked](#danger-zone-blocked-native-functions).

### How Native Stack Traces Are Captured

- **Native frames:** frooky calls `Thread.backtrace()` with Frida's accurate backtracer (`Backtracer.ACCURATE`), which follows the unwind information (libunwind) on Android and the frame pointers on iOS, and stops after `maxStackFrames`. Only if that returns no frame at all, e.g. for code without unwind information, does it fall back to the fuzzy backtracer (`Backtracer.FUZZY`), which scans the stack for values that look like return addresses and can include some that aren't. At `linker-busy`, it uses the fuzzy backtracer right away, which doesn't need the linker's lock. It checks this again right before the walk, as another thread can enter the linker while the Java stack is captured. Symbolizing the frames (`DebugSymbol.fromAddress()`) reads the modules' symbol tables and doesn't need it either. frooky looks up the byte before each return address: after a call that never returns, e.g. of `exit()`, the return address can already belong to the next function. On iOS, see [Unsafe Calls](#unsafe-calls). On Android arm64 with Frida 17.24.0 or later, frooky uses the fuzzy backtracer only, as its libunwind crashes the app (`SIGSEGV`) while unwinding frames of ART's `.oat` files without `.eh_frame` (`requiresFuzzyBacktracer()`).
- **Java frames (Android):** a new `Throwable` holds ART's managed stack, which frooky reads as text with `Log.getStackTraceString()` when the event is sent, see [Java Hooks: Stack Traces](./java.md#stack-traces). frooky resolves the methods of `Throwable`, `Log` and `StackTraceElement` at `targetReady` (`PlatformStackTrace.prepare()`), so later walks at `linker-busy` don't need to resolve classes while another thread holds the linker's lock.
- **Linker watch (Android):** when the agent starts, before any hook is installed, `watchLinker()` hooks the linker's entry points `__loader_dlopen`, `__loader_android_dlopen_ext` and `__loader_dlclose` and counts the threads inside them. These entry points run before the linker takes its lock, so their callbacks never wait for the agent while holding it.
- **Stack bounds:** read once per thread and cached by thread ID. On Android, `pthread_getattr_np()` counts the guard pages below a thread's stack as stack, e.g. 20KB on Android 15 x86_64, so frooky moves the lower bound above them. Looking them up takes 1-2 ms, so it does that only once a call on the thread has less than 320KB left above the uncorrected bound, which most threads never reach. A stack pointer outside the cached bounds, e.g. of a new thread with a reused ID, looks the bounds up again.

The event's `stackTrace` gets a `skipped` field with the reason when requested frames are missing, see [Skipped Stack Traces](../additional-features.md#skipped-stack-traces). See [`03_stack_traces_while_loading.yaml`](../examples/android/native/08_early_hooking/03_stack_traces_while_loading.yaml) for the stack traces of a library's constructor and `JNI_OnLoad`.

**Sources:**

- [`unsafeContext.ts`](../../frooky/agent/src/gum/unsafeContext.ts) (`detectUnsafeContext()`, `watchLinker()`, `stackBounds()`)
- [`nativeStackTrace.ts`](../../frooky/agent/src/gum/nativeStackTrace.ts)
- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts), [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                             | Cached per                                   | Where                                 |
| ---------------------------------------------------------------- | -------------------------------------------- | ------------------------------------- |
| Module lookup                                                    | module, for all hooks that name it           | `NativeHookManager`                   |
| Exports of a module that is loading                              | module                                       | `moduleExports()`                     |
| Sections and imports of a module                                 | module path and base address                 | `nativeAddressResolver.ts`            |
| Argument slots of the params, the hash code of a native function | hook, when it is installed                   | `NativeHookManager.createCallbacks()` |
| Address ranges of the modules a `callerFilter` matches           | hook, updated when a module loads or unloads | `NativeCallerFilter`                  |
| Range table the CModule reads                                    | function, replaced when the ranges change    | `NativeFilteredListener`              |

**Source:** the files in the `Where` column
