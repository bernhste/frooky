# Set Values

`set` gives a method or function another value than the caller passed. frooky records; `set` is meant for a fixed value, e.g. to see how an app reacts to one.

<!-- TOC -->

- [`set`: Change a Value](#set-change-a-value)
- [What `set` Writes](#what-set-writes)
- [Pointers](#pointers)
- [Where `set` Applies](#where-set-applies)

<!-- /TOC -->

## `set`: Change a Value

`set` in the settings of a parameter or of `returns` replaces that value. The call still runs, and the event keeps both values:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveInt
    params:
      - [int, arg, { set: 7 }]
    returns: { set: 0 }
```

```json
{ "type": "int", "name": "arg", "originalValue": 2147483647, "setValue": 7 }
```

`originalValue` is what the caller passed, `setValue` what the app got, instead of the [`value`](./output.md#common-event-fields) of a value that frooky only records.

[Java](./java-hook-declaration.md), [native](./native-hook-declaration.md) and [Objective-C](./objc-hook-declaration.md) hooks set values. A [Swift hook (preview)](./swift-hook-declaration.md) logs a warning and records the call unchanged.

## What `set` Writes

The YAML value decides what frooky builds, and the declared type decides whether it fits:

| YAML                                    | Java                                                       | Native (C)                               | Objective-C                                          |
| --------------------------------------- | ---------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------- |
| `7`, `-1`                               | `int`, `long`, `short`, `byte`, and the boxed classes      | every integer type, e.g. `int`, `size_t` | `NSInteger`, `int`, `long`, and the other C integers |
| `0.5`                                   | `double`, `float`                                          | `double`, `float`                        | `double`, `float`, `CGFloat`                         |
| `true`, `false`                         | `boolean`                                                  | `bool`                                   | `BOOL`                                               |
| `"text"`                                | `java.lang.String`, `char` (one character)                 | a pointer, as a C string                 | `NSString`, or a `char *` as a C string              |
| `~`                                     | `null`, for every object type                              | `NULL`, for every pointer                | `nil`, for every object and pointer                  |
| `{ hex: "0f23" }`, `{ base64: "AAEC" }` | `byte[]`                                                   | the bytes behind a pointer               | `NSData`, or the bytes behind a `char *`             |
| `[1, 2, 3]`                             | An array of the declared type, also nested, e.g. `int[][]` | the numbers behind a pointer             | `NSArray`, its elements as in this table             |
| `{ Host: x }`                           | `java.util.Map` and `android.os.Bundle`                    | -                                        | `NSDictionary` with `NSString` keys                  |

Hex accepts `0f23`, `0x0f23` and `x0f23`.

An **object type** takes the value that fits it: a `java.lang.Object` or an `id` takes a string, a number or a boolean, as an `NSString` or `NSNumber` in Objective-C. frooky can't build an object of another class, e.g. a `java.security.Key`, a block, or a struct passed by value.

## Pointers

Text, bytes or numbers set on a pointer become memory, which frooky puts where the hook's [`direction`](./decoders.md#direction-declare-the-time-of-decoding) says:

- **`direction: in`** (the default): frooky allocates memory of its own, with a `0` byte at its end, and passes it instead of the caller's pointer. The value can have any length, and the caller's own buffer stays as it is.
- **`direction: inout` and `out`**: frooky writes the bytes into the memory the caller passed, because the caller keeps that pointer and reads it after the call. `inout` writes before the call, `out` after it, where it changes what the event shows in `argsOut`. frooky writes as many bytes as the value has, so a longer value overwrites what follows the buffer, and a write into read-only memory, e.g. a string literal, fails with a warning.

A list of whole numbers fills the array in the width of the type the pointer points at, e.g. 4 bytes an `int`. Text gets a `0` byte at its end, as a C string.

Objective-C sets a `char *` or another non-object pointer to text, bytes or `~` only, always as memory of frooky's own.

## Where `set` Applies

- **Only to the calls the hook records.** An [`argFilter`](./filters-and-stack-traces.md#argument-filters) or [`callerFilter`](./filters-and-stack-traces.md#caller-filters) also decides which calls are changed, and a filter always compares the value the caller passed.
- **A value passed by value needs `direction: in`.** The caller passes it before the call, so frooky logs a warning for `set` with `direction: out` on anything but a pointer.
- **`set` on `returns` replaces only the value the caller gets.** The method or function still runs, so what it writes or sends still happens.
- **Of several hooks on the same method**, the last one in the file order that sets a value wins, and every event shows its own pair of values.

If the declared type can't take the value, frooky logs a warning once and records the call unchanged, so a wrong `set` never changes the app silently.

Anything beyond a fixed value, e.g. a value computed from the others, a call that isn't made at all, or a patched class, belongs in [your own script](./cli.md#custom-scripts).

Examples: [`android/java/10_set_values/`](./examples/android/java/10_set_values/), [`android/native/10_set_values/`](./examples/android/native/10_set_values/), [`ios/objc/10_set_values/`](./examples/ios/objc/10_set_values/).
