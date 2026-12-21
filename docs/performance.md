# Performance

What hooks cost, how fast frooky starts, and how it behaves under load, measured on Android and iOS in December 2026. How to keep an app fast is in [Tips](#tips).

In the tables, A15 and A16 are emulators with Android 15 and 16, "iPhone" is an iPhone 16, and "Simulator" is the iOS Simulator. [Test Environment](#test-environment) has the hardware and versions. Compare the rows of one column: the columns show different hardware.

The small text below each table says what the values are: mostly the median of several runs, which is the middle value, so that a single slow run hardly changes it.

<!-- TOC -->

- [Overview](#overview)
- [Time per Call](#time-per-call)
  - [Tips](#tips)
- [Hook Installation](#hook-installation)
  - [Resolve](#resolve)
    - [Exact Names](#exact-names)
    - [Wildcards in Names](#wildcards-in-names)
    - [Wildcards in Classes and Libraries](#wildcards-in-classes-and-libraries)
  - [Install](#install)
  - [Waiting Threads](#waiting-threads)
- [Hook Execution](#hook-execution)
  - [Filter](#filter)
    - [Caller Filter](#caller-filter)
    - [Argument Filter](#argument-filter)
  - [Decode](#decode)
    - [Simple Values](#simple-values)
    - [Complex Objects](#complex-objects)
    - [Large Values](#large-values)
    - [Nested Values](#nested-values)
    - [Decoder Options](#decoder-options)
  - [Stack Trace](#stack-trace)
  - [Event Handling](#event-handling)
- [Start and Attach](#start-and-attach)
  - [Attach](#attach)
  - [Start an Android App](#start-an-android-app)
- [Memory](#memory)
- [Stability](#stability)
- [Test Environment](#test-environment)
- [Measure It Yourself](#measure-it-yourself)

<!-- /TOC -->

## Overview

| Question                                                                   | Lowest and highest result of the six devices                                                                                                             |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How long does a [hooked call](#time-per-call) take?                        | 5.3-7 µs with a simple native hook on a function of 1 µs, 110-240 µs with a simple Java hook, 66-83 µs and 150-330 µs with all features                  |
| How long does the [installation of a hook](#hook-installation) take?       | 0.46-10 ms for one native function, 0.017-0.37 s for the first Java, Objective-C or Swift method. Each further one takes 0.085-2.8 ms, in Swift 24-38 ms |
| What does a call cost that a [filter](#filter) drops?                      | 0.19-2.4 µs with a `callerFilter`, 3.6-8.4 µs with an `argFilter`. Java hooks: 26-44 µs with an `argFilter`                                              |
| How long does it take to [decode](#decode) a value?                        | 0.5-0.76 µs for a native integer, 2.7-6.8 µs for a short text, 0.82-1.2 ms for a Java list with 100 texts                                                |
| How long does it take to record a [stack trace](#stack-trace)?             | 2.9-31 µs with 5 frames                                                                                                                                  |
| How many [events](#event-handling) can frooky record?                      | 55,000-96,000 events per second, or 16-28 MB per second with long texts, none dropped                                                                    |
| How long until the [hooks are ready](#attach)?                             | 0.67-1.1 s after you run `frooky` with one hook, 0.71-1.2 s with several hundred                                                                         |
| How much later does an app show its [first screen](#start-an-android-app)? | 0.48-0.9 s with one hook, 0.73-1.1 s with more than 500                                                                                                  |
| How much [memory](#memory) does it need?                                   | 28-41 MB more in an Android app, 71-83 MB on the iPhone, 49-116 MB in the Simulator                                                                      |
| Is it [stable](#stability)?                                                | The app survived 98 of 98 load tests and 160 of 160 repeated starts                                                                                      |

<sub>The times, the events per second and the memory are medians of several runs.</sub>

## Time per Call

How long a hooked call takes, and how much each feature adds. The times are measured in the app, on the thread that calls the function, from just before the call until it returns. Sending the event to the host isn't included, see [Event Handling](#event-handling). [Hook Execution](#hook-execution) explains the steps and measures them one by one. All rows of a table hook the same function or method and call it with the same values. Only the hook changes: each row has everything of the rows above it, and one more feature.

- **Not hooked:** the function or method itself. It keeps the CPU busy for about 1 µs, so that you can compare the hooks with a function that does some work. All other rows include this time.
- **Frida alone:** a hook written by hand that does nothing.
- **Simple hook:** frooky creates the event and puts it into its queue. A native one decodes nothing, while the hooks of the other languages decode all arguments and the return value. [Finding and installing the hook](#hook-installation) isn't included, as it happens only once, before the first call.
- **Filters:** they match, so that every call is recorded. A call that they drop costs less, see [Filter](#filter).
- **The thread** is a worker thread of the app. On the main thread, `nativeStackTrace` can take much longer, see [Stack Trace](#stack-trace).

The native function takes an `int`, a `struct sockaddr *` and a buffer of 16 bytes, and returns an `int`. A native hook only decodes what it declares, so each decoder has its own row:

| Native hook                                | A15 x86_64 (µs) | A16 x86_64 (µs) | A15 ARM64 (µs) | A16 ARM64 (µs) | iPhone (µs) | Simulator (µs) |
| ------------------------------------------ | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Not hooked                                 |            1.11 |            1.11 |           1.05 |           1.03 |           … |              … |
| Frida alone                                |            1.67 |            1.69 |           2.26 |           2.25 |           … |              … |
| frooky: simple hook, only records the call |            5.31 |            5.42 |           6.96 |           7.01 |           … |              … |
| + simple decoder: the `int`                |            7.55 |            7.12 |           9.69 |           9.19 |           … |              … |
| + complex decoder: the `struct sockaddr *` |           12.32 |           11.35 |          17.26 |          17.44 |           … |              … |
| + return value                             |           15.09 |           14.31 |          21.08 |          21.48 |           … |              … |
| + `inout` argument: the buffer             |           25.12 |           22.91 |          35.93 |          35.98 |           … |              … |
| + `nativeStackTrace`                       |           43.68 |           40.85 |          57.14 |          55.43 |           … |              … |
| + `javaStackTrace`                         |           57.54 |           55.48 |          69.74 |          68.10 |           - |              - |
| + `argFilter`                              |           59.10 |           55.05 |          71.97 |          70.16 |           … |              … |
| + `callerFilter`                           |           60.40 |           57.46 |          72.11 |          73.60 |           … |              … |
| + `set` on the `int`                       |           66.36 |           66.72 |          81.95 |          82.64 |           … |              … |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

The Java method takes an `int`, an `Intent` and a `byte[]` of 16 bytes, and returns an `int`:

| Java hook                        | A15 x86_64 (µs) | A16 x86_64 (µs) | A15 ARM64 (µs) | A16 ARM64 (µs) |
| -------------------------------- | --------------: | --------------: | -------------: | -------------: |
| Not hooked                       |            1.14 |            1.16 |           1.10 |           1.09 |
| Frida alone                      |           26.97 |           27.42 |          42.68 |          41.48 |
| frooky: simple hook              |          107.09 |          112.10 |         243.64 |         220.42 |
| + `inout` argument: the `byte[]` |          118.59 |          121.30 |         248.69 |         241.42 |
| + `javaStackTrace`               |          152.27 |          134.24 |         279.76 |         272.13 |
| + `argFilter`                    |          149.35 |          137.07 |         315.93 |         271.34 |
| + `callerFilter`                 |          149.99 |          159.55 |         325.31 |         303.70 |
| + `set` on the `int`             |          154.99 |          148.82 |         333.77 |         310.64 |

<sub>The values are medians of 9 runs.</sub>

The Objective-C method takes an `int`, an `NSURLRequest` and a buffer of 16 bytes, and returns an `int`:

| Objective-C hook               | iPhone (µs) | Simulator (µs) |
| ------------------------------ | ----------: | -------------: |
| Not hooked                     |           … |              … |
| Frida alone                    |           … |              … |
| frooky: simple hook            |           … |              … |
| + `inout` argument: the buffer |           … |              … |
| + `nativeStackTrace`           |           … |              … |
| + `argFilter`                  |           … |              … |
| + `callerFilter`               |           … |              … |
| + `set` on the `int`           |           … |              … |

<sub>The values are medians of 9 runs.</sub>

The Swift method takes a `Bool`, a `String` and a `Double`, and returns a `Double`:

| Swift hook (preview) | iPhone (µs) | Simulator (µs) |
| -------------------- | ----------: | -------------: |
| Not hooked           |           … |              … |
| Frida alone          |           … |              … |
| frooky: simple hook  |           … |              … |
| + `nativeStackTrace` |           … |              … |
| + `argFilter`        |           … |              … |
| + `callerFilter`     |           … |              … |

<sub>The values are medians of 9 runs.</sub>

The values are the average of many calls in a row. The first call on a new thread takes longer, see [Filter](#filter).

[Performance](./under-the-hood/README.md#performance) in Under the Hood explains where the time goes.

### Tips

What counts is the time per call times the number of calls. To find the hook with the most calls, press `s` while frooky runs, see [Hook Statistics](./cli.md#hook-statistics).

| Do                                                                                                                                          | Avoid                                                                                                         | Time per call                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **Hook what the app calls rarely:** one method instead of a pattern, one overload instead of all, or the method that calls the frequent one | Hooks without a filter on functions that the app calls all the time, e.g. `malloc`, `read` or `HashMap.put()` | A function of 1 µs takes 4.8-6.8 times as long with a simple native hook                                                   |
| **Hook the native function** if it shows the same as the Java method                                                                        | Java hooks for frequent calls                                                                                 | 5.3-7 µs for a simple native hook, 110-240 µs for a simple Java hook                                                       |
| **Filter by the caller** in native, Objective-C and Swift hooks: `callerFilter`                                                             | An `argFilter` where a `callerFilter` does the same                                                           | 0.19-2.4 µs for a call that a `callerFilter` drops, 3.6-8.4 µs for an `argFilter`                                          |
| **Filter by a value** in Java hooks: `argFilter`                                                                                            | A `callerFilter` to save time: it reads the Java stack in every call                                          | 26-44 µs for a Java call that an `argFilter` drops, 40-68 µs for a `callerFilter`                                          |
| **Declare only the parameters you need** in native hooks. The other hooks decode all arguments anyway                                       | Parameters and return values that you don't look at                                                           | 1.7-8.2 µs more for each parameter or return value                                                                         |
| **`inout` only for a buffer that the function changes**                                                                                     | `inout` for a buffer that it only reads                                                                       | 8.6-15 µs more for 16 bytes, as frooky decodes them twice                                                                  |
| **Stack traces only where you need them**, with a filter                                                                                    | `nativeStackTrace` or `javaStackTrace` for all hooks of a file                                                | 18-21 µs more with `nativeStackTrace`, 13-34 µs more with `javaStackTrace` in Java hooks, and again when the event is sent |
| **Lower `maxLength` and `maxItems`** for long texts, buffers and lists                                                                      | Large objects if you only need one value of them                                                              | 0.82-1.2 ms for a Java list with 100 texts, 2.7-6.8 µs for a short text                                                    |

- **A `callerFilter` is fastest** if every hook on the function has one and none records stack traces. Otherwise it runs in JavaScript.
- **On the main thread of an Android app on ARM64**, avoid `nativeStackTrace` without a filter, see [Stack Trace](#stack-trace).

## Hook Installation

This happens once per hook, when frooky starts or when a library loads:

```mermaid
flowchart LR
    subgraph resolve [Resolve]
        direction LR
        type["find the library,<br/>class or type"] --> method["find the function<br/>or method"]
    end
    subgraph install [Install]
        direction LR
        decoders["choose the<br/>decoders"] --> hook["install the hook"]
    end
    resolve --> install
```

If the library, class or type isn't loaded yet, the hook [waits](./under-the-hood/README.md#hook-initialization) for it between the two steps of Resolve. The tables don't include this time.

The sections follow these steps. The start of frooky and the connection aren't part of the times.

### Resolve

How long it takes to find what a hook names. For a wildcard, that is all this section shows: installing the hooks it finds depends on their number, see [Install](#install).

#### Exact Names

How the time grows with the number of hooks, all declared by their exact names. Each Java, Objective-C and Swift hook belongs to another class or type; the native ones are spread over up to 10 libraries:

| Exact names                            | A15 x86_64 (ms) | A16 x86_64 (ms) | A15 ARM64 (ms) | A16 ARM64 (ms) | iPhone (ms) | Simulator (ms) |
| -------------------------------------- | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| 1 native function                      |             0.8 |             0.6 |            1.0 |            1.2 |         0.2 |            1.4 |
| 10 native functions of 10 libraries    |             1.5 |             2.3 |            2.5 |            2.5 |         1.0 |            2.4 |
| 100 native functions of 10 libraries   |             5.7 |             5.5 |            9.2 |            9.5 |         5.1 |            7.6 |
| 1 Java method                          |             0.5 |             0.5 |            0.6 |            0.6 |           - |              - |
| 10 Java methods of 10 classes          |             2.6 |             2.8 |            3.6 |            3.5 |           - |              - |
| 100 Java methods of 100 classes        |            15.4 |            15.3 |           24.9 |           24.9 |           - |              - |
| 1 Objective-C method                   |               - |               - |              - |              - |        96.8 |           15.3 |
| 10 Objective-C methods of 10 classes   |               - |               - |              - |              - |       123.1 |           49.1 |
| 100 Objective-C methods of 100 classes |               - |               - |              - |              - |       262.7 |          275.5 |
| 1 Swift method (preview)               |               - |               - |              - |              - |       144.4 |          330.1 |
| 10 Swift methods of 10 types           |               - |               - |              - |              - |       379.6 |          918.8 |
| 100 Swift methods of 100 types         |               - |               - |              - |              - |      1937.4 |         3317.9 |

<sub>The values are medians of 7 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Wildcards in Names

How long it takes to resolve a wildcard in one class or library. frooky compares it with the name of each method or function there, and the rows say how many there are. The number can differ between the devices:

| Wildcard in the name                                     | A15 x86_64 (ms) | A16 x86_64 (ms) | A15 ARM64 (ms) | A16 ARM64 (ms) | iPhone (ms) | Simulator (ms) |
| -------------------------------------------------------- | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Native: `EVP_*` of `libcrypto.so`, 4,706-4,898 functions |             5.2 |             5.2 |            8.2 |            8.4 |           - |              - |
| Native: `CC*` of `libcommonCrypto.dylib`, 243 functions  |               - |               - |              - |              - |         2.0 |            3.5 |
| Java: `*` of `android.content.Intent`, 186-210 methods   |            13.6 |            15.3 |           24.1 |           25.9 |           - |              - |
| Objective-C: `-*` of `NSURL`, 1,439-1,447 methods        |               - |               - |              - |              - |       151.6 |           90.8 |
| Swift: `*` of `Foundation.URL`, 71-80 methods            |               - |               - |              - |              - |       141.1 |          307.2 |

<sub>The values are medians of 7 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Wildcards in Classes and Libraries

How long it takes to resolve a wildcard for several classes, types or libraries. frooky compares it with the names of all of them, then looks for the method or function in each one that matches:

- **The rows say what it searches:** how many classes, types or libraries match, and how many methods or functions they have together if that name is a wildcard too.
- **"No match"** is only the first step, and says how many names there are in total.

| Wildcard in the library, class or type                                         | A15 x86_64 (ms) | A16 x86_64 (ms) | A15 ARM64 (ms) | A16 ARM64 (ms) | iPhone (ms) | Simulator (ms) |
| ------------------------------------------------------------------------------ | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Native: no match, 353-1,438 libraries                                          |             1.0 |             0.9 |            1.5 |            1.5 |         1.4 |            2.7 |
| Native: 1 function in `lib*.so`, 242-248 libraries                             |            74.8 |            77.7 |           97.8 |           98.8 |           - |              - |
| Native: `SSL_*` in `lib*.so`, 242-248 libraries with 82,962-87,571 functions   |            89.6 |            85.9 |          100.0 |           99.3 |           - |              - |
| Native: 1 function in `lib*.dylib`, 184-245 libraries                          |               - |               - |              - |              - |        14.7 |           16.3 |
| Java: no match, 45,779-48,056 classes                                          |           177.3 |           175.9 |          303.4 |          306.7 |           - |              - |
| Java: 1 method in `java.security.*`, 76-77 classes                             |           201.6 |           188.9 |          325.4 |          328.9 |           - |              - |
| Java: `*` in `android.security.keystore.*`, 35-36 classes with 259-270 methods |           218.0 |           220.7 |          363.7 |          367.5 |           - |              - |
| Objective-C: no match, 99,533-108,931 classes                                  |               - |               - |              - |              - |        95.5 |          127.4 |
| Objective-C: 1 method in `NSURL*`, 52 classes                                  |               - |               - |              - |              - |       100.6 |          132.0 |
| Objective-C: `-init*` in `NSURL*`, 52 classes with 3,054-3,065 methods         |               - |               - |              - |              - |       112.5 |          147.4 |
| Objective-C: 1 method of `NSData` with `includeSubclasses`, 49 classes         |               - |               - |              - |              - |        96.1 |           16.0 |
| Swift: no match, 50,997-57,969 types                                           |               - |               - |              - |              - |        46.8 |           56.2 |
| Swift: 1 method in `Foundation.URL*`, 30 types                                 |               - |               - |              - |              - |       253.5 |          613.7 |
| Swift: `*` in `Foundation.URL*`, 30 types with 160-178 methods                 |               - |               - |              - |              - |       252.5 |          621.5 |

<sub>The values are medians of 7 runs. `-` means that the case doesn't exist on this platform.</sub>

### Install

How long it takes to choose the decoders and to install the hook, until the function or method calls it. Together with [Resolve](#resolve), this is the time of the complete installation.

The time depends mostly on the kind of hook, not on the function or method. The first hook of each kind includes a one-time setup:

| Install the hook                   | A15 x86_64 (ms) | A16 x86_64 (ms) | A15 ARM64 (ms) | A16 ARM64 (ms) | iPhone (ms) | Simulator (ms) |
| ---------------------------------- | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Native: first hook                 |            4.62 |            5.12 |           8.41 |           9.01 |        0.24 |           7.43 |
| Native: each further hook          |            0.15 |            0.13 |           0.24 |           0.23 |        0.04 |           0.47 |
| Java: first hook                   |           46.92 |           35.80 |         109.13 |          92.50 |           - |              - |
| Java: each further hook            |            0.17 |            0.16 |           0.15 |           0.22 |           - |              - |
| Objective-C: first hook            |               - |               - |              - |              - |        0.82 |           1.85 |
| Objective-C: each further hook     |               - |               - |              - |              - |        0.07 |           0.21 |
| Swift (preview): first hook        |               - |               - |              - |              - |       41.22 |          37.65 |
| Swift (preview): each further hook |               - |               - |              - |              - |        6.07 |           8.16 |

<sub>The values are medians of 7 runs. `-` means that the case doesn't exist on this platform.</sub>

Each further hook is the average of 99 hooks with exact names.

### Waiting Threads

While frooky resolves and installs hooks, a thread that calls a hook can wait once. This is the longest wait in all cases of this chapter:

| Longest wait          | A15 x86_64 (ms) | A16 x86_64 (ms) | A15 ARM64 (ms) | A16 ARM64 (ms) | iPhone (ms) | Simulator (ms) |
| --------------------- | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Native hooks          |             170 |             167 |            253 |            263 |          14 |             53 |
| Java hooks            |              48 |              35 |             65 |             58 |           - |              - |
| Objective-C hooks     |               - |               - |              - |              - |          97 |            213 |
| Swift hooks (preview) |               - |               - |              - |              - |         147 |            317 |

<sub>The values are the longest single wait in all 7 runs, not medians. `-` means that the case doesn't exist on this platform.</sub>

## Hook Execution

This happens on every call of a hooked method or function. The thread of the app waits for all steps but the last one:

```mermaid
flowchart TB
    subgraph before [Before the call]
        direction LR
        caller["callerFilter"] --> args["decode the<br/>arguments"] --> arg["argFilter"] --> stack["record the<br/>stack trace"] --> setArgs["set the<br/>arguments"]
    end
    subgraph after [After the call]
        direction LR
        result["decode the<br/>return value"] --> out["decode the<br/>out arguments"] --> setResult["set the<br/>return value"] --> queue["queue<br/>the event"]
    end
    before --> original(["original function"]) --> after
    after -.->|frooky's own thread| send["send the event"]
```

- **Only what the hook declares** takes time: without a filter, a stack trace, `out` arguments or `set`, these steps don't exist.
- **An `argFilter`** compares the decoded value. frooky decodes only the argument with the filter before it, and the others only if the filter matches.
- **Java hooks** record the stack trace before they decode the arguments, and check the `argFilter` before the `callerFilter`.

The sections follow these steps. [Filter](#filter) covers both filters, and [Decode](#decode) the steps before and after the call. How long `set` takes is only shown in [Time per Call](#time-per-call).

The times of decoding and of stack traces are of this step alone, repeated many times within a call. In a normal call, a step can take longer, e.g. `nativeStackTrace`, so the steps don't add up to the times in [Time per Call](#time-per-call).

### Filter

What a [filter](./filters-and-stack-traces.md) costs. Each table compares the same hooked function or method three times:

- **No filter:** every call is recorded.
- **Recorded:** the filter matches, so the call is recorded too.
- **Dropped:** the filter doesn't match, so the call has no event. It still takes longer than without a hook, where 100 calls take at most 1.5 µs.

Each value shows the time of 1 / 10 / 100 calls on a new thread. The first call on a thread takes longest, so 10 calls take less than 10 times as long as one. The hook has one parameter: a `String` in Java, an integer in the others.

#### Caller Filter

A `callerFilter` compares who calls:

| `callerFilter`, 1 / 10 / 100 calls |       A15 x86_64 (µs) |       A16 x86_64 (µs) |         A15 ARM64 (µs) |         A16 ARM64 (µs) |           iPhone (µs) |        Simulator (µs) |
| ---------------------------------- | --------------------: | --------------------: | ---------------------: | ---------------------: | --------------------: | --------------------: |
| Native: no filter                  | 13.0 /  69.9 /  559.8 | 13.1 /  63.2 /  604.7 |  13.4 /  75.7 /  703.8 |  14.0 /  76.9 /  696.0 |  8.2 /  47.4 /  439.1 |  9.6 /  59.9 /  567.0 |
| Native: recorded                   | 13.7 /  76.9 /  677.0 | 16.5 /  89.5 /  678.8 |  17.8 /  98.6 /  900.0 |  18.6 /  99.6 /  913.1 |  9.6 /  55.0 /  566.1 | 18.4 /  89.9 /  793.4 |
| Native: dropped                    |  0.5 /   2.6 /   20.9 |  0.5 /   2.2 /   19.8 |   0.9 /   3.2 /   26.2 |   0.8 /   3.2 /   26.1 |  2.0 /   9.2 /   80.3 |  0.7 /   2.4 /   19.2 |
| Objective-C: no filter             |                     - |                     - |                      - |                      - | 13.8 / 100.5 /  962.0 | 19.0 / 130.6 / 1196.1 |
| Objective-C: recorded              |                     - |                     - |                      - |                      - | 15.9 / 106.4 / 1016.8 | 23.6 / 164.4 / 1530.2 |
| Objective-C: dropped               |                     - |                     - |                      - |                      - |  3.5 /  23.3 /  210.1 |  0.4 /   2.2 /   20.0 |
| Swift: no filter                   |                     - |                     - |                      - |                      - | 15.1 / 106.7 / 1031.3 | 18.0 / 131.0 / 1247.2 |
| Swift: recorded                    |                     - |                     - |                      - |                      - | 16.1 / 109.8 / 1142.4 | 19.0 / 141.3 / 1353.1 |
| Swift: dropped                     |                     - |                     - |                      - |                      - |  2.4 /  10.8 /   97.6 |  2.7 /  17.2 /  154.8 |
| Java: no filter                    | 78.6 / 461.6 / 3722.6 | 82.5 / 456.4 / 3818.9 |  77.5 / 558.2 / 5358.0 |  71.1 / 543.2 / 5339.1 |                     - |                     - |
| Java: recorded                     | 93.6 / 667.6 / 5865.5 | 94.0 / 734.6 / 6213.8 | 109.4 / 850.3 / 8474.9 | 109.5 / 862.9 / 8516.8 |                     - |                     - |
| Java: dropped                      | 71.5 / 478.1 / 4292.4 | 93.1 / 520.1 / 4165.0 |  87.5 / 645.5 / 6075.4 |  85.8 / 646.0 / 6148.4 |                     - |                     - |

<sub>The values are medians of 90 runs. `-` means that the case doesn't exist on this platform.</sub>

- **Native and Objective-C hooks:** the cheapest filter. It runs as native code, before any JavaScript.
- **On an iPhone without a jailbreak**, and in Swift hooks, it runs in JavaScript, but still takes less time than an `argFilter`.
- **Java hooks:** it has to read the Java stack. A call that it drops takes even slightly longer than a recorded one without a filter, so it saves events, not time.

#### Argument Filter

An `argFilter` compares the value of a parameter, so frooky has to decode this value first:

| `argFilter`, 1 / 10 / 100 calls |       A15 x86_64 (µs) |       A16 x86_64 (µs) |        A15 ARM64 (µs) |        A16 ARM64 (µs) |           iPhone (µs) |        Simulator (µs) |
| ------------------------------- | --------------------: | --------------------: | --------------------: | --------------------: | --------------------: | --------------------: |
| Native: no filter               | 13.0 /  69.9 /  559.8 | 13.1 /  63.2 /  604.7 | 13.4 /  75.7 /  703.8 | 14.0 /  76.9 /  696.0 |  8.2 /  47.4 /  439.1 |  9.6 /  59.9 /  567.0 |
| Native: recorded                | 18.9 /  77.5 /  629.8 | 13.6 /  70.7 /  637.2 | 16.2 /  89.6 /  817.1 | 16.7 /  94.2 /  854.3 | 10.0 /  57.1 /  645.2 | 11.1 /  72.2 /  674.4 |
| Native: dropped                 | 11.1 /  50.5 /  508.1 |  9.6 /  48.6 /  498.9 | 13.1 /  69.1 /  630.3 | 12.8 /  67.4 /  729.2 |  7.6 /  41.2 /  367.8 | 12.5 /  61.1 /  534.0 |
| Objective-C: no filter          |                     - |                     - |                     - |                     - | 13.8 / 100.5 /  962.0 | 19.0 / 130.6 / 1196.1 |
| Objective-C: recorded           |                     - |                     - |                     - |                     - | 15.2 / 115.1 / 1121.6 | 21.6 / 148.4 / 1373.1 |
| Objective-C: dropped            |                     - |                     - |                     - |                     - |  9.9 /  65.8 /  605.8 | 14.1 /  80.7 /  729.2 |
| Swift: no filter                |                     - |                     - |                     - |                     - | 15.1 / 106.7 / 1031.3 | 18.0 / 131.0 / 1247.2 |
| Swift: recorded                 |                     - |                     - |                     - |                     - | 15.7 / 113.2 / 1081.0 | 19.7 / 144.6 / 1381.9 |
| Swift: dropped                  |                     - |                     - |                     - |                     - | 10.3 /  67.8 /  728.1 | 13.0 /  88.2 /  853.4 |
| Java: no filter                 | 78.6 / 461.6 / 3722.6 | 82.5 / 456.4 / 3818.9 | 77.5 / 558.2 / 5358.0 | 71.1 / 543.2 / 5339.1 |                     - |                     - |
| Java: recorded                  | 60.7 / 421.6 / 3848.4 | 64.0 / 438.1 / 3791.4 | 79.5 / 582.7 / 5630.7 | 79.1 / 574.2 / 5627.9 |                     - |                     - |
| Java: dropped                   | 48.7 / 310.7 / 2712.9 | 48.5 / 301.7 / 2774.5 | 66.6 / 456.3 / 4182.9 | 61.0 / 438.6 / 4119.2 |                     - |                     - |

<sub>The values are medians of 90 runs. `-` means that the case doesn't exist on this platform.</sub>

- **Java hooks:** the cheapest filter. With `javaStackTrace`, it also saves the stack trace of the calls it drops.

### Decode

How long it takes to read one value and turn it into what the event shows. A return value uses the same decoders as an argument, so it takes the same time.

#### Simple Values

Numbers and short texts. The Java texts on this page are passed as an `Object`: for a parameter of the type `String`, Frida already reads the text for the hook.

| Simple value                                | A15 x86_64 (µs) | A16 x86_64 (µs) | A15 ARM64 (µs) | A16 ARM64 (µs) | iPhone (µs) | Simulator (µs) |
| ------------------------------------------- | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Native: an `int`                            |            0.52 |            0.53 |           0.74 |           0.76 |        0.50 |           0.65 |
| Native: a `char *` of 16 characters         |            3.96 |            3.93 |           5.32 |           5.29 |        3.52 |           4.66 |
| Java: an `int`                              |            0.54 |            0.54 |           0.78 |           0.78 |           - |              - |
| Java: a `String` of 16 characters           |            4.74 |            4.96 |           6.68 |           6.80 |           - |              - |
| Objective-C: an `int`                       |               - |               - |              - |              - |        0.94 |           1.24 |
| Objective-C: an `NSString` of 16 characters |               - |               - |              - |              - |        2.75 |           3.80 |
| Swift: an `Int`                             |               - |               - |              - |              - |        0.74 |           0.99 |
| Swift: a `String` of 16 characters          |               - |               - |              - |              - |        3.57 |           4.42 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Complex Objects

frooky reads several fields of one object, or calls its methods:

| Complex object                                        | A15 x86_64 (µs) | A16 x86_64 (µs) | A15 ARM64 (µs) | A16 ARM64 (µs) | iPhone (µs) | Simulator (µs) |
| ----------------------------------------------------- | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Native: a `struct sockaddr *` with an IPv4 address    |             3.4 |             3.4 |            5.6 |            5.6 |         3.1 |            4.3 |
| Java: an `Intent` without extras                      |            44.3 |            41.8 |           75.1 |           77.2 |           - |              - |
| Java: a `KeyGenParameterSpec`, through its getters    |           407.8 |           382.9 |          493.9 |          495.1 |           - |              - |
| Objective-C: an `NSURLRequest`, by its `-description` |               - |               - |              - |              - |         4.6 |            6.5 |
| Swift: a struct of 4 `Int`                            |               - |               - |              - |              - |        14.6 |           18.1 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Large Values

How the time grows with the size, for texts and for lists. The largest values here are as large as the default [limits](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values): 1,000 characters and 100 elements.

| Text of 10 / 100 / 1,000 characters |  A15 x86_64 (µs) |  A16 x86_64 (µs) |   A15 ARM64 (µs) |   A16 ARM64 (µs) |      iPhone (µs) |   Simulator (µs) |
| ----------------------------------- | ---------------: | ---------------: | ---------------: | ---------------: | ---------------: | ---------------: |
| Native: a `char *`                  | 3.8 / 5.8 / 26.5 | 3.8 / 5.7 / 26.7 | 5.1 / 8.1 / 33.9 | 5.1 / 7.8 / 33.5 | 3.4 / 5.2 / 22.8 | 4.5 / 7.2 / 33.9 |
| Java: a `String`                    | 4.8 / 5.2 /  9.8 | 4.8 / 5.3 / 10.2 | 6.7 / 7.1 / 11.3 | 6.9 / 7.2 / 11.6 |                - |                - |
| Objective-C: an `NSString`          |                - |                - |                - |                - | 2.7 / 2.7 /  3.0 | 3.8 / 3.7 /  4.2 |
| Swift: a `String`                   |                - |                - |                - |                - | 3.5 / 4.3 / 11.9 | 4.3 / 5.5 / 17.0 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

| List of 1 / 10 / 100 short texts   |     A15 x86_64 (µs) |      A16 x86_64 (µs) |        A15 ARM64 (µs) |        A16 ARM64 (µs) |        iPhone (µs) |     Simulator (µs) |
| ---------------------------------- | ------------------: | -------------------: | --------------------: | --------------------: | -----------------: | -----------------: |
| Native: a `char **` with a `slice` |  5.0 / 35.0 / 335.3 |  4.8 /  34.5 / 329.0 |  6.9 /  49.6 /  468.8 |  6.9 /  49.4 /  473.9 | 4.5 / 30.6 / 299.1 | 5.9 / 40.9 / 388.6 |
| Java: an `ArrayList`               | 23.5 / 98.0 / 822.7 | 24.4 / 100.4 / 869.6 | 34.8 / 141.6 / 1183.7 | 35.4 / 144.6 / 1214.7 |                  - |                  - |
| Objective-C: an `NSArray`          |                   - |                    - |                     - |                     - | 5.5 / 32.2 / 291.7 | 7.6 / 44.9 / 423.7 |
| Swift: a `[String]`                |                   - |                    - |                     - |                     - | 3.5 / 15.1 / 132.6 | 4.4 / 19.6 / 165.4 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Nested Values

Lists in lists. With 10 elements per level, 1 / 2 / 3 levels hold 10 / 100 / 1,000 short texts. With 1 element per level, the lists go down to the default `maxDepth` of 10. Native decoders don't nest:

| Nested lists                                                    |   A15 x86_64 (µs) |    A16 x86_64 (µs) |     A15 ARM64 (µs) |     A16 ARM64 (µs) |     iPhone (µs) |  Simulator (µs) |
| --------------------------------------------------------------- | ----------------: | -----------------: | -----------------: | -----------------: | --------------: | --------------: |
| Java: `ArrayList`, 10 elements per level, 1 / 2 / 3 levels      | 98 / 1170 / 11784 | 100 / 1159 / 12069 | 142 / 1613 / 18263 | 145 / 1650 / 17171 |               - |               - |
| Java: `ArrayList`, 1 element per level, 1 / 5 / 10 levels       | 23 /  170 /   351 |  24 /  169 /   373 |  35 /  251 /   504 |  35 /  267 /   544 |               - |               - |
| Objective-C: `NSArray`, 10 elements per level, 1 / 2 / 3 levels |                 - |                  - |                  - |                  - | 32 / 318 / 3305 | 45 / 454 / 4518 |
| Objective-C: `NSArray`, 1 element per level, 1 / 5 / 10 levels  |                 - |                  - |                  - |                  - |  6 /  17 /   31 |  8 /  22 /   41 |
| Swift: `[String]`, 10 elements per level, 1 / 2 / 3 levels      |                 - |                  - |                  - |                  - | 15 / 176 / 1710 | 20 / 243 / 2238 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

#### Decoder Options

[Decoders](./decoders.md#built-in-decoders) that a hook file selects with `decoder`:

| `decoder`                            | A15 x86_64 (µs) | A16 x86_64 (µs) | A15 ARM64 (µs) | A16 ARM64 (µs) | iPhone (µs) | Simulator (µs) |
| ------------------------------------ | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| Native: `bitmask` of 4 flags         |             4.2 |             4.3 |            6.8 |            6.7 |         4.6 |            5.9 |
| Native: `hex` of 1,000 bytes         |             3.2 |             3.2 |            4.2 |            4.2 |         2.7 |            3.8 |
| Native: `fd` of a socket             |            14.9 |            15.2 |           23.1 |           24.2 |        10.2 |           13.9 |
| Native: `base64` of 1,000 characters |            82.6 |            85.9 |           97.2 |           97.3 |        66.4 |          101.0 |
| Java: `getters` of a `Currency`      |            46.6 |            37.7 |           64.9 |           55.0 |           - |              - |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

### Stack Trace

How long it takes to record the [stack trace](./filters-and-stack-traces.md#stack-traces) with 5 / 16 frames. 5 is the default of `maxStackFrames`, and 16 the most that Frida records of a native stack. The call comes from a deep stack, so that there are enough frames:

| Stack trace with 5 / 16 frames                            | A15 x86_64 (µs) | A16 x86_64 (µs) |  A15 ARM64 (µs) |  A16 ARM64 (µs) | iPhone (µs) | Simulator (µs) |
| --------------------------------------------------------- | --------------: | --------------: | --------------: | --------------: | ----------: | -------------: |
| Native: `nativeStackTrace`                                |     11.9 / 19.6 |     11.9 / 19.2 |   12.2 /   32.0 |   12.0 /   33.0 |   2.9 / 6.8 |      4.2 / 9.3 |
| Native: `nativeStackTrace`, main thread of an Android app |     12.0 / 20.1 |     12.0 / 19.4 | 1100.8 / 1125.9 | 1185.1 / 1196.0 |           - |              - |
| Java: `javaStackTrace`                                    |     17.1 / 16.9 |     17.1 / 16.6 |   27.8 /   27.3 |   31.0 /   29.6 |           - |              - |
| Objective-C: `nativeStackTrace`                           |               - |               - |               - |               - |  11.5 / 9.1 |      4.0 / 8.9 |
| Swift: `nativeStackTrace`                                 |               - |               - |               - |               - |   3.2 / 7.3 |      4.1 / 9.2 |

<sub>The values are medians of 9 runs. `-` means that the case doesn't exist on this platform.</sub>

- **On the main thread of an Android app on ARM64**, a native hook needs much longer for `nativeStackTrace` than on any other thread. Combine it with a `callerFilter` or `argFilter` if the app calls the function often.
- **On an iPhone without a jailbreak**, an Objective-C hook only gets 3 to 5 frames, whatever `maxStackFrames` says: Frida's own frames take the rest of the 16.
- **With `javaStackTrace`**, the call only captures the stack: its frames are read when the event is sent.

### Event Handling

The thread of the app only puts the event into a queue. frooky's own thread takes it from there, writes it as text and sends it to the host, which writes it to `output.ndjson`.

The bandwidth is how much arrives in this file while the app calls a hook as often as it can. Each value shows 1,000 events per second / MB per second:

| Bandwidth                                  | A15 x86_64 (1,000/s, MB/s) | A16 x86_64 (1,000/s, MB/s) | A15 ARM64 (1,000/s, MB/s) | A16 ARM64 (1,000/s, MB/s) | iPhone (1,000/s, MB/s) | Simulator (1,000/s, MB/s) |
| ------------------------------------------ | -------------------------: | -------------------------: | ------------------------: | ------------------------: | ---------------------: | ------------------------: |
| Small events: an `int`                     |                79.3 / 20.8 |                79.5 / 20.9 |               57.6 / 15.0 |               54.8 / 14.3 |            95.7 / 23.9 |               76.1 / 19.9 |
| Large events: a text of 1,000 characters   |                18.8 / 23.7 |                18.9 / 23.9 |               13.7 / 17.2 |               12.9 / 16.3 |            22.5 / 28.2 |               17.1 / 21.6 |
| Small events from a busy target: 4 threads |                68.7 / 18.0 |                69.5 / 18.3 |               42.6 / 11.1 |               40.9 / 10.7 |            82.2 / 20.5 |               65.0 / 17.0 |

<sub>The values are medians of 3 runs of 5 seconds each.</sub>

- **These are native hooks**, as they are the fastest and so produce the most events. Events are sent the same way in all languages, but a Java hook takes longer per call and so produces fewer events, see [Time per Call](#time-per-call).
- **No events were dropped** in any of these cases, on any device.
- **More threads don't record more events**, as only one thread at a time runs a hook's JavaScript.
- **The host isn't the limit.** On the desktop, frooky writes 2.8 million short events per second to `output.ndjson`, 210,000 with `--minimal`, 110,000 with `--format json`, and 32,000 with `--print-events` (the fastest of 3 runs).

## Start and Attach

### Attach

The time from running `frooky` until all hooks are ready, which includes the start of Python, the connection and loading the agent:

| Attach to a running app      | A15 x86_64 (ms) | A16 x86_64 (ms) | A15 ARM64 (ms) | A16 ARM64 (ms) | iPhone (ms) | Simulator (ms) |
| ---------------------------- | --------------: | --------------: | -------------: | -------------: | ----------: | -------------: |
| 1 Java method                |             671 |             665 |            948 |           1056 |           - |              - |
| `javax.crypto.*` and `EVP_*` |             760 |             778 |           1129 |           1198 |           - |              - |
| 1 Objective-C method         |               - |               - |              - |              - |         728 |            753 |
| `-*` of `NSURL` and `CC*`    |               - |               - |              - |              - |         710 |            979 |
| 1 Swift method (preview)     |               - |               - |              - |              - |         686 |            869 |

<sub>The values are medians of 10 runs. `-` means that the case doesn't exist on this platform.</sub>

`javax.crypto.*` and `EVP_*` hook more than 500 methods and functions, `-*` of `NSURL` and `CC*` more than 1,200.

### Start an Android App

frooky spawns the app (`-f`) and installs the hooks [before the app's code runs](./startup-and-stability.md#early-hooking). "First screen" is the time that Android reports from the start request until the app has drawn its first screen, including the time in which Frida holds the app:

| App started, first screen            | A15 x86_64 (ms) | A16 x86_64 (ms) | A15 ARM64 (ms) | A16 ARM64 (ms) |
| ------------------------------------ | --------------: | --------------: | -------------: | -------------: |
| Without Frida and frooky             |             542 |             490 |           1146 |           1135 |
| Spawned by Frida, no script          |             596 |             552 |           1256 |           1248 |
| frooky, 1 Java method                |            1022 |             972 |           2046 |           1994 |
| frooky, `javax.crypto.*` and `EVP_*` |            1288 |            1222 |           2286 |           2268 |

<sub>The values are medians of 10 runs.</sub>

- **Most of the additional time doesn't depend on the number of hooks:** it comes from the agent and the Java bridge.
- **iOS** isn't in this table, as Frida can't spawn an app with Frida Gadget.

## Memory

What an Android app needs 2 seconds after its first screen (PSS):

| App started, memory                  | A15 x86_64 (MB) | A16 x86_64 (MB) | A15 ARM64 (MB) | A16 ARM64 (MB) |
| ------------------------------------ | --------------: | --------------: | -------------: | -------------: |
| Without Frida and frooky             |              75 |              82 |             74 |             86 |
| Spawned by Frida, no script          |              86 |              93 |             83 |             98 |
| frooky, 1 Java method                |             105 |             110 |            103 |            117 |
| frooky, `javax.crypto.*` and `EVP_*` |             113 |             120 |            112 |            127 |

<sub>The values are medians of 10 runs.</sub>

What an iOS app with Frida Gadget needs 2 seconds after the hooks are ready (memory footprint, as Xcode shows it). The app contains Gadget also without frooky:

| App with Frida Gadget     | iPhone (MB) | Simulator (MB) |
| ------------------------- | ----------: | -------------: |
| Without frooky            |          18 |             30 |
| 1 Objective-C method      |          89 |             79 |
| `-*` of `NSURL` and `CC*` |         101 |             93 |
| 1 Swift method (preview)  |          90 |            146 |

<sub>The values are medians of 10 runs.</sub>

Most of the memory is needed for the first hook: it comes from the agent and the bridges to Java, Objective-C and Swift. The two platforms count memory differently.

## Stability

Two tests check that the app survives and no event is lost:

| Test                                                                  | A15 x86_64  | A16 x86_64  | A15 ARM64   | A16 ARM64   | iPhone      | Simulator   |
| --------------------------------------------------------------------- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- |
| Load on hooked functions for 5 seconds per case, with 4 threads       | ✅ 19 of 19 | ✅ 19 of 19 | ✅ 19 of 19 | ✅ 19 of 19 | ✅ 11 of 11 | ✅ 11 of 11 |
| Start the app with hundreds of hooks, with and without `installEarly` | ✅ 40 of 40 | ✅ 40 of 40 | ✅ 40 of 40 | ✅ 40 of 40 | -           | -           |

<sub>The values are the runs that passed. `-` means that the case doesn't exist on this platform.</sub>

- **During the load**, hooks are removed and installed again, frooky stops, libraries load, threads start and end, and hooked functions throw or call themselves. Some cases hook functions that Frida and frooky call too, e.g. `open`, `read`, `malloc` and `HashMap.put()`.
- **A case passes** if the app survives, every recorded call has an event, and no thread waits longer than 2 seconds.
- **In all cases together**, the app made 86 million calls, and frooky recorded 4.8 million events and dropped none. The longest single wait of a thread was 567 ms on Android and 85 ms on iOS, while hooks were removed and installed again.
- **The app starts** use patterns for Java classes and native libraries, both kinds of stack traces, and hooks on `open`, `read` and `close` with a `callerFilter`.

These tests don't cover every app: hooks on some functions are risky in any case, see [Low-Level Functions](./startup-and-stability.md#low-level-functions).

## Test Environment

|             | A15 x86_64        | A16 x86_64           | A15 ARM64         | A16 ARM64            | iPhone                  | Simulator                              |
| ----------- | ----------------- | -------------------- | ----------------- | -------------------- | ----------------------- | -------------------------------------- |
| **Device**  | Android Emulator  | Android Emulator     | Android Emulator  | Android Emulator     | iPhone 16, no jailbreak | iPhone 18 Pro Max in the iOS Simulator |
| **System**  | Android 15        | Android 16           | Android 15        | Android 16           | iOS 27.3                | iOS 27.2                               |
| **Build**   | `AE3A.240806.043` | `BE2A.250530.026.F3` | `AE3A.240806.043` | `BE2A.250530.026.F3` | `24C69`                 | `24B8117`                              |
| **Kernel**  | Linux 6.6.50      | Linux 6.6.66         | Linux 6.6.30      | Linux 6.6.66         | Darwin 27.3.0           | Darwin 27.3.0                          |
| **RAM**     | 2.5 GB            | 2.5 GB               | 2.5 GB            | 2.5 GB               | 8 GB                    | That of the MacBook                    |
| **Runs on** | Desktop           | Desktop              | MacBook           | MacBook              | Apple A18, 6 cores      | MacBook                                |
| **Frida**   | `frida-server`    | `frida-server`       | `frida-server`    | `frida-server`       | Frida Gadget            | Frida Gadget                           |

| Machine     | Model                      | CPU                           | RAM     | System                      |
| ----------- | -------------------------- | ----------------------------- | ------- | --------------------------- |
| **Desktop** | -                          | AMD Ryzen 9 7950X3D, 16 cores | 46.5 GB | Ubuntu 26.04.1 LTS (64-bit) |
| **MacBook** | MacBook Pro 14-inch (2021) | Apple M1 Pro, 10 cores        | 32 GB   | macOS 27.3                  |

- **Versions:** frooky at commit `a528704`, Frida 17.32.1 and QuickJS, the default runtime.
- **Android emulators** have 4 CPU cores each.
- **frooky ran on the desktop** for all devices, and reached the MacBook and the iPhone over the local network.
- **One device per machine** was measured at a time, with no other programs in use.

An emulator isn't a phone: real Android phones weren't measured.

## Measure It Yourself

The scripts need the target apps and a checkout of the repository, see [Development](./develop.md#benchmarks). One of them alone, on one device:

```bash
uv run scripts/benchmark_hooks.py -d <id>             # Hook Execution
uv run scripts/benchmark_load.py -d <id>              # Event Handling
uv run scripts/benchmark_install.py -d <id>           # Hook Installation
uv run scripts/benchmark_startup.py -d <id>           # Start and Attach, Memory
uv run scripts/benchmark_load.py -d <id> --stress     # Stability
uv run scripts/stress_startup.py -d <id>              # Stability
```

A run of `benchmark_hooks.py` calls the hook for about 60 ms and is the average of its calls. All of them on all devices, with the number of runs of this page, also updates this page:

```bash
uv run scripts/generate_benchmark_tables.py --measure results
```
