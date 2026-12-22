# frooky Agent

```text
   ___    ____
  / __\  / _  |    _     _    _  _   _   _
 / _\   | (_) |  / _ \ / _ \ | / /  | | | |
/ /     / / | | | (_) | (_) ||  <   | |_| |
\/     /_/  |_|  \___/ \___/ |_|\_\  \__, |
                                     |___/
```

> [!NOTE]
> To learn how to write hook files, see the [main documentation](../../README.md).

The frooky agent is the TypeScript Frida script that runs inside the target app: it normalizes the hook declarations, installs the hooks and decodes the values. It is built once per platform: Android, and iOS (`src/ios`, Objective-C and Swift hooks, the latter a preview).

It comes in two builds, which differ only in how the hook files reach the agent:

1. **Host** (`src/<platform>/index.frooky.ts`): the [frooky](../../README.md) CLI loads the agent and sends the hook files over Frida's RPC.
2. **Standalone** (`src/<platform>/index.frida.ts`): the hook files are embedded into the agent at build time, so it runs with the plain [Frida CLI](https://frida.re/docs/frida-cli/). It is meant for development.

Both builds write `dist/agent-<platform>.js`, e.g. `dist/agent-android.js`, so a standalone build replaces the agent the host uses until you build the host agent again.

Install the dependencies once, and again after `package-lock.json` changes:

```bash
cd frooky/agent
npm ci
```

## Host Build

```bash
npm run build:dev:android    # readable code, for working on the agent
npm run build:prod:android   # minified, without source map, as in a release
npm run build:dev:ios        # the same for iOS
npm run build:prod:ios
```

From the repository root, `uv run scripts/compile_agent.py --dev` builds both platforms and runs `npm ci` first. The Python package bundles `dist/`, so rebuild after every agent change before running `frooky`.

The host loads the agent of the device's platform and calls these RPC exports (`src/shared/entryPoint.ts`, wired by `src/<platform>/index.frooky.ts`):

| Export                                                                              | Called                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadUserScript(name, source)`                                                      | For each `-l` script that uses an agent bridge (`frida-java-bridge`, `frida-objc-bridge`, `frida-swift-bridge`), before `initFrookyAgent()`                                                                                                                    |
| `initFrookyAgent(logLevel?, keepEmptyFields?, reportSelfTermination?, fridaTypes?)` | Once, to create the agent. It logs to Frida's console; `keepEmptyFields` keeps empty structural fields in events; `reportSelfTermination` reports the call with which the app ends itself; `fridaTypes` writes all Java types in events in the syntax of Frida |
| `loadFrookyConfigs(frookyConfigs, configIds?)`                                      | Once, with the hook files as JSON objects and their paths as ids, which name a hook file without `metadata.id` in the events. In spawn mode, the host resumes the app once this call returns                                                                   |
| `updateFrookyConfig(configId, frookyConfig, retryNotFound?)`                        | When a hook file changes (`-w`) or on reload (`r`), to re-hook only what changed in that file; `retryNotFound` retries hooks that weren't found                                                                                                                |
| `hookSummary()`                                                                     | Before `prepareDetach()`, for the last record of the output: every hook with its state, and the calls it recorded and filtered                                                                                                                                 |
| `hookStatistics()`                                                                  | For the hook statistics (`s`): every hook declaration with its state and event count                                                                                                                                                                           |
| `prepareDetach()`                                                                   | Before the host unloads the agent                                                                                                                                                                                                                              |

For example, from a Python host:

```python
script.exports_sync.init_frooky_agent("info")
script.exports_sync.load_frooky_configs([hook_config], ["hooks.yaml"])
```

## Standalone Build

`build:watch:android` builds the standalone agent with one or more hook files (glob patterns work) and rebuilds it whenever the agent code or a hook file changes:

```bash
npm run build:watch:android hooks.yaml
```

`build:watch:ios` does the same for iOS. For a single build without watching, run `node build.js android -t frida hooks.yaml`. The hook files are checked against the same JSON schema as in frooky (`frooky/frooky-config.schema.json`). An invalid hook file stops the build; while watching, the last agent stays until the file is valid again.

Then start Frida with the agent:

```bash
frida -U -f org.owasp.mytargetapp -l dist/agent-android.js
```

`node build.js --help` lists all build options.
