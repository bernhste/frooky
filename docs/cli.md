# Command Line

```bash
frooky [device] <app> [options] <hook file>...
frooky --validate <hook file>...
```

frooky takes the same short options as Frida to choose the device and the app, and any number of hook files. `frooky -h` shows the options in the groups below.

<!-- TOC -->

- [Options](#options)
- [While frooky Runs](#while-frooky-runs)
  - [If Nothing Is Recorded](#if-nothing-is-recorded)
- [Watch Mode](#watch-mode)
- [Hook Statistics](#hook-statistics)
- [Custom Scripts](#custom-scripts)
  - [Scripts With a Bridge](#scripts-with-a-bridge)
- [JavaScript Runtime: QuickJS or V8](#javascript-runtime-quickjs-or-v8)

<!-- /TOC -->

## Options

**Hook files:**

| Option           | Description                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `<hook file>...` | One or more [hook files](./hook-files.md)                                                                        |
| `-w`, `--watch`  | Apply changes of the hook files while the app runs, see [Watch Mode](#watch-mode)                                |
| `--validate`     | Check the hook files and exit, without a device and an app, see [File Structure](./hook-files.md#file-structure) |

**App**, exactly one of:

| Option                                   | Description                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `-f`, `--spawn <identifier>`             | Spawn the app, so that its startup is recorded, see [Early Hooking](./startup-and-stability.md#early-hooking) |
| `-N`, `--attach-identifier <identifier>` | Attach to the running app with this package name or bundle ID                                                 |
| `-n`, `--attach-name <name>`             | Attach to the process with this name                                                                          |
| `-p`, `--attach-pid <pid>`               | Attach to the process with this ID                                                                            |
| `-F`, `--attach-frontmost`               | Attach to the frontmost app                                                                                   |

**Device**, at most one of `-U`, `-D`, `-H` and `-R`:

| Option                                    | Description                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `-U`, `--usb`                             | USB device or emulator. Asks which one if several are attached                           |
| `-D`, `-s`, `--device <id>`               | Device with this ID, e.g. the adb serial `emulator-5554`                                 |
| `-H`, `--host <host:port>`                | Remote `frida-server` or Frida Gadget, see [Security](./security.md#remote-frida-server) |
| `-R`, `--remote`                          | Remote `frida-server` on the default address                                             |
| `--token <token>`, `--certificate <file>` | Authentication and TLS, only with `-H`                                                   |
| None                                      | The local device, e.g. apps in the [iOS Simulator](./ios.md#ios-simulator) on a Mac      |

**Output**, see [Output Format](./output.md):

| Option                    | Description                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `-o`, `--output <path>`   | Output file. Default: `output.ndjson` (`output.json` with `--format json`), overwritten on every run |
| `--format <ndjson\|json>` | One event per line (default), or one readable JSON array                                             |
| `-e`, `--print-events`    | Also print the events to the terminal                                                                |
| `-m`, `--minimal`         | Only the events, with their essential fields                                                         |
| `--keep-empty-fields`     | Keep empty fields. Not together with `--minimal`                                                     |
| `--frida-types`           | Write Java types in the [syntax of Frida](./java-hook-declaration.md#frida-syntax)                   |

**Agent:**

| Option                  | Description                                                                 |
| ----------------------- | --------------------------------------------------------------------------- |
| `-l`, `--load <script>` | Load a Frida script before the hooks, see [Custom Scripts](#custom-scripts) |
| `--runtime <qjs\|v8>`   | JavaScript runtime, see [QuickJS or V8](#javascript-runtime-quickjs-or-v8)  |

**General:**

| Option            | Description                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `-v`, `--verbose` | Info logs, and [why the session ended](./startup-and-stability.md#why-the-session-ended) |
| `-vv`, `-v -v`    | Debug logs as well, e.g. the picked decoders                                             |
| `-h`, `--help`    | Show the options                                                                         |
| `--version`       | Show the version of frooky                                                               |

## While frooky Runs

A status bar at the bottom of the terminal shows the hooks and the events:

```text
 # Hooks   7 (1 waiting, 1 not found)  │  Last Event Waiting for events...   # Events       0  │  Event Rate     0/s  │  Running 00:06
```

`# Hooks` counts each hooked function and Java overload. While frooky looks them up, the bar shows `Loading hooks...` and then `Resolving hooks`. Warnings, e.g. for a hook that wasn't found, are printed above it. After `^C`, frooky prints a summary:

```text
  Stopped: stopped by user (Ctrl+C)
  Hooks: 7 hooked, 1 waiting, 1 not found
  Events captured: 0
  Output written to: output.ndjson
```

The output file has the same information for tools: a [`hook`](./output.md#hook) record for each hook, and [`session-end`](./output.md#session-end) as its last line.

Without a terminal, e.g. with the output piped to a file, there is no status bar. frooky then logs one line once the hooks are installed: `Hooks ready: 7 hooked, 1 waiting, 1 not found`.

| Key  | Action                                                                                    |
| ---- | ----------------------------------------------------------------------------------------- |
| `r`  | [Reload](#watch-mode) the hook files, and retry hooks whose method or symbol wasn't found |
| `s`  | Print the [hook statistics](#hook-statistics)                                             |
| `e`  | Show or hide events in the terminal, like `-e`. The output file always gets them          |
| `^C` | Stop                                                                                      |

### If Nothing Is Recorded

| The status bar shows              | Why                                                                  | What to do                                                                                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not found`                       | The class has no such method, or the module no such symbol           | The warning above the status bar names it. Fix the name, then press `r` or use [`-w`](#watch-mode)                                                                                          |
| `waiting`                         | The class or module isn't loaded yet                                 | Use the part of the app that loads it. `s` shows what each hook waits for. Classes of [custom class loaders](./java-hook-declaration.md#classes-of-custom-class-loaders) need `classLoader` |
| Hooks, but no events              | The app didn't call the hooked method, or a filter dropped the calls | Start the app with `-f` to record its startup. Hook the other overloads or a [wildcard](./java-hook-declaration.md#method-wildcards). The `Filtered` column of `s` counts dropped calls     |
| Hooks, but no events on an iPhone | iOS doesn't let frooky see some calls without a jailbreak            | See [Missing Events](./ios.md#missing-events)                                                                                                                                               |

`-v` logs how frooky reads the hook files and resolves the hooks. `-vv` adds the contents of the hook files and the decoders frooky picked.

## Watch Mode

With `-w`, frooky applies every change you save to a hook file while the app keeps running:

```bash
frooky -U -f com.example.app -w hooks.yaml
```

- **Unchanged hooks** stay installed, **removed hooks** are detached, and **new or changed hooks** are installed.
- **If the file is invalid** or takes the [`id`](./hook-files.md#metadata) of another hook file, frooky shows the error and keeps the previous hooks.
- **Without `-w`**, press `r` to reload. This also retries hooks that weren't found, e.g. because of a misspelled name. Hooks that wait for their class or library keep waiting.

## Hook Statistics

Press `s` to see what each hook does. Use it to find hooks that never fire, or that are called too often:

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
waiting            -       -         -          -  com.example.Plugin.run                       hooks.yaml
                                                     waits for Java class 'com.example.Plugin'
not found          -       -         -          -  libc.so!nope                                 hooks.yaml
```

| Column        | Meaning                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| State         | `hooked`, `waiting` for its class or module, or `not found`, see [Hook Initialization](./under-the-hood/README.md#hook-initialization) |
| Overloads     | Hooked overloads, Java hooks only                                                                                                      |
| Events        | Recorded events                                                                                                                        |
| Filtered      | Calls that a `callerFilter` or `argFilter` dropped. They cost time too                                                                 |
| Decoding time | Time spent on decoding the recorded events. Only accurate over many events                                                             |
| Target        | The hooked method or function, or the declaration that waits or wasn't found                                                           |

- **`via <pattern>`**: the wildcard pattern that matched. Every matched method or function has its own row.
- **`also hooked`**: another declaration hooks the same function or overload, e.g. `also hooked via SSL_*` or `also hooked: 2 of 3 overloads via com.example.*.b*`. Its calls are in the output more than once, unless both record them in the [same way](./output.md#hookfiles). `also hooked as libc.so!memmove` is the same function under another name.

## Custom Scripts

frooky is meant to record what an app does. A hook file can [set](./set-values.md) an argument or a return value to a fixed value. For every other change, e.g. because the app refuses to run with Frida, load your own Frida script with `-l`. It runs before frooky installs its hooks:

```bash
frooky -U -f com.example.app -l unpin.js -l setup.ts hooks.yaml
```

Scripts are JavaScript (`.js`) or TypeScript (`.ts`), and run in the order of the command line. Only load scripts you have read or trust, see [Security](./security.md#scripts-loaded-with--l-are-code).

Typical uses are to keep an app from [ending itself](./startup-and-stability.md#apps-that-end-themselves), to disable certificate pinning or root detection, and to set up the environment for an analysis.

frooky runs a script in one of two ways:

| The script uses                                           | It runs                                                                          |
| --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Only Frida's native APIs, e.g. `Interceptor` or `Process` | As its own Frida script                                                          |
| A bridge: Java (Android), Objective-C or Swift (iOS)      | Inside the frooky agent, which shares its bridge. The native APIs work there too |

### Scripts With a Bridge

```typescript
// unlock.ts
import Java from "frida-java-bridge";

Java.perform(() => {
  const MainActivity = Java.use("com.example.app.MainActivity");
  MainActivity.isPremium.implementation = () => true;
});
```

```javascript
// jailbreak.js
import ObjC from "frida-objc-bridge";

const isJailbroken = ObjC.classes.JailbreakDetector["- isJailbroken"];
isJailbroken.implementation = ObjC.implement(isJailbroken, () => 0);
```

- **Bridges:** `frida-java-bridge` on Android, `frida-objc-bridge` and `frida-swift-bridge` (preview) on iOS. A bridge of the other platform fails with `Dynamic require of "<bridge>" is not supported`.
- **Every import style works:** the default import, `import { Java } from ...`, single functions (`import { perform, use } from ...`), `import * as Java from ...`, `require(...)`, and the globals `Java`, `ObjC` and `Swift` without an import.
- **Output** of `console.log()` and `send()` is tagged with the file name, e.g. `[unlock.ts]`.
- **`rpc.exports` are ignored**, as they would replace the agent's.

> [!WARNING]
> Don't hook a Java method that your script replaces. A Java method has one replacement at a time, so the one installed later wins, and frooky warns. In a spawned app, that is the script for framework classes and frooky for the app's own classes. On iOS, frooky hooks the script's replacement and both run.

On an iPhone without a jailbreak, some Frida APIs crash the app, see [What Crashes the App](./ios.md#what-crashes-the-app).

See [`09_custom_scripts`](./examples/android/native/09_custom_scripts/) for an example, and [User Scripts](./under-the-hood/README.md#user-scripts) in Under the Hood for how frooky loads them.

## JavaScript Runtime: QuickJS or V8

Frida runs the agent in QuickJS (`--runtime qjs`, the default) or V8 (`--runtime v8`).

|                                                                    | QuickJS     | V8                                                         |
| ------------------------------------------------------------------ | ----------- | ---------------------------------------------------------- |
| Start and memory                                                   | Fast, small | Slower, more memory                                        |
| Use of the hooked thread's stack                                   | More        | Less, so low-level hooks overflow it less often            |
| Hooks on `memset` and `clock_gettime`                              | ✅          | ❌ [Blocked](./startup-and-stability.md#blocked-functions) |
| iOS Simulator                                                      | ✅          | ❌ frooky stops with an error, as V8 would end the app     |
| [Crash reporter](./startup-and-stability.md#native-crash-reporter) | ✅          | ❌                                                         |

Switch to V8 if hooks on low-level functions or deep native call stacks crash the app with `SIGSEGV` / `SEGV_ACCERR`, or for demanding scripts and large values. See [JavaScript Runtimes](./under-the-hood/README.md#javascript-runtimes) in Under the Hood.
