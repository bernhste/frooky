#!/usr/bin/env bash
# Boots an available iPhone simulator of the newest iOS runtime (any iOS simulator if there is no iPhone) and waits
# until it has booted. Prints its UDID to $GITHUB_OUTPUT as `udid` when run in a workflow.
set -euo pipefail

devices="$(xcrun simctl list devices available -j)"
# runtimes are keyed e.g. `com.apple.CoreSimulator.SimRuntime.iOS-26-2`, in no particular order
udid="$(jq -r '[.devices | to_entries[] | select(.key | test("\\.iOS-[0-9-]+$"))]
  | sort_by(.key | capture("\\.iOS-(?<v>[0-9-]+)$").v | split("-") | map(tonumber)) | reverse
  | [.[].value[]] | (map(select(.name | startswith("iPhone"))) + .) | first | .udid' <<<"$devices")"
if [ -z "$udid" ] || [ "$udid" = "null" ]; then
  echo "No available iOS simulator" >&2
  exit 1
fi

echo "Booting simulator $udid"
xcrun simctl boot "$udid" || true
xcrun simctl bootstatus "$udid" -b
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "udid=$udid" >> "$GITHUB_OUTPUT"
fi
