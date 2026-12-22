#!/usr/bin/env bash
# Manage host-side adb, Appium, and macOS iOS discovery + USB Gadget relays (plus Linux Docker bridge relays) for the devcontainer.
# Always run on the host: .devcontainer/host-services.sh {status|start|stop|restart|check} [--lan]
# --lan (start and restart): adb and Appium listen on all interfaces, for other machines in a trusted network.
set -uo pipefail

if [ -f /.dockerenv ]; then
  echo "ERROR: Run this script on the host, not inside the devcontainer." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

ADB_PORT="${ADB_PORT:-5037}"
APPIUM_PORT="${APPIUM_PORT:-4723}"
IOS_DISCOVERY_PORT="${IOS_DISCOVERY_PORT:-4724}"
PORTS=("$ADB_PORT" "$APPIUM_PORT")

# Match the major versions pinned in .github/scripts/{android,ios}/install-appium.sh
APPIUM_VERSION="4"
UIAUTOMATOR2_VERSION="^10"
XCUITEST_VERSION="^13"
FRIDA_VERSION="$(awk '/^name = "frida"$/{found=1; next} found && /^version = "/{gsub(/^version = "|"$|\r/, ""); print; exit}' "$REPO_ROOT/uv.lock" 2>/dev/null || true)"
FRIDA_VERSION="${FRIDA_VERSION:-17.32.1}"

TMP_BASE="${TMPDIR:-/tmp}"
LOG_DIR="${TMP_BASE%/}/frooky"
PID_DIR="$LOG_DIR/pid"

HOST_OS="$(uname -s)"
IS_LINUX=false
IS_MACOS=false
GATEWAY=""
if [ "$HOST_OS" = "Linux" ]; then
  IS_LINUX=true
  GATEWAY=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
  GATEWAY="${GATEWAY:-172.17.0.1}"
elif [ "$HOST_OS" = "Darwin" ]; then
  IS_MACOS=true
fi

LAN=false
LAN_IP=""
if [ "$IS_LINUX" = true ]; then
  LAN_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -nE 's/.* src ([0-9.]+).*/\1/p')
elif [ "$IS_MACOS" = true ]; then
  LAN_IP=$(ipconfig getifaddr "$(route -n get default 2>/dev/null | awk '/interface:/{print $2}')" 2>/dev/null || true)
fi

listening() {
  (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null
}

on_lan() {
  [ -n "$LAN_IP" ] && listening "$LAN_IP" "$1"
}

report_lan() {
  local name=$1 port=$2
  if on_lan "$port"; then
    echo "$name: open to the network ($LAN_IP:$port), without authentication"
  elif [ "$LAN" = true ] && listening 127.0.0.1 "$port"; then
    echo "WARNING: $name only listens on 127.0.0.1:$port. Run: .devcontainer/host-services.sh restart --lan" >&2
    echo "  If that doesn't help, stop the $name that another program started (e.g. Android Studio)." >&2
  fi
}

warn_missing_adb() {
  echo "WARNING: adb not found on PATH." >&2
  if [ "$IS_MACOS" = true ]; then
    echo "  Install Android platform-tools on the host (e.g. Android Studio or: brew install android-platform-tools)." >&2
  else
    echo "  Install Android platform-tools on the host (e.g. Android Studio or: sudo apt install adb)." >&2
  fi
}

warn_missing_socat() {
  echo "WARNING: socat not found on PATH." >&2
  echo "  Install socat on the host (e.g.: sudo apt install socat)." >&2
}

warn_missing_appium() {
  echo "WARNING: appium not found on PATH." >&2
  echo "  Install Appium and its drivers on the host (requires Node.js ^22.22.2, ^24.15.0 or >=26):" >&2
  echo "    npm install -g \"appium@${APPIUM_VERSION}\"" >&2
  echo "    appium driver install \"uiautomator2@${UIAUTOMATOR2_VERSION}\"" >&2
  if [ "$IS_MACOS" = true ]; then
    echo "    appium driver install \"xcuitest@${XCUITEST_VERSION}\"" >&2
  fi
}

warn_missing_gum_graft() {
  local arch="arm64"
  [ "$(uname -m)" = "x86_64" ] && arch="x86_64"
  echo "WARNING: gum-graft not found on PATH (needed on macOS to build iOS target apps for physical devices)." >&2
  echo "  Download gum-graft-${FRIDA_VERSION}-macos-${arch}.xz from https://github.com/frida/frida/releases/tag/${FRIDA_VERSION}," >&2
  echo "  extract it as 'gum-graft', chmod +x, and place it on PATH (e.g. /usr/local/bin or /opt/homebrew/bin)." >&2
}

driver_installed() {
  local driver=$1 list=$2
  [[ "$list" == *"\"$driver\":"* ]] || [[ "$list" == *"$driver@"* ]]
}

check_appium_drivers() {
  command -v appium >/dev/null 2>&1 || return 1

  local installed err
  if ! installed=$(appium driver list --installed --json 2>/dev/null); then
    if ! err=$(appium driver list --installed 2>&1); then
      echo "WARNING: 'appium driver list --installed' failed (Appium ${APPIUM_VERSION} requires Node.js ^22.22.2, ^24.15.0 or >=26):" >&2
      printf '  %s\n' "$err" >&2
      return 1
    fi
    installed="$err"
  fi

  local missing="" present=""
  local need_uiautomator2=false need_xcuitest=false

  if driver_installed uiautomator2 "$installed"; then
    present="${present:+$present, }uiautomator2"
  else
    missing="${missing:+$missing, }uiautomator2"
    need_uiautomator2=true
  fi

  if [ "$IS_MACOS" = true ]; then
    if driver_installed xcuitest "$installed"; then
      present="${present:+$present, }xcuitest"
    else
      missing="${missing:+$missing, }xcuitest"
      need_xcuitest=true
    fi
  fi

  if [ -n "$present" ]; then
    echo "appium drivers: $present"
  fi

  if [ -n "$missing" ]; then
    echo "WARNING: Missing Appium driver(s): $missing (checked via 'appium driver list --installed')." >&2
    echo "  Install on the host:" >&2
    [ "$need_uiautomator2" = true ] && echo "    appium driver install \"uiautomator2@${UIAUTOMATOR2_VERSION}\"" >&2
    [ "$need_xcuitest" = true ] && echo "    appium driver install \"xcuitest@${XCUITEST_VERSION}\"" >&2
    if listening 127.0.0.1 "$APPIUM_PORT"; then
      echo "  Then restart Appium so it loads the new driver(s):" >&2
      echo "    .devcontainer/host-services.sh restart" >&2
    fi
    return 1
  fi
  return 0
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
  for _ in {1..20}; do
    # shellcheck disable=SC2086
    kill -0 $alive 2>/dev/null || break
    sleep 0.1
  done
  # shellcheck disable=SC2086
  kill -9 $alive 2>/dev/null || true
  echo "$name: stopped"
}

do_check() {
  local ok=true
  if ! command -v adb >/dev/null 2>&1; then
    warn_missing_adb
    ok=false
  fi
  if ! command -v appium >/dev/null 2>&1; then
    warn_missing_appium
    ok=false
  elif ! check_appium_drivers; then
    ok=false
  fi
  if [ "$IS_MACOS" = true ]; then
    if listening 127.0.0.1 "$IOS_DISCOVERY_PORT"; then
      echo "ios-discovery: running (127.0.0.1:$IOS_DISCOVERY_PORT)"
    else
      echo "ios-discovery: stopped (127.0.0.1:$IOS_DISCOVERY_PORT)"
    fi
    if command -v gum-graft >/dev/null 2>&1; then
      echo "gum-graft: $(command -v gum-graft)"
    else
      warn_missing_gum_graft
    fi
  fi
  if [ "$IS_LINUX" = true ] && ! command -v socat >/dev/null 2>&1; then
    warn_missing_socat
    ok=false
  fi
  [ "$ok" = true ]
}

do_status() {
  if listening 127.0.0.1 "$ADB_PORT"; then
    echo "adb: running (127.0.0.1:$ADB_PORT)"
  else
    echo "adb: stopped (127.0.0.1:$ADB_PORT)"
    command -v adb >/dev/null 2>&1 || warn_missing_adb
  fi
  report_lan adb "$ADB_PORT"

  if listening 127.0.0.1 "$APPIUM_PORT"; then
    echo "appium: running (127.0.0.1:$APPIUM_PORT)"
  else
    echo "appium: stopped (127.0.0.1:$APPIUM_PORT)"
  fi
  report_lan appium "$APPIUM_PORT"

  if ! command -v appium >/dev/null 2>&1; then
    warn_missing_appium
  else
    check_appium_drivers || true
  fi

  if [ "$IS_MACOS" = true ]; then
    if listening 127.0.0.1 "$IOS_DISCOVERY_PORT"; then
      echo "ios-discovery: running (127.0.0.1:$IOS_DISCOVERY_PORT)"
    else
      echo "ios-discovery: stopped (127.0.0.1:$IOS_DISCOVERY_PORT)"
    fi
    if command -v gum-graft >/dev/null 2>&1; then
      echo "gum-graft: $(command -v gum-graft)"
    else
      warn_missing_gum_graft
    fi
  fi

  if [ "$IS_LINUX" = true ]; then
    for port in "${PORTS[@]}"; do
      if listening "$GATEWAY" "$port"; then
        echo "relay-$port: running ($GATEWAY:$port -> 127.0.0.1:$port)"
      else
        echo "relay-$port: stopped ($GATEWAY:$port -> 127.0.0.1:$port)"
      fi
    done
    command -v socat >/dev/null 2>&1 || warn_missing_socat
  fi
}

do_start() {
  local appium_address=127.0.0.1 adb_command=(adb -P "$ADB_PORT")
  if [ "$LAN" = true ]; then
    appium_address=0.0.0.0
    adb_command=(adb -a -P "$ADB_PORT")
  fi

  if listening 127.0.0.1 "$ADB_PORT"; then
    echo "adb: already running (127.0.0.1:$ADB_PORT)"
  elif ! command -v adb >/dev/null 2>&1; then
    warn_missing_adb
  elif env -u ADB_SERVER_SOCKET "${adb_command[@]}" start-server </dev/null >/dev/null 2>&1 \
       && listening 127.0.0.1 "$ADB_PORT"; then
    echo "adb: started (127.0.0.1:$ADB_PORT)"
  else
    echo "WARNING: failed to start adb on 127.0.0.1:$ADB_PORT" >&2
  fi
  report_lan adb "$ADB_PORT"

  if ! listening 127.0.0.1 "$APPIUM_PORT" && ! command -v appium >/dev/null 2>&1; then
    warn_missing_appium
  else
    spawn appium 127.0.0.1 "$APPIUM_PORT" \
      appium --address "$appium_address" --port "$APPIUM_PORT" --allow-insecure=uiautomator2:adb_shell
    if ! command -v appium >/dev/null 2>&1; then
      warn_missing_appium
    else
      check_appium_drivers || true
    fi
  fi
  report_lan appium "$APPIUM_PORT"

  if [ "$IS_MACOS" = true ]; then
    if ! command -v gum-graft >/dev/null 2>&1; then
      warn_missing_gum_graft
    fi
    if command -v xcrun >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
      spawn ios-discovery 127.0.0.1 "$IOS_DISCOVERY_PORT" \
        python3 "$REPO_ROOT/scripts/device_lib/_ios_host_discovery.py" --host 127.0.0.1 --port "$IOS_DISCOVERY_PORT"
    fi
  fi

  if [ "$IS_LINUX" = true ]; then
    if ! command -v socat >/dev/null 2>&1; then
      warn_missing_socat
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

  if [ "$IS_MACOS" = true ]; then
    stop_proc ios-discovery "[_]ios_host_discovery\\.py.*--port $IOS_DISCOVERY_PORT"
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
  echo "Usage: $0 {status|stop|check}" >&2
  echo "       $0 {start|restart} [--lan]   # --lan: adb and Appium listen on all interfaces (trusted networks only)" >&2
  exit 1
}

[ $# -ge 1 ] || usage
ACTION="${1#--}"
if [ $# -eq 2 ] && [ "$2" = "--lan" ] && [[ "$ACTION" =~ ^(start|restart)$ ]]; then
  LAN=true
elif [ $# -ne 1 ]; then
  usage
fi
if [ "$LAN" = true ] && [ -z "$LAN_IP" ]; then
  echo "ERROR: --lan found no network address: is this machine connected to a network?" >&2
  exit 1
fi

case "$ACTION" in
  status)  do_status ;;
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_stop; do_start ;;
  check)   do_check ;;
  *)       usage ;;
esac
