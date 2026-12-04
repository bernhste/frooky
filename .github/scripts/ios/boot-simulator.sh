#!/usr/bin/env bash
# Boots the first available iPhone simulator (any iOS simulator if there is no iPhone) and waits until it has booted.
# Prints its UDID to $GITHUB_OUTPUT as `udid` when run in a workflow.
set -euo pipefail

devices="$(xcrun simctl list devices available -j)"
udid="$(jq -r '[.devices | to_entries[] | select(.key | contains("iOS")) | .value[]] | (map(select(.name | startswith("iPhone"))) + .) | first | .udid' <<<"$devices")"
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
