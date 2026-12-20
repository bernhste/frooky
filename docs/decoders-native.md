# Decoders for Native Hooks

How frooky decodes the parameters and return values of native (C/C++) functions. The decoder settings, including `slice` and the limits of each native decoder, and the decoders shared with Java hooks (`string`, `base64`, `hex`, `constant`, `bitmask`) are described in [Decoders](./decoders.md).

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

A native value has no runtime type, so frooky decodes it by the type declared in the hook file, or the one frooky has for a [known function](./native-hook-declaration.md#known-functions). frooky uses the first of these that applies:

1. **The `decoder` of the parameter or return value.** A decoder you choose always wins.
2. **A fundamental type** passed by value, such as `int`, `unsigned long`, `size_t`, `bool` or `double`, is decoded as that type. 64-bit integers, including `long`, `size_t` and `ssize_t`, are decimal strings, since a JSON number can't hold every 64-bit value. A plain `char` is a number, from 0 to 255 on Android devices (arm64) and from -128 to 127 in the Android Emulator on x86_64 and on iOS, as in C. Write `signed char` or `unsigned char` for the same on all of them.
   frooky also knows the names of POSIX that are the same on Android and iOS: `pid_t`, `uid_t`, `gid_t`, `id_t`, `key_t`, `socklen_t`, `nfds_t`, `useconds_t`, `ino_t`, `in_addr_t` and `in_port_t`. The last two hold their value in network byte order, so port 443 is shown as `47873`.
3. **A pointer to a UTF-16 code unit**, such as `const jchar *` or `char16_t *`, is read as a UTF-16 string, see [UTF-16 Strings](#utf-16-strings).
4. **A pointer to a fundamental type**, such as `int *` or `char **`, is read from memory, see [Pointers and Arrays](#pointers-and-arrays).
5. **A pointer to any other type**, such as `SSL *` or `FILE *`, is shown as its address in hex. JNI's references, e.g. `jobject` and `jstring`, are pointers too.

frooky doesn't install a hook with any other type name until you say what it stands for, see [Own Type Names](#own-type-names).

`const` and `volatile` in a type are ignored.

## Own Type Names

Many libraries have their own names for basic C types, e.g. `GLfloat` of [OpenGL](https://registry.khronos.org/OpenGL-Refpages/es3.0/html/glClearColor.xhtml). frooky can't know them all, so `types` at the top of the hook file says what they stand for, like a `typedef` in C:

```yaml
types:
  GLfloat: float
  GLenum: unsigned int
  GLubyte: unsigned char

hookCollections:
  - module: libGLESv2.so
    hooks:
      - symbol: glClearColor
        params: [ [ GLfloat, red ], [ GLfloat, green ], [ GLfloat, blue ], [ GLfloat, alpha ] ]
      - symbol: glGetString
        params: [ [ GLenum, name ] ]
        returns: "const GLubyte *"
```

The event shows your name, and the value is decoded as the type it stands for:

```json
{ "type": "GLfloat", "name": "red", "value": 0.5 }
```

- It also works in pointers: `GLfloat *` is read like `float *`, and `const GLubyte *` like `const unsigned char *`, i.e. as a string.
- The type on the right must be one that frooky knows: a basic type or a pointer. The name can have several words, e.g. `enum log_level: int`.
- On iOS (beta), frooky knows Apple's enums, e.g. `SecAccessControlCreateFlags`, and shows their values by name, see [Apple's Enums](./decoders.md#ios-hooks-apples-enums). A name in `types` wins.
- `types` applies to every native hook of the file. The [known functions](./native-hook-declaration.md#known-functions) don't need it.
- Use it as well for names whose size or sign depends on the platform, e.g. `mode_t`, which has 32 bits on Android and 16 on iOS, or `dev_t`, `nlink_t`, `clock_t`, `suseconds_t`, `sa_family_t` and `wchar_t`.

Without an entry in `types`, frooky skips a hook with an unknown name and logs a warning that lists the missing names. It doesn't guess, because a wrong guess isn't visible: a `float` is passed in another register than an integer, so frooky would show a wrong number for it and for every parameter after it.

A struct passed by value can't be decoded. Leave it and the parameters after it out of `params`. A function that returns a struct of more than 16 bytes has a hidden first parameter on x86_64, which the Android Emulator uses on most computers: declare it there as a `void *` before the others.

See [`06_own_type_names.yaml`](examples/android/native/03_decoders/06_own_type_names.yaml).

## Pointers and Arrays

A pointer is read as its declared type: `int *` as one `int`, `char *` as a NUL-terminated string, `char **` by following both pointers to the string, and so on for every `*`. A NULL pointer on any level is `null`, as is memory that can't be read. A `void *` without a `slice` is shown as its address, since its contents are unknown.

With a `length` in its `slice`, a pointer is an array with that many elements: `int *` with a length of 3 is `[3, 1, 4]`, and `char **` with a length of 2 is `["alpha", "beta"]`. At most `maxItems` elements are decoded. For `void *`, `char *`, `unsigned char *`, `uint8_t *`, `int8_t *` and `jbyte *`, the length is in bytes instead, see [`slice` of native decoders](./decoders.md#slice-of-native-decoders).

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: count_chars
    params:
      - [ "const char **", strings, { slice: { length: count } } ]
      - [ int, count ]
```

An array parameter is a pointer, so `char *[]` is the same as `char **`. In YAML, quote a type that contains `[]` inside a `[ ... ]` list.

With `decoder: nullTerminatedArray`, a pointer to pointers is an array that ends at a NULL pointer, without a count. [`execve`](https://www.man7.org/linux/man-pages/man2/execve.2.html) passes `argv` and `envp` this way:

```yaml
module: libc.so
hooks:
  - symbol: execve
    params:
      - [ "const char *", path ]
      - [ "char *const []", argv, { decoder: nullTerminatedArray } ]
      - [ "char *const []", envp, { decoder: nullTerminatedArray, maxItems: 20 } ]
    returns: int
```

An array of strings has two kinds of terminators. Each string ends with a `\0` byte, and the array of pointers ends with a NULL pointer (8 zero bytes in a 64-bit app). For `char *const argv[] = {"ls", "-l", "/sdcard", NULL}`, the memory looks like this (with made-up addresses):

```text
argv ─► 0x7f00a000:  00 b0 00 00 7f 00 00 00   → 0x7f0000b000  argv[0]
        0x7f00a008:  10 b0 00 00 7f 00 00 00   → 0x7f0000b010  argv[1]
        0x7f00a010:  20 b0 00 00 7f 00 00 00   → 0x7f0000b020  argv[2]
        0x7f00a018:  00 00 00 00 00 00 00 00   → NULL, the end of the array

0x7f0000b000:  6c 73 00                  "ls\0"
0x7f0000b010:  2d 6c 00                  "-l\0"
0x7f0000b020:  2f 73 64 63 61 72 64 00   "/sdcard\0"
```

A string is always read up to its `\0`. `decoder: nullTerminatedArray` adds the outer loop: frooky reads one pointer after the other until it reaches the NULL pointer, and decodes each element as the type with one `*` less, here `char *`. So `argv` is decoded as `["ls", "-l", "/sdcard"]`. Without `nullTerminatedArray`, only the first pointer is followed (`"ls"`), and with `slice: { length: argc }` exactly `argc` elements are read.

For a pointee frooky doesn't know, e.g. `FILE **`, the elements are shown as addresses. On a single pointer such as `char *`, `nullTerminatedArray` has no effect: the string is read up to its `\0`, as without the decoder.

See [`02_pointers_and_arrays.yaml`](examples/android/native/03_decoders/02_pointers_and_arrays.yaml).

## UTF-16 Strings

Most native code on Android uses UTF-8, but some APIs pass UTF-16 strings:

- JNI: `GetStringChars` and `GetStringCritical` return a `const jchar *`, `NewString` takes one.
- Binder (`android::String16`) and ICU (`const UChar *`) on Android.
- SQLite: the functions with a `16` in their names, e.g. `sqlite3_prepare16_v2`, take a `const void *`. Android's Java database API uses them.

A pointer to `char16_t`, `jchar`, `unichar`, `UniChar` or `UChar` is decoded as a UTF-16 string. For other types, e.g. `uint16_t *` or `void *`, use `decoder: utf16`. Without a `length`, the string ends at a 0 code unit. JNI strings have no terminator, so they need the length, which JNI counts in code units. `receive_utf16` of the native target app gets a string like that:

```yaml
module: libreceiveString.so
hooks:
  - symbol: receive_utf16
    params:
      - [ "const char16_t *", s, { slice: { length: len } } ]
      - [ int, len ]
```

This decodes `s` as `"Grüezi"`, from its 6 code units.

`length` counts what the pointer points to: code units for `char16_t *` or `uint16_t *`, and bytes for `void *`, `char *` or `uint8_t *`. So it fits [`sqlite3_bind_text16`](https://sqlite.org/c3ref/bind_blob.html), which takes a `void *` and its length in bytes:

```yaml
module: libsqlite.so
hooks:
  - symbol: sqlite3_bind_text16
    params:
      - [ "sqlite3_stmt *", stmt ]
      - [ int, index ]
      - [ "const void *", value, { decoder: utf16, slice: { length: n } } ]
      - [ int, n ]
    returns: int
```

At most `maxLength` code units are decoded. A cut string ends with `...` and never ends with half of a character that takes two code units, such as an emoji. `wchar_t` isn't UTF-16 on Android, but 4 bytes per character, so `wchar_t *` isn't decoded as UTF-16.

See [`01_strings_and_buffers.yaml`](examples/android/native/03_decoders/01_strings_and_buffers.yaml).

## File Descriptors

With `decoder: fd`, an `int` file descriptor is decoded to what it refers to:

```json
{ "fd": 42, "path": "/data/user/0/org.example.app/files/token.txt" }
```

For a socket, frooky also reads its address family, socket type and addresses:

```json
{ "fd": 57, "path": "socket:[123456]", "family": "AF_INET", "socketType": "SOCK_STREAM", "local": "10.0.2.16:41234", "peer": "142.250.74.78:443" }
```

- `local` and `peer` are `IP:port` (`[IPv6]:port` for IPv6) or, for `AF_UNIX`, a path. On Android, a name in the abstract namespace starts with `@`. They are `null` if the socket has no address, e.g. `peer` before `connect`.
- Pipes and other kinds of fds only have a `path`, e.g. `pipe:[678]` or `anon_inode:[eventfd]`.
- The `path` is read from `/proc/self/fd`.
- A negative fd, e.g. `-1` when `open` fails, and an fd that isn't open have `path: null`. For an fd that `close` closes, decode it at the call (the default), not with `direction: out`.

The decoder only reads the state of the fd. It works on the return value too, e.g. `returns: [int, { decoder: fd, errno: true }]` for `open` and `socket`, which also records [why the call failed](#errno).

```yaml
module: libc.so
hooks:
  - symbol: read
    params:
      - [ int, fd, { decoder: fd } ]
      - [ "void *", buf, { direction: out, slice: { length: $ret }, decoder: string } ]
      - [ size_t, count ]
    returns: ssize_t
```

See [`03_file_descriptors.yaml`](examples/android/native/03_decoders/03_file_descriptors.yaml).

## Socket Addresses

With `decoder: sockaddr`, a pointer to a `struct sockaddr` is decoded to the address it holds, in the format of `local` and `peer` of a [file descriptor](#file-descriptors): `"142.250.74.78:443"`, `"[::1]:443"` or the path of a Unix socket. An address of another family is shown as the number of its family. `slice` is optional and can only have a `length`.

The functions of libc that take such an address use it without a declaration, e.g. `connect`, `bind` and `sendto`. For your own:

```yaml
module: libfoo.so
hooks:
  - symbol: open_connection
    params:
      - [ "const struct sockaddr *", addr, { decoder: sockaddr, slice: { length: addrlen } } ]
      - [ socklen_t, addrlen ]
```

## Constant Presets

`decoder: constant` and `decoder: bitmask` decode an integer to the names of its constants, see [`constant` and `bitmask`](./decoders.md#constant-and-bitmask-decode-named-constants). For the flags and constants of system calls, frooky has presets. They have the constants built in:

| Decoder        | For                                       | Example                              |
| -------------- | ----------------------------------------- | ------------------------------------ |
| `openFlags`    | `flags` of `open`, `openat`               | `["O_WRONLY", "O_CREAT", "O_TRUNC"]` |
| `mmapProt`     | `prot` of `mmap`, `mprotect`              | `["PROT_READ", "PROT_EXEC"]`         |
| `mmapFlags`    | `flags` of `mmap`                         | `["MAP_PRIVATE", "MAP_ANONYMOUS"]`   |
| `dlopenFlags`  | `flags` of `dlopen`, `android_dlopen_ext` | `["RTLD_NOW", "RTLD_GLOBAL"]`        |
| `socketDomain` | `domain` of `socket` (one constant)       | `"AF_INET6"`                         |
| `socketType`   | `type` of `socket`                        | `["SOCK_STREAM", "SOCK_CLOEXEC"]`    |

On iOS (beta), a value declared as an enum of Apple's needs no decoder, and for a plain integer, `enum` names one, e.g. `{ constant: { enum: LAPolicy } }`, see [Apple's Enums](./decoders.md#ios-hooks-apples-enums).

The values are those of the platform: of the Linux kernel and Bionic on Android, of Darwin on iOS (beta). On Android, a few `O_*` flags differ between arm64 and x86_64, e.g. `O_DIRECTORY`, and frooky uses the ones of the app's architecture.

```yaml
module: libc.so
hooks:
  - symbol: openat
    params:
      - [ int, dirfd ]
      - [ "const char *", path ]
      - [ int, flags, { decoder: openFlags } ]
      - [ unsigned int, mode ]
    returns: [ int, { decoder: fd } ]
```

See [`04_constants_and_bitmasks.yaml`](examples/android/native/03_decoders/04_constants_and_bitmasks.yaml).

## errno

Many C functions report an error by returning `-1` (or `NULL`) and set `errno` to its reason. With `errno: true` on the return value, frooky adds the `errno` of a failed call to `returnValue`, next to the value:

```json
"returnValue": { "type": "int", "value": -1, "errno": { "number": 2, "name": "ENOENT", "message": "No such file or directory" } }
```

```yaml
module: libreceiveString.so
hooks:
  - symbol: delete_cache
    params:
      - [ "const char *", path ]
    returns: [ int, { errno: true } ]
```

`errno` isn't a decoder, so it works together with any of them, e.g. `returns: [ int, { decoder: fd, errno: true } ]` for a function that opens a file.

- An error is `-1`, read with the size of the return type (32 bits for `int`, 64 bits for `ssize_t` or `long`), or `NULL` or `MAP_FAILED` (`(void *) -1`) for a pointer. For other return values, `errno` is left out, since a function only sets `errno` on an error. With `--keep-empty-fields`, it's `null`.
- `name` is the name of the constant, `null` for a number frooky has no name for. `message` comes from `strerror` of the C library.
- frooky reads `errno` right when the function returns, before anything else can change it.
- Functions that return the error number themselves, such as `pthread_create`, don't use `errno`. Name the numbers with a map for them, e.g. `returns: [ int, { decoder: { constant: { OK: 0, EAGAIN: 11, EINVAL: 22 } } } ]`.
- A function that returns a `float` or `double` doesn't report an error with `-1`, so it never has an `errno`.

`errno` can only be set in the `returns` of a native hook. The [known functions](./native-hook-declaration.md#known-functions) of libc that set `errno` have it without a declaration.

To list the calls that failed:

```bash
jq -c 'select(.returnValue.errno)' output.json
```

See [`05_errno.yaml`](examples/android/native/03_decoders/05_errno.yaml).

## Return Values

Add settings to the type to set how the return value is decoded, in any of its [forms](./return-type-declaration.md#native-return-types):

```yaml
module: libc.so
hooks:
  - symbol: getenv
    params:
      - [ "char *", name ]
    returns: [ "char *", { maxLength: 5000 } ]
```

This example hooks [`getenv`](https://www.man7.org/linux/man-pages/man3/getenv.3.html) and decodes up to 5000 characters of the returned value, instead of the default 1000.
