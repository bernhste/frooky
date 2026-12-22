# Design Goals

What frooky is used for, what it is intended to be, and how it should get there. New features are decided by these goals.

<!-- TOC -->

- [Use Cases](#use-cases)
  - [Tools That Read the Events](#tools-that-read-the-events)
- [Goals](#goals)
  - [Structured Input and Output](#structured-input-and-output)
  - [Handle Known Quirks and Pitfalls](#handle-known-quirks-and-pitfalls)
  - [Readable Hook Files](#readable-hook-files)
  - [Reusable Hook Files](#reusable-hook-files)
  - [Simple by Default, Detailed When Needed](#simple-by-default-detailed-when-needed)
  - [Use the Standards of the Platform](#use-the-standards-of-the-platform)
  - [Tested on the Supported Platforms](#tested-on-the-supported-platforms)
- [Non-Goals](#non-goals)

<!-- /TOC -->

## Use Cases

frooky records what an app does at runtime. The [goals](#goals) follow from what these use cases need.

| Use case                         | How frooky is used                                                                                                                                                           |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Penetration test**             | Hook a method or function with a few lines, and see when the app calls it and with which arguments.                                                                          |
| **Development**                  | Check what your own app really does at runtime, e.g. which algorithm a library ends up using or what an SDK stores.                                                          |
| **Reproducible test**            | A hook file and its events describe a test that others can repeat, e.g. the demos of the [OWASP MASTG](https://mas.owasp.org/MASTG/).                                        |
| **Privacy and SDK review**       | [Stack traces](./filters-and-stack-traces.md#stack-traces) and [caller filters](./filters-and-stack-traces.md#caller-filters) show which library of an app reads which data. |
| **Malware analysis**             | Record how a sample interacts with the platform and its APIs, e.g. which files it opens, what it encrypts and where it connects to.                                          |
| **Hooks written by an AI agent** | With the [skill for AI agents](../skills/frooky/SKILL.md), a coding agent writes the hook file for a question, runs frooky and reads the events.                             |

Malware often detects Frida, checks its own integrity or is obfuscated, and it can [change what frooky records](./security.md#the-app-is-not-trusted). Bypassing such checks isn't the focus of frooky, see the [non-goals](#non-goals): load [your own script](./cli.md#custom-scripts) with `-l` for it.

### Tools That Read the Events

Other tools can write the hook files and read the events. frooky itself doesn't [judge what it records](#non-goals). These are ideas for such tools, not parts of frooky:

- **Vulnerability scanner (DAST):** hook files per risk, and rules that find patterns in the events, e.g. plaintext or a weak cipher.
- **Check in CI:** the same rules, as pass or fail for every build of an app.
- **Event viewer:** a timeline of the events while the app runs.

For such tools, a hook file describes itself in its [`metadata`](./hook-files.md#metadata), e.g. with an `id`, `tags` and a `severity`. The output passes it on, names the hook files of every event and says which hooks were active, see [Records](./output.md#records).

## Goals

### Structured Input and Output

This is the main goal. The input is a declaration of what to record, the output is data that other tools can process.

How:

- Hook files follow a [JSON schema](./schema/frooky-config.schema.json), and are checked before frooky connects to the device.
- Events have a [documented structure](./output.md), which is the same for every hook of a kind.
- The output file has one event per line by default, so tools can read it while frooky is running.

### Handle Known Quirks and Pitfalls

Frida can change a process in ways that crash or hang it, which makes the result of a test uncertain. frooky should avoid such crashes. A user shouldn't need to know when classes load, how ART or iOS run an app, or which calls are unsafe to hook, to write a hook. frooky should handle as much of this as possible, in one place.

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
- Hooks by name are preferred, because an `offset` fits only one build of a library.

### Simple by Default, Detailed When Needed

A hook should be quick to write, e.g. during a penetration test or while exploring an app. When a task needs more, the same hook can be extended step by step, without switching to another format.

How:

- **Simple:** [short forms](./hook-files.md#file-structure), where `- doFinal` is a complete hook, wildcards, defaults for all settings, and [watch mode](./cli.md#watch-mode).
- **Detailed:** declared parameters and overloads, [filters](./filters-and-stack-traces.md), and [decoder settings](./decoders.md#decoder-settings) for single values.

### Use the Standards of the Platform

Values should be shown by their meaning where the platform defines one, e.g. as the name of a constant and not as its number.

How:

- **Types:** [decoders](./decoders.md) for common classes and data types of Java, Android, Foundation, Swift and C.
- **Constants:** [names](./decoders.md#constant-and-bitmask-decode-named-constants) from the Java class, the iOS SDK or the system headers.
- **Functions:** [known parameters](./known-functions.md) of common functions, e.g. of libc, OpenSSL and SQLite.

What has no common definition, e.g. the meaning of an app's own numbers, belongs in the hook file.

### Tested on the Supported Platforms

The behavior of a hook depends on the operating system, its version and the architecture. Tests should run where the hooks run.

How:

- **Agent tests** run inside an app process on a device, an emulator or a simulator.
- **Host tests** cover the command line, the hook files and the output, without a device.
- **Integration tests** run frooky against [target apps](../tests/target-apps/README.md) made for this purpose.

See [Tested Environments](./develop.md#tested-environments) for the Android and iOS versions.

## Non-Goals

- **Bypassing protections.** frooky can record that an app checks for root or Frida, and [which call ended the app](./startup-and-stability.md#why-the-session-ended). Hiding Frida, disabling certificate pinning or removing anti-tampering is left to [your own script](./cli.md#custom-scripts).
- **Judging the events.** frooky records that an app encrypts with `AES/ECB/PKCS5Padding`. Whether this is a finding is decided by whoever reads the events: a person, or a [tool with rules](#tools-that-read-the-events), which is a project of its own.
- **Deobfuscation.** frooky hooks the names and offsets in the hook file. In an obfuscated app, they have to be found with other tools first.
- **Complex instrumentation.** A hook file can [set](./set-values.md) an argument or a return value to a fixed value, but frooky is meant to record. Anything beyond that, e.g. a value computed from the others, a call that isn't made at all, or a patched class, belongs in [your own script](./cli.md#custom-scripts).
