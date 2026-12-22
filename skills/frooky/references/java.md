# Java and Kotlin Hooks (Android)

A `javaClass` collection hooks methods of one class, or of every class that matches a pattern. frooky reads the parameter and return types by reflection, so a method name alone is a complete hook.

```yaml
hookCollections:
  # Docs: https://developer.android.com/reference/javax/crypto/Cipher
  - javaClass: javax.crypto.Cipher
    hooks:
      - getInstance # short form: every overload
      - [doFinal, { byteFormat: hex }] # short form with settings
      - method: init # long form: one overload
        params:
          - [int, opmode, { decoder: { constant: { fields: "*_MODE" } } }]
          - [java.security.Key, key]
        returns: { decoder: hex }
        settings:
          javaStackTrace: true
```

## Classes and Methods

- **Classes have their fully qualified name with dots**, e.g. `javax.crypto.Cipher`. `com/example/Foo` and `Lcom/example/Foo;` are rejected.
- **A nested class is written with `.`**, as in the API reference: `android.security.keystore.KeyGenParameterSpec.Builder`. Classes nested in one whose name starts with a lowercase letter (apps minified with R8, e.g. `a.b$c`), and anonymous classes (`MastgTest$1`), need the `$`.
- **A constructor is `$init`.**
- **An inherited method is found by its name too.** frooky then records only the calls on instances of the hooked class and its subclasses. The hook still runs for every call of the method in the process.
- **A class of a custom class loader** needs `classLoader: <fully qualified ClassLoader class>` next to `javaClass`.

## Overloads and Types

- **Without `params`, every overload is hooked.** With `params`, only the overload with exactly these types. For two overloads, write two hooks with the same `method`. `params: []` is the overload without parameters.
- **A Java hook declares no return type.** `returns` only takes settings, e.g. `returns: { decoder: string }`. Without `params`, it applies to every overload.
- **Types are written as in Java, without type arguments:** `int`, `java.lang.String`, `"byte[]"`, `"java.lang.String[]"`, `java.util.List`. Quote array types.
- **The package can be left out** (`String`, `List`), unless several overloads fit. `javaClass`, `classLoader` and the `class` of `constant` and `bitmask` always need it.
- **The syntax of Frida works too** (`"[B"`, `"[Ljava.lang.String;"`, `Outer$Inner`), but write Java style.

## Wildcards

| Pattern              | Matches                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `*` in `javaClass`   | One package segment or part of one, e.g. `org.owasp.*.HttpClient`. Never across a `.`       |
| `**` in `javaClass`  | Across package segments, e.g. `org.owasp.**.HttpClient`, also `org.owasp.HttpClient`        |
| `*` in a method name | Any characters, e.g. `get*` or `"*Final"`. Only methods the class declares, no constructors |

Quote a value that starts with `*`. A pattern hooks every overload of every matching method, which can be many: use it to explore, and name the methods in the final file.

## Values

- **A buffer the method fills** needs `direction: out`, e.g. the `output` of `Cipher.doFinal(byte[] output, int outputOffset)`. One that it changes in place needs `inout`.
- **A part of an array** (`byte[] b, int off, int len`) needs `{ slice: { offset: off, length: len } }`, with the names of the other parameters.
- **A number with names:** `constant` and `bitmask` read the `static final` fields of the hooked class, or of a `class`, filtered by the pattern `fields`:

  ```yaml
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { fields: "*_MODE" } } }]
          - [java.security.Key, key]

  - javaClass: android.security.keystore.KeyGenParameterSpec.Builder
    hooks:
      - method: $init
        params:
          - [java.lang.String, keystoreAlias]
          - [int, purposes, { decoder: { bitmask: { class: android.security.keystore.KeyProperties, fields: "PURPOSE_*" } } }]
  ```

  Prefer this over copying values from the documentation, and narrow `fields` when a class has several constants with the same value.

- **An object without a decoder**, e.g. a class of the app: `decoder: getters` shows it through its public `get*()` and `is*()` methods. This runs code of the app.
- **The same object in several events:** `decoder: hashCode` shows an object as its class with the `hashCode` of the events about it, e.g. to find which `Cipher` uses which key.

## Timing and Filters

- **Framework classes**, e.g. `javax.crypto.Cipher`, are hooked before a spawned app is resumed. **The app's own classes** are hooked at `targetReady`, just before its code runs. `installEarly` has no effect on Java hooks.
- **`callerFilter`** matches `<class>.<method>` anywhere on the Java stack, except the hooked method itself, e.g. `{ startsWith: org.owasp.mastestapp. }` for the app's own code, also if it calls the method through a library. It reads the Java stack on every call.
- **Stack traces:** only `javaStackTrace`.

## Blocked Methods

frooky skips these hooks with a warning, as they break the app:

| Method                                                                             | Hook instead                                  |
| ---------------------------------------------------------------------------------- | --------------------------------------------- |
| `java.lang.String.$init`                                                           | `newStringFrom*` of `java.lang.StringFactory` |
| `java.lang.Object.$init`, `java.lang.Object.getClass`                              |                                               |
| `java.lang.Class.forName(java.lang.String)`                                        | The overload with a `ClassLoader`             |
| `java.lang.System.loadLibrary`                                                     |                                               |
| `newUpdater` of the `Atomic*FieldUpdater` classes in `java.util.concurrent.atomic` |                                               |
| `dalvik.system.VMStack.getStackClass2`, `sun.reflect.Reflection.getCallerClass`    |                                               |

Avoid methods of widely used classes, e.g. of `String` or `HashMap`, or `hashCode` and `toString` of `java.lang.Object`: the app gets slow even if a filter drops most calls.

More: [Java Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/java-hook-declaration.md), [Decoders for Java Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders-java.md), [examples](https://github.com/frooky-org/frooky/tree/main/docs/examples/android/java).
