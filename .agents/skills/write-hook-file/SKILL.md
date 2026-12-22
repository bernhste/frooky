---
name: write-hook-file
description: Use when writing, reviewing, or fixing a frooky hook file (YAML), e.g. "hook KeyStore usage", "trace calls to Cipher", "capture what the app sends to SharedPreferences", "hook SSL_write in libssl". Covers Java/Kotlin method hooks and native function hooks on Android, parameter/return declarations, decoders, filters, and validating the result.
---

# Writing a frooky hook file

## Workflow

1. **Find the real signatures.** Look up the exact class or module and the method or symbol signatures in upstream docs (developer.android.com, man pages, OpenSSL docs). Don't guess overloads or parameter types. A wrong overload matches nothing.
2. **Start minimal.** The short form (`- methodName`) hooks all overloads and resolves parameter types by reflection, so it is usually enough for Java. Only declare `params` when you need names, a `decoder` for one parameter, or a single overload.
3. **Add context.** Name parameters, pick decoders, set `direction` for output buffers, and add filters to cut noise.
4. **Validate** (see below), then run: `frooky -U -f <package> -e hooks.yaml`.

Reference docs: `docs/java-hook-declaration.md`, `docs/native-hook-declaration.md`, `docs/hook-files.md` (structure, parameters, return values, settings), `docs/filters-and-stack-traces.md`, `docs/decoders.md`, `docs/decoders-java.md`, `docs/decoders-native.md`, `docs/startup-and-stability.md`. Worked examples, one folder per topic: `docs/examples/android/java/` (Java) and `docs/examples/android/native/` (native), see `docs/examples/README.md`.

## Skeleton

```yaml
metadata:                       # optional
  name: Keystore key generation
  platform: Android
  description: Captures KeyGenParameterSpec used to create keys
  category: CRYPTO
  author: <author>
  version: 1

settings: { maxStackFrames: 5 }     # optional, applies to every hook collection

hookCollections:
  # Docs: <link to the upstream API>
  - javaClass: java.security.KeyPairGenerator
    hooks:
      - initialize

  - module: libssl.so
    hooks:
      - symbol: SSL_write
        params:
          - ["SSL *", ssl]
          - ["const void *", buf, { slice: { length: num } }]
          - [int, num]
        returns: int
```

## Rules that are easy to get wrong

**Java (`javaClass`)**

- Use fully qualified names. Write nested classes as in the API reference: `android.security.keystore.KeyGenParameterSpec.Builder`. Classes nested in lowercase (R8) ones and internal classes (`android.app.SharedPreferencesImpl$EditorImpl`) take the runtime name with `$`.
- Constructors are `$init`.
- Java hooks declare **no return type**; it comes from reflection. `returns` only takes how the return value is decoded, e.g. `returns: { decoder: string }`; without `params`, it applies to every overload.
- Types as in Java, without type arguments: `int`, `java.lang.String`, `"byte[]"`, `"java.lang.String[]"`, `java.util.List`. The package can be left out (`String`, `List`) unless several overloads fit. Quote array types. frooky also accepts the syntax of Frida (`"[B"`, `"[Ljava.lang.String;"`, `Outer$Inner`), but write Java style.
- Overloads: without `params`, every overload is hooked. `params` matches one exact signature; for two overloads, write two hooks with the same `method`. `params: []` is the overload without parameters.

**Native (`module`)**

- `module` is the library file name (`libc.so`, `libssl.so`, `libcrypto.so`, or the app's own `lib<name>.so`), never a path.
- Common C functions (libc, OpenSSL/BoringSSL, SQLite, on iOS CommonCrypto and Security; list in `docs/known-functions.md`) are decoded without a declaration: use the short form, e.g. `- connect` or `- [SSL_write, { byteFormat: hex }]`, unless a single argument needs its own `decoder` or `argFilter`. Then declare the `params` up to it: frooky still decodes the return value and `errno`.
- For other functions, declare `returns` and `params` with C types (`"const char *"`, `int`, `size_t`) if you want decoded values. Without them, only the call is recorded. Quote pointer types.
- A type name frooky doesn't know (not a basic C type or a pointer, e.g. `GLfloat`, `mode_t`, an enum) needs an entry in `types` at the top of the file, e.g. `types: { GLfloat: float, GLenum: unsigned int }`, else frooky skips the hook with a warning. Look the name up in the library's headers or docs, never guess. A struct passed by value can't be decoded: leave it and the parameters after it out.
- Non-terminated buffers need their length: `{ slice: { length: <name of the length param> } }`. A Java method that uses a slice of an array (`byte[] b, int off, int len`) needs `{ slice: { offset: off, length: len } }`. `slice` only works on arrays, buffers and pointers, see the "`slice` of ... Decoders" tables in `docs/decoders.md`; on anything else frooky skips the hook. To only shorten the output, use `maxLength` or `maxItems`.

**Parameter forms** (both platforms): `type` · `[type, name]` · `[type, {…}]` · `[type, name, {…}]` · long form `{ type: ..., name: ..., settings: {…} }`. A native `returns` has the same forms; the `returns` of the other kinds is only `{…}`, as they need no type. Hook forms: `- name` · `- [name, {…}]` · long form `{ symbol: ..., params: [...], returns: ..., settings: {…} }`. `{…}` in a short form is always the settings.

**The closest settings win.** `settings` can be set on the file, a hook collection, a hook, and a parameter or return value; lower levels override higher ones. Not every setting works everywhere, see the table "All Settings" in `docs/hook-files.md`.

Settings for decoding (those for recording calls are below):

- `maxDepth` (default 10), `maxItems` (elements of a list or map, default 100), `maxLength` (characters of text and bytes of buffers, default 1000). These three can also be set on a single param or return value.
- `byteFormat: auto | hex | string`: how all byte buffers are shown. Not on a single value: use its `decoder`, which wins over `byteFormat`.

On a single param or return value:

- `decoder: <name>`, which must be one of the registered names. Both: `string`, `base64`, `hex`, `constant`, `bitmask`, and `hashCode` for an object (its class, with the `hashCode` of the events about it; in native hooks only a JNI reference such as `jobject`). Java only: `getters`. Native only: `utf16`, `sockaddr`, `fd`, `nullTerminatedArray`, and the presets `openFlags`, `mmapProt`, `mmapFlags`, `dlopenFlags`, `socketDomain`, `socketType`. `constant` and `bitmask` take their names with them: `{ decoder: { constant: { NAME: value } } }`. In Java hooks, they read the `static final` fields of the hooked class instead, or of a `class`, filtered by the pattern `fields` (`*` matches any characters), e.g. `{ decoder: { constant: { fields: "*_MODE" } } }` on `Cipher.init` or `{ decoder: { bitmask: { class: android.security.keystore.KeyProperties, fields: "PURPOSE_*" } } }`; prefer this over copying values from the docs, and narrow `fields` when a class has several constants with the same value. The names are the types `JavaDecoderName` and `NativeDecoderName` in `frooky/agent/src/shared/frookySettings.ts`. The schema and host validator check them per platform. Use `string` to show `byte[]` as text, and `hex` to show bytes or a number as hex.
- Param only: `direction: in | out | inout` (use `out` or `inout` for buffers the callee fills, e.g. `Cipher.doFinal(byte[] output, ...)`, `RAND_bytes`), `slice: { offset, length }`, and `argFilter` (one condition on the decoded value: `{ equals: 7 }`, `{ min: 1, max: 1024 }` with either left out, `{ startsWith: button_ }`, `{ contains: token }` or `{ matches: "^(GET|POST)$" }`, or the opposite with `{ not: { equals: 7 } }`; quote whole numbers beyond 2^53; see `docs/filters-and-stack-traces.md`).
- Return value of a native hook only: `errno: true`, which adds why a call failed (returned `-1` or `NULL`) as `returnValue.errno`, next to the value, e.g. `returns: [int, { decoder: fd, errno: true }]`.

frooky validates hook files on the host before connecting to the device, rejecting unknown properties and invalid values.

**Settings for recording calls:** `nativeStackTrace`/`javaStackTrace` (off by default), `maxStackFrames` (default 5) and `callerFilter` (one condition with the syntax of `argFilter`: `equals`, `startsWith`, `contains`, `matches`, or `not` with one of these; a call is kept only if its caller matches). On Java hooks, `callerFilter` matches `<class>.<method>` anywhere on the Java stack except the hooked method itself, e.g. `{ startsWith: org.owasp. }` for the app's own code; it walks the Java stack on every call. On native hooks, it matches only the module name of the direct caller, e.g. `{ equals: libapp.so }`, and is cheap; it never matches Java frames, and a libc function called from inside libc (e.g. `open` from `fopen`) has `libc.so` as its caller. It needs no stack trace. `installEarly: true` installs native hooks before `targetReady` in a spawned app, to record library constructors and `JNI_OnLoad`; give high-frequency libc functions a `callerFilter` then (see "Early Hooking" in `docs/startup-and-stability.md`).

## Validate

From the repo root:

```bash
uv run python -c "import sys; from pathlib import Path; from frooky.runner.config import load_hook_configs; load_hook_configs([Path(p) for p in sys.argv[1:]]); print('valid')" hooks.yaml
```

This validates the files against `frooky/frooky-config.schema.json` with the same check frooky runs before connecting to a device; an invalid file raises an error that names the file and the problem. Validation catches schema errors, unknown properties, and wrong platform types/decoders, while wrong class or method names that don't exist in the target app show up at runtime as `(N waiting)` (class or module not loaded) or `(N not found)` (method or symbol not found) in the status bar, per-file `not found` counts, agent warnings, and debug logs (`frooky -vv`).

## Review checklist

- [ ] Every class/method or module/symbol has a `# Docs:` link and matches upstream exactly.
- [ ] Output buffers use `direction: out` or `inout`; native buffers without a terminator and parts of Java arrays have a `slice`.
- [ ] `decoder:` names come from the registered list.
- [ ] Hot methods (e.g. `String` methods, `HashMap.put`) are filtered or avoided; hooking them can make the app crawl.
- [ ] No blocked function or method (e.g. `String.$init`, `Class.forName(String)`, `dlopen`): frooky skips them, see the Danger Zone sections of `docs/under-the-hood/native.md` and `docs/under-the-hood/java.md`.
- [ ] The file validates.
