from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from frooky.runner.config import load_hook_config

REPOSITORY = Path(__file__).parents[4]

HOOK_FILE = """
hookCollections:
  - module: libc.so
    hooks:
      - symbol: f
        params:
          - [uint64_t, mask, { set: 0xffffffffffffffff }]
          - ["int64_t *", ids, { set: [1, -9007199254740993, +9007199254740993] }]
          - [int64_t, small, { set: 9007199254740991 }]
          - [uint64_t, named, { decoder: { constant: { set: 0x20000000000000 } } }]
        returns: [uint64_t, { set: 9223372036854775807 }]
"""


def test_large_integers_of_set_reach_the_agent_exactly(tmp_path: Path) -> None:
    path = tmp_path / "hooks.yaml"
    path.write_text(HOOK_FILE)
    hook = load_hook_config(path)["hookCollections"][0]["hooks"][0]
    settings = [param[2] for param in hook["params"]]
    assert settings[0]["set"] == {"$integer": "18446744073709551615"}
    assert settings[1]["set"] == [1, {"$integer": "-9007199254740993"}, {"$integer": "9007199254740993"}]
    assert settings[2]["set"] == 9007199254740991
    assert settings[3] == {"decoder": {"constant": {"set": 2**53}}}
    assert hook["returns"][1]["set"] == {"$integer": "9223372036854775807"}


@pytest.mark.skipif(shutil.which("node") is None or not (REPOSITORY / "frooky/agent/node_modules/js-yaml").exists(), reason="needs Node.js and the agent's packages")
def test_the_build_of_a_standalone_agent_reads_them_like_the_host(tmp_path: Path) -> None:
    text = HOOK_FILE
    path = tmp_path / "hooks.yaml"
    path.write_text(text)
    script = f"""
        import {{ loadYaml }} from {json.dumps((REPOSITORY / "frooky" / "agent" / "setIntegers.js").as_uri())};
        let input = "";
        for await (const chunk of process.stdin) input += chunk;
        console.log(JSON.stringify(loadYaml(input)));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", script], input=text, capture_output=True, text=True, check=True)
    assert json.loads(result.stdout) == load_hook_config(path)
