# Return Type Declaration

`returns` declares how the return value of a hooked function or method is decoded. The return value is decoded once the call returns, and appears in the event as `returnValue`, see [Output](./output.md).

<!-- TOC -->

- [Native Return Types](#native-return-types)
- [Java Return Types](#java-return-types)

<!-- /TOC -->

## Native Return Types

A native hook only records the return value if it declares `returns`, as a C type or if frooky [knows the function](./native-hook-declaration.md#known-functions).

It has the same [forms](./parameter-declaration.md#forms) as a parameter:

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
    returns: int
    params:
      - ["EVP_MD_CTX *", ctx]
      - ["unsigned char *", md, { direction: out, slice: { length: s } }]
      - ["unsigned int *", s, { direction: out }]
```

This hooks [`EVP_DigestFinal_ex`](https://docs.openssl.org/3.0/man3/EVP_DigestInit/), which returns `1` on success and `0` on failure:

```c
int EVP_DigestFinal_ex(EVP_MD_CTX *ctx, unsigned char *md, unsigned int *s);
```

A parameter can use the return value as its length with `slice: { length: $ret }`, which needs `returns`, unless frooky [knows the function](./native-hook-declaration.md#known-functions). The return value itself takes a `decoder`, the limits `maxDepth`, `maxItems` and `maxLength`, and [`errno: true`](./decoders-native.md#errno) to add why a call failed; `direction`, `slice` and `argFilter` are only for parameters. See [Return Values](./decoders-native.md#return-values) for decoding options.

## Java Return Types

Java hooks get the return type by reflection, so `returns` declares no type, only the settings of the value: its `decoder` and the limits `maxDepth`, `maxItems` and `maxLength`:

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveBase64
    params:
      - [java.lang.String, encoded]
    returns: { decoder: base64 }
```

`returns: { settings: { decoder: base64 } }` is the long form. Objective-C and Swift hooks (iOS, beta) declare `returns` the same way, as frooky reads the type there too.

Without `params`, `returns` applies to every overload. Without `returns`, the return value is decoded by its type, with the settings of the hook. See [Return Values](./decoders-java.md#return-values) for more examples.
