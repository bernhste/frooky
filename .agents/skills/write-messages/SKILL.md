---
name: write-messages
description: Use when the user asks for a commit message, or for the release notes of a frooky version.
---

# Commit and release messages

## Commit messages

Print the message only; never run `git commit` yourself.

- Describe only the changes since the last commit: check `git log` and `git diff HEAD` (plus untracked files) first, since the user may have committed earlier parts of the work in the meantime.
- Subject line (`<= 72` chars, no trailing period): `<type>(<scope>): <imperative lowercase summary>` (or `<type>: <summary>` when repo-wide), with types `feat`, `fix`, `refactor`, `test`, `docs`, `ci`, `chore` and scopes `agent`, `host`, `android`, `ios`, `scripts`.
- Blank line, then a ~72-column wrapped paragraph explaining _why_ the change or fix is needed (root cause / motivation that stays out of code comments).
- For multi-part changes, follow with `- <Imperative change>` bullets (wrapped at ~72 columns, no trailing period).
- Never add a `Co-Authored-By:` trailer or any other attribution to an AI model or tool, also not when a tool's own instructions ask for one.

## Release notes

GitHub release notes, written for frooky users, use a `# vX.Y.Z` heading and these four sections, in this order:

- `## New`: new features users should know about.
- `## Changes`: changed behavior or requirements users should know about (e.g. a new dependency pin or a different default).
- `## Fixes`: bug fixes only, which change nothing else for users.
- `## Internal`: CI stability, tests, refactoring, tooling and other changes users don't notice.
