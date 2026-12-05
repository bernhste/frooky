#!/usr/bin/env bash
# Runs the agent tests and, if they fail, saves the thread stacks of the test app and the device log next to the
# results: the emulator is shut down after the runner's script, and a crash of the target process only shows up in
# logcat (frida-test reports it as "Script is destroyed").
set -uo pipefail

# frida-test aborts after 600 s (its -t); `timeout` ends a run whose cleanup hangs too, e.g. unloading the script
# from a hung app, so the logs below are still saved within the job's time limit
RUN_TIMEOUT=720

# the tests run in the Google dialer (frooky/agent/package.json), else in the AOSP one
if ! adb shell pm path com.google.android.dialer | grep -q '^package:'; then
  export FRIDA_TEST_APP="${FRIDA_TEST_APP:-com.android.dialer}"
fi

cd frooky/agent
timeout --kill-after=30 "$RUN_TIMEOUT" npm run test:android -- -U -o test-results-agent-android.json
status=$?

if [ "$status" -ne 0 ]; then
  echo "Agent tests failed (exit $status), saving thread stacks and logcat to frooky/agent/logcat-agent-android.txt"
  {
    # what each thread of a hung test app waits for, in whichever dialer the tests ran
    echo "===== thread stacks of the test app ====="
    for pid in $(adb shell pidof com.google.android.dialer com.android.dialer | tr -d '\r'); do
      echo "--- PID $pid, Java ---"
      adb shell debuggerd -j "$pid"
      echo "--- PID $pid, native ---"
      adb shell debuggerd -b "$pid"
    done
    echo "===== crash buffer ====="
    adb logcat -d -b crash
    echo "===== tombstones ====="
    adb shell 'ls -l /data/tombstones/ 2>/dev/null; for f in $(ls -t /data/tombstones/tombstone_* 2>/dev/null | head -1); do cat "$f"; done'
    echo "===== main, system and events buffers ====="
    adb logcat -d -b main,system,events
  } > logcat-agent-android.txt 2>&1
fi

exit "$status"
