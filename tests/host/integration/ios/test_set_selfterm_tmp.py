from __future__ import annotations

import os
from pathlib import Path

import pytest

SELF_TERMINATING_APP = "self-terminating"

# No -l script: set the native check and the Objective-C check to a value that passes.
SET_HOOKS = """\
hookCollections:
  - module: MASTestApp*
    hooks:
      - symbol: is_tampered
        returns: [int, { set: 0 }]
  - objcClass: MastgSelfCheck
    hooks:
      - method: "-isTampered"
        returns: { set: false }
"""


def _without_whitespace(output):
    return "".join(output.split())


@pytest.mark.skipif(not os.environ.get("IOS_WDA_URL"), reason="needs a Frida Gadget that holds the app at launch")
@pytest.mark.parametrize("platform", ["ios"], indirect=True)
def test_set_keeps_the_self_terminating_app_alive(run_frooky_on_waiting_gadget, find_matched_events):
    output, code = run_frooky_on_waiting_gadget(SET_HOOKS, SELF_TERMINATING_APP, frooky_args=["-v"])

    report = _without_whitespace(output)
    Path("/tmp/claude-1000/-workspaces-frooky/851f248d-2d20-4aa0-85c2-7369ac48a99e/scratchpad/ios-selfterm.log").write_text(output)
    native = find_matched_events({"symbol": "is_tampered", "returnValue": {"originalValue": 1, "setValue": 0}})
    objc = find_matched_events({"objcClass": "MastgSelfCheck", "method": "isTampered", "returnValue": {"originalValue": True, "setValue": False}})
    assert code == 0, output
    assert "Theapptriestoenditself" not in report, output
    assert len(native) == 1, output
    assert len(objc) >= 1, output
