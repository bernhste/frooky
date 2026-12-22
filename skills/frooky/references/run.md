# Run frooky and Check the Result

## Setups

frooky needs an app that Frida can reach. The hook files are the same in every setup.

| You have                                     | Use                                       | Connect with                                 |
| -------------------------------------------- | ----------------------------------------- | -------------------------------------------- |
| A rooted Android device, or an emulator      | `frida-server` on the device              | `frooky -U -f <package> hooks.yaml`          |
| An Android device without root               | Frida Gadget in the app                   | `frooky -U -n Gadget hooks.yaml`             |
| A Mac, and the app's source or simulator app | The iOS Simulator                         | `frooky -f <bundle-id> hooks.yaml`           |
| A jailbroken iPhone                          | `frida-server` on the iPhone              | `frooky -U -f <bundle-id> hooks.yaml`        |
| An iPhone without a jailbreak                | Frida Gadget in the app, with `gum-graft` | `frooky -H <host:port> -n Gadget hooks.yaml` |

An iPhone without a jailbreak can't record some calls. Setups and limits: [frooky on Android](https://github.com/frooky-org/frooky/blob/main/docs/android.md), [frooky on iOS](https://github.com/frooky-org/frooky/blob/main/docs/ios.md).

## Command Line

```bash
frooky [device] <app> [options] <hook file>...
```

| Option                                           | Meaning                                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `-f <identifier>`                                | Spawn the app, so that its startup is recorded                                                                                     |
| `-N <identifier>`, `-n <name>`, `-p <pid>`, `-F` | Attach to a running app: by package name or bundle ID, process name, process ID, or the frontmost app                              |
| `-U`, `-D <id>`, `-H <host:port>`                | USB device or emulator, the device with this ID, a remote `frida-server` or Gadget. None: the local device, e.g. the iOS Simulator |
| `-o <path>`                                      | Output file. Default: `output.ndjson`, overwritten on every run                                                                    |
| `-e`                                             | Also print the events to the terminal                                                                                              |
| `-m`                                             | Only the essential fields of each event                                                                                            |
| `--format json`                                  | One readable JSON array (`output.json`) instead of one event per line                                                              |
| `-w`                                             | Apply changes of the hook files while the app runs                                                                                 |
| `-l <script>`                                    | Load a Frida script of your own before the hooks                                                                                   |
| `--validate`                                     | Check the hook files and exit, without a device and an app                                                                         |
| `-v`, `-vv`                                      | Info and debug logs, e.g. why the session ended and which decoders frooky picked                                                   |

Several hook files can be passed at once. Use `-f` unless the app must already be in a certain state: attaching misses everything that happened before.

## Validate

`--validate` checks hook files against the format and exits. It needs no device and no app:

```bash
frooky --validate hooks.yaml crypto.yaml
```

```text
Valid hook file hooks.yaml
Invalid hook file crypto.yaml: hookCollections[0].settings: Additional properties are not allowed ('callerFilters' was unexpected)
```

It exits with `1` if a file is invalid. Every run does the same check before it connects to the device. Validate after every change, before you run.

A valid file can still name a class, method or symbol that doesn't exist. That only shows in the app, see below.

For autocompletion in an editor, e.g. VS Code with the YAML extension, make this the first line of the hook file:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/frooky-org/frooky/main/docs/schema/frooky-config.schema.json
```

## While frooky Runs

A status bar shows the hooks and the events, and warnings are printed above it:

```text
 # Hooks   7 (1 waiting, 1 not found)  │  Last Event Waiting for events...   # Events       0  │  Event Rate     0/s  │  Running 00:06
```

| Key  | Action                                                                              |
| ---- | ----------------------------------------------------------------------------------- |
| `s`  | Print the hook statistics: state, events, filtered calls and decoding time per hook |
| `r`  | Reload the hook files, and retry hooks that weren't found                           |
| `e`  | Show or hide events in the terminal                                                 |
| `^C` | Stop, and print a summary                                                           |

Without a terminal, e.g. in a script or an agent's shell, there is no status bar and there are no keys. frooky logs `Hooks ready: 7 hooked, 1 waiting, 1 not found` once the hooks are installed. Use the app, then stop frooky with `^C` (SIGINT), and read its summary and the output file.

## If Something Is Wrong

| You see                           | Why                                                               | What to do                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `not found`                       | The class has no such method, or the module no such symbol        | The warning names it. Check the name and the overload against the documentation                              |
| `waiting`                         | The class or module isn't loaded yet                              | Use the part of the app that loads it. If it stays, the name of the class or module is wrong                 |
| A warning that a hook is skipped  | An unknown type, a blocked function, or a setting that can't work | The warning says what to change                                                                              |
| Hooks, but no events              | The app didn't call the method, or a filter dropped the calls     | Spawn with `-f`. Hook the other overloads. The `Filtered` column of `s` counts dropped calls                 |
| Hooks, but no events on an iPhone | Without a jailbreak, some calls can't be seen                     | See [Missing Events](https://github.com/frooky-org/frooky/blob/main/docs/ios.md#missing-events)              |
| Too many events                   | The platform calls the API too                                    | Add a `callerFilter` or an `argFilter`, see [settings.md](./settings.md)                                     |
| Unreadable values                 | Bytes, numbers of flags, addresses                                | `decoder`, `direction`, `slice`, see [settings.md](./settings.md)                                            |
| The app is slow or hangs          | A hook on a method that is called very often                      | `s` shows the hook with the most events or filtered calls. Filter it, or hook a call that happens less often |
| The app ends itself or crashes    | A check of the app, or a hook on a low-level function             | `-v` logs the call that ended the app and its stack trace. Remove stack traces from low-level hooks          |

## Events

Each line of `output.ndjson` is one record. An event is a record of the `type` `call`. `jq 'select(.type == "call")' output.ndjson` pretty-prints the events:

```json
{
  "id": "0a6c400a-a7fe-44ab-8842-d1e4a67e0487",
  "timestamp": "2026-09-16T06:20:33.163Z",
  "type": "call",
  "kind": "java",
  "hookFiles": ["crypto-symmetric-encryption"],
  "javaClass": "javax.crypto.Cipher",
  "method": "doFinal",
  "methodType": "instance",
  "hashCode": "c437358",
  "argsIn": [{ "type": "byte[]", "name": "input", "value": "0xc409872cfbbf18ecc4f22edd77f02028fe6749c6..." }],
  "returnValue": { "type": "byte[]", "value": "We ❤️ OWASP MAS 📱" },
  "stackTrace": {
    "javaStackTrace": ["javax.crypto.Cipher.doFinal (Cipher.java:2066)", "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:58)"]
  }
}
```

| Field                               | Content                                                                                            |
| ----------------------------------- | -------------------------------------------------------------------------------------------------- |
| `type`, `kind`                      | `call`, and the kind of hook: `java`, `native`, `objc` or `swift`                                  |
| `hookFiles`                         | The hook files that recorded the call, by their `metadata.id`, or their path if they have none     |
| `javaClass`, `method`, `methodType` | Java hooks. `$init` is a constructor                                                               |
| `module`, `symbol` or `offset`      | Native hooks                                                                                       |
| `objcClass`, `method`, `methodType` | Objective-C hooks. The class is the one whose implementation ran, e.g. `__NSCFData`                |
| `swiftType`, `swiftKind`, `method`  | Swift hooks                                                                                        |
| `hashCode`                          | Events with the same one are about the same object, or the same native function, within one run    |
| `argsIn`, `argsOut`                 | The arguments decoded on entry and on return, each with `type`, `name` (if it has one) and `value` |
| `returnValue`                       | The return value. A failed native call can also have an `errno`                                    |
| `exception`                         | Java and Swift hooks: what was thrown. The event then has no `returnValue`                         |
| `stackTrace`                        | `javaStackTrace`, `nativeStackTrace` or `skipped`, if enabled                                      |

Empty fields are left out, e.g. the `returnValue` of a `void` method. 64-bit integers are decimal strings.

```bash
jq -c 'select(.type == "call" and .method == "doFinal") | .argsIn' output.ndjson   # the arguments of one method
jq -r 'select(.type == "call") | [.javaClass, .method] | join(".")' output.ndjson | sort | uniq -c   # events per method
jq -c 'select(.returnValue.errno)' output.ndjson                                   # failed native calls
jq -c 'select(.type == "call" and (.hookFiles | index("crypto-symmetric-encryption")))' output.ndjson   # events of one hook file
```

The other records describe the run, so the output can be read without the terminal:

| `type`          | Content                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| `session-start` | First line: the versions, the device, the app, and each hook file with its `id`, hash and `metadata`            |
| `hook`          | The `state` of a hook when it changes: `hooked`, `waiting`, `notFound`, `skipped` (with a `reason`), `removed`  |
| `session-end`   | Last line: why the run ended (`reason`), and per hook the calls it `recorded` and the calls its filters dropped |

```bash
jq -c 'select(.type == "hook" and .state != "hooked")' output.ndjson   # hooks that aren't installed
jq -c 'select(.type == "session-end") | .hooks[] | select(.recorded == 0)' output.ndjson   # hooks without events
```

`-m` leaves these records out.

Check the output against the question: every event should help to answer it, and every relevant call should be there. For a published demo, `-m` or `--format json` gives a shorter file.

More: [Command Line](https://github.com/frooky-org/frooky/blob/main/docs/cli.md), [Output Format](https://github.com/frooky-org/frooky/blob/main/docs/output.md), [Startup and Stability](https://github.com/frooky-org/frooky/blob/main/docs/startup-and-stability.md), [Performance](https://github.com/frooky-org/frooky/blob/main/docs/performance.md).
