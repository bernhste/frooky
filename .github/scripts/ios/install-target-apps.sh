#!/usr/bin/env bash
# Installs the target apps built by build-target-apps-ios.yml (target-apps-ios/*.app) in the booted simulator.
set -euo pipefail

shopt -s nullglob
apps=(target-apps-ios/*.app)
if [ "${#apps[@]}" -eq 0 ]; then
  echo "No .app bundles in target-apps-ios/" >&2
  exit 1
fi
for app in "${apps[@]}"; do
  echo "Installing $(basename "$app")"
  xcrun simctl install booted "$app"
done
