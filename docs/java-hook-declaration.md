# Java Hook Declaration

A Java hook collection hooks methods of one Java class.

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
- [Class Wildcards](#class-wildcards)
- [Method Wildcards](#method-wildcards)
- [Method Overloads](#method-overloads)
- [Inherited Methods](#inherited-methods)
- [Class Loaders](#class-loaders)
  - [Classes of Custom Class Loaders](#classes-of-custom-class-loaders)
- [Hook and Decoder Settings](#hook-and-decoder-settings)
- [Java Types](#java-types)
  - [Nested Classes](#nested-classes)
  - [Frida Syntax](#frida-syntax)

<!-- /TOC -->

## Structure

```yaml
javaClass: <fully qualified class name>
classLoader: <fully qualified ClassLoader class name>   # Optional, see Classes of Custom Class Loaders
hookSettings:                       # Optional. Override the file's settings for this collection
  <hook settings>
decoderSettings:                    # Optional
  <decoder settings>
hooks:
  - <method name>                                     # short form
  - [<method name>, { <decoder settings> }]           # short form with settings
  - method: <method name>                             # expanded form
    overloads:                      # Optional. Default: all overloads
      - params:
          - <parameter declaration>
        returns: <decoder settings> # Optional
    hookSettings:                   # Optional. Override the collection's settings for this hook
      <hook settings>
    decoderSettings:                # Optional
      <decoder settings>
```

| Form                | Hooks                                                                       |
| ------------------- | --------------------------------------------------------------------------- |
| Short               | All overloads of the method                                                 |
| Short with settings | All overloads of the method, with its own `decoderSettings`                 |
| Expanded            | The overloads listed in `overloads` (all without it), with its own settings |

Java hooks declare no return type: frooky gets it by reflection. `returns` only takes decoder settings, see [Return Type Declaration](./return-type-declaration.md#java-return-types). Parameters are described in [Parameter Declaration](./parameter-declaration.md).

## Basic Usage

```yaml
javaClass: android.webkit.WebView
hooks:
  - $init
  - loadUrl
```

This hooks every overload of the `WebView` constructor and of `loadUrl`:

```kotlin
WebView(context: Context)
WebView(context: Context, attrs: AttributeSet?)
WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int)
WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int, privateBrowsing: Boolean)
WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int, defStyleRes: Int)
WebView.loadUrl(url: String)
WebView.loadUrl(url: String, additionalHttpHeaders: MutableMap<String!, String!>)
```

- `$init` is the constructor. Events and hook statistics name constructors `$init` too.
- A nested class is written with `.`, e.g. `android.security.keystore.KeyGenParameterSpec.Builder`, see [Nested Classes](#nested-classes).
- A class is written by its fully qualified name with dots. frooky rejects a hook file whose `javaClass` or `classLoader` is no such name, e.g. an empty one, `com/example/Foo` or the JVM descriptor `Lcom/example/Foo;`.

The short form with settings changes the decoder settings of one method:

```yaml
javaClass: javax.crypto.Cipher
hooks:
  - [doFinal, { decoder: string }]
```

This decodes the `byte[]` arguments and return values of every `doFinal` overload as text.

## Class Wildcards

A `*` in `javaClass` matches one package segment or part of one, e.g. `org.owasp.*.HttpClient` or `org.owasp.net.*Client`. It never matches across a `.`.
A `**` matches across package segments, e.g. `android.**` hooks all matching classes in `android` and its subpackages, and `org.owasp.**.HttpClient` matches any package depth including none (`org.owasp.HttpClient`).

- frooky hooks every matching class of the app and of its class loaders, also classes the app hasn't used yet.
- frooky also hooks the matching classes of every class loader the app creates later, while it is created. If no class matched before, the declaration waits until one does.
- A `.` in a pattern also matches the `$` of a [nested class](#nested-classes), e.g. `android.content.ClipData.*` matches `android.content.ClipData.Item`. Classes without a name in Java, e.g. the anonymous class `MastgTest$1`, need the `$`: `org.owasp.mastestapp.MastgTest$*`.
- Reading the class names of a large app takes up to about a second. For a class loader created later, frooky reads them while it is created, which delays it by up to about 0.1 seconds.

See [`06_class_wildcards.yaml`](./examples/android/java/01_basic_hooking/06_class_wildcards.yaml).

## Method Wildcards

A `*` or `**` in a method name matches any characters, also none. frooky hooks every overload of each matching method.

```yaml
javaClass: javax.crypto.Cipher
hooks:
  - get*          # getInstance, getIV, getParameters, ...
  - "*Final"      # doFinal
```

- A pattern only matches the methods the class declares itself, not inherited ones (e.g. `hashCode` of `java.lang.Object`) and not constructors. Hook those by name, see [Inherited Methods](#inherited-methods).
- YAML reads a value that starts with `*` as an alias, so quote it: `"*Final"`.
- With `overloads`, frooky hooks the listed overloads of each matching method that has them.
- Methods that frooky never hooks (e.g. `System.loadLibrary`, see [Blocked Functions](./additional-features.md#blocked-functions)) are skipped with a warning, also when a pattern matches them.
- Method and class wildcards can be combined, e.g. `javaClass: org.owasp.*.HttpClient` with `send*`.

See [`05_method_wildcards.yaml`](./examples/android/java/01_basic_hooking/05_method_wildcards.yaml).

## Method Overloads

To hook only some overloads, list their parameters under `overloads`:

```yaml
javaClass: android.content.Intent
hooks:
  - method: putExtra
    overloads:
      - params:
          - [java.lang.String, name]
          - [java.lang.String, value]
      - params:
          - [java.lang.String, name]
          - ["boolean[]", value]
```

This hooks only these two overloads:

```kotlin
Intent.putExtra(name: String!, value: String?): Intent
Intent.putExtra(name: String!, value: BooleanArray?): Intent
```

The parameter types must match the method's exactly, written as [Java types](#java-types) (`String` is enough for `java.lang.String`). An overload that doesn't exist is skipped with a warning.

## Inherited Methods

A method name also finds a method the class doesn't declare itself but inherits from a superclass:

```yaml
javaClass: org.owasp.mastestapp.Headers   # class Headers : LinkedHashMap<String, String>()
hooks:
  - put                                   # declared by java.util.HashMap
```

An inherited method exists once, in the class that declares it, so frooky hooks it there and records only the calls on instances of the hooked class and its subclasses. A `put` on any other `HashMap` isn't recorded.

- The event names the hooked class as `javaClass` and the class that declares the method as `declaringClass`, see [Output](./output.md#hook-java-events).
- frooky logs which class the method is inherited from. The [hook statistics](./additional-features.md#hook-statistics-s--s-key) list the hook under the hooked class, e.g. `org.owasp.mastestapp.Headers.put`, and count the calls on other objects as filtered.
- The hook still runs for every call of the method in the process, so a hook on a method of a widely used class, e.g. `hashCode` or `toString` of `java.lang.Object`, slows the app down even if few calls are recorded. `getClass` of `java.lang.Object` is [blocked](./additional-features.md#blocked-functions).
- A method the class overrides is its own: it is hooked in the class, and calls of the superclass's method on other objects never reach the hook.
- An inherited static method has no instance to tell its calls apart by, so frooky skips the hook with a warning that names the declaring class. Hook the method there.
- With `overloads`, list the overloads as the declaring class declares them, e.g. `put(java.lang.Object, java.lang.Object)`. An overload can come from another superclass than the method's other overloads, e.g. `read(byte[])` of `java.io.BufferedInputStream`, which `java.io.FilterInputStream` declares.
- Without `overloads`, frooky hooks the overloads of the nearest class that declares the method name, not the ones only a class further up has.
- To record the calls on every object, hook the declaring class itself, e.g. `javaClass: java.util.HashMap`.

See [`07_inherited_methods.yaml`](./examples/android/java/01_basic_hooking/07_inherited_methods.yaml).

## Class Loaders

frooky looks a class up in every class loader of the app, not only in the app's own:

- **Classes of the app and of Android** are found right away.
- **Classes in a class loader the app creates later**, such as a plugin, downloaded code loaded with `DexClassLoader`, or the WebView implementation, are hooked while that class loader is created, before any of its code runs.
- **A class that no class loader has yet** is reported as waiting once the app has started, and hooked as soon as a class loader has it. See [Java Hooks: Resolve the Class](./under-the-hood/java.md#resolve-the-class) in Under the Hood.

### Classes of Custom Class Loaders

frooky doesn't see the classes of a class loader that extends `ClassLoader` directly and defines classes itself, e.g. with `DexFile.loadClass()`. A class that exists in several class loaders is hooked in the first one frooky finds, usually the app's.

For both, name the class loader in `classLoader`. frooky then hooks the class only as instances of that class loader load it, before `loadClass()` returns it. With a [class wildcard](#class-wildcards), it hooks every matching class they load, each class once:

```yaml
javaClass: org.owasp.mastestapp.PluginGreeter
classLoader: org.owasp.mastestapp.PluginClassLoader
hooks:
  - greet
```

See [`04_custom_class_loaders.yaml`](./examples/android/java/01_basic_hooking/04_custom_class_loaders.yaml).

## Hook and Decoder Settings

`hookSettings` and `decoderSettings` can be set on the collection, for all its hooks, or on a hook in the expanded form, overriding the collection. `nativeStackTrace` and `early` don't apply to Java hooks and are ignored with a warning. See [Settings Precedence](./additional-features.md#settings-precedence), [Stack Traces](./additional-features.md#stack-traces), [Caller Filters](./additional-features.md#caller-filters) and [Decoders](./decoders.md).

```yaml
javaClass: android.database.sqlite.SQLiteDatabase
hookSettings:
  javaStackTrace: true
  maxStackFrames: 5
  callerFilter: { startsWith: org.owasp.mastestapp. }
hooks:
  - method: query
    overloads:
      - params:
          - [java.lang.String, table]
          - ["java.lang.String[]", columns]
```

## Java Types

Parameter types are written as in Java and the [Android API reference](https://developer.android.com/reference), with or without the package of a class:

| Java type                 | In the hook file                                   |
| ------------------------- | -------------------------------------------------- |
| `int`, `boolean`          | `int`, `boolean`                                   |
| `String`                  | `String` or `java.lang.String`                     |
| `byte[]`                  | `byte[]`                                           |
| `int[][]`                 | `int[][]`                                          |
| `String[]` or `String...` | `String[]` or `String...`                          |
| `ClipData.Item`           | `ClipData.Item` or `android.content.ClipData.Item` |
| `List<String>`            | `List` or `java.util.List`                         |

- Quote array types in YAML, e.g. `"byte[]"`.
- Leave out type arguments: `java.util.List<java.lang.String>` isn't supported.
- Without a package, a type fits any class of that name the method takes, also one of the app. If several overloads fit, e.g. `Date` for `java.util.Date` and `java.sql.Date`, frooky skips the overload with a warning that lists them. `javaClass`, `classLoader` and `decoderOptions.class` always need the package.
- Events show every type as in Java with its package, see [Java Types in Events](./output.md#java-types-in-events).

### Nested Classes

A nested class is written with `.` in `javaClass`, `classLoader`, `decoderOptions.class` and parameter types. Its name at runtime has a `$`, so frooky tries the name as written first, and then with `$` for the dots after capitalized names, from right to left:

1. `com.example.Main.Outer.Inner`
2. `com.example.Main.Outer$Inner`
3. `com.example.Main$Outer$Inner`

Classes nested in one whose name starts with a lowercase letter (as in apps minified with R8, e.g. `a.b$c`) need the `$`.

### Frida Syntax

frooky also accepts types and classes as Frida writes them, e.g. copied from a Frida script or an event: arrays as [JVM descriptors](https://docs.oracle.com/javase/specs/jvms/se21/html/jvms-4.html#jvms-4.3.2) with dots in class names, and nested classes with `$`. Both styles select the same classes and methods, and can be mixed.

| Java style                                    | Frida syntax                       |
| --------------------------------------------- | ---------------------------------- |
| `boolean[]`                                   | `[Z`                               |
| `byte[]`                                      | `[B`                               |
| `char[]`                                      | `[C`                               |
| `short[]`                                     | `[S`                               |
| `int[]`                                       | `[I`                               |
| `long[]`                                      | `[J`                               |
| `float[]`                                     | `[F`                               |
| `double[]`                                    | `[D`                               |
| `int[][]`                                     | `[[I`                              |
| `java.lang.String[]` or `java.lang.String...` | `[Ljava.lang.String;`              |
| `android.content.ClipData.Item`               | `android.content.ClipData$Item`    |
| `android.content.ClipData.Item[]`             | `[Landroid.content.ClipData$Item;` |

Quote a type that starts with `[` in YAML, e.g. `"[B"`. See [`08_frida_syntax.yaml`](./examples/android/java/01_basic_hooking/08_frida_syntax.yaml).
