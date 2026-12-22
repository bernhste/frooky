# Decoders

Decoders turn the arguments and return values of a hooked call into structured output. frooky picks one for each value, so most hooks need no decoder settings.

This page covers the settings and the decoders that all hooks share. The other pages list what each kind of hook decodes, and how frooky picks a decoder:

- [Decoders for Java Hooks](./decoders-java.md)
- [Decoders for Native Hooks](./decoders-native.md)
- [Decoders for Objective-C Hooks](./decoders-objc.md)
- [Decoders for Swift Hooks (Preview)](./decoders-swift.md)

<!-- TOC -->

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
- [Built-in Decoders](#built-in-decoders)
- [Shared Decoders](#shared-decoders)
  - [`string`: Decode Bytes as Text](#string-decode-bytes-as-text)
  - [`base64`: Decode Base64 Text](#base64-decode-base64-text)
  - [`hex`: Decode Bytes and Numbers as Hex](#hex-decode-bytes-and-numbers-as-hex)
  - [`constant` and `bitmask`: Decode Named Constants](#constant-and-bitmask-decode-named-constants)
    - [A Map of Constants](#a-map-of-constants)
    - [Java Hooks: The Constants of a Class](#java-hooks-the-constants-of-a-class)
    - [iOS Hooks: Apple's Enums](#ios-hooks-apples-enums)
  - [`hashCode`: Follow an Object](#hashcode-follow-an-object)
- [Decoders for Return Types](#decoders-for-return-types)

<!-- /TOC -->

## Decoder Settings

| You want to                                                | Use                                                                                                   | Set on                  |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------- |
| Read a buffer that the method or function fills            | [`direction: out`](#direction-declare-the-time-of-decoding)                                           | Parameter               |
| Read only the part of a buffer that holds the data         | [`slice`](#slice-decode-only-the-part-with-the-data)                                                  | Parameter               |
| Show the names of constants or flags, or force text or hex | [`decoder`](#decoder-override-the-default-decoder)                                                    | Parameter, return value |
| Show all buffers as text or as hex                         | [`byteFormat`](#byteformat-choose-how-byte-buffers-are-decoded)                                       | File, collection, hook  |
| Show more or less of large values                          | [`maxItems`, `maxLength`, `maxDepth`](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) | Everywhere              |
| Only record calls with certain values                      | [`argFilter`](./filters-and-stack-traces.md#argument-filters)                                         | Parameter               |
| Know why a native call failed                              | [`errno`](./decoders-native.md#errno)                                                                 | Native return value     |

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

[All Settings](./hook-files.md#all-settings) lists the defaults, and [Settings Precedence](./hook-files.md#settings-precedence) which level wins.

### `direction`: Declare the Time of Decoding

By default, an argument is decoded when the function or method is called. Buffers and arrays are often filled by it, so they must be decoded later:

| `direction`    | Decoded on                         | In the event           |
| -------------- | ---------------------------------- | ---------------------- |
| `in` (default) | Entry                              | `argsIn`               |
| `out`          | Return, for output buffers         | `argsOut`              |
| `inout`        | Both, to see how the value changed | `argsIn` and `argsOut` |

**Native output buffer (`direction: out`):**

`read(int fd, void *buf, size_t count)` fills `buf`, and returns how many bytes it wrote:

```yaml
module: libc.so
hooks:
  - symbol: read
    params:
      - [int, fd]
      - ["void *", buf, { direction: out, slice: { length: $ret }, decoder: string }]
      - [size_t, count]
    returns: ssize_t
```

**Java output array (`direction: out`):**

[`MessageDigest.digest(byte[], int, int)`](<https://developer.android.com/reference/java/security/MessageDigest#digest(byte[],%20int,%20int)>) computes the hash and writes it into `buf`, so `buf` must be decoded on return:

```yaml
javaClass: java.security.MessageDigest
hooks:
  - method: digest
    params:
    - ["byte[]", buf, { direction: out }]
    - [int, offset]
    - [int, len]
```

**Java in-place mutation (`direction: inout`):**

`toggleCase(data: ByteArray)` of the Java target app flips the case of every letter of `data` in place:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: toggleCase
    params:
      - ["byte[]", data, { direction: inout, decoder: string }]
```

The event records `data` both on entry (`"frooky"` in `argsIn`) and on return (`"FROOKY"` in `argsOut`).

See [`02_output_parameters.yaml` (Java)](./examples/android/java/02_parameters_and_return_values/02_output_parameters.yaml) and [`02_output_parameters.yaml` (native)](./examples/android/native/02_parameters_and_return_values/02_output_parameters.yaml).

### `slice`: Decode Only the Part With the Data

Often only the call tells which part of a value holds data: a buffer has a separate length, or a Java method only uses part of a `byte[]`. `slice` passes these values to the decoder:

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

`slice` says which part of a value is the data, while [`maxLength` and `maxItems`](#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) say how much of the data to show at most. Use both to show at most 256 bytes of a buffer that holds `len` bytes: `{ slice: { length: len }, maxLength: 256 }`.

See [`04_slice.yaml`](./examples/android/java/04_decoder_settings/04_slice.yaml) and [`01_strings_and_buffers.yaml`](./examples/android/native/03_decoders/01_strings_and_buffers.yaml).

#### `slice` of Java Decoders

Java can't pass a pointer into the middle of an array, so many APIs take an array with an offset and a length and only use that slice. `slice` works on these values:

| Decoder of the parameter                                       | `offset`                    | `length`                               |
| -------------------------------------------------------------- | --------------------------- | -------------------------------------- |
| Arrays (`byte[]`, `int[]`, `java.lang.String[]`, ...)          | Elements to skip            | Elements to decode                     |
| `decoder: string` on `byte[]` or `char[]`                      | Bytes or characters to skip | Bytes or characters to decode as text  |
| `decoder: base64` on `byte[]` or `char[]`                      | Bytes or characters to skip | Bytes or characters of the base64 text |
| `decoder: hex` on an array of numbers (`byte[]`, `int[]`, ...) | Elements to skip            | Elements to decode as hex              |
| All other types and decoders                                   | -                           | -                                      |

Without `offset`, the slice starts at index 0. Without `length`, it ends at the end of the array. A slice that reaches past the end of the array is cut to the array. At most `maxLength` bytes or `maxItems` elements of the slice are decoded.

[`SecretKeySpec(byte[] key, int offset, int len, String algorithm)`](<https://developer.android.com/reference/javax/crypto/spec/SecretKeySpec#SecretKeySpec(byte[],%20int,%20int,%20java.lang.String)>) takes the key from the middle of a larger buffer. With `slice`, only the key is decoded, not the whole buffer:

```yaml
javaClass: javax.crypto.spec.SecretKeySpec
hooks:
  - method: $init
    params:
    - ["byte[]", key, { slice: { offset: offset, length: len } }]
    - [int, offset]
    - [int, len]
    - [java.lang.String, algorithm]
```

Common APIs that pass a slice:

| API                                                                                   | Parameter | Settings                                               |
| ------------------------------------------------------------------------------------- | :-------: | ------------------------------------------------------ |
| `SecretKeySpec(byte[] key, int offset, int len, String algorithm)`                    |   `key`   | `{ slice: { offset: offset, length: len } }`           |
| `IvParameterSpec(byte[] iv, int offset, int len)`                                     |   `iv`    | `{ slice: { offset: offset, length: len } }`           |
| `Cipher.update(byte[] input, int inputOffset, int inputLen)`, also `doFinal`          |  `input`  | `{ slice: { offset: inputOffset, length: inputLen } }` |
| `Mac.update(byte[] input, int offset, int len)`, also `MessageDigest` and `Signature` |  `input`  | `{ slice: { offset: offset, length: len } }`           |
| `OutputStream.write(byte[] b, int off, int len)`                                      |    `b`    | `{ slice: { offset: off, length: len } }`              |
| `InputStream.read(byte[] b, int off, int len)`, with `direction: out`                 |    `b`    | `{ slice: { offset: off, length: $ret } }`             |

`read` returns how many bytes it read, so the return value is the length of the slice. Hook the class that implements `read`, e.g. `FileInputStream`, since most streams override it:

```yaml
javaClass: java.io.FileInputStream
hooks:
  - method: read
    params:
    - ["byte[]", b, { direction: out, decoder: string, slice: { offset: off, length: $ret } }]
    - [int, off]
    - [int, len]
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
| `decoder: nullTerminatedArray`                                                                   | -                                                                                                                                           | Elements to skip, e.g. `argv[0]`             |
| UTF-16 pointers (`const jchar *`, ...), and `decoder: utf16`                                     | Code units of the string (2 bytes each), or bytes if the pointer is one to bytes, e.g. `void *` or `uint8_t *`. 0 units in it don't end it. | Code units or bytes to skip, as for `length` |
| [`decoder: sockaddr`](./decoders-native.md#socket-addresses)                                     | Bytes of the address. Without it, the size that fits its family.                                                                            | -                                            |
| Values passed by value, unknown types, and the other decoders (`fd`, `constant`, `bitmask`, ...) | -                                                                                                                                           | -                                            |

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
      - ["EVP_CIPHER_CTX *", ctx]
      - ["unsigned char *", out, { direction: out, slice: { length: outl } }]
      - ["int *", outl, { direction: out }]
      - ["const unsigned char *", in, { slice: { length: inl } }]
      - [int, inl]
    returns: int
```

### `decoder`: Override the Default Decoder

`decoder` selects one of the [built-in decoders](#built-in-decoders) for a single parameter or return value. It wins over the decoder frooky would pick and over `byteFormat`.

If the decoder can't decode a value:

- **Java hooks**: frooky logs a warning, once per parameter, and decodes the value with the decoder it would pick without `decoder`. For example, `decoder: hex` on a `String` gives the string, and `decoder: base64` on a `String` that isn't base64 gives the string.
- **Native hooks**: there is no fallback. A NULL pointer, or a `length` or `offset` of a `slice` that [isn't valid](#slice-decode-only-the-part-with-the-data), is decoded as `null`. Only `base64` falls back: text that isn't base64 is decoded like with `string`.

A hook only accepts the decoders of its kind. frooky rejects a hook file with another one, e.g. `decoder: fd` in a Java hook, and lists the valid names.

### `maxItems`, `maxLength` and `maxDepth`: Limit Large and Nested Values

Hooks run inside the app on every call, so frooky limits how much of a value it decodes:

| Setting     | Limits                                                                                                                  | Marker for what is left out                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `maxItems`  | The elements of one array, list or map                                                                                  | `"[truncated at N]"` as the last element, in a map under the key `"..."` |
| `maxLength` | The characters of a text or the bytes of a buffer, also of each one in a list or map                                    | `...` at the end                                                         |
| `maxDepth`  | Nested levels. The value itself is level 1, and each array, list, map or object adds one. Numbers and texts always show | `"[max depth reached]"`                                                  |

For example, `{ maxItems: 5, maxLength: 500 }` on a `List<String>` shows at most 5 elements with at most 500 characters each, and `maxDepth: 1` on a `List<List<String>>` replaces each inner list by the marker.

In addition, all containers of one value together expand at most 20,000 elements, each container counting as `maxItems` elements. A container beyond that is replaced by `"[max items per value reached]"`. This keeps a list that contains itself from hanging or crashing the app.

#### Limits of Java Decoders

What limits each Java decoder, and whether it counts as a `maxDepth` level:

| Decoder                                                                                                                                           | `maxItems` limits                    | `maxLength` limits                  | Counts as a `maxDepth` level |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------- | :--------------------------: |
| Java arrays (`int[]`, `java.lang.String[]`, ...)                                                                                                  | Elements                             | Each text                           |              ✅              |
| `java.lang.Iterable` (lists, sets, ...)                                                                                                           | Elements                             | Each text                           |              ✅              |
| `java.util.Map`                                                                                                                                   | Entries                              | Each key and text                   |              ✅              |
| `android.os.Bundle`                                                                                                                               | Extras, and elements of array extras | Each text and `byte[]`              |    ✅<br>Array extras too    |
| `android.content.ContentValues`                                                                                                                   | Key/value pairs                      | Each text and `byte[]`              |              ✅              |
| `android.content.ClipData`                                                                                                                        | Items                                | The text and HTML text of each item |     ✅<br>And each item      |
| `android.content.Intent`                                                                                                                          | -                                    | -                                   |              ✅              |
| `getters`, [classes decoded through their getters](./decoders-java.md#classes-decoded-through-their-getters), `KeySpec`, `AlgorithmParameterSpec` | -                                    | Each text and `byte[]`              |              ✅              |
| `byte[]`, `java.nio.ByteBuffer`                                                                                                                   | -                                    | Bytes                               |              ❌              |
| `java.security.Key`, `Cipher`, `Mac`                                                                                                              | -                                    | Bytes of the key or IV              |              ❌              |
| `X509Certificate`                                                                                                                                 | Subject alternative names            | -                                   |              ❌              |
| `java.lang.String`, other values via `toString()`                                                                                                 | -                                    | Characters                          |              ❌              |

```yaml
javaClass: android.content.Intent
hooks:
  - method: putExtras
    params:
    - [android.os.Bundle, extras, { maxItems: 20, maxDepth: 2 }]
```

#### Limits of Native Decoders

What limits each native decoder. Native decoders don't nest, so `maxDepth` doesn't apply.

| Decoder                                                                   |   `maxItems` limits   | `maxLength` limits         |
| ------------------------------------------------------------------------- | :-------------------: | -------------------------- |
| `char *`, `unsigned char *`, `uint8_t *`, `int8_t *`, `jbyte *`, `void *` |           -           | Bytes read from the buffer |
| Other pointers with a `slice`                                             | Elements of the array | Bytes of each string       |
| `nullTerminatedArray`                                                     | Elements of the array | Bytes of each string       |
| UTF-16 pointers, `utf16`                                                  |           -           | Code units of the string   |

### `byteFormat`: Choose How Byte Buffers Are Decoded

`byteFormat` decides how byte buffers are shown: Java `byte[]` and `ByteBuffer`, `NSData`, `Foundation.Data`, and native buffers with a `slice` (`void *`, `unsigned char *`, `uint8_t *`, `int8_t *`, `jbyte *`).

| `byteFormat`     | Shows                                                                                               | Empty buffer |
| ---------------- | --------------------------------------------------------------------------------------------------- | ------------ |
| `auto` (default) | UTF-8 text if every byte is printable (including tabs and line breaks), else hex, e.g. `"0x00ff41"` | `""`         |
| `hex`            | Always hex                                                                                          | `"0x"`       |
| `string`         | Always text: UTF-8 if valid, else ASCII with `.` for non-printable bytes                            | `""`         |

It is a setting of a file, a hook collection or a hook, and also applies to buffers inside containers, e.g. in a `Bundle`, a `Map` or an `NSDictionary`. For a single value, use `decoder: hex` or `decoder: string`, which win over it. Keys, IVs and salts (`Key.getEncoded()`, `Cipher.getIV()`, the getters of `KeySpec` and `AlgorithmParameterSpec`) are always hex.

```yaml
settings:
  byteFormat: hex

hookCollections:
  - swiftClass: Foundation.JSONEncoder
    hooks:
      - encode(_:)
```

See [`05_byte_format.yaml` (Java)](./examples/android/java/04_decoder_settings/05_byte_format.yaml), [`03_byte_format.yaml` (native)](./examples/android/native/04_decoder_settings/03_byte_format.yaml), [`04_byte_format.yaml` (Objective-C)](./examples/ios/objc/04_decoder_settings/04_byte_format.yaml) and [`04_byte_format.yaml` (Swift)](./examples/ios/swift/04_decoder_settings/04_byte_format.yaml).

## Built-in Decoders

These decoders can be selected with `decoder`, on a parameter and on a return value (see [Decoders for Return Types](#decoders-for-return-types)).

| Decoder                                                               | Java |   Native   |    ObjC    | Swift (preview) | Description                                                          |
| --------------------------------------------------------------------- | :--: | :--------: | :--------: | :-------------: | -------------------------------------------------------------------- |
| [`string`](#string-decode-bytes-as-text)                              |  ✅  |     ✅     |     ✅     |       ✅        | Bytes as text (or `-description` / `Swift.String`)                   |
| [`base64`](#base64-decode-base64-text)                                |  ✅  |     ✅     |     ✅     |       ✅        | Base64 text or bytes as the bytes it encodes                         |
| [`hex`](#hex-decode-bytes-and-numbers-as-hex)                         |  ✅  |     ✅     |     ✅     |       ✅        | Bytes or a number as hex                                             |
| [`constant`](#constant-and-bitmask-decode-named-constants)            |  ✅  |     ✅     |     ✅     |       ✅        | An integer as the name of its constant                               |
| [`bitmask`](#constant-and-bitmask-decode-named-constants)             |  ✅  |     ✅     |     ✅     |       ✅        | An integer as the names of the constants whose bits are set          |
| [`hashCode`](#hashcode-follow-an-object)                              |  ✅  | ⚠️ objects |     ✅     |       ✅        | An object as its class, with the `hashCode` of the events about it   |
| [`getters`](./decoders-java.md#getters)                               |  ✅  |     ❌     |     ❌     |       ❌        | An object through its public `get*()` and `is*()` methods            |
| [`utf16`](./decoders-native.md#utf-16-strings)                        |  ❌  |     ✅     | ✅ C types |       ❌        | A pointer as a UTF-16 string                                         |
| [`nullTerminatedArray`](./decoders-native.md#pointers-and-arrays)     |  ❌  |     ✅     | ✅ C types |       ❌        | A pointer to pointers as an array that ends at a NULL pointer        |
| [`fd`](./decoders-native.md#file-descriptors)                         |  ❌  |     ✅     | ✅ C types |       ❌        | An `int` file descriptor as the file, socket or pipe it refers to    |
| [`sockaddr`](./decoders-native.md#socket-addresses)                   |  ❌  |     ✅     | ✅ C types |       ❌        | A `struct sockaddr *` as its IP address and port, or its path        |
| [`openFlags`, `mmapProt`, ...](./decoders-native.md#constant-presets) |  ❌  |     ✅     | ✅ C types |       ❌        | `constant` and `bitmask` with the constants of system calls built in |

## Shared Decoders

### `string`: Decode Bytes as Text

Decodes bytes as UTF-8, or as ASCII with `.` for non-printable bytes if they aren't valid UTF-8.

| Hook        | Decodes                                                                                                                                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java        | A `byte[]` or `char[]`. Any other object by its `toString()`                                                                                                                                                  |
| Native      | The bytes that a pointer points to, up to the NUL terminator. With a `length` in a `slice`, NUL bytes don't end the text. `char *`, and `unsigned char *` without a `length`, are decoded this way by default |
| Objective-C | An `NSData`. Any other object by its `-description`                                                                                                                                                           |
| Swift       | A `Foundation.Data`. Any other value as a `Swift.String`                                                                                                                                                      |

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: send_message
    params:
      - ["void *", buf, { slice: { length: len }, decoder: string }]
      - [int, len]
```

This decodes `buf` as `"Hello frooky"`.

### `base64`: Decode Base64 Text

Decodes standard and URL-safe base64, with or without padding. Whitespace is ignored. The result is shown as text if it is printable UTF-8, otherwise as hex.

| Hook        | Decodes                                                                                  | If it isn't base64                         |
| ----------- | ---------------------------------------------------------------------------------------- | ------------------------------------------ |
| Java        | A `String`, `byte[]` or `char[]`. Any other object by its `toString()`                   | Decoded as without a `decoder`             |
| Native      | The text that a pointer points to, up to the NUL terminator or the `length` of a `slice` | Decoded like with `string`, with a warning |
| Objective-C | An `NSString` or `NSData`                                                                |                                            |
| Swift       | A `Swift.String`, `Swift.Character` or `Foundation.Data`                                 |                                            |

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveBase64
    params:
      - [java.lang.String, encoded, { decoder: base64 }]
```

This decodes `"SGVsbG8gZnJvb2t5"` as `"Hello frooky"`, and the base64 of binary data as e.g. `"0x000102030405"`.

### `hex`: Decode Bytes and Numbers as Hex

Decodes bytes as one hex string, e.g. `"0x48656c6c6f"`, and a number by the bits of its type: `-1` is `"0xffffffff"` as an `int` and `"0xff"` as a `byte`. A `float` or `double` is shown as its IEEE 754 bits, e.g. `1.5` as a `float` is `"0x3fc00000"`.

| Hook        | Decodes                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Java        | A `byte[]`, a number, or an array of other numbers as a list, e.g. `["0x48", "0xffffffff"]`. Any other value as without a `decoder`   |
| Native      | A number passed by value, or the bytes that a pointer points to. Without a `length`, they end at a NUL byte, so binary data needs one |
| Objective-C | An `NSData`, or the UTF-8 bytes of another object's `-description`                                                                    |
| Swift       | A `Foundation.Data`, `Swift.String`, `Swift.Character` or a number                                                                    |

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveByteArray
    params:
      - ["byte[]", bytes, { decoder: hex }]
```

This decodes `bytes` as `"0x010203"`.

Examples for `string`, `base64` and `hex`: [Java](./examples/android/java/03_decoders/03_custom_decoders.yaml), [native](./examples/android/native/03_decoders/01_strings_and_buffers.yaml), [Objective-C](./examples/ios/objc/03_decoders/02_custom_decoders.yaml), [Swift](./examples/ios/swift/03_decoders/03_custom_decoders.yaml)

### `constant` and `bitmask`: Decode Named Constants

Both decode an integer to the names of constants:

| Decoder    | Shows                                                                                      | Without a match                                     |
| ---------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `constant` | The name of the constant with this value, e.g. `"ENCRYPT_MODE"`                            | The value                                           |
| `bitmask`  | A list of the constants whose bits are set, e.g. `["PERMISSION_READ", "PERMISSION_SHARE"]` | Bits without a name as one hex text, e.g. `"0x100"` |

In a `bitmask`, a constant with several bits wins over those it includes, and one with the value `0` is only shown if no bit is set.

The names come from one of these sources:

| Source                                                             | Hooks                             | Example                                           |
| ------------------------------------------------------------------ | --------------------------------- | ------------------------------------------------- |
| [A map in the hook file](#a-map-of-constants)                      | All                               | `{ decoder: { constant: { AF_INET: 2 } } }`       |
| [The fields of a class](#java-hooks-the-constants-of-a-class)      | Java                              | `{ decoder: { constant: { fields: "*_MODE" } } }` |
| [An enum of Apple's](#ios-hooks-apples-enums)                      | Objective-C, Swift, native on iOS | `[LAPolicy, policy]`                              |
| [A preset for system calls](./decoders-native.md#constant-presets) | Native                            | `{ decoder: openFlags }`                          |

Swift's own enums are shown by name without a decoder. Only numbers can be decoded:

- **Native hooks:** integers passed by value. A pointer such as `int *` isn't followed, and a hook with one of these decoders on a `float` or `double` is skipped.
- **Java hooks:** primitive values. Any other value, e.g. an `int[]` or a boxed `Integer`, is decoded as without a `decoder`, with a warning. `bitmask` only decodes `int`, `long`, `short`, `byte` and `char`.

#### A Map of Constants

```yaml
module: libreceiveFundamentalValue.so
hooks:
  - symbol: set_permissions
    params:
      - [unsigned int, permissions, { decoder: { bitmask: { PERMISSION_READ: 0x1, PERMISSION_WRITE: 0x2, PERMISSION_SHARE: 0x4 } } }]
```

A 32-bit integer is compared by its bits, so `0x80000000` matches the `int` `-2147483648`. In Java hooks, a map is useful if no class declares the constants, or if the app is obfuscated.

#### Java Hooks: The Constants of a Class

Java keeps the names and values of `static final` fields at runtime, so frooky can read them from a class:

| `decoder`                                            | Constants                                           |
| ---------------------------------------------------- | --------------------------------------------------- |
| `constant`                                           | All `static final` fields of the hooked class       |
| `{ constant: { fields: "*_MODE" } }`                 | Those whose names match. `*` matches any characters |
| `{ constant: { class: <class>, fields: "*_MODE" } }` | The same of another class. `fields` is optional     |

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { fields: "*_MODE" } } }]       # "ENCRYPT_MODE"
          - [java.security.Key, key]
  - javaClass: android.security.keystore.KeyGenParameterSpec.Builder
    hooks:
      - method: $init
        params:
          - [java.lang.String, keystoreAlias]
          # ["PURPOSE_SIGN", "PURPOSE_VERIFY"]
          - [int, purposes, { decoder: { bitmask: { class: android.security.keystore.KeyProperties, fields: "PURPOSE_*" } } }]
```

- **Use `fields` if several constants have the same value.** `Cipher` also declares `PUBLIC_KEY`, which is `1` like `ENCRYPT_MODE`. Otherwise the first one of the class is shown.
- **Only fields of the value's type are used**, e.g. `int` fields for an `int`. `String` constants are never matched.
- **The class** is searched in the app's default class loader, then in the one of the hooked class. If it isn't found or has no matching field, frooky logs a warning and shows the number.

Other common flags:

| Parameter                                | `bitmask`                                                              |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| `flags` of `Intent.setFlags()`           | `{ fields: "FLAG_ACTIVITY_*" }`                                        |
| `flags` of `PendingIntent.getActivity()` | `{ fields: "FLAG_*" }`                                                 |
| `flags` of `Context.registerReceiver()`  | `{ class: android.content.Context, fields: "RECEIVER_*" }`             |
| `flags` of `Window.setFlags()`           | `{ class: android.view.WindowManager.LayoutParams, fields: "FLAG_*" }` |

Examples: [Java](./examples/android/java/03_decoders/03_custom_decoders.yaml), [native](./examples/android/native/03_decoders/04_constants_and_bitmasks.yaml)

#### iOS Hooks: Apple's Enums

An iOS app only has the numbers of a C enum. frooky has the names and values of the enums and options in the iOS SDK, and shows them if the hook declares the type:

```yaml
objcClass: LAContext
hooks:
  - method: "-canEvaluatePolicy:error:"
    params:
      - [LAPolicy, policy]      # "LAPolicyDeviceOwnerAuthenticationWithBiometrics"
      - ["NSError **", error, { direction: out }]
```

This also works in native and Swift hooks, and for the `returns` of a native hook. Where the type is only an integer, e.g. in an app's own method, name the enum:

```yaml
module: MyApp
hooks:
  - offset: 0x1a2b4
    params: [[long, policy, { decoder: { constant: { enum: LAPolicy } } }]]
```

- **Options** that can be combined, e.g. `NSDataWritingOptions`, are shown as a list.
- **To get the number,** declare the type as `NSInteger`.
- **Names:** the enum is written as in C (`NSURLRequestCachePolicy`) or in Swift (`URLRequest.CachePolicy`), and the constants are shown as in C. A Swift name that could also be a type of the app, e.g. `TextAlignment`, isn't taken for Apple's: use the C name.
- **Swift hooks** show the names also without `params` and for the return value.
- **Known enums** are those declared with `NS_ENUM`, `NS_OPTIONS`, `CF_ENUM` and `CF_OPTIONS`, in the SDK that frooky was built with. A hook file that names another one with `enum` is rejected: write a map instead.
- **With the plain `frida` CLI**, i.e. without frooky's host, Swift hooks show the number.

See [`05_constants_and_bitmasks.yaml`](./examples/ios/swift/08_stripped_apps/05_constants_and_bitmasks.yaml). [Under the Hood](./under-the-hood/README.md#names-of-apples-enums) explains where the names come from.

### `hashCode`: Follow an Object

Decodes an object as its class and adds its `hashCode`: the same text as the [`hashCode`](./output.md#hashcode) of the events about this object. Compare the two to find every event of an object, e.g. where a key was created and which cipher uses it:

```yaml
hookCollections:
  - javaClass: javax.crypto.spec.SecretKeySpec
    hooks:
      - $init
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params:
          - [int, opmode]
          - [java.security.Key, key, { decoder: hashCode }]
          - [java.security.spec.AlgorithmParameterSpec, params]
```

The two events, without their other fields and arguments:

```json
{ "javaClass": "javax.crypto.spec.SecretKeySpec", "method": "$init", "hashCode": "75da55a" }
{ "javaClass": "javax.crypto.Cipher", "method": "init", "hashCode": "8dd038b", "argsIn": [{ "type": "java.security.Key", "name": "key", "value": "javax.crypto.spec.SecretKeySpec", "hashCode": "75da55a" }] }
```

| Hook        | Decodes                                                                                                                                 | `value`                                           |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Java        | An object or an array, without calling its `toString()` or `hashCode()`                                                                 | Its runtime class, e.g. `int[]` for an array      |
| Native      | Android: a reference of JNI, e.g. `jobject`, `jclass` or `jstring`. iOS: an `id`, or a value of Core Foundation, e.g. `CFDictionaryRef` | The class, as in Java or Objective-C hooks        |
| Objective-C | An object                                                                                                                               | Its class, a private subclass by its public class |
| Swift       | An instance of a class, also of an Objective-C class                                                                                    | Its runtime class, e.g. `Foundation.JSONEncoder`  |

- **Values without an identity** are decoded as without a `decoder`: Java primitives, strings and arrays of strings, Swift structs and enums, and Objective-C values that are held in the pointer itself, e.g. a short `NSString` or a small `NSNumber`.
- **JNI references:** a `jobject` has another address in each call, so only its `hashCode` tells that two calls got the same object. It is the one of the events of Java hooks.
- **Other native pointers,** e.g. `SSL *`: the hook isn't installed, and a warning says why. Such a pointer is already shown as its address, which is the same in every event.
- **`--minimal`** leaves the `hashCode` out, as it does for events.

[Output](./output.md#hashcode) says what a `hashCode` is in each kind of hook, and how long it identifies an object.

Examples: [Java](./examples/android/java/03_decoders/06_hash_code.yaml), [native](./examples/android/native/03_decoders/07_hash_code.yaml), [Objective-C](./examples/ios/objc/03_decoders/04_hash_code.yaml), [Swift](./examples/ios/swift/03_decoders/05_hash_code.yaml)

## Decoders for Return Types

Every built-in decoder and limit also works on a return value, see [Return Values](./hook-files.md#return-values), e.g. `returns: { decoder: base64 }`. `slice` doesn't, so a buffer that a native function returns can't get a length.
