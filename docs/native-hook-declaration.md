# Native Hook Declaration

A native hook collection hooks functions of one native module, e.g. a shared library such as `libssl.so`. `module` is the file name of the module, not its path, and a symbol is written without whitespace.

> [!NOTE]
> Native hooks also work on iOS (beta), where modules are e.g. `libsystem_c.dylib`, a framework binary such as `Security`, or the app's main binary. The examples below use Android's libraries. On iOS, `javaStackTrace` and `installEarly` have no effect, and of the checks that skip a stack trace in a call where walking the stack is unsafe (see [Native Hooks: Stack Traces](./under-the-hood/native.md#stack-traces)), only those for the signal stack and the end of the thread's stack are active: dyld's lock isn't watched, so be careful with `nativeStackTrace` on low-level functions.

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
- [Settings](#settings)

<!-- /TOC -->

## Structure

```yaml
module: <module name>
settings:                               # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <symbol>                            # short form
  - [<symbol>, { <settings> }]          # short form with settings
  - symbol: <symbol>                    # long form, or `offset: <offset>`
    params:                             # Optional
      - <parameter declaration>
    returns: <return type declaration>  # Optional
    settings:                           # Optional. Override the collection's settings for this hook
      <settings>
```

| Form                | Use it to                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Short               | Record the calls of a function, with the arguments and return value of a [known function](#known-functions)                                |
| Short with settings | The same, with its own `settings`                                                                                                          |
| Long                | Decode arguments (`params`) and the return value (`returns`), hook by [`offset`](#hooking-functions-without-a-symbol), or set own settings |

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

- **Your declaration wins, and frooky fills in the rest.** If a hook only declares `params`, frooky still decodes the return value and `errno`. If it only declares `returns`, frooky still decodes the arguments. With both, only your declaration counts, e.g. `params: []` and `returns: void` record just the calls.
- **Settings apply to the known values too**, e.g. `[SSL_write, { byteFormat: hex }]` shows the plaintext as hex. To change a single argument, e.g. with an `argFilter`, declare the `params` up to it:

  ```yaml
  module: libc.so
  hooks:
    - symbol: unlink
      params:
        - ["const char *", path, { argFilter: { startsWith: /data/ } }]
  ```

- **A call that never returns isn't recorded** if frooky decodes a return value, as with `returns` in general, e.g. an `execve` that succeeds. With `returns: void`, such a call is recorded when the function is entered.
- **Wildcards work too.** With `inet_*`, frooky decodes each function it knows and only records the calls of the others.
- **The list is a selection** of common functions, not the whole API of a library. Declare any other function.
- **The functions of OpenSSL and SQLite are known in every module**, as many apps ship their own copy. So the list only has names that clearly belong to them (`SSL_`, `EVP_`, `sqlite3_`). It has no `SHA256` or `RAND_bytes`, for example, as an app's own library can have a function of that name with other parameters.
- The function must be called by its exported symbol. A copy of OpenSSL that is stripped and linked into an app's library has none.

| Library                  | Modules                        | Functions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C library                | `libc.so`, `libsystem_*.dylib` | `open`, `openat`, `creat`, `close`, `read`, `pread`, `write`, `pwrite`, `lseek`, `access`, `faccessat`, `stat`, `lstat`, `fstat`, `readlink`, `readlinkat`, `realpath`, `unlink`, `unlinkat`, `remove`, `rename`, `renameat`, `link`, `symlink`, `mkdir`, `rmdir`, `chdir`, `chmod`, `fchmod`, `chown`, `truncate`, `ftruncate`, `dup`, `dup2`, `opendir`, `fopen`, `fdopen`, `freopen`, `fputs`, `popen`, `mkstemp`, `socket`, `connect`, `bind`, `listen`, `accept`, `shutdown`, `send`, `sendto`, `recv`, `recvfrom`, `getsockname`, `getpeername`, `getaddrinfo`, `gethostbyname`, `inet_pton`, `execve`, `execv`, `execvp`, `system`, `fork`, `kill`, `raise`, `getpid`, `getppid`, `getuid`, `getenv`, `setenv`, `unsetenv`, `mmap`, `munmap`, `mprotect`                                                          |
| C library of Android     | `libc.so`                      | `ptrace`, `prctl`, `syscall`, `memfd_create`, `__system_property_get`, `__system_property_set`, `__system_property_find`, `__open_2`, `__openat_2`, `__read_chk`, `__write_chk`, `__readlink_chk`, `__sendto_chk`, `__recvfrom_chk`, and the `*64` names, e.g. `open64`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| C library of iOS         | `libsystem_*.dylib`            | `ptrace`, `sysctl`, `sysctlbyname`, `posix_spawn`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Dynamic linker           | `libdl.so`, `libdyld.dylib`    | `dlsym`, `dlopen` (iOS), `android_dlopen_ext` (Android)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Log (Android)            | `liblog.so`                    | `__android_log_write`, `__android_log_buf_write`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| OpenSSL and BoringSSL    | Any module                     | `SSL_read`, `SSL_write`, `SSL_peek`, `SSL_connect`, `SSL_do_handshake`, `SSL_set_fd`, `SSL_set_verify`, `SSL_CTX_set_verify`, `SSL_get_verify_result`, `SSL_CTX_load_verify_locations`, `SSL_CTX_use_certificate_file`, `SSL_CTX_use_certificate_chain_file`, `SSL_CTX_use_PrivateKey_file`, `SSL_CTX_set_cipher_list`, `SSL_set_cipher_list`, `SSL_set1_host`, `SSL_get_servername`, `SSL_get_version`, `EVP_EncryptInit_ex`, `EVP_DecryptInit_ex`, `EVP_CipherInit_ex`, `EVP_EncryptUpdate`, `EVP_DecryptUpdate`, `EVP_CipherUpdate`, `EVP_EncryptFinal_ex`, `EVP_DecryptFinal_ex`, `EVP_DigestInit_ex`, `EVP_DigestUpdate`, `EVP_DigestFinal_ex`, `EVP_Digest`, `EVP_DigestSign`, `EVP_DigestVerify`, `EVP_PKEY_sign`, `EVP_PKEY_verify`, `EVP_PKEY_encrypt`, `EVP_PKEY_decrypt`, `EVP_PKEY_derive`, `EVP_PBE_scrypt` |
| SQLite                   | Any module                     | `sqlite3_open`, `sqlite3_open_v2`, `sqlite3_close`, `sqlite3_close_v2`, `sqlite3_exec`, `sqlite3_prepare_v2`, `sqlite3_prepare_v3`, `sqlite3_prepare16_v2`, `sqlite3_prepare16_v3`, `sqlite3_bind_text`, `sqlite3_bind_text16`, `sqlite3_bind_double`, `sqlite3_bind_int`, `sqlite3_bind_int64`, `sqlite3_bind_blob`, `sqlite3_step`, `sqlite3_column_text`, `sqlite3_column_text16`, `sqlite3_column_int`, `sqlite3_column_int64`, `sqlite3_column_double`                                                                                                                                                                                                                                                                                                                                                              |
| SQLCipher                | Any module                     | `sqlite3_key`, `sqlite3_key_v2`, `sqlite3_rekey`, `sqlite3_rekey_v2`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| CommonCrypto (iOS)       | `libcommonCrypto.dylib`        | `CCCrypt`, `CCCryptorCreate`, `CCCryptorCreateWithMode`, `CCCryptorUpdate`, `CCCryptorFinal`, `CCHmac`, `CCHmacInit`, `CCHmacUpdate`, `CC_MD5`, `CC_SHA1`, `CC_SHA256`, `CC_SHA384`, `CC_SHA512`, `CC_SHA256_Update`, `CCKeyDerivationPBKDF`, `CCRandomGenerateBytes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Security framework (iOS) | `Security`                     | `SecItemAdd`, `SecItemCopyMatching`, `SecItemUpdate`, `SecItemDelete`, `SecRandomCopyBytes`, `SecKeyCreateRandomKey`, `SecKeyCreateWithData`, `SecKeyCopyExternalRepresentation`, `SecKeyCreateSignature`, `SecKeyVerifySignature`, `SecKeyCreateEncryptedData`, `SecKeyCreateDecryptedData`, `SecTrustEvaluateWithError`, `SecTrustSetAnchorCertificates`, `SecCertificateCreateWithData`, `SecAccessControlCreateWithFlags`                                                                                                                                                                                                                                                                                                                                                                                            |

Some values are shown as addresses: structs, e.g. `buf` of `stat`, and buffers whose size the call doesn't tell, e.g. `key` and `iv` of `EVP_EncryptInit_ex` or `macOut` of `CCHmac`. [Optional arguments](./parameter-declaration.md#optional-arguments), such as `mode` of `open`, aren't recorded.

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
settings:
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
    params:
      - ["const char *", input]
      - [size_t, length]
    returns: int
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
    params:
      - ["const OSSL_CMP_CTX *", ctx]
      - ["X509_STORE *", trusted_store]
      - ["X509 *", cert]
    returns: int
```

This hooks this function of [OpenSSL](https://docs.openssl.org/master/man3/OSSL_CMP_validate_msg/):

```c
int OSSL_CMP_validate_cert_path(const OSSL_CMP_CTX *ctx,
                                X509_STORE *trusted_store,
                                X509 *cert);
```

How each type is decoded, e.g. `char *` as a string and `int *` as the `int` it points to, is described in [Decoders for Native Hooks](./decoders-native.md). If a library has its own names for basic types, e.g. `GLfloat`, say what they stand for with [`types`](./decoders-native.md#own-type-names). Buffers and output parameters need a [`slice` or a `direction`](./decoders.md#decoder-settings).

## Settings

`settings` can be set on the collection, for all its hooks, or on a hook, overriding the collection. See [Settings Precedence](./additional-features.md#settings-precedence), [Stack Traces](./additional-features.md#stack-traces), [Caller Filters](./additional-features.md#caller-filters), [Early Hooking](./additional-features.md#early-hooking) and [Decoders](./decoders.md).

```yaml
module: libssl.so
settings:
  nativeStackTrace: true
  maxStackFrames: 10
  callerFilter: { equals: libapp.so }
hooks:
  - SSL_write
```

> [!WARNING]
> Don't capture stack traces on high-frequency libc functions such as `open`, `read` or `malloc`. See [Dangerous Low-Level and High-Frequency Hooks](./additional-features.md#dangerous-low-level-and-high-frequency-hooks).
