#!/usr/bin/env bash
# Prints the iOS version of the simulator with UDID $1, e.g. 26.2 for the runtime com.apple.CoreSimulator.SimRuntime.iOS-26-2
set -euo pipefail

udid="$1"
ios_version="$(xcrun simctl list devices -j | jq -r --arg udid "$udid" \
  '.devices | to_entries[] | select(any(.value[]; .udid == $udid)) | .key
   | capture("iOS-(?<major>[0-9]+)-(?<minor>[0-9]+)") | "\(.major).\(.minor)"')"
if [ -z "$ios_version" ]; then
  echo "No iOS simulator with UDID $udid" >&2
  exit 1
fi
echo "$ios_version"
