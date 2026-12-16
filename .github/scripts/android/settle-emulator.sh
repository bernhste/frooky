#!/usr/bin/env bash
# Brings the booted emulator into the state the tests expect. The emulator runner starts the script once
# sys.boot_completed is set, while the system still delivers the boot broadcasts, which start many apps, and on a busy
# runner "System UI isn't responding" can take the focus from the target app.
set -euo pipefail

# no DeviceConfig flag pushes by Google Play services, which on API 36 flood system_server with
# SettingsToPropertiesMapper errors while the tests run; the command exists from API 30
adb shell device_config set_sync_disabled_for_tests persistent || true
# no crash or ANR dialog covers the target app; the tests detect a crashed or hanging app themselves
adb shell settings put global hide_error_dialogs 1
# the screen on and unlocked, so taps reach the app
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
# returns once every boot broadcast (e.g. BOOT_COMPLETED, LOCKED_BOOT_COMPLETED) is delivered
adb shell am wait-for-broadcast-idle
