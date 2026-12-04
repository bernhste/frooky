#!/usr/bin/env bash
# Runs frida-test on iOS (beta). The target is chosen in this order:
# - frida-test's own device or target options (-D, -U, -R, -H, -f, -F, -n, -N, -p): passed through, with
#   -f $FRIDA_TEST_APP added when no target is given
# - a booted iOS Simulator (macOS with Xcode): $FRIDA_TEST_APP is launched with `xcrun simctl launch` and
#   frida-test attaches to it on the local device, as Frida can't spawn simulator apps, and without Frida's exit
#   monitor, which crashes simulator apps (scripts/no-exit-monitor.mjs)
# - else the USB device, spawning $FRIDA_TEST_APP
# $FRIDA_TEST_APP defaults to the iOS target app (tests/target-apps/ios/value-passing), whose Swift types the Swift hook
# tests hook. All other arguments go to frida-test, with --no-cache: its bundle cache doesn't see changes to the agent
# sources the tests import.
# Written for bash 3.2 (macOS), so no mapfile and no `set -u` with empty arrays.
set -o pipefail

APP="${FRIDA_TEST_APP:-value_passing.frooky.target.app}"

has_device=0
has_target=0
for arg in "$@"; do
  case "$arg" in
    -D | --device | -U | --usb | -R | --remote | -H | --host) has_device=1 ;;
    -f | --file | -F | --attach-frontmost | -n | --attach-name | -N | --attach-identifier | -p | --attach-pid) has_target=1 ;;
  esac
done
set -- --no-cache "$@"

if [ "$has_device" -eq 1 ] || [ "$has_target" -eq 1 ]; then
  if [ "$has_target" -eq 1 ]; then
    exec npx frida-test "$@"
  fi
  exec npx frida-test -f "$APP" "$@"
fi

if command -v xcrun >/dev/null 2>&1 && xcrun simctl list devices booted 2>/dev/null | grep -q "(Booted)"; then
  # e.g. `value_passing.frooky.target.app: 12345`
  pid="$(xcrun simctl launch --terminate-running-process booted "$APP" | awk -F': ' '{print $2}')"
  if [ -z "$pid" ]; then
    echo "Could not launch $APP in the booted simulator" >&2
    exit 1
  fi
  echo "Launched $APP in the simulator (PID $pid)"
  here="$(cd "$(dirname "$0")" && pwd)"
  exec node --import "$here/no-exit-monitor.mjs" "$here/../node_modules/frida-test/bin/frida-test.js" -p "$pid" "$@"
fi

exec npx frida-test -U -f "$APP" "$@"
