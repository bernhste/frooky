# frooky for Frida Users

frooky's command line and hook files map to what you write in Frida. This page shows how, and what still belongs in a Frida script.

<!-- TOC -->

- [Command Line](#command-line)
- [Hooks](#hooks)
- [Values and Stack Traces](#values-and-stack-traces)
- [What frooky Does for You](#what-frooky-does-for-you)
- [What Stays in a Frida Script](#what-stays-in-a-frida-script)

<!-- /TOC -->

## Command Line

The device and target options are those of `frida`: `-U`, `-D`, `-R`, `-H`, `-f`, `-n`, `-N`, `-p`, `-F`, `-l` and `--runtime`. Only the long form of `-f` differs: `--spawn`, not `--file`. What is new is the hook files, and where the events go:

```bash
frida -U -f com.example.app -l hooks.js           # Frida
frooky -U -f com.example.app hooks.yaml           # frooky: events in output.ndjson
frooky -U -f com.example.app hooks.yaml -l my.js  # both together
```

[Command Line](./cli.md) lists all options.

## Hooks

| Frida                                                                                 | frooky hook file                                                                                                                     |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `Java.use("javax.crypto.Cipher").doFinal.overloads.forEach(...)`                      | `javaClass: javax.crypto.Cipher` with `hooks: [doFinal]`: every overload                                                             |
| `.doFinal.overload("[B").implementation = ...`                                        | `- method: doFinal` with `params: ["byte[]"]`. `"[B"` works too                                                                      |
| `$init`                                                                               | `$init`, the same                                                                                                                    |
| `frida-trace -j "javax.crypto.Cipher!*Final"`                                         | `hooks: ["*Final"]`, see [Method Wildcards](./java-hook-declaration.md#method-wildcards)                                             |
| `Java.enumerateLoadedClasses()` and a filter on the names                             | `javaClass: org.owasp.**`, see [Class Wildcards](./java-hook-declaration.md#class-wildcards)                                         |
| `Interceptor.attach(Process.getModuleByName("libc.so").getExportByName("open"), ...)` | `module: libc.so` with `hooks: [open]`                                                                                               |
| `frida-trace -i "libssl*.so!SSL_*"`                                                   | `module: libssl*.so` with `hooks: [SSL_*]`, see [Symbol Wildcards](./native-hook-declaration.md#symbol-wildcards)                    |
| `Interceptor.attach(base.add(0x1234), ...)`                                           | `- offset: 0x1234`, see [Hooking Functions Without a Symbol](./native-hook-declaration.md#hooking-functions-without-a-symbol)        |
| `ObjC.classes.NSUserDefaults["- setObject:forKey:"]`                                  | `objcClass: NSUserDefaults` with `hooks: ["-setObject:forKey:"]`                                                                     |
| `frida-trace -m "-[NSURL *]"`                                                         | `objcClass: NSURL` with `hooks: ["-*"]`, see [Objective-C Hook Declaration](./objc-hook-declaration.md#class-and-selector-wildcards) |
| Swift methods with `frida-swift-bridge`                                               | `swiftClass`, `swiftStruct` or `swiftEnum` (preview), see [Swift Hook Declaration](./swift-hook-declaration.md)                      |

## Values and Stack Traces

| Frida                                                       | frooky                                                                                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `send({ args: ..., ret: ... })`                             | Every call is an event with its arguments and return value, see [Output Format](./output.md)                                     |
| `args[0].readUtf8String()` in `onEnter`                     | `params: [["char *", path]]`, or nothing for a [known function](./known-functions.md) such as `open`                             |
| A buffer read in `onLeave`, e.g. of `read()`                | `direction: out` on the parameter, see [`direction`](./decoders.md#direction-declare-the-time-of-decoding)                       |
| `hexdump(ptr, { length: n })`                               | [`slice`](./decoders.md#slice-decode-only-the-part-with-the-data) with the length from another parameter, and `decoder: hex`     |
| `obj.toString()` or reading fields of a Java object         | Decoded on its own, e.g. `Intent`, `Bundle` or `Map`, see [Decoders](./decoders.md)                                              |
| `Thread.backtrace(this.context, Backtracer.ACCURATE)`       | `nativeStackTrace: true`, see [Stack Traces](./filters-and-stack-traces.md#stack-traces)                                         |
| `Log.getStackTraceString(Exception.$new())`                 | `javaStackTrace: true`                                                                                                           |
| An `if` on the arguments or on the caller before `send()`   | [`argFilter`](./filters-and-stack-traces.md#argument-filters) and [`callerFilter`](./filters-and-stack-traces.md#caller-filters) |
| `args[0] = ...` or `retval.replace(...)` with a fixed value | [`set`](./set-values.md) on the parameter or on `returns`                                                                        |

## What frooky Does for You

What you otherwise write yourself in a Frida script:

- **Classes and libraries that load later:** a hook waits for its class, class loader or module, and is installed when it loads. No `Java.perform`, `setTimeout` or `dlopen` hook is needed.
- **Hooks before the app's code runs:** with `-f`, see [Early Hooking](./startup-and-stability.md#early-hooking).
- **Functions that are dangerous to hook:** frooky skips functions that break the app when hooked, and stack traces where a stack walk can crash it, see [Startup and Stability](./startup-and-stability.md).
- **Changes while the app runs:** `-w` applies changes of the hook files, see [Watch Mode](./cli.md#watch-mode).
- **A report of each hook:** press `s` to see which hooks were installed, are waiting or weren't found, see [Hook Statistics](./cli.md#hook-statistics).

## What Stays in a Frida Script

frooky is meant to record calls. A hook file can only [set](./set-values.md) an argument or a return value to a fixed value. Load your own script with `-l` for:

- every other change, e.g. a computed value, or to bypass root detection or certificate pinning
- calling functions of the app
- anything else that isn't a hook, e.g. reading memory or enumerating objects

frooky loads the scripts before its hooks, so they run while the app starts too. See [Custom Scripts](./cli.md#custom-scripts).
