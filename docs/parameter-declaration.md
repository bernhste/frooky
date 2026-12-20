# Parameter Declaration

`params` lists the parameters of a method or function, in order. In Java hooks, their types select the [overload](./java-hook-declaration.md#method-overloads). In native hooks, they tell frooky how to read the arguments, since a native function has no type information at runtime; only [common C functions](./native-hook-declaration.md#known-functions) need no `params`. In Swift hooks (iOS, beta), they select the overload as in Java hooks, each with its type as in Swift's documentation, see [Swift Parameters and Return Values](./swift-hook-declaration.md#parameters-and-return-values).

<!-- TOC -->

- [Forms](#forms)
- [Java Parameters](#java-parameters)
- [Native Parameters](#native-parameters)
  - [Optional Arguments](#optional-arguments)
- [What a Parameter Can Have](#what-a-parameter-can-have)

<!-- /TOC -->

## Forms

A parameter is a type, with an optional name and optional settings. The long form names each of them, the short form only lists the values in the same order:

| You declare      | Short form                   | Long form                                            |
| ---------------- | ---------------------------- | ---------------------------------------------------- |
| Only the type    | `int`                        | `{ type: int }`                                      |
| A name           | `[int, fd]`                  | `{ type: int, name: fd }`                            |
| Settings         | `[int, { decoder: fd }]`     | `{ type: int, settings: { decoder: fd } }`           |
| A name, settings | `[int, fd, { decoder: fd }]` | `{ type: int, name: fd, settings: { decoder: fd } }` |

Hooks and [return values](./return-type-declaration.md) are written the same way: `{…}` at the end of a short form is what the long form has in `settings`.

`params` is a list, so each parameter with a name or settings needs its own brackets: `params: [[int, fd]]` is one parameter, while `params: [int, fd]` is two, of the types `int` and `fd`. `returns` has only one value, so there it is `returns: [int, fd]`.

The name is optional, but name your parameters: events show it next to the value, and [`slice`](./decoders.md#slice-decode-only-the-part-with-the-data) refers to other parameters by it. A name is an identifier (letters, digits, `_` and `$`, not starting with a digit), e.g. `buf` or `out_len`; `$ret` is the return value and can't be a name. A name that a `slice` refers to must be unique within the hook.

A type must be written as the hook's platform writes types: frooky rejects a hook file with a C type in a Java hook or a Java type such as `java.lang.String` in a native hook.

YAML needs quotes around a type that contains `[]` (`"byte[]"`, `"char *const []"`). Quote pointer types as well (`"char *"`), as the examples do: a type that starts with `*` would otherwise be read as a YAML alias.

## Java Parameters

Java types are written as in Java, e.g. `byte[]`, `String` or `java.lang.String`, see [Java Types](./java-hook-declaration.md#java-types):

```yaml
javaClass: android.webkit.WebView
hooks:
  - method: $init
    params:
      - [android.content.Context, context]
  - method: $init
    params:
      - [android.content.Context, context]
      - [android.util.AttributeSet, attrs]
      - [int, defStyleAttr]
      - [boolean, privateBrowsing]
```

This hooks these two [constructors](https://developer.android.com/reference/kotlin/android/webkit/WebView#public-constructors):

```kotlin
WebView(context: Context)
WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int, privateBrowsing: Boolean)
```

frooky decodes a Java argument by its runtime class, not by the declared type, see [How frooky Picks a Java Decoder](./decoders-java.md#how-frooky-picks-a-java-decoder). Without `params`, every overload is hooked and its parameters are taken from reflection, without names.

## Native Parameters

Native types are written as in C. Parameters without a name can be mixed with named ones:

```yaml
module: libsqlite.so
hooks:
  - symbol: sqlite3_exec
    returns: int
    params:
      - "sqlite3 *"
      - ["const char *", sql]
      - ["void *", callback]
      - "void *"
      - ["char **", errmsg]
```

This hooks [`sqlite3_exec`](https://sqlite.org/c3ref/exec.html):

```c
int sqlite3_exec(
  sqlite3*,                                  /* An open database */
  const char *sql,                           /* SQL to be evaluated */
  int (*callback)(void*,int,char**,char**),  /* Callback function */
  void *,                                    /* 1st argument to callback */
  char **errmsg                              /* Error msg written here */
);
```

frooky doesn't know the type names of every library, e.g. `GLfloat`: [`types`](./decoders-native.md#own-type-names) at the top of the hook file says what they stand for.

Declare the parameters up to the last one you want to decode; the ones after it can be left out. How each type is decoded is described in [Decoders for Native Hooks](./decoders-native.md#how-frooky-picks-a-decoder).

### Optional Arguments

Some C functions take optional arguments, written as `...` in C, e.g. the `mode` of [`open`](https://www.man7.org/linux/man-pages/man2/open.2.html) or the values of `printf`:

```c
int open(const char *path, int flags, ... /* mode_t mode */);
```

You can declare them like the other parameters, but a function isn't told how many it got, so frooky can't know either. If the caller didn't pass one, the value shown is a leftover and means nothing. The other arguments tell which ones count: for `open`, `mode` only does if `flags` contains `O_CREAT` or `O_TMPFILE`, and for `printf`, the format says how many values there are.

> [!IMPORTANT]
> On iOS (beta), leave optional arguments out. iOS passes them in another place than the other arguments, where frooky doesn't look, so it shows a wrong value even if the caller passed them.

## What a Parameter Can Have

The settings of a parameter apply to it alone: how it is decoded (`decoder`), when (`direction`), which part of it (`slice`), and which of its values are recorded (`argFilter`). It can also have its own limits (`maxDepth`, `maxItems`, `maxLength`) instead of those of the hook:

```yaml
params:
  - [<type>, <name>, { direction: out, slice: { length: $ret }, decoder: hex, maxLength: 256 }]
```

See [Decoder Settings](./decoders.md#decoder-settings) for all of them, and [All Settings](./additional-features.md#all-settings) for where each setting can be set.
