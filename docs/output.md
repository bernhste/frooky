# Output Format

frooky writes every recorded call as an event to `output.ndjson` (`output.json` with `--format json`), or to the file given with `-o`. The file is overwritten on every run, see [Security](./security.md#the-output-file). It only contains events, the log messages are shown in the terminal.

<!-- TOC -->

- [Common Event Fields](#common-event-fields)
  - [`hashCode`](#hashcode)
- [`hook-java` Events](#hook-java-events)
  - [Java Types in Events](#java-types-in-events)
- [`hook-native` Events](#hook-native-events)
- [`hook-objc` Events (iOS)](#hook-objc-events-ios)
- [`hook-swift` Events (iOS, Preview)](#hook-swift-events-ios-preview)
- [Minimal Output](#minimal-output)
- [JSON Output](#json-output)
- [Printing Events to the Terminal](#printing-events-to-the-terminal)

<!-- /TOC -->

By default, the file is NDJSON: each line is one JSON object. `jq . output.ndjson` pretty-prints it, and log tools such as Grafana or Kibana can read it directly. Other formats:

| Option                                               | Output                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------- |
| [`--format json`](#json-output)                      | One JSON array, formatted to be readable                               |
| [`--minimal`](#minimal-output)                       | Only the essential fields                                              |
| `--keep-empty-fields`                                | Also the [fields that are empty](#common-event-fields)                 |
| [`--frida-types`](#java-types-in-events)             | Java types in the syntax of Frida                                      |
| [`--print-events`](#printing-events-to-the-terminal) | Events in the terminal too. Not affected by `--format` and `--minimal` |

## Common Event Fields

The fields of an event always have this order. The fields that name the hooked method or function come after `type`, and depend on the kind of hook.

| Field         |       Type       | Description                                                                                                                              |
| ------------- | :--------------: | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          |     `string`     | Unique identifier (UUID)                                                                                                                 |
| `timestamp`   |     `string`     | When the call returned, threw or completed, in ISO 8601 UTC. ¹                                                                           |
| `type`        |     `string`     | `hook-java`, `hook-native`, `hook-objc` or `hook-swift`                                                                                  |
| `hashCode`    |     `string`     | The object or function of the call, as a 32-bit hash in hex, see [below](#hashcode)                                                      |
| `argsIn`      | `DecodedValue[]` | Arguments decoded on entry (`direction: in` or `inout`)                                                                                  |
| `argsOut`     | `DecodedValue[]` | Arguments decoded on return (`direction: out` or `inout`)                                                                                |
| `returnValue` |  `DecodedValue`  | The return value. Native hooks only have it with [`returns`](./hook-files.md#return-values) or for a known function                      |
| `exception`   |     `string`     | Java and Swift hooks: what was thrown, e.g. `java.lang.ClassNotFoundException: com.example.Missing`. The event then has no `returnValue` |
| `stackTrace`  |     `object`     | `javaStackTrace`, `nativeStackTrace` and `skipped`, if [enabled](./filters-and-stack-traces.md#stack-traces)                             |

¹ A native, Objective-C or synchronous non-throwing Swift hook without a return value and `out` or `inout` parameters records the call on entry.

A `DecodedValue` has the declared type, the parameter's name if it has one, and the decoded value. A failed native call can also have an [`errno`](./decoders-native.md#errno):

```json
{ "type": "int", "name": "fd", "value": 42 }
{ "type": "int", "value": -1, "errno": { "number": 2, "name": "ENOENT", "message": "No such file or directory" } }
```

A value that [`set`](./set-values.md) changed also has an `originalValue`: what the caller passed or the method returned. `value` is what the app got, so a tool that only reads `value` sees what the app used, but not that frooky changed it.

```json
{ "type": "int", "name": "flags", "originalValue": 42, "value": 7 }
```

An object decoded with [`decoder: hashCode`](./decoders.md#hashcode-follow-an-object) has its class as `value`, and the [`hashCode`](#hashcode) of the events about it:

```json
{ "type": "java.security.Key", "name": "key", "value": "javax.crypto.spec.SecretKeySpec", "hashCode": "75da55a" }
```

Empty fields are left out: `argsIn` and `argsOut` without arguments, the `returnValue` of `void`, an empty `stackTrace`, and the `errno` of a call that succeeded. Decoded values are always kept, also `""`, `[]`, `{}` and `null`.

If a Java method throws, its `out` parameters aren't decoded. The error of a Swift method is described as an `NSError`, or by its address if it can't be bridged. See [`04_exceptions.yaml`](./examples/android/java/02_parameters_and_return_values/04_exceptions.yaml).

### `hashCode`

Events with the same `hashCode` are about the same object or function.

| Hook               | Hash of                                    | None for                                 |
| ------------------ | ------------------------------------------ | ---------------------------------------- |
| Java               | The instance (`System.identityHashCode()`) | Static methods                           |
| Objective-C, Swift | The address of the instance                | Class and static methods, structs, enums |
| Native             | The address of the function                |                                          |

An argument or return value decoded with [`decoder: hashCode`](./decoders.md#hashcode-follow-an-object) has a `hashCode` too: the same text as the `hashCode` of the events about that object, in every kind of hook.

- **One run:** the hash codes of the next run are different.
- **Two objects can have the same one:** hash codes can collide, and on iOS a new object can get the address of one that was freed.

## `hook-java` Events

| Field            | Description                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| `javaClass`      | The hooked class                                                                                                      |
| `declaringClass` | The superclass that declares the method. Only for an [inherited method](./java-hook-declaration.md#inherited-methods) |
| `method`         | The method, `$init` for constructors                                                                                  |
| `methodType`     | `instance` or `static`                                                                                                |

```json
{
  "id": "0929f0ce-2701-429e-aa19-30bd99c272db",
  "timestamp": "2026-09-14T14:19:02.635Z",
  "type": "hook-java",
  "javaClass": "org.owasp.mastestapp.MastgTest",
  "method": "receiveString",
  "methodType": "instance",
  "hashCode": "c437358",
  "argsIn": [
    {
      "type": "java.lang.String",
      "name": "receivedString",
      "value": "Welcome OWASP MASCon 📱❤️"
    }
  ],
  "stackTrace": {
    "javaStackTrace": [
      "org.owasp.mastestapp.MastgTest.receiveString (MastgTest.kt:-1)",
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:98)"
    ]
  }
}
```

### Java Types in Events

Events write types and classes as in Java, with the package, however the hook file writes them. `--frida-types` writes them in the [syntax of Frida](./java-hook-declaration.md#frida-syntax), also in the terminal:

| In the hook file                | In the event                    | With `--frida-types`            |
| ------------------------------- | ------------------------------- | ------------------------------- |
| `"byte[]"` or `"[B"`            | `byte[]`                        | `[B`                            |
| `String` or `java.lang.String`  | `java.lang.String`              | `java.lang.String`              |
| `android.content.ClipData.Item` | `android.content.ClipData.Item` | `android.content.ClipData$Item` |

Anonymous classes, e.g. `MastgTest$run$1`, stack traces and decoded values always have the names of the runtime, with `$`.

## `hook-native` Events

| Field     | Description                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `module`  | The module of the function                                                                                                          |
| `symbol`  | The symbol of the function, for hooks by `symbol`                                                                                   |
| `offset`  | The offset from the module's base address, for hooks by [`offset`](./native-hook-declaration.md#hooking-functions-without-a-symbol) |
| `address` | The address of the function in the process                                                                                          |

```json
{
  "id": "8309092a-850c-4951-92b6-3440447440d0",
  "timestamp": "2026-09-14T14:43:57.333Z",
  "type": "hook-native",
  "module": "libreceiveFundamentalReference.so",
  "symbol": "reverse_byte_array",
  "address": "0x763e4c3a2f10",
  "hashCode": "4c3a592e",
  "argsIn": [
    { "type": "unsigned char *", "name": "data", "value": "Welcome OWASP MASCon" },
    { "type": "int", "name": "length", "value": 20 }
  ],
  "argsOut": [{ "type": "unsigned char *", "name": "data", "value": "noCSAM PSAWO emocleW" }],
  "stackTrace": {
    "javaStackTrace": ["org.owasp.mastestapp.MastgTest.receiveFundamentalReferenceJNI (MastgTest.kt:-2)"],
    "nativeStackTrace": [
      "Java_org_owasp_mastestapp_MastgTest_receiveFundamentalReferenceJNI+0x234 (libreceiveFundamentalReference.so:0x763e4c3a33b4)"
    ]
  }
}
```

## `hook-objc` Events (iOS)

| Field        | Description                                     |
| ------------ | ----------------------------------------------- |
| `objcClass`  | The class that implements the hooked method     |
| `method`     | The selector, e.g. `setObject:forKey:`          |
| `methodType` | `instance` (`-` method) or `class` (`+` method) |

```json
{
  "id": "5f0d6c47-1a43-4f5e-9a51-7f1c2e1c9b10",
  "timestamp": "2026-12-04T10:21:07.412Z",
  "type": "hook-objc",
  "objcClass": "NSUserDefaults",
  "method": "setObject:forKey:",
  "methodType": "instance",
  "hashCode": "1c2e1c9b",
  "argsIn": [
    { "type": "id", "value": { "type": "NSString", "value": "secret-token" } },
    { "type": "NSString *", "value": "authToken" }
  ]
}
```

## `hook-swift` Events (iOS, Preview)

| Field        | Description                                                                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swiftType`  | The full name of the type, e.g. `CryptoKit.Insecure.MD5`, with the type arguments of the call, e.g. `CryptoKit.HMAC<CryptoKit.SHA256>`                    |
| `swiftKind`  | `class`, `struct` or `enum`                                                                                                                               |
| `method`     | The method with its argument labels, e.g. `authenticate(user:password:)` or `init()`                                                                      |
| `methodType` | `instance`, or `static` for `static` and `class` methods                                                                                                  |
| `symbol`     | The mangled symbol without its leading `_`, which can [declare a hook](./swift-hook-declaration.md#mangled-symbols). Only if the binary's symbols name it |

Arguments without a name in `params` are named by their label, and generic parameters have the concrete type of the call.

```json
{
  "id": "0b8e0f3e-3c39-4c0e-8f0e-6b6e0e1a2c44",
  "timestamp": "2026-12-04T10:21:07.415Z",
  "type": "hook-swift",
  "swiftType": "MASTestApp.MastgTest",
  "swiftKind": "struct",
  "method": "passString(_:)",
  "methodType": "static",
  "symbol": "$s10MASTestApp9MastgTestV10passStringyS2SFZ",
  "argsIn": [{ "type": "Swift.String", "value": "Hello" }],
  "returnValue": { "type": "Swift.String", "value": "Hello" }
}
```

## Minimal Output

`-m`/`--minimal` only writes these fields, in the same structure as the full output:

| Field                                           | Difference to the full output                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| `javaClass`, `objcClass`, `swiftType`, `module` | None. The one that is there tells the kind of hook                                   |
| `method`, `symbol`, `offset`                    | No `symbol` for Swift hooks                                                          |
| `argsIn`, `argsOut`, `returnValue`              | No declared `type` and no `hashCode`. Types inside a value stay, and so does `errno` |
| `exception`, `stackTrace`                       | None                                                                                 |

The example of [`hook-java`](#hook-java-events) becomes:

```json
{
  "javaClass": "org.owasp.mastestapp.MastgTest",
  "method": "receiveString",
  "argsIn": [{ "name": "receivedString", "value": "Welcome OWASP MASCon 📱❤️" }],
  "stackTrace": {
    "javaStackTrace": [
      "org.owasp.mastestapp.MastgTest.receiveString (MastgTest.kt:-1)",
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:98)"
    ]
  }
}
```

Without `timestamp`, the order of the events is what is left of their timing: it is the order in which frooky received them. `--minimal` can't be combined with `--keep-empty-fields`.

## JSON Output

`--format json` writes one JSON array instead of one event per line. The events have the same fields, values and order, here with `--minimal`:

```json
[
  {
    "javaClass": "android.security.keystore.KeyProtection.Builder",
    "method": "setBlockModes",
    "argsIn": [{ "value": ["ECB"] }],
    "returnValue": { "value": "android.security.keystore.KeyProtection$Builder@d05dd8c" }
  }
]
```

Nested values stay on one line up to 100 characters, and long strings are never cut. The file is valid JSON after every batch of events, also if frooky is killed. Without events, it contains `[]`.

Tools that read one event per line, e.g. `tail -f` or a log collector, need the default format.

## Printing Events to the Terminal

With `-e`/`--print-events`, frooky also prints each event as a box. Press `e` while frooky runs to show or hide them.

```text
┌─ java (instance) ─────────────────────────────────────────────
│ time:         2026-12-04 07:15:55.688
│ class:        org.owasp.mastestapp.MastgTest
│ method:       receiveOverloaded(java.lang.String, int)
│ hashCode:     da3470a
│
│ arguments in:
│     java.lang.String
│       'frooky'
│     int
│       42
│
│ returns:
│     java.lang.String
│       'frooky42'
└───────────────────────────────────────────────────────────────
```

- `time` is in the time zone of the computer that runs frooky, while the output file has UTC.
- If events arrive faster than the terminal prints them, frooky skips the oldest ones and says how many. The output file always has every event.
