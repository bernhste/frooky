#!/usr/bin/env bash
# Prints the crash report of a process of the Mac or of the iOS Simulator: its exception and the frames of the crashed
# thread, then the whole report in a collapsed group. $1 is the process's PID (e.g. 4858) or name (e.g. MASTestApp),
# $2 an optional folder to copy the report to, e.g. for a workflow artifact.
# ReportCrash writes the report a few seconds after the crash, so this waits for it, up to REPORT_TIMEOUT seconds.
set -uo pipefail

PROCESS="$1"
COPY_TO="${2:-}"
REPORT_TIMEOUT=60

# the Mac's reports of the user and of the system, and the simulators' own
REPORT_DIRS=(
  "$HOME/Library/Logs/DiagnosticReports"
  /Library/Logs/DiagnosticReports
  "$HOME"/Library/Developer/CoreSimulator/Devices/*/data/Library/Logs/CrashReporter
)

# .ips: a JSON header line, then the JSON report with e.g. `"pid" : 4858,` and `"procName" : "MASTestApp",`;
# .crash: text with e.g. `Process:  MASTestApp [4858]`
if [[ "$PROCESS" =~ ^[0-9]+$ ]]; then
  pattern="\"pid\" ?: ?$PROCESS,|^Process: .*\\[$PROCESS\\]"
else
  pattern="\"procName\" ?: ?\"$PROCESS\"|^Process: +$PROCESS \\["
fi

SUMMARY='
import json, sys
text = open(sys.argv[1], errors="replace").read()
_, _, body = text.partition("\n")
try:
    report = json.loads(body)
except ValueError:
    sys.exit(0)  # a .crash text report: the whole report follows
images = report.get("usedImages", [])
print("Exception:", json.dumps(report.get("exception")), json.dumps(report.get("termination", {}).get("indicator")))
if "asi" in report:
    print("Application specific information:", json.dumps(report["asi"]))
thread_index = report["faultingThread"]
thread = report["threads"][thread_index]
print("Crashed thread %d: %s" % (thread_index, json.dumps(thread.get("queue") or thread.get("name"))))
for frame in thread.get("frames", [])[:40]:
    index = frame.get("imageIndex", -1)
    image = images[index] if 0 <= index < len(images) else {}
    if "symbol" in frame:
        where = "%s + %d" % (frame["symbol"], frame.get("symbolLocation", 0))
    else:
        where = "+ %s" % hex(frame.get("imageOffset", 0))
    print("  %s  %s" % (image.get("name", "???"), where))
'

reports=()
for _ in $(seq "$REPORT_TIMEOUT"); do
  # sudo: the system's folder isn't readable by every user. ReportCrash writes a report to a hidden file first, e.g.
  # `.MASTestApp-2026-12-05-231953.ips`, and renames it when done, so hidden files are skipped.
  while IFS= read -r report; do
    reports+=("$report")
  done < <(sudo -n find "${REPORT_DIRS[@]}" -type f \( -name '*.ips' -o -name '*.crash' \) ! -name '.*' -mmin -60 2>/dev/null |
    while IFS= read -r file; do sudo -n grep -qE "$pattern" "$file" 2>/dev/null && echo "$file"; done)
  [ "${#reports[@]}" -gt 0 ] && break
  sleep 1
done

if [ "${#reports[@]}" -eq 0 ]; then
  echo "No crash report of $PROCESS within $REPORT_TIMEOUT s in:"
  printf '  %s\n' "${REPORT_DIRS[@]}"
  exit 1
fi

for report in "${reports[@]}"; do
  echo "Crash report of $PROCESS: $report"
  sudo -n cat "$report" | python3 -c "$SUMMARY" /dev/stdin || true
  echo "::group::Crash report $report"
  sudo -n cat "$report"
  echo "::endgroup::"
  if [ -n "$COPY_TO" ]; then
    mkdir -p "$COPY_TO"
    sudo -n cp "$report" "$COPY_TO/" && sudo -n chown "$(whoami)" "$COPY_TO/$(basename "$report")"
  fi
done
