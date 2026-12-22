#!/usr/bin/env python3
"""Run a benchmark or a stress run of frooky, or fill the performance pages from their results (docs/develop.md)."""

from __future__ import annotations

import importlib
import sys
from pathlib import Path

COMMANDS = {
    "hooks": "what a hooked call costs, per hook kind and setting",
    "install": "how long frooky takes to install hooks",
    "load": "how many events per second frooky records, sends and writes (--stress: until it fails)",
    "startup": "how long an app takes to start with frooky, and the memory it needs",
    "stress": "start an Android app with many hooks again and again",
    "tables": "fill the performance pages in docs/ from the -o files, or run all benchmarks first",
}


def usage(program: str) -> str:
    commands = "\n".join(f"  {name:<9}{description}" for name, description in COMMANDS.items())
    return f"usage: {program} <command> [options]\n\n{__doc__}\n\ncommands:\n{commands}\n\n`{program} <command> -h` shows the options of a command."


def main() -> int:
    program = Path(sys.argv[0]).name
    command = sys.argv[1] if len(sys.argv) > 1 else None
    if command in ("-h", "--help"):
        print(usage(program))
        return 0
    if command not in COMMANDS:
        print(usage(program), file=sys.stderr)
        return 2
    # The module is imported late, so that `tables` needs no frida and a worker starts fast.
    module = importlib.import_module(f"benchmark_lib.{command}")
    sys.argv = [f"{program} {command}", *sys.argv[2:]]
    return module.main()


if __name__ == "__main__":
    raise SystemExit(main())
