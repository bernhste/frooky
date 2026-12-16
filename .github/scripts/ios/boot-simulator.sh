#!/usr/bin/env bash
# Boots an available iPhone simulator (any iOS simulator if there is no iPhone) of the iOS version in
# $IOS_SIMULATOR_VERSION, e.g. 27.2, or of the newest iOS runtime without it, and waits until it has booted. Prints its
# UDID to $GITHUB_OUTPUT as `udid` when run in a workflow.
set -euo pipefail

version="${IOS_SIMULATOR_VERSION:-}"
devices="$(xcrun simctl list devices available -j)"
# runtimes are keyed e.g. `com.apple.CoreSimulator.SimRuntime.iOS-26-2`, in no particular order
udid="$(jq -r --arg version "${version//./-}" '[.devices | to_entries[] | select(.key | test("\\.iOS-[0-9-]+$"))
  | select($version == "" or (.key | endswith(".iOS-" + $version)))]
  | sort_by(.key | capture("\\.iOS-(?<v>[0-9-]+)$").v | split("-") | map(tonumber)) | reverse
  | [.[].value[]] | (map(select(.name | startswith("iPhone"))) + .) | first | .udid' <<<"$devices")"
if [ -z "$udid" ] || [ "$udid" = "null" ]; then
  echo "No available iOS ${version:-} simulator; available runtimes:" >&2
  xcrun simctl list runtimes >&2
  exit 1
fi

echo "Booting simulator $udid"
xcrun simctl boot "$udid" || true
xcrun simctl bootstatus "$udid" -b
# On the runners, bootstatus can end before the simulator's system app runs (Status=4294967295), and the first app
# launch then waits minutes for it. Launching Settings once moves that wait here, out of the timeouts of the tests.
start=$SECONDS
if xcrun simctl launch "$udid" com.apple.Preferences >/dev/null; then
  echo "The first app launch took $((SECONDS - start)) s"
  xcrun simctl terminate "$udid" com.apple.Preferences || true
else
  echo "::warning::Settings didn't launch in the simulator after $((SECONDS - start)) s"
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "udid=$udid" >> "$GITHUB_OUTPUT"
fi
