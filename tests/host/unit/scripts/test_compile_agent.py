from __future__ import annotations

import importlib.util
from pathlib import Path
from unittest.mock import patch

import pytest

SCRIPT = Path(__file__).resolve().parents[4] / "scripts" / "compile_agent.py"
spec = importlib.util.spec_from_file_location("compile_agent", SCRIPT)
assert spec is not None and spec.loader is not None
compile_agent_script = importlib.util.module_from_spec(spec)
spec.loader.exec_module(compile_agent_script)
compile_agent = compile_agent_script.compile_agent
main = compile_agent_script.main
AGENT_DIR = SCRIPT.parents[1] / "frooky" / "agent"


class TestCompileAgent:
    @patch("shutil.which", return_value="/usr/bin/npm")
    @patch("subprocess.run")
    def test_compile_agent_dev(self, mock_run, _mock_which):
        compile_agent("dev")
        assert mock_run.call_count == 3
        mock_run.assert_any_call(["/usr/bin/npm", "ci"], cwd=AGENT_DIR, check=True)
        mock_run.assert_any_call(["/usr/bin/npm", "run", "build:dev:android"], cwd=AGENT_DIR, check=True)
        mock_run.assert_any_call(["/usr/bin/npm", "run", "build:dev:ios"], cwd=AGENT_DIR, check=True)

    @patch("shutil.which", return_value="/usr/bin/npm")
    @patch("subprocess.run")
    def test_compile_agent_prod(self, mock_run, _mock_which):
        compile_agent("prod")
        assert mock_run.call_count == 3
        mock_run.assert_any_call(["/usr/bin/npm", "ci"], cwd=AGENT_DIR, check=True)
        mock_run.assert_any_call(["/usr/bin/npm", "run", "build:prod:android"], cwd=AGENT_DIR, check=True)
        mock_run.assert_any_call(["/usr/bin/npm", "run", "build:prod:ios"], cwd=AGENT_DIR, check=True)

    @patch("shutil.which", return_value=r"C:\Program Files\nodejs\npm.CMD")
    @patch("subprocess.run")
    def test_compile_agent_runs_npm_found_in_path(self, mock_run, mock_which):
        compile_agent("dev")
        mock_which.assert_called_once_with("npm")
        assert [call.args[0][0] for call in mock_run.call_args_list] == [r"C:\Program Files\nodejs\npm.CMD"] * 3

    @patch("shutil.which", return_value=None)
    def test_compile_agent_missing_npm(self, _mock_which):
        with pytest.raises(SystemExit, match=r"npm.*not found"):
            compile_agent("dev")

    @patch("pathlib.Path.is_dir", return_value=False)
    def test_compile_agent_missing_dir(self, _mock_is_dir):
        with pytest.raises(SystemExit, match="Agent directory not found"):
            compile_agent("dev")

    @patch.object(compile_agent_script, "compile_agent")
    def test_main_default_dev(self, mock_compile, monkeypatch):
        monkeypatch.setattr("sys.argv", ["compile_agent.py"])
        main()
        mock_compile.assert_called_once_with("dev")

    @patch.object(compile_agent_script, "compile_agent")
    def test_main_explicit_dev(self, mock_compile, monkeypatch):
        monkeypatch.setattr("sys.argv", ["compile_agent.py", "--dev"])
        main()
        mock_compile.assert_called_once_with("dev")

    @patch.object(compile_agent_script, "compile_agent")
    def test_main_prod(self, mock_compile, monkeypatch):
        monkeypatch.setattr("sys.argv", ["compile_agent.py", "--prod"])
        main()
        mock_compile.assert_called_once_with("prod")
