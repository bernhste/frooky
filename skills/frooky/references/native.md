# Native Hooks (Android, iOS)

A `module` collection hooks C and C++ functions of one native module. A native function has no type information at runtime, so frooky decodes the common C functions it knows, and otherwise only what `params` and `returns` declare.

```yaml
hookCollections:
  # Docs: https://man7.org/linux/man-pages/man2/open.2.html
  - module: libc.so
    settings:
      callerFilter: { equals: libapp.so }
    hooks:
      - open # short form: a known function, decoded without a declaration
      - [connect, { maxLength: 64 }] # short form with settings

  # Docs: https://docs.openssl.org/master/man3/SSL_CTX_use_certificate/
  - module: libssl.so
    hooks:
      - symbol: SSL_use_certificate_file # long form: your own declaration
        params:
          - ["SSL *", ssl]
          - ["const char *", file]
          - [int, type]
        returns: int
```

## Modules

- **`module` is the file name, never a path.**
  - Android: `libc.so`, `libssl.so`, `libcrypto.so`, or the app's own `lib<name>.so`.
  - iOS: a dylib such as `libcommonCrypto.dylib`, a framework binary such as `Security`, or the app's main binary, e.g. `MyApp`.
- **A `*` in `module` matches any characters**, e.g. `libssl*.so` or `libsystem_*.dylib`. A broad pattern such as `lib*.so` searches every matching module and takes time.
- **frooky only hooks a function that the module defines itself.** A hook on `malloc` in `libfoo.so` is skipped with a warning. To record the calls of a module, hook the function where it is defined, with a filter:

  ```yaml
  - module: libc.so
    settings:
      callerFilter: { equals: libfoo.so }
    hooks:
      - malloc
  ```

- **A module that loads later is hooked while it loads**, before its constructors and `JNI_OnLoad` run. Until then the hook is `waiting`.

## Known Functions

frooky knows the parameters and return values of common C functions: the C library (`open`, `read`, `connect`, ...), OpenSSL and BoringSSL (`SSL_`, `EVP_`), SQLite (`sqlite3_`), and on iOS CommonCrypto and the Security framework. [Known Functions](https://github.com/frooky-org/frooky/blob/main/docs/known-functions.md) lists them.

- **Use the short form for them.** Their arguments have names, buffers have their `slice`, and failed calls of the C library their `errno`.
- **Your declaration wins, and frooky fills in the rest.** To change one argument, e.g. with an `argFilter` or a `decoder`, declare the `params` up to it, and every later one you want to see: only declared parameters are decoded. Leave `returns` out, so that frooky still decodes the return value with `errno`.

  ```yaml
  - module: libc.so
    hooks:
      - symbol: unlink
        params:
          - ["const char *", path, { argFilter: { startsWith: /data/ } }]
  ```

- **OpenSSL and SQLite are known in every module**, as many apps ship their own copy. A stripped copy that is linked into an app's library has no symbols.
- **Wildcards work in a symbol**, e.g. `inet_*`. `params` and `returns` then apply to every matching function.

## Your Own Declaration

- **Write `params` and `returns` as C types**, and quote pointer types: `"const char *"`, `int`, `size_t`. Without them, only the call is recorded.
- **The last parameters can be left out.** A struct passed by value can't be decoded: leave it and the parameters after it out.
- **A pointer to a basic type is decoded as what it points to** (`"char *"` as text, `"int *"` as the `int`). Any other pointer, e.g. `"SSL *"`, is its address.
- **A type name frooky doesn't know**, e.g. `GLfloat`, `mode_t` or an enum, needs an entry in `types` at the top of the file. Otherwise frooky skips the hook with a warning. Look the name up in the headers, never guess: a wrong type can make the parameters after it wrong.

  ```yaml
  types:
    GLfloat: float
    GLenum: unsigned int

  hookCollections:
    - module: libGLESv2.so
      hooks:
        - symbol: glClearColor
          params: [[GLfloat, red], [GLfloat, green], [GLfloat, blue], [GLfloat, alpha]]
  ```

- **A buffer without a terminator needs its length:** `{ slice: { length: <name of the length parameter> } }`. For a buffer the function fills, add `direction: out`; its length can be the return value, `$ret`:

  ```yaml
  - module: libc.so
    hooks:
      - symbol: read
        params:
          - [int, fd]
          - ["void *", buf, { direction: out, slice: { length: $ret } }]
          - [size_t, count]
        returns: ssize_t
  ```

- **Native decoders:** `fd` (an `int` as its file or socket), `sockaddr`, `utf16`, `nullTerminatedArray`, and the presets `openFlags`, `mmapProt`, `mmapFlags`, `dlopenFlags`, `socketDomain` and `socketType`.
- **Why a call failed:** `errno: true` on the return value, e.g. `returns: [int, { decoder: fd, errno: true }]`.
- **On iOS**, a parameter declared as an enum of Apple's, e.g. `[SecPadding, padding]`, is shown by name. Leave the optional arguments (`...`) of a C function out there, as frooky shows a wrong value for them.

## Functions Without a Symbol

A function the module doesn't export is hooked by its offset from the module's base address:

```yaml
- module: libfoo.so
  hooks:
    - offset: 0x1a2b4
      params:
        - ["const char *", input]
        - [size_t, length]
      returns: int
```

- Take the function's address from the disassembler and subtract the image base it loaded the module at (IDA: `0x0`, Ghidra: `0x100000` for a `.so`; an iOS main binary: usually `0x100000000`).
- An offset only fits one build and one architecture of the module, and needs an exact `module` name.

## Timing and Filters

- **`callerFilter`** compares the name of the module that calls the function directly, e.g. `{ equals: libapp.so }` or, on iOS, `{ startsWith: MyApp }`. It needs no stack trace and is the cheapest way to drop calls.
  - It never sees Java callers: for a call that Java code causes, the caller is e.g. `libart.so`. Hook the Java API instead.
  - A libc function called from inside libc, e.g. `open` from `fopen`, has `libc.so` as its caller. Hook the function the app calls, and the fortified variants such as `__open_2`.
- **Stack traces:** `nativeStackTrace`, and on Android also `javaStackTrace`.
- **Android, spawned app:** native hooks are installed at `targetReady`. Most apps load their libraries after it, and frooky hooks them while they load. `installEarly: true` installs them at spawn, for code that runs before the app's own. Give frequent libc functions a `callerFilter` that names the app's modules then, not one with `not`.
- **iOS:** hooks are installed right away, and `installEarly` has no effect.

## Low-Level and Blocked Functions

Everything in the process calls `open`, `read`, `write`, `mmap`, `malloc`, `free` or `memcpy`, often on small stacks. For these functions:

1. Set a `callerFilter` to the app's own modules.
2. Leave stack traces and `installEarly` off.
3. Add an `argFilter`, e.g. `{ startsWith: /data/ }` on a path.

frooky skips hooks on `pthread_getspecific`, `pthread_setspecific` and, on Android, `dlopen` of `libdl.so` (hook `android_dlopen_ext` with care instead). With `--runtime v8`, also `memset` and `clock_gettime`.

More: [Native Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/native-hook-declaration.md), [Decoders for Native Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders-native.md), [Startup and Stability](https://github.com/frooky-org/frooky/blob/main/docs/startup-and-stability.md), examples for [Android](https://github.com/frooky-org/frooky/tree/main/docs/examples/android/native) and [iOS](https://github.com/frooky-org/frooky/tree/main/docs/examples/ios/native).
