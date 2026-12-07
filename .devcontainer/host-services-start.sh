#!/usr/bin/env bash
set -euo pipefail

APPIUM_PORT=4723
FRIDA_PORT=27042
ADB_PORT=5037
PORTS=("$APPIUM_PORT" "$FRIDA_PORT" "$ADB_PORT")
START_TIMEOUT=60   # seconds a spawned service gets to listen on its port

TMP_BASE="${TMPDIR:-/tmp}"
LOG_DIR="${TMP_BASE%/}/frooky"        # macOS TMPDIR has a trailing slash
PID_DIR="$LOG_DIR/pid"
mkdir -p "$LOG_DIR" "$PID_DIR"

cat <<EOF
┌──────────────────────────────────────────────────────────┐
│  frooky host services - run on the HOST, used by tests   │
├──────────────────────────────────────────────────────────┤
$(printf '│    %-13s %-6s %-32s │\n' adb          ":$ADB_PORT"    "device access, owns USB")
$(printf '│    %-13s %-6s %-32s │\n' appium       ":$APPIUM_PORT" "UI automation")
$(printf '│    %-13s %-6s %-32s │\n' frida-server ":$FRIDA_PORT"  "instrumentation")
└──────────────────────────────────────────────────────────┘
EOF

listening() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null; }

# true if pid's command line looks like the named service (avoids claiming unrelated listeners)
matches_service() {
  local name=$1 pid=$2 cmd
  cmd=$(ps -p "$pid" -o args= 2>/dev/null || true)
  case "$name" in
    relay-*)      [[ "$cmd" =~ socat ]] ;;
    frida-server) [[ "$cmd" =~ frida ]] ;;
    *)            [[ "$cmd" =~ $name ]] ;;
  esac
}

# echoes the pid if the recorded process is alive and matches the service, else clears the stale file
running() {
  local name=$1 pidfile="$PID_DIR/$1.pid" pid
  [ -f "$pidfile" ] || return 1
  pid=$(cat "$pidfile")
  if kill -0 "$pid" 2>/dev/null && matches_service "$name" "$pid"; then
    echo "$pid"
    return 0
  fi
  rm -f "$pidfile"
  return 1
}

# initializeCommand blocks VS Code until it returns -> everything detaches
spawn() {
  local name=$1 endpoint=$2; shift 2
  local host=${endpoint%:*} port=${endpoint##*:} pid

  if pid=$(running "$name"); then
    echo "$name (pid $pid) already running on $endpoint"
    return 0
  fi

  if listening "$host" "$port"; then
    if pid=$(lsof -t -i :"$port" -sTCP:LISTEN 2>/dev/null | head -n1) && [ -n "$pid" ]; then
      if matches_service "$name" "$pid"; then
        echo "$pid" >"$PID_DIR/$name.pid"
        echo "$name (pid $pid) already running on $endpoint"
      else
        local holder
        holder=$(ps -p "$pid" -o comm= 2>/dev/null || echo "unknown")
        echo "ERROR: $endpoint is in use by $holder (pid $pid), not $name - $name not started" >&2
        echo "       If this is VS Code port forwarding, remove port $port in the Ports panel." >&2
      fi
    else
      echo "WARNING: $endpoint is already in use by an unknown process - $name not started" >&2
    fi
    return 0
  fi

  if ! command -v "$1" >/dev/null 2>&1; then
    echo "ERROR: $1 not installed or not on PATH - $name not started" >&2
    return 0
  fi

  nohup "$@" >"$LOG_DIR/$name.log" 2>&1 &
  pid=$!
  echo "$pid" >"$PID_DIR/$name.pid"
  disown

  # Appium needs several seconds to load its drivers and can still exit after that, e.g. on an
  # unsupported Node version, so wait for the port rather than only checking that the process exists
  local tries=$((START_TIMEOUT * 10))
  while ((tries-- > 0)); do
    if listening "$host" "$port"; then
      echo "$name (pid $pid) started and listening on $endpoint"
      return 0
    fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done

  if kill -0 "$pid" 2>/dev/null; then
    echo "ERROR: $name (pid $pid) not listening on $endpoint after ${START_TIMEOUT}s, see $LOG_DIR/$name.log" >&2
  else
    rm -f "$PID_DIR/$name.pid"
    echo "ERROR: $name exited during start-up, see $LOG_DIR/$name.log" >&2
  fi
  tail -n 15 "$LOG_DIR/$name.log" >&2
}

# --- host services, loopback only ------------------------------------
# adb daemonizes itself, so no spawn()
if listening 127.0.0.1 "$ADB_PORT"; then
  echo "adb server already running on 127.0.0.1:$ADB_PORT"
elif ! command -v adb >/dev/null 2>&1; then
  echo "ERROR: adb not installed or not on PATH - adb server not started" >&2
elif adb start-server >/dev/null 2>&1; then
  pid=$(pgrep -f 'fork-server server' | head -n1)
  echo "adb server (pid ${pid:-?}) started and listening on 127.0.0.1:$ADB_PORT"
else
  echo "ERROR: adb start-server failed" >&2
fi

if command -v appium >/dev/null 2>&1 || listening 127.0.0.1 "$APPIUM_PORT"; then
  spawn appium "127.0.0.1:$APPIUM_PORT" \
    appium --address 127.0.0.1 \
           --port "$APPIUM_PORT" \
           --allow-insecure=uiautomator2:adb_shell
else
  cat >&2 <<EOF
WARNING: appium is not installed on the host or not on PATH - appium not started.
         The integration tests need it. Install it on the host with:
           npm install -g appium        # Appium 4, needs Node 22.22.2+; older Node: appium@3
           appium driver install uiautomator2
EOF
fi

spawn frida-server "127.0.0.1:$FRIDA_PORT" \
  frida-server -l "127.0.0.1:$FRIDA_PORT"

# --- linux only: relay docker bridge gateway -> loopback --------------
[ "$(uname -s)" = "Linux" ] || exit 0   # Docker Desktop reaches host loopback itself

GATEWAY=$(docker network inspect bridge \
  -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
GATEWAY=${GATEWAY:-172.17.0.1}

command -v socat >/dev/null || { echo "socat not installed on host" >&2; exit 1; }

for port in "${PORTS[@]}"; do
  spawn "relay-$port" "$GATEWAY:$port" socat \
    "TCP-LISTEN:$port,reuseaddr,fork,bind=$GATEWAY" \
    "TCP:127.0.0.1:$port"
done
