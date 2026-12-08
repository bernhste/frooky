from __future__ import annotations

import hashlib
import importlib.util
import io
import lzma
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

SCRIPTS = Path(__file__).resolve().parents[4] / "scripts"
# the script imports _devices from its own folder
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location("prepare_android_devices", SCRIPTS / "prepare_android_devices.py")
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)

BINARY = b"\x7fELF frida-server"
COMPRESSED = lzma.compress(BINARY)
ASSET = "frida-server-17.31.0-android-x86_64.xz"


def release(digest: str | None) -> dict:
    return {"assets": [{"name": ASSET, "digest": digest}]}


@pytest.fixture
def cache_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(prepare, "CACHE_DIR", tmp_path)
    return tmp_path


@pytest.fixture
def served():
    with patch("urllib.request.urlopen", return_value=io.BytesIO(COMPRESSED)) as urlopen:
        yield urlopen


class TestDownload:
    def test_keeps_a_download_with_the_published_sha256(self, cache_dir, served):
        with patch.object(prepare, "github_api", return_value=release("sha256:" + hashlib.sha256(COMPRESSED).hexdigest())):
            path = prepare.download("17.31.0", "x86_64")

        assert path.read_bytes() == BINARY

    def test_rejects_a_download_with_another_sha256(self, cache_dir, served):
        with patch.object(prepare, "github_api", return_value=release("sha256:" + "0" * 64)):
            with pytest.raises(prepare.PrepareError, match="but GitHub publishes"):
                prepare.download("17.31.0", "x86_64")

        assert list(cache_dir.iterdir()) == []

    def test_warns_for_a_release_without_published_sha256(self, cache_dir, served, capsys):
        with patch.object(prepare, "github_api", return_value=release(None)):
            prepare.download("17.31.0", "x86_64")

        assert "not verified" in capsys.readouterr().out

    def test_fails_if_the_sha256_cannot_be_read(self, cache_dir, served):
        with patch.object(prepare, "github_api", side_effect=OSError("HTTP Error 403: rate limit exceeded")):
            with pytest.raises(prepare.PrepareError, match="GITHUB_TOKEN"):
                prepare.download("17.31.0", "x86_64")


class TestGithubApi:
    def test_sends_github_token(self, monkeypatch):
        monkeypatch.setenv("GITHUB_TOKEN", "token123")
        with patch("urllib.request.urlopen", return_value=io.BytesIO(b"{}")) as urlopen:
            prepare.github_api("https://api.github.com/x")

        assert urlopen.call_args.args[0].get_header("Authorization") == "Bearer token123"


class TestEnsureInstalled:
    def device(self, files: dict[str, bytes]) -> MagicMock:
        """A device with these frida-server files in /data/local/tmp."""
        device = prepare.Device("emulator-5554")
        device.shell = MagicMock(side_effect=lambda cmd, root=False: "x86_64" if cmd.startswith("getprop") else " ".join(files) if cmd.startswith("ls ") else "17.31.0" if "--version" in cmd else "")
        device.sha256 = lambda path: hashlib.sha256(files[path]).hexdigest() if path in files else ""
        return device

    def test_uses_the_file_on_the_device_that_is_the_download(self, tmp_path):
        local = tmp_path / "frida-server"
        local.write_bytes(BINARY)
        device = self.device({"/data/local/tmp/frida-server-17.31.0": BINARY})

        with patch.object(prepare, "download", return_value=local), patch.object(prepare, "adb") as adb:
            path, _ = device.ensure_installed("17.31.0")

        assert path == "/data/local/tmp/frida-server-17.31.0"
        adb.assert_not_called()

    def test_pushes_the_download_over_another_file_that_reports_the_version(self, tmp_path):
        local = tmp_path / "frida-server"
        local.write_bytes(BINARY)
        files = {"/data/local/tmp/frida-server-17.31.0": b"not frida"}
        device = self.device(files)

        def push(serial, *args, **kwargs):
            files[args[2]] = local.read_bytes()
            return MagicMock(returncode=0)

        with patch.object(prepare, "download", return_value=local), patch.object(prepare, "adb", side_effect=push) as adb:
            path, message = device.ensure_installed("17.31.0")

        assert adb.call_args.args[1:] == ("push", str(local), "/data/local/tmp/frida-server-17.31.0")
        assert message.startswith("installed")


class TestVersion:
    @pytest.mark.parametrize("version", ["17.31.0", "16.0.0"])
    def test_accepts_frida_versions(self, version):
        assert prepare.VERSION_PATTERN.match(version)

    @pytest.mark.parametrize("version", ["17.31.0; reboot", "../17.31.0", "17.31", "latest"])
    def test_rejects_anything_else(self, version):
        assert not prepare.VERSION_PATTERN.match(version)

    def test_main_rejects_anything_else(self, monkeypatch):
        monkeypatch.setattr(sys, "argv", ["prepare_android_devices.py", "-s", "emulator-5554", "--frida-version", "17.31.0;reboot"])
        with pytest.raises(SystemExit, match="Not a frida version"):
            prepare.main()
