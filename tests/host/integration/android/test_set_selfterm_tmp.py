from __future__ import annotations

import json
from pathlib import Path

import pytest

HOOKS = """\
hookCollections:
  - module: libselfCheck.so
    settings:
      installEarly: true
    hooks:
      - symbol: is_tampered
        returns: [int, { set: 0 }]
  - javaClass: org.owasp.mastestapp.SelfCheck
    hooks:
      - method: isTampered
        returns: { set: false }
"""


@pytest.mark.parametrize("platform", ["android"], indirect=True)
def test_set_keeps_the_app_alive(run_frooky_spawn, tmp_path, output_file_path):
    run_frooky_spawn(HOOKS, "self-terminating", frooky_args=["-v"])
    events = [json.loads(line) for line in Path(output_file_path).read_text().splitlines() if line.strip()]
    Path("/tmp/claude-1000/-workspaces-frooky/851f248d-2d20-4aa0-85c2-7369ac48a99e/scratchpad/selfterm.json").write_text(json.dumps(events, indent=1))
    Path("/tmp/claude-1000/-workspaces-frooky/851f248d-2d20-4aa0-85c2-7369ac48a99e/scratchpad/selfterm.log").write_text((tmp_path / "frooky.log").read_text(encoding="utf-8"))
