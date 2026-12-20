# Design Goals

What frooky is intended to be, and how it should get there. New features are decided by these goals.

<!-- TOC -->

- [Goals](#goals)
  - [Structured Input and Output](#structured-input-and-output)
  - [Readable Hook Files](#readable-hook-files)
  - [Reusable Hook Files](#reusable-hook-files)
  - [Simple Hooks for People, Detailed Hooks for Tools](#simple-hooks-for-people-detailed-hooks-for-tools)
  - [Use the Standards of the Platform](#use-the-standards-of-the-platform)
  - [Handle the Details of Hooking at Runtime](#handle-the-details-of-hooking-at-runtime)
  - [Tested on the Supported Platforms](#tested-on-the-supported-platforms)
  - [Extensible](#extensible)
- [Non-Goals](#non-goals)

<!-- /TOC -->

## Goals

### Structured Input and Output

This is the main goal. The input is a declaration of what to record, the output is data that other tools can process.

```text
hook file (YAML)  ──►  frooky  ──►  events (JSON)
```

How:

- Hook files follow a [JSON schema](./schema/frooky-config.schema.json), and are checked before frooky connects to the device.
- Events have a [documented structure](./output.md), which is the same for every hook of a kind.

### Readable Hook Files

Reading a hook file should be enough to understand what it records, without knowledge of Frida or of frooky's code.

```yaml
javaClass: android.content.Intent
hooks:
  - method: setFlags
    params:
      - [int, flags, { decoder: { bitmask: { fields: "FLAG_*" } } }]
```

How:

- Types and names are written as in the documentation of the platform, e.g. `byte[]`, `const char *` or `-setObject:forKey:`.
- A hook file says what to record. How to install the hook and read the values is left to frooky.

### Reusable Hook Files

A hook file should describe an API, and work with every app that uses this API.

How:

- Hook files contain [no code](./security.md#hook-files-are-data), so they can be shared and reviewed.
- One run can combine several hook files, and several hooks can be on the same method or function.
- Hooks by name are preferred. An `offset` fits only one build of a library, and is meant for functions without a symbol.

### Simple Hooks for People, Detailed Hooks for Tools

A simple hook should be quick to write by hand. The same format should give automated tools, e.g. vulnerability scanners, control over each value.

How:

- **For people:** [short forms](./hook-files.md#file-structure), where `- doFinal` is a complete hook, wildcards, defaults for all settings, and [watch mode](./cli.md#watch-mode).
- **For tools:** [filters](./filters-and-stack-traces.md), [decoder settings](./decoders.md#decoder-settings) for single values, and one event per line in the output file.

### Use the Standards of the Platform

Values should be shown by their meaning where the platform defines one, e.g. as the name of a constant and not as its number.

How:

- **Types:** [decoders](./decoders.md) for common classes and data types of Java, Android, Foundation, Swift and C.
- **Constants:** [names](./decoders.md#constant-and-bitmask-decode-named-constants) from the Java class, the iOS SDK or the system headers.
- **Functions:** [known parameters](./known-functions.md) of common functions, e.g. of libc, OpenSSL and SQLite.

What has no common definition, e.g. the meaning of an app's own numbers, belongs in the hook file.

### Handle the Details of Hooking at Runtime

A user shouldn't need to know when classes load, how ART or iOS run an app, or which calls are unsafe to hook, to write a hook. frooky should handle as much of this as possible, in one place.

How:

| Problem                                                  | Approach                                                                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| The class or library isn't loaded yet                    | Wait for it, and hook it when [it loads](./startup-and-stability.md#early-hooking)                       |
| Walking the stack would crash or hang the app            | [Leave out the unsafe frames](./filters-and-stack-traces.md#skipped-stack-traces), and record the reason |
| The hook itself would break the app                      | [Skip the hook](./startup-and-stability.md#blocked-functions) if the function or method is known for it  |
| The hook's own code calls the hooked method              | Run the method without the hook                                                                          |
| The value is large, nested or contains itself            | [Limit](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) how much is decoded |
| An iPhone without a jailbreak doesn't allow code changes | Use [other ways to hook](./ios.md#why-an-iphone-without-a-jailbreak-is-different) where they exist       |

What frooky can't solve, it should report: a hook that isn't found, waits or is skipped is logged.

### Tested on the Supported Platforms

The behavior of a hook depends on the operating system, its version and the architecture. Tests should run where the hooks run.

How:

- **Agent tests** run inside an app process on a device, an emulator or a simulator.
- **Host tests** cover the command line, the hook files and the output, without a device.
- **Integration tests** run frooky against [target apps](../tests/target-apps/README.md) made for this purpose.

See [Tested Environments](./develop.md#tested-environments) for the Android and iOS versions.

### Extensible

New kinds of values and hooks should fit into the existing format.

How:

- A [decoder](./decoders.md#built-in-decoders) is a name for `decoder`, and a kind of hook is a key in `hookCollections`.
- Loading decoders at runtime, e.g. for the types of one app, is an idea for the future. Today, all decoders are part of frooky.

## Non-Goals

- **Bypassing protections.** frooky can record that an app checks for root or Frida, and [which call ended the app](./startup-and-stability.md#why-the-session-ended). Hiding Frida, disabling certificate pinning or removing anti-tampering is left to [your own script](./cli.md#custom-scripts).
- **Deobfuscation.** frooky hooks the names and offsets in the hook file. In an obfuscated app, they have to be found with other tools first.
- **Changing the app's behavior.** A hook file can [set](./set-values.md) an argument or a return value to a simple value, but this is not what frooky is for: it records. Anything beyond a fixed value, e.g. a value computed from the others, a call that isn't made at all, or a patched class, belongs in [your own script](./cli.md#custom-scripts).
