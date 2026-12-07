#!/usr/bin/env python3
"""Generate the tables frooky's Swift hooks (iOS beta) take from an iOS SDK, on a Mac with Xcode.

Usage: uv run scripts/generate_ios_sdk_tables.py [--sdk <path>] [--check]

Writes frooky/agent/src/ios/swift/frozenSwiftTypes.ts, the `@frozen` Swift types of the SDK's .swiftinterface files
(scripts/generate_frozen_swift_types.py), and frooky/agent/src/ios/swift/importedCTypes.ts, the C enums, option sets
and typed constants of its C headers (scripts/generate_imported_c_types.py). The SDK is the iOS Simulator SDK of the
selected Xcode (`xcode-select -p`, or `DEVELOPER_DIR`), unless --sdk names another. Run it with the newest Xcode: the
tables of the newest SDK serve every iOS version, see the update-swift-abi skill. With --check, exits with 1 if a table
differs from what it would write, without writing it.
"""

from __future__ import annotations

import argparse
import subprocess
from pathlib import Path

import generate_frozen_swift_types
import generate_imported_c_types
from _ios_sdk import default_sdk, write_or_check


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--sdk", type=Path, help="the SDK, default: the iOS Simulator SDK of the selected Xcode")
    parser.add_argument("--check", action="store_true", help="exit with 1 if a table is out of date, without writing it")
    args = parser.parse_args()

    sdk = args.sdk or default_sdk()
    try:
        xcode = subprocess.run(["xcodebuild", "-version"], capture_output=True, text=True, check=False).stdout.split("\n")[0]
    except OSError:
        xcode = ""
    print(f"SDK {sdk}" + (f" ({xcode})" if xcode else ""))
    for script in (generate_frozen_swift_types, generate_imported_c_types):
        write_or_check(script.OUTPUT, script.generate(sdk), args.check, "generate_ios_sdk_tables.py")


if __name__ == "__main__":
    main()
