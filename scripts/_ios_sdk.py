"""Helpers shared by the scripts that generate frooky's tables from an iOS SDK (iOS beta): which SDK, and its version.

Imported as `from _ios_sdk import ...`: Python puts the folder of the script it runs on sys.path.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path


def default_sdk() -> Path:
    """The iOS Simulator SDK of the selected Xcode (`xcode-select`, or `DEVELOPER_DIR`); exits if there is none."""
    result = subprocess.run(["xcrun", "--sdk", "iphonesimulator", "--show-sdk-path"], capture_output=True, text=True, check=False)
    if result.returncode != 0:
        sys.exit(f"xcrun found no iOS Simulator SDK (a Mac with Xcode is needed), or pass --sdk: {result.stderr.strip()}")
    return Path(result.stdout.strip())


def sdk_name(sdk: Path) -> str:
    """The SDK's name and version from its SDKSettings.json, e.g. `iphonesimulator 26.2`, or its folder's name."""
    try:
        settings = json.loads((sdk / "SDKSettings.json").read_text())
        return f"{settings['CanonicalName'].rstrip('0123456789.')} {settings['Version']}"
    except (OSError, ValueError, KeyError):
        return sdk.name


def write_or_check(output: Path, content: str, check: bool, script: str) -> None:
    """Writes the table, or with `check` exits with 1 if the file differs from it."""
    if check:
        if not output.exists() or output.read_text() != content:
            sys.exit(f"{output} is out of date or from another SDK: run scripts/{script}")
        print(f"{output} is up to date")
        return
    output.write_text(content)
    print(f"Wrote {output}")
