from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import lzma
import plistlib
import shutil
import subprocess
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

SCRIPT_PATH = Path(__file__).resolve().parents[4] / "tests" / "target-apps" / "ios" / "prepare_ios_build.py"
spec = importlib.util.spec_from_file_location("prepare_ios_build", SCRIPT_PATH)
assert spec and spec.loader
ios_build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ios_build)

DYLIB_BYTES = b"\xcf\xfa\xed\xfe mock gadget"
COMPRESSED_DYLIB = lzma.compress(DYLIB_BYTES)


def release_payload(asset: str, digest: str | None) -> dict:
    return {"assets": [{"name": asset, "digest": digest}]}


class TestFridaGadgetDownload:
    def test_reads_pinned_frida_version_from_uv_lock(self, tmp_path):
        uv_lock = tmp_path / "uv.lock"
        uv_lock.write_text('[[package]]\nname = "frida"\nversion = "17.31.1"\n', encoding="utf-8")

        assert ios_build.pinned_frida_version(uv_lock) == "17.31.1"

    @pytest.mark.parametrize(
        ("platform", "expected"),
        [
            ("simulator", "frida-gadget-17.31.1-ios-simulator-universal.dylib.xz"),
            ("device", "frida-gadget-17.31.1-ios-universal.dylib.xz"),
        ],
    )
    def test_selects_platform_specific_gadget_asset(self, platform, expected):
        assert ios_build.gadget_asset_name("17.31.1", platform) == expected

    def test_verifies_published_sha256_and_caches_dylib(self, tmp_path):
        asset = "frida-gadget-17.31.1-ios-simulator-universal.dylib.xz"
        digest = "sha256:" + hashlib.sha256(COMPRESSED_DYLIB).hexdigest()
        with (
            patch("urllib.request.urlopen", return_value=io.BytesIO(COMPRESSED_DYLIB)),
            patch.object(ios_build, "github_api", return_value=release_payload(asset, digest)),
        ):
            path = ios_build.download_gadget("17.31.1", "simulator", cache_dir=tmp_path)

        assert path == tmp_path / "frida-gadget-17.31.1-ios-simulator-universal.dylib"
        assert path.read_bytes() == DYLIB_BYTES

    def test_rejects_mismatched_sha256(self, tmp_path):
        asset = "frida-gadget-17.31.1-ios-universal.dylib.xz"
        with (
            patch("urllib.request.urlopen", return_value=io.BytesIO(COMPRESSED_DYLIB)),
            patch.object(ios_build, "github_api", return_value=release_payload(asset, "sha256:" + "0" * 64)),
        ):
            with pytest.raises(ios_build.BuildError, match="SHA-256"):
                ios_build.download_gadget("17.31.1", "device", cache_dir=tmp_path)


class TestConfigAndTeamId:
    def test_resolves_team_id_from_keychain_and_connected_udid_from_devicectl(self):
        devicectl_payload = {
            "result": {
                "devices": [
                    {
                        "hardwareProperties": {"platform": "iOS", "udid": "OLD-UNPLUGGED"},
                        "connectionProperties": {"tunnelState": "unavailable"},
                    },
                    {
                        "hardwareProperties": {"platform": "iOS", "udid": "00008110-0011223344556677"},
                        "connectionProperties": {"tunnelState": "available", "transportType": "wired"},
                    },
                ]
            }
        }

        def fake_run(cmd, **kwargs):
            if cmd[0] == "security":
                return MagicMock(stdout='  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Dev (AB12CD34EF)"\n')
            if cmd[:3] == ["xcrun", "devicectl", "list"]:
                Path(cmd[-1]).write_text(json.dumps(devicectl_payload), encoding="utf-8")
                return MagicMock(returncode=0)
            raise AssertionError(f"Unexpected command: {cmd}")

        with patch("subprocess.run", side_effect=fake_run):
            assert ios_build.resolve_team_id("<APPLE_TEAM_ID>") == "AB12CD34EF"
            assert ios_build.resolve_device_udid("<IOS_DEVICE_UDID>") == "00008110-0011223344556677"

    def test_gadget_config_uses_optional_for_simulator_and_required_for_device(self):
        sim = ios_build.gadget_config("simulator", "0.0.0.0", 27042)
        dev = ios_build.gadget_config("device", "0.0.0.0", 27042)

        assert sim["code_signing"] == "optional"
        assert sim["interaction"]["on_load"] == "resume"
        assert dev["code_signing"] == "required"


class TestFinalizeApp:
    def _make_app_bundle(self, tmp_path: Path) -> tuple[Path, Path]:
        app = tmp_path / "value-passing.app"
        app.mkdir()
        (app / "Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": "MASTestApp"}))
        (app / "MASTestApp").write_bytes(b"binary")
        staged = tmp_path / "stage" / "FridaGadget.dylib"
        staged.parent.mkdir()
        staged.write_bytes(DYLIB_BYTES)
        return app, staged

    def test_simulator_embeds_gadget_without_gum_graft(self, tmp_path):
        app, staged = self._make_app_bundle(tmp_path)

        def fake_run(cmd, **kwargs):
            if cmd[0] == "otool":
                return MagicMock(stdout="\t@rpath/FridaGadget.dylib (compatibility version 0.0.0)\n")
            return MagicMock(stdout="", returncode=0)

        with patch("subprocess.run", side_effect=fake_run) as run_mock:
            ios_build.finalize_app(platform="simulator", app_bundle=app, staged_gadget=staged)

        assert (app / "Frameworks" / "FridaGadget.dylib").read_bytes() == DYLIB_BYTES
        cfg = json.loads((app / "FridaGadget.config").read_text(encoding="utf-8"))
        assert cfg["code_signing"] == "optional"
        assert cfg["interaction"]["address"] == "127.0.0.1"
        assert not any("gum-graft" in str(call.args[0][0]) for call in run_mock.call_args_list)

    def test_rejects_gum_graft_on_simulator(self, tmp_path, monkeypatch, capsys):
        app, staged = self._make_app_bundle(tmp_path)

        with pytest.raises(ios_build.BuildError, match="Simulator does not need gum-graft"):
            ios_build.gadget_config("simulator", "127.0.0.1", 27042, gum_graft=True)

        with pytest.raises(ios_build.BuildError, match="Simulator does not need gum-graft"):
            ios_build.finalize_app(platform="simulator", app_bundle=app, staged_gadget=staged, gum_graft=True)

        monkeypatch.setattr("sys.argv", ["prepare_ios_build.py", "check-prereqs", "--platform", "simulator", "--gadget", "--enable-gum-graft"])
        assert ios_build.main() == 1
        assert "Simulator does not need gum-graft" in capsys.readouterr().err

    @pytest.mark.skipif(shutil.which("make") is None, reason="make not installed")
    def test_makefile_rejects_gum_graft_on_simulator(self):
        res = subprocess.run(
            ["make", "-n", "-C", str(SCRIPT_PATH.parent), "build", "TARGET_APP=value-passing", "GUM_GRAFT_ENABLED=1"],
            capture_output=True,
            text=True,
        )
        assert res.returncode != 0
        assert "iOS Simulator does not need gum-graft" in res.stderr

    def test_xcode16_debug_dylib_checks_and_signs_nested_dylibs(self, tmp_path):
        app, staged = self._make_app_bundle(tmp_path)
        debug_dylib = app / "MASTestApp.debug.dylib"
        debug_dylib.write_bytes(b"debug dylib")
        otool_targets: list[str] = []

        def fake_run(cmd, **kwargs):
            if cmd[0] == "otool":
                otool_targets.append(cmd[-1])
                return MagicMock(stdout="\t@rpath/FridaGadget.dylib\n" if cmd[-1] == str(debug_dylib) else "\t@rpath/MASTestApp.debug.dylib\n")
            return MagicMock(stdout="", returncode=0)

        with patch("subprocess.run", side_effect=fake_run) as run_mock:
            ios_build.finalize_app(platform="simulator", app_bundle=app, staged_gadget=staged)

        assert otool_targets == [str(debug_dylib)]
        signed = [call.args[0][-1] for call in run_mock.call_args_list if call.args[0][0] == "codesign"]
        assert str(debug_dylib) in signed
        assert str(app / "Frameworks" / "FridaGadget.dylib") in signed
        assert signed[-1] == str(app)

    def test_device_runs_gum_graft_and_resigns_with_extracted_entitlements(self, tmp_path):
        app, staged = self._make_app_bundle(tmp_path)

        def fake_run(cmd, **kwargs):
            if cmd[0] == "otool":
                return MagicMock(stdout="\t@rpath/FridaGadget.dylib\n")
            if cmd[:3] == ["codesign", "-d", "--entitlements"]:
                return MagicMock(stdout=b"<plist><dict/></plist>")
            if cmd[0] == "security":
                return MagicMock(stdout='  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Dev (AB12CD34EF)"\n')
            return MagicMock(stdout="", returncode=0)

        with (
            patch("shutil.which", return_value="/usr/local/bin/gum-graft"),
            patch("subprocess.run", side_effect=fake_run) as run_mock,
        ):
            ios_build.finalize_app(platform="device", app_bundle=app, staged_gadget=staged, address="0.0.0.0", team_id="AB12CD34EF")

        cfg = json.loads((app / "FridaGadget.config").read_text(encoding="utf-8"))
        assert cfg["code_signing"] == "required"
        assert cfg["interaction"]["address"] == "0.0.0.0"
        executed = [call.args[0] for call in run_mock.call_args_list]
        assert ["/usr/local/bin/gum-graft", "--ingest-function-starts", "--ingest-imports", str(app / "MASTestApp")] in executed

    def test_device_without_gum_graft_keeps_optional_code_signing_and_resigns(self, tmp_path):
        app, staged = self._make_app_bundle(tmp_path)

        def fake_run(cmd, **kwargs):
            if cmd[0] == "otool":
                return MagicMock(stdout="\t@rpath/FridaGadget.dylib\n")
            if cmd[:3] == ["codesign", "-d", "--entitlements"]:
                return MagicMock(stdout=b"<plist><dict/></plist>")
            if cmd[0] == "security":
                return MagicMock(stdout='  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Dev (AB12CD34EF)"\n')
            return MagicMock(stdout="", returncode=0)

        with patch("subprocess.run", side_effect=fake_run) as run_mock:
            ios_build.finalize_app(platform="device", app_bundle=app, staged_gadget=staged, team_id="AB12CD34EF", gum_graft=False)

        cfg = json.loads((app / "FridaGadget.config").read_text(encoding="utf-8"))
        assert cfg["code_signing"] == "optional"
        assert not any("gum-graft" in str(call.args[0][0]) for call in run_mock.call_args_list)
        assert any("--entitlements" in call.args[0] for call in run_mock.call_args_list if call.args[0][0] == "codesign")
