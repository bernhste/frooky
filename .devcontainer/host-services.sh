#!/usr/bin/env bash
# Manage host-side adb and Appium (plus Linux Docker bridge relays) for the devcontainer.
# Always run on the host: .devcontainer/host-services.sh {status|start|stop|restart}
set -uo pipefail

if [ -f /.dockerenv ]; then
  echo "ERROR: Run this script on the host, not inside the devcontainer." >&2
  exit 1
fi

ADB_PORT="${ADB_PORT:-5037}"
APPIUM_PORT="${APPIUM_PORT:-4723}"
PORTS=("$ADB_PORT" "$APPIUM_PORT")

TMP_BASE="${TMPDIR:-/tmp}"
LOG_DIR="${TMP_BASE%/}/frooky"
PID_DIR="$LOG_DIR/pid"

IS_LINUX=false
GATEWAY=""
if [ "$(uname -s)" = "Linux" ]; then
  IS_LINUX=true
  GATEWAY=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
  GATEWAY="${GATEWAY:-172.17.0.1}"
fi

listening() {
  (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null
}

spawn() {
  local name=$1 host=$2 port=$3
  shift 3

  if listening "$host" "$port"; then
    echo "$name: already running ($host:$port)"
    return 0
  fi

  if ! command -v "$1" >/dev/null 2>&1; then
    echo "WARNING: $1 not found on PATH; $name not started" >&2
    return 0
  fi

  mkdir -p "$LOG_DIR" "$PID_DIR"
  nohup "$@" </dev/null >"$LOG_DIR/$name.log" 2>&1 &
  local pid=$!
  echo "$pid" >"$PID_DIR/$name.pid"
  disown "$pid" 2>/dev/null || true

  local tries=300
  while ((tries-- > 0)); do
    if listening "$host" "$port"; then
      echo "$name: started (pid $pid, $host:$port)"
      return 0
    fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done

  kill "$pid" 2>/dev/null || true
  rm -f "$PID_DIR/$name.pid"
  echo "WARNING: $name failed to start on $host:$port (see $LOG_DIR/$name.log)" >&2
}

stop_proc() {
  local name=$1 pattern=$2 pids="" pid
  local pidfile="$PID_DIR/$name.pid"

  if [ -f "$pidfile" ]; then
    pid=$(cat "$pidfile")
    rm -f "$pidfile"
    if kill -0 "$pid" 2>/dev/null && [[ "$(ps -p "$pid" -o args= 2>/dev/null || true)" =~ $pattern ]]; then
      pids="$pid"
    fi
  fi
  pids="$pids $(pgrep -f "$pattern" 2>/dev/null || true)"

  local alive=""
  for pid in $pids; do
    kill -0 "$pid" 2>/dev/null && alive="$alive $pid"
  done
  if [ -z "$alive" ]; then
    echo "$name: not running"
    return 0
  fi

  # shellcheck disable=SC2086
  kill $alive 2>/dev/null || true
  local i
  for i in {1..20}; do
    # shellcheck disable=SC2086
    kill -0 $alive 2>/dev/null || break
    sleep 0.1
  done
  # shellcheck disable=SC2086
  kill -9 $alive 2>/dev/null || true
  echo "$name: stopped"
}

do_status() {
  if listening 127.0.0.1 "$ADB_PORT"; then
    echo "adb: running (127.0.0.1:$ADB_PORT)"
  else
    echo "adb: stopped (127.0.0.1:$ADB_PORT)"
  fi

  if listening 127.0.0.1 "$APPIUM_PORT"; then
    echo "appium: running (127.0.0.1:$APPIUM_PORT)"
  else
    echo "appium: stopped (127.0.0.1:$APPIUM_PORT)"
  fi

  if [ "$IS_LINUX" = true ]; then
    for port in "${PORTS[@]}"; do
      if listening "$GATEWAY" "$port"; then
        echo "relay-$port: running ($GATEWAY:$port -> 127.0.0.1:$port)"
      else
        echo "relay-$port: stopped ($GATEWAY:$port -> 127.0.0.1:$port)"
      fi
    done
  fi
}

do_start() {
  if listening 127.0.0.1 "$ADB_PORT"; then
    echo "adb: already running (127.0.0.1:$ADB_PORT)"
  elif ! command -v adb >/dev/null 2>&1; then
    echo "WARNING: adb not found on PATH; adb not started" >&2
  elif env -u ADB_SERVER_SOCKET adb -P "$ADB_PORT" start-server </dev/null >/dev/null 2>&1 \
       && listening 127.0.0.1 "$ADB_PORT"; then
    echo "adb: started (127.0.0.1:$ADB_PORT)"
  else
    echo "WARNING: failed to start adb on 127.0.0.1:$ADB_PORT" >&2
  fi

  spawn appium 127.0.0.1 "$APPIUM_PORT" \
    appium --address 127.0.0.1 --port "$APPIUM_PORT" --allow-insecure=uiautomator2:adb_shell

  if [ "$IS_LINUX" = true ]; then
    if ! command -v socat >/dev/null 2>&1; then
      echo "WARNING: socat not found on PATH; Docker bridge relays not started" >&2
    else
      for port in "${PORTS[@]}"; do
        spawn "relay-$port" "$GATEWAY" "$port" \
          socat "TCP-LISTEN:$port,reuseaddr,fork,bind=$GATEWAY" "TCP:127.0.0.1:$port"
      done
    fi
  fi
}

do_stop() {
  if [ "$IS_LINUX" = true ]; then
    for port in "${PORTS[@]}"; do
      stop_proc "relay-$port" "[s]ocat TCP-LISTEN:$port,"
    done
  fi

  stop_proc appium "[a]ppium.*--port $APPIUM_PORT"

  if listening 127.0.0.1 "$ADB_PORT"; then
    if command -v adb >/dev/null 2>&1 && env -u ADB_SERVER_SOCKET adb -P "$ADB_PORT" kill-server </dev/null >/dev/null 2>&1; then
      echo "adb: stopped"
    else
      echo "WARNING: could not stop adb on 127.0.0.1:$ADB_PORT" >&2
    fi
  else
    echo "adb: not running"
  fi
}

usage() {
  echo "Usage: $0 {status|start|stop|restart}" >&2
  exit 1
}

[ $# -eq 1 ] || usage

case "${1#--}" in
  status)  do_status ;;
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_stop; do_start ;;
  *)       usage ;;
esac
