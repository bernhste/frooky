# Startup and Stability

How to record an app from its first instruction, keep it fast while it is hooked, and find out why it ended.

<!-- TOC -->

- [Early Hooking](#early-hooking)
  - [Spawn vs. Attach](#spawn-vs-attach)
  - [Early Hooking on Android](#early-hooking-on-android)
    - [`targetReady`](#targetready)
    - [`installEarly: true`](#installearly-true)
  - [Early Hooking on iOS](#early-hooking-on-ios)
- [Performance](#performance)
- [Low-Level Functions](#low-level-functions)
  - [Blocked Functions](#blocked-functions)
- [Native Crash Reporter](#native-crash-reporter)
- [Why the Session Ended](#why-the-session-ended)
  - [Apps That End Themselves](#apps-that-end-themselves)

<!-- /TOC -->

## Early Hooking

Many checks run while the app starts: anti-tampering, root and Frida detection, integrity checks, or code that unpacks libraries. To record them, the hooks must be installed first.

### Spawn vs. Attach

- **Spawn (`-f`)** starts the app suspended, installs the hooks and resumes it. Use it to record the startup.
- **Attach (`-N`, `-n`, `-p`, `-F`)** hooks an app that already runs. Its startup isn't recorded.

When attaching, frooky installs the hooks right away. When spawning, it depends on the platform:

| Platform                             | Hooks on what is already loaded                              | `targetReady` | `installEarly` |
| ------------------------------------ | ------------------------------------------------------------ | :-----------: | :------------: |
| [Android](#early-hooking-on-android) | Java framework classes right away, the rest at `targetReady` |      ✅       |       ✅       |
| [iOS](#early-hooking-on-ios)         | Right away                                                   |       -       |   No effect    |

### Early Hooking on Android

Android starts the Java runtime and the framework before the app's own code. frooky waits for the end of this phase, `targetReady`, unless a native hook sets `installEarly: true`.

#### `targetReady`

`targetReady` is the point in the startup of a spawned Android app at which its own code is loaded and about to run: the class loader exists, and the `Application` class comes next. By default, frooky waits for it with everything that isn't possible or safe before:

| What waits                                      | Why                                                                                       |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Java hooks on the app's own classes             | Only the app's class loader finds them                                                    |
| Native hooks without `installEarly: true`       | Hooks on functions like `read` or `close` can deadlock the runtime while it starts        |
| Java frames in the stack traces of native hooks | Walking the Java stack of a thread that is still attaching to the Java VM crashes the app |

Java hooks on framework classes, e.g. `javax.crypto.Cipher`, are installed before the app is resumed.

**For most apps, you lose nothing by waiting.** An app usually loads its native libraries after `targetReady`, and frooky hooks them while they load, before their constructors and `JNI_OnLoad` run. See [`02_calls_while_loading.yaml`](./examples/android/native/08_early_hooking/02_calls_while_loading.yaml).

#### `installEarly: true`

With this setting, native hooks don't wait for `targetReady`:

```yaml
hookCollections:
  - module: libstartupFactory.so
    settings:
      installEarly: true
    hooks:
      - symbol: startup_step
```

You need it for what runs before `targetReady`:

- **The app's component factory** (`android:appComponentFactory` in the manifest), the earliest code of an app, and the libraries it loads. frooky warns if a library you hook was loaded that early, so you don't have to check first.
- **The startup of the runtime and the framework**, e.g. the files they open for the app.

It only matters when spawning, and has no effect on Java hooks. When you use it:

- **Give frequent libc functions a `callerFilter`**, e.g. `open`, `read` or `malloc`. Otherwise the hooks also run on the threads of the runtime and the linker, which can deadlock the app. A `not` filter isn't enough, as it lets code outside any module through. frooky warns about both.
- **Expect no Java frames** before `targetReady`, see [Skipped Stack Traces](./filters-and-stack-traces.md#skipped-stack-traces).
- **Hook the loader with care.** A hook on `android_dlopen_ext` shows which libraries the app loads, but can break loads across linker namespaces.

See [`04_before_target_ready.yaml`](./examples/android/native/08_early_hooking/04_before_target_ready.yaml) for an app with a component factory, and [Native Hooks: Timing on Android](./under-the-hood/native.md#timing-on-android) in Under the Hood for what can be hooked when.

### Early Hooking on iOS

iOS has no `targetReady`, and `installEarly` has no effect. frooky installs every hook as soon as its class, type or module is loaded:

- **Already loaded**, e.g. the app's main executable and the frameworks it links: right away, before a suspended app is resumed.
- **Loaded later:** native hooks while the module loads, before its initializers run. Objective-C and Swift hooks follow shortly after, so they can miss the first calls.

Only a jailbroken iPhone starts apps suspended. See [Timing](./ios.md#timing) for the Simulator and Frida Gadget, and for the delay of Objective-C and Swift hooks.

## Performance

The app waits while frooky records a call. What matters is **how often** the hooked method or function is called.

| What happens to a call                                            | Time per call (µs)                               | 10% of a CPU core at about (calls/s) |
| ----------------------------------------------------------------- | ------------------------------------------------ | :----------------------------------: |
| A `callerFilter` drops it (native, Objective-C and Swift hooks)   | 0.2-3                                            |            30,000-500,000            |
| A native, Objective-C or Swift hook records it with simple values | 5-20                                             |                5,000                 |
| A Java hook records it with simple values                         | 30-75                                            |                1,300                 |
| A native, Objective-C or Swift hook drops it by an `argFilter`    | 4-8                                              |                15,000                |
| A Java hook drops it by an `argFilter`                            | 25-40                                            |                3,000                 |
| A Java hook checks a `callerFilter`                               | 40-90                                            |                1,100                 |
| A Java hook also records a stack trace                            | 50-100, and as much again when the event is sent |                 500                  |

These are orders of magnitude, as devices differ. [Performance](./performance.md) has the measured time per call and the events per second, and [Additional Performance Measurements](./under-the-hood/performance.md) how long the app's threads wait, the startup, memory, and the devices.

If the app gets slow, press `s` to see which hook records or filters the most calls, see [Hook Statistics](./cli.md#hook-statistics). [Tips for Optimal Performance](./performance.md#tips-for-optimal-performance) says what makes this hook faster, and how much each tip saves.

## Low-Level Functions

Functions such as `open`, `read`, `write`, `mmap`, `malloc`, `free` or `memcpy` need care, as everything in the process calls them:

- **Crashes:** they often run on small stacks (512KB-1MB) or in signal handlers (32-64KB), which the hook or a stack walk can overflow (`SIGSEGV` / `SEGV_ACCERR`).
- **Hangs:** `javaStackTrace` in a native hook enters the Java VM. If the caller holds a lock that the VM waits for, the app stops responding.
- **Slowdowns:** thousands of calls per second add up, see [Performance](#performance).

So for these functions:

1. **Set a `callerFilter`** to the app's own libraries, e.g. `{ equals: libapp.so }`.
2. **Leave stack traces off.**
3. **Leave `installEarly` off** (Android), unless you need it.
4. **Add an `argFilter`**, e.g. `{ startsWith: /data/ }` on a path. It is checked before a stack trace is captured.
5. **Try [V8](./cli.md#javascript-runtime-quickjs-or-v8)** (`--runtime v8`), which uses less of the stack.

See [`03_low_level_functions.yaml`](./examples/android/native/05_hook_settings/03_low_level_functions.yaml).

### Blocked Functions

Some hooks always break the app. frooky skips them, or leaves out their stack traces, and logs a warning.

**Native functions:**

| Function                                     |  Platforms   | Blocked               | Why                                                                                           |
| -------------------------------------------- | :----------: | --------------------- | --------------------------------------------------------------------------------------------- |
| `pthread_getspecific`, `pthread_setspecific` | Android, iOS | Hook                  | Frida uses them itself, so the app hangs                                                      |
| `dlopen` (`libdl.so`)                        |   Android    | Hook                  | The hook changes the caller's address, so the linker picks the wrong namespace and loads fail |
| `memset`, `clock_gettime`                    | Android, iOS | Hook, with V8         | V8 calls them while it runs a hook, so the app crashes (`SIGTRAP`)                            |
| `sigprocmask`                                |   Android    | Stack traces          | ART calls it where a stack walk crashes the app (`SIGSEGV`)                                   |
| `mmap` with `installEarly: true`             |   Android    | Stack traces, with V8 | A stack trace before `targetReady` stalls the startup                                         |

Except for `dlopen`, these are the functions of the C library. They were measured on Android and are blocked on iOS as a precaution. frooky doesn't detect them in a hook by `offset`.

**Java methods**, with all overloads unless one is named:

| Method                                                                             | Why                                                                       | Hook instead                                  |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| `java.lang.String.$init`                                                           | ART replaces these constructors, so the hook never runs or aborts the app | `newStringFrom*` of `java.lang.StringFactory` |
| `java.lang.Object.$init`                                                           | Runs on every allocation, which destabilizes ART                          |                                               |
| `java.lang.Object.getClass`                                                        | frida-java-bridge calls it itself, so the hook recurses endlessly         |                                               |
| `java.lang.Class.forName(java.lang.String)`                                        | The caller changes, so it doesn't find the app's classes                  | The overload with a `ClassLoader`             |
| `java.lang.System.loadLibrary`                                                     | The caller changes, so it doesn't find the app's libraries                |                                               |
| `newUpdater` of the `Atomic*FieldUpdater` classes in `java.util.concurrent.atomic` | The caller changes, so it throws on private fields                        |                                               |
| `dalvik.system.VMStack.getStackClass2`, `sun.reflect.Reflection.getCallerClass`    | They return the wrong caller because of the hook                          |                                               |

A hook on every overload, e.g. `- forName`, only leaves out the blocked one.

[Blocked Native Functions](./under-the-hood/native.md#danger-zone-blocked-native-functions) and [Blocked Java Methods](./under-the-hood/java.md#danger-zone-blocked-java-methods) in Under the Hood explain each one.

## Native Crash Reporter

If native code crashes the app (`SIGSEGV`, `SIGBUS`, `SIGABRT`, `SIGILL` or `SIGFPE`), frooky logs the reason, the backtrace and the hooks involved:

- **If the crash is in a hooked function or method**, frooky names the hook, e.g. `libfoo.so+0x1a2b4` or `-[NSUserDefaults setObject:forKey:]`. Otherwise it names the hooks in the modules on the crashing stack.
- **An access violation** is only reported if it happens in a module with a hook, as ART causes and handles many itself. On iOS, hooked methods are often in system frameworks, so an access violation that is handled there is reported too.
- **Java hooks** aren't named, and a Java exception isn't a native crash. On Android, `adb logcat -d -b crash` has the full report.
- **With V8**, the reporter is off. Frida still reports the signal.

See [Crash Reporter](./under-the-hood/README.md#crash-reporter) in Under the Hood.

## Why the Session Ended

With `-v`, frooky logs what it knows when the app ends or the connection is lost. If the app ended itself, it also logs the call and its stack trace:

```text
INFO   The app tries to end itself: kill(19240, SIGKILL)
       Java stack trace:
         android.os.Process.sendSignal (Process.java:-2)
         android.os.Process.killProcess (Process.java:1377)
         org.owasp.mastestapp.MastgTest.<init> (MastgTest.kt:22)
         ...
INFO   Session detached: process-terminated (pid 19240), 1.2 s after spawn, 0.6 s after hooks ready
INFO   No crash reported by Frida or the agent
```

`-vv` adds the full crash report, the last message of the agent and the calls that failed. frooky watches `kill`, `tgkill`, `raise`, `exit`, `_exit`, `_Exit` and `quick_exit` of the C library, which `Process.killProcess()`, `System.exit()` and Swift's `exit()` end up in.

- **The app ends slightly later**, usually by about 20 ms for a call from Java code and 400 ms for one from native code, at most 1 s. Meanwhile, frooky saves the last events, which can be lost without `-v`.
- **The app can detect it**, as it can any native hook.
- **An uncaught Java exception** is reported too. Its stack trace contains `RuntimeInit$KillApplicationHandler`.
- **Not reported:** direct system calls, and apps ended by the system or another process. On an iPhone without a jailbreak, only calls from the app's own binaries are reported, see [frooky on iOS](./ios.md#features-that-work-differently).
- **The report names the code that ended the app, not what it detected.** Hook what the app may check, e.g. the files it reads.
- **A hook on the ending call itself**, e.g. `Process.killProcess()`, records no event, as the call never returns.

### Apps That End Themselves

Some apps end themselves when they detect Frida, a rooted device or a changed app. Three options help, and each answers another question:

- **`-v`:** what ended the app, and what did it do before?
- **`-l <script>`:** does the app survive if a script stops the call or the check behind it?
- **`installEarly: true`:** what did native code do before [`targetReady`](#targetready)?

On Android, when frooky spawns the app (`-f`):

| The app ends itself                                                                                                 | No option                         | `-v`                              | `-l`                                  | `-l` and `-v`                          |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------- | --------------------------------- | ------------------------------------- | -------------------------------------- |
| **Before [`targetReady`](#targetready)**<br>Native code, e.g. of the component factory<br>With `installEarly: true` | 💀 Dies<br>❌ events<br>❌ reason | 💀 Dies<br>✅ events<br>✅ reason | 🟢 Survives<br>✅ events<br>❌ reason | 🟢 Survives<br>✅ events<br>✅ reason  |
| **Before [`targetReady`](#targetready)**<br>Native code, e.g. of the component factory<br>Without `installEarly`    | 💀 Dies<br>❌ events<br>❌ reason | 💀 Dies<br>❌ events<br>✅ reason | 🟢 Survives<br>❌ events<br>❌ reason | 🟢 Survives<br>❌ events<br>✅ reason  |
| **After [`targetReady`](#targetready)**<br>Java code while the app starts,<br>e.g. `Application.onCreate()`         | 💀 Dies<br>❌ events<br>❌ reason | 💀 Dies<br>✅ events<br>✅ reason | 🟢 Survives<br>✅ events<br>❌ reason | 🟢 Survives<br>✅ events<br>➖ no call |
| **App is running**<br>An `Activity` is shown,<br>e.g. when you press a button                                       | 💀 Dies<br>❌ events<br>❌ reason | 💀 Dies<br>✅ events<br>✅ reason | 🟢 Survives<br>✅ events<br>❌ reason | 🟢 Survives<br>✅ events<br>✅ reason  |

On iOS, an app that [Frida Gadget holds at launch](./ios.md#apps-that-wait-for-frooky) (`-f re.frida.Gadget`):

| The app ends itself                                                              | No option                         | `-v`                              | `-l`                                  | `-l` and `-v`                          |
| -------------------------------------------------------------------------------- | --------------------------------- | --------------------------------- | ------------------------------------- | -------------------------------------- |
| **Before `main()`**<br>The app's binary loads,<br>e.g. a constructor             | 💀 Dies<br>❌ events<br>❌ reason | 💀 Dies<br>✅ events<br>✅ reason | 🟢 Survives<br>✅ events<br>❌ reason | 🟢 Survives<br>✅ events<br>✅ reason  |
| **After `main()`**<br>While the app starts,<br>e.g. `didFinishLaunching`         | 💀 Dies<br>❌ events<br>❌ reason | 💀 Dies<br>✅ events<br>✅ reason | 🟢 Survives<br>✅ events<br>❌ reason | 🟢 Survives<br>✅ events<br>➖ no call |
| **App is running**<br>The first screen is shown,<br>e.g. when you press a button | 💀 Dies<br>❌ events<br>❌ reason | 💀 Dies<br>✅ events<br>✅ reason | 🟢 Survives<br>✅ events<br>❌ reason | 🟢 Survives<br>✅ events<br>✅ reason  |

If Gadget doesn't hold the app, frooky only attaches after the start, so only the last row applies. `-f` in the Simulator doesn't hold it either, see [Timing](./ios.md#timing).

What the cells mean:

- **Events:** does the output have the hooked calls right before the app ends itself, or would have?
- **Reason:** does frooky log the call that ends the app, e.g. `kill()`, and its stack trace?
- **No call:** the script overrides the check here, not the call that ends the app. The check passes, so the app never calls e.g. `exit()`, and frooky has no reason to log.
- **Without `-v`**, frooky loses the last events if the app dies, as it sends them in batches.

frooky only shows what ends the app. Start with `-v` to see the call and where it comes from. If you need the app to go on, stop that call, or better the check behind it, with your own script:

```javascript
// block_kill.js: the app's kill() returns without ending the app
const kill = Process.getModuleByName("libc.so").getExportByName("kill"); // On iOS: Module.getGlobalExportByName("kill")
Interceptor.replace(kill, new NativeCallback(() => 0, "int", ["int", "int"]));
```

```bash
frooky -U -f com.example.app -v -l block_kill.js hooks.yaml
```

Don't hook a Java method that your script overrides: frooky's hook replaces the script's, and the app ends itself again, see [Scripts With a Bridge](./cli.md#scripts-with-a-bridge).
