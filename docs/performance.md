# Performance

How long a call of a hooked function or method takes, and how many events frooky can record, measured on Android and iOS in December 2026. How to keep an app fast is in [Tips for Optimal Performance](#tips-for-optimal-performance).

Hooks are installed once, when frooky starts or when a library loads. That takes a few milliseconds per hook with exact names, and longer with wildcards and for Swift hooks, see [Hook Installation](./under-the-hood/performance.md#hook-installation). [Additional Performance Measurements](./under-the-hood/performance.md) also shows the times of each step in detail, and covers startup, memory and stability.

These devices were measured. The charts show four of them, as the other two have similar times:

| Column                       | Device                                  | Processor                     |
| ---------------------------- | --------------------------------------- | ----------------------------- |
| API 35 x86_64, API 36 x86_64 | Android Emulator with Android 15 and 16 | AMD Ryzen 9 7950X3D (desktop) |
| API 35 ARM64, API 36 ARM64   | Android Emulator with Android 15 and 16 | Apple M1 Pro (MacBook)        |
| iPhone                       | iPhone 16 without a jailbreak           | Apple A18                     |
| iOS Simulator                | iOS Simulator                           | Apple M1 Pro (MacBook)        |

- **Compare the rows of a chart, not the devices:** they are different hardware. No real Android phone was measured, whose times can differ from those of an emulator.
- **`░` is the time of the rows above, and `█` is what a row adds.** The total is the sum of all added times. `~0` means that a step takes less time than the runs differ.
- **The hooked apps are small test apps**, and no other programs were in use, see [Test Environment](./under-the-hood/performance.md#test-environment).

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

The charts show how long a hooked call takes, and how much each feature adds. All rows of a chart hook the same function or method and call it with the same values. Only the hook changes: each row has everything of the rows above it, and one more feature. Each run measures all rows one after the other, and "added" compares a row with the one above it in the same run.

- **The time** is measured in the app, on a worker thread that calls the function, from just before the call until it returns. Sending the event to the host isn't included, see [Event Throughput](#event-throughput).
- **Not hooked:** the function or method itself. It keeps the CPU busy for about 1 µs, so that you can compare the hooks with a function that does some work. All other rows include this time.
- **Simple hook:** frooky only records the call: it creates the event and puts it into its queue, without any values. The time includes what Frida needs to intercept the call, which is most of it in a Java hook. [Its installation](./under-the-hood/performance.md#hook-installation) isn't included.
- **Decoders:** a native hook only decodes what it declares. **The hooks of the other languages always decode all arguments and the return value**, so a real one takes at least the time of the row with the return value. The benchmark switches their decoders off to show what each one takes. In Swift, the simple hook still includes 4-6 µs to fetch the arguments and the return value from the registers.
- **Values:** each row names the value that it adds. Other values take other times, from less than 1 µs to several ms, see [Decode](./under-the-hood/performance.md#decode).
- **Filters:** they match, so that every call is recorded. A call that they drop costs less, see [Filter](./under-the-hood/performance.md#filter).
- **Full speed:** many calls in a row are measured, with a processor that has reached its full speed. The first calls after a pause take longer, on the iPhone up to twice as long, and so does the [first call on a new thread](./under-the-hood/performance.md#filter). On Android's main thread, `nativeStackTrace` can take [much longer](./under-the-hood/performance.md#stack-trace).

The native function takes an `int`, a `struct sockaddr *` and a buffer of 16 bytes, and returns an `int`. With `inout`, frooky decodes the buffer before and after the call:

```text
Native hook, █ ≈ 4.7 µs

                               API 35 x86_64     added (µs) total (µs)   API 36 ARM64      added (µs) total (µs)
Not hooked                     ▏                                   1.1   ▏                                   1.0
frooky: simple hook            █                       +3.9        5.0   █                       +6.0        7.0
+ int argument                 ░▏                      +1.7        6.7   ░█                      +2.8        9.8
+ struct sockaddr * argument   ░█                      +4.0       10.7   ░░██                    +7.1       16.9
+ int return value             ░░█                     +2.8       13.5   ░░░░█                   +3.5       20.4
+ inout buffer of 16 bytes     ░░░██                   +8.5       22.0   ░░░░░███               +13.9       34.3
+ nativeStackTrace             ░░░░░████              +17.7       39.7   ░░░░░░░░█████          +22.3       56.6
+ javaStackTrace               ░░░░░░░░░██            +11.4       51.1   ░░░░░░░░░░░░░██        +11.7       68.3
+ argFilter on the int         ░░░░░░░░░░░█            +3.3       54.4   ░░░░░░░░░░░░░░░▏        +1.4       69.7
+ callerFilter                 ░░░░░░░░░░░░▏           +1.8       56.2   ░░░░░░░░░░░░░░░▏        +1.8       71.5
+ set on the int               ░░░░░░░░░░░░█           +6.4       62.6   ░░░░░░░░░░░░░░░██       +8.9       80.4

                               iPhone            added (µs) total (µs)   iOS Simulator     added (µs) total (µs)
Not hooked                     ▏                                   1.0   ▏                                   1.0
frooky: simple hook            █                       +4.0        5.0   █                       +5.1        6.1
+ int argument                 ░▏                      +1.6        6.6   ░▏                      +1.8        7.9
+ struct sockaddr * argument   ░█                      +4.8       11.4   ░█                      +6.6       14.5
+ int return value             ░░█                     +3.2       14.6   ░░█                     +2.8       17.3
+ inout buffer of 16 bytes     ░░░██                  +10.1       24.7   ░░░███                 +12.7       30.0
+ nativeStackTrace             ░░░░░█                  +6.2       30.9   ░░░░░░██                +8.9       38.9
+ argFilter on the int         ░░░░░░▏                 +2.3       33.2   ░░░░░░░░▏               +1.8       40.7
+ callerFilter                 ░░░░░░                    ~0       33.2   ░░░░░░░░▏               +1.4       42.1
+ set on the int               ░░░░░░██                +7.9       41.1   ░░░░░░░░██              +7.7       49.8
```

<sub>The added times are medians of 9 runs.</sub>

The Java method takes an `int`, an `Intent` without extras and a `byte[]` of 16 bytes, and returns an `int`:

```text
Java hook, █ ≈ 10.1 µs

                             API 35 x86_64      added (µs) total (µs)   API 36 ARM64       added (µs) total (µs)
Not hooked                   ▏                                    1.2   ▏                                    1.1
frooky: simple hook          ██                      +25.1       26.3   ████                    +41.8       42.9
+ int argument               ░░▏                      +1.4       27.7   ░░░░▏                    +3.5       46.4
+ Intent argument            ░░████                  +41.4       69.1   ░░░░██████              +60.0      106.4
+ int return value           ░░░░░░▏                  +0.7       69.8   ░░░░░░░░░░▏              +1.6      108.0
+ inout byte[] of 16 bytes   ░░░░░░██                +18.1       87.9   ░░░░░░░░░░███           +26.4      134.4
+ javaStackTrace             ░░░░░░░░██              +20.4      108.3   ░░░░░░░░░░░░░██         +24.1      158.5
+ argFilter on the int       ░░░░░░░░░░▏              +4.1      112.4   ░░░░░░░░░░░░░░░▏         +1.0      159.5
+ callerFilter               ░░░░░░░░░░█             +10.7      123.1   ░░░░░░░░░░░░░░░██       +19.8      179.3
+ set on the int             ░░░░░░░░░░░▏             +5.0      128.1   ░░░░░░░░░░░░░░░░░▏       +3.4      182.7
```

<sub>The added times are medians of 9 runs.</sub>

The Objective-C method takes an `int`, an `NSURLRequest` and a buffer of 16 bytes, and returns an `int`. frooky reads the `NSURLRequest` through its `-description`:

```text
Objective-C hook, █ ≈ 3.0 µs

                             iPhone             added (µs) total (µs)   iOS Simulator      added (µs) total (µs)
Not hooked                   ▏                                    1.1   ▏                                    1.1
frooky: simple hook          ███                      +7.6        8.7   ██                       +6.1        7.2
+ int argument               ░░░▏                     +1.3       10.0   ░░█                      +3.8       11.0
+ NSURLRequest argument      ░░░██                    +6.0       16.0   ░░░███                   +8.4       19.4
+ int return value           ░░░░░█                   +2.3       18.3   ░░░░░░█                  +3.2       22.6
+ inout buffer of 16 bytes   ░░░░░░███                +9.1       27.4   ░░░░░░░████             +11.7       34.3
+ nativeStackTrace           ░░░░░░░░░████           +11.3       38.7   ░░░░░░░░░░░███           +9.2       43.5
+ argFilter on the int       ░░░░░░░░░░░░░▏           +1.5       40.2   ░░░░░░░░░░░░░░█          +2.3       45.8
+ callerFilter               ░░░░░░░░░░░░░▏           +0.7       40.9   ░░░░░░░░░░░░░░░▏         +0.4       46.2
+ set on the int             ░░░░░░░░░░░░░██          +5.7       46.6   ░░░░░░░░░░░░░░░███       +7.9       54.1
```

<sub>The added times are medians of 9 runs.</sub>

The Swift method takes a `Bool`, a `String` and a `Double`, and returns a `Double`:

```text
Swift hook (preview), █ ≈ 2.1 µs

                              iPhone            added (µs) total (µs)   iOS Simulator     added (µs) total (µs)
Not hooked                    ▏                                   1.0   ▏                                   1.0
frooky: simple hook           ████                    +9.1       10.1   ██████                 +11.9       12.9
+ Bool and Double arguments   ░░░░██                  +3.2       13.3   ░░░░░░█                 +3.0       15.9
+ String argument             ░░░░░░███               +5.4       18.7   ░░░░░░░███              +6.6       22.5
+ Double return value         ░░░░░░░░░▏              +0.9       19.6   ░░░░░░░░░░▏             +0.8       23.3
+ nativeStackTrace            ░░░░░░░░░███            +6.3       25.9   ░░░░░░░░░░████          +9.0       32.3
+ argFilter on the Bool       ░░░░░░░░░░░░█           +1.3       27.2   ░░░░░░░░░░░░░░█         +2.2       34.5
+ callerFilter                ░░░░░░░░░░░░░▏          +0.6       27.8   ░░░░░░░░░░░░░░░█        +1.1       35.6
```

<sub>The added times are medians of 9 runs.</sub>

[Performance](./under-the-hood/README.md#performance) in Under the Hood explains where the time goes.

### Event Throughput

The thread of the app only puts the event into a queue. frooky's own thread takes it from there, writes it as text and sends it to the host, which writes it to `output.ndjson`.

The bandwidth is how much arrives in this file while the app calls a hook as often as it can. Each value shows 1,000 events per second / MB per second:

| Bandwidth                                  | API 35 x86_64 (1,000/s, MB/s) | API 36 x86_64 (1,000/s, MB/s) | API 35 ARM64 (1,000/s, MB/s) | API 36 ARM64 (1,000/s, MB/s) | iPhone (1,000/s, MB/s) | iOS Simulator (1,000/s, MB/s) |
| ------------------------------------------ | ----------------------------: | ----------------------------: | ---------------------------: | ---------------------------: | ---------------------: | ----------------------------: |
| Small events: an `int`                     |                   79.3 / 20.8 |                   79.5 / 20.9 |                  57.6 / 15.0 |                  54.8 / 14.3 |            95.7 / 23.9 |                   76.1 / 19.9 |
| Large events: a text of 1,000 characters   |                   18.8 / 23.7 |                   18.9 / 23.9 |                  13.7 / 17.2 |                  12.9 / 16.3 |            22.5 / 28.2 |                   17.1 / 21.6 |
| Small events from a busy target: 4 threads |                   68.7 / 18.0 |                   69.5 / 18.3 |                  42.6 / 11.1 |                  40.9 / 10.7 |            82.2 / 20.5 |                   65.0 / 17.0 |

<sub>The values are medians of 3 runs of 5 seconds each.</sub>

- **These are native hooks**, as they are the fastest and so produce the most events. Events are sent the same way in all languages, but a Java hook takes longer per call and so produces fewer events, see the charts above.
- **No events were dropped** in any of these cases, on any device.
- **More threads don't record more events**, as only one thread at a time runs a hook's JavaScript.
- **The host isn't the limit.** On the desktop, frooky writes 2.8 million short events per second to `output.ndjson`, 210,000 with `--minimal`, 110,000 with `--format json`, and 32,000 with `--print-events` (the fastest of 3 runs).

## Tips for Optimal Performance

What counts is the time per call times the number of calls. Press `s` while frooky runs to see [which hook has the most calls](./cli.md#hook-statistics).

| Do                                                                   | Avoid                                                                                                                               | Time per call                                                                                                               |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Hook what the app calls rarely:** one method instead of a pattern  | Functions that the app calls all the time, e.g. `malloc` or `HashMap.put()`, without a filter                                       | A function of 1 µs takes 4.5-6.8 times as long with a simple native hook                                                    |
| **Hook the native function** if it shows the same as the Java method | Java hooks for frequent calls                                                                                                       | 13-21 µs for a native hook that decodes two arguments and the return value, 70-110 µs for such a Java hook                  |
| **Use a `callerFilter`** in native, Objective-C and Swift hooks      | An `argFilter` that does the same, and stack traces: with them, the `callerFilter` runs in JavaScript                               | 0.18-2.3 µs for a call that a `callerFilter` drops, 3.7-8.3 µs for an `argFilter`                                           |
| **Use an `argFilter`** in Java hooks                                 | A `callerFilter` to save time, as it reads the Java stack in every call                                                             | 24-44 µs for a Java call that an `argFilter` drops, 39-68 µs for a `callerFilter`                                           |
| **Declare only the parameters you need** in native hooks             | Parameters and return values that you don't look at                                                                                 | 1.6-7 µs more for each parameter or return value                                                                            |
| **Use `inout` only for a buffer that the function changes**          | `inout` for a buffer that it only reads                                                                                             | 7.8-15 µs for a buffer of 16 bytes, as frooky decodes it twice                                                              |
| **Record stack traces only where you need them**, with a filter      | Stack traces for all hooks of a file, above all native ones on [Android's main thread](./under-the-hood/performance.md#stack-trace) | 6.2-23 µs more with `nativeStackTrace`, 20-24 µs more with `javaStackTrace` in Java hooks, and again when the event is sent |
| **Lower `maxLength` and `maxItems`** for large values                | Large objects if you only need one value of them                                                                                    | 0.79-1.3 ms for a Java list with 100 texts, 2.8-6.8 µs for a short text                                                     |
