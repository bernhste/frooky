from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import lzma
from pathlib import Path
from unittest.mock import patch

import pytest

REPO_ROOT = Path(__file__).resolve().parents[4]

spec_android = importlib.util.spec_from_file_location(
    "prepare_android_build",
    REPO_ROOT / "tests" / "target-apps" / "android" / "prepare_android_build.py",
)
assert spec_android and spec_android.loader
android_build = importlib.util.module_from_spec(spec_android)
spec_android.loader.exec_module(android_build)

spec_target_apps = importlib.util.spec_from_file_location(
    "target_apps_cli",
    REPO_ROOT / "scripts" / "target_apps.py",
)
assert spec_target_apps and spec_target_apps.loader
target_apps_cli = importlib.util.module_from_spec(spec_target_apps)
spec_target_apps.loader.exec_module(target_apps_cli)

SO_BYTES = b"\x7fELF mock android gadget"
COMPRESSED_SO = lzma.compress(SO_BYTES)


class TestPrepareAndroidBuild:
    def test_stages_gadget_so_config_provider_manifest_and_gradle_block(self, tmp_path):
        build_dir = tmp_path / "build"
        main_dir = build_dir / "app" / "src" / "main"
        main_dir.mkdir(parents=True)
        (main_dir / "AndroidManifest.xml").write_text(
            '<manifest><application>\n        <activity android:name=".MainActivity" />\n    </application></manifest>\n',
            encoding="utf-8",
        )
        (build_dir / "app" / "build.gradle.kts").write_text('android {\n    namespace = "org.owasp.mastestapp"\n}\n', encoding="utf-8")

        digest = "sha256:" + hashlib.sha256(COMPRESSED_SO).hexdigest()
        release = {
            "assets": [
                {"name": "frida-gadget-17.31.1-android-arm64.so.xz", "digest": digest},
                {"name": "frida-gadget-17.31.1-android-x86_64.so.xz", "digest": digest},
            ]
        }
        cache_dir = tmp_path / "cache"

        with (
            patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(COMPRESSED_SO)),
            patch.object(android_build, "github_api", return_value=release),
        ):
            android_build.stage_gadget(
                build_dir=build_dir,
                address="0.0.0.0",
                port=27045,
                frida_version="17.31.1",
                cache_dir=cache_dir,
            )

        for abi in ("arm64-v8a", "x86_64"):
            abi_dir = main_dir / "jniLibs" / abi
            assert (abi_dir / "libfrida-gadget.so").read_bytes() == SO_BYTES
            cfg = json.loads((abi_dir / "libfrida-gadget.config.so").read_text(encoding="utf-8"))
            assert cfg["interaction"] == {"type": "listen", "address": "0.0.0.0", "port": 27045, "on_load": "resume"}

        provider = main_dir / "java" / "org" / "owasp" / "mastestapp" / "FrookyGadgetInitProvider.kt"
        assert 'System.loadLibrary("frida-gadget")' in provider.read_text(encoding="utf-8")
        assert "FrookyGadgetInitProvider" in (main_dir / "AndroidManifest.xml").read_text(encoding="utf-8")
        gradle = (build_dir / "app" / "build.gradle.kts").read_text(encoding="utf-8")
        assert "useLegacyPackaging = true" in gradle
        assert 'keepDebugSymbols += "**/libfrida-gadget*.so"' in gradle


class TestTargetAppsCli:
    def _setup_fake_android_tree(self, tmp_path: Path) -> Path:
        android_dir = tmp_path / "tests" / "target-apps" / "android"
        app_dir = android_dir / "value-passing-java"
        app_dir.mkdir(parents=True)
        (app_dir / "MastgTest.kt").write_text("class MastgTest", encoding="utf-8")
        (android_dir / "Makefile").write_text("# makefile", encoding="utf-8")
        (android_dir / "prepare_android_build.py").write_text("# prep", encoding="utf-8")
        return android_dir

    def test_uses_build_cache_invalidation_on_gadget_toggle_and_clean_flag(self, tmp_path, monkeypatch):
        android_dir = self._setup_fake_android_tree(tmp_path)
        monkeypatch.setattr(target_apps_cli, "ROOT", tmp_path)
        monkeypatch.setattr(target_apps_cli, "ANDROID_DIR", android_dir)
        monkeypatch.setattr(target_apps_cli, "pinned_frida_version", lambda: "17.31.1")
        monkeypatch.setattr(target_apps_cli, "base_repo_commit", lambda platform, app: "deadbeef1234")

        calls: list[tuple[str, str, list[str]]] = []

        def fake_make(cwd, target, app, make_vars=None):
            calls.append((target, app, list(make_vars or [])))
            if target == "build":
                dist = android_dir / "dist"
                dist.mkdir(parents=True, exist_ok=True)
                (dist / f"{app}.apk").write_bytes(f"apk-{make_vars}".encode("utf-8"))
            return 0

        monkeypatch.setattr(target_apps_cli, "_run_make", fake_make)

        # First build without Gadget populates dist + stamp.
        args_plain = target_apps_cli.build_parser().parse_args(["build", "-p", "android"])
        assert target_apps_cli.cmd_build(args_plain) == 0
        assert calls == [("build", "value-passing-java", ["GADGET=0", "GADGET_ADDRESS=127.0.0.1", "GADGET_PORT=27042"])]

        # Second identical build hits the cache without calling make.
        calls.clear()
        assert target_apps_cli.cmd_build(args_plain) == 0
        assert calls == []

        # Toggling --gadget invalidates the stamp and rebuilds without cleaning Gradle intermediates.
        args_gadget = target_apps_cli.build_parser().parse_args(["build", "-p", "android", "--gadget"])
        assert target_apps_cli.cmd_build(args_gadget) == 0
        assert calls == [("build", "value-passing-java", ["GADGET=1", "GADGET_ADDRESS=127.0.0.1", "GADGET_PORT=27042"])]

        # Passing -c/--clean cleans first and rebuilds even when cached.
        calls.clear()
        args_clean = target_apps_cli.build_parser().parse_args(["build", "-p", "android", "--gadget", "-c"])
        assert target_apps_cli.cmd_build(args_clean) == 0
        assert [c[0] for c in calls] == ["clean", "build"]

    def test_ios_gum_graft_implies_gadget_and_passes_independent_flags(self, tmp_path, monkeypatch):
        ios_dir = tmp_path / "tests" / "target-apps" / "ios"
        (ios_dir / "value-passing").mkdir(parents=True)
        (ios_dir / "value-passing" / "MastgTest.swift").write_text("struct MastgTest {}", encoding="utf-8")
        (ios_dir / "Makefile").write_text("# ios makefile", encoding="utf-8")
        (ios_dir / "prepare_ios_build.py").write_text("# ios prep", encoding="utf-8")

        monkeypatch.setattr(target_apps_cli, "ROOT", tmp_path)
        monkeypatch.setattr(target_apps_cli, "IOS_DIR", ios_dir)
        monkeypatch.setattr(target_apps_cli, "pinned_frida_version", lambda: "17.31.1")
        monkeypatch.setattr(target_apps_cli, "base_repo_commit", lambda platform, app: "")
        monkeypatch.setattr(target_apps_cli.sys, "platform", "darwin")

        calls: list[list[str]] = []

        def fake_make(cwd, target, app, make_vars=None):
            calls.append(list(make_vars or []))
            return 0

        monkeypatch.setattr(target_apps_cli, "_run_make", fake_make)

        # Device without Gadget or gum-graft
        args_plain = target_apps_cli.build_parser().parse_args(["build", "-p", "ios", "--sdk", "device"])
        assert target_apps_cli.cmd_build(args_plain) == 0
        assert "GADGET=0" in calls[-1] and "GUM_GRAFT_ENABLED=0" in calls[-1] and "PLATFORM=device" in calls[-1]

        # Device with Gadget only (no gum-graft)
        args_gadget = target_apps_cli.build_parser().parse_args(["build", "-p", "ios", "--sdk", "device", "--gadget"])
        assert target_apps_cli.cmd_build(args_gadget) == 0
        assert "GADGET=1" in calls[-1] and "GUM_GRAFT_ENABLED=0" in calls[-1]

        # --gum-graft implies --gadget and enables GUM_GRAFT_ENABLED=1
        args_graft = target_apps_cli.build_parser().parse_args(["build", "-p", "ios", "--sdk", "device", "--gum-graft", "--team-id", "AB12CD34EF"])
        assert target_apps_cli.cmd_build(args_graft) == 0
        assert "GADGET=1" in calls[-1] and "GUM_GRAFT_ENABLED=1" in calls[-1] and "TEAM_ID=AB12CD34EF" in calls[-1]

    def test_rejects_ios_only_flags_on_android(self):
        for bad_args in (
            ["build", "-p", "android", "--gum-graft"],
            ["build", "-p", "android", "--sdk", "simulator"],
            ["build", "-p", "android", "--team-id", "AB12CD34EF"],
        ):
            args = target_apps_cli.build_parser().parse_args(bad_args)
            with pytest.raises(SystemExit):
                target_apps_cli.cmd_build(args)

    def test_rejects_device_only_flags_on_ios_simulator(self, monkeypatch):
        monkeypatch.setattr(target_apps_cli.sys, "platform", "darwin")
        for bad_args in (
            ["build", "-p", "ios", "--gum-graft"],
            ["build", "-p", "ios", "--gadget", "--gum-graft"],
            ["build", "-p", "ios", "--sdk", "simulator", "--gum-graft"],
            ["build", "-p", "ios", "--team-id", "AB12CD34EF"],
            ["build", "-p", "ios", "--sdk", "simulator", "--team-id", "AB12CD34EF"],
        ):
            args = target_apps_cli.build_parser().parse_args(bad_args)
            with pytest.raises(SystemExit, match="--sdk device"):
                target_apps_cli.cmd_build(args)

    def test_ios_source_fingerprint_covers_the_sdk_framework_every_app_embeds(self, tmp_path, monkeypatch):
        ios_dir = tmp_path / "ios"
        (ios_dir / "value-passing").mkdir(parents=True)
        (ios_dir / "value-passing" / "MastgTest.swift").write_text("struct MastgTest {}", encoding="utf-8")
        (ios_dir / "MastgSDK").mkdir()
        sdk_source = ios_dir / "MastgSDK" / "MastgSDK.swift"
        sdk_source.write_text("public enum MastgSDK {}", encoding="utf-8")
        monkeypatch.setattr(target_apps_cli, "IOS_DIR", ios_dir)

        before = target_apps_cli.source_fingerprint("ios", "value-passing")
        sdk_source.write_text("public enum MastgSDK { case changed }", encoding="utf-8")

        assert target_apps_cli.source_fingerprint("ios", "value-passing") != before
        assert target_apps_cli.available_apps("ios") == ["value-passing"]
