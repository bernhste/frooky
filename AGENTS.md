# AGENTS.md

frooky is a Frida-based dynamic analysis tool for Android and iOS apps. Users describe hooks in YAML hook files; frooky injects a TypeScript Frida agent into the target app and writes captured events as NDJSON. Its goals and non-goals are in [docs/design-goals.md](docs/design-goals.md): check new features against them.

Two components, each with its own build and tests:

- **Host** (`frooky/`, Python): CLI, device attach/spawn, loads and validates hook files, writes `output.ndjson`.
- **Agent** (`frooky/agent/`, TypeScript): runs inside the target process, normalizes hook declarations, installs hooks, decodes values. See [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md).

## Target Platforms

Target platforms to support (keep cross-platform compatibility in mind so fixes on Linux x86_64 do not break macOS Apple Silicon / M1 environments and vice versa):

- Android devices (ARM64)
- Android Emulator (macOS ARM64, x86_64 on Debian)
- iOS devices (ARM64)
- iOS Simulator (ARM64)

## Commands

```bash
uv run scripts/compile_agent.py --dev   # build agents -> frooky/agent/dist/agent-android.js and agent-ios.js (runs npm ci)
uv sync                                 # sync dependencies and install host in editable mode (.venv)
uv run pytest tests/host/unit           # host unit tests, no device needed
uv run pytest tests/agent/unit          # agent tests through pytest, same tests as `npm run test:android` (docs/develop.md)
uv run ruff check . && uv run ruff format --check .   # Python lint/format (config in pyproject.toml)
uv run pyright                          # Python type check of frooky/ and scripts/ (config in pyproject.toml)
uv run scripts/target_apps.py build -p android   # build Android target apps (cached; --gadget for Gadget, -c clean)
uv run scripts/target_apps.py build -p ios       # Mac: build iOS apps (--sdk simulator|device, --gadget, --gum-graft)
uv run scripts/devices.py list          # Android devices/emulators and iOS Simulators/devices
uv run scripts/devices.py prepare       # root, SELinux permissive, install and start frida-server on Android devices (-d <id> for one)
uv run scripts/devices.py install       # install built target apps onto selected devices (-d <id>, --platform, -f)
uv run scripts/devices.py delete        # uninstall target apps from selected devices (-d <id>, --platform)
uv run scripts/devices.py restart       # start/restart target app via Appium and wait for Gadget port (-d <id>)
uv run scripts/devices.py test-agent    # run agent unit tests (frida-test, alias: test-unit) on Android or iOS
uv run scripts/devices.py test-integration  # run integration tests (pytest) on Android or iOS (-d <id>, --platform, -a)
uv run scripts/benchmark_hooks.py -a    # time per hooked call for each hook kind and setting, before and after a change on that path (-d <id>, -k <text>)
uv run scripts/benchmark_install.py -a  # time to search and install hooks, for each hook kind and pattern, before and after a change on that path (-d <id>, -k <text>)
uv run scripts/benchmark_load.py -a     # events and MB per second in the output file and dropped events under load, before and after a change to the event queue or the host's output (-d <id>, -k <text>, --host-only; --stress: only check that the app survives and no event is lost)
uv run scripts/benchmark_startup.py -a  # time until the hooks are ready and until an Android app shows its first screen, and the app's memory, before and after a change to how the agent loads (-d <id>, -n <starts>)
uv run scripts/generate_benchmark_tables.py --measure results   # run all benchmarks on all devices, and write the numbers of docs/performance.md and docs/under-the-hood/performance.md whenever a device is done; with results/*.json only write them
uv run scripts/stress_startup.py -a --platform android   # start an app 20 times with many hooks, with and without installEarly, after a change to spawning or early hooking (-d <id>, -n <starts>)
uv run scripts/generate_android_sdk_tables.py   # after a new NDK or a change of scripts/native_functions/: androidKnownFunctions.ts from the Android NDK (--check: only compare)
uv run scripts/generate_ios_sdk_tables.py   # Mac with the newest Xcode: frozenSwiftTypes.ts, importedCTypes.ts, iosKnownFunctions.ts and frooky/ios-enums.json from the iOS SDK (--check: only compare; update-swift-abi skill)

cd frooky/agent
npm run build:dev:android               # rebuild the Android agent only
npm run build:dev:ios                   # rebuild the iOS agent only
npm run build:jsonSchema                # regenerate docs/schema/frooky-config.schema.json and frooky/frooky-config.schema.json
npm run test:android -- -U              # agent tests on the USB device or emulator; -- -D <serial> for one of several
npm run frida-test:android -- -U -g "toHex" ./src/shared   # only the tests of these files whose describe/it titles match the regex
npm run test:ios:simulator              # iOS agent tests, src/ios plus the shared and native ones, in the booted iOS Simulator on a Mac; test:ios -- -U on a USB device
npm run probe:ios:simulator             # Swift ABI probe, a Frida script in probes/ios, not a test: writes where Swift values are to swift-abi-probe.json (docs/swift-abi.md); probe:ios -- -U on a USB device
npm run build:watch:android             # standalone agent with hook files embedded, for use with the plain `frida` CLI
npm run typecheck                       # tsc --noEmit over the whole agent project, tests and scripts/ included
npm run format:check                    # Prettier on all TS/JS/JSON/Markdown files of the repo (`npm run format` fixes them)
npm run lint:md                         # markdownlint on all Markdown files of the repo
python3 ../../.agents/skills/write-docs/check_docs.py   # links and tables of contents of all Markdown files (--fix writes the tables)
```

Adding dependencies: Python: `uv add <pkg>` or `uv add --dev <pkg>` (managed in `pyproject.toml` and `uv.lock`). Node: `cd frooky/agent && npm install --save-dev <pkg>`; use no `--save-dev` for runtime dependencies that get bundled into the agent.

CI (`.github/workflows/`) runs on every push and on pull requests from forks: `verify-host.yml` (wheel build, unit tests, checks the agent is in the wheel, plus static checks: `typecheck`, `format:check`, `lint:md`, links and tables of contents of the docs, generated schemas up to date, standalone agent build with all `docs/examples/`), and `test-android.yml` (agent tests, then integration tests with Appium, on the same emulator). `test-agent-ios.yml` and `test-host-ios.yml` do the same in an iOS Simulator on a macOS runner, with the target apps built by `build-target-apps-ios.yml`. The emulator and simulator workflows run only when a file their tests use changes (the `paths:` of each workflow: add a file there when a test starts to depend on it), and a push tests Android API 35 and 36. The target apps are cached and only rebuilt when their sources, their build workflow or the upstream base app change.

Tests that need a device (`npm run test:android`, `pytest tests/host/integration/android`) are covered by the `device-testing` skill. In the devcontainer, adb and Appium run on the host and are reached via `ADB_SERVER_SOCKET` and `APPIUM_URL`. Remote devices can have a name for `-d` in the gitignored `frooky-devices.yaml` (docs/develop.md, "Remote Devices"): `scripts/devices.py list` shows them, and their addresses never go into a committed file. Check `adb devices` before assuming a device is available. If none is, say so instead of skipping tests silently.

## Testing Guide

- **Run the affected agent tests while you change the agent** (`frooky/agent/`), on one device: `npm run frida-test:android -- -U <paths>` with the test files or folders next to the changed code, `-g <regex>` for single tests. They take seconds, so don't run the whole suite after every edit.
- **Run the full agent suite once when the change is finished**: `npm run test:android -- -U`, or `uv run scripts/devices.py test-agent -a` on all devices when the change depends on the platform, the Android version or the architecture (hooking, stack traces, native code). Run it earlier for a change to code that most tests use (`HookManager`, `FrookyAgent`, `src/shared/utils.ts`). Changes to docs or host code only don't need it. It runs TypeScript agent unit tests inside `value_passing_java.frooky.target.app` on the device (install once with `uv run scripts/target_apps.py build -p android value-passing-java && uv run scripts/devices.py install value-passing-java`, or override with `FRIDA_TEST_APP=<package>`). Keep Android, shared, gum, and native unit tests independent of the target app's own `MastgTest` methods so they stay self-contained. frida-test takes the device like frida does: `-U`, `-D <serial>` for one of several, or `$FRIDA_DEVICE`; without them it uses `$FRIDA_HOST`, else the local device. `uv run pytest tests/agent/unit` and `scripts/devices.py test-agent` (`test-unit`) pick the device and check that the target app is installed. Recompile first (`npm run build:dev:android` or `uv run scripts/compile_agent.py --dev`) before testing through `frooky`.
- **Always run Python unit tests when changing Python host code** (`frooky/`, `tests/host/unit/`): run `uv run pytest tests/host/unit` (no device required) and check formatting, linting and types via `uv run ruff check . && uv run ruff format --check . && uv run pyright`.
- **Integration tests only cover what needs the host, the agent and a real app together**: the CLI and Frida options (attach, spawn, runtimes, `-l` scripts), `--watch`, the events of one run end to end, timing while the app starts or loads libraries, and one-way hook-resolution checks over `docs/examples/`. Keep behavioral tests self-contained with inline YAML rather than coupling them to `docs/examples/`. Test a single hook-file feature, decoder, setting, or OS/SDK API lookup with an agent test next to the code instead; it runs on a device too, in a fraction of the time.
- **Only run affected integration tests when agent or host changes**: integration tests (`pytest tests/host/integration/android`) use Appium and test apps; only run the specific tests affected by the change (e.g. `uv run scripts/devices.py test-integration -k <pattern>`, with `-d <id>` for one of several devices, `--platform android|ios`, `-a` for all and `--appium <ip>[:<port>]`, default `$APPIUM_URL`, else `127.0.0.1:4723`) rather than the entire test suite.

## Run in Parallel, Don't Block

Run commands that don't depend on each other at the same time, and run anything slow (device tests, benchmarks, target app builds) in the background while you go on with work it doesn't depend on. Only wait for a result that the next step needs. Parallel means the same tests, not fewer: check the exit code of each command.

- **Together:** `pytest tests/host/unit`, `ruff`, `pyright`, `npm run typecheck`, `npm run format:check`, `npm run lint:md` and an agent test run on a device. In one shell, start each with `&`, its output in its own file, and `wait` for each PID, because a bare `wait` hides failures.
- **All devices at once:** `scripts/devices.py test-agent -a` and `test-integration -a` already run in parallel where it's safe. Use them instead of one call per device.
- **One after the other:**
  - Android and iOS agent builds, standalone ones too: they share `frooky/agent/src/build/`, and in parallel `agent-ios.js` can silently contain the Android agent. Don't run `typecheck` during a build either.
  - `npm ci` and `scripts/compile_agent.py` (which runs it) before anything that uses `node_modules`, and generators or `npm run format` before the checks of their output.
  - Test runs on the same device: each restarts the target app and kills the other's. Integration tests on several Android devices of one adb server too, so leave out `-j`.
  - Benchmarks and stress runs: nothing else on that machine or device, or the numbers are wrong.
- While a check runs, don't edit the files it reads: work on docs or another component, or run it again afterwards.

## Target Apps

The integration tests and `docs/examples/` run against our own apps in `tests/target-apps/<platform>/<app>/`, never against system libraries or third-party apps: a situation a test needs belongs in a target app. Never edit `<app>/build/` and `dist/`, which are generated, and build and install only with `scripts/target_apps.py` and `scripts/devices.py`, not with Gradle or `adb`. Read the `target-apps` skill before changing an app.

## Rules

- **Build order:** the agent must be compiled before `uv build`; the wheel bundles `frooky/agent/dist/`. A stale `dist/` means the host runs old agent code, so rebuild after any agent change before testing through `frooky`.
- **Generated files, never edit by hand:**
  - `docs/schema/frooky-config.schema.json` and `frooky/frooky-config.schema.json`: edit the TS input types, then `npm run build:jsonSchema` (`frooky/agent/scripts/generateJsonSchema.ts`). VS Code uses `docs/schema/frooky-config.schema.json` for YAML autocompletion, and the Python host validates hook files against `frooky/frooky-config.schema.json`.
  - `frooky/_version.py`: from git tags via setuptools-scm. Never edit version numbers.
  - `frooky/agent/src/ios/swift/frozenSwiftTypes.ts`, `frooky/agent/src/ios/swift/importedCTypes.ts` and `frooky/ios-enums.json`: the `@frozen` Swift types, the C enums, option sets and typed constants of the iOS SDK, and the names and values of these enums (only on the host, which replaces `enum` in a hook file by them, so the agent needs no table), by `uv run scripts/generate_ios_sdk_tables.py` on a Mac with the newest Xcode (`update-swift-abi` skill). No CI workflow generates or checks them: the developer who changes Xcode or the scripts runs it and commits them.
  - `frooky/agent/src/android/androidKnownFunctions.ts` and `frooky/agent/src/ios/iosKnownFunctions.ts`: the C functions native hooks decode without `params` and `returns`. Add a function to `scripts/native_functions/platform.yaml` (public API of the NDK and the iOS SDK) or `third_party.yaml` (libraries the platforms ship: BoringSSL, SQLite), then run `uv run scripts/generate_android_sdk_tables.py` (any OS with the Android NDK) and `uv run scripts/generate_ios_sdk_tables.py` (Mac). Run them after a new NDK or Xcode too. Only add public, stable C functions.
- **The hook-file format is the public API.** Any change to it must update the types, the generated JSON schemas, the pages in `docs/`, `docs/examples/`, and the README. Use the `change-hook-schema` skill.
- **Swift is a preview, iOS isn't.** Swift hooks build on `frida-swift-bridge` 4, which is itself a preview (`4.0.0-preview.1`): label them "preview" in the docs, never "beta", and don't label iOS, Objective-C hooks or native hooks on iOS. The iOS agent tests (`npm run test:ios:simulator`), integration tests (`tests/host/integration/ios/`) and CI workflows need a Mac with Xcode, which the devcontainer isn't, but it reaches the Simulator or an iPhone through Frida Gadget (docs/develop.md, "Testing on iOS"). Don't claim iOS behavior that the source doesn't show, and check the `# Expected` events of `docs/examples/ios/` against a real run. `npm run test:android` runs no iOS tests; the shared and native tests run on both platforms, so keep them platform-independent (see [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md)). Changes to shared code must keep `npm run typecheck` and `npm run build:dev:ios` passing.
- Use `npm ci`, not `npm install`, unless you are adding a dependency. CI uses Node 26 and Python 3.14; minimum Python is 3.12 (Ubuntu 24.04 LTS).
- Use `git --no-pager` for git commands.
- **No git commits/pushes:** Never run `git commit` or `git push`. Only inspect changes (`git status`, `git diff`). All staging, committing, and pushing is done by the user.

## Conventions

- Python: ruff, pyright, double quotes, `from __future__ import annotations`. Host unit tests live in `tests/host/unit/` and mirror the module layout.
- TypeScript, JavaScript, JSON and Markdown: Prettier with the root `.prettierrc` (`npm run format` in `frooky/agent`); YAML is not checked. TypeScript tests sit next to the code as `*.test.ts`.
- Docs: Markdown in `docs/`, for technical readers: the common case first, short, neutral, and each fact in one place with links from everywhere else. Read the `write-docs` skill before changing or adding a page, also for a small addition. It says which page a topic belongs to, and has a script that checks links and tables of contents. Every hook-file feature has an example in `docs/examples/` with a `# Docs:` link to the upstream API.
- **No em dashes (`U+2014`):** Never use em dashes anywhere in docs, comments, strings, or commit messages. Use colons, commas, parentheses, semicolons, or plain hyphens (`-`) instead.
- Examples in `docs/examples/<platform>/<kind>/<topic>/` run against the target apps and document their events in `# Expected` comments. The host unit tests check that every example is a valid hook file, and `test_examples.py` checks that `api_examples.yaml` and the topic examples resolve against the target apps without missing (`not found`) hooks, without coupling behavioral assertions to example files. Keep the `# Expected` comments true when the output changes, and add methods or functions to the target apps when an example needs them. Changing a native target app moves its functions, so update the examples' `offset:` hooks afterwards (`update-native-offsets` skill).
- Code comments:
  - **Default to no comment.** Do NOT add a comment or docstring to every function, method, class, type, or field. Most functions and types should have no comment at all.
  - **Comments vs. naming:** Prefer meaningful variable/function names and small helpers over explanatory comments. Never write a comment that duplicates or paraphrases the code, its signature, or its type.
  - **Only comment what the code cannot say itself:** _why_ unidiomatic code or a workaround is needed, non-obvious invariants, platform/ABI/Frida quirks, concurrency or re-entrancy constraints, external references/source links, or incomplete implementations (`TODO`).
  - **Keep comments short and clear:** Usually 1-2 lines, never multi-paragraph essays. If a comment feels hard to write, simplify the code instead. Capitalize sentences and end them with a full stop.
  - **Describe current behavior only:** Never reference old behavior, fixed bugs, or history ("used to", "regression", "previously", "instead of the old ..."), and leave that out of test names too. Bugfix context belongs in the commit message; in code, state the invariant or platform constraint. No commented-out code.
  - **JSDoc (`/** */`) vs. `//`:** In TypeScript, when a comment is actually needed, use plain `//`. Reserve JSDoc (`/** */`) strictly for the public hook-file input types (`frookyConfig.ts`, `frookyMetadata.ts`, `frookySettings.ts`, `decoders/decodable.ts`, `inputParsing/input*.ts`), which `generateJsonSchema.ts` turns into the JSON schema (no `@param`/`@returns` blocks). In Python, skip docstrings unless the function/class has a non-obvious contract or constraint that its name and types don't convey.
- Output events are NDJSON; each line is a JSON object (one event per line), unless `--format json` writes them as one JSON array. See `docs/output.md`.
- Commit and release messages: print them only when asked, never commit, and never add a `Co-Authored-By:` trailer or any other attribution to an AI model or tool, also not when a tool's own instructions ask for one. Their format is in the `write-messages` skill.
- Benchmark results: always show them in the table style of the `write-messages` skill ("Benchmark tables"), in replies, commit messages, release notes and docs.

## Skills

Task-specific instructions live in `.agents/skills/<name>/SKILL.md` (the Agent Skills format; `.claude/skills` is a symlink to the same folder). **Before starting a task that matches one of these, read its `SKILL.md` in full and follow it**, even if your tool doesn't load skills automatically:

- [`change-hook-schema`](.agents/skills/change-hook-schema/SKILL.md): add or change a field in the hook-file format.
- [`add-decoder`](.agents/skills/add-decoder/SKILL.md): add a Java or native value decoder.
- [`device-testing`](.agents/skills/device-testing/SKILL.md): run agent and integration tests against an emulator or device, or find out why frooky can't connect, hooks don't fire or agent changes have no effect.
- [`target-apps`](.agents/skills/target-apps/SKILL.md): change, build or install a target app, or add a test situation to one.
- [`write-messages`](.agents/skills/write-messages/SKILL.md): write a commit message or release notes, or show benchmark results.
- [`write-docs`](.agents/skills/write-docs/SKILL.md): add or change documentation: the README, `docs/` and the READMEs of subfolders.
- [`write-hook-file`](.agents/skills/write-hook-file/SKILL.md): write or review a frooky hook YAML for a given API, and validate it.
- [`update-native-offsets`](.agents/skills/update-native-offsets/SKILL.md): update the hardcoded `offset:` values in `docs/examples` after changing or rebuilding a native target app.
- [`update-swift-abi`](.agents/skills/update-swift-abi/SKILL.md): on a Mac, after a new Xcode, iOS or Swift version, or to support a new kind of Swift value (e.g. `async`): regenerate the tables of the iOS SDK, run the Swift ABI probe again, compare its reports, and update frooky's rules, tests and `docs/swift-abi.md`.
