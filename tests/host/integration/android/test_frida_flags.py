from __future__ import annotations

import os
import textwrap

import frida
import pytest

TARGET_APP = "value_passing_java.frooky.target.app"


@pytest.fixture(params=["android"])
def platform(request):
    return request.param


@pytest.fixture
def running_app(frida_device, ensure_android_app):
    pid = ensure_android_app(TARGET_APP)
    apps = frida_device.enumerate_applications(identifiers=[TARGET_APP])
    if not apps or apps[0].pid != pid:
        pytest.fail(f"Frida doesn't list {TARGET_APP} with PID {pid}: {apps}")
    return apps[0]


@pytest.fixture
def hook_file(tmp_path):
    hook_yaml = textwrap.dedent("""\
        hookCollections:
          - javaClass: java.security.MessageDigest
            hooks:
              - getInstance
        """)
    hook_path = tmp_path / "hooks.yaml"
    hook_path.write_text(hook_yaml, encoding="utf-8")
    return hook_path


class TestFridaFlags:
    def test_attach_identifier_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        output, code = run_frooky_until_ready([*frooky_device_args, "-N", running_app.identifier, str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Hooks ready:" in output
        assert running_app.identifier in output

    def test_attach_name_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        output, code = run_frooky_until_ready([*frooky_device_args, "-n", running_app.name, str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Hooks ready:" in output
        assert running_app.name in output

    def test_attach_pid_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        output, code = run_frooky_until_ready([*frooky_device_args, "-p", str(running_app.pid), str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Hooks ready:" in output
        assert str(running_app.pid) in output

    def test_attach_frontmost_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        output, code = run_frooky_until_ready([*frooky_device_args, "-F", str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Hooks ready:" in output
        assert f"(PID: {running_app.pid})" in output

    def test_device_usb_flag(self, running_app, hook_file, run_frooky_until_ready):
        if os.environ.get("ANDROID_SERIAL") and sum(device.type == "usb" for device in frida.enumerate_devices()) > 1:
            pytest.skip("-U picks any of several attached devices, not necessarily ANDROID_SERIAL")
        output, code = run_frooky_until_ready(["-U", "-N", running_app.identifier, str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Hooks ready:" in output

    def test_device_id_flag(self, running_app, hook_file, run_frooky_until_ready, frida_device):
        device_id = frida_device.id
        output, code = run_frooky_until_ready(["-D", device_id, "-N", running_app.identifier, str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert device_id in output
        assert "Hooks ready:" in output

    def test_runtime_qjs_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        output, code = run_frooky_until_ready([*frooky_device_args, "-N", running_app.identifier, "--runtime", "qjs", str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Runtime: QuickJS" in output
        assert "Hooks ready:" in output

    def test_runtime_v8_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        output, code = run_frooky_until_ready([*frooky_device_args, "-N", running_app.identifier, "--runtime", "v8", str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Runtime: V8" in output
        assert "Hooks ready:" in output

    def test_load_script_flag(self, running_app, hook_file, run_frooky_until_ready, tmp_path, frooky_device_args):
        plain_script = tmp_path / "plain.js"
        plain_script.write_text("console.log('plain user script loaded');", encoding="utf-8")
        bridge_script = tmp_path / "bound_methods.ts"
        bridge_script.write_text(
            'import { perform, use } from "frida-java-bridge";\nperform(() => { use("java.lang.String"); console.log("bridge bound methods loaded"); });',
            encoding="utf-8",
        )

        output, code = run_frooky_until_ready([*frooky_device_args, "-N", running_app.identifier, "-l", str(plain_script), "-l", str(bridge_script), str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "Hooks ready:" in output
        assert "plain user script loaded" in output
        assert "bridge bound methods loaded" in output

    def test_spawn_flag(self, hook_file, run_frooky_until_ready, frooky_device_args):
        output, code = run_frooky_until_ready([*frooky_device_args, "-f", TARGET_APP, str(hook_file)])
        assert code == 0, f"frooky failed:\n{output}"
        assert "(spawned)" in output
        assert "Hooks ready:" in output
