# Filters and Stack Traces

Filters decide which calls frooky records, and stack traces show where a call comes from.

<!-- TOC -->

- [Which Filter Do I Need?](#which-filter-do-i-need)
- [Conditions](#conditions)
- [Argument Filters](#argument-filters)
- [Caller Filters](#caller-filters)
  - [Java Hooks](#java-hooks)
  - [Native, Objective-C and Swift Hooks](#native-objective-c-and-swift-hooks)
  - [Pitfalls](#pitfalls)
- [Stack Traces](#stack-traces)
  - [Skipped Stack Traces](#skipped-stack-traces)

<!-- /TOC -->

## Which Filter Do I Need?

| You want                                           | Use                                                                     |
| -------------------------------------------------- | ----------------------------------------------------------------------- |
| Only calls with certain values, e.g. one path      | [`argFilter`](#argument-filters) on the parameter                       |
| Only calls from the app's own code, or from an SDK | [`callerFilter`](#caller-filters) in the `settings`                     |
| To see where a call comes from                     | [`javaStackTrace`, `nativeStackTrace`](#stack-traces) in the `settings` |

With several filters, a call is only recorded if all of them match. A dropped call still runs in the app, but has no event.

On Java hooks, prefer an `argFilter`: a `callerFilter` reads the Java stack in every call. On all other hooks, a `callerFilter` is the cheapest filter. See [Performance](./startup-and-stability.md#performance).

## Conditions

Both filters have one condition:

| Condition                  | Matches                                                                                                | `argFilter` | `callerFilter` |
| -------------------------- | ------------------------------------------------------------------------------------------------------ | :---------: | :------------: |
| `{ equals: 7 }`            | The whole value or name. In an `argFilter` also a number or a boolean                                  |     ✅      |       ✅       |
| `{ startsWith: com.app. }` | Text that starts with this                                                                             |     ✅      |       ✅       |
| `{ contains: "token=" }`   | Text that contains this                                                                                |     ✅      |       ✅       |
| `{ matches: "^(3\|5)$" }`  | A JavaScript regular expression, anywhere in the text unless it uses `^` and `$`                       |     ✅      |       ✅       |
| `{ min: 10, max: 34 }`     | A number in this range, both included. Either can be left out                                          |     ✅      |       ❌       |
| `{ not: <condition> }`     | Everything that the condition doesn't match, e.g. `{ not: { min: 10, max: 34 } }` below 10 or above 34 |     ✅      |       ✅       |

Text is compared case-sensitively. For several names, use `matches`. frooky skips a hook with an invalid regular expression, e.g. `(?i)text`, as JavaScript has no inline flags, or with a `min` greater than `max`, and logs a warning.

## Argument Filters

`argFilter` is a setting of a parameter. It compares the decoded value:

```yaml
params:
  - [int, port, { argFilter: { max: 1024 } }]
  - [int, fd, { argFilter: { not: { equals: -1 } } }]
  - [java.lang.String, url, { argFilter: { not: { contains: "https://" } } }]
  - [java.lang.String, method, { argFilter: { matches: "^(GET|POST)$" } }]
```

| Value                       | How it is compared                                                                                                                                                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A list                      | Matches if one element matches, e.g. `{ equals: O_CREAT }` with `decoder: openFlags`. With `not`, no element may match                                                                                                     |
| An object or map            | Matches if one field matches, e.g. the `path` of `decoder: fd`. Field names, map keys and deeper levels aren't compared                                                                                                    |
| A value with a runtime type | By its inner value, e.g. a `String` passed as a `java.lang.Object`                                                                                                                                                         |
| `null`                      | Matches no condition, so it is only recorded with `not`                                                                                                                                                                    |
| A number                    | `equals`, `min` and `max` compare the number, also if the event shows it as hex, as text or as the name of a constant: `{ equals: 0xc }` matches `"0xc"`. `startsWith`, `contains` and `matches` compare it as it is shown |
| A 32-bit integer            | `equals` compares the bits: `{ equals: 0x80000000 }` matches the `int` `-2147483648`, and `{ equals: -1 }` the `unsigned int` `4294967295`                                                                                 |
| A `float`                   | By the decimal number, e.g. `{ equals: 3.14 }`, although the event shows `3.140000104904175`                                                                                                                               |
| An integer beyond 2^53      | Write it in quotes: `{ equals: "9223372036854775807" }`. `min` and `max` can't be beyond 2^53                                                                                                                              |
| A cut text                  | As it is after [`maxLength`](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)                                                                                                                  |

A parameter with `direction: inout` is compared by its value on entry, one with `direction: out` on return.

Examples: [Java](./examples/android/java/04_decoder_settings/03_arg_filter.yaml), [native](./examples/android/native/04_decoder_settings/02_arg_filter.yaml), [Objective-C](./examples/ios/objc/04_decoder_settings/03_arg_filter.yaml), [Swift](./examples/ios/swift/04_decoder_settings/03_arg_filter.yaml)

## Caller Filters

The framework, system libraries and SDKs call many methods and functions all the time. `callerFilter` only records the calls of the code you are interested in. It is a setting of a file, a hook collection or a hook. `null` removes the filter that a hook inherits.

What it compares depends on the hook, so set it per hook collection in a file with both kinds:

| Hook                                 | Compares                                | Searches                                        |
| ------------------------------------ | --------------------------------------- | ----------------------------------------------- |
| Java                                 | Java methods as `<class>.<method>`      | The whole Java stack, without the hooked method |
| Native, Objective-C, Swift (preview) | Module names, e.g. `libapp.so`, `MyApp` | Only the direct caller                          |

It works without `javaStackTrace` and `nativeStackTrace`, and `maxStackFrames` doesn't limit it.

### Java Hooks

```yaml
javaClass: org.owasp.mastestapp.MastgTest
settings:
  callerFilter: { startsWith: org.owasp.mastestapp.ThirdPartySdk. }
hooks:
  - trackEvent
```

This records the `trackEvent` calls that go through an SDK, but not those the app makes directly. Other conditions:

| Condition                                                                     | Matches callers in               |
| ----------------------------------------------------------------------------- | -------------------------------- |
| `{ startsWith: org.owasp.mastestapp. }`                                       | The package and its subpackages  |
| `{ startsWith: org.owasp.mastestapp.MastgTest. }`                             | The class and its nested classes |
| `{ equals: org.owasp.mastestapp.VulnerableActivity.onActivityResult }`        | One method                       |
| `{ equals: org.owasp.mastestapp.PluginClassLoader.$init }`                    | The constructors                 |
| `{ startsWith: androidx.security.crypto.EncryptedSharedPreferences.Editor. }` | A nested class                   |
| `{ matches: '^(com\.myapp\|com\.sdk)\.' }`                                    | One of two packages              |
| `{ matches: '^(?!(android\|androidx\|java\|kotlin)\.)' }`                     | Any code outside these packages  |

- **Indirect calls count.** If the app calls OkHttp and that calls `Cipher.init`, a filter on the app's package records the call. A call on a framework thread without any method of the app on its stack is dropped.
- **With `not`, no method on the stack may match.** `{ not: { startsWith: com.sdk. } }` drops the calls an SDK causes, but `{ not: { startsWith: android. } }` drops nearly all calls, as the framework is at the bottom of most stacks.
- **Names:** a nested class has a `.` or `$`, a constructor is `$init`. File and line aren't compared.
- **Calls whose stack can't be read** are dropped, see [Skipped Stack Traces](#skipped-stack-traces).
- **Parameters with an `argFilter`** are decoded and checked before the `callerFilter`. The first calls from a new place in the app take longest, as frooky then reads the names of the methods on the stack.

### Native, Objective-C and Swift Hooks

```yaml
module: libc.so
settings:
  callerFilter: { equals: libreceiveString.so }
hooks:
  - fopen
  - unlink
```

| Caller                               | Return address in                         | Recorded |
| ------------------------------------ | ----------------------------------------- | :------: |
| `read_status()` → `fopen`            | `libreceiveString.so`                     |    ✅    |
| `delete_cache()` → `unlink`          | `libreceiveString.so`                     |    ✅    |
| ART or a framework library → `fopen` | e.g. `libart.so`, `libandroid_runtime.so` |    ❌    |

- **Only the module that calls directly is compared**, by its name and not its path. The filter needs no stack walk, so it is cheap and also works in calls whose stack trace is [skipped](#skipped-stack-traces). It runs before any value is decoded.
- **Java callers aren't seen.** If Java code causes a native call, the caller is `libart.so`, the library of the JNI method or JIT-compiled code. Hook the Java API instead, e.g. `FileInputStream`, or record the `javaStackTrace` and filter the events afterwards.
- **On iOS**, the caller of an Objective-C method is the module that sends the message. A call from inside a framework has that framework as its caller.
- **With `not`**, all other callers are recorded, also code outside any module.
- **frooky warns if the filter matches no loaded module**, e.g. because of a misspelled name. No call is recorded until a matching module is loaded.

### Pitfalls

| Pitfall                             | What to do                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `startsWith: com.myapp`             | Also matches `com.myapp2`. End a package or class with a dot                                                   |
| `matches` with `Outer\.Inner`       | Finds no Java caller, as the name on the stack is `Outer$Inner`. Write `Outer.Inner`                           |
| Calls inside libc                   | libc's `fopen` calls `open` itself, so the caller of that `open` is `libc.so`. Hook the function the app calls |
| Fortified calls (`_FORTIFY_SOURCE`) | The app calls checked variants, e.g. `__open_2` for `open`, or `__memset_chk` for `memset`. Hook them as well  |
| Inlined calls                       | The compiler replaces small calls, e.g. `memset(buf, 0, 16)`, by a few instructions. They can't be hooked      |
| Tail calls                          | After `return memset(...)`, the return address can belong to the caller's caller                               |

Examples: [Java](./examples/android/java/05_hook_settings/02_caller_filter.yaml), [native](./examples/android/native/05_hook_settings/02_caller_filter.yaml), [Objective-C](./examples/ios/objc/05_hook_settings/02_caller_filter.yaml), [Swift](./examples/ios/swift/05_hook_settings/02_caller_filter.yaml)

## Stack Traces

Stack traces are off by default, as they take time and can be unsafe in low-level functions:

```yaml
settings:
  javaStackTrace: true      # Android only
  nativeStackTrace: true    # not for Java hooks
  maxStackFrames: 5         # the default, separately for both stacks
```

|              | `javaStackTrace`                                                                                     | `nativeStackTrace`                                               |
| ------------ | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Java hooks   | The hooked method and its callers                                                                    | No frames                                                        |
| Native hooks | Android: the Java frames that led to the JNI call. None on a native thread without Java on its stack | The direct caller first. The hooked function isn't included      |
| iOS hooks    | No frames                                                                                            | The same. Objective-C and Swift methods show up by their symbols |
| Format       | `<class>.<method> (<file>:<line>)`                                                                   | `<symbol>+<offset> (<module>:<address>)`                         |

A native hook with both settings and `maxStackFrames: 2` (Android x86_64):

```json
"stackTrace": {
  "javaStackTrace": [
    "org.owasp.mastestapp.MastgTest.receiveStringsJNI (MastgTest.kt:-2)",
    "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:104)"
  ],
  "nativeStackTrace": [
    "Java_org_owasp_mastestapp_MastgTest_receiveStringsJNI+0x34 (libreceiveString.so:0x7dd364d55d44)",
    "art_quick_generic_jni_trampoline+0xdc (libart.so:0x7dd36de2b5ec)"
  ]
}
```

On Android arm64, i.e. on phones and on emulators of a Mac with Apple silicon, the native frames after the direct caller are approximate: frooky finds them by scanning the stack for return addresses, and some of them can be addresses that no call returns to. On Android x86_64 and on iOS, frooky follows the real call chain. [How Native Stack Traces Are Captured](./under-the-hood/native.md#how-native-stack-traces-are-captured) explains why.

Examples: [Java](./examples/android/java/05_hook_settings/01_java_stack_trace.yaml), [native](./examples/android/native/05_hook_settings/01_native_and_java_stack_traces.yaml), [Objective-C](./examples/ios/objc/05_hook_settings/01_native_stack_trace.yaml), [Swift](./examples/ios/swift/05_hook_settings/01_native_stack_trace.yaml)

### Skipped Stack Traces

In some calls, walking the stack can crash or hang the app. frooky detects them and leaves out the unsafe frames. If requested frames are missing, `stackTrace` has the reason, e.g. `{ "skipped": "signal-stack" }`:

| `skipped`      | The call ...                                                                                                 | Frames you still get                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `signal-stack` | runs in a signal handler, on its small signal stack                                                          | None                                                                       |
| `low-stack`    | has less than 64KB left on its stack. Not for Java hooks                                                     | None                                                                       |
| `linker-busy`  | runs while another thread loads or unloads a library (Android)                                               | Approximate native frames, and Java frames from shortly after the start on |
| `before-ready` | happens before [`targetReady`](./startup-and-stability.md#targetready), while a spawned app starts (Android) | Native hooks: only native frames. Java hooks: all                          |

- At `linker-busy`, `skipped` is only set if Java frames are missing. The native frames can include addresses that aren't return addresses.
- A library's constructors get full stack traces, as they run on the thread that loads the library.
- A Java hook with a `callerFilter` drops the calls whose Java stack can't be read. At `before-ready`, it is checked as usual.

[Native Hooks: Stack Traces](./under-the-hood/native.md#stack-traces) in Under the Hood explains how frooky detects these calls.
