#!/usr/bin/env bash
# Starts the Appium server installed by install-appium.sh in the background and waits until it answers.
set -euo pipefail

APPIUM_LOG="appium.log"

appium --log-level debug > "$APPIUM_LOG" 2>&1 &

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
