#!/usr/bin/env bash
# Builds Appium's WebDriverAgent (installed by install-appium.sh) for the simulator with UDID $1 into the DerivedData
# folder $2. The tests start it from there (WDA_DERIVED_DATA_PATH in tests/host/integration/conftest.py): built by the
# first Appium session instead, the build outlasts the driver's 60 s start timeout and every new session restarts it.
# CI caches the build under the key of webdriveragent-cache-key.sh, which must cover everything the build depends on.
set -euo pipefail

udid="$1"
derived_data="$2"

project="$(find "$HOME/.appium/node_modules" -maxdepth 4 -name WebDriverAgent.xcodeproj -print -quit)"
if [ -z "$project" ]; then
  echo "No WebDriverAgent.xcodeproj in ~/.appium/node_modules; is the xcuitest driver installed?" >&2
  exit 1
fi

ios_version="$(bash "$(dirname "$0")/simulator-ios-version.sh" "$udid")"

# the build settings the driver passes to the `test-without-building` that starts this build
echo "Building $project for simulator $udid (iOS $ios_version) into $derived_data"
xcodebuild build-for-testing \
  -project "$project" \
  -scheme WebDriverAgentRunner \
  -destination "id=$udid" \
  -derivedDataPath "$derived_data" \
  -quiet \
  "IPHONEOS_DEPLOYMENT_TARGET=$ios_version" \
  GCC_TREAT_WARNINGS_AS_ERRORS=0 \
  COMPILER_INDEX_STORE_ENABLE=NO
