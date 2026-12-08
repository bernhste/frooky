#!/usr/bin/env python3

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

AGENT_DIR = Path(__file__).resolve().parents[1] / "frooky" / "agent"
PLATFORMS = ("android", "ios")


def compile_agent(mode: str) -> None:
    if not AGENT_DIR.is_dir():
        sys.exit(f"Agent directory not found: {AGENT_DIR}")

    # Use the full path because Windows only resolves npm.cmd from PATH through a shell.
    npm = shutil.which("npm")
    if not npm:
        sys.exit("Error: 'npm' not found in PATH. Node.js and npm are required to compile the agent.")

    subprocess.run([npm, "ci"], cwd=AGENT_DIR, check=True)
    for platform in PLATFORMS:
        subprocess.run([npm, "run", f"build:{mode}:{platform}"], cwd=AGENT_DIR, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Compile the frooky TypeScript Frida agent")
    parser.add_argument(
        "--dev",
        dest="mode",
        action="store_const",
        const="dev",
        default="dev",
        help="Build agent in development mode (default)",
    )
    parser.add_argument(
        "--prod",
        dest="mode",
        action="store_const",
        const="prod",
        help="Build agent in production mode",
    )
    args = parser.parse_args()
    compile_agent(args.mode)


if __name__ == "__main__":
    main()
