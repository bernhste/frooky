---
name: write-messages
description: Use when the user asks for a commit message or for the release notes of a frooky version, or when showing benchmark results anywhere (a reply, a commit message, release notes, docs).
---

# Commit and release messages, benchmark tables

## Commit messages

Print the message only; never run `git commit` yourself.

- Describe only the changes since the last commit: check `git log` and `git diff HEAD` (plus untracked files) first, since the user may have committed earlier parts of the work in the meantime.
- Subject line (`<= 72` chars, no trailing period): `<type>(<scope>): <imperative lowercase summary>` (or `<type>: <summary>` when repo-wide), with types `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `chore` and scopes `agent`, `host`, `android`, `ios`, `scripts`.
- Blank line, then a ~72-column wrapped paragraph explaining _why_ the change or fix is needed (root cause / motivation that stays out of code comments).
- For multi-part changes, follow with `- <Imperative change>` bullets (wrapped at ~72 columns, no trailing period).
- Never add a `Co-Authored-By:` trailer or any other attribution to an AI model or tool, also not when a tool's own instructions ask for one.

## Release notes

GitHub release notes, written for frooky users, use a `# vX.Y.Z` heading and these four sections, in this order:

- `## New`: new features users should know about.
- `## Changes`: changed behavior or requirements users should know about (e.g. a new dependency pin or a different default).
- `## Fixes`: bug fixes only, which change nothing else for users.
- `## Internal`: CI stability, tests, refactoring, tooling and other changes users don't notice.

## Benchmark tables

Show every benchmark result in this one style, as in the [v0.11.0 release notes](https://github.com/frooky-org/frooky/releases/tag/v0.11.0): in replies, commit messages, release notes and docs.

```markdown
Time per hooked call in µs, before and now:

#### Android 16 emulators

| Hook                         | ARM64, before (µs) | Now (µs) |     Gain | x86_64, before (µs) | Now (µs) |     Gain |
| ---------------------------- | -----------------: | -------: | -------: | ------------------: | -------: | -------: |
| Native: int                  |               11.8 |     10.0 |     1.2× |                 7.5 |      7.2 |     same |
| Native: text of 1000 bytes   |                294 |     48.8 | **6.0×** |                 176 |     35.2 | **5.0×** |
| Java: `javaStackTrace`       |                747 |      275 | **2.7×** |                 396 |      154 | **2.6×** |

"Same" is a difference of up to about 7%, which is normal between two runs.

Measured with `scripts/benchmark.py hooks`: the median of 5 rounds of calls in a loop on one thread, with QuickJS and Frida 17.32.1.
```

- **One table per platform** (`#### iOS 27.3`, `#### Android 16 emulators`), and in it three columns per device: `<device>, before (<unit>)`, `Now (<unit>)`, `Gain`. A commit message has no headings: name the platform in the line above the table.
- **The unit** is in the header of each time column, never in the cells.
- **Gain** is before divided by now with a `×`: `1.2×`, `19×`. Bold from `1.5×`. Write `same` up to about 7% difference, and `1.2× slower` for a loss: never leave a loss out. Never write a gain in %, except for sizes (`-57%`).
- **Numbers** of one table all have the same number of decimals, so that the decimal points are below each other: 2 for values around 1, none for values in the hundreds. Smaller values are `<0.01`. No thousands separator in the cells.
- **Rows** are named for users, `<kind>: <what>` with code in backticks (``Java: `HashMap` of 100 strings``), not by the name of the benchmark case, and grouped by kind.
- **Without a comparison** (a new case, or wrong output before), leave out the gain (`-`) and say why below the table.
- **Below the table:** what "same" and any unclear row name mean, then how it was measured: the script, rounds, JavaScript runtime, Frida version and devices.
- Before and now come from the same script, options and devices, run one after the other.
- In release notes, sum up the biggest gains in a few bullets above the tables.
