# Under the Hood

These pages explain how frooky works internally: what happens to a hook from the hook file to the installed hook, when each kind of hook is installed, how filters decide which calls are recorded, how values are decoded, and how events reach the host. They are optional reading for when you want to know why something behaves the way it does, e.g. why a hook shows up as `waiting`, why a call during startup was missed, or why a filtered hook still slows the app down. To learn how to use frooky, start with the [README](../../README.md) and the [documentation index](../README.md).

This page covers what all hook kinds share. Each kind of hook has a page of its own, with the same sections: overview, life of a hook, filters, decoders, stack traces and caching.

| Page                                        |   Platforms   | Hooks                                                                                  |
| ------------------------------------------- | :-----------: | -------------------------------------------------------------------------------------- |
| This page                                   | Android, iOS  | What all hooks share: the agent, the app's startup, reloads, events, scripts           |
| [Native Hooks](./native.md)                 | Android, iOS  | Functions of native libraries by symbol or offset (`module`)                           |
| [Java Hooks](./java.md)                     |    Android    | Methods of Java and Kotlin classes (`javaClass`)                                       |
| [Objective-C Hooks](./objc.md)              |      iOS      | Methods of Objective-C classes (`objcClass`)                                           |
| [Swift Hooks](./swift.md)                   | iOS (preview) | Methods of Swift classes, structs and enums (`swiftClass`, `swiftStruct`, `swiftEnum`) |
| [Swift Calling Convention](../swift-abi.md) | iOS (preview) | Developer notes: where Swift passes its values, and how frooky measures it             |

<!-- TOC -->

- [Overview](#overview)
  - [Hook Kinds per Platform](#hook-kinds-per-platform)
- [App Startup per Platform](#app-startup-per-platform)
  - [Android: `targetReady`](#android-targetready)
  - [iOS: No `targetReady`](#ios-no-targetready)
- [Life of a Hook](#life-of-a-hook)
  - [Host Validation and Normalization](#host-validation-and-normalization)
  - [Hook Initialization](#hook-initialization)
  - [Resolutions: Right Away or Later](#resolutions-right-away-or-later)
  - [Several Hooks on One Method or Function](#several-hooks-on-one-method-or-function)
  - [Keeping Hooks Current](#keeping-hooks-current)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
  - [Argument Filters](#argument-filters)
- [Decoders](#decoders)
  - [Names of Apple's Enums](#names-of-apples-enums)
- [Stack Traces](#stack-traces)
- [Collecting Events](#collecting-events)
  - [Capture an Event](#capture-an-event)
  - [Sending Event Batches to the Host](#sending-event-batches-to-the-host)
- [Crash Reporter](#crash-reporter)
- [Self-Termination Reporter](#self-termination-reporter)
- [User Scripts](#user-scripts)
- [JavaScript Runtimes](#javascript-runtimes)
- [Detaching](#detaching)
- [Performance](#performance)
- [Caching](#caching)

<!-- /TOC -->

## Overview

frooky has two parts:

- The **host** (Python) runs on your machine. It parses the command line, reads and validates your hook files, connects to the device, writes `output.ndjson` and shows the status bar.
- The **agent** (TypeScript) is injected into the app by Frida. It normalizes the hook declarations, finds the classes, methods and functions they declare, installs the hooks and decodes the values. There is one agent per platform, `agent-android.js` and `agent-ios.js`, built from the same shared code plus the platform's own.

The diagram shows the simplified flow for a spawn. The **resolver** stands for everything that finds what a hook declaration names: the class, type or module, the method, symbol or offset in it, and the decoders for its values (steps 6 to 8), see [Life of a Hook](#life-of-a-hook). When attaching, the resume (step 12) is skipped and `targetReady` resolves right away; iOS has no `targetReady`, so steps 13 to 17 don't apply, see [App Startup per Platform](#app-startup-per-platform).

```mermaid
sequenceDiagram
    autonumber
    participant Host
    box rgba(128, 128, 128, 0.15) frooky agent
        participant FA as FrookyAgent
        participant R as Resolver
        participant HM as Hook managers
    end
    participant App

    Host->>Host: parse and validate the hook files
    Host->>App: spawn suspended (-f) or attach (-p, -n, -N, -F)
    Host->>FA: inject and initialize the agent
    Host->>FA: send the hook files
    FA->>FA: normalize and diff<br/>the hook declarations
    FA->>R: resolve the declarations
    R->>R: find the class, type or module, the method,<br/>symbol or offset, and the decoders
    R-->>FA: resolved hooks
    FA->>HM: install the hooks that need no event<br/>(e.g. Java framework classes, installEarly: true)
    HM->>App: hook the methods and functions
    FA-->>Host: loadFrookyConfigs() returns
    Host->>App: resume (spawn only)
    App-->>FA: targetReady (Android only, from Java.perform)
    FA->>R: look up what is still resolving
    R-->>FA: resolved hooks
    FA->>HM: install the hooks found now and the<br/>native hooks that waited for targetReady
    HM->>App: hook the methods and functions
    Note over FA,R: classes, types and modules not loaded yet: waiting
    App-->>R: later: loads a library or creates a class loader
    R-->>FA: resolved hooks
    FA->>HM: install the hooks that waited for it
    HM->>App: hook the methods and functions
    FA-->>Host: progress reports
```

The host validates the hook files locally, then starts the agent and hands it the validated hook files over Frida's RPC. Everything after that, from normalizing the declarations to installing the hooks, happens inside the app's process. The agent sends three kinds of messages back: batches of events, progress reports for the status bar, and crash reports (see [Sending Event Batches to the Host](#sending-event-batches-to-the-host)).

The RPC exports of both agents are the same: `loadUserScript` (see [User Scripts](#user-scripts)), `initFrookyAgent`, `loadFrookyConfigs`, `updateFrookyConfig` (see [Keeping Hooks Current](#keeping-hooks-current)), `hookStatistics` (the `s` key) and `prepareDetach` (see [Detaching](#detaching)). `initFrookyAgent` refuses to run on the wrong platform: the Android agent needs the Java VM, the iOS agent the Objective-C runtime. `FrookyAgent` also refuses a 32-bit process.

**Sources:**

- [`runner.py`](../../frooky/runner/runner.py) (attach or spawn, RPC calls, resume)
- [`entryPoint.ts`](../../frooky/agent/src/shared/entryPoint.ts), [`android/platform.ts`](../../frooky/agent/src/android/platform.ts), and [`ios/platform.ts`](../../frooky/agent/src/ios/platform.ts) (RPC exports and platform specs)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts)
- [`messages.py`](../../frooky/runner/messages.py) (agent messages on the host)

### Hook Kinds per Platform

`FrookyAgent` is the same on both platforms. The platform's entry point passes it all hook kinds of that platform (`HookKindDefinition`), each with its collection predicate, collection normalizer, hook manager factory, target/lookup descriptions and supported settings:

| Platform | Hook kinds                                                    | Hook managers                                              |     Stack trace     |
| -------- | ------------------------------------------------------------- | ---------------------------------------------------------- | :-----------------: |
| Android  | `javaClass`, `module`                                         | `JavaHookManager`, `NativeHookManager`                     | `AndroidStackTrace` |
| iOS      | `objcClass`, `swiftClass`/`swiftStruct`/`swiftEnum`, `module` | `ObjcHookManager`, `SwiftHookManager`, `NativeHookManager` |   `IosStackTrace`   |

A hook collection of a kind the platform doesn't have, e.g. an `objcClass` collection on Android, is skipped with a warning (`Skipping the Objective-C hook collections of ...`). A `metadata.platform` that differs from the device is only a warning: the hook file is still loaded.

Every hook manager extends `HookManager`, which resolves the decoders, the `slice` sources and the `argFilter`s of a hook, and decodes its values. Each hook manager adds how it finds what a declaration names and how it installs the hooks:

| Hook manager        | Finds                                                                                                    | Installs with                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `NativeHookManager` | the module, then the symbol in its exports or `base + offset`                                            | Frida's Interceptor, with a CModule listener for filtered functions                        |
| `JavaHookManager`   | the class in the app's class loaders, then the method's overloads                                        | frida-java-bridge: a replaced implementation per overload                                  |
| `ObjcHookManager`   | the class in the Objective-C runtime, then the method's implementation (IMP)                             | Frida's Interceptor on the IMP, or a swizzled IMP where it can't patch it                  |
| `SwiftHookManager`  | the type in the Swift metadata of the loaded modules, then the method in the module's symbols or exports | frida-swift-bridge (`4.0.0-preview.1` preview): `Swift.Interceptor.attach` / `attachAsync` |

**Sources:**

- [`hookKind.ts`](../../frooky/agent/src/shared/hook/hookKind.ts) (`HookKindDefinition`)
- [`javaHookKind.ts`](../../frooky/agent/src/android/javaHookKind.ts), [`iosHookKinds.ts`](../../frooky/agent/src/ios/iosHookKinds.ts), [`nativeHookKind.ts`](../../frooky/agent/src/native/nativeHookKind.ts)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts)

## App Startup per Platform

Android and iOS differ in when a hook can be installed while the app starts:

| Platform                        | `targetReady`                                                  | Hooks that wait for it                                 | `Readiness` strategy |
| ------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------ | -------------------- |
| [Android](#android-targetready) | The app's class loader exists, its `Application` class is next | App classes, native hooks without `installEarly: true` | `TargetReady`        |
| [iOS](#ios-no-targetready)      | None                                                           | None                                                   | `ImmediateReadiness` |

The platform's entry point passes its `Readiness` strategy to `FrookyAgent`, so the shared and native code can wait for `targetReady` without knowing the platform: on iOS, it is resolved from the start. When a pending readiness resolves (Android), `FrookyAgent` prepares the platform's stack traces (`PlatformStackTrace.prepare()`), clears the `before-ready` check of native hooks (`setReadiness()`) and logs `targetReady: the app's code is loaded and about to run`. Each hook manager then looks up what waited for it (see [Resolutions](#resolutions-right-away-or-later)).

### Android: `targetReady`

**`targetReady`** is the point in the startup of an Android app at which the app's own code is loaded and about to run. Three things wait for it:

- **Lookups of the app's own classes**, which are only found through the app's class loader, see [Java Hooks: Resolve the Class](./java.md#resolve-the-class).
- **Native hooks without `installEarly: true`**, as a hook can deadlock the runtime while it starts, see [Native Hooks: Timing on Android](./native.md#timing-on-android).
- **The Java frames of a native hook's stack trace**, as walking the Java stack of a thread that is still attaching to the Java VM crashes the app, see [Native Hooks: Stack Traces](./native.md#stack-traces).

`targetReady` resolves once Android has created the app's class loader and is about to load the app's `Application` class. A `Java.perform()` callback resolves it, as `Java.perform()` only runs its callback once it knows the app's class loader. When spawning, frida-java-bridge runs the callback inside the first `ActivityThread.getPackageInfo()` call, as soon as the class loader exists. That call comes from the app's main thread in `handleBindApplication()` or from a binder thread that prepares the first activity, whichever is first.

The callback resolves `targetReady`, and frooky holds the app's main thread back in front of `LoadedApk.makeApplication()` (`makeApplicationInner()` since Android 13), which loads the `Application` class, until every hook that waited for `targetReady` is installed or waits for its class or module (`FrookyAgent.whenTargetReadyHandled()`). Without that, the main thread would load the `Application` class while a binder thread still installs these hooks. The main thread waits on a semaphore (`sem_wait()`), which gives up the agent's JS lock, so other threads run the agent's code meanwhile; it waits at most 10s, so an error in the agent can't stop the app's startup for good. The method is unhooked before the threads are let go. When attaching, the application already exists and `targetReady` resolves right away.

One piece of the app's code runs before `targetReady`: its component factory, if the manifest declares one (`android:appComponentFactory`). frida-java-bridge asks the `LoadedApk` for its class loader before it runs the callback, and `LoadedApk.getClassLoader()` creates the factory together with the class loader. So the factory's static initializer and constructor, and the native libraries they load, run before any hook that waits for `targetReady` is installed. See [Native Hooks: Early Hooking on Android](./native.md#danger-zone-early-hooking-on-android).

### iOS: No `targetReady`

iOS has no `targetReady` point: the iOS agent uses `ImmediateReadiness`, so `isTargetReady` is `true` from the start, also when spawning. That means:

- Every hook is installed as soon as its class, type or module is found, before the app is resumed if it is already loaded.
- Native hooks don't wait: `installEarly: true` has no effect, and frooky doesn't hold back any thread of the app.
- Stack traces are never skipped as `before-ready`; iOS stack traces have no Java frames anyway (`javaStackTrace` has no effect).

Without a point at which to look again, a class or type that isn't loaded yet is looked up whenever a module loads. `ModuleRegistry` attaches one module observer (`Process.attachModuleObserver()`) and keeps it for the session, as re-attaching replays `onAdded()` for every loaded module. For settled subscribers (`onLoadSettled()`), it calls back on Frida's JS thread 50ms after the last module load, with the modules that loaded meanwhile. The observer calls back while dyld maps a module, before the Objective-C and Swift runtimes have registered its classes, so the lookups wait until loading settles. They therefore run after the module's code may already have run: unlike a native hook on Android, an Objective-C or Swift hook on a class or type of a framework that loads later can miss the framework's first calls. Native hooks on iOS don't wait for loading to settle: they use `ModuleRegistry.onLoadSync()` inside the module observer's callback, see [Native Hooks](./native.md#resolve-the-module).

**Sources:**

- [`targetReady.ts`](../../frooky/agent/src/android/targetReady.ts) (`targetReady` on Android, holding the main thread back)
- [`platform.ts`](../../frooky/agent/src/shared/platform.ts) and [`ios/platform.ts`](../../frooky/agent/src/ios/platform.ts) (`Readiness` and `ImmediateReadiness` on iOS)
- [`moduleRegistry.ts`](../../frooky/agent/src/gum/moduleRegistry.ts) (`ModuleRegistry`, `onLoadSettled()`)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`targetReady`, `whenTargetReadyHandled()`)

## Life of a Hook

The host validates all hook files before connecting to the device, then passes them at once to `loadFrookyConfigs` (step 4 of the [overview](#overview)). The RPC call returns once the hook files are normalized and every hook that needs no event, i.e. neither `targetReady` (Android) nor a class, type or module that loads later, is resolved and installed. In spawn mode, the host resumes the app right after (step 12), so these hooks are in place before any of the app's code runs. The other hooks keep resolving after the call has returned.

A **hook file** is one YAML file, which the host sends to the agent as a config, identified by its path. After normalization, each method (Java, Objective-C, Swift) or symbol or offset (native) in it is one **hook declaration**: diffs and [states](#hook-initialization) count declarations, and the hook statistics list each hooked method or function of a declaration. A declaration installs one **hook** per Java overload, Objective-C method implementation, Swift method or native function, so a declaration with a wildcard or several overloads can have many hooks.

Each hook file is processed on its own, all of them concurrently. Its hook declarations are normalized, compared with the previously loaded version of the file (see [Keeping Hooks Current](#keeping-hooks-current)), and the new, changed and retried ones are resolved and installed, all hook kinds concurrently.

**Source:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`applyFrookyConfig()`, `resolveAndRegisterHooks()`)

### Host Validation and Normalization

```mermaid
flowchart LR
    yaml["Input YAML (hook file):<br/>InputFrookyConfig"]

    subgraph host["Python host validation"]
        direction TB
        vschema{"JSON Schema check<br/>(frooky-config.schema.json):<br/>types, patterns, platform decoders,<br/>unknown properties"}
        vschema -->|invalid| reject(["reject hook file"])
    end

    subgraph agent["Agent normalization"]
        direction TB
        norm["normalize hook declarations:<br/>• unpack shorthands (names, param tuples)<br/>• cascade merged settings to hook, params and returns<br/>• attach class, type or module scope"]
        norm --> safety["target safety & settings checks:<br/>• drop blocked methods or functions<br/>• reset unsupported settings"]
    end

    normHook(["Normalized internal types:<br/>JavaHookDeclaration / NativeHookDeclaration /<br/>ObjcHookDeclaration / SwiftHookDeclaration"])

    yaml --> host
    vschema -->|valid| agent --> normHook
```

The hook-file format is described twice in TypeScript, once for the user and once for the code that processes it:

- **Input types** (the public interface, `Input*` in `frooky/agent/src/shared/inputParsing/`) describe what a hook file may contain. They are loose on purpose: most things can be written in several forms, e.g. a hook as just a method or symbol name or as an object, and settings can be left out. `npm run build:jsonSchema` generates [`docs/schema/frooky-config.schema.json`](../schema/frooky-config.schema.json) (which editors use to check and autocomplete hook files) and `frooky/frooky-config.schema.json` (which the Python host validates hook files against) directly from them.
- **Normalized types** (`JavaHookDeclaration`, `NativeHookDeclaration`, `ObjcHookDeclaration` and `SwiftHookDeclaration` in `frooky/agent/src/shared/hook/hookDeclaration.ts`, with `Param` and `RetType`) are what the rest of the agent works with. They are not part of the schema. Each normalized hook declaration is self-contained and always has the same shape: it carries its class, type or module, its fully merged settings, and each parameter and return value carries its own. Internally, the settings are split into `hookSettings`, how the hook records calls, and `decoderSettings`, which its parameters and return value start from. The hook managers, decoders and the diff in [Keeping Hooks Current](#keeping-hooks-current) never need to look at the collection or the file's settings, and never handle shorthands.

Normalization turns one into the other, e.g. this hook collection:

```yaml
- module: libcrypto.so
  settings:
    maxLength: 32
  hooks:
    - symbol: EVP_EncryptInit_ex
      params:
        - "EVP_CIPHER_CTX *"
        - ["const unsigned char *", key, { maxLength: 16 }]
```

Every parameter becomes a `Param` object with its `type`, its `name` if it has one, its `direction` and its complete decoder `settings`: the defaults, overridden by the file's settings, the collection's, the hook's and finally the parameter's own limits. The hook itself inherits its `module` and gets its complete settings, split in two:

```yaml
module: libcrypto.so
symbol: EVP_EncryptInit_ex
params:
  - { type: "EVP_CIPHER_CTX *", direction: in, settings: { maxDepth: 10, maxItems: 100, maxLength: 32, byteFormat: auto } }
  - { type: "const unsigned char *", name: key, direction: in, settings: { maxDepth: 10, maxItems: 100, maxLength: 16, byteFormat: auto } }
hookSettings: { maxStackFrames: 5, nativeStackTrace: false, javaStackTrace: false, callerFilter: null, installEarly: false }
decoderSettings: { maxDepth: 10, maxItems: 100, maxLength: 32, byteFormat: auto }
```

Java, Objective-C and Swift hooks may leave out `params`. Their normalized declaration then has none, and the hook manager builds the parameters from the method it finds, see the language pages.

Validation runs on the Python host before connecting to the device (and before sending an edited file in `--watch` mode):

- `validate_hook_config()` checks the parsed YAML directly against the generated JSON Schema (`frooky-config.schema.json`), rejecting unknown properties (such as a misspelled `returs`), unsupported `schemaVersion` values, invalid Java type descriptors or C types, wrong platform decoders, and malformed declarations. `metadata` is informational and may include custom fields.
- In the agent, `normalizeKindHooks()` unpacks shorthands, merges settings, resets the settings a kind doesn't support to their defaults (`resetUnsupportedSettings()`) and applies target-dependent safety rules: blocked Java methods ([Java](./java.md#danger-zone-blocked-java-methods)), blocked native functions under V8 vs. QuickJS and `installEarly: true` warnings ([native](./native.md#danger-zone-blocked-native-functions)).

**Sources:**

- [`config.py`](../../frooky/runner/config.py) (`validate_hook_config()`)
- [`hook_file_hints.py`](../../frooky/runner/hook_file_hints.py) (what the error of a rejected hook file says to write instead)
- [`inputParsing/`](../../frooky/agent/src/shared/inputParsing/)
- [`hookDeclaration.ts`](../../frooky/agent/src/shared/hook/hookDeclaration.ts)
- [`hookKind.ts`](../../frooky/agent/src/shared/hook/hookKind.ts), [`javaBlockedMethods.ts`](../../frooky/agent/src/android/hook/javaBlockedMethods.ts), [`nativeHookChecks.ts`](../../frooky/agent/src/native/hook/nativeHookChecks.ts)

### Hook Initialization

```mermaid
flowchart LR
    subgraph resolving
        rm["resolve the<br/>class, type or module"]
        qm{"found?"}
        rs["resolve the method,<br/>symbol or offset"]
        qs{"found?"}
        ih["resolve the decoders,<br/>install the hooks"]
    end
    start(( )) -->|normalized<br/>hook declaration| rm
    rm --> qm
    qm -->|yes| rs
    qm -->|no| wait(["waiting"])
    wait -->|class, type or<br/>module loads| rs
    rs --> qs
    qs -->|yes| ih
    qs -->|no| nf(["not found"])
    ih --> hooked(["hooked"])
```

Each normalized hook declaration is initialized on its own: frooky resolves its class, type or module, then the method, symbol or offset in it, then the decoders for its values, and then installs its hooks. How each step works depends on the hook kind, see the language pages.

A hook declaration is in one of these states, shown in the status bar and the [hook statistics](../cli.md#hook-statistics):

| State       | Meaning                                                                                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolving` | frooky is resolving its class, type or module, its method, symbol or offset, or the decoders for its values.                                                                       |
| `waiting`   | Its class, type or module isn't loaded yet. frooky watches the linker, the class loaders or the module loads for it. If it is loaded later, frooky will try to hook it then.       |
| `hooked`    | The hook is installed and ready to be called.                                                                                                                                      |
| `not found` | Its class, type or module is there, but the method, symbol or offset isn't, or resolving it failed. frooky doesn't look for it again until the hook file changes or you press `r`. |

A Swift declaration whose type isn't found is `waiting` until a module that has it loads, like an Objective-C one, see [Swift Hooks](./swift.md#resolve-the-type).

**Source:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`resolveAndRegisterHooks()`, `reportWaiting()`)
- [`hookRegistry.ts`](../../frooky/agent/src/shared/hook/hookRegistry.ts) (states, statistics)

### Resolutions: Right Away or Later

Every hook manager implements `resolveHooks()`, which returns one **`Resolution`** per declaration:

- **The hooks, or `null`**, if the first lookup decides it: the class, type or module is loaded, and the method, symbol or offset exists (hooks) or doesn't (`null`, `not found`). `FrookyAgent` installs these hooks before `loadFrookyConfigs` returns.
- **A promise**, if it doesn't. It settles once the lookups at `targetReady` have run (Android) or right after the first lookup (iOS), with the hooks or `null` if they found the class or module, else with **`Waiting`**: a second promise that settles whenever the class, type or module loads. The declaration is `waiting` until then.

**`LaterHooks`** takes the hooks a declaration gets after its resolution settled, e.g. the classes a wildcard matches in a class loader the app creates later, or a module a module pattern matches that loads later. `wanted()` tells a hook manager whether the declaration still exists; `onRemoved()` takes what stops its lookup, see [Keeping Hooks Current](#keeping-hooks-current).

Each hook manager groups the declarations by their class, type or module and looks each one up once, no matter how many declarations target it. frooky doesn't poll for classes, types or modules and doesn't wait a fixed time for them: on Android, a class or module that isn't loaded yet is found while the app loads it; on iOS, when a module load brings it (see [iOS](#ios-no-targetready)). On iOS, the Objective-C and Swift hook managers use `lookUpTypes()`, which implements this for a class or type name or pattern on top of `ModuleRegistry.onLoadSettled()`.

**Sources:**

- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`Resolution`, `Waiting`, `LaterHooks`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`)

### Several Hooks on One Method or Function

Two hook files, or two declarations of one, can hook the same method or function. Each hook records its own event per call, with its own settings and filters (see [Multiple Hooks on the Same Method or Function](../hook-files.md#multiple-hooks-on-the-same-method-or-function)). frooky installs the method or function once and runs all its hooks from there:

| Hook kind   | One per method or function                                                         | Source                                                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native      | Interceptor listener per function: the JS listener or a `NativeFilteredListener`   | [`functionListeners.ts`](../../frooky/agent/src/gum/functionListeners.ts)                                                                          |
| Java        | replacement per overload (`HookedOverload`), whose dispatcher runs every hook      | [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts)                                                                     |
| Objective-C | Interceptor listener per implementation, or one swizzled implementation per method | [`functionListeners.ts`](../../frooky/agent/src/gum/functionListeners.ts), [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) |
| Swift       | Interceptor listener per method                                                    | [`functionListeners.ts`](../../frooky/agent/src/gum/functionListeners.ts)                                                                          |

One listener per function is what makes several hooks on it work at all: Frida's Interceptor keeps per-call data for only two listeners with both `onEnter` and `onLeave` on one function, and with a third, it calls none of their `onLeave`. A script loaded with `-l` adds listeners of its own, so two of them with both callbacks on a function frooky hooks reach the limit again. frida-java-bridge allows only one replacement per Java method, so there one dispatcher per overload is the only way.

The list of hooks of a method or function is replaced, never changed (copy on write): a call that is running keeps running the hooks it started with. `FunctionListeners` attaches a listener without `onLeave` while no hook needs one (e.g. a `void` method without `out` parameters), and replaces it with one that has `onLeave` when such a hook is added.

### Keeping Hooks Current

Every normalized declaration gets a fingerprint, its kind and its JSON with sorted keys (e.g. `objc:{...}`). A declaration that is in a hook file twice is loaded once. On a [reload](../cli.md#watch-mode), unchanged declarations keep their installed hooks, removed ones are unhooked, and only new, changed or retried ones are resolved. On the first load, every declaration is new and starts in the state `resolving`.

```mermaid
flowchart TD
    reload["hook file changed (-w) or r key"] --> valid{"valid on host?"}
    valid -->|no| keep["warn, keep the previous version"]
    valid -->|yes| rpc["updateFrookyConfig():<br/>fingerprint per normalized declaration"]
    rpc --> known{"fingerprint in the<br/>previous version?"}
    known -->|yes| unchanged["unchanged:<br/>keeps its state and hooks"]
    known -->|"yes, not found, and r key"| retried["retried: resolving"]
    known -->|no| added["new: resolving"]
    rpc --> gone["fingerprints only in the previous version:<br/>removed, unregisterHooks()"]
    added --> resolve["resolveHooks()"]
    retried --> resolve
    resolve --> summary["log what changed, e.g.<br/>Updated hooks.yaml: 1 new, 3 unchanged"]
```

A changed declaration has a new fingerprint, so it is removed and added again: its old hooks are unhooked and its new version is resolved and installed. The summary counts such a pair with the same target (method or symbol) as `updated`. The diff runs before the first `await`, so reloads that come in quick succession apply in order.

A removed declaration that still waits for its class, type or module, or a wildcard declaration that still looks for more, stops looking (`LaterHooks.onRemoved()`): its class lookup, its waiter in `NativeModuleWatcher` or its `ModuleRegistry` listener is dropped once no other declaration waits for the same class or module, so nothing is hooked when it loads later. Hooks that a lookup installs while the declaration is being removed are unhooked again as soon as they arrive. A retried declaration stops its previous lookup before it is resolved again.

How unhooking works differs by kind: native, Objective-C and Swift hooks detach their Interceptor listener or restore the original implementation; a Java overload is reverted, but its replacement is kept until no thread can be inside it, see [Java Hooks: Unhooking](./java.md#unhooking).

**Sources:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`loadFrookyConfig()`, `cancelLookups()`)
- [`configDiff.ts`](../../frooky/agent/src/shared/hook/configDiff.ts) (diff)
- [`watcher.py`](../../frooky/runner/watcher.py) (watch mode)
- [`runner.py`](../../frooky/runner/runner.py) (`r` key)

## Filters

Filters drop calls you aren't interested in. A dropped call still runs: frooky only skips decoding the rest of its values and doesn't create an event. The hook statistics (`s` key) count dropped calls in the `Filtered` column (`countFilteredCall()`).

### Caller Filters

A high-frequency function, e.g. `malloc`, is called mostly by code you aren't interested in: the runtime, the framework, system libraries and SDKs. A `callerFilter` drops these calls before frooky decodes any value, builds a stack trace or creates an event. Only on a Java hook, the parameters with an `argFilter` are decoded and checked first.

`callerFilter` is one condition, or `not` with one, as in an `argFilter`, compiled once per hook (`compileCallerFilter()`). What the condition is compared with depends on the hook:

| Hook kind                               | Compared with                                                      | Costs                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| [Native](./native.md#caller-filters)    | the name of the module of the direct caller, by its return address | an address comparison, in native code (CModule) if possible                             |
| [Java](./java.md#caller-filters)        | each frame of the Java stack as `<class>.<method>`                 | a walk of the Java stack per call                                                       |
| [Objective-C](./objc.md#caller-filters) | the name of the module of the direct caller, by its return address | an address comparison, in native code (CModule) if possible, in JS for swizzled methods |
| [Swift](./swift.md#filters)             | the name of the module of the direct caller, by its return address | an address comparison in JS (`Swift.Interceptor`)                                       |

The native, Objective-C and Swift filters share `NativeCallerFilter`, which turns the matching modules into address ranges and keeps them current while modules load and unload. Native and Objective-C Interceptor hooks also share the CModule listener (`NativeFilteredListener`) that compares the return address in native code, so a call no filter matches never enters JavaScript. With `not`, the ranges are the addresses between the matching modules. A function or method only gets it if all of its hooks have a `callerFilter` and none needs Frida's own `CpuContext`, e.g. for a native stack trace; see [Native Hooks](./native.md#which-listener-a-function-gets), [Objective-C Hooks](./objc.md#which-listener-a-method-gets) and [Swift Hooks](./swift.md#filters). See [Caller Filters](../filters-and-stack-traces.md#caller-filters) for how to write them, examples and pitfalls.

**Sources:**

- [`nativeCallerFilter.ts`](../../frooky/agent/src/gum/nativeCallerFilter.ts) (native, Objective-C and Swift `callerFilter`)
- [`nativeFilteredListener.ts`](../../frooky/agent/src/gum/nativeFilteredListener.ts) (`callerFilter` in native code)
- [`functionListeners.ts`](../../frooky/agent/src/gum/functionListeners.ts) (which listener a native, Objective-C or Swift function gets)
- [`callerFilter.ts`](../../frooky/agent/src/shared/hook/callerFilter.ts) (`compileCallerFilter()`)

### Argument Filters

An `argFilter` drops a call by the decoded value of one of its parameters. It works the same for every hook kind:

- **Compiled once per hook**, when the hook is installed: `compileArgFilter()` turns the filter into a function that takes the decoded value. A filter that doesn't compile, e.g. an invalid regular expression, was already dropped with its hook when the hook file was normalized (`dropInvalidArgFilters()`).
- **Checked after decoding**: `HookManager.decodeArgs()` decodes the parameter, then checks it against its filter. On a mismatch it throws `FilterMismatchError`, which the hook managers count as filtered, not as an error. The parameters with a filter are decoded before all others, wherever they are in the declaration (`decodeFilteredArgs()`). So an `in` or `inout` parameter's filter runs on enter, and an `out` parameter's filter on leave, after the method ran.
- **What is compared:** a value decoded by its runtime type, e.g. `{ type: "java.lang.String", value: "..." }` or an Objective-C object declared as `id`, is unwrapped to its inner value first. Of a list its elements are compared, of an object, e.g. `{ fd: 42, path: "/data/..." }` of `decoder: fd`, its fields; one match is enough. `not` inverts the result for the whole value.
- **64-bit integers** are decoded as decimal text. `equals` compares them as text, so they stay exact; `min` and `max` compare them as numbers, which is exact too as both are within ±2^53.

As the filter needs the decoded value, an `argFilter` doesn't save the cost of decoding its own parameter, only of the parameters without a filter, the stack trace and the event. On a Java hook it runs before the `callerFilter`, which reads the whole Java stack and costs more than most decoders, see [Performance](#performance); on the other hook kinds after it. Add a `callerFilter` too if both can drop the call, except on a Java hook, where it makes the recorded calls slower.

**Sources:**

- [`argFilter.ts`](../../frooky/agent/src/shared/hook/argFilter.ts) (`compileArgFilter()`)
- [`hookKind.ts`](../../frooky/agent/src/shared/hook/hookKind.ts) (`dropInvalidArgFilters()`)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`decodeArgs()`)

## Decoders

Decoders turn a parameter or return value into JSON. Each hook kind has a **decoder resolver** that picks the decoder of a value from its type and its merged decoder settings:

| Hook kind                         |    Decoder resolver     | Type the decoder is picked by                                       | Decided per                             |
| --------------------------------- | :---------------------: | ------------------------------------------------------------------- | --------------------------------------- |
| [Native](./native.md#decoders)    | `NativeDecoderResolver` | the declared C type                                                 | hook                                    |
| [Java](./java.md#decoders)        |  `JavaDecoderResolver`  | the overload's type, then the object's runtime class                | hook, and per runtime class for objects |
| [Objective-C](./objc.md#decoders) |  `ObjcDecoderResolver`  | the type encoding or declared type, then the object's runtime class | hook, and per value for objects         |
| [Swift](./swift.md#decoders)      | `SwiftDecoderResolver`  | the type in the method's demangled symbol, and its layout           | hook                                    |

What all of them share, in `HookManager`:

- **Resolved once per hook**, when the hook is installed (`resolveParamDecoders()`), not per call: one decoder for each parameter and one for the return value. A `decoder:` in the settings overrides the default for the type.
- **`slice`**: the decoder says whether it accepts `length` and `offset` (`sliceRoles`), else the hook is skipped. Each is resolved to its source once: a number, the return value (`$ret`), or another parameter, which then gets its own decoder with its own settings, e.g. an `int` for a buffer's length. A negative length that the caller passes for a text (`isTerminatedText` of its decoder) is left out, so the text is read up to its terminator.
- **`direction`** splits the decoders into those that run on enter (`in`, `inout`) and on leave (`out`, `inout`), see [`direction`](../decoders.md#direction-declare-the-time-of-decoding).
- **Debug logs**: with `-vv`, every decoded value is logged as `Decoded [call 42] <target> param #0 'key' (<type>, <decoder>): <value>`; the host colors the logs of one call by its number.

Objective-C hooks hand their C values (e.g. `int`, `BOOL`, `const char *`) to the native decoders, so the native decoders are also the decoders of these values on iOS.

**Sources:**

- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`resolveParamDecoders()`, `resolveDecoderArgSources()`)
- [`decoderResolver.ts`](../../frooky/agent/src/shared/decoders/decoderResolver.ts)

### Names of Apple's Enums

A compiled iOS app has the numbers of a C enum, but not the names of its constants. The host therefore has a table of the enums and options in the iOS SDK, `ios-enums.json`, for [Apple's enums](../decoders.md#ios-hooks-apples-enums) in iOS hooks. It is generated from the SDK's C headers, and its `sdk` field names the SDK version. The host uses it at two points:

| When                                          | Values                                                                                           | What the host does                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| A hook file is loaded, after the schema check | Those whose enum the hook file names, as the declared type or with `enum`                        | Writes the names and values into the hook file's `decoder`, as if you had listed them |
| An event arrives                              | Those whose enum only the event names (type `__C.<enum>`), e.g. of a Swift hook without `params` | Replaces the number by its name, or by a list of names for options                    |

For example, the agent gets `[LAPolicy, policy]` with all constants of `LAPolicy`:

```yaml
- [LAPolicy, policy, { decoder: { constant: { LAPolicyDeviceOwnerAuthentication: 2, ... } } }]
```

- **The agent has no table**, only the constants of the enums that the hook file uses. Without the host, the names in events are missing. An agent built with its hook files gets the first step at build time, from `sdkEnums.js`.
- **`constant` or `bitmask`:** the table marks the enums declared as options, whose values can be combined. They get `bitmask`, the others `constant`. A `decoder` in the hook file overrides this.
- **An enum or constant that isn't in the table**, e.g. of a newer iOS version, has no name: the event keeps the number, and options show the unknown bits in hex. An unknown name in `enum` rejects the hook file. A native hook that declares an unknown enum as a type is skipped, see [Native Hooks: Decoders](./native.md#decoders).

**Sources:**

- [`sdk_enums.py`](../../frooky/runner/sdk_enums.py) (`resolve_enums()`, `name_enums_in_events()`), [`ios-enums.json`](../../frooky/ios-enums.json)
- [`sdkEnums.js`](../../frooky/agent/sdkEnums.js) (agents built with their hook files)

## Stack Traces

Stack traces are off by default: a hook only captures them with `nativeStackTrace: true` or `javaStackTrace: true` (Java frames). Each platform has its own `PlatformStackTrace`:

| Hook kind                             | Native frames                                                           | Java frames                    | Unsafe calls checked                                                 |
| ------------------------------------- | ----------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------- |
| [Native](./native.md#stack-traces)    | from the call's CPU context                                             | Android, from `targetReady` on | `signal-stack`, `linker-busy` (Android), `low-stack`, `before-ready` |
| [Java](./java.md#stack-traces)        | none, a Java hook has no CPU context                                    | yes                            | `signal-stack`, `linker-busy`, `before-ready`                        |
| [Objective-C](./objc.md#stack-traces) | from the call's CPU context, or from inside the swizzled implementation | none                           | `signal-stack`, `low-stack`                                          |
| [Swift](./swift.md#stack-traces)      | from the call's CPU context                                             | none                           | `signal-stack`, `low-stack`                                          |

A stack walk runs on the app's thread and stack, inside the hooked call. In some calls it can crash or hang the app, e.g. on a small signal stack or while another thread holds the linker's lock. Instead of capturing no stack traces at all, frooky checks every call that needs one (`detectUnsafeContext()`) and only leaves out the frames whose walk is unsafe in that call, see [Native Hooks: Stack Traces](./native.md#stack-traces). The event's `stackTrace` then gets a `skipped` field with the reason, see [Skipped Stack Traces](../filters-and-stack-traces.md#skipped-stack-traces).

Native frames are symbolized with `DebugSymbol.fromAddress()`, e.g. `-[NSURLSession dataTaskWithRequest:] (CFNetwork:0x1a2b3c)` on iOS, where Objective-C and Swift methods are native code and show up by their symbols.

**Sources:**

- [`platformStackTrace.ts`](../../frooky/agent/src/shared/platformStackTrace.ts)
- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts), [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/gum/nativeStackTrace.ts), [`unsafeContext.ts`](../../frooky/agent/src/gum/unsafeContext.ts)

## Collecting Events

Hooks run on the app's threads, so recording a call must not wait for the host. A hook only decodes the call's values into a plain JavaScript object and adds it to a queue in the agent. Sending happens in batches, separately from the calls.

### Capture an Event

A recorded call goes through the same steps for every hook kind. Only the hooks that pass their filters get to the next step:

1. **Re-entry guard:** `enterHookCode()` marks the thread as running hook code. A hooked function or method that frooky's own code calls on this thread, e.g. `toString()` while decoding a Java object, `-description` while decoding an Objective-C object, or `readlink` in `decoder: fd`, runs without its hooks, which would otherwise recurse until the stack overflows. All hook kinds share the guard.
2. **On enter:** the `callerFilter`, the `in` and `inout` arguments, decoded and checked against their `argFilter`, and the stack trace if the hook needs one, after checking for an [unsafe context](#stack-traces). The order differs a little by kind, see each page's "Capture" section.
3. **The original runs:** a native function, an Objective-C method or a Swift method returns to the Interceptor; a Java dispatcher or a swizzled Objective-C implementation calls the original method once for all hooks.
4. **On leave:** the return value is decoded first, as an `out` argument with `slice: { length: $ret }` needs it, then the `out` and `inout` arguments, the `out` ones checked against their `argFilter`. A hook that has neither a return value nor `out` or `inout` arguments to decode records its event on enter and has no leave step.
5. **Event:** `addEventToLog()` creates the event (`NativeHookEvent`, `JavaHookEvent`, `ObjcHookEvent` or `SwiftHookEvent`) with the decoded values, the stack trace and the time, pushes it to the event cache, and counts it and its decoding time on the hook for the [hook statistics](../cli.md#hook-statistics).

A failing decoder drops the call with an error log, but never the app's call: the original function or method still runs and returns its value. An exception the Java method throws, or the error a Swift method throws, is recorded in the event's `exception` field.

**Sources:**

- [`hookCodeGuard.ts`](../../frooky/agent/src/shared/hook/hookCodeGuard.ts)
- [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`decodeArgs()`, `argFilter`)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`addEventToLog()`)

### Sending Event Batches to the Host

```mermaid
sequenceDiagram
    participant H as Hook (app thread)
    participant S as EventSender
    participant J as Frida JS thread
    participant Host

    H->>S: push(event)
    alt 200 events queued
        S->>J: schedule immediate flush
    else every 100 ms
        J->>S: flush what is queued (timer)
    end
    J->>Host: send(): one NDJSON string per batch
    Host->>Host: write to output.ndjson,<br/>update the status bar, print (-e)
```

`EventSender` buffers events in a bounded queue (up to 10,000 events). `push()` is O(1) and never serializes or calls `send()` on the caller's thread: as soon as 200 events are queued, it schedules a coalesced flush on Frida's JS thread, and a periodic timer flushes whatever is queued every 100 ms. What costs time and can wait, e.g. the text of the ID and the timestamp the name of the hooked method and the frames of a [Java stack trace](./java.md#stack-traces), is only produced then. Each batch is one NDJSON string, one JSON object per line. A hook event writes its own line (`HookEvent.toJsonText()`): the fields that name the hooked method or function are the same for every event of a hook, so their text is only built once. Empty structural fields are left out unless the host asks to keep them (`keepEmptyFields`). If sending fails, the batch stays at the front of the queue and is retried on the next interval tick. Before unload, `FrookyAgent.prepareDetach()` flushes pending app-thread logs and remaining buffered events synchronously on the JS thread and stops the sender.

All threads share one JavaScript lock, so sending and recording take turns. Three limits keep this fair when the app calls hooks faster than frooky can record or send their events:

- **A flush sends for 5 ms at most**, then lets the app's threads run and continues with the next batch, however many events are queued. The last flush before unload sends everything.
- **Once the queue is half full, every event pauses the app's thread that recorded it for 1 ms.** The pause releases the lock, so the JS thread gets to send. Without it, several busy threads can keep the lock among themselves until the queue is full. If the queue still gets full, new events are dropped and an error log says how many.
- **Above 15,000 events per second, all threads that record events pause for 1 ms every 20 ms.** A thread that waits for the lock takes longer to wake up than a busy one to take the lock again, so a thread that rarely calls a hook, e.g. the UI thread, would otherwise wait much longer than its turn.

Progress reports (at most every 250 ms) and crash reports are separate messages. On the host, the message handler writes every batch to `output.ndjson` as it arrives, then updates the status bar and, with `-e`/`--print-events`, queues the events for a thread of their own that prints them, so a slow terminal never holds up Frida's thread. That thread prints up to 50 events with one write, as a thread that writes to the terminal all the time keeps Python's interpreter lock from the one that writes the file (see [Printing Events to the Terminal](../output.md#printing-events-to-the-terminal)). See [Output Format](../output.md) for the events themselves.

**Sources:**

- [`eventSender.ts`](../../frooky/agent/src/shared/event/eventSender.ts) (event batches)
- [`defaultValues.ts`](../../frooky/agent/src/shared/defaultValues.ts) (`SEND_BATCH_SIZE`, `SEND_INTERVAL_MS`, `MAX_EVENT_QUEUE_SIZE`, `FLUSH_BUDGET_MS`, `PAUSE_MS`, `BREAK_INTERVAL_MS`, `BUSY_EVENTS_PER_MS`, `PROGRESS_INTERVAL_MS`)
- [`entryPoint.ts`](../../frooky/agent/src/shared/entryPoint.ts) (progress and crash messages)
- [`messages.py`](../../frooky/runner/messages.py) (agent messages, `output.ndjson`)

## Crash Reporter

`installCrashReporter()` installs Frida's exception handler (`Process.setExceptionHandler()`) when the agent starts, on both platforms. It runs in the signal handler, usually on the thread's 32KB signal stack, for every native exception, including the many access violations ART raises and handles itself on Android (implicit null and suspend checks, stack walks). So it decides first, by comparing addresses, whether an exception is worth reporting: an abort, illegal instruction or arithmetic error always, an access violation only if the faulting instruction is in hooked code: a module with a native, Objective-C or Swift hook, or a hook's code outside any module. Only then does it walk the stack (fuzzy backtracer, up to 16 frames) and symbolize the frames, which would overflow the signal stack under QuickJS.

Each hook manager whose hooks have native code keeps a `HookedCodeIndex` of its installed hooks (`HookManager.crashHookLookup()`), and `FrookyAgent.reportCrashes()` combines them. An index keeps the ranges of its hooked modules, counted per hook, and of its hooks' code outside these modules in arrays that installing and removing a hook update, so the decision in the signal handler is a loop of address comparisons that allocates nothing. What a hook adds:

| Hook                                         | Module                                                                       | Code of the hook                                                                                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native                                       | the module of the hooked function                                            | the 16 bytes the Interceptor patched                                                                                                                       |
| Objective-C, hooked with the Interceptor     | the module of the method's implementation (IMP)                              | the 16 bytes the Interceptor patched                                                                                                                       |
| Objective-C, [swizzled](./objc.md#swizzling) | the module of the method's original implementation, which the callback calls | the first 16 bytes of the `NativeCallback` the method points to, which is in no module, e.g. for a thread that jumps into a callback after it was released |
| Swift                                        | the module of the method                                                     | the 16 bytes the Interceptor patched                                                                                                                       |
| Java                                         | none                                                                         | none                                                                                                                                                       |

Java hooks add nothing. Their replacements are JavaScript that frida-java-bridge calls from ART, so their native frames are in `libart.so`, the Frida agent, and the app's compiled or JIT code, where ART raises and handles access violations itself. A Java method has no code of its own that a fault could point to, and taking these modules as hooked would report ART's own faults. A Java exception that a hook throws isn't a native exception at all; the host points to `adb logcat -b crash` for it.

The report names the frames that lie in a module or in a hook's code, the installed hooks in these modules and code (`hooks`), and, for each frame, the hook whose function contains it: the frame is in the hook's code, or has the same symbol as the hooked function or method implementation. The symbol of the hooked function is looked up on the first crash and kept. Implementations without a module, e.g. those the ObjC bridge creates for a class registered at run time, are found by their code only. On iOS, a module with an Objective-C or Swift hook is often a system framework, e.g. Foundation: an access violation that is handled there is reported too, and takes the one report. It is sent once, and the handler returns `false`, so ART's fault handler or the default handler still handles the exception. Frida's own crash report, with the `detached` signal, is empty for some crashes, e.g. ART aborting after a JNI error, and doesn't name hooks.

Under V8, an installed exception handler makes a hook on e.g. libc's `strlen` crash the app with a `SIGTRAP` inside Frida's agent, even if the hook is never called. So the crash reporter isn't installed under V8.

**Sources:**

- [`crashReporter.ts`](../../frooky/agent/src/shared/crashReporter.ts)
- [`hookedCodeIndex.ts`](../../frooky/agent/src/gum/hookedCodeIndex.ts) (hooked modules and code of one hook manager)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`reportCrashes()`), [`hookManager.ts`](../../frooky/agent/src/shared/hook/hookManager.ts) (`crashHookLookup()`)
- [`nativeHookManager.ts`](../../frooky/agent/src/native/hook/nativeHookManager.ts), [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts), [`swiftHookManager.ts`](../../frooky/agent/src/ios/swift/hook/swiftHookManager.ts) (what each hook adds to its index)

## Self-Termination Reporter

With `-v` or `-vv`, the host passes `reportSelfTermination` to `initFrookyAgent()`, and `watchSelfTermination()` attaches to the C library functions that end a process, before any hook file is loaded. The listener is a CModule that drops calls for other processes, harmless signals and calls in a forked child in native code: a child only has the thread that forked, so it would hang if another thread held the JavaScript lock at the fork.

For a call that ends the app, the agent captures the stack, then sends pending logs, queued events and the report on Frida's JS thread. The app's thread waits for the host's `selfTerminationReceived` message, at most 500 ms, and then goes on. Each signal, and an exit, is reported once. Frida's backtracer needs a CPU context that a CModule listener can't pass on, so the native frames come from the frame pointers. Frames of ART are left out, as they only lead to the Java stack and the first symbol lookup takes ~400 ms.

On an iPhone without a jailbreak, CModule can't compile, so the filter and the wait run in JavaScript (`watchInJs()`). The waiting thread polls with `Thread.sleep()`, which releases the JavaScript lock for the thread that sends the report. Only calls through the imports of the app's own binaries are seen there, see [frooky on iOS](../ios.md#missing-events).

**Sources:**

- [`selfTermination.ts`](../../frooky/agent/src/gum/selfTermination.ts)
- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`reportSelfTermination()`)

## User Scripts

Each script passed with `-l` is compiled with Frida's compiler (`frida.Compiler`) into one IIFE, also a `.js` file. The bridges (`frida-java-bridge`, `frida-objc-bridge`, `frida-swift-bridge`) are left as externals, so their imports become `require()` calls. The scripts are loaded in the order of the command line, after the agent's script is loaded and before it is initialized:

1. A script that uses a bridge the agent of the target platform provides (`uses_agent_bridge()` on the host, with the platform `detect_platform()` found on attaching) runs in the agent's script (the `loadUserScript` RPC, `Script.evaluate()`). On Android, that is a script that imports `frida-java-bridge` or uses the global `Java`; on iOS, a script that imports `frida-objc-bridge` or `frida-swift-bridge` or uses the global `ObjC` or `Swift`. It receives the agent's bridges wrapped in a Proxy supporting default (`import Java`), named (`import { Java }`), bound method (`import { perform, use }`), and CommonJS imports, alongside its own `console`, `send` and `rpc`: its output goes to the host tagged with its name, and its `rpc.exports` don't replace the agent's.
2. Any other script is loaded as its own Frida script, with its own JS lock. Its imports of a bridge stay `require()` calls, which fail there (`Dynamic require of "frida-objc-bridge" is not supported`), e.g. a script that imports `frida-objc-bridge` on Android.

Scripts that use Java share the agent's bridge because frida-java-bridge doesn't support two copies of itself replacing the same method: each copy only knows its own replacements, so a call of the original from one copy's replacement runs the other copy's, and back, until the stack overflows. `Java.perform()` in a spawned app replaces `ActivityThread.handleBindApplication()`, so with a second bridge, a script calling `Java.perform()` would crash every spawned app. With one bridge, a method has one replacement: the one installed later replaces the other. frooky warns when loading a `-l` script that uses `frida-java-bridge`, and warns when it installs a hook on a method that is already hooked (`method.implementation !== null`).

The iOS agent's `loadUserScript` does the same for `frida-objc-bridge` (always) and `frida-swift-bridge` (`4.0.0-preview.1` preview, if the script mentions `Swift`, which loads the agent's Swift bridge), so a script and the agent share the classes and replaced methods. A script of its own couldn't import the bridges at all. frooky doesn't warn on iOS: the agent reads the implementation (IMP) of an Objective-C method when it installs the hook, after the `-l` scripts have run, so it hooks a script's replacement (`method.implementation = ...`) and both run. A script that replaces a method later, e.g. in a `setTimeout()`, replaces a hook frooky swizzled (where the Interceptor can't patch the method) and bypasses one it attached to with the Interceptor unless the replacement calls the original.

**Sources:**

- [`config.py`](../../frooky/runner/config.py) (`compile_user_script()`, `AGENT_BRIDGES`, `uses_agent_bridge()`, `load_user_scripts()`)
- [`userScript.ts`](../../frooky/agent/src/shared/userScript.ts) (`runUserScript()`)
- [`entryPoint.ts`](../../frooky/agent/src/shared/entryPoint.ts), [`android/platform.ts`](../../frooky/agent/src/android/platform.ts), [`ios/platform.ts`](../../frooky/agent/src/ios/platform.ts) (`loadUserScript`)
- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts) (install-time warning for already-hooked methods)

## JavaScript Runtimes

Frida runs the agent and the user scripts in QuickJS (default) or V8 (`--runtime v8`). A hook's JavaScript code runs on the thread that called the hooked function:

- **QuickJS** interprets the code on that thread's native stack, so deep JavaScript calls, e.g. while decoding nested values, use the app thread's stack. On a thread with a small stack or on a signal stack, this can overflow it.
- **V8** keeps more of its state on its own heap and uses less of the calling thread's stack. It needs more memory and starts slower. It calls `memset` and `clock_gettime` itself while it runs a hook, so hooks on them are [blocked](./native.md#danger-zone-blocked-native-functions), and the [crash reporter](#crash-reporter) is off.

## Detaching

When frooky exits, the host calls `prepareDetach` before it unloads the agent. Each hook manager prepares its own unload (`HookManager.prepareDetach()`): the Java hook manager reverts every hooked overload and waits up to 3s until no thread is inside a replacement, as unloading the agent would free them all at once (see [Java Hooks: Unhooking](./java.md#unhooking)). The Objective-C hook manager does the same for swizzled methods: it points each one at its original implementation again and waits up to 3s until no thread is inside frooky's `NativeCallback` of it, as unloading the agent frees the callbacks (see [Objective-C Hooks: Swizzling](./objc.md#swizzling)). Afterwards, neither hooks an overload or swizzles a method. Otherwise the native, Objective-C and Swift hook managers do nothing there: Frida detaches the Interceptor listeners when the script unloads. Then `FrookyAgent` flushes the pending logs and the queued events and stops the event sender.

**Sources:**

- [`FrookyAgent.ts`](../../frooky/agent/src/FrookyAgent.ts) (`prepareDetach()`)
- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts) (`prepareDetach()`)
- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`prepareDetach()`), [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (`restoreAll()`)

## Performance

[`benchmark_hooks.py`](../develop.md#benchmarks) measures what a hooked call costs on the thread that calls the method or function. The times are the median of 5 rounds on one thread that does nothing but call the target, with QuickJS and Frida 17.32.1 in December 2026. The devices are Android 16 emulators with frida-server, and an iPhone without a jailbreak and the iOS Simulator, both with iOS 27.3 and Frida Gadget. Compare the rows of one column, not the columns: emulators and phones differ. [Performance](../startup-and-stability.md#performance) says what this means for your hooks.

| Native hook, time per call                               | Android arm64 (µs) | Android x86_64 (µs) | iPhone (µs) | iOS Simulator (µs) |
| -------------------------------------------------------- | -----------------: | ------------------: | ----------: | -----------------: |
| Frida alone, empty `onEnter`                             |               0.76 |                0.38 |        0.16 |               0.31 |
| No `params`                                              |               4.49 |                3.06 |        3.98 |               4.49 |
| An `int`                                                 |               6.42 |                4.63 |        5.62 |               6.07 |
| An `int` and a return value                              |               10.7 |                7.45 |        7.63 |               9.13 |
| An `int`, events sent to the host                        |               15.2 |                7.94 |        9.46 |               12.5 |
| A `char *` of 16 bytes                                   |               11.8 |                9.08 |        8.38 |               11.0 |
| A `char *` of 1000 bytes                                 |               47.8 |                34.6 |        29.6 |               40.0 |
| An `int`, `nativeStackTrace`                             |               22.2 |                30.2 |        11.3 |               14.1 |
| Dropped by an `argFilter`                                |               6.01 |                3.95 |        3.48 |               4.82 |
| Dropped by an `argFilter` after a `char *` of 1000 bytes |               6.05 |                4.10 |        3.64 |               4.76 |
| Kept by a `callerFilter`                                 |               8.67 |                5.98 |        5.83 |               7.36 |
| Dropped by a `callerFilter`                              |               0.27 |                0.20 |        0.78 |               0.19 |
| Dropped by one that matches all other modules            |               0.53 |                0.54 |        1.61 |               0.98 |
| Dropped by one, hook with `nativeStackTrace`             |               1.75 |                1.09 |        0.77 |               1.19 |

| Java hook, time per call                              | Android arm64 (µs) | Android x86_64 (µs) |
| ----------------------------------------------------- | -----------------: | ------------------: |
| Frida alone, calls the method                         |               27.1 |                17.1 |
| A `String` of 16 characters                           |               51.7 |                32.7 |
| A `String` of 16 characters, events sent to the host  |               69.4 |                50.4 |
| A `String` of 1000 characters                         |               58.0 |                38.9 |
| `javaStackTrace`                                      |               75.5 |                47.1 |
| `javaStackTrace`, deep stack                          |               91.1 |                66.8 |
| Dropped by an `argFilter`                             |               42.1 |                26.5 |
| Dropped by an `argFilter`, hook with `javaStackTrace` |               41.0 |                25.4 |
| Dropped by an `argFilter`, hook with a `callerFilter` |               40.4 |                25.7 |
| Kept by a `callerFilter`, matches the direct caller   |               86.6 |                61.9 |
| Dropped by a `callerFilter`                           |               63.8 |                40.0 |
| Dropped by a `callerFilter`, deep stack               |               81.9 |                55.3 |

| Objective-C or Swift hook, time per call                             | iPhone (µs) | iOS Simulator (µs) |
| -------------------------------------------------------------------- | ----------: | -----------------: |
| Objective-C, an `int`                                                |        10.8 |               12.5 |
| Objective-C, an `NSString` of 16 characters                          |        13.3 |               18.0 |
| Objective-C, an `NSArray` of 2 strings                               |        26.2 |               35.9 |
| Objective-C, an `int`, `nativeStackTrace`                            |        20.7 |               20.6 |
| Objective-C, dropped by a `callerFilter`                             |        2.05 |               0.20 |
| Objective-C, dropped by an `argFilter`, hook with `nativeStackTrace` |        6.32 |               6.92 |
| Swift, dropped by an `argFilter`, hook with `nativeStackTrace`       |        6.45 |               8.33 |
| Swift, an `Int` and a return value                                   |        11.6 |               14.0 |
| Swift, an `Int?` and a return value                                  |        13.1 |               15.1 |
| Swift, a `String` of 16 characters and a return value                |        21.4 |               25.6 |
| Swift, a `Data` of 16 bytes and a return value                       |        20.6 |               23.7 |
| Swift, a `Data` of 1000 bytes and a return value                     |        59.7 |               86.2 |
| Swift, a `[String]` of 2 and a return value                          |        22.8 |               27.7 |
| Swift, an `Int` and a return value, `nativeStackTrace`               |        18.7 |               22.0 |
| Swift, dropped by a `callerFilter`                                   |        0.96 |               1.49 |

Where the time goes:

- **JavaScript:** a hook's code runs in an interpreter on the app's thread, and only one thread at a time, so other threads that call a hooked function wait. That's why a `callerFilter` in C (0.2 µs) is so much cheaper than one in JavaScript, as on an iPhone without a jailbreak (0.8 µs) or with `nativeStackTrace`.
- **Number of modules in a `callerFilter`:** a filter that matches many modules, e.g. with a regular expression, compares the return address with more ranges. `not` alone makes no difference, see [Caller Filters](#caller-filters).
- **Values:** an integer is read from a register, a C string of 1000 bytes adds 20-35 µs. Decoding a Java object other than a `String` calls its methods, e.g. `toString()` or getters, whose own time comes on top.
- **Java hooks:** about half of the time of a plain hook is Frida's, which replaces the method and wraps its arguments. Capturing the Java stack adds 15-30 µs to the call. Reading its frames takes longer and grows with the depth of the stack: with `javaStackTrace`, that happens when the event is sent and isn't in the times above. A `callerFilter` looks up the methods by their addresses, and only reads the frames during the call for a method it doesn't know yet.
- **Native stack traces:** a frame costs about 35 µs the first time its address shows up and little afterwards, as its symbol is [cached](#caching). The benchmark measures the latter.
- **Swift hooks:** the times are those of methods that only take and return integers, `Bool`, `Double`, `Float`, `String`, `Data`, arrays, or optionals of these. All others go through the Swift bridge, which adds about 35 µs per call, and values that frooky decodes with its help take longer too, see [Swift Hooks](./swift.md#install-the-hook).
- **First call on a thread:** takes longer, e.g. 10-60 µs for a plain native hook and 0.1-0.5 ms for a Java hook.
- **Sending the events** happens on Frida's JS thread, but it takes turns with the hooks, which is why it shows up in the time of a call.

[`benchmark_load.py`](../develop.md#benchmarks) measures what happens when the app calls hooks as often as it can, which no app does for long. frooky dropped no events in any of these cases:

| Several threads call one hook without a pause | Android arm64 (events/s) | Android x86_64 (events/s) | iPhone (events/s) | iOS Simulator (events/s) |
| --------------------------------------------- | -----------------------: | ------------------------: | ----------------: | -----------------------: |
| Native, an `int`, 1 thread                    |                   56,000 |                    90,000 |           107,000 |                   81,000 |
| Native, an `int`, 4 threads                   |                   46,000 |                    78,000 |            93,000 |                   69,000 |
| Native, a `char *` of 1000 bytes, 4 threads   |                   11,000 |                    20,000 |            25,000 |                   17,000 |
| Java, a `String` of 16 characters, 4 threads  |                    7,000 |                    14,000 |                 - |                        - |
| Java, `javaStackTrace`, 4 threads             |                    4,000 |                     7,800 |                 - |                        - |
| Objective-C, an `int`, 4 threads              |                        - |                         - |            52,000 |                   40,000 |
| Swift, an `Int`, 4 threads                    |                        - |                         - |            52,000 |                   38,000 |

More threads don't record more events, as they share the JavaScript lock. Another thread that calls the hook every 5 ms meanwhile waits 1-10 ms in most calls, and 20-100 ms in some. With strings of 1000 bytes, it waits about 40 ms in most calls on the iPhone and the x86_64 emulator.

## Caching

A hook runs inside the app's call, often thousands of times per second, and every lookup it repeats there slows the app down. So frooky resolves what it can once, when the hook file is loaded or the hook is installed, and caches what can only be looked up while the hook runs. These caches are shared by all hook kinds; each page lists its own:

| What                                                                  | Cached per                                        | Where                                         |
| --------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------- |
| Class, type or module lookup                                          | class, type or module, for all hooks that name it | each hook manager's `resolveHooks()`          |
| Decoders, `slice` sources and `argFilter` conditions                  | hook, when it is installed                        | `HookManager.resolveParamDecoders()`          |
| `callerFilter` conditions                                             | hook                                              | `compileCallerFilter()`, `NativeCallerFilter` |
| Symbol of a native stack frame (`DebugSymbol.fromAddress()`, ~35 µs)  | return address, up to 10,000                      | `nativeStackTrace.ts`                         |
| JSON text of the event fields that name the hooked method or function | hook                                              | `HookEvent.toJsonText()`                      |
| Stack bounds of a thread, for `low-stack`                             | thread ID, up to 4,096                            | `unsafeContext.ts`                            |

Most caches live as long as the agent. The per-hook ones go with the hook when it is unhooked, e.g. on a [reload](#keeping-hooks-current). The caches that grow with the app's addresses and threads are cleared once they reach their limit.

- [Native Hooks: Caching](./native.md#caching)
- [Java Hooks: Caching](./java.md#caching)
- [Objective-C Hooks: Caching](./objc.md#caching)
- [Swift Hooks: Caching](./swift.md#caching)
