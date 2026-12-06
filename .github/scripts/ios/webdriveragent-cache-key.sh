#!/usr/bin/env bash
# Prints the cache key of the WebDriverAgent build-webdriveragent.sh builds for the simulator with UDID $1, and writes it
# to $GITHUB_OUTPUT as `key` when run in a workflow. The key holds what the build depends on: the WebDriverAgent of the
# installed xcuitest driver, the Xcode, the simulator's iOS version (the deployment target) and the build script.
set -euo pipefail

udid="$1"
scripts="$(cd "$(dirname "$0")" && pwd)"

package_json="$(find "$HOME/.appium/node_modules" -maxdepth 4 -path '*/appium-webdriveragent/package.json' -print -quit)"
if [ -z "$package_json" ]; then
  echo "No appium-webdriveragent in ~/.appium/node_modules; is the xcuitest driver installed?" >&2
  exit 1
fi
wda_version="$(jq -r .version "$package_json")"
# e.g. `Build version 17C529`
xcode_build="$(xcodebuild -version | awk '/Build version/ { print $3 }')"
ios_version="$(bash "$scripts/simulator-ios-version.sh" "$udid")"
script_hash="$(shasum -a 256 "$scripts/build-webdriveragent.sh" | cut -c1-16)"

key="webdriveragent-$(uname -m)-wda${wda_version}-xcode${xcode_build}-ios${ios_version}-${script_hash}"
echo "$key"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "key=$key" >> "$GITHUB_OUTPUT"
fi
