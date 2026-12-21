# Set Values

`set` gives a method or function another value than the caller passed. frooky records; `set` is meant for a fixed value, e.g. to see how an app reacts to one.

What a `set` does to the app is your responsibility, see [Danger Zone](#danger-zone).

<!-- TOC -->

- [`set`: Change a Value](#set-change-a-value)
- [What `set` Writes](#what-set-writes)
- [Pointers](#pointers)
- [Where `set` Applies](#where-set-applies)
- [Danger Zone](#danger-zone)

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
{ "type": "int", "name": "arg", "originalValue": 2147483647, "value": 7 }
```

[`value`](./output.md#common-event-fields) is what the app got, as in every event, and `originalValue` what the caller passed. Only a value that frooky changed has an `originalValue`.

[Java](./java-hook-declaration.md), [native](./native-hook-declaration.md) and [Objective-C](./objc-hook-declaration.md) hooks set values. A [Swift hook (preview)](./swift-hook-declaration.md) logs a warning and records the call unchanged.

## What `set` Writes

The YAML value decides what frooky builds, and the declared type decides whether it fits:

| YAML                                    | Java                                                                  | Native (C)                                                      | Objective-C                                                |
| --------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- |
| `7`, `-1`                               | `int`, `long`, `short`, `byte`, and the boxed classes                 | every integer type, e.g. `int`, `size_t`                        | `NSInteger`, `int`, `long`, and the other C integers       |
| `0.5`                                   | `double`, `float`                                                     | `double`, `float`                                               | `double`, `float`, `CGFloat`                               |
| `true`, `false`                         | `boolean`                                                             | `bool`                                                          | `BOOL`                                                     |
| `"text"`                                | `java.lang.String`, `java.lang.StringBuilder`, `char` (one character) | a pointer to characters or bytes, as a C string, or a `jstring` | `NSString`, `NSMutableString`, or a `char *` as a C string |
| `~`                                     | `null`, for every object type                                         | `NULL`, for every pointer                                       | `nil`, for every object and pointer                        |
| `{ hex: "0f23" }`, `{ base64: "AAEC" }` | `byte[]`, `java.nio.ByteBuffer`                                       | the bytes behind a pointer, or a `jbyteArray`                   | `NSData`, `NSMutableData`, or the bytes behind a `char *`  |
| `[1, 2, 3]`                             | An array of the declared type, also nested, e.g. `int[][]`            | the numbers behind a pointer                                    | `NSArray`, its elements as in this table                   |
| `{ Host: x }`                           | `java.util.Map` with strings only, `android.os.Bundle`                | -                                                               | `NSDictionary` with `NSString` keys                        |

Hex accepts `0f23`, `0x0f23` and `x0f23`.

Whole numbers are exact up to the full 64 bits, e.g. `0xffffffffffffffff` for a `uint64_t`. An unsigned 64-bit type also takes `-1` for all bits.

An **object type** takes the value that fits it: a `java.lang.Object` or an `id` takes a string, a number or a boolean, as an `NSString` or `NSNumber` in Objective-C. frooky can't build an object of another class, e.g. a `java.security.Key`, an `NSURL`, a block, or a struct passed by value. A URL can often be set as the text that the app creates it from, e.g. on `Uri.parse` or `+[NSURL URLWithString:]`.

An object is a new one, so what the method changes in it, e.g. in a `StringBuilder`, doesn't reach the caller. A `java.nio.ByteBuffer` starts at position 0 and isn't a direct buffer.

In Objective-C, the value has to fit the class that the hook declares, so a number on an `NSString *` logs a warning. The return value of a method has no declared class, usually `id`: frooky can't check it, and an app that gets another class than it expects crashes. A list or map can't contain `~`.

## Pointers

Text, bytes or numbers set on a pointer become memory, which frooky puts where the hook's [`direction`](./decoders.md#direction-declare-the-time-of-decoding) says:

- **`direction: in`** (the default): frooky allocates memory of its own, with a `0` byte at its end, and passes it instead of the caller's pointer. The value can have any length, and the caller's own buffer stays as it is. Every call gets the same bytes, also if the function changed them in an earlier one. If another parameter has the length, set it too: the function reads as many bytes as it says, also past the end of a shorter value.
- **`direction: inout` and `out`**: frooky writes the bytes into the memory the caller passed, because the caller keeps that pointer and reads it after the call. `inout` writes before the call, `out` after it, where it changes what the event shows in `argsOut`. frooky writes as many bytes as the value has, so a longer value overwrites what follows the buffer, and a write into read-only memory, e.g. a string literal, fails with a warning.

A list of whole numbers fills the array in the width of the type the pointer points at, e.g. 4 bytes an `int`, and each number has to fit that type. Text gets a `0` byte at its end, as a C string.

Objective-C sets a `char *` or another non-object pointer to text, bytes or `~` only, always as memory of frooky's own.

## Where `set` Applies

- **Only to the calls the hook records.** An [`argFilter`](./filters-and-stack-traces.md#argument-filters) or [`callerFilter`](./filters-and-stack-traces.md#caller-filters) also decides which calls are changed, and a filter always compares the value the caller passed.
- **A value passed by value needs `direction: in`.** The caller passes it before the call, so frooky logs a warning for `set` with `direction: out` on anything but a pointer.
- **`set` on `returns` replaces only the value the caller gets.** The method or function still runs, so what it writes or sends still happens.
- **Of several hooks on the same method**, the last one in the file order that sets a value wins, and every event shows its own pair of values.

If the declared type can't take the value, frooky logs a warning once and records the call unchanged, so a wrong `set` never changes the app silently.

Anything beyond a fixed value, e.g. a value computed from the others, a call that isn't made at all, or a patched class, belongs in [your own script](./cli.md#custom-scripts).

Examples: [`android/java/10_set_values/`](./examples/android/java/10_set_values/), [`android/native/10_set_values/`](./examples/android/native/10_set_values/), [`ios/objc/10_set_values/`](./examples/ios/objc/10_set_values/).

## Danger Zone

**You are responsible for what a `set` does to the app.** frooky writes the value the hook file asks for. It checks whether the value fits the declared type, but not whether the app can handle it, so a `set` can crash the app, corrupt its memory or change its data. Take special care with:

- **Length:** if another parameter has the length of the value, set it too, in bytes and not in characters: `ü` has two in UTF-8.
- **Buffer size:** with `direction: inout` or `out`, a value longer than the caller's buffer overwrites what follows it, see [Pointers](#pointers).
- **Freed pointers:** don't set a pointer that the function or its caller frees, e.g. the result of `strdup`. The memory belongs to frooky, and `free()` on it can crash the app.
- **Null:** `~` can crash code that doesn't expect it.
- **Declared types:** frooky trusts the types in the hook file. It doesn't detect a wrong C type, or an `id` where the app expects another class.
- **Widely used functions:** without an `argFilter` or `callerFilter`, `set` changes every call the hook records, also those of libraries.

Record the calls without `set` first, to see the real types and values.
