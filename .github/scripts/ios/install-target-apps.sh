#!/usr/bin/env bash
# Installs the target apps of build-target-apps-ios.yml (tests/target-apps/ios/dist/*.app, restored from the cache) in
# the booted simulator.
set -euo pipefail

shopt -s nullglob
apps=(tests/target-apps/ios/dist/*.app)
if [ "${#apps[@]}" -eq 0 ]; then
  echo "No .app bundles in tests/target-apps/ios/dist/" >&2
  exit 1
fi
for app in "${apps[@]}"; do
  echo "Installing $(basename "$app")"
  xcrun simctl install booted "$app"
done
