# Decoders for Native Hooks

How frooky decodes the parameters and return values of C and C++ functions. [Decoders](./decoders.md) describes the settings and the decoders that all hooks share.

<!-- TOC -->

- [How frooky Picks a Decoder](#how-frooky-picks-a-decoder)
- [Own Type Names](#own-type-names)
- [Pointers and Arrays](#pointers-and-arrays)
- [UTF-16 Strings](#utf-16-strings)
- [File Descriptors](#file-descriptors)
- [Socket Addresses](#socket-addresses)
- [Constant Presets](#constant-presets)
- [errno](#errno)
- [Return Values](#return-values)

<!-- /TOC -->

## How frooky Picks a Decoder

A native value has no type at runtime, so frooky uses the type from the hook file, or the one of a [known function](./native-hook-declaration.md#known-functions). The first of these applies:

| Declared type                                                        | Decoded as                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Any, with a `decoder`                                                | By this decoder                                                                                         |
| A basic type, e.g. `int`, `size_t`, `bool` or `double`               | Its value. 64-bit integers, also `long` and `size_t`, are decimal text, as JSON numbers can't hold them |
| A pointer to UTF-16 code units, e.g. `const jchar *` or `char16_t *` | Text, see [UTF-16 Strings](#utf-16-strings)                                                             |
| A pointer to a basic type, e.g. `int *` or `char **`                 | What it points to, see [Pointers and Arrays](#pointers-and-arrays)                                      |
| Any other pointer, e.g. `SSL *`, `FILE *` or `jstring`               | Its address in hex                                                                                      |
| Any other name                                                       | The hook is skipped, see [Own Type Names](#own-type-names)                                              |

- `const` and `volatile` are ignored.
- A reference of JNI such as `jobject` has another address in each call. [`decoder: hashCode`](./decoders.md#hashcode-follow-an-object) shows the object it refers to, as do the events of Java hooks. On iOS it does so for an `id` and a value of Core Foundation.
- A plain `char` is a number from 0 to 255 on Android devices (arm64), and from -128 to 127 on iOS and in x86_64 emulators, as in C. `signed char` and `unsigned char` are the same everywhere.
- These POSIX names are known: `pid_t`, `uid_t`, `gid_t`, `id_t`, `key_t`, `socklen_t`, `nfds_t`, `useconds_t`, `ino_t`, `in_addr_t` and `in_port_t`. The last two are in network byte order, so port 443 is shown as `47873`.
- A struct passed by value can't be decoded. Leave out it and the parameters after it. On x86_64, a function that returns a struct of more than 16 bytes has a hidden first parameter: declare it as a `void *`.

## Own Type Names

Many libraries have their own names for basic types, e.g. `GLfloat` of OpenGL. `types` at the top of the hook file says what they stand for, like a `typedef` in C:

```yaml
types:
  GLfloat: float
  GLenum: unsigned int
  GLubyte: unsigned char

hookCollections:
  - module: libGLESv2.so
    hooks:
      - symbol: glClearColor
        params: [[GLfloat, red], [GLfloat, green], [GLfloat, blue], [GLfloat, alpha]]
      - symbol: glGetString
        params: [[GLenum, name]]
        returns: "const GLubyte *"
```

The event shows your name, and the value is decoded as the type it stands for: `{ "type": "GLfloat", "name": "red", "value": 0.5 }`.

- The type on the right is a basic type or a pointer. The name can have several words, e.g. `enum log_level: int`.
- It also applies to pointers: `const GLubyte *` is read like `const unsigned char *`.
- It applies to every native hook of the file.
- Use it for types whose size or sign depends on the platform, e.g. `mode_t`, `dev_t`, `nlink_t`, `clock_t`, `suseconds_t`, `sa_family_t` and `wchar_t`.
- On iOS, [Apple's enums](./decoders.md#ios-hooks-apples-enums) are known without it. A name in `types` wins.

frooky skips a hook with an unknown name and logs the name. It doesn't guess, as a wrong type can also make the parameters after it wrong: a `float` is passed in another register than an integer.

See [`06_own_type_names.yaml`](./examples/android/native/03_decoders/06_own_type_names.yaml).

## Pointers and Arrays

| Declared                                      | Decoded as                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `int *`                                       | One `int`                                                                                                                      |
| `char *`                                      | The text up to the `\0`                                                                                                        |
| `char **`                                     | The text of the first pointer                                                                                                  |
| `int *` with `slice: { length: n }`           | An array of `n` elements, e.g. `[3, 1, 4]`                                                                                     |
| `char **` with `slice: { length: n }`         | An array of `n` texts, e.g. `["alpha", "beta"]`                                                                                |
| `char **` with `decoder: nullTerminatedArray` | An array up to the NULL pointer                                                                                                |
| `void *`                                      | Its address. With a `slice`, the bytes of the buffer, see [`slice` of native decoders](./decoders.md#slice-of-native-decoders) |

NULL and memory that can't be read are `null`. `char *[]` is the same as `char **`. The `length` of byte pointers such as `void *` or `char *` is in bytes.

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: count_chars
    params:
      - ["const char **", strings, { slice: { length: count } }]
      - [int, count]
```

[`execve`](https://www.man7.org/linux/man-pages/man2/execve.2.html) passes arrays that end with a NULL pointer and have no count:

```yaml
module: libc.so
hooks:
  - symbol: execve
    params:
      - ["const char *", path]
      - ["char *const []", argv, { decoder: nullTerminatedArray }]
      - ["char *const []", envp, { decoder: nullTerminatedArray, maxItems: 20 }]
    returns: int
```

`argv` is decoded as e.g. `["ls", "-l", "/sdcard"]`. Without `nullTerminatedArray`, it would be only `"ls"`. Elements of a type that frooky doesn't know, e.g. of a `FILE **`, are shown as addresses.

See [`02_pointers_and_arrays.yaml`](./examples/android/native/03_decoders/02_pointers_and_arrays.yaml).

## UTF-16 Strings

A pointer to `char16_t`, `jchar`, `unichar`, `UniChar` or `UChar` is decoded as UTF-16 text. For other types, e.g. `uint16_t *` or `void *`, use `decoder: utf16`. UTF-16 is used e.g. by JNI (`GetStringChars`, `NewString`), Binder, ICU and the SQLite functions with `16` in their name.

Without a `length`, the text ends at a 0 code unit. JNI strings have no terminator, so they need a `length`:

```yaml
module: libreceiveString.so
hooks:
  - symbol: receive_utf16
    params:
      - ["const char16_t *", s, { slice: { length: len } }]
      - [int, len]
```

`length` counts what the pointer points to: code units for `char16_t *` or `uint16_t *`, bytes for `void *`, `char *` or `uint8_t *`, as in [`sqlite3_bind_text16`](https://sqlite.org/c3ref/bind_blob.html):

```yaml
module: libsqlite.so
hooks:
  - symbol: sqlite3_bind_text16
    params:
      - ["sqlite3_stmt *", stmt]
      - [int, index]
      - ["const void *", value, { decoder: utf16, slice: { length: n } }]
      - [int, n]
    returns: int
```

`maxLength` counts code units and never cuts a character that takes two of them, such as an emoji. `wchar_t` has 4 bytes on Android, so it isn't UTF-16.

See [`01_strings_and_buffers.yaml`](./examples/android/native/03_decoders/01_strings_and_buffers.yaml).

## File Descriptors

`decoder: fd` shows what an `int` file descriptor refers to. Sockets also have their family, type and addresses:

```json
{ "fd": 42, "path": "/data/user/0/org.example.app/files/token.txt" }
{ "fd": 57, "path": "socket:[123456]", "family": "AF_INET", "socketType": "SOCK_STREAM", "local": "10.0.2.16:41234", "peer": "142.250.74.78:443" }
```

- `local` and `peer` are `IP:port`, `[IPv6]:port` or the path of a Unix socket, which starts with `@` in Android's abstract namespace. They are `null` without an address, e.g. `peer` before `connect`.
- Other kinds only have a `path`, e.g. `pipe:[678]`.
- `path` is `null` for a negative or closed descriptor. Decode the one that `close` gets on entry, the default.

```yaml
module: libc.so
hooks:
  - symbol: read
    params:
      - [int, fd, { decoder: fd }]
      - ["void *", buf, { direction: out, slice: { length: $ret }, decoder: string }]
      - [size_t, count]
    returns: ssize_t
```

See [`03_file_descriptors.yaml`](./examples/android/native/03_decoders/03_file_descriptors.yaml).

## Socket Addresses

`decoder: sockaddr` decodes a `struct sockaddr *` to its address: `"142.250.74.78:443"`, `"[::1]:443"` or the path of a Unix socket. Another family is shown by its number. A `slice` is optional and can only have a `length`. Known functions such as `connect` use it without a declaration.

```yaml
module: libfoo.so
hooks:
  - symbol: open_connection
    params:
      - ["const struct sockaddr *", addr, { decoder: sockaddr, slice: { length: addrlen } }]
      - [socklen_t, addrlen]
```

## Constant Presets

These presets of [`constant` and `bitmask`](./decoders.md#constant-and-bitmask-decode-named-constants) have the constants of system calls built in:

| Decoder        | For                                       | Example                              |
| -------------- | ----------------------------------------- | ------------------------------------ |
| `openFlags`    | `flags` of `open`, `openat`               | `["O_WRONLY", "O_CREAT", "O_TRUNC"]` |
| `mmapProt`     | `prot` of `mmap`, `mprotect`              | `["PROT_READ", "PROT_EXEC"]`         |
| `mmapFlags`    | `flags` of `mmap`                         | `["MAP_PRIVATE", "MAP_ANONYMOUS"]`   |
| `dlopenFlags`  | `flags` of `dlopen`, `android_dlopen_ext` | `["RTLD_NOW", "RTLD_GLOBAL"]`        |
| `socketDomain` | `domain` of `socket` (one constant)       | `"AF_INET6"`                         |
| `socketType`   | `type` of `socket`                        | `["SOCK_STREAM", "SOCK_CLOEXEC"]`    |

The values are those of the platform and, on Android, of the app's architecture, as a few `O_*` flags differ between arm64 and x86_64. For iOS, see also [Apple's Enums](./decoders.md#ios-hooks-apples-enums).

```yaml
module: libc.so
hooks:
  - symbol: openat
    params:
      - [int, dirfd]
      - ["const char *", path]
      - [int, flags, { decoder: openFlags }]
      - [unsigned int, mode]
    returns: [int, { decoder: fd }]
```

See [`04_constants_and_bitmasks.yaml`](./examples/android/native/03_decoders/04_constants_and_bitmasks.yaml).

## errno

Many C functions return `-1` or `NULL` on an error and set `errno` to the reason. `errno: true` on the return value adds it:

```yaml
module: libreceiveString.so
hooks:
  - symbol: delete_cache
    params:
      - ["const char *", path]
    returns: [int, { errno: true }]
```

```json
"returnValue": { "type": "int", "value": -1, "errno": { "number": 2, "name": "ENOENT", "message": "No such file or directory" } }
```

- It is only added if the call failed, i.e. returned `-1`, `NULL` or `MAP_FAILED`. A `float` or `double` never has one.
- `name` is `null` for a number that frooky has no name for.
- It can be combined with a `decoder`, e.g. `returns: [int, { decoder: fd, errno: true }]`. [Known functions](./native-hook-declaration.md#known-functions) of libc have it without a declaration.
- Functions that return the error number, e.g. `pthread_create`, don't set `errno`. Name the numbers with `{ decoder: { constant: { OK: 0, EAGAIN: 11, EINVAL: 22 } } }`.

This lists the failed calls:

```bash
jq -c 'select(.returnValue.errno)' output.ndjson
```

See [`05_errno.yaml`](./examples/android/native/03_decoders/05_errno.yaml).

## Return Values

The settings of a return value follow its type, see [Return Values](./hook-files.md#return-values):

```yaml
module: libc.so
hooks:
  - symbol: getenv
    params:
      - ["char *", name]
    returns: ["char *", { maxLength: 5000 }]
```
