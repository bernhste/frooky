# Native Hook Declaration

A native hook collection hooks functions of one native module, e.g. a shared library such as `libssl.so`. `module` is the file name of the module, not its path, and a symbol is written without whitespace.

> [!NOTE]
> Native hooks also work on iOS (beta), where modules are e.g. `libsystem_c.dylib`, a framework binary such as `Security`, or the app's main binary. The examples below use Android's libraries. On iOS, `javaStackTrace` and `early` are ignored with a warning, and of the checks that skip a stack trace in a call where walking the stack is unsafe (see [Native Hooks: Stack Traces](./under-the-hood/native.md#stack-traces)), only those for the signal stack and the end of the thread's stack are active: dyld's lock isn't watched, so be careful with `nativeStackTrace` on low-level functions.

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
  - [Known Functions](#known-functions)
  - [Functions From Other Libraries](#functions-from-other-libraries)
- [Symbol Wildcards](#symbol-wildcards)
- [Module Wildcards](#module-wildcards)
- [Hooking Functions Without a Symbol](#hooking-functions-without-a-symbol)
  - [Finding the Offset](#finding-the-offset)
- [Decoding Arguments and Return Values](#decoding-arguments-and-return-values)
- [Hook and Decoder Settings](#hook-and-decoder-settings)

<!-- /TOC -->

## Structure

```yaml
module: <module name>
hookSettings:                       # Optional. Override the file's settings for this collection
  <hook settings>
decoderSettings:                    # Optional
  <decoder settings>
hooks:
  - <symbol>                                          # short form
  - [<symbol>, { <decoder settings> }]                # short form with settings
  - symbol: <symbol>                                  # expanded form, or `offset: <offset>`
    returns: <return type declaration>  # Optional
    params:                             # Optional
      - <parameter declaration>
    hookSettings:                       # Optional. Override the collection's settings for this hook
      <hook settings>
    decoderSettings:                    # Optional
      <decoder settings>
```

| Form                | Use it to                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Short               | Record the calls of a function, with the arguments and return value of a [known function](#known-functions)                                |
| Short with settings | The same, with its own `decoderSettings`                                                                                                   |
| Expanded            | Decode arguments (`params`) and the return value (`returns`), hook by [`offset`](#hooking-functions-without-a-symbol), or set own settings |

A native function has no type information at runtime, so frooky decodes the common C functions it [knows](#known-functions), and otherwise only what `params` and `returns` declare. See [Parameter Declaration](./parameter-declaration.md) and [Return Type Declaration](./return-type-declaration.md).

## Basic Usage

```yaml
module: libssl.so
hooks:
  - ENGINE_load_builtin_engines
  - ENGINE_cleanup
```

This hooks these two functions of [OpenSSL](https://docs.openssl.org/master/man3/ENGINE_add):

```c
void ENGINE_load_builtin_engines(void);
void ENGINE_cleanup(void);
```

### Known Functions

frooky knows the parameters and return values of common C functions, so a hook on one of them needs no declaration:

```yaml
module: libc.so
hooks:
  - open
  - connect
```

This records, for example:

| Call      | Arguments                                                           | Return value                                                           |
| --------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `open`    | `path: "/data/.../token.txt"`, `flags: ["O_RDONLY", "O_CLOEXEC"]`   | `"value": { "fd": 42, "path": "/data/.../token.txt" }`                 |
| `connect` | `fd: { "fd": 57, ... }`, `addr: "142.250.74.78:443"`, `addrlen: 16` | `"value": -1, "errno": { "number": 111, "name": "ECONNREFUSED", ... }` |

If a call of the C library fails, [`errno`](./decoders-native.md#errno) tells why.

- **Your declaration wins.** A hook with `params` or `returns` is decoded only as you declare it. To record just the calls of a known function, use `params: []`.
- **Decoder settings apply to the known values.** A `decoder` applies to the texts and buffers of the function only: `[SSL_write, { decoder: hex }]` shows the plaintext as hex and leaves the other arguments as they are. For a setting on a single value, e.g. an `argFilter` on `path`, declare the function.
- **Wildcards work too.** With `inet_*`, frooky decodes each function it knows and only records the calls of the others.
- The function must be called by its exported symbol. A copy of OpenSSL that is stripped and linked into an app's library has none.

| Library                  | Modules                        | Functions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C library                | `libc.so`, `libsystem_*.dylib` | `open`, `openat`, `creat`, `close`, `read`, `pread`, `write`, `pwrite`, `lseek`, `access`, `faccessat`, `stat`, `lstat`, `fstat`, `readlink`, `readlinkat`, `realpath`, `unlink`, `unlinkat`, `remove`, `rename`, `renameat`, `link`, `symlink`, `mkdir`, `rmdir`, `chdir`, `chmod`, `fchmod`, `chown`, `truncate`, `ftruncate`, `dup`, `dup2`, `opendir`, `fopen`, `fdopen`, `freopen`, `fputs`, `popen`, `mkstemp`, `socket`, `connect`, `bind`, `listen`, `accept`, `shutdown`, `send`, `sendto`, `recv`, `recvfrom`, `getsockname`, `getpeername`, `getaddrinfo`, `gethostbyname`, `inet_pton`, `execve`, `execv`, `execvp`, `system`, `fork`, `kill`, `raise`, `getpid`, `getppid`, `getuid`, `getenv`, `setenv`, `unsetenv`, `mmap`, `munmap`, `mprotect` |
| C library of Android     | `libc.so`                      | `ptrace`, `prctl`, `syscall`, `memfd_create`, `__system_property_get`, `__system_property_set`, `__system_property_find`, `__open_2`, `__openat_2`, `__read_chk`, `__write_chk`, `__readlink_chk`, `__sendto_chk`, `__recvfrom_chk`, and the `*64` names, e.g. `open64`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| C library of iOS         | `libsystem_*.dylib`            | `ptrace`, `sysctl`, `sysctlbyname`, `posix_spawn`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Dynamic linker           | `libdl.so`, `libdyld.dylib`    | `dlsym`, `dlopen` (iOS), `android_dlopen_ext` (Android)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Log (Android)            | `liblog.so`                    | `__android_log_write`, `__android_log_buf_write`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| OpenSSL and BoringSSL    | Any module                     | `SSL_read`, `SSL_write`, `SSL_peek`, `SSL_connect`, `SSL_do_handshake`, `SSL_set_fd`, `SSL_set_verify`, `SSL_CTX_set_verify`, `SSL_get_verify_result`, `SSL_CTX_load_verify_locations`, `SSL_CTX_use_certificate_file`, `SSL_CTX_use_PrivateKey_file`, `RAND_bytes`, `EVP_EncryptInit_ex`, `EVP_DecryptInit_ex`, `EVP_CipherInit_ex`, `EVP_EncryptUpdate`, `EVP_DecryptUpdate`, `EVP_CipherUpdate`, `EVP_EncryptFinal_ex`, `EVP_DecryptFinal_ex`, `EVP_DigestInit_ex`, `EVP_DigestUpdate`, `EVP_DigestFinal_ex`, `HMAC`, `MD5`, `SHA1`, `SHA256`, `SHA512`, `PKCS5_PBKDF2_HMAC`, `AES_cbc_encrypt`, `RSA_public_encrypt`, `RSA_private_decrypt`                                                                                                                 |
| SQLite                   | Any module                     | `sqlite3_open`, `sqlite3_open_v2`, `sqlite3_close`, `sqlite3_close_v2`, `sqlite3_exec`, `sqlite3_prepare_v2`, `sqlite3_prepare_v3`, `sqlite3_bind_int`, `sqlite3_bind_int64`, `sqlite3_bind_blob`, `sqlite3_step`, `sqlite3_column_text`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| CommonCrypto (iOS)       | `libcommonCrypto.dylib`        | `CCCrypt`, `CCCryptorCreate`, `CCCryptorCreateWithMode`, `CCCryptorUpdate`, `CCCryptorFinal`, `CCHmac`, `CCHmacInit`, `CCHmacUpdate`, `CC_MD5`, `CC_SHA1`, `CC_SHA256`, `CC_SHA384`, `CC_SHA512`, `CC_SHA256_Update`, `CCKeyDerivationPBKDF`, `CCRandomGenerateBytes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Security framework (iOS) | `Security`                     | `SecItemAdd`, `SecItemCopyMatching`, `SecItemUpdate`, `SecItemDelete`, `SecRandomCopyBytes`, `SecKeyCreateRandomKey`, `SecKeyCreateWithData`, `SecKeyCopyExternalRepresentation`, `SecKeyCreateSignature`, `SecKeyVerifySignature`, `SecKeyCreateEncryptedData`, `SecKeyCreateDecryptedData`, `SecTrustEvaluateWithError`, `SecTrustSetAnchorCertificates`, `SecCertificateCreateWithData`, `SecAccessControlCreateWithFlags`                                                                                                                                                                                                                                                                                                                                   |

Some values are shown as addresses: structs, e.g. `buf` of `stat`, and buffers whose size the call doesn't tell, e.g. `key` and `iv` of `EVP_EncryptInit_ex` or `macOut` of `CCHmac`. Optional arguments after the last declared one, such as `mode` of `open`, aren't recorded.

On iOS (beta), Core Foundation values such as `CFDictionaryRef` are decoded like [Objective-C objects](./decoders-objc.md). The iOS functions are not yet fully tested.

With `-vv`, frooky logs which hooks it decodes as a known function. How the list is made is described in [Under the Hood](./under-the-hood/native.md#known-functions).

### Functions From Other Libraries

frooky only hooks a function that the module defines itself. A function the module calls from a library it links, e.g. `malloc` from `libc.so`, isn't the module's: a hook on it would record the calls of the whole process. frooky skips such a hook with a warning that names the library that defines it:

```text
Skipping hook for 'malloc'. Module 'libfoo.so' doesn't define it but links it from 'libc.so': hook it there with 'module: libc.so', and with 'callerFilter: { equals: libfoo.so }' for its calls from 'libfoo.so' only.
```

To record the module's calls of such a function, hook it in the library that defines it, with a [caller filter](./additional-features.md#caller-filters) on the module:

```yaml
module: libc.so
hookSettings:
  callerFilter: { equals: libfoo.so }
hooks:
  - malloc
```

## Symbol Wildcards

A `*` or `**` in a symbol matches any characters, also none. frooky hooks every exported function of the module whose name matches.

```yaml
module: libc.so
hooks:
  - inet_*        # inet_addr, inet_aton, inet_ntop, inet_pton, ...
  - "*addrinfo"   # getaddrinfo, freeaddrinfo
```

- A pattern only matches exported functions, not exported variables. A symbol that names an exported variable is skipped with a warning.
- YAML reads a value that starts with `*` as an alias, so quote it: `"*addrinfo"`.
- `params` and `returns` apply to every matching function, so only use them for functions with the same signature.
- If several matching names belong to one function (e.g. `memcpy` and `memmove` in some libcs), frooky hooks it once, under the first name.
- Functions that frooky never hooks (e.g. `pthread_getspecific`, see [Blocked Functions](./additional-features.md#blocked-functions)) are skipped with a warning, also when a pattern matches them. A broad pattern on `libc.so` can still match functions the app calls very often, which slows it down.

See [`03_symbol_wildcards.yaml`](./examples/android/native/01_basic_hooking/03_symbol_wildcards.yaml).

## Module Wildcards

A `*` or `**` in `module` matches any characters, also none. frooky hooks each declared function in every matching module that exports it: in the modules loaded already, and in each matching module that loads later, while it loads.

```yaml
module: libssl*.so      # libssl.so, libssl3.so, libssl_static.so, ...
hooks:
  - SSL_write
  - SSL_read*           # also with a symbol wildcard
```

- The pattern matches the module's file name, not its path.
- A matching module that doesn't export the function is skipped without a warning. The hook waits until a matching module with the function loads.
- `offset` needs an exact module name: an offset only fits one build of one library.
- A broad pattern, e.g. `lib*.so`, reads the exports of every module it matches, which takes time at startup and whenever a matching module loads.
- The [hook statistics](./additional-features.md#hook-statistics-s--s-key) list each hooked function with its module.

See [`04_module_wildcards.yaml`](./examples/android/native/01_basic_hooking/04_module_wildcards.yaml).

## Hooking Functions Without a Symbol

A function the module doesn't export, e.g. one found by reverse engineering a stripped library, is hooked by `offset`: its offset from the module's base address. Every hook has exactly one of `symbol` or `offset`.

```yaml
module: libfoo.so
hooks:
  - offset: 0x1a2b4
    returns: int
    params:
      - ["const char *", input]
      - [size_t, length]
```

frooky hooks the function at `<base address of libfoo.so> + 0x1a2b4`. Write the offset as a YAML number (`0x1a2b4`), which must be a whole number that isn't negative, or as a string of `0x` and hex digits (`"0x000000000001A2B4"`, leading zeros allowed). Any other string is rejected, e.g. one without `0x`, because `"1234"` could be meant as hex or decimal, or one with `0X` or spaces. Don't write leading zeros in an unquoted number without `0x`: `0001234` is the decimal number 1234.

Events of these hooks contain `offset` instead of `symbol`, see [Output](./output.md#hook-native-events).

### Finding the Offset

Take the function's address from your disassembler and subtract the image base the disassembler loaded the module at:

| Disassembler | Default image base for a `.so` | Function shown at | `offset`  |
| ------------ | ------------------------------ | ----------------- | --------- |
| IDA          | `0x0`                          | `0x1a2b4`         | `0x1a2b4` |
| Ghidra       | `0x100000`                     | `0x11a2b4`        | `0x1a2b4` |

Ghidra shows the image base in _Window → Memory Map_, where you can also set it to `0` to copy addresses unchanged. Check the image base of other tools before copying addresses.

On iOS, an app's main binary is usually loaded at `0x100000000` by disassemblers, as its `__TEXT` segment says (`otool -l`): subtract that. The app's own Swift functions in a stripped app are hooked this way, with their arguments read as C values by the Swift calling convention, see [`docs/examples/ios/swift/08_stripped_apps/04_offsets.yaml`](./examples/ios/swift/08_stripped_apps/04_offsets.yaml).

- **Use the virtual address, not the file offset.** A hex editor shows positions in the file, which often differ from the virtual address of the code.
- **An offset only fits one build and one ABI of the module.** After an app update, or for the `arm64-v8a` and `x86_64` copies of a library, the offsets differ. frooky skips a hook whose offset is outside the module, in its file header (ELF on Android, Mach-O on iOS) or not in code, but can't detect an offset that points to the wrong code.

## Decoding Arguments and Return Values

For a function that frooky doesn't [know](#known-functions), or to decode a value differently, write `params` and `returns` as C types:

```yaml
module: libssl.so
hooks:
  - symbol: OSSL_CMP_validate_cert_path
    returns: int
    params:
      - ["const OSSL_CMP_CTX *", ctx]
      - ["X509_STORE *", trusted_store]
      - ["X509 *", cert]
```

This hooks this function of [OpenSSL](https://docs.openssl.org/master/man3/OSSL_CMP_validate_msg/):

```c
int OSSL_CMP_validate_cert_path(const OSSL_CMP_CTX *ctx,
                                X509_STORE *trusted_store,
                                X509 *cert);
```

How each type is decoded, e.g. `char *` as a string and `int *` as the `int` it points to, is described in [Decoders for Native Hooks](./decoders-native.md). Buffers and output parameters need [decoder settings](./decoders.md#decoder-settings) such as `slice` and `direction`.

## Hook and Decoder Settings

`hookSettings` and `decoderSettings` can be set on the collection, for all its hooks, or on a hook in the expanded form, overriding the collection. See [Settings Precedence](./additional-features.md#settings-precedence), [Stack Traces](./additional-features.md#stack-traces), [Caller Filters](./additional-features.md#caller-filters), [Early Hooking](./additional-features.md#early-hooking) and [Decoders](./decoders.md).

```yaml
module: libssl.so
hookSettings:
  nativeStackTrace: true
  maxStackFrames: 10
  callerFilter: { equals: libapp.so }
hooks:
  - SSL_write
```

> [!WARNING]
> Don't capture stack traces on high-frequency libc functions such as `open`, `read` or `malloc`. See [Dangerous Low-Level and High-Frequency Hooks](./additional-features.md#dangerous-low-level-and-high-frequency-hooks).
