#!/usr/bin/env bash
# Runs the agent tests and then the host's integration tests on the booted emulator, also if the agent tests fail, so
# one run reports the failures of both.
set -uo pipefail

scripts="$(dirname "$0")"

bash "$scripts/run-agent-tests.sh"
agent_status=$?

# the integration tests start the app themselves; a failed agent run can leave it hanging
adb shell am force-stop value_passing_java.frooky.target.app

# only now, so that Appium takes no CPU time from the agent tests
bash "$scripts/start-appium.sh" &&
  python scripts/devices.py test-integration --platform android -- --report-log=test-results-android.json
integration_status=$?

echo "Agent tests: exit $agent_status, integration tests: exit $integration_status"
[ "$agent_status" -eq 0 ] && [ "$integration_status" -eq 0 ]
