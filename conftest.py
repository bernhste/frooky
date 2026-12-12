from __future__ import annotations

import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parent


def _is_repo_root(entry: str) -> bool:
    try:
        return Path(entry or ".").resolve() == _ROOT
    except OSError:
        return False


# Keep the repo root at the end of sys.path so `tests.*` resolves while an installed `frooky` wheel takes precedence over `./frooky`.
sys.path[:] = [entry for entry in sys.path if not _is_repo_root(entry)] + [str(_ROOT)]

# shows the agent's frida-test suites (`frooky/agent/src/**/*.test.ts`) as pytest items under tests/agent/unit
pytest_plugins = ["tests.agent.unit.frida_test"]
