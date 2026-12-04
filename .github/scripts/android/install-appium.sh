#!/usr/bin/env bash
# Installs Appium and its UiAutomator2 driver. Runs before the emulator starts, so the emulator doesn't
# sit idle during the install; start-appium.sh starts the server.
set -euo pipefail

# Major versions pinned so a new release doesn't change CI unannounced. Move both together:
# each uiautomator2 major supports one Appium major.
# Appium 4 needs Node ^22.22.2, ^24.15.0 or >=26 (set up by the workflow).
APPIUM_VERSION="4"
UIAUTOMATOR2_VERSION="^10"

echo "Installing Appium ${APPIUM_VERSION} with uiautomator2 ${UIAUTOMATOR2_VERSION} (Node $(node --version))"
npm install -g "appium@${APPIUM_VERSION}"
appium driver install "uiautomator2@${UIAUTOMATOR2_VERSION}"
