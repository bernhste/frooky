# Known Functions

The C functions whose arguments and return values frooky decodes without a declaration. [Native Hook Declaration](./native-hook-declaration.md#known-functions) explains how to use them.

<!-- TOC -->

- [C library](#c-library)
- [C library of Android](#c-library-of-android)
- [C library of iOS](#c-library-of-ios)
- [Dynamic linker](#dynamic-linker)
- [Log (Android)](#log-android)
- [OpenSSL and BoringSSL](#openssl-and-boringssl)
- [SQLite](#sqlite)
- [SQLCipher](#sqlcipher)
- [CommonCrypto (iOS)](#commoncrypto-ios)
- [Security framework (iOS)](#security-framework-ios)
- [Not Decoded](#not-decoded)

<!-- /TOC -->

## C library

Module: `libc.so`, `libsystem_*.dylib`

`open`, `openat`, `creat`, `close`, `read`, `pread`, `write`, `pwrite`, `lseek`, `access`, `faccessat`, `stat`, `lstat`, `fstat`, `readlink`, `readlinkat`, `realpath`, `unlink`, `unlinkat`, `remove`, `rename`, `renameat`, `link`, `symlink`, `mkdir`, `rmdir`, `chdir`, `chmod`, `fchmod`, `chown`, `truncate`, `ftruncate`, `dup`, `dup2`, `opendir`, `fopen`, `fdopen`, `freopen`, `fputs`, `popen`, `mkstemp`, `socket`, `connect`, `bind`, `listen`, `accept`, `shutdown`, `send`, `sendto`, `recv`, `recvfrom`, `getsockname`, `getpeername`, `getaddrinfo`, `gethostbyname`, `inet_pton`, `execve`, `execv`, `execvp`, `system`, `fork`, `kill`, `raise`, `getpid`, `getppid`, `getuid`, `getenv`, `setenv`, `unsetenv`, `mmap`, `munmap`, `mprotect`

## C library of Android

Module: `libc.so`

`ptrace`, `prctl`, `syscall`, `memfd_create`, `__system_property_get`, `__system_property_set`, `__system_property_find`, `__open_2`, `__openat_2`, `__read_chk`, `__write_chk`, `__readlink_chk`, `__sendto_chk`, `__recvfrom_chk`, and the `*64` names, e.g. `open64`

## C library of iOS

Module: `libsystem_*.dylib`

`ptrace`, `sysctl`, `sysctlbyname`, `posix_spawn`

## Dynamic linker

Module: `libdl.so`, `libdyld.dylib`

`dlsym`, `dlopen` (iOS), `android_dlopen_ext` (Android)

## Log (Android)

Module: `liblog.so`

`__android_log_write`, `__android_log_buf_write`

## OpenSSL and BoringSSL

Module: any module

`SSL_read`, `SSL_write`, `SSL_peek`, `SSL_connect`, `SSL_do_handshake`, `SSL_set_fd`, `SSL_set_verify`, `SSL_CTX_set_verify`, `SSL_get_verify_result`, `SSL_CTX_load_verify_locations`, `SSL_CTX_use_certificate_file`, `SSL_CTX_use_certificate_chain_file`, `SSL_CTX_use_PrivateKey_file`, `SSL_CTX_set_cipher_list`, `SSL_set_cipher_list`, `SSL_set1_host`, `SSL_get_servername`, `SSL_get_version`, `EVP_EncryptInit_ex`, `EVP_DecryptInit_ex`, `EVP_CipherInit_ex`, `EVP_EncryptUpdate`, `EVP_DecryptUpdate`, `EVP_CipherUpdate`, `EVP_EncryptFinal_ex`, `EVP_DecryptFinal_ex`, `EVP_DigestInit_ex`, `EVP_DigestUpdate`, `EVP_DigestFinal_ex`, `EVP_Digest`, `EVP_DigestSign`, `EVP_DigestVerify`, `EVP_PKEY_sign`, `EVP_PKEY_verify`, `EVP_PKEY_encrypt`, `EVP_PKEY_decrypt`, `EVP_PKEY_derive`, `EVP_PBE_scrypt`

## SQLite

Module: any module

`sqlite3_open`, `sqlite3_open_v2`, `sqlite3_close`, `sqlite3_close_v2`, `sqlite3_exec`, `sqlite3_prepare_v2`, `sqlite3_prepare_v3`, `sqlite3_prepare16_v2`, `sqlite3_prepare16_v3`, `sqlite3_bind_text`, `sqlite3_bind_text16`, `sqlite3_bind_double`, `sqlite3_bind_int`, `sqlite3_bind_int64`, `sqlite3_bind_blob`, `sqlite3_step`, `sqlite3_column_text`, `sqlite3_column_text16`, `sqlite3_column_int`, `sqlite3_column_int64`, `sqlite3_column_double`

## SQLCipher

Module: any module

`sqlite3_key`, `sqlite3_key_v2`, `sqlite3_rekey`, `sqlite3_rekey_v2`

## CommonCrypto (iOS)

Module: `libcommonCrypto.dylib`

`CCCrypt`, `CCCryptorCreate`, `CCCryptorCreateWithMode`, `CCCryptorUpdate`, `CCCryptorFinal`, `CCHmac`, `CCHmacInit`, `CCHmacUpdate`, `CC_MD5`, `CC_SHA1`, `CC_SHA256`, `CC_SHA384`, `CC_SHA512`, `CC_SHA256_Update`, `CCKeyDerivationPBKDF`, `CCRandomGenerateBytes`

## Security framework (iOS)

Module: `Security`

`SecItemAdd`, `SecItemCopyMatching`, `SecItemUpdate`, `SecItemDelete`, `SecRandomCopyBytes`, `SecKeyCreateRandomKey`, `SecKeyCreateWithData`, `SecKeyCopyExternalRepresentation`, `SecKeyCreateSignature`, `SecKeyVerifySignature`, `SecKeyCreateEncryptedData`, `SecKeyCreateDecryptedData`, `SecTrustEvaluateWithError`, `SecTrustSetAnchorCertificates`, `SecCertificateCreateWithData`, `SecAccessControlCreateWithFlags`

## Not Decoded

Some values are shown as addresses: structs, e.g. `buf` of `stat`, and buffers whose size the call doesn't tell, e.g. `key` and `iv` of `EVP_EncryptInit_ex` or `macOut` of `CCHmac`. [Optional arguments](./hook-files.md#optional-arguments), such as `mode` of `open`, aren't recorded.

On iOS, Core Foundation values such as `CFDictionaryRef` are decoded like [Objective-C objects](./decoders-objc.md).

With `-vv`, frooky logs which hooks it decodes as a known function. How the list is made is described in [Under the Hood](./under-the-hood/native.md#known-functions).
