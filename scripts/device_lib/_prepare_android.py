#!/usr/bin/env python3
"""Prepare attached Android devices for frooky development: root, frida-server, SELinux."""

from __future__ import annotations

import argparse
import hashlib
import json
import lzma
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import frida

from device_lib._device import ADB_TIMEOUT
from device_lib._devices import attached_serials

DEVICE_DIR = "/data/local/tmp"
CACHE_DIR = Path.home() / ".cache" / "frooky" / "frida-server"
RELEASES_API = "https://api.github.com/repos/frida/frida/releases?per_page=50"
RELEASE_API = "https://api.github.com/repos/frida/frida/releases/tags/{version}"
# Validated before use in URLs, file names, and device shell commands.
VERSION_PATTERN = re.compile(r"^\d+\.\d+\.\d+$")
RELEASE_URL = "https://github.com/frida/frida/releases/download/{version}/frida-server-{version}-android-{arch}.xz"
ABI_TO_ARCH = {"arm64-v8a": "arm64", "armeabi-v7a": "arm", "armeabi": "arm", "x86_64": "x86_64", "x86": "x86"}
START_TIMEOUT = 10
FRIDA_TIMEOUT = 30


class PrepareError(Exception):
    pass


def adb(serial: str, *args: str, timeout: int = ADB_TIMEOUT) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["adb", "-s", serial, *args], capture_output=True, text=True, timeout=timeout)


class Device:
    def __init__(self, serial: str) -> None:
        self.serial = serial
        # E.g. "su -c"; empty when adbd runs as root.
        self.su = ""

    def shell(self, cmd: str, root: bool = False) -> str:
        if root and self.su:
            cmd = f"{self.su} {shlex.quote(cmd)}"
        return adb(self.serial, "shell", cmd).stdout.replace("\r", "").strip()

    def check_connection(self) -> str:
        state = adb(self.serial, "get-state").stdout.strip()
        if state != "device":
            raise PrepareError(f"adb state is '{state or 'unknown'}', expected 'device'")
        return f"connected, Android {self.shell('getprop ro.build.version.release')}, {self.shell('getprop ro.product.cpu.abi')}"

    def ensure_root(self) -> str:
        if self.shell("id -u") == "0":
            return "adbd runs as root"
        result = adb(self.serial, "root")
        adb(self.serial, "wait-for-device", timeout=60)
        if self.shell("id -u") == "0":
            return "restarted adbd as root"
        # Production builds refuse `adb root`; fall back to su (AOSP: `su 0 sh -c`, Magisk: `su -c`).
        for su in ("su -c", "su 0 sh -c"):
            self.su = su
            if self.shell("id -u", root=True) == "0":
                return f"using `{su}` ({(result.stdout + result.stderr).strip() or 'adb root failed'})"
        self.su = ""
        raise PrepareError(f"no root: adb root said '{(result.stdout + result.stderr).strip()}' and su is not available")

    def ensure_permissive(self) -> str:
        if self.shell("getenforce") != "Permissive":
            self.shell("setenforce 0", root=True)
        mode = self.shell("getenforce")
        return f"SELinux {mode}" if mode == "Permissive" else f"SELinux stays {mode} (frida may fail to inject)"

    def server_version(self, path: str) -> str:
        return self.shell(f"{shlex.quote(path)} --version 2>/dev/null", root=True)

    def sha256(self, path: str) -> str:
        return self.shell(f"sha256sum {shlex.quote(path)} 2>/dev/null", root=True).partition(" ")[0]

    def ensure_installed(self, version: str) -> tuple[str, str]:
        abi = self.shell("getprop ro.product.cpu.abi")
        if abi not in ABI_TO_ARCH:
            raise PrepareError(f"no frida-server build for ABI '{abi}'")
        local = download(version, ABI_TO_ARCH[abi])
        expected = hashlib.sha256(local.read_bytes()).hexdigest()
        default = f"{DEVICE_DIR}/frida-server-{version}"
        candidates = self.shell(f"ls {DEVICE_DIR}/frida-server* 2>/dev/null", root=True).split()
        # Verify SHA-256 rather than --version because frida-server runs as root.
        for path in sorted(candidates, key=lambda p: p != default):
            if not path.endswith(".xz") and self.sha256(path) == expected:
                return path, f"{path} installed"
        pushed = adb(self.serial, "push", str(local), default, timeout=120)
        if pushed.returncode != 0:
            raise PrepareError(f"adb push failed: {pushed.stderr.strip()}")
        if self.sha256(default) != expected:
            raise PrepareError(f"{default} differs from {local} after adb push")
        self.shell(f"chmod 755 {shlex.quote(default)}", root=True)
        if self.server_version(default) != version:
            raise PrepareError(f"{default} doesn't run on this device")
        return default, f"installed {local.name} to {default}"

    def running_servers(self) -> dict[str, str]:
        servers = {}
        for line in self.shell("ps -A -o PID,ARGS", root=True).splitlines()[1:]:
            pid, _, args = line.strip().partition(" ")
            if Path(args.split(" ")[0]).name.startswith("frida-server"):
                exe = self.shell(f"readlink /proc/{pid}/exe", root=True)
                servers[pid] = self.server_version(exe) if exe else "unknown"
        return servers

    def ensure_running(self, version: str, path: str) -> str:
        running = self.running_servers()
        stale = [pid for pid, v in running.items() if v != version]
        if stale:
            self.shell(f"kill {' '.join(stale)}", root=True)
        if any(v == version for v in running.values()):
            return f"frida-server {version} running" + (f", stopped {len(stale)} of other versions" if stale else "")
        self.shell(f"nohup {shlex.quote(path)} >/dev/null 2>&1 </dev/null &", root=True)
        deadline = time.monotonic() + START_TIMEOUT
        while time.monotonic() < deadline:
            if version in self.running_servers().values():
                return f"started {path}" + (f", stopped {len(stale)} of other versions" if stale else "")
            time.sleep(0.5)
        raise PrepareError(f"{path} didn't start within {START_TIMEOUT}s")

    def check_frida(self) -> str:
        # A newly started frida-server appears in `ps` before accepting connections (frida reports 'jailed' until ready).
        deadline = time.monotonic() + FRIDA_TIMEOUT
        while True:
            try:
                access = frida.get_device(self.serial, timeout=5).query_system_parameters().get("access")
                problem = f"frida reports access '{access}', expected 'full'"
            except (frida.TransportError, frida.ServerNotRunningError) as error:
                access, problem = None, str(error)
            if access == "full":
                return "frida connects (access: full)"
            if time.monotonic() >= deadline:
                raise PrepareError(f"{problem} (frida-server not reachable within {FRIDA_TIMEOUT}s)")
            time.sleep(1)


def github_api(url: str, timeout: int = 30):
    request = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json"})
    # Avoid GitHub's 60 req/hr unauthenticated IP rate limit in CI.
    if os.environ.get("GITHUB_TOKEN"):
        request.add_header("Authorization", f"Bearer {os.environ['GITHUB_TOKEN']}")
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


def published_sha256(version: str, asset: str) -> str | None:
    try:
        release = github_api(RELEASE_API.format(version=version))
    except OSError as error:
        raise PrepareError(f"can't read the SHA-256 of {asset} from the GitHub API ({error}); set GITHUB_TOKEN if it is rate limited") from error
    for published in release.get("assets", []):
        if published.get("name") == asset:
            digest = published.get("digest") or ""
            return digest.removeprefix("sha256:") if digest.startswith("sha256:") else None
    raise PrepareError(f"frida {version} has no {asset}")


def download(version: str, arch: str) -> Path:
    path = CACHE_DIR / f"frida-server-{version}-android-{arch}"
    if not path.exists():
        asset = f"frida-server-{version}-android-{arch}.xz"
        url = RELEASE_URL.format(version=version, arch=arch)
        print(f"    downloading {url}", flush=True)
        with urllib.request.urlopen(url, timeout=120) as response:
            compressed = response.read()
        expected = published_sha256(version, asset)
        actual = hashlib.sha256(compressed).hexdigest()
        if expected is None:
            print(f"    WARNING: GitHub publishes no SHA-256 for {asset}, an old release: not verified", flush=True)
        elif actual != expected:
            raise PrepareError(f"{asset} has SHA-256 {actual}, but GitHub publishes {expected}")
        data = lzma.decompress(compressed)
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(data)
        tmp.replace(path)
    return path


def newest_compatible_version(host_version: str) -> str:
    major = host_version.split(".")[0]
    try:
        releases = github_api(RELEASES_API)
    except OSError as error:
        print(f"Can't list frida releases ({error}), using the host's version {host_version}")
        return host_version
    versions = [
        release["tag_name"] for release in releases if VERSION_PATTERN.match(release["tag_name"]) and not release["prerelease"] and not release["draft"] and release["tag_name"].split(".")[0] == major and any(asset["name"].startswith(f"frida-server-{release['tag_name']}-android-") for asset in release["assets"])
    ]
    return max(versions, key=lambda v: tuple(int(part) for part in v.split(".")), default=host_version)


def prepare(serial: str, version: str) -> bool:
    print(f"===== {serial} =====", flush=True)
    device = Device(serial)
    try:
        print(f"  ok    {device.check_connection()}", flush=True)
        print(f"  ok    {device.ensure_root()}", flush=True)
        print(f"  ok    {device.ensure_permissive()}", flush=True)
        path, message = device.ensure_installed(version)
        print(f"  ok    {message}", flush=True)
        print(f"  ok    {device.ensure_running(version, path)}", flush=True)
        print(f"  ok    {device.check_frida()}", flush=True)
        return True
    except (PrepareError, subprocess.TimeoutExpired, frida.InvalidArgumentError, frida.TransportError, frida.ServerNotRunningError, OSError) as error:
        print(f"  FAIL  {error}", flush=True)
        return False


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-s", "--serial", action="append", help="Device to prepare (repeatable); default: all attached")
    parser.add_argument("--frida-version", help=f"frida-server version to install (default: the newest {frida.__version__.split('.')[0]}.x release, the host's frida being {frida.__version__})")
    args = parser.parse_args()

    serials = args.serial or attached_serials()
    if not serials:
        sys.exit("No Android device attached (adb devices)")

    version = args.frida_version or newest_compatible_version(frida.__version__)
    if not VERSION_PATTERN.match(version):
        sys.exit(f"Not a frida version: {version!r}, expected e.g. 17.31.0")
    print(f"frida-server {version} (host frida {frida.__version__})")
    results = {serial: prepare(serial, version) for serial in serials}
    print("===== Summary =====")
    for serial, ok in results.items():
        print(f"{'ready ' if ok else 'FAILED'}  {serial}")
    sys.exit(0 if all(results.values()) else 1)


if __name__ == "__main__":
    main()
