# Output Format

frooky writes every recorded call as an event to `output.ndjson` (`output.json` with `--format json`), or to the file given with `-o`. Around the events, [three other records](#session-records) say what ran, which hooks were active and how the run ended. The file is overwritten on every run, see [Security](./security.md#the-output-file). The log messages are shown in the terminal.

<!-- TOC -->

- [Records](#records)
- [Common Event Fields](#common-event-fields)
  - [`hookFiles`](#hookfiles)
  - [`hashCode`](#hashcode)
- [Java Events](#java-events)
  - [Java Types in Events](#java-types-in-events)
- [Native Events](#native-events)
- [Objective-C Events (iOS)](#objective-c-events-ios)
- [Swift Events (iOS, Preview)](#swift-events-ios-preview)
- [Session Records](#session-records)
  - [`session-start`](#session-start)
  - [`hook`](#hook)
  - [`session-end`](#session-end)
- [Minimal Output](#minimal-output)
- [JSON Output](#json-output)
- [Printing Events to the Terminal](#printing-events-to-the-terminal)

<!-- /TOC -->

By default, the file is NDJSON: each line is one JSON object. `jq . output.ndjson` pretty-prints it, and log tools such as Grafana or Kibana can read it directly. Other formats:

| Option                                               | Output                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------- |
| [`--format json`](#json-output)                      | One JSON array, formatted to be readable                               |
| [`--minimal`](#minimal-output)                       | Only the events, with their essential fields                           |
| `--keep-empty-fields`                                | Also the [fields that are empty](#common-event-fields)                 |
| [`--frida-types`](#java-types-in-events)             | Java types in the syntax of Frida                                      |
| [`--print-events`](#printing-events-to-the-terminal) | Events in the terminal too. Not affected by `--format` and `--minimal` |

## Records

Each line is one record, and `type` says which:

| `type`                            | When                          | Content                                                                   |
| --------------------------------- | ----------------------------- | ------------------------------------------------------------------------- |
| [`session-start`](#session-start) | First line                    | The versions, the device, the app, and each hook file with its `metadata` |
| [`hook`](#hook)                   | Each change of a hook's state | Whether a hook is `hooked`, `waiting`, `notFound`, `skipped` or `removed` |
| [`call`](#common-event-fields)    | Each recorded call            | The event: the method or function, its arguments and its return value     |
| [`session-end`](#session-end)     | Last line                     | Why the run ended, how long it took, and the calls each hook recorded     |

Every record has an `id`, a `timestamp` and a `type`. A file without `session-end` is from a run that didn't end normally, e.g. because frooky was killed.

To read only the events of one hook file, e.g. with [jq](https://jqlang.org/):

```bash
jq -c 'select(.type == "call" and (.hookFiles | index("crypto-ecb-mode")))' output.ndjson
```

## Common Event Fields

An event is a record of the type `call`. Its fields always have this order. The fields that name the hooked method or function come after `hookFiles`, and depend on the kind of hook.

| Field         |       Type       | Description                                                                                                                              |
| ------------- | :--------------: | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          |     `string`     | Unique identifier (UUID)                                                                                                                 |
| `timestamp`   |     `string`     | When the call returned, threw or completed, in ISO 8601 UTC. ¹                                                                           |
| `type`        |     `string`     | `call`                                                                                                                                   |
| `kind`        |     `string`     | The kind of hook: `java`, `native`, `objc` or `swift`                                                                                    |
| `hookFiles`   |    `string[]`    | The hook files whose hooks recorded the call, see [below](#hookfiles)                                                                    |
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

### `hookFiles`

`hookFiles` names each hook file by the `id` of its [`metadata`](./hook-files.md#metadata), or by its path as given on the command line if it has none. [`session-start`](#session-start) has the `metadata` of each of them.

- **One event per call and content:** if hooks of several hook files record a call in exactly the same way, frooky writes one event and lists these files.
- **A hook that shows the call differently has its own event,** e.g. with another parameter name, decoder or stack trace setting.
- **A hook file whose filter drops the call isn't listed.**

Example: [`11_metadata`](./examples/android/java/11_metadata/), three hook files on `Cipher.getInstance`.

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

## Java Events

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
  "type": "call",
  "kind": "java",
  "hookFiles": ["hooks.yaml"],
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

## Native Events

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
  "type": "call",
  "kind": "native",
  "hookFiles": ["hooks.yaml"],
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

## Objective-C Events (iOS)

| Field        | Description                                     |
| ------------ | ----------------------------------------------- |
| `objcClass`  | The class that implements the hooked method     |
| `method`     | The selector, e.g. `setObject:forKey:`          |
| `methodType` | `instance` (`-` method) or `class` (`+` method) |

```json
{
  "id": "5f0d6c47-1a43-4f5e-9a51-7f1c2e1c9b10",
  "timestamp": "2026-12-04T10:21:07.412Z",
  "type": "call",
  "kind": "objc",
  "hookFiles": ["hooks.yaml"],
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

## Swift Events (iOS, Preview)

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
  "type": "call",
  "kind": "swift",
  "hookFiles": ["hooks.yaml"],
  "swiftType": "MASTestApp.MastgTest",
  "swiftKind": "struct",
  "method": "passString(_:)",
  "methodType": "static",
  "symbol": "$s10MASTestApp9MastgTestV10passStringyS2SFZ",
  "argsIn": [{ "type": "Swift.String", "value": "Hello" }],
  "returnValue": { "type": "Swift.String", "value": "Hello" }
}
```

## Session Records

These records make the output readable without the hook files and the terminal, e.g. for a tool that checks the events against rules. frooky passes the `metadata` of a hook file on and doesn't act on it. Shortened records of one run of the three hook files in [`11_metadata`](./examples/android/java/11_metadata/):

### `session-start`

| Field       | Description                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frooky`    | The version of frooky                                                                                                                                          |
| `frida`     | The versions of Frida: `host`, `device` and the one the `agent` was built with                                                                                 |
| `runtime`   | `qjs` or `v8`, see [JavaScript Runtime](./cli.md#javascript-runtime-quickjs-or-v8)                                                                             |
| `device`    | `name`, `platform` (`Android` or `iOS`), and what the device reports: `os` (its version) and `arch`                                                            |
| `target`    | `pid`, `spawned`, and what is known of the app: `identifier`, `name`, `version` and `build`                                                                    |
| `hookFiles` | Each hook file: the `id` that [`hookFiles`](#hookfiles) of an event refers to, the `path` as given, the `sha256` of the file, and its `metadata` if it has any |

```json
{
  "id": "2d6af8e9-fbde-453b-9537-aefe42309e0e",
  "timestamp": "2026-12-22T10:57:13.473Z",
  "type": "session-start",
  "frooky": "0.13.0",
  "frida": { "host": "17.32.1", "device": "17.32.1", "agent": "17.32.1" },
  "runtime": "qjs",
  "device": { "name": "Android Emulator 5554", "platform": "Android", "os": "15", "arch": "x64" },
  "target": {
    "identifier": "value_passing_java.frooky.target.app",
    "name": "frooky: value-passing-java",
    "pid": 2567,
    "spawned": false,
    "version": "1.0",
    "build": "1"
  },
  "hookFiles": [
    {
      "id": "crypto-ecb-mode",
      "path": "docs/examples/android/java/11_metadata/02_ecb_mode.yaml",
      "sha256": "ed7df8354f46254f3890c66f53e7bbe9732d8b4fb6ec594dcdad7420240f4717",
      "metadata": {
        "id": "crypto-ecb-mode",
        "name": "Block Cipher in ECB Mode (Android)",
        "platform": "Android",
        "tags": ["MASVS-CRYPTO-1", "CWE-327"],
        "version": 1,
        "severity": "high",
        "references": ["https://cwe.mitre.org/data/definitions/327.html"]
      }
    },
    {
      "id": "docs/examples/android/java/11_metadata/03_without_id.yaml",
      "path": "docs/examples/android/java/11_metadata/03_without_id.yaml",
      "sha256": "53f9c9919e53091264da2a830455c355d230f539ef50153bd5f165ba027f1ff8",
      "metadata": { "name": "A Hook File Without an Id (Android)", "platform": "Android", "version": 1 }
    }
  ]
}
```

- **The hook files are those of the start.** A hook file that changes in [watch mode](./cli.md#watch-mode) gets no new `session-start`: its [`hook`](#hook) records show which hooks were removed and added.
- **Its `timestamp` and the one of `session-end` are from the computer that runs frooky,** all others from the device. The order of the lines is the order of the records.

### `hook`

One record for each hook, whenever its state changes. A hook is named by the same fields as its events, e.g. `javaClass`, `method` and `methodType`, plus `params` with the types of the overload for Java and Swift. A hook that isn't installed is named as the hook file declares it, which can be a pattern.

| Field      | Description                                                                              |
| ---------- | ---------------------------------------------------------------------------------------- |
| `state`    | See below                                                                                |
| `hookFile` | The hook file of the hook, named as in [`hookFiles`](#hookfiles)                         |
| `kind`     | `java`, `native`, `objc` or `swift`                                                      |
| `waitsFor` | For `waiting`: the class or module that isn't loaded yet                                 |
| `reason`   | For `skipped`, and for `notFound` if frooky can say more than that the hook wasn't found |

| `state`    | Meaning                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooked`   | Installed: calls from here on are recorded. One record per overload or matched method                                                                                                             |
| `waiting`  | Its class or module isn't loaded yet. `hooked` follows when it loads                                                                                                                              |
| `notFound` | The class has no such method, or the module no such function                                                                                                                                      |
| `skipped`  | frooky doesn't install it, e.g. a [blocked function](./startup-and-stability.md#blocked-functions) or a filter that can't work. Only known for a hook that is skipped while its hook file is read |
| `removed`  | The hook file no longer declares it, see [watch mode](./cli.md#watch-mode)                                                                                                                        |

```json
{
  "id": "5bb918da-6dbf-4bad-9db9-5b9cd7f7bbfb",
  "timestamp": "2026-12-22T10:57:12.312Z",
  "type": "hook",
  "state": "hooked",
  "hookFile": "crypto-ecb-mode",
  "kind": "java",
  "javaClass": "javax.crypto.Cipher",
  "method": "getInstance",
  "methodType": "static",
  "params": ["java.lang.String"]
}
```

### `session-end`

| Field      | Description                                                                                                                                                |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reason`   | `user-interrupt` (Ctrl+C), `error`, or why Frida lost the app, e.g. `process-terminated`                                                                   |
| `message`  | The text of an error or a crash                                                                                                                            |
| `duration` | Seconds since frooky attached to the app                                                                                                                   |
| `hooks`    | Each hook as in its last [`hook`](#hook) record, with the calls it `recorded` and the calls its filters dropped (`filtered`). Not there if the app is gone |

```json
{
  "id": "0635fe3e-9bc5-48aa-bb57-bf6803fea268",
  "timestamp": "2026-12-22T10:57:15.791Z",
  "type": "session-end",
  "reason": "user-interrupt",
  "duration": 2.365,
  "hooks": [
    {
      "hookFile": "crypto-ecb-mode",
      "kind": "java",
      "javaClass": "javax.crypto.Cipher",
      "method": "getInstance",
      "methodType": "static",
      "params": ["java.lang.String"],
      "state": "hooked",
      "recorded": 0,
      "filtered": 1
    }
  ]
}
```

A call that several hook files record in the same way is one event, and counts as `recorded` for each of their hooks.

## Minimal Output

`-m`/`--minimal` only writes the events, without the [session records](#session-records), and only these fields, in the same structure as the full output:

| Field                                           | Difference to the full output                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| `javaClass`, `objcClass`, `swiftType`, `module` | None. The one that is there tells the kind of hook                                   |
| `method`, `symbol`, `offset`                    | No `symbol` for Swift hooks                                                          |
| `argsIn`, `argsOut`, `returnValue`              | No declared `type` and no `hashCode`. Types inside a value stay, and so does `errno` |
| `exception`, `stackTrace`                       | None                                                                                 |

The example of a [Java event](#java-events) becomes:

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

`--format json` writes one JSON array instead of one record per line. The records have the same fields, values and order, here with `--minimal`:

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

Nested values stay on one line up to 100 characters, and long strings are never cut. The file is valid JSON after every batch of events, also if frooky is killed. Before the first record, it contains `[]`.

Tools that read one event per line, e.g. `tail -f` or a log collector, need the default format.

## Printing Events to the Terminal

With `-e`/`--print-events`, frooky also prints each event as a box, but not the other records. Press `e` while frooky runs to show or hide them.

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
