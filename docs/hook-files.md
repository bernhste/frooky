# Hook Files

A hook file is a YAML file that declares which methods and functions frooky hooks and how it decodes their values. This page covers what all hook kinds share.

<!-- TOC -->

- [File Structure](#file-structure)
  - [Metadata](#metadata)
  - [YAML Rules](#yaml-rules)
- [Parameters](#parameters)
  - [Java Parameters](#java-parameters)
  - [Native Parameters](#native-parameters)
  - [Optional Arguments](#optional-arguments)
- [Return Values](#return-values)
- [`set`: Change a Value](#set-change-a-value)
- [Settings Precedence](#settings-precedence)
  - [All Settings](#all-settings)
- [Multiple Hooks on the Same Method or Function](#multiple-hooks-on-the-same-method-or-function)

<!-- /TOC -->

## File Structure

```yaml
schemaVersion: 1                  # Optional. Version of the hook-file format, currently 1
metadata:                         # Optional. Describes the file, changes nothing about the hooks
  id: crypto-keystore-and-cipher
  name: Keystore and Cipher
  platform: Android               # Android or iOS
settings:                         # Optional. Defaults for every hook in the file
  javaStackTrace: true
types:                            # Optional. Native hooks: what unknown C type names stand for
  MyHandle: "void *"
hookCollections:                  # Required. What to hook
  - javaClass: javax.crypto.Cipher
    hooks:
      - doFinal
```

| Key               | Description                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`   | Version of the hook-file format. Only `1` exists, which is the default.                                                                      |
| `metadata`        | Describes the file, e.g. with an `id`, `tags` and a `severity`, see [Metadata](#metadata).                                                   |
| `settings`        | Defaults for all hooks, see [Settings Precedence](#settings-precedence).                                                                     |
| `types`           | Your own names for C types, see [Own Type Names](./decoders-native.md#own-type-names).                                                       |
| `hookCollections` | A list of hook collections. Each one names a class, type or module, and the `hooks` in it. It can have its own `settings` for all its hooks. |

The key of a hook collection tells its kind:

| Key                                      | Hooks                        | Platform      | Reference                                                  |
| ---------------------------------------- | ---------------------------- | ------------- | ---------------------------------------------------------- |
| `javaClass`                              | Java and Kotlin methods      | Android       | [Java Hook Declaration](./java-hook-declaration.md)        |
| `module`                                 | Native functions (C and C++) | Android, iOS  | [Native Hook Declaration](./native-hook-declaration.md)    |
| `objcClass`                              | Objective-C methods          | iOS           | [Objective-C Hook Declaration](./objc-hook-declaration.md) |
| `swiftClass`, `swiftStruct`, `swiftEnum` | Swift methods                | iOS (preview) | [Swift Hook Declaration](./swift-hook-declaration.md)      |

Every hook has a short form and a long form. Start with the short form, and use the long one when you need more:

```yaml
hooks:
  - doFinal                               # short form
  - [doFinal, { byteFormat: string }]     # short form with settings
  - method: doFinal                       # long form. Native hooks: `symbol` or `offset`
    params:
      - ["byte[]", input]
    returns: { decoder: hex }
    settings:
      javaStackTrace: true
```

frooky checks a hook file against its [JSON schema](./schema/frooky-config.schema.json) before it connects to the device. An unknown key, e.g. a misspelled `callerFilters`, or an invalid value rejects the file with a message that names the field. Fields of your own only go into [`metadata.custom`](#metadata).

`--validate` only does this check, without a device and an app:

```bash
frooky --validate hooks.yaml crypto.yaml
```

```text
Valid hook file hooks.yaml
Invalid hook file crypto.yaml: hookCollections[0].settings: Additional properties are not allowed ('callerFilters' was unexpected)
```

It exits with `1` if a file is invalid. A valid file can still name a class, method or symbol that the app doesn't have: frooky reports those as [`not found` or `waiting`](./cli.md#if-nothing-is-recorded) when it runs.

Editors can use the schema for autocompletion, e.g. VS Code with the [YAML extension](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml) and this first line in the hook file:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/frooky-org/frooky/main/docs/schema/frooky-config.schema.json
```

### Metadata

`metadata` describes a hook file for its readers and for tools. frooky passes it on to the [output](./output.md#session-start) and doesn't act on it, except for `id` and `platform`. Every field is optional:

| Field         | Value                                         | Description                                                                                                   |
| ------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `id`          | Text of letters, digits, `.`, `_` and `-`     | Names the hook file in the output, see below                                                                  |
| `name`        | Text                                          | A title                                                                                                       |
| `description` | Text                                          | What the hooks record                                                                                         |
| `platform`    | `Android` or `iOS`                            | frooky warns if the device has another platform                                                               |
| `tags`        | List of texts                                 | Free labels, e.g. `MASVS-CRYPTO-1` or `CWE-327`                                                               |
| `version`     | Whole number                                  | The version of the hook file                                                                                  |
| `author`      | Text                                          | Who wrote it                                                                                                  |
| `severity`    | `info`, `low`, `medium`, `high` or `critical` | The author's rating of what the hooks record, for a tool that reads the events                                |
| `references`  | List of texts                                 | Links or other sources about what the file records, e.g. a test case. `# Docs:` links the API of a collection |
| `custom`      | A map with any content                        | Your own fields, e.g. `cwe: 327`. Any other key in `metadata` is rejected                                     |

```yaml
metadata:
  id: crypto-ecb-mode
  name: Block Cipher in ECB Mode
  platform: Android
  tags: [MASVS-CRYPTO-1, CWE-327]
  severity: high
  references:
    - https://cwe.mitre.org/data/definitions/327.html
  custom:
    owner: team-crypto
```

- **Every event names its hook files** in [`hookFiles`](./output.md#hookfiles), by their `id`. A hook file without one is named by its path as given on the command line, which changes when the file moves.
- **An `id` is unique in a run:** frooky rejects two hook files with the same one.
- **Describe what doesn't depend on the app,** e.g. the weakness (CWE) that the hooks look for. What a call means in one app is decided by whoever reads the events, see [Non-Goals](./design-goals.md#non-goals).

Example: [`11_metadata`](./examples/android/java/11_metadata/)

### YAML Rules

| Rule                                      | Example                             | Otherwise                                                  |
| ----------------------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| Quote a value that starts with `*`        | `"*Final"`                          | YAML reads it as an alias                                  |
| Quote a type that contains `[]`           | `"byte[]"`, `"char *const []"`      | YAML reads it as a list                                    |
| Quote pointer types, as the examples do   | `"char *"`                          |                                                            |
| Quote an Objective-C method               | `"-setObject:forKey:"`              | YAML reads `-` and `:` as syntax                           |
| Start every hook with its own `-`         | `- symbol: open`, `- symbol: close` | frooky reports the key that is set twice, with its line    |
| Put each parameter with a name in `[...]` | `params: [[int, fd]]`               | `[int, fd]` is two parameters, of the types `int` and `fd` |

## Parameters

`params` lists the parameters of a method or function, each with its type and optionally a name and settings:

```yaml
module: libc.so
hooks:
  - symbol: write
    params:
      - [int, fd, { decoder: fd }]   # type, name, settings
      - ["const void *", buf]        # type, name
      - size_t                       # type only
```

| You declare      | Short form                   | Long form                                            |
| ---------------- | ---------------------------- | ---------------------------------------------------- |
| Only the type    | `int`                        | `{ type: int }`                                      |
| A name           | `[int, fd]`                  | `{ type: int, name: fd }`                            |
| Settings         | `[int, { decoder: fd }]`     | `{ type: int, settings: { decoder: fd } }`           |
| A name, settings | `[int, fd, { decoder: fd }]` | `{ type: int, name: fd, settings: { decoder: fd } }` |

- **Names** appear in the events next to the value, and [`slice`](./decoders.md#slice-decode-only-the-part-with-the-data) refers to other parameters by them. A name has letters, digits, `_` and `$`, and doesn't start with a digit. `$ret` is reserved for the return value, and a name that a `slice` refers to must be unique within the hook.
- **Settings** apply to this parameter alone, e.g. `decoder`, `direction` or `argFilter`, see [All Settings](#all-settings).

What `params` does depends on the kind of hook:

| Hook            | Without `params`                                                             | With `params`                                                          |
| --------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Java            | Hooks every overload, types from reflection                                  | Hooks the overload with exactly these types                            |
| Native          | Decodes only [known functions](./native-hook-declaration.md#known-functions) | Decodes the declared parameters. The last ones can be left out         |
| Objective-C     | Types from the method's type encoding                                        | Names and settings. One per argument, without `self` and `_cmd`        |
| Swift (preview) | Hooks every overload, types from the symbol                                  | Hooks the overloads with these types. One per argument, without `self` |

### Java Parameters

Types are written as in Java, e.g. `byte[]`, `String` or `java.lang.String`, see [Java Types](./java-hook-declaration.md#java-types). This hooks one [constructor of `WebView`](https://developer.android.com/reference/kotlin/android/webkit/WebView#public-constructors):

```yaml
javaClass: android.webkit.WebView
hooks:
  # WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int, privateBrowsing: Boolean)
  - method: $init
    params:
      - [android.content.Context, context]
      - [android.util.AttributeSet, attrs]
      - [int, defStyleAttr]
      - [boolean, privateBrowsing]
```

### Native Parameters

Types are written as in C, see [How frooky Picks a Decoder](./decoders-native.md#how-frooky-picks-a-decoder). [`types`](./decoders-native.md#own-type-names) declares type names that frooky doesn't know, e.g. `GLfloat`. This hooks [`sqlite3_exec`](https://sqlite.org/c3ref/exec.html):

```yaml
module: libsqlite.so
hooks:
  # int sqlite3_exec(sqlite3 *, const char *sql, int (*callback)(void *, int, char **, char **), void *, char **errmsg)
  - symbol: sqlite3_exec
    params:
      - "sqlite3 *"
      - ["const char *", sql]
      - ["void *", callback]
      - "void *"
      - ["char **", errmsg]
    returns: int
```

### Optional Arguments

The optional arguments of a C function (`...`), e.g. the `mode` of [`open`](https://www.man7.org/linux/man-pages/man2/open.2.html), can be declared like other parameters. frooky can't know whether the caller passed them: if not, the value has no meaning. The other arguments tell, e.g. `mode` only counts if `flags` contains `O_CREAT` or `O_TMPFILE`.

> [!IMPORTANT]
> On iOS, leave optional arguments out. They are passed in another place than the other arguments, so frooky shows a wrong value even if the caller passed them.

## Return Values

`returns` declares how the return value is decoded. It appears in the event as [`returnValue`](./output.md#common-event-fields).

**Native hooks** declare the type, in the same forms as a parameter. Without `returns`, only [known functions](./native-hook-declaration.md#known-functions) have a `returnValue`:

| You declare      | Short form                            | Long form                                                     |
| ---------------- | ------------------------------------- | ------------------------------------------------------------- |
| Only the type    | `returns: int`                        | `returns: { type: int }`                                      |
| A name           | `returns: [int, fd]`                  | `returns: { type: int, name: fd }`                            |
| Settings         | `returns: [int, { errno: true }]`     | `returns: { type: int, settings: { errno: true } }`           |
| A name, settings | `returns: [int, fd, { errno: true }]` | `returns: { type: int, name: fd, settings: { errno: true } }` |

```yaml
module: libcrypto.so
hooks:
  - symbol: EVP_DigestFinal_ex
    params:
      - ["EVP_MD_CTX *", ctx]
      - ["unsigned char *", md, { direction: out, slice: { length: s } }]
      - ["unsigned int *", s, { direction: out }]
    returns: int
```

**Java, Objective-C and Swift hooks** know the type from the app. `returns` only takes settings, and is optional:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveBase64
    returns: { decoder: base64 }      # long form: { settings: { decoder: base64 } }
```

Without `params`, `returns` applies to every overload.

## `set`: Change a Value

`set` in the settings of a parameter or of `returns` gives the app a fixed value instead of the one the caller passed, e.g. `[int, arg, { set: 7 }]`. The call still runs, and the event has both values. [Set Values](./set-values.md) describes which value each type takes, which hooks can change one, and the risks.

## Settings Precedence

`settings` are defaults that can be set at several levels. The closest level wins, and a level only needs the fields it changes:

1. **Defaults** of frooky, see [All Settings](#all-settings)
2. **File:** the top-level `settings`
3. **Hook collection:** the `settings` next to `javaClass`, `module`, ...
4. **Hook:** the `settings` of a `method`, `symbol` or `offset`
5. **Parameter or return value:** the limits `maxDepth`, `maxItems` and `maxLength`, and its `decoder`, which wins over `byteFormat`

```yaml
settings:
  javaStackTrace: true
  maxStackFrames: 1
  maxLength: 10

hookCollections:
  - javaClass: org.owasp.mastestapp.MastgTest
    settings:
      maxStackFrames: 2
      maxLength: 15
    hooks:
      - method: receiveString
        settings:
          maxStackFrames: 3
          maxLength: 20
        params:
          - [java.lang.String, arg, { maxLength: 25 }]
        returns: { maxLength: 30 }
```

An event of `receiveString` has 3 Java stack frames: `maxStackFrames` comes from the hook, `javaStackTrace` from the file. The argument has up to 25 characters, the return value up to 30.

A setting that doesn't apply to a kind of hook, e.g. `javaStackTrace` on iOS, has no effect there, so a file with several kinds can set them all.

Examples: [Java](./examples/android/java/06_settings_precedence/), [native](./examples/android/native/06_settings_precedence/), [Objective-C](./examples/ios/objc/06_settings_precedence/), [Swift](./examples/ios/swift/06_settings_precedence/)

### All Settings

frooky rejects a setting in a place where it can't work, and says where it belongs.

| Setting                                                                                    | Default  | What it does                                                             | File, collection, hook | Parameter | Return value |
| ------------------------------------------------------------------------------------------ | :------: | ------------------------------------------------------------------------ | :--------------------: | :-------: | :----------: |
| **What to capture**                                                                        |          |                                                                          |                        |           |              |
| [`callerFilter`](./filters-and-stack-traces.md#caller-filters)                             |    -     | Only record the calls of matching callers                                |           ✅           |    ❌     |      ❌      |
| [`argFilter`](./filters-and-stack-traces.md#argument-filters)                              |    -     | Only record the calls whose argument matches                             |           ❌           |    ✅     |      ❌      |
| [`javaStackTrace`](./filters-and-stack-traces.md#stack-traces) ¹                           | `false`  | Record the Java stack of the call                                        |           ✅           |    ❌     |      ❌      |
| [`nativeStackTrace`](./filters-and-stack-traces.md#stack-traces) ²                         | `false`  | Record the native stack of the call                                      |           ✅           |    ❌     |      ❌      |
| [`maxStackFrames`](./filters-and-stack-traces.md#stack-traces)                             |   `5`    | Frames to record per stack, at least `0`                                 |           ✅           |    ❌     |      ❌      |
| [`installEarly`](./startup-and-stability.md#installearly-true) ³                           | `false`  | Android: install the hook without waiting for `targetReady`              |           ✅           |    ❌     |      ❌      |
| **How much to show**                                                                       |          |                                                                          |                        |           |              |
| [`maxLength`](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) |  `1000`  | Characters of a text, or bytes of a buffer, at least `1`                 |           ✅           |    ✅     |      ✅      |
| [`maxItems`](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)  |  `100`   | Elements of a list or map, at least `1`                                  |           ✅           |    ✅     |      ✅      |
| [`maxDepth`](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)  |   `10`   | Levels of nested values, at least `1`                                    |           ✅           |    ✅     |      ✅      |
| **How to decode**                                                                          |          |                                                                          |                        |           |              |
| [`byteFormat`](./decoders.md#byteformat-choose-how-byte-buffers-are-decoded)               | `"auto"` | Show buffers as text or hex                                              |           ✅           |   ❌ ⁴    |     ❌ ⁴     |
| [`decoder`](./decoders.md#decoder-override-the-default-decoder)                            |    -     | Use this decoder instead of the one frooky picks                         |           ❌           |    ✅     |      ✅      |
| [`direction`](./decoders.md#direction-declare-the-time-of-decoding)                        |   `in`   | Decode the argument on entry (`in`), on return (`out`) or both (`inout`) |           ❌           |    ✅     |      ❌      |
| [`slice`](./decoders.md#slice-decode-only-the-part-with-the-data)                          |    -     | Decode only the part of the argument that holds the data                 |           ❌           |    ✅     |      ❌      |
| [`errno`](./decoders-native.md#errno) ⁵                                                    | `false`  | Add the C error code of a failed call                                    |           ❌           |    ❌     |      ✅      |
| **What to change**                                                                         |          |                                                                          |                        |           |              |
| [`set`](./set-values.md) ⁶                                                                 |    -     | Give the app this value instead                                          |           ❌           |    ✅     |      ✅      |

¹ Android only. ² No effect on Java hooks. ³ Android native hooks only. ⁴ Use `decoder` for a single value. ⁵ Native hooks only. ⁶ Not on Swift hooks.

## Multiple Hooks on the Same Method or Function

Several hooks, also from different hook files, can hook the same method or function:

- The method or function still runs once per call, and every hook records the call with its own `params`, `returns` and `settings`.
- Hooks that record a call in exactly the same way share one event, which lists their hook files in [`hookFiles`](./output.md#hookfiles). A hook that shows the call differently has its own event.
- Each hook applies its own filters. If one drops the call, the others still record it, and the event doesn't list its hook file.
- Removing a hook, e.g. with [watch mode](./cli.md#watch-mode), stops only its events. The method or function is restored once its last hook is gone, with [exceptions on iPhones without a jailbreak](./ios.md#features-that-work-differently).
- An identical declaration in the same file is only hooked once.
- The events of one call have the same [`hashCode`](./output.md#common-event-fields), except for static methods, which have none.
- Two native symbols can be the same function, e.g. `memcpy` and `memmove` in some libcs. Hooking both records each call twice, and frooky warns.

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - init
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { fields: "*_MODE" } } }]
          - [java.security.Key, key]
```

A call of `init(int, Key)` produces two events, one with the raw `opmode` (`1`) and one with its name (`"ENCRYPT_MODE"`). Calls of other overloads produce one.

Examples: [Java](./examples/android/java/07_multiple_hooks/), [native](./examples/android/native/07_multiple_hooks/), [Objective-C](./examples/ios/objc/07_multiple_hooks/), [Swift](./examples/ios/swift/07_multiple_hooks/)
