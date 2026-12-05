#!/usr/bin/env bash
# Launches app $1 in the booted simulator under lldb, then runs the rest of the arguments, a command that attaches
# Frida to it, with `{pid}` replaced by the app's PID. When the app crashes, lldb prints the stop reason, the
# backtraces of all threads and the registers of the crashed one: which function of Frida's agent crashes it, also
# where no crash report gets written. Prints lldb's output and exits with the command's exit code.
#   debug-attach-crash.sh value_passing.frooky.target.app python probe.py {pid}
set -uo pipefail

APP="$1"
shift
# hang bounds only: lldb attaches in seconds, and the app crashes within seconds of the attach or not at all
LLDB_ATTACH_TIMEOUT=60
LLDB_EXIT_TIMEOUT=60

log="$(mktemp -t lldb)"

# as the runner's user: root would launch it in root's own, empty simulator set
pid="$(xcrun simctl launch --terminate-running-process booted "$APP" | awk -F': ' '{print $2}')"
if [ -z "$pid" ]; then
  echo "Could not launch $APP in the booted simulator" >&2
  exit 1
fi
echo "Launched $APP (PID $pid), attaching lldb"

# --batch with -k: the -k commands run when the app crashes, then lldb quits (its stdin is empty)
lldb --batch -p "$pid" \
  -o continue \
  -k "thread list" \
  -k "thread backtrace all" \
  -k "register read" \
  -k "image lookup -a \$pc" \
  -k "image list" \
  </dev/null >"$log" 2>&1 &
lldb_pid=$!

# lldb attached and let the app go on: the app is traced (`X` in ps's state, e.g. `SX`) and not stopped (`T`). lldb's
# log can't tell: it doesn't write `Process 4858 resuming` to the file while the app runs.
lldb_runs_app() {
  local state
  state="$(ps -o stat= -p "$pid" 2>/dev/null)"
  [[ "$state" == *X* && "$state" != *T* ]]
}
for _ in $(seq "$LLDB_ATTACH_TIMEOUT"); do
  lldb_runs_app && break
  kill -0 "$lldb_pid" 2>/dev/null || break
  sleep 1
done
if ! lldb_runs_app; then
  echo "lldb didn't attach to PID $pid or didn't let it run (state: $(ps -o stat= -p "$pid" 2>/dev/null || echo gone)):"
  cat "$log"
  kill "$lldb_pid" 2>/dev/null
  exit 1
fi

command=()
for arg in "$@"; do
  command+=("${arg//\{pid\}/$pid}")
done
echo "lldb runs the app, attaching Frida: ${command[*]}"
"${command[@]}"
status=$?

# lldb quits after its -k commands once the app crashed; if the app didn't crash, it keeps running
for _ in $(seq "$LLDB_EXIT_TIMEOUT"); do
  kill -0 "$lldb_pid" 2>/dev/null || break
  sleep 1
done
if kill -0 "$lldb_pid" 2>/dev/null; then
  echo "The app didn't crash within $LLDB_EXIT_TIMEOUT s of the attach"
  kill "$lldb_pid" 2>/dev/null
fi
wait "$lldb_pid" 2>/dev/null

echo "::group::lldb"
cat "$log"
echo "::endgroup::"
# the crashed thread of `thread backtrace all`: from e.g. `* thread #5, stop reason = EXC_BAD_ACCESS (code=1,
# address=0x0)` up to the next thread
awk '/^\* thread #/ { crashed = 1 } /^  thread #/ { crashed = 0 } crashed' "$log" | head -60
exit "$status"
