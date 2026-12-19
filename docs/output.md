# Output Format

frooky writes captured events to the file given via `-o`/`--output` (default `output.json`). It truncates the file first, and refuses a symbolic link or anything but a regular file (see [Security](./security.md#the-output-file)).

<!-- TOC -->

- [Common Event Fields](#common-event-fields)
- [`hook-java` Events](#hook-java-events)
- [`hook-native` Events](#hook-native-events)
- [`hook-objc` Events (iOS, Beta)](#hook-objc-events-ios-beta)
- [`hook-swift` Events (iOS, Beta)](#hook-swift-events-ios-beta)
- [Minimal Output](#minimal-output)
- [JSON Output](#json-output)
- [Printing Events to the Terminal](#printing-events-to-the-terminal)

<!-- /TOC -->

The `type` field of an event tells its kind: `hook-java`, `hook-native`, and on iOS (beta) `hook-objc` and `hook-swift` for the calls of hooked methods and functions. `output.json` only contains these hook events: the agent's log messages are shown in the terminal.

## Common Event Fields

Every event carries these fields:

| Field       | Type     | Description                                                                                                                                                                                                                                                                             |
| ----------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | `string` | Unique identifier for the event (UUID).                                                                                                                                                                                                                                                 |
| `timestamp` | `string` | Event timestamp in ISO 8601 UTC format, set when the call returns (or throws, or completes for `async` Swift methods) — except for native, Objective-C and synchronous non-throwing Swift hooks that decode neither a return value nor `out`/`inout` parameters, which record on entry. |
| `type`      | `string` | Type of the event.                                                                                                                                                                                                                                                                      |

Hook events additionally carry:

| Field         | Type             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hashCode`    | `string`         | A 32-bit hash code as hex, e.g. `c437358`. For Java hooks the instance's `System.identityHashCode()` (none for static methods), for Objective-C and Swift hooks a hash of the receiver's address (none for class and static methods, and for structs and enums), for native hooks a hash of the function's address. Events with the same `hashCode` are about the same object or function; hash codes can collide. [`decoder: hashCode`](./decoders-java.md#hashcode) shows the same hash code for a Java parameter or return value. |
| `argsIn`      | `DecodedValue[]` | Arguments decoded on entry (`direction: in`/`inout`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `argsOut`     | `DecodedValue[]` | Arguments decoded on exit (`direction: out`/`inout`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `returnValue` | `DecodedValue`   | The decoded return value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `exception`   | `string`         | Java and Swift hooks: what the method threw instead of returning, e.g. `java.lang.ClassNotFoundException: com.example.Missing` or for Swift hooks (iOS, beta) the description of the thrown `Error` bridged to `NSError`, or its address if it can't be bridged. The event then has no `returnValue`, and for Java hooks its `out` parameters aren't decoded. See [`04_exceptions.yaml`](./examples/android/java/02_parameters_and_return_values/04_exceptions.yaml).                                                                |
| `stackTrace`  | `object`         | Captured stack trace leading to the hooked call (`{ javaStackTrace: string[], nativeStackTrace: string[] }`), enabled via `hookSettings.javaStackTrace`/`nativeStackTrace` and limited by `maxStackFrames`. `skipped` names why requested frames are missing, see [Skipped Stack Traces](./additional-features.md#skipped-stack-traces).                                                                                                                                                                                             |

The fields of an event are written in a fixed order: `id`, `timestamp`, `type`, the fields naming the hooked method or function (see below), then `hashCode`, `argsIn`, `argsOut`, `returnValue`, `exception` and `stackTrace`.

By default, empty structural fields (`argsIn: []`, `argsOut: []`, `void` `returnValue`, the `errno` of a call that succeeded, and empty `stackTrace` / `javaStackTrace` / `nativeStackTrace`) are omitted from the JSON output; decoded runtime values (such as `""`, `[]`, `{}` or `null`) are always kept. Pass `--keep-empty-fields` to `frooky` to include empty structural fields in every event.

A `DecodedValue` (used for each `argsIn`/`argsOut` entry and for `returnValue`) has the shape:

```json
{ "type": "<declared type>", "name": "<parameter name, if any>", "value": "<decoded value>" }
```

The `returnValue` of a native hook also has an `errno` if the call failed and the hook [reads it](./decoders-native.md#errno):

```json
{ "type": "int", "value": -1, "errno": { "number": 2, "name": "ENOENT", "message": "No such file or directory" } }
```

> [!TIP]
> By default, each line in `output.json` is a self-contained JSON event object (NDJSON). Use `jq -c '.' output.json` or `jq . output.json` to inspect or pretty-print individual events, or let frooky write a [readable JSON array](#json-output).
>
> If you want to visualize them on a time line using tools like [Grafana](https://grafana.com/docs/grafana/latest/visualizations/simplified-exploration/logs/) or [Kibana](https://www.elastic.co/kibana) from the ELK-Stack - feed them the default one-event-per-line output directly.

## `hook-java` Events

### Java Types in Events

Every `type`, `javaClass` and `declaringClass` is written as in Java with the full class name, however the hook file writes it:

| In the hook file                | In the event                    | With `--frida-types`            |
| ------------------------------- | ------------------------------- | ------------------------------- |
| `"byte[]"` or `"[B"`            | `byte[]`                        | `[B`                            |
| `String` or `java.lang.String`  | `java.lang.String`              | `java.lang.String`              |
| `android.content.ClipData.Item` | `android.content.ClipData.Item` | `android.content.ClipData$Item` |

Pass `--frida-types` to `frooky` to write them in the [syntax of Frida](./java-hook-declaration.md#frida-syntax), e.g. for a script that compares them. It applies to the output file, to `-e`/`--print-events` and to log messages, which use the Java style too.

Classes without a name in Java, e.g. the anonymous class `MastgTest$run$1`, keep their `$`. Stack traces and decoded values are never changed: they contain the names at runtime, e.g. `KeyProtection$Builder@d05dd8c` from `toString()`.

### Fields

In addition to the [common fields](#common-event-fields), `hook-java` events carry:

| Field            | Type     | Description                                                                                                                           |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `javaClass`      | `string` | The hooked Java/Kotlin class.                                                                                                         |
| `declaringClass` | `string` | The superclass that declares the method. Only for a method the hooked class [inherits](./java-hook-declaration.md#inherited-methods). |
| `method`         | `string` | The hooked method name, `$init` for constructors.                                                                                     |
| `methodType`     | `string` | `static` or `instance`, whether the hooked method is static.                                                                          |

**Example:**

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

## `hook-native` Events

In addition to the [common fields](#common-event-fields), `hook-native` events carry:

| Field     | Type     | Description                                                                                                                                                                            |
| --------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `module`  | `string` | The hooked native module's name.                                                                                                                                                       |
| `symbol`  | `string` | The hooked native symbol's name. Only for hooks declared with `symbol`.                                                                                                                |
| `offset`  | `string` | The hooked function's offset from the module's base address, e.g. `0x1a2b4`. Only for hooks declared with [`offset`](./native-hook-declaration.md#hooking-functions-without-a-symbol). |
| `address` | `string` | The hooked function's address in the process, e.g. `0x763e4c3a2f10`.                                                                                                                   |

**Example:**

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
    {
      "type": "unsigned char *",
      "name": "data",
      "value": "Welcome OWASP MASCon"
    },
    {
      "type": "int",
      "name": "length",
      "value": 20
    }
  ],
  "argsOut": [
    {
      "type": "unsigned char *",
      "name": "data",
      "value": "noCSAM PSAWO emocleW"
    }
  ],
  "stackTrace": {
    "javaStackTrace": [
      "org.owasp.mastestapp.MastgTest.receiveFundamentalReferenceJNI (MastgTest.kt:-2)",
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:22)"
    ],
    "nativeStackTrace": [
      "Java_org_owasp_mastestapp_MastgTest_receiveFundamentalReferenceJNI+0x234 (libreceiveFundamentalReference.so:0x763e4c3a33b4)",
      "art_quick_generic_jni_trampoline+0xdc (libart.so:0x763e51a2b5ec)",
      "art_quick_invoke_stub+0x2f5 (libart.so:0x763e51a12155)"
    ]
  }
}
```

Notes on this example:

- `stackTrace` is truncated above for brevity; a real trace also includes the app-side Kotlin frames that led to the native call.
- Buffer/pointer `unsigned char *` was decoded using the built in `string` decoder.
- `reverse_byte_array` returns `unsigned char *`, but since the hook declares no `returns`, no `returnValue` field is present. It's only included when the hook declares a decodable return type (see [`returns`](./native-hook-declaration.md)).

## `hook-objc` Events (iOS, Beta)

In addition to the [common fields](#common-event-fields), `hook-objc` events of [Objective-C hooks](./objc-hook-declaration.md) carry:

| Field        | Type     | Description                                      |
| ------------ | -------- | ------------------------------------------------ |
| `objcClass`  | `string` | The class that implements the hooked method.     |
| `method`     | `string` | The selector, e.g. `setObject:forKey:`.          |
| `methodType` | `string` | `instance` (`-` method) or `class` (`+` method). |

The stack trace only has native frames.

**Example** (iOS beta, of the documented format):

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

## `hook-swift` Events (iOS, Beta)

In addition to the [common fields](#common-event-fields), `hook-swift` events of [Swift hooks](./swift-hook-declaration.md) carry:

| Field        | Type     | Description                                                                                                                                                                             |
| ------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swiftType`  | `string` | The module-qualified name of the type, e.g. `MyApp.LoginViewModel`, with enclosing types (`CryptoKit.Insecure.MD5`) and runtime generic arguments (`CryptoKit.HMAC<CryptoKit.SHA256>`). |
| `swiftKind`  | `string` | `class`, `struct` or `enum`.                                                                                                                                                            |
| `method`     | `string` | The method with its argument labels, e.g. `authenticate(user:password:)`, `passString(_:)` or `init()`.                                                                                 |
| `methodType` | `string` | `static` (for `static` and `class` methods) or `instance`.                                                                                                                              |
| `symbol`     | `string` | The mangled symbol in the binary (without a leading `_`), e.g. to [declare the hook by it](./swift-hook-declaration.md#mangled-symbols). Only if the binary's symbols name it.          |

The arguments are named by their argument labels, and generic type parameters are specialized to the call's concrete runtime types. The stack trace only has native frames.

**Example** (iOS beta, of the documented format):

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

Pass `-m`/`--minimal` to `frooky` to write only the essential fields of each event, e.g. for a demo or a report:

| Field                                           | Description                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `javaClass`, `objcClass`, `swiftType`, `module` | The hooked class, type or native module. Which one the event has tells the kind of hook.                           |
| `method`, `symbol`, `offset`                    | The hooked method or native function. The mangled `symbol` of Swift hooks is left out.                             |
| `argsIn`, `argsOut`                             | The arguments as `{ "name": ..., "value": ... }`, without their declared `type`. Unnamed arguments have no `name`. |
| `returnValue`                                   | The return value as `{ "value": ... }`, without its declared `type`. The `errno` of a failed native call is kept.  |
| `exception`, `stackTrace`                       | As in the full output. `stackTrace` is only there if the hook [enables it](./additional-features.md#stack-traces). |

All other fields are left out, e.g. `id`, `timestamp`, `type` and `hashCode`. The remaining fields have the same structure as in the full output, so a parser that treats the left-out fields as optional reads both. The events stay in the order in which frooky received them.

The [`hook-java` example](#hook-java-events) above becomes:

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

Only the types around arguments and return values are removed. Types inside a decoded value stay, e.g. `{ "type": "NSString", "value": "secret-token" }` for an Objective-C `id`.

`--minimal` only changes the output file: `-e`/`--print-events` still prints the full events. It can't be combined with `--keep-empty-fields`.

## JSON Output

Pass `--format json` to `frooky` to write all events as one JSON array that is formatted to be readable, e.g. together with `--minimal` for a demo or a report. The default is `--format ndjson`.

```json
[
  {
    "javaClass": "android.security.keystore.KeyProtection.Builder",
    "method": "setBlockModes",
    "argsIn": [{ "value": ["ECB"] }],
    "returnValue": { "value": "android.security.keystore.KeyProtection$Builder@d05dd8c" }
  },
  {
    "javaClass": "org.owasp.mastestapp.MastgTest",
    "method": "receiveInt",
    "argsIn": [{ "name": "number", "value": "0x7fffffff" }],
    "returnValue": { "value": 2147483647 }
  }
]
```

Each field of an event is on its own line. A nested object or array stays on one line if it fits in 100 characters, and is expanded otherwise. Long strings are never cut or wrapped. The events have the same fields, values and order as in the default output. Without any events, the file contains `[]`.

The file is a regular JSON document that any JSON parser reads, e.g. `jq length output.json` to count the events or `jq '.[].method' output.json` to list the methods. frooky closes the array after every batch of events, so the file stays valid if frooky is killed.

> [!IMPORTANT]
> Tools that read one event per line, e.g. `tail -f` or a log collector, need the default output.

`--format` can be combined with `--minimal` or `--keep-empty-fields`. It only changes the output file, not what `-e`/`--print-events` prints.

## Printing Events to the Terminal

Pass `-e`/`--print-events` to `frooky` to also pretty-print each hook event to the terminal as it's captured, in addition to writing it to the output file. Press `e` or `E` while frooky runs to show or hide the events.

Each event is a box labeled `java (instance)`, `java (static)` or `native`, and on iOS `objc (instance)`, `objc (class)`, `swift (<kind>, instance)` or `swift (<kind>, static)`. `time` is the event's timestamp in the local time zone of the machine running frooky, e.g. `2026-12-04 07:15:55.685`, while the output file has it in UTC (`2026-12-04T06:15:55.685Z`). `hashCode` is shown for instance methods and native functions, and the stack trace only when the hook enables it (`javaStackTrace`, `nativeStackTrace`).

When the app produces events faster than the terminal can print them, frooky skips the oldest events waiting to be printed and says how many, e.g. `Skipped printing 1,204 events to keep up; the output file has all events`. The output file always has every event.

```sh
$ frooky -U -f value_passing_java.frooky.target.app docs/examples/android/java/01_basic_hooking/01_hook_by_name.yaml -e
   ___    ____                                Frooky v0.2.4
  / __\  / _  |    _     _    _  _   _   _
 / _\   | (_) |  / _ \ / _ \ | / /  | | | |   Frida host:   v17.30.1
/ /     / / | | | (_) | (_) ||  <   | |_| |   Frida device: v17.30.2
\/     /_/  |_|  \___/ \___/ |_|\_\  \__, |   Frida agent:  v17.30.1
                                     |___/
                                              Device:  Android Emulator 5554 (emulator-5554)
  .------.      .-------.      .------.       Target:  value_passing_java.frooky.target.app (spawned)
  | YAML |----->| FRIDA |----->| JSON |       Output:  output.json
  '------'      '-------'      '------'       Runtime: QuickJS

                                              Keys:    R reload  S stats  E events  ^C stop

┌─ java (instance) ────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ time:         2026-12-04 07:15:55.685
│ class:        org.owasp.mastestapp.MastgTest
│ method:       receiveString(java.lang.String)
│ hashCode:     da3470a
│
│ arguments in:
│     java.lang.String
│       'Welcome the first OWASP MASCon 📱❤️'
│
│ returns:
│     java.lang.String
│       'Welcome the first OWASP MASCon 📱❤️'
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
┌─ java (instance) ────────────────────────────────────────────────────────────────────────────────────────────────────┐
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
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```
