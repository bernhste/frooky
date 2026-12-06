#!/usr/bin/env bash
# Launches a target app ($1, default value_passing.frooky.target.app) in the booted simulator and attaches Frida to it
# like frooky does, without Frida's exit monitor (see frooky/runner/simulator.py): a failing attach shows up here with
# Frida's error instead of in every test. If the attach fails, prints the app's crash report and the system log, then
# attaches again with the app under lldb, which shows where it crashes. Needs the python of the frooky venv on the PATH.
set -uo pipefail

APP="${1:-value_passing.frooky.target.app}"
# FRIDA_PYTHON: e.g. a python that runs as root, see .github/actions/use-frida-ios-simulator
PYTHON="${FRIDA_PYTHON:-$(command -v python)}"
here="$(cd "$(dirname "$0")" && pwd)"

PROBE='
import sys, threading
import frida
pid = int(sys.argv[1])
session = frida.get_local_device().attach(pid, exit_monitor=False)
received = threading.Event()
result = {}
script = session.create_script("send([Frida.version, Process.platform, Process.arch].join(\" \"))")
script.on("message", lambda message, data: (result.update(message), received.set()))
script.load()
received.wait(5)
print("Attached to PID", pid, "->", result.get("payload", result))
session.detach()
'

# as the runner's user: root would launch it in root's own, empty simulator set
# e.g. `value_passing.frooky.target.app: 12345`
pid="$(xcrun simctl launch --terminate-running-process booted "$APP" | awk -F': ' '{print $2}')"
echo "Launched $APP (PID $pid), attaching with $PYTHON"
if "$PYTHON" -c "$PROBE" "$pid"; then
  exit 0
fi

bash "$here/crash-report.sh" "$pid"

# denials of task_for_pid or code signing, and crashes, are logged by the kernel, AMFI and taskgated; ReportCrash and
# osanalyticshelper say where they write the crash report, or why they don't
echo "::group::System log of the failed attach"
sudo log show --last 3m --style compact \
  --predicate 'process == "kernel" OR process == "amfid" OR process == "taskgated" OR process == "taskgated-helper" OR process == "ReportCrash" OR process == "osanalyticshelper" OR process == "launchd_sim" OR eventMessage CONTAINS[c] "frida" OR eventMessage CONTAINS[c] "MASTestApp"' |
  tail -n 300
echo "::endgroup::"

echo "::warning::Frida can't attach to $APP; attaching again with the app under lldb"
bash "$here/debug-attach-crash.sh" "$APP" "$PYTHON" -c "$PROBE" "{pid}"
exit 1
