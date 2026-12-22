---
name: write-docs
description: Use when adding or changing documentation of frooky, meaning the README, anything in docs/ or a README of a subfolder, also when a code change makes a page wrong. Says where each topic belongs, how a page is structured, which style and formatting it has, and how to check it.
---

# Write documentation

Readers are technical: pentesters who want a hook quickly, and developers of tools who need the exact format. They look for one answer. Put it in the first lines, and keep everything correct.

## Where a topic belongs

Each fact has **one** home. Everywhere else, link to it.

| Topic                                                                                                | Page                                                   |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| What frooky is, one input/output example, installation, usage, platforms                             | `README.md`                                            |
| Index: general, platforms, languages                                                                 | `docs/README.md`                                       |
| Use cases, goals and non-goals                                                                       | `docs/design-goals.md`                                 |
| File structure, YAML rules, parameters, return values, precedence, **the settings table**            | `docs/hook-files.md`                                   |
| What one kind of hook can match                                                                      | `docs/<java\|native\|objc\|swift>-hook-declaration.md` |
| Decoder settings and decoders of all hooks                                                           | `docs/decoders.md`                                     |
| Decoders of one kind of hook                                                                         | `docs/decoders-<java\|native\|objc\|swift>.md`         |
| The list of known C functions                                                                        | `docs/known-functions.md`                              |
| `argFilter`, `callerFilter`, stack traces                                                            | `docs/filters-and-stack-traces.md`                     |
| `set`: the value each type takes, pointers, where it applies, the risks                              | `docs/set-values.md`                                   |
| Early hooking, performance, blocked functions, crashes, apps that end themselves                     | `docs/startup-and-stability.md`                        |
| How long a hooked call takes, events per second, and tips                                            | `docs/performance.md`                                  |
| All other measurements: installation, single steps, startup, memory, stability, the test environment | `docs/under-the-hood/performance.md`                   |
| Options, keys, watch mode, `-l` scripts, runtimes                                                    | `docs/cli.md`                                          |
| Fields of the events, output formats                                                                 | `docs/output.md`                                       |
| Android setups: `frida-server`, Frida Gadget                                                         | `docs/android.md`                                      |
| iOS setups and limits                                                                                | `docs/ios.md`                                          |
| What frooky trusts: hook files, `-l` scripts, the app, the output file, a remote frida-server        | `docs/security.md`                                     |
| Frida's calls and their hook-file equivalents, for Frida users                                       | `docs/frida-users.md`                                  |
| How and why it works internally, source files                                                        | `docs/under-the-hood/`                                 |
| Swift calling convention, the Swift ABI probe, what `frida-swift-bridge` lacks (developer notes)     | `docs/swift-abi.md`                                    |
| Building, testing, scripts, CI                                                                       | `docs/develop.md`                                      |
| Rules for writing a good hook file: what to hook, readable files, less noise, fast hooks             | `skills/frooky/SKILL.md`, the skill for users          |

Don't add a page for "more" or "additional" things. A new page needs a topic of its own and a row in `docs/README.md`: under General, a platform or a language.

## The README

It is the first page that people read, so review every change to it carefully. Keep its order: what frooky is (excerpt of the design goals), the structured input and output example, installation, usage, supported platforms, more information, thanks. Don't add details there: add a link, or replace something. Every command in it must work as it is written.

## Structure of a page

1. **One or two sentences** that say what the page covers.
2. **The table of contents**, for four or more `##` headings: a line `<!-- TOC -->` and a line `<!-- /TOC -->`. `check_docs.py --fix` fills it.
3. **The common case first**, with a short example. Then a table of the options, then details, limits and pitfalls.
4. **A link to the example file**, and to Under the Hood for the reasons.

Say what to do before why. Leave internals, e.g. class names of the agent, to Under the Hood.

## Style

- **Short:** one idea per sentence. Split or cut a paragraph or bullet of more than about 60 words. If you add a paragraph, look for one to remove.
- **Table** for things with the same attributes, **list** for independent facts with the key point in bold first, **text** for an argument.
- **Neutral and technical:** state what frooky does, in plain English. Not allowed:
  - Marketing and praise, of frooky or of Frida: "powerful", "simply", "easily", "seamless", or numbers of tests and features to impress.
  - Slogans, aphorisms and contrasts for effect: "easy to start, deep when needed", "a wrong value is worse than a missing one", "X is powerful, but ...".
  - Sentences that only introduce the next one. Delete a sentence if no fact is lost.
  - "We", idioms and rhetorical questions. "You" is fine.
  - Wrong: "Frida is powerful, and it is easy to crash an app with it." Right: "frooky handles these details of hooking at runtime:", followed by the table.
  - Blaming other tools, e.g. "Frida pitfalls". Describe the situation, e.g. "classes that load later", not whose fault it is.
- **Correct:** check each statement against the code or a run, and describe only the current behavior. Say it if something isn't tested. Copy output from a real run.
- **Design goals are intent:** `docs/design-goals.md` and its excerpt in the README say what frooky is intended to be, and how it gets there. Word a goal as a goal ("should"), not as an achievement, and don't compare frooky with other tools.
- **In line with the design goals:** frooky observes. It isn't presented as a tool to bypass protections, to deobfuscate or to judge what it records (no findings, no severity); that is what a user's own `-l` script or other tools are for. Future plans are named as ideas, not promises.
- **Use cases:** `docs/design-goals.md` lists what frooky is used for, and the tools that could read its events. The README names only the main ones, in one sentence, and links there. A new use case goes into that table, not into the README.
- **No duplicates of changing facts:** versions, limits and timings have one home. A page that depends on them links there.

## Formatting

| What             | Convention                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Name             | frooky in lowercase in text, also at the start of a sentence and in titles. `frooky` in code formatting only for the command, e.g. "run `frooky -h`", and in code. The CLI prints "Frooky" in its header: show it as printed   |
| Preview          | Swift is "(preview)" in titles and tables. Only the README and `swift-hook-declaration.md` explain why                                                                                                                         |
| Status in tables | ✅ works, ⚠️ works with limits, ❌ doesn't work or isn't allowed, `-` doesn't apply. A page that needs more symbols explains them in a legend                                                                                  |
| Callouts         | `> [!NOTE]`, `> [!IMPORTANT]`, `> [!WARNING]`, rarely. None in a row                                                                                                                                                           |
| Code blocks      | Always with a language, one of those in `MD040` of `.markdownlint.json`: `bash` for commands, `text` for output and logs, `typescript`, not `ts`. Lint rejects others                                                          |
| YAML             | `[int, fd]` without spaces inside the brackets, types with `*` or `[]` in quotes                                                                                                                                               |
| Example files    | The link text is only the file name, e.g. `03_arg_filter.yaml`, and the path starts with `./examples/`. For several platforms, one line "Examples:" with a link per platform                                                   |
| Links            | Relative, starting with `./` or `../`. In YAML comments and skills the path from the repository root, e.g. `docs/decoders.md#hex-...`. In `skills/frooky/`, which users install without the repository, the full URL on GitHub |
| Units of a table | In the header row, not in the cells                                                                                                                                                                                            |
| Dashes           | No em dashes                                                                                                                                                                                                                   |

## After a change

1. **Renamed or moved a heading or page?** Search the whole repository for the old name, not only `docs/`: `git grep -n "<page>\|<anchor>"`. Examples, skills, code comments and the JSON schema refer to the docs.
2. **Changed behavior?** Update every page that states it, including the matching part of `docs/under-the-hood/` and the `# Expected` comments of the examples.
3. **New option, setting or page?** Add it to the tables in `docs/cli.md`, `docs/hook-files.md` or `docs/README.md`.
4. **Check.** CI runs the same checks (`verify-host.yml`):

   ```bash
   uv run python .agents/skills/write-docs/check_docs.py --fix   # writes the tables of contents
   cd frooky/agent && npx prettier --write <changed files>
   uv run scripts/format_and_lint.py prettier markdownlint docs em-dashes  # formatting, lint, links, anchors, tables of contents, em dashes
   ```
