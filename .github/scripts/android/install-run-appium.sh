#!/usr/bin/env bash
set -euo pipefail

# Major versions pinned so a new release doesn't change CI unannounced. Move both together:
# each uiautomator2 major supports one Appium major.
# Appium 4 needs Node ^22.22.2, ^24.15.0 or >=26 (set up by the workflow).
APPIUM_VERSION="4"
UIAUTOMATOR2_VERSION="^10"
APPIUM_LOG="appium.log"

echo "Installing and running Appium ${APPIUM_VERSION} with uiautomator2 ${UIAUTOMATOR2_VERSION} (Node $(node --version))"
npm install -g "appium@${APPIUM_VERSION}"
appium driver install "uiautomator2@${UIAUTOMATOR2_VERSION}"
# Appium 4 logs at info by default; debug keeps the uploaded log useful for failed runs
appium --log-level debug --allow-insecure=uiautomator2:adb_shell > "$APPIUM_LOG" 2>&1 &

echo "Waiting for Appium to be ready..."
MAX_RETRIES=60
COUNT=0
# GET, not HEAD: Appium 4 answers HEAD with 405
until curl --output /dev/null --silent --fail http://localhost:4723/status; do
    if [ $COUNT -eq $MAX_RETRIES ]; then
        echo "Error: Appium server failed to start in time. Appium log:"
        cat "$APPIUM_LOG"
        exit 1
    fi
    printf '.'
    COUNT=$((COUNT+1))
    sleep 1
done
echo " Appium is UP!"
