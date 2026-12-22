# Forms, Settings, Decoders and Filters

What applies to every kind of hook.

## The File

```yaml
metadata: # optional, changes nothing about the hooks
  id: crypto-keystore-and-cipher
  name: Keystore and Cipher
  platform: Android # Android or iOS
  description: Records which keys the app creates and which ciphers use them.
settings: # optional, defaults for every hook of the file
  maxStackFrames: 3
types: # optional, native hooks: what unknown C type names stand for
  MyHandle: "void *"
hookCollections: # required
  - javaClass: javax.crypto.Cipher
    hooks:
      - doFinal
```

`metadata` takes these fields, all optional. frooky passes them on to the output and doesn't act on them, except for `id` and `platform`:

| Field                           | Value                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `id`                            | Letters, digits, `.`, `_` and `-`. Every event names its hook files by it. Unique among the files of a run |
| `name`, `description`, `author` | Text                                                                                                       |
| `platform`                      | `Android` or `iOS`                                                                                         |
| `tags`, `references`            | Lists of texts, e.g. `[MASVS-CRYPTO-1, CWE-327]` and links                                                 |
| `version`                       | A whole number                                                                                             |
| `severity`                      | `info`, `low`, `medium`, `high` or `critical`                                                              |
| `custom`                        | A map with fields of your own, e.g. `cwe: 327`                                                             |

frooky rejects every other key, in `metadata` and everywhere else, e.g. a misspelled `callerFilters`. See [Metadata](https://github.com/frooky-org/frooky/blob/main/docs/hook-files.md#metadata).

## Forms

Every hook, parameter and native return value has a compact and a verbose form with the same meaning:

| You declare                    | Compact                           | Verbose                                                                       |
| ------------------------------ | --------------------------------- | ----------------------------------------------------------------------------- |
| A hook                         | `- doFinal`                       | `- method: doFinal` (native: `symbol` or `offset`)                            |
| A hook with settings           | `- [doFinal, { maxLength: 64 }]`  | `- method: doFinal` with `settings: { maxLength: 64 }`                        |
| A parameter, only its type     | `- int`                           | `- { type: int }`                                                             |
| A parameter with a name        | `- [int, fd]`                     | `- { type: int, name: fd }`                                                   |
| A parameter with settings      | `- [int, { decoder: fd }]`        | `- { type: int, settings: { decoder: fd } }`                                  |
| A parameter with both          | `- [int, fd, { decoder: fd }]`    | `- { type: int, name: fd, settings: { decoder: fd } }`                        |
| A native return value          | `returns: [int, { errno: true }]` | `returns: { type: int, settings: { errno: true } }`                           |
| A return value of another kind | `returns: { decoder: hex }`       | `returns: { settings: { decoder: hex } }`, as these hooks need no return type |

`params`, `returns` and a hook's own `settings` need the long form of the hook (`method`, `symbol` or `offset`).

**YAML rules:**

| Rule                                      | Example                             | Otherwise                                               |
| ----------------------------------------- | ----------------------------------- | ------------------------------------------------------- |
| Quote a value that starts with `*`        | `"*Final"`                          | YAML reads it as an alias                               |
| Quote a type that contains `[]`           | `"byte[]"`, `"[Int]"`               | YAML reads it as a list                                 |
| Quote pointer and Optional types          | `"char *"`, `"String?"`             |                                                         |
| Quote an Objective-C method               | `"-setObject:forKey:"`              | YAML reads `-` and `:` as syntax                        |
| Start every hook with its own `-`         | `- symbol: open`, `- symbol: close` | A key is set twice, and frooky rejects the file         |
| Put each parameter with a name in `[...]` | `params: [[int, fd]]`               | `[int, fd]` is two parameters, of the types `int`, `fd` |

## Several Hooks on One Method or Function

Several hooks, also from different hook files, can hook the same method or function. It still runs once per call:

- **Each hook records the call in its own way,** with its own `params`, `returns` and `settings`. Hooks that record it in exactly the same way share one event, which lists their hook files in `hookFiles`. A hook that shows the call differently has its own event, so one call can have several.
- **Each hook applies its own filters.** If one drops the call, the others still record it, and the event doesn't list its hook file.
- **Don't write a general and a specific hook for the same call** unless you want both events, e.g. `- init` next to an `init` with `params`: a call of that overload is recorded twice.
- **Two native symbols can be the same function,** e.g. `memcpy` and `memmove` in some C libraries. Hooking both records each call twice, and frooky warns.

More: [Multiple Hooks on the Same Method or Function](https://github.com/frooky-org/frooky/blob/main/docs/hook-files.md#multiple-hooks-on-the-same-method-or-function).

## Settings

`settings` can be set on the file, a hook collection, a hook, and a parameter or return value. The closest level wins, and a level only needs the fields it changes. frooky rejects a setting in a place where it can't work.

| Setting            | Default | What it does                                                             | File, collection, hook | Parameter | Return value |
| ------------------ | :-----: | ------------------------------------------------------------------------ | :--------------------: | :-------: | :----------: |
| `callerFilter`     |    -    | Only record the calls of matching callers                                |           ✅           |    ❌     |      ❌      |
| `argFilter`        |    -    | Only record the calls whose argument matches                             |           ❌           |    ✅     |      ❌      |
| `javaStackTrace`   | `false` | Record the Java stack of the call. Android only                          |           ✅           |    ❌     |      ❌      |
| `nativeStackTrace` | `false` | Record the native stack of the call. Not on Java hooks                   |           ✅           |    ❌     |      ❌      |
| `maxStackFrames`   |   `5`   | Frames to record per stack                                               |           ✅           |    ❌     |      ❌      |
| `installEarly`     | `false` | Android native hooks: install the hook without waiting for `targetReady` |           ✅           |    ❌     |      ❌      |
| `maxLength`        | `1000`  | Characters of a text, or bytes of a buffer                               |           ✅           |    ✅     |      ✅      |
| `maxItems`         |  `100`  | Elements of a list or map                                                |           ✅           |    ✅     |      ✅      |
| `maxDepth`         |  `10`   | Levels of nested values                                                  |           ✅           |    ✅     |      ✅      |
| `byteFormat`       | `auto`  | Show all buffers as text (`string`) or `hex`. `auto`: text if printable  |           ✅           |    ❌     |      ❌      |
| `decoder`          |    -    | Use this decoder instead of the one frooky picks. Wins over `byteFormat` |           ❌           |    ✅     |      ✅      |
| `direction`        |  `in`   | Decode the argument on entry (`in`), on return (`out`) or both (`inout`) |           ❌           |    ✅     |      ❌      |
| `slice`            |    -    | Decode only the part of the argument that holds the data                 |           ❌           |    ✅     |      ❌      |
| `errno`            | `false` | Native hooks: add the C error code of a failed call                      |           ❌           |    ❌     |      ✅      |
| `set`              |    -    | Give the app this fixed value instead. Not on Swift hooks                |           ❌           |    ✅     |      ✅      |

- **`direction`:** an argument decoded on entry is in `argsIn` of the event, one decoded on return in `argsOut`. Use `out` for a buffer or an `NSError **` that the callee fills, and `inout` only if it changes the value, as frooky then decodes it twice.
- **`slice: { offset, length }`:** each is the name of another parameter, a number, or `$ret` (the return value, only with `direction: out`). It only works on arrays, buffers and pointers: on an `int`, a `String` or a `List`, frooky skips the hook.
- **`slice` says which part is the data, `maxLength` how much of it to show:** `{ slice: { length: len }, maxLength: 256 }`.

## Decoders

frooky picks a decoder by the type of a value. `decoder` on a parameter or a return value overrides it:

| Decoder                                                                           | Java | Native | Objective-C | Swift (preview) | Shows                                                              |
| --------------------------------------------------------------------------------- | :--: | :----: | :---------: | :-------------: | ------------------------------------------------------------------ |
| `string`                                                                          |  ✅  |   ✅   |     ✅      |       ✅        | Bytes as text                                                      |
| `hex`                                                                             |  ✅  |   ✅   |     ✅      |       ✅        | Bytes or a number as hex                                           |
| `base64`                                                                          |  ✅  |   ✅   |     ✅      |       ✅        | Base64 text or bytes as the bytes it encodes                       |
| `constant`                                                                        |  ✅  |   ✅   |     ✅      |       ✅        | An integer as the name of its constant                             |
| `bitmask`                                                                         |  ✅  |   ✅   |     ✅      |       ✅        | An integer as the names of the constants whose bits are set        |
| `hashCode`                                                                        |  ✅  |   ⚠️   |     ✅      |       ✅        | An object as its class, with the `hashCode` of the events about it |
| `getters`                                                                         |  ✅  |   ❌   |     ❌      |       ❌        | An object through its public `get*()` and `is*()` methods          |
| `fd`, `sockaddr`, `utf16`, `nullTerminatedArray`                                  |  ❌  |   ✅   |  C values   |       ❌        | See [native.md](./native.md)                                       |
| `openFlags`, `mmapProt`, `mmapFlags`, `dlopenFlags`, `socketDomain`, `socketType` |  ❌  |   ✅   |  C values   |       ❌        | The flags of these system calls by name                            |

⚠️ In a native hook, `hashCode` works on references to objects, e.g. a `jobject` or an `id`.

`constant` and `bitmask` take their names from one of these sources:

| Source                          | Hooks                             | Example                                                                                |
| ------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| A map in the hook file          | All                               | `{ decoder: { constant: { AF_INET: 2, AF_INET6: 10 } } }`                              |
| The `static final` fields       | Java                              | `{ decoder: { constant: { fields: "*_MODE" } } }`, see java.md                         |
| An enum of Apple's, by its type | Objective-C, Swift, native on iOS | `[LAPolicy, policy]`, or `{ decoder: { constant: { enum: LAPolicy } } }` on an integer |
| A preset for system calls       | Native                            | `{ decoder: openFlags }`                                                               |

## Filters

| You want                                           | Use                                    |
| -------------------------------------------------- | -------------------------------------- |
| Only calls with certain values, e.g. one path      | `argFilter` on the parameter           |
| Only calls from the app's own code, or from an SDK | `callerFilter` in the `settings`       |
| To see where a call comes from                     | `javaStackTrace` or `nativeStackTrace` |

With several filters, a call is only recorded if all of them match. A dropped call still runs in the app, but has no event. Both filters take one condition:

| Condition                  | Matches                                                                          | `argFilter` | `callerFilter` |
| -------------------------- | -------------------------------------------------------------------------------- | :---------: | :------------: |
| `{ equals: 7 }`            | The whole value or name. In an `argFilter` also a number or a boolean            |     ✅      |       ✅       |
| `{ startsWith: com.app. }` | Text that starts with this                                                       |     ✅      |       ✅       |
| `{ contains: "token=" }`   | Text that contains this                                                          |     ✅      |       ✅       |
| `{ matches: "^(3\|5)$" }`  | A JavaScript regular expression, anywhere in the text unless it uses `^` and `$` |     ✅      |       ✅       |
| `{ min: 10, max: 34 }`     | A number in this range, both included. Either can be left out                    |     ✅      |       ❌       |
| `{ not: <condition> }`     | Everything that the condition doesn't match                                      |     ✅      |       ✅       |

Text is compared case-sensitively. For several names, use `matches`. Inline flags such as `(?i)` are invalid.

**`argFilter`** compares the decoded value, so set it together with the decoder that makes the value comparable:

```yaml
- javaClass: java.net.URL
  hooks:
    - method: $init
      params:
        - [java.lang.String, spec, { argFilter: { not: { startsWith: "https://" } } }]
```

- A list matches if one element matches, e.g. `{ equals: O_CREAT }` with `decoder: openFlags`.
- `null` matches no condition, so it is only recorded with `not`.
- Write a whole number beyond 2^53 in quotes.

**`callerFilter`** depends on the kind of hook:

|               | Java hooks                                                                                   | Native, Objective-C and Swift hooks                        |
| ------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Compares      | `<class>.<method>` of every method on the Java stack                                         | The name of the module that calls directly                 |
| Example       | `{ startsWith: org.owasp.mastestapp. }`                                                      | `{ equals: libapp.so }`, `{ startsWith: MyApp }`           |
| Indirect call | Recorded: the app's method is further up the stack                                           | Dropped: the caller is the library or framework in between |
| With `not`    | No method on the stack may match. `{ not: { startsWith: android. } }` drops nearly all calls | All other callers, also code outside any module            |
| Time          | Reads the Java stack on every call                                                           | Needs no stack walk, and runs before any value is decoded  |

| Pitfall                             | What to do                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| `startsWith: com.myapp`             | Also matches `com.myapp2`. End a package or class with a dot                                        |
| `matches` with `Outer\.Inner`       | Finds no Java caller, as the name on the stack is `Outer$Inner`. Write `Outer.Inner`                |
| Calls inside libc                   | libc's `fopen` calls `open` itself, so the caller of that `open` is `libc.so`                       |
| Fortified calls (`_FORTIFY_SOURCE`) | The app calls checked variants, e.g. `__open_2` for `open`. Hook them as well                       |
| Inlined calls                       | The compiler replaces small calls, e.g. `memset(buf, 0, 16)`, by instructions. They can't be hooked |

## Stack Traces

Stack traces are off by default. Set them on the hook that needs them, with `maxStackFrames`:

```yaml
- javaClass: javax.crypto.Cipher
  hooks:
    - [getInstance, { javaStackTrace: true, maxStackFrames: 3 }]
```

|              | `javaStackTrace`                                  | `nativeStackTrace`                                               |
| ------------ | ------------------------------------------------- | ---------------------------------------------------------------- |
| Java hooks   | The hooked method and its callers                 | No frames                                                        |
| Native hooks | Android: the Java frames that led to the JNI call | The direct caller first, without the hooked function             |
| iOS hooks    | No frames                                         | The same. Objective-C and Swift methods show up by their symbols |
| Format       | `<class>.<method> (<file>:<line>)`                | `<symbol>+<offset> (<module>:<address>)`                         |

If frooky can't walk the stack safely, e.g. in a signal handler, the event has `"stackTrace": { "skipped": "<reason>" }`.

More: [Hook Files](https://github.com/frooky-org/frooky/blob/main/docs/hook-files.md), [Decoders](https://github.com/frooky-org/frooky/blob/main/docs/decoders.md), [Filters and Stack Traces](https://github.com/frooky-org/frooky/blob/main/docs/filters-and-stack-traces.md), [Set Values](https://github.com/frooky-org/frooky/blob/main/docs/set-values.md).
