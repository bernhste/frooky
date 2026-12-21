---
name: benchmarks
description: Use when running a frooky benchmark or stress run (scripts/benchmark_*.py, stress_startup.py), when changing these scripts or their cases in frooky/agent/benchmarks/, or when changing the measured numbers, tables or charts of docs/performance.md and docs/under-the-hood/performance.md.
---

# Benchmarks and the performance pages

What each benchmark measures, and how `generate_benchmark_tables.py` fills the pages, is in `docs/develop.md#benchmarks`. Show results in a reply, commit message or release notes in the style of the `write-messages` skill ("Benchmark tables").

## Before a run

- **Ask first.** A run needs its devices and its machine alone, some for many minutes, and the user may be using them. Say which devices it takes and for how long.
- **Nothing else on that machine or device** while it runs, or the numbers are wrong: no tests, builds or other benchmarks.
- **All devices** (`-a`), not only the local emulator. Report each device that wasn't reachable.
- **Before and after** a change come from the same script, options and devices, one after the other. Compare only the times of one device.

## Commands

```bash
uv run scripts/benchmark_hooks.py -a    # time per hooked call for each hook kind and setting (-d <id>, -k <text>)
uv run scripts/benchmark_install.py -a  # time to search and install hooks, for each hook kind and pattern (-d <id>, -k <text>; -k "in steps": each step)
uv run scripts/benchmark_load.py -a     # events and MB per second in the output file and dropped events under load (-d <id>, -k <text>, --host-only)
uv run scripts/benchmark_load.py --stress -a   # only check that the app survives and no event is lost
uv run scripts/benchmark_startup.py -a  # time until the hooks are ready and until an Android app shows its first screen, and the app's memory (-d <id>, -n <starts>)
uv run scripts/stress_startup.py -a --platform android   # start an app 20 times with many hooks, with and without installEarly (-d <id>, -n <starts>)
uv run scripts/generate_benchmark_tables.py --measure results   # run all benchmarks on all devices, and write the numbers of both pages whenever a device is done
uv run scripts/generate_benchmark_tables.py results/*.json      # only write the numbers of these files
```

| Run                          | After a change to                          |
| ---------------------------- | ------------------------------------------ |
| `benchmark_hooks.py`         | Code that runs on every hooked call        |
| `benchmark_install.py`       | How hooks are searched or installed        |
| `benchmark_load.py`          | The event queue or the host's output       |
| `benchmark_startup.py`       | How the agent loads                        |
| `benchmark_load.py --stress` | How hooks are installed, removed or called |
| `stress_startup.py`          | Spawning or early hooking                  |

## Where the code is

1. `frooky/agent/benchmarks/*.ts`: the cases, which run inside the target app.
2. `scripts/benchmark_*.py` with `scripts/_benchmark.py`: one worker per device, print Markdown tables, `-o <file>` writes JSON.
3. `scripts/generate_benchmark_tables.py`: writes the numbers into the pages, from `_performance_rows.py` (rows of the tables and charts, and their cases), `_performance_sentences.py` (numbers in the text) and `_performance_charts.py` (charts).

## Rules for the performance pages

- **The page comes first.** `docs/performance.md` decides which cases, row names, sections and cell formats exist, and the scripts follow it. Settle a change to the page with the user before changing a script; a value that isn't measured yet is `…`.
- **No measured number is written by hand:** the generator writes them, so that a new run updates every one.
- **A table with rows of several platforms keeps all devices,** with `-` where a case doesn't exist. Don't split it into one table per platform: that is harder to compare.
- **A table about one platform** (e.g. "Java hook", "Swift hook") has only the columns of its devices. Remove a column that is `-` in every row.
- **The unit** is in the header row, one unit per column.
- **Below each table, one short `<sub>` footnote:** the statistic and the number of runs, which the generator fills in, and what `-` means if the table has one. Devices, hardware and the method belong at the top of the page or above the table.
- **No comparison of hook installation with a plain Frida script.** The result depends on which Frida functions that script uses, and the two don't do the same work. The charts show frooky's own steps.
