from __future__ import annotations

import os
import signal
import subprocess
import tempfile
import textwrap
import threading
import time

import frida
import pytest

TARGET_APP = "value_passing_java.frooky.target.app"
MAIN_ACTIVITY = "org.owasp.mastestapp.MainActivity"


@pytest.fixture(params=["android"])
def platform(request):
    """Override conftest platform fixture to only test android."""
    return request.param


@pytest.fixture
def running_app(frida_device):
    """Start a fresh foreground instance of TARGET_APP and return its Frida Application."""
    device = frida_device
    serial = ["-s", os.environ["ANDROID_SERIAL"]] if os.environ.get("ANDROID_SERIAL") else []
    subprocess.run(
        ["adb", *serial, "shell", "am", "force-stop", TARGET_APP],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["adb", *serial, "shell", "am", "start", "-W", "-n", f"{TARGET_APP}/{MAIN_ACTIVITY}"],
        check=True,
        capture_output=True,
    )
    for _ in range(20):
        time.sleep(0.5)
        for app in device.enumerate_applications():
            if app.identifier == TARGET_APP and app.pid != 0:
                return app
    pytest.fail(f"Could not launch {TARGET_APP} on device")


@pytest.fixture
def hook_file(tmp_path):
    """Provide a minimal valid hook file targeting a standard runtime class."""
    hook_yaml = textwrap.dedent("""\
        hookCollections:
          - javaClass: java.security.MessageDigest
            hooks:
              - getInstance
        """)
    hook_path = tmp_path / "hooks.yaml"
    hook_path.write_text(hook_yaml, encoding="utf-8")
    return hook_path


def run_frooky(args: list[str], timeout: float = 20.0) -> tuple[str, str, int]:
    """Run frooky with CLI arguments, wait for hooks ready or exit, and stop via SIGINT. frooky runs in its own
    temporary directory, where it writes its output.json, so test runs on several devices at once don't share it."""
    with tempfile.TemporaryDirectory() as working_dir:
        return _run_frooky(args, timeout, working_dir)


def _run_frooky(args: list[str], timeout: float, working_dir: str) -> tuple[str, str, int]:
    process = subprocess.Popen(
        ["frooky", *args],
        cwd=working_dir,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )

    chunks: list[str] = []

    def _pump():
        for chunk in iter(lambda: process.stdout.read1(4096), b""):
            chunks.append(chunk.decode("utf-8", errors="replace"))

    pump_thread = threading.Thread(target=_pump, daemon=True)
    pump_thread.start()

    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if process.poll() is not None:
            break
        if "Hooks ready:" in "".join(chunks):
            break
        time.sleep(0.1)

    if process.poll() is None:
        process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()

    pump_thread.join(timeout=2)
    stderr_data = process.stderr.read().decode("utf-8", errors="replace") if process.stderr else ""
    return "".join(chunks), stderr_data, process.returncode


class TestFridaFlags:
    def test_attach_identifier_flag(self, running_app, hook_file, frooky_device_args):
        stdout, stderr, code = run_frooky([*frooky_device_args, "-N", running_app.identifier, str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Hooks ready:" in stdout
        assert running_app.identifier in stdout

    def test_attach_name_flag(self, running_app, hook_file, frooky_device_args):
        stdout, stderr, code = run_frooky([*frooky_device_args, "-n", running_app.name, str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Hooks ready:" in stdout
        assert running_app.name in stdout

    def test_attach_pid_flag(self, running_app, hook_file, frooky_device_args):
        stdout, stderr, code = run_frooky([*frooky_device_args, "-p", str(running_app.pid), str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Hooks ready:" in stdout
        assert str(running_app.pid) in stdout

    def test_attach_frontmost_flag(self, running_app, hook_file, frooky_device_args):
        stdout, stderr, code = run_frooky([*frooky_device_args, "-F", str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Hooks ready:" in stdout

    def test_device_usb_flag(self, running_app, hook_file):
        if os.environ.get("ANDROID_SERIAL") and sum(device.type == "usb" for device in frida.enumerate_devices()) > 1:
            pytest.skip("-U picks any of several attached devices, not necessarily ANDROID_SERIAL")
        stdout, stderr, code = run_frooky(["-U", "-N", running_app.identifier, str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Hooks ready:" in stdout

    def test_device_id_flag(self, running_app, hook_file, frida_device):
        device_id = frida_device.id
        stdout, stderr, code = run_frooky(["-D", device_id, "-N", running_app.identifier, str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert device_id in stdout
        assert "Hooks ready:" in stdout

    def test_runtime_qjs_flag(self, running_app, hook_file, frooky_device_args):
        stdout, stderr, code = run_frooky([*frooky_device_args, "-N", running_app.identifier, "--runtime", "qjs", str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Runtime: QuickJS" in stdout
        assert "Hooks ready:" in stdout

    def test_runtime_v8_flag(self, running_app, hook_file, frooky_device_args):
        stdout, stderr, code = run_frooky([*frooky_device_args, "-N", running_app.identifier, "--runtime", "v8", str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Runtime: V8" in stdout
        assert "Hooks ready:" in stdout

    @pytest.mark.parametrize(
        ("filename", "code_content", "expected_log"),
        [
            ("plain.js", "console.log('plain user script loaded');", "plain user script loaded"),
            (
                "default_import.ts",
                'import Java from "frida-java-bridge";\nJava.perform(() => console.log("bridge default import loaded"));',
                "bridge default import loaded",
            ),
            (
                "named_import.js",
                'import { Java } from "frida-java-bridge";\nJava.perform(() => console.log("bridge named import loaded"));',
                "bridge named import loaded",
            ),
            (
                "bound_methods.ts",
                'import { perform, use } from "frida-java-bridge";\nperform(() => { use("java.lang.String"); console.log("bridge bound methods loaded"); });',
                "bridge bound methods loaded",
            ),
            (
                "destructured.js",
                'const { Java, perform } = require("frida-java-bridge");\nperform(() => console.log("bridge destructured loaded"));',
                "bridge destructured loaded",
            ),
        ],
    )
    def test_load_script_flag(self, running_app, hook_file, tmp_path, frooky_device_args, filename, code_content, expected_log):
        script_file = tmp_path / filename
        script_file.write_text(code_content, encoding="utf-8")
        stdout, stderr, code = run_frooky([*frooky_device_args, "-N", running_app.identifier, "-l", str(script_file), str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "Hooks ready:" in stdout
        assert expected_log in stdout

    def test_spawn_flag(self, hook_file, frooky_device_args):
        stdout, stderr, code = run_frooky([*frooky_device_args, "-f", TARGET_APP, str(hook_file)])
        assert code == 0, f"frooky failed with stderr: {stderr}\nstdout: {stdout}"
        assert "(spawned)" in stdout
        assert "Hooks ready:" in stdout

    def test_remote_host_flag_connection_error(self, hook_file):
        stdout, stderr, code = run_frooky(["-H", "127.0.0.1:9999", "-n", "any", str(hook_file)], timeout=3.0)
        assert code != 0
        assert "unable to connect to remote frida-server" in stdout

    def test_certificate_flag_nonexistent(self, hook_file):
        stdout, stderr, code = run_frooky(
            ["-H", "127.0.0.1:9999", "--certificate", "/nonexistent/cert.pem", "-n", "any", str(hook_file)],
            timeout=3.0,
        )
        assert code != 0
        assert "failed to open file" in stdout

    def test_certificate_flag_invalid_pem(self, hook_file, tmp_path):
        cert_file = tmp_path / "invalid.pem"
        cert_file.write_text("NOT_A_VALID_PEM_CERTIFICATE", encoding="utf-8")
        stdout, stderr, code = run_frooky(
            ["-H", "127.0.0.1:9999", "--certificate", str(cert_file), "-n", "any", str(hook_file)],
            timeout=3.0,
        )
        assert code != 0
        assert "no PEM-encoded certificate found" in stdout

    def test_invalid_hook_file_fails_before_connecting(self, tmp_path):
        bad_hook = tmp_path / "invalid.yaml"
        bad_hook.write_text("hookCollections:\n  - javaClass: 'Lorg/owasp/mastestapp/MastgTest;'\n    hooks: [receiveInt]\n", encoding="utf-8")
        stdout, _stderr, code = run_frooky(["-H", "127.0.0.1:9999", "-n", "any", str(bad_hook)], timeout=3.0)
        assert code != 0
        assert "Invalid hook file invalid.yaml" in stdout
        assert "javaClass" in stdout
