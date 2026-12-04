#!/usr/bin/env bash
# Launches a target app ($1, default value_passing.frooky.target.app) in the booted simulator and attaches Frida to it
# like frooky does, without Frida's exit monitor (see frooky/runner/simulator.py): a failing attach shows up here with
# Frida's error instead of in every test. If the runner's user can't attach, tries again as root and says whether that
# works. Needs the python of the frooky venv on the PATH.
set -uo pipefail

APP="${1:-value_passing.frooky.target.app}"
PYTHON="$(command -v python)"

# as the runner's user: root would launch it in root's own, empty simulator set
launch() {
  # e.g. `value_passing.frooky.target.app: 12345`
  xcrun simctl launch --terminate-running-process booted "$APP" | awk -F': ' '{print $2}'
}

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

pid="$(launch)"
echo "Launched $APP (PID $pid), attaching as $(whoami)"
if "$PYTHON" -c "$PROBE" "$pid"; then
  exit 0
fi

# denials of task_for_pid or code signing, and crashes, are logged by the kernel, AMFI and taskgated
echo "::group::System log of the failed attach"
sudo log show --last 2m --style compact \
  --predicate 'process == "kernel" OR process == "amfid" OR process == "taskgated" OR process == "taskgated-helper" OR eventMessage CONTAINS[c] "frida" OR eventMessage CONTAINS[c] "MASTestApp"' |
  tail -n 200
echo "::endgroup::"

pid="$(launch)"
echo "::warning::Frida can't attach to $APP as $(whoami); trying as root (PID $pid)"
if sudo "$PYTHON" -c "$PROBE" "$pid"; then
  echo "::warning::Frida attaches to $APP as root only"
fi
exit 1
