# Decoders

<!-- TOC -->

- [What Are Decoders?](#what-are-decoders)
- [Decoder Settings](#decoder-settings)
  - [`direction`: Declare the Time of Decoding](#direction-declare-the-time-of-decoding)
  - [`slice`: Decode Only the Part With the Data](#slice-decode-only-the-part-with-the-data)
    - [`slice` of Java Decoders](#slice-of-java-decoders)
    - [`slice` of Native Decoders](#slice-of-native-decoders)
  - [`decoder`: Override the Default Decoder](#decoder-override-the-default-decoder)
  - [`maxItems`, `maxLength` and `maxDepth`: Limit Large and Nested Values](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)
    - [Limits of Java Decoders](#limits-of-java-decoders)
    - [Limits of Native Decoders](#limits-of-native-decoders)
  - [`byteFormat`: Choose How Byte Buffers Are Decoded](#byteformat-choose-how-byte-buffers-are-decoded)
  - [`argFilter`: Capture Only Matching Values](#argfilter-capture-only-matching-values)
- [Built-in Decoders](#built-in-decoders)
- [Shared Decoders](#shared-decoders)
  - [`string`: Decode Bytes as Text](#string-decode-bytes-as-text)
  - [`base64`: Decode Base64 Text](#base64-decode-base64-text)
  - [`hex`: Decode Bytes and Numbers as Hex](#hex-decode-bytes-and-numbers-as-hex)
  - [`constant` and `bitmask`: Decode Named Constants](#constant-and-bitmask-decode-named-constants)
- [Decoders for Return Types](#decoders-for-return-types)

<!-- /TOC -->

## What Are Decoders?

frooky uses decoders to turn the raw arguments and return values captured at a hook into structured output. Decoders are used to decode both parameters and return values.

Depending on the type, this can be fairly simple. Primitives, such as Integers, Floats, or Shorts, can always be decoded by the frooky agent. However, some values require more complex decoders - for example when the time of decoding varies, or when more context information is needed to decode a value correctly.

frooky comes with a set of decoders for various use cases. By default, frooky chooses the best fitting decoder for the type. But you can change what decoder is used or its settings.

This page covers what applies to every hook: the decoder settings, including `slice` and the limits of each Java and native decoder, and the decoders that both Java and native hooks have (`string`, `base64`, `hex`, `constant` and `bitmask`). How frooky picks a decoder and the decoders of only one platform are described per platform:

- [Decoders for Android Java Hooks](./decoders-java.md)
- [Decoders for Native Hooks](./decoders-native.md)
- [Decoders for Objective-C Hooks (iOS, Beta)](./decoders-objc.md)
- [Decoders for Swift Hooks (iOS, Beta)](./decoders-swift.md)

## Decoder Settings

Two things decide how frooky decodes a value:

- **Settings** are defaults for every value. They go into the `settings` of the file, a hook collection or a hook, and the closest one wins, see [Settings Precedence](./additional-features.md#settings-precedence).
- **The settings of a parameter or return value** apply to it alone: how it's decoded, when, and which part of it. Nothing of this is inherited, and its `decoder` wins over `byteFormat`.

```yaml
settings:
  byteFormat: hex                                # every buffer as hex ...
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: doFinal
        params:
          - ["byte[]", input, { decoder: string }]   # ... but this one as text
```

The settings for decoding:

| Setting      | Type     | Default  | Description                                                                                                                                                                                                                                                  |
| ------------ | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `byteFormat` | `string` | `"auto"` | How byte buffers are decoded: `"auto"` (printable UTF-8 text, else `"0x..."` hex), `"hex"` (always `"0x..."` hex), or `"string"` (always text, replacing non-printable bytes with `.`). See [`byteFormat`](#byteformat-choose-how-byte-buffers-are-decoded). |
| `maxDepth`   | `number` | `10`     | Maximum number of nested levels decoded (arrays, lists, maps, bundles, etc.). A whole number, at least `1`, see [limits](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values).                                                                    |
| `maxItems`   | `number` | `100`    | Maximum number of elements decoded per array, list, map, etc. A whole number, at least `1`, see [limits](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values).                                                                                    |
| `maxLength`  | `number` | `1000`   | Maximum number of characters decoded per text, or bytes per buffer. A whole number, at least `1`, see [limits](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values).                                                                              |

What a single value can have:

| Key                                 | On                         | Description                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decoder`                           | Parameter and return value | The decoder to use instead of the one frooky picks for the type, e.g. `hex` or `{ constant: { AF_INET: 2 } }`, see [`decoder`](#decoder-override-the-default-decoder).                                                                                                                                                        |
| `direction`                         | Parameter                  | When to decode the value: `"in"` (on call, the default), `"out"` (on return), or `"inout"` (both), see [`direction`](#direction-declare-the-time-of-decoding).                                                                                                                                                                |
| `slice`                             | Parameter                  | The part of an array, a buffer or a string that holds the data, given by values of the call, e.g. `{ length: len }` or `{ offset: off, length: len }`, see [`slice`](#slice-decode-only-the-part-with-the-data).                                                                                                              |
| `argFilter`                         | Parameter                  | Only captures the event if the decoded argument value matches a condition, e.g. `{ equals: 7 }`, `{ min: 1, max: 1024 }`, `{ startsWith: button_ }`, `{ contains: token }` or `{ matches: "^(GET\|POST)$" }`, or doesn't match it, e.g. `{ not: { equals: 7 } }`, see [`argFilter`](#argfilter-capture-only-matching-values). |
| `errno`                             | Native return value        | Whether to add why a call failed, see [`errno`](./decoders-native.md#errno).                                                                                                                                                                                                                                                  |
| `maxDepth`, `maxItems`, `maxLength` | Parameter and return value | The limit for this one value, instead of the one of the settings.                                                                                                                                                                                                                                                             |

Anywhere else, frooky rejects them, see [All Settings](./additional-features.md#all-settings). They are the last element of the [short form](./parameter-declaration.md#forms) of a parameter, and the `settings` of its long form:

```yaml
params:
  - [ <type>, <name>, { decoder: hex, maxLength: 32 } ]
```

The following chapters explain the ones that need more context.

### `direction`: Declare the Time of Decoding

By default, arguments are decoded when the function or method is entered (`direction: in`). Larger data structures, such as arrays and memory buffers, are often passed by reference so the function or method can write results into them. In these cases:

- `direction: in` (default): Decode parameter when the function or method is called.
- `direction: out`: Decode parameter after the function returns, capturing data written by the function into output buffers or objects.
- `direction: inout`: Decode parameter both upon entry and upon return, allowing you to observe how the value changed.

**Native output buffer (`direction: out`):**

When calling `read(int fd, void *buf, size_t count)`, `buf` is empty on entry and filled upon return. Using `direction: out` captures the data after `read` returns:

```yaml
module: libc.so
hooks:
  - symbol: read
    params:
      - [ int, fd ]
      - [ "void *", buf, { direction: out, slice: { length: $ret }, decoder: string } ]
      - [ size_t, count ]
    returns: ssize_t
```

**Java output array (`direction: out`):**

[`MessageDigest.digest(byte[], int, int)`](<https://developer.android.com/reference/java/security/MessageDigest#digest(byte[],%20int,%20int)>) computes the hash and writes it into `buf`, so `buf` must be decoded on return:

```yaml
javaClass: java.security.MessageDigest
hooks:
  - method: digest
    params:
    - [ "byte[]", buf, { direction: out } ]
    - [ int, offset ]
    - [ int, len ]
```

**Java in-place mutation (`direction: inout`):**

`toggleCase(data: ByteArray)` of the Java target app flips the case of every letter of `data` in place:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: toggleCase
    params:
      - [ "byte[]", data, { direction: inout, decoder: string } ]
```

The event records `data` both on entry (`"frooky"` in `argsIn`) and on return (`"FROOKY"` in `argsOut`).

See [`02_output_parameters.yaml` (Java)](examples/android/java/02_parameters_and_return_values/02_output_parameters.yaml) and [`02_output_parameters.yaml` (native)](examples/android/native/02_parameters_and_return_values/02_output_parameters.yaml).

### `slice`: Decode Only the Part With the Data

Often only the call itself tells which part of a value holds data. A buffer that isn't NUL-terminated needs its length, and a Java method that uses only part of a `byte[]` passes where that part starts and how long it is. `slice` passes these values to the decoder of a parameter:

```yaml
- ["const void *", buf, { slice: { length: len } }]              # the first `len` bytes
- ["byte[]", input, { slice: { offset: off, length: len } }]     # `len` bytes from `off`
- ["byte[]", key, { slice: { length: 32 } }]                     # always the first 32 bytes
```

| Key      | Meaning                                                                                         | Default                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `length` | How many elements to decode: bytes of a buffer, elements of an array, characters of a `char[]`. | The rest of a Java array, up to the `\0` of a C string, or one element of any other native pointer. |
| `offset` | How many elements to skip before decoding, e.g. where the data starts in a Java `byte[]`.       | `0`                                                                                                 |

A `slice` needs at least one of the two. The value of each is one of:

- **The name of another parameter** of the same function or method. That parameter is decoded first, with its own type and settings: a `size_t` as a number, an `int *` as the `int` it points to. For a parameter with `direction: out`, it's decoded on return as well, so it can be a value the function writes.
- **`$ret`, the return value.** Only for a parameter with `direction: out`, since the return value only exists once the call returns. A native hook also needs a `returns`, unless frooky [knows the function](./native-hook-declaration.md#known-functions).
- **A number**, e.g. `length: 32` for a key whose length is fixed but not passed. It must be a whole number that isn't negative; a number in quotes (`"32"`) would be the name of a parameter and is rejected.

frooky skips a hook and logs a warning if its `slice` names a parameter the hook doesn't declare, uses `$ret` where there is no return value yet, or is set on a value without parts, such as an `int`, a `java.lang.String` or a `java.util.List`. The tables for [Java](#slice-of-java-decoders) and [native](#slice-of-native-decoders) decoders show what can be sliced. The other hooks of the file are installed.

A value that isn't a non-negative integer when the hook fires, such as `-1` when `read` fails, decodes the parameter as `null`.

Text that the caller passes to a native function is the exception: many C APIs, e.g. [`sqlite3_bind_text`](https://sqlite.org/c3ref/bind_blob.html), take a negative length, usually `-1`, for "up to the terminator". frooky reads the text the same way. This applies to `char *`, UTF-16 pointers, `decoder: string` and `decoder: utf16`, if the parameter has the default `direction: in` and `length` names a parameter.

`slice` and the [limits](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) `maxLength` and `maxItems` do different things:

|           | `slice`                                | `maxLength`, `maxItems`                                          |
| --------- | -------------------------------------- | ---------------------------------------------------------------- |
| Says      | Which part of the value is the data    | How much of the data to show at most                             |
| Value     | Another parameter, `$ret` or a number  | A number                                                         |
| Set on    | One parameter                          | A file, a hook collection, a hook, a parameter or a return value |
| Works on  | Arrays, buffers and pointers           | Texts, buffers, arrays, lists, maps, ...                         |
| Cut value | Not marked, since it's all of the data | Marked, e.g. `0x0102...` or `"[truncated at 2]"`                 |

Use both to show at most 256 bytes of a buffer that holds `len` bytes: `{ slice: { length: len }, maxLength: 256 }`.

See [`04_slice.yaml`](examples/android/java/04_decoder_settings/04_slice.yaml) and [`01_strings_and_buffers.yaml`](examples/android/native/03_decoders/01_strings_and_buffers.yaml).

#### `slice` of Java Decoders

Java can't pass a pointer into the middle of an array, so many APIs take an array with an offset and a length and only use that slice. `slice` works on these values:

| Decoder of the parameter                                       | `offset`                    | `length`                               |
| -------------------------------------------------------------- | --------------------------- | -------------------------------------- |
| Arrays (`byte[]`, `int[]`, `java.lang.String[]`, ...)          | Elements to skip            | Elements to decode                     |
| `decoder: string` on `byte[]` or `char[]`                      | Bytes or characters to skip | Bytes or characters to decode as text  |
| `decoder: base64` on `byte[]` or `char[]`                      | Bytes or characters to skip | Bytes or characters of the base64 text |
| `decoder: hex` on an array of numbers (`byte[]`, `int[]`, ...) | Elements to skip            | Elements to decode as hex              |
| All other types and decoders                                   | –                           | –                                      |

Without `offset`, the slice starts at index 0. Without `length`, it ends at the end of the array. A slice that reaches past the end of the array is cut to the array. At most `maxLength` bytes or `maxItems` elements of the slice are decoded.

[`SecretKeySpec(byte[] key, int offset, int len, String algorithm)`](<https://developer.android.com/reference/javax/crypto/spec/SecretKeySpec#SecretKeySpec(byte[],%20int,%20int,%20java.lang.String)>) takes the key from the middle of a larger buffer. With `slice`, only the key is decoded, not the whole buffer:

```yaml
javaClass: javax.crypto.spec.SecretKeySpec
hooks:
  - method: $init
    params:
    - [ "byte[]", key, { slice: { offset: offset, length: len } } ]
    - [ int, offset ]
    - [ int, len ]
    - [ java.lang.String, algorithm ]
```

Common APIs that pass a slice:

| API                                                                                   | Parameter | Settings                                               |
| ------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------ |
| `SecretKeySpec(byte[] key, int offset, int len, String algorithm)`                    | `key`     | `{ slice: { offset: offset, length: len } }`           |
| `IvParameterSpec(byte[] iv, int offset, int len)`                                     | `iv`      | `{ slice: { offset: offset, length: len } }`           |
| `Cipher.update(byte[] input, int inputOffset, int inputLen)`, also `doFinal`          | `input`   | `{ slice: { offset: inputOffset, length: inputLen } }` |
| `Mac.update(byte[] input, int offset, int len)`, also `MessageDigest` and `Signature` | `input`   | `{ slice: { offset: offset, length: len } }`           |
| `OutputStream.write(byte[] b, int off, int len)`                                      | `b`       | `{ slice: { offset: off, length: len } }`              |
| `InputStream.read(byte[] b, int off, int len)`, with `direction: out`                 | `b`       | `{ slice: { offset: off, length: $ret } }`             |

`read` returns how many bytes it read, so the return value is the length of the slice. Hook the class that implements `read`, e.g. `FileInputStream`, since most streams override it:

```yaml
javaClass: java.io.FileInputStream
hooks:
  - method: read
    params:
    - [ "byte[]", b, { direction: out, decoder: string, slice: { offset: off, length: $ret } } ]
    - [ int, off ]
    - [ int, len ]
```

#### `slice` of Native Decoders

`slice` works on these values:

| Decoder of the parameter                                                                         | `length`                                                                                                                                    | `offset`                                     |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `void *`, `unsigned char *`, `uint8_t *`, `int8_t *`, `jbyte *`                                  | Bytes of the buffer, decoded according to [`byteFormat`](#byteformat-choose-how-byte-buffers-are-decoded)                                   | Bytes to skip                                |
| `char *`, and `decoder: string` on any pointer                                                   | Bytes of the string. NUL bytes in it don't end it.                                                                                          | Bytes to skip                                |
| `decoder: base64`                                                                                | Bytes of the base64 text                                                                                                                    | Bytes to skip                                |
| `decoder: hex` on a pointer                                                                      | Bytes to decode as hex. NUL bytes in it don't end it.                                                                                       | Bytes to skip                                |
| Other pointers (`int *`, `char **`, ...)                                                         | Elements of the array, see [Pointers and Arrays](./decoders-native.md#pointers-and-arrays)                                                  | Elements to skip                             |
| `decoder: nullTerminatedArray`                                                                   | –                                                                                                                                           | Elements to skip, e.g. `argv[0]`             |
| UTF-16 pointers (`const jchar *`, ...), and `decoder: utf16`                                     | Code units of the string (2 bytes each), or bytes if the pointer is one to bytes, e.g. `void *` or `uint8_t *`. 0 units in it don't end it. | Code units or bytes to skip, as for `length` |
| [`decoder: sockaddr`](./decoders-native.md#socket-addresses)                                     | Bytes of the address. Without it, the size that fits its family.                                                                            | –                                            |
| Values passed by value, unknown types, and the other decoders (`fd`, `constant`, `bitmask`, ...) | –                                                                                                                                           | –                                            |

Without `offset`, decoding starts at the pointer. Without `length`, a `char *` ends at its `\0`, and other pointers are read as one element. C usually passes a slice as a pointer to its start (`buf + off`), so `offset` is only needed for APIs that pass the start and the offset separately.

[`send`](https://www.man7.org/linux/man-pages/man2/send.2.html) passes the length of `buf` as `len`:

```yaml
module: libc.so
hooks:
  - symbol: send
    params:
      - [int, sockfd]
      - ["const void *", buf, { slice: { length: len }, decoder: string }]
      - [size_t, len]
      - [int, flags]
    returns: ssize_t
```

The [`read` example of `direction`](#direction-declare-the-time-of-decoding) passes the return value of `read`, the number of bytes it wrote, as the length.

[`EVP_EncryptUpdate`](https://docs.openssl.org/3.0/man3/EVP_EncryptInit/) of OpenSSL encrypts `inl` bytes of `in` and writes the result into `out`. How many bytes it writes depends on the cipher, and it stores that number in `*outl`:

```c
int EVP_EncryptUpdate(EVP_CIPHER_CTX *ctx,       // Cipher context
                      unsigned char *out,        // Output buffer
                      int *outl,                 // Number of bytes written to out
                      const unsigned char *in,   // Input buffer
                      int inl);                  // Length of the input buffer
```

So `out` and `outl` are decoded on return, and `outl`, read as the `int` it points to, is the length of `out`:

```yaml
module: libcrypto.so
hooks:
  - symbol: EVP_EncryptUpdate
    params:
      - [ "EVP_CIPHER_CTX *", ctx ]
      - [ "unsigned char *", out, { direction: out, slice: { length: outl } } ]
      - [ "int *", outl, { direction: out } ]
      - [ "const unsigned char *", in, { slice: { length: inl } } ]
      - [ int, inl ]
    returns: int
```

### `decoder`: Override the Default Decoder

For some types, the decoder frooky picks is not sufficient to give the captured value meaningful context (for example, a bitmask `int` where the individual flags matter more than the raw number). In these cases, you can select one of frooky's built-in decoders by name using `decoder`.

`decoder` belongs to a single parameter or return value, since it depends on what the value is. It always wins over the decoder frooky would pick and over [`byteFormat`](#byteformat-choose-how-byte-buffers-are-decoded). To change how all buffers of a hook, a collection or a file are shown, set `byteFormat`. The built-in decoders differ per platform, see [Built-in Decoders](#built-in-decoders).

If the decoder can't decode a value:

- **Java hooks**: frooky logs a warning, once per parameter, and decodes the value with the decoder it would pick without `decoder`. For example, `decoder: hex` on a `String` gives the string, and `decoder: base64` on a `String` that isn't base64 gives the string.
- **Native hooks**: there is no fallback. A NULL pointer, or a `length` or `offset` of a `slice` that [isn't valid](#slice-decode-only-the-part-with-the-data), is decoded as `null`. Only `base64` falls back: text that isn't base64 is decoded like with `string`.

A hook only accepts the decoders of its kind; frooky rejects a hook file with a decoder of another kind, e.g. `decoder: fd` in a Java hook or `decoder: getters` in a native hook, listing the valid names. The [JSON schema](./schema/frooky-config.schema.json) offers the names for autocompletion: the Java decoders below `javaClass`, the native decoders below `module`, the Objective-C and native decoders below `objcClass` and the Swift decoders below `swiftClass`/`swiftStruct`/`swiftEnum`.

### `maxItems`, `maxLength` and `maxDepth`: Limit Large and Nested Values

Hooks run inside the target app on every call, so frooky bounds how much of a value it decodes.

`maxItems` limits the number of elements decoded from a single array, list or map. Anything beyond it is dropped and a `"[truncated at N]"` marker is appended in its place.

`maxLength` limits the characters of a text and the bytes of a buffer. A cut text or hex value ends with `...`. It also applies to each text and buffer in a list or map: `{ maxItems: 5, maxLength: 500 }` on a `List<String>` decodes at most 5 elements, each with at most 500 characters. An `argFilter` is compared with the cut value.

`maxDepth` limits how many nested levels are decoded. The hooked value itself is level 1, and each container (array, collection, map, bundle, object decoded through its getters) decodes its elements one level deeper. A container found below `maxDepth` is not expanded; its value is replaced by `"[max depth reached]"`. Leaf values, such as primitives and strings, are always decoded. With `maxDepth: 1`, a `List<List<String>>` shows the outer list, but each inner list is replaced by the marker.

All containers of one decoded value together expand at most 20,000 elements, each container counting as `maxItems` elements: 200 containers with the default `maxItems: 100`. A container beyond that is replaced by `"[max items per value reached]"`. Without this limit, `maxItems` and `maxDepth` alone would allow `maxItems` to the power of `maxDepth` elements, e.g. for a list that contains itself 100 times, which would hang the app or, on Android, crash it.

What each decoder counts is listed for [Java](#limits-of-java-decoders) and [native](#limits-of-native-decoders) decoders below. For `string`, `base64` and `hex`, see their chapters in [Shared Decoders](#shared-decoders).

#### Limits of Java Decoders

What limits each Java decoder, and whether it counts as a `maxDepth` level:

| Decoder                                                                                                                                           | `maxItems` limits                    | `maxLength` limits                  | Counts as a `maxDepth` level |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------- | ---------------------------- |
| Java arrays (`int[]`, `java.lang.String[]`, ...)                                                                                                  | Elements                             | Each text                           | Yes                          |
| `java.lang.Iterable` (lists, sets, ...)                                                                                                           | Elements                             | Each text                           | Yes                          |
| `java.util.Map`                                                                                                                                   | Entries                              | Each key and text                   | Yes                          |
| `android.os.Bundle`                                                                                                                               | Extras, and elements of array extras | Each text and `byte[]`              | Yes, array extras too        |
| `android.content.ContentValues`                                                                                                                   | Key/value pairs                      | Each text and `byte[]`              | Yes                          |
| `android.content.ClipData`                                                                                                                        | Items                                | The text and HTML text of each item | Yes, and each item           |
| `android.content.Intent`                                                                                                                          | -                                    | -                                   | Yes                          |
| `getters`, [classes decoded through their getters](./decoders-java.md#classes-decoded-through-their-getters), `KeySpec`, `AlgorithmParameterSpec` | -                                    | Each text and `byte[]`              | Yes                          |
| `byte[]`, `java.nio.ByteBuffer`                                                                                                                   | -                                    | Bytes                               | No                           |
| `java.security.Key`, `Cipher`, `Mac`                                                                                                              | -                                    | Bytes of the key or IV              | No                           |
| `X509Certificate`                                                                                                                                 | Subject alternative names            | -                                   | No                           |
| `java.lang.String`, other values via `toString()`                                                                                                 | -                                    | Characters                          | No                           |

For key/value objects (`Map`, `Bundle`, `ContentValues`, `NSDictionary`), the truncation marker is added under the key `"..."` (`"...": "[truncated at N]"`). Java strings and other values decoded with their `toString()` end with `...` when they're cut.

```yaml
javaClass: android.content.Intent
hooks:
  - method: putExtras
    params:
    - [ android.os.Bundle, extras, { maxItems: 20, maxDepth: 2 } ]
```

#### Limits of Native Decoders

What limits each native decoder. Native decoders don't nest, so `maxDepth` doesn't apply.

| Decoder                                                                   | `maxItems` limits     | `maxLength` limits         |
| ------------------------------------------------------------------------- | --------------------- | -------------------------- |
| `char *`, `unsigned char *`, `uint8_t *`, `int8_t *`, `jbyte *`, `void *` | -                     | Bytes read from the buffer |
| Other pointers with a `slice`                                             | Elements of the array | Bytes of each string       |
| `nullTerminatedArray`                                                     | Elements of the array | Bytes of each string       |
| UTF-16 pointers, `utf16`                                                  | -                     | Code units of the string   |

Strings and buffers decoded as hex end with `...` when they're cut, arrays end with a `"[truncated at N]"` marker.

### `byteFormat`: Choose How Byte Buffers Are Decoded

Byte buffers often carry UTF-8 text (JSON, JWTs, HTTP bodies, Keychain items) just as often as binary data. `byteFormat` controls how frooky decodes general-purpose byte buffers (Java `byte[]` and `ByteBuffer`, Objective-C `NSData`, Swift `Foundation.Data`, and native `void *`, `unsigned char *`, `uint8_t *`, `int8_t *` and `jbyte *` buffers with a `slice`):

- `"auto"` (default): decodes the buffer as UTF-8 text if all bytes are printable UTF-8 (printable ASCII, `\t`, `\n`, `\r`, or valid multi-byte UTF-8 characters), and falls back to `"0x..."` hex otherwise. An empty 0-byte buffer is decoded as `""`.
- `"hex"`: always decodes the buffer as `"0x..."` hex, even when its bytes are printable text (an empty 0-byte buffer is `"0x"`).
- `"string"`: always decodes the buffer as text (UTF-8 if valid, otherwise ASCII with `.` for non-printable bytes), which is useful when inspecting binary payloads with embedded strings.

`byteFormat` is a setting of the file, a hook collection or a hook, not of a single value: use `decoder: hex` or `decoder: string` there. Unlike these, which only decode the parameter or return value itself, `byteFormat` also applies to the buffers in nested containers (`Bundle`, `ContentValues`, `Map`, `NSArray`, `NSDictionary`, and Swift structs, enums and collections). Cryptographic key, IV and salt fields (`Key.getEncoded()`, `Cipher.getIV()`, `KeySpec` and `AlgorithmParameterSpec` getters) always stay hex. The `decoder` of a parameter or return value wins over `byteFormat` (`decoder: base64` always decodes printable UTF-8 as text and binary bytes as hex).

```yaml
settings:
  byteFormat: hex

hookCollections:
  - swiftClass: Foundation.JSONEncoder
    hooks:
      - encode(_:)
```

See [`05_byte_format.yaml` (Java)](examples/android/java/04_decoder_settings/05_byte_format.yaml), [`03_byte_format.yaml` (native)](examples/android/native/04_decoder_settings/03_byte_format.yaml), [`04_byte_format.yaml` (Objective-C)](examples/ios/objc/04_decoder_settings/04_byte_format.yaml) and [`04_byte_format.yaml` (Swift)](examples/ios/swift/04_decoder_settings/04_byte_format.yaml).

### `argFilter`: Capture Only Matching Values

With an `argFilter`, an event is only captured if the decoded value of the parameter matches. A filter has one condition:

| Condition                 | Matches                                                                           |
| ------------------------- | --------------------------------------------------------------------------------- |
| `{ equals: 7 }`           | The whole value: a number, text or a boolean                                      |
| `{ min: 10, max: 34 }`    | A number from `min` to `max`, both included. Either can be left out               |
| `{ startsWith: button_ }` | A value that starts with this text, case-sensitive                                |
| `{ contains: "token=" }`  | A value that contains this text, case-sensitive                                   |
| `{ matches: "^(3\|5)$" }` | A JavaScript regular expression, anywhere in the value unless it uses `^` and `$` |

`not` around a condition captures exactly the events the condition wouldn't, e.g. `{ not: { min: 10, max: 34 } }` those below 10 or above 34. Only `min` and `max` can be combined.

```yaml
params:
  - [int, port, { argFilter: { max: 1024 } }] # well-known ports
  - [int, size, { argFilter: { not: { min: 10, max: 34 } } }] # below 10 or above 34
  - [int, fd, { argFilter: { not: { equals: -1 } } }] # every fd except -1
  - [java.lang.String, key, { argFilter: { contains: token } }]
  - [java.lang.String, url, { argFilter: { not: { contains: "https://" } } }]
  - [java.lang.String, name, { argFilter: { startsWith: button_ } }]
  - [java.lang.String, method, { argFilter: { matches: "^(GET|POST)$" } }] # one of these
```

What is compared with the condition:

- **Several parameters:** if more than one parameter has an `argFilter`, all of them must match.
- **Lists and objects:** a list matches if one of its elements matches, e.g. `{ equals: O_CREAT }` with `decoder: openFlags`. An object or map matches if one of its fields does, e.g. the `path` or `fd` of `decoder: fd`. Field names, map keys and deeper levels aren't compared. With `not`, no element or field may match.
- **Runtime types:** a value decoded with its runtime type, e.g. a `String` passed as a `java.lang.Object`, is compared by its inner value.
- **`null`:** it matches no condition, so it is only captured with `not`.
- **Numbers:** `equals` with a number, `min` and `max` compare the number, however the event shows it: a 64-bit integer as decimal text, or a number with `decoder: hex`, e.g. `{ equals: 0xc }` matches `"0xc"`. They don't match any other text. `startsWith`, `contains` and `matches` compare a number as it is shown in the event.
- **32-bit integers:** `equals` compares their bits, so `{ equals: 0x80000000 }` matches the `int` `-2147483648` and `{ equals: -1 }` the `unsigned int` `4294967295`. `min` and `max` compare the signed or unsigned number in the event.
- **`float` values:** write the decimal number, e.g. `{ equals: 3.14 }`. A `float` holds the nearest number, which the event shows, e.g. `3.140000104904175`.
- **Whole numbers beyond 2^53:** write them in quotes, e.g. `{ equals: "9223372036854775807" }`. frooky rejects them without quotes, as JavaScript would round them. `min` and `max` can't be beyond 2^53.
- **`direction: inout`:** the value on entry is compared, so an event isn't lost because the function changed the value. The filter of an `out` parameter is checked on return.

frooky skips a hook with an invalid regular expression (e.g. `(?i)text`, as JavaScript has no inline flags) or a `min` greater than `max`, with a warning. Several hooks on the same function or method each apply their own filters.

See [`03_arg_filter.yaml` (Java)](examples/android/java/04_decoder_settings/03_arg_filter.yaml), [`02_arg_filter.yaml` (native)](examples/android/native/04_decoder_settings/02_arg_filter.yaml), [`03_arg_filter.yaml` (Objective-C)](examples/ios/objc/04_decoder_settings/03_arg_filter.yaml) and [`03_arg_filter.yaml` (Swift)](examples/ios/swift/04_decoder_settings/03_arg_filter.yaml).

## Built-in Decoders

These decoders can be selected with `decoder`, on a parameter and on a return value (see [Decoders for Return Types](#decoders-for-return-types)).

| Decoder                                                               | Java | Native | ObjC (beta) | Swift (beta) | Description                                                               |
| --------------------------------------------------------------------- | ---- | ------ | ----------- | ------------ | ------------------------------------------------------------------------- |
| [`string`](#string-decode-bytes-as-text)                              | ✓    | ✓      | ✓           | ✓            | Bytes as text (or `-description` / `Swift.String`)                        |
| [`base64`](#base64-decode-base64-text)                                | ✓    | ✓      | ✓           | ✓            | Base64 text or bytes as the bytes it encodes                              |
| [`hex`](#hex-decode-bytes-and-numbers-as-hex)                         | ✓    | ✓      | ✓           | ✓            | Bytes or a number as hex                                                  |
| [`constant`](#constant-and-bitmask-decode-named-constants)            | ✓    | ✓      | ✓           | ✓            | An integer as the name of its constant                                    |
| [`bitmask`](#constant-and-bitmask-decode-named-constants)             | ✓    | ✓      | ✓           | ✓            | An integer as the names of the constants whose bits are set               |
| [`getters`](./decoders-java.md#getters)                               | ✓    |        |             |              | An object through its public `get*()` and `is*()` methods                 |
| [`hashCode`](./decoders-java.md#hashcode)                             | ✓    |        |             |              | An object as `<class>@<identity hash code>`, the `hashCode` of its events |
| [`utf16`](./decoders-native.md#utf-16-strings)                        |      | ✓      | C types     |              | A pointer as a UTF-16 string                                              |
| [`nullTerminatedArray`](./decoders-native.md#pointers-and-arrays)     |      | ✓      | C types     |              | A pointer to pointers as an array that ends at a NULL pointer             |
| [`fd`](./decoders-native.md#file-descriptors)                         |      | ✓      | C types     |              | An `int` file descriptor as the file, socket or pipe it refers to         |
| [`sockaddr`](./decoders-native.md#socket-addresses)                   |      | ✓      | C types     |              | A `struct sockaddr *` as its IP address and port, or its path             |
| [`openFlags`, `mmapProt`, ...](./decoders-native.md#constant-presets) |      | ✓      | C types     |              | `constant` and `bitmask` with the constants of system calls built in      |

## Shared Decoders

### `string`: Decode Bytes as Text

`decoder: string` decodes bytes as text: as UTF-8, or as ASCII if the bytes aren't valid UTF-8.

**In Java hooks**, it decodes a `byte[]` or a `char[]` as text (even when a `byte[]` contains non-printable bytes that `byteFormat: auto` would show as hex, or a `char[]` that would otherwise be a list of characters). It calls `toString()` on any other reference type. `slice` selects a part of a `byte[]` or `char[]` (see [`slice` of Java decoders](#slice-of-java-decoders)).

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveTextBytes
    params:
      - ["byte[]", text, { decoder: string }]
```

This decodes `text` as `"Hello frooky"` (and replaces non-printable bytes with `.` instead of falling back to hex as `byteFormat: auto` does).

**In native hooks**, it decodes the memory a pointer (`void *`, ...) points to. Without `slice`, the string ends at its NUL terminator. With a `length`, NUL bytes inside the buffer don't end the string; they are decoded like any other byte (as `.` when decoded as ASCII). `char *` is always decoded this way, and so is `unsigned char *` without a `length`, so they don't need `decoder: string`. See [`slice` of native decoders](#slice-of-native-decoders).

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: send_message
    params:
      - ["void *", buf, { slice: { length: len }, decoder: string }]
      - [int, len]
```

This decodes `buf` as `"Hello frooky"` (and replaces non-printable bytes with `.` instead of falling back to hex as `byteFormat: auto` does).

At most `maxLength` bytes or characters are decoded, and a longer string ends with `...`. See [`03_custom_decoders.yaml`](examples/android/java/03_decoders/03_custom_decoders.yaml) and [`01_strings_and_buffers.yaml`](examples/android/native/03_decoders/01_strings_and_buffers.yaml).

### `base64`: Decode Base64 Text

`decoder: base64` Base64-decodes a value. Standard and URL-safe base64 are decoded, with or without padding, and whitespace such as line breaks is ignored. The decoded bytes are shown as text if they're printable UTF-8 text, otherwise as hex, e.g. a key.

**In Java hooks**, it decodes a `String`, a `byte[]` or `char[]` of base64 text, or the `toString()` of any other value. `slice` selects a part of a `byte[]` or `char[]`. A value that isn't base64 is decoded as if no `decoder` were set.

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveBase64
    params:
      - [java.lang.String, encoded, { decoder: base64 }]
```

This decodes `"SGVsbG8gZnJvb2t5"` as `"Hello frooky"`, and the base64 of the bytes `0x00` to `0x0f` as `"0x000102030405060708090a0b0c0d0e0f"`.

**In native hooks**, it decodes the string a pointer points to, which ends at its NUL terminator unless `slice` gives its length. Text that isn't base64 is decoded like with `string`, and frooky logs a warning. Base64 text in a buffer usually has a length, e.g. the input of OpenSSL's [`EVP_DecodeBlock`](https://docs.openssl.org/3.0/man3/EVP_EncodeInit/):

```yaml
module: libreceiveString.so
hooks:
  - symbol: receive_base64
    params:
      - ["const char *", encoded, { decoder: base64, slice: { length: len } }]
      - [int, len]
```

This decodes the first 16 bytes of `"SGVsbG8gZnJvb2t5|trailer"` as `"Hello frooky"`, and `"AAECAwQFBgcICQoLDA0ODw=="` as `"0x000102030405060708090a0b0c0d0e0f"`.

At most `maxLength` decoded bytes are shown, and longer output ends with `...`. See [`03_custom_decoders.yaml`](examples/android/java/03_decoders/03_custom_decoders.yaml) and [`01_strings_and_buffers.yaml`](examples/android/native/03_decoders/01_strings_and_buffers.yaml).

### `hex`: Decode Bytes and Numbers as Hex

`decoder: hex` decodes a value as hexadecimal, e.g. `"0x48656c6c6f"`. A number is shown with the bits of its type: `-1` is `"0xffffffff"` as an `int` and `"0xff"` as a `byte`, and a `float` or `double` is shown as its IEEE 754 bits, e.g. `1.5` as a `float` is `"0x3fc00000"`.

**In Java hooks**, it decodes a `byte[]` as one hex string (even when `byteFormat` is `"auto"` or `"string"`), a number (`byte`, `short`, `char`, `int`, `long`, `float`, `double`) as hex, and an array of other numbers (`short[]`, `char[]`, `int[]`, `long[]`, `float[]`, `double[]`) as a list of them in hex, e.g. `["0x48", "0xffffffff"]`. `offset` and `length` can select a slice of an array. Any other value is decoded as if no `decoder` were set.

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveByteArray
    params:
      - ["byte[]", bytes, { decoder: hex }]
```

This decodes `bytes` as `"0x010203"`.

**In native hooks**, it decodes the bytes a pointer points to as one hex string, also for a `char *`, which is otherwise decoded as text. Without a `length`, the bytes end at a NUL byte, so binary data needs its length. A number passed by value is decoded as hex, also a `float` or `double` return value.

```yaml
module: libreceiveFundamentalValue.so
hooks:
  - symbol: receive_int
    params:
      - [int, minValue, { decoder: hex }]
      - [int, maxValue, { decoder: hex }]
```

This decodes `INT_MIN` and `INT_MAX` as `"0x80000000"` and `"0x7fffffff"`. On `receive_double`, `-DBL_MAX` is `"0xffefffffffffffff"`.

At most `maxLength` bytes or `maxItems` array elements are decoded. A cut hex string ends with `...`, a cut list with a `"[truncated at N]"` marker. See [`03_custom_decoders.yaml`](examples/android/java/03_decoders/03_custom_decoders.yaml), [`01_strings_and_buffers.yaml`](examples/android/native/03_decoders/01_strings_and_buffers.yaml) and [`04_constants_and_bitmasks.yaml`](examples/android/native/03_decoders/04_constants_and_bitmasks.yaml).

### `constant` and `bitmask`: Decode Named Constants

Many APIs take an integer that stands for one or more named constants, e.g. the `opmode` of `Cipher.init()`, the `flags` of `Intent.setFlags()` or the `flags` of `open`. Such an integer is decoded to the names of its constants:

- `decoder: constant`: the name of the constant with exactly this value, e.g. `"LOG_LEVEL_WARN"`. A value without a constant is decoded as the value itself.
- `decoder: bitmask`: the names of the constants whose bits are set, as a list, e.g. `["PERMISSION_READ", "PERMISSION_SHARE"]`. Bits that no constant has are added as one hex string, e.g. `"0x100"`. A constant with the value `0` is only shown if no bit is set, and a constant with several bits wins over the constants it includes.

The constants follow the name of the decoder, as a map with at least one name: `{ decoder: { constant: { AF_INET: 2 } } }`.

Two kinds of constants need no map:

- **Java hooks** read them from a class, which keeps their names and values in the running app, see [The Constants of a Class](#java-hooks-the-constants-of-a-class).
- **iOS hooks** (beta) can name a C enum of Apple's APIs, e.g. `LAPolicy`, see [Apple's Enums](#ios-hooks-apples-enums).

Any other C or Objective-C code only has the numbers, as the compiler leaves out the names. Swift's own enums need no decoder: frooky shows the name of the case.

The constants are numbers, so only numeric values can be decoded:

- **Native hooks**: integers passed by value, e.g. `int`, `unsigned long` or `uint32_t`. A pointer, e.g. `int *`, isn't followed, so its address is decoded. frooky skips a hook that sets one of these decoders, or a [preset](./decoders-native.md#constant-presets), on a `float` or `double`.
- **Java hooks**: values of a primitive type. Any other value, e.g. an `int[]`, a `List` or a boxed `Integer`, is decoded as if no `decoder` were set, and frooky logs a warning, once per parameter. A map of constants matches `int`, `long`, `short`, `byte`, `float` and `double` values. The constants of a class are its fields of the type of the value, so a `boolean` or `char` value can be decoded too. Fields of other types, e.g. `String` constants such as `KeyProperties.KEY_ALGORITHM_AES`, are never matched. `bitmask` only decodes `int`, `long`, `short`, `byte` and `char` values.

#### A Map of Constants

The map has the names and their values. YAML reads `0x40` as a number, so hex values can be written as they are in C headers:

```yaml
module: libreceiveFundamentalValue.so
hooks:
  - symbol: set_permissions
    params:
      - [ unsigned int, permissions, { decoder: { bitmask: { PERMISSION_READ: 0x1, PERMISSION_WRITE: 0x2, PERMISSION_SHARE: 0x4 } } } ]
```

Java hooks can also read the constants from a class (see [below](#java-hooks-the-constants-of-a-class)). A map helps when no class declares them, or the app is obfuscated and its fields have no meaningful names:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveMode
    params:
    - [int, opmode, { decoder: { constant: { ENCRYPT: 1, DECRYPT: 2 } } }]
```

`receiveMode(MODE_DECRYPT)` is decoded as `"DECRYPT"`, the name from the map, not the class's own `MODE_DECRYPT`.

A 32-bit integer is compared by its bits, so a constant can be written in hex, e.g. `0x80000000` for the `int` `-2147483648`.

**In native hooks**, the value is read with the size of its declared type, e.g. 32 bits for `int` and `unsigned int`. For the flags and constants of system calls, frooky has [presets](./decoders-native.md#constant-presets) with the constants built in.

#### Java Hooks: The Constants of a Class

In Java hooks, `constant` and `bitmask` can also take their constants from the `static final` fields of a class:

| `decoder`                                            | Constants                                                       |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| `constant`                                           | the `static final` fields of the hooked class                   |
| `{ constant: { fields: "*_MODE" } }`                 | the `static final` fields of the hooked class whose names match |
| `{ constant: { class: <class>, fields: "*_MODE" } }` | the same of another class; without `fields`, all of its fields  |
| `{ constant: { NAME: value } }`                      | the map                                                         |

Only fields of the type of the value are used, e.g. the `int` fields for an `int` parameter. In `fields`, `*` matches any characters.

**The constants of the hooked class.** `Cipher.init()` takes one of `Cipher`'s own constants:

```yaml
javaClass: javax.crypto.Cipher
hooks:
  - method: init
    params:
    - [int, opmode, { decoder: { constant: { fields: "*_MODE" } } }]
    - [java.security.Key, key]
```

This decodes the `opmode` argument of [`Cipher.init(int, Key)`](<https://developer.android.com/reference/javax/crypto/Cipher#init(int,%20java.security.Key)>) to `"ENCRYPT_MODE"`, `"DECRYPT_MODE"`, etc. `fields` matters here: `Cipher` also declares `PUBLIC_KEY`, which is `1` like `ENCRYPT_MODE`, so without it `opmode` may be decoded as `"PUBLIC_KEY"`. A class without such duplicates needs only the name, i.e. `{ decoder: constant }`.

The same works for a bitmask. The flags of [`Intent.setFlags(int)`](<https://developer.android.com/reference/android/content/Intent#setFlags(int)>) are `Intent`'s own `FLAG_*` constants:

```yaml
javaClass: android.content.Intent
hooks:
  - method: setFlags
    params:
    - [int, flags, { decoder: { bitmask: { fields: "FLAG_*" } } }]
```

`Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK` is decoded as `["FLAG_ACTIVITY_NEW_TASK", "FLAG_ACTIVITY_CLEAR_TASK"]`. Where several constants have the same bits, e.g. `FLAG_ACTIVITY_NO_HISTORY` and `FLAG_RECEIVER_REGISTERED_ONLY`, the first one of the class is shown; a narrower pattern such as `FLAG_ACTIVITY_*` picks the right one.

**The constants of another class.** The purposes of a Keystore key are `KeyProperties.PURPOSE_*` constants, but the hooked method is on `KeyGenParameterSpec.Builder`:

```yaml
javaClass: android.security.keystore.KeyGenParameterSpec.Builder
hooks:
  - method: $init
    params:
    - [java.lang.String, keystoreAlias]
    - [int, purposes, { decoder: { bitmask: { class: android.security.keystore.KeyProperties, fields: "PURPOSE_*" } } }]
```

`KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY` is decoded as `["PURPOSE_SIGN", "PURPOSE_VERIFY"]`. The same helps for an app's own wrapper around an API, e.g. `{ class: javax.crypto.Cipher, fields: "*_MODE" }` on a wrapper method's parameter that takes a `Cipher` mode.

frooky looks the class up when it installs the hook: in the app's default class loader, or else in the class loader of the hooked class, e.g. for a class of a dex the app loads itself. If the class isn't found or has no matching field of the type of the value, frooky logs a warning and decodes the value as it is.

Other common bitmasks: the `flags` of `PendingIntent.getActivity()` (`{ fields: "FLAG_*" }` on `PendingIntent`), of `Context.registerReceiver()` (`{ class: android.content.Context, fields: "RECEIVER_*" }`) and of `Window.setFlags()` (`{ class: android.view.WindowManager.LayoutParams, fields: "FLAG_*" }`).

See [`03_custom_decoders.yaml`](examples/android/java/03_decoders/03_custom_decoders.yaml) and [`04_constants_and_bitmasks.yaml`](examples/android/native/03_decoders/04_constants_and_bitmasks.yaml).

#### iOS Hooks: Apple's Enums

A running iOS app only has the numbers of a C enum, too, so frooky brings the names and values of the enums and options in the iOS SDK (beta). It looks them up when it reads the hook file, as if you had written the map yourself. `enum` says which one a number belongs to, like `class` in a Java hook:

| `decoder`                          | Constants                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ constant: { enum: LAPolicy } }` | those of this enum                                                                                                                                             |
| `constant`                         | those of the type of the value, if the hook file declares such an enum, e.g. `[LAPolicy, policy, ...]`. Only for the parameters of Objective-C and Swift hooks |
| `{ constant: { NAME: value } }`    | the map                                                                                                                                                        |

[`-canEvaluatePolicy:error:`](<https://developer.apple.com/documentation/localauthentication/lacontext/canevaluatepolicy(_:error:)?language=objc>) takes an `LAPolicy`. These two hooks show it as `"LAPolicyDeviceOwnerAuthenticationWithBiometrics"` instead of `1`:

```yaml
objcClass: LAContext
hooks:
  - method: "-canEvaluatePolicy:error:"
    params:
      - [LAPolicy, policy, { decoder: constant }]
      - [NSError **, error, { direction: out }]
  - method: "-canEvaluatePolicy:error:"
    params:
      - [NSInteger, policy, { decoder: { constant: { enum: LAPolicy } } }]
      - [NSError **, error, { direction: out }]
```

`bitmask` works the same way for options, e.g. `{ bitmask: { enum: NSDataWritingOptions } }`. `enum` also helps where the type only says integer: for an app's own method that passes the number on, or a function hooked by [`offset`](./native-hook-declaration.md#hooking-functions-without-a-symbol):

```yaml
module: MyApp
hooks:
  - offset: 0x1a2b4
    params: [[long, policy, { decoder: { constant: { enum: LAPolicy } } }]]
```

- The enum is written by its name in C (`NSURLRequestCachePolicy`) or in Swift (`URLRequest.CachePolicy`). The constants are always shown by their names in C, e.g. `"NSURLRequestReloadIgnoringLocalCacheData"`.
- `returns` of an Objective-C or Swift hook has no type, so it needs `enum` or a map.
- frooky knows the enums declared with `NS_ENUM`, `NS_OPTIONS`, `CF_ENUM` and `CF_OPTIONS`. It rejects a hook file with any other name: write the names and values as a map. An enum of a newer iOS than the one frooky was made with can be missing too, while the values of an existing one never change.

See [`05_constants_and_bitmasks.yaml`](examples/ios/swift/08_stripped_apps/05_constants_and_bitmasks.yaml).

## Decoders for Return Types

Return values are always decoded once the function or method completes (see [Return Type Declaration](./return-type-declaration.md)). To customize how a return value is decoded, add a `decoder` or a limit to the `returns`: [Java](./decoders-java.md#return-values), [native](./decoders-native.md#return-values). Every [built-in decoder](#built-in-decoders) works on a return value, e.g. `base64`:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveBase64
    params:
      - [java.lang.String, encoded]
    returns: { decoder: base64 }
```

`slice` is only supported on parameters, so a buffer that a native function returns can't get a length.
