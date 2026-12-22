---
name: change-hook-schema
description: Use when adding, renaming, or removing a field or shorthand in the frooky hook-file (YAML) format, including metadata, settings, java or native hook declarations, params and returns. Covers regenerating the JSON schema, updating host validation, and updating docs and examples.
---

# Changing the hook-file format

The hook-file format is frooky's public API. A change is only complete when every item below is updated. Missing one leaves VS Code autocompletion, the docs, or host validation out of sync.

## Design rules of the format

A hook file should be clear by reading it, without the docs: clarity and simplicity come before covering every edge case. Check a proposal against these rules before changing a type:

- **A hook is a name plus an optional signature,** in the same way for all four kinds of hooks.
- **Short and long form have the same values in the same order.** The long form names them (`method`, `symbol`, `type`, `name`, `params`, `returns`, `settings`); the short form leaves the keys out, and a last `{…}` is always the settings: `[SSL_write, {…}]`, `[int, fd, {…}]`.
- **Settings are defaults,** file → collection → hook → parameter, and the closest wins. They have the same names everywhere. A setting in a place where it can't work is rejected with a message that says where it belongs.
- **A value describes itself:** nothing is inherited into its `decoder`.
- **frooky checks whether a file is well-formed, not whether it makes sense.** A common mistake gets a hint with the right form (`frooky/runner/hook_file_hints.py`), not new syntax.
- **`set` stays slim, and what a hook file names is looked up on the host:** see "Decisions" in `frooky/agent/AGENTS.md`.

## 1. Edit the source types (the only hand-written schema)

| What you change                                                                 | File                                                                             |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Top level (`schemaVersion`, `metadata`, `settings`, `types`, `hookCollections`) | `frooky/agent/src/shared/frookyConfig.ts`                                        |
| Metadata fields                                                                 | `frooky/agent/src/shared/frookyMetadata.ts`                                      |
| Normalized settings (`DecoderSettings`, `HookSettings`)                         | `frooky/agent/src/shared/frookySettings.ts`, with defaults in `defaultValues.ts` |
| Settings, `decoder` and hook shorthands in YAML                                 | `frooky/agent/src/shared/inputParsing/inputSettings.ts`                          |
| Java hook declarations                                                          | `frooky/agent/src/shared/inputParsing/inputJavaHookCollection.ts`                |
| Java type and class names, Java `callerFilter` conditions                       | `frooky/agent/src/shared/inputParsing/inputJavaNames.ts`                         |
| Native hook declarations                                                        | `frooky/agent/src/shared/inputParsing/inputNativeHookCollection.ts`              |
| Params / returns shorthands                                                     | `frooky/agent/src/shared/inputParsing/inputDecodableTypes.ts`                    |
| Normalized params and returns (`Decodable`, `Param`, `RetType`, `Direction`)    | `frooky/agent/src/shared/decoders/decodable.ts`                                  |

Input types allow shorthands and partial settings (`InputSettings`, `InputParamSettings`). Never use a normalized type (`HookSettings`, `DecoderSettings`, `Param`, `RetType`) in an input type, or the schema requires fields hook files leave out. Every new shorthand needs a matching branch in the `normalize*` function in the same file, so that internal code only ever sees the normalized form in `frooky/agent/src/shared/hook/hookDeclaration.ts`. Add a case to the neighboring `*.test.ts`. A new field of the hook declaration also goes into `hookDeclaration.ts`.

Use `@asType integer` on JSDoc comments of integer `number` fields/types so `ts-json-schema-generator` emits `"type": "integer"`.

## 2. Regenerate the JSON schema (never hand-edit the outputs)

```bash
cd frooky/agent
npm run build:jsonSchema   # -> docs/schema/frooky-config.schema.json & frooky/frooky-config.schema.json
```

`scripts/generateJsonSchema.ts` generates the JSON schema directly from `InputFrookyConfig` (whose collection and parameter types parameterize the allowed `decoder` names and constants per hook kind), flattens nested string-literal unions into `enum`s, and rejects unknown properties (`additionalProperties: false`).

## 3. Wire up runtime behavior

- Host validation: `frooky/runner/config.py` validates hook files directly against the generated `frooky/frooky-config.schema.json` before connecting to the device (no separate validator rules in Python; put platform/type constraints in the TS input types or `scripts/generateJsonSchema.ts`). If the schema's error for a common mistake doesn't say what to write instead, add a hint to `frooky/runner/hook_file_hints.py`.
- Settings & normalization: `frooky/agent/src/FrookyAgent.ts`, `frooky/agent/src/shared/hook/hookKind.ts` and `frooky/agent/src/shared/inputParsing/input*HookCollection.ts`.
- Java: `frooky/agent/src/android/javaHookKind.ts`, `frooky/agent/src/android/hook/javaBlockedMethods.ts` and `javaHookManager.ts`.
- Native: `frooky/agent/src/native/nativeHookKind.ts`, `frooky/agent/src/native/hook/nativeHookChecks.ts` and `nativeHookManager.ts`.
- If the change affects emitted events, update the event types in `src/shared/event/`, the host's pretty printer `frooky/pp_hook_event.py`, and `docs/output.md`.

## 4. Docs and examples

- The reference page for the area you changed: `docs/java-hook-declaration.md`, `docs/native-hook-declaration.md`, `docs/objc-hook-declaration.md`, `docs/swift-hook-declaration.md` (iOS, preview), `docs/hook-files.md` (file structure, parameters, return values, and the table "All Settings" with defaults and where each setting can be set), `docs/filters-and-stack-traces.md`, `docs/startup-and-stability.md`, `docs/decoders.md` (settings and shared decoders for every platform), `docs/decoders-java.md`, `docs/decoders-native.md`, `docs/decoders-objc.md` or `docs/decoders-swift.md` (per platform). Follow the `write-docs` skill.
- The README's "Structured Input / Output" section, if the top-level shape changed.
- `docs/examples/`: add or adjust an example with a `# Docs:` link to the upstream API. For settings, also update `docs/examples/android/{java,native}/06_settings_precedence/` (and `docs/examples/ios/{objc,swift}/06_settings_precedence/` when applicable). Keep the `# Expected` comments true. The host unit tests check that every example is a valid hook file; if `tests/host/integration/android/test_examples.py` runs the example, update its expectations too.
- The skill for users, `skills/frooky/`: the table and rules of `SKILL.md`, and the reference file of the hook kind or `references/settings.md`. Users install it, so it must describe the format as it is.
- On a rename, grep for the old name across `docs/`, `skills/`, `README.md`, `tests/` and `frooky/`. Old names tend to survive in prose and example YAML.

## 5. Verify

After step 2 and the build, run `scripts/format_and_lint.py`, the host unit tests and the agent tests at the same time (see "Run in Parallel, Don't Block" in `AGENTS.md`).

```bash
cd frooky/agent && npm run build:dev:android              # still compiles
uv run scripts/format_and_lint.py                           # after the build: schemas up to date, types, formatting
uv run pytest tests/host/unit                             # the host unit tests, which validate all docs/examples/*.yaml
```

If a device is available, run the agent tests (see the `device-testing` skill). Test the new field with agent tests next to the input parser, hook kind or decoder that reads it. Add an integration test in `tests/host/integration/android/` only if the field needs the host, the agent and a real app together, e.g. timing while the app starts (see the Testing Guide in `AGENTS.md`).
