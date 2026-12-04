#!/usr/bin/env bash
# Installs Appium and its XCUITest driver; start-appium.sh starts the server.
set -euo pipefail

# Major versions pinned so a new release doesn't change CI unannounced. Move both together: each xcuitest major
# supports one Appium major. Appium 4 needs Node ^22.22.2, ^24.15.0 or >=26 (set up by the workflow).
APPIUM_VERSION="4"
XCUITEST_VERSION="^13"

echo "Installing Appium ${APPIUM_VERSION} with xcuitest ${XCUITEST_VERSION} (Node $(node --version))"
npm install -g "appium@${APPIUM_VERSION}"
appium driver install "xcuitest@${XCUITEST_VERSION}"
