#!/usr/bin/env python3
"""Stdlib-only macOS iOS Simulator and device discovery helper (CLI and localhost HTTP server)."""

from __future__ import annotations

import argparse
import json
import platform
import re
import shutil
import subprocess
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

IOS_DISCOVERY_DEFAULT_PORT = 4724
XCRUN_TIMEOUT = 15


def _normalize_arch(arch: str) -> str:
    return "arm64" if arch == "aarch64" else arch


def parse_simctl_devices(data: dict[str, Any], host_arch: str | None = None) -> list[dict[str, str]]:
    arch = _normalize_arch(host_arch or platform.machine())
    devices: list[dict[str, str]] = []
    for runtime, entries in (data.get("devices") or {}).items():
        if "iOS" not in runtime:
            continue
        match = re.search(r"iOS-(\d+(?:-\d+)*)", runtime)
        os_version = match.group(1).replace("-", ".") if match else ""
        for entry in entries or []:
            if entry.get("state") != "Booted":
                continue
            udid = entry.get("udid") or ""
            if not udid:
                continue
            devices.append(
                {
                    "id": udid,
                    "kind": "simulator",
                    "name": entry.get("name") or "iOS Simulator",
                    "os_version": os_version,
                    "arch": arch,
                    "state": "booted",
                    "udid": udid,
                }
            )
    return devices


def parse_devicectl_devices(data: dict[str, Any]) -> list[dict[str, str]]:
    devices: list[dict[str, str]] = []
    for dev in (data.get("result") or {}).get("devices") or []:
        hw = dev.get("hardwareProperties") or {}
        dp = dev.get("deviceProperties") or {}
        cp = dev.get("connectionProperties") or {}
        if hw.get("platform") not in ("iOS", "iPadOS"):
            continue
        udid = hw.get("udid") or ""
        if not udid:
            continue
        tunnel_state = cp.get("tunnelState") or ""
        transport_type = cp.get("transportType") or ""
        # devicectl also returns historical pairings with no active USB or Wi-Fi link.
        if tunnel_state == "unavailable" and not transport_type:
            continue

        cpu = hw.get("cpuType")
        raw_arch = cpu.get("name") if isinstance(cpu, dict) else str(cpu or "")
        arch = _normalize_arch(raw_arch) or "arm64"
        name = hw.get("marketingName") or dp.get("name") or hw.get("productType") or "iOS Device"
        os_version = str(dp.get("osVersionNumber") or "")

        pairing_state = cp.get("pairingState") or ""
        if pairing_state and pairing_state != "paired":
            state = pairing_state
        elif tunnel_state in ("connected", "available"):
            state = "connected"
        elif tunnel_state == "unavailable":
            state = f"unavailable ({transport_type})"
        else:
            state = tunnel_state or "connected"

        devices.append(
            {
                "id": udid,
                "kind": "device",
                "name": name,
                "os_version": os_version,
                "arch": arch,
                "state": state,
                "udid": udid,
            }
        )
    return devices


def _collect_simulators(xcrun_bin: str) -> list[dict[str, str]]:
    try:
        res = subprocess.run(
            [xcrun_bin, "simctl", "list", "devices", "booted", "-j"],
            capture_output=True,
            text=True,
            timeout=XCRUN_TIMEOUT,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if res.returncode != 0:
        return []
    try:
        return parse_simctl_devices(json.loads(res.stdout))
    except json.JSONDecodeError:
        return []


def _collect_physical_devices(xcrun_bin: str) -> list[dict[str, str]]:
    with tempfile.TemporaryDirectory(prefix="frooky-devicectl-") as tmp_dir:
        out_file = Path(tmp_dir) / "devices.json"
        try:
            res = subprocess.run(
                [xcrun_bin, "devicectl", "list", "devices", "--json-output", str(out_file)],
                capture_output=True,
                text=True,
                timeout=XCRUN_TIMEOUT,
            )
        except (OSError, subprocess.SubprocessError):
            return []
        if res.returncode != 0 or not out_file.is_file():
            return []
        try:
            return parse_devicectl_devices(json.loads(out_file.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError):
            return []


def collect_local_ios_devices(xcrun: str | None = None) -> list[dict[str, str]]:
    xcrun_bin = xcrun or shutil.which("xcrun")
    if not xcrun_bin:
        return []
    merged: list[dict[str, str]] = []
    seen_udids: set[str] = set()
    for entry in [*_collect_simulators(xcrun_bin), *_collect_physical_devices(xcrun_bin)]:
        udid = entry["udid"]
        if udid not in seen_udids:
            seen_udids.add(udid)
            merged.append(entry)
    return merged


class _DiscoveryServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _DiscoveryHandler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, format: str, *args: object) -> None:
        return

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/health":
            self._send_json(200, {"ok": True})
        elif path == "/devices":
            self._send_json(200, {"devices": collect_local_ios_devices()})
        else:
            self._send_json(404, {"error": "not found"})


def serve(host: str, port: int) -> None:
    with _DiscoveryServer((host, port), _DiscoveryHandler) as server:
        server.serve_forever()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="Bind address when running as an HTTP server (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, help=f"Serve HTTP on this port (e.g. {IOS_DISCOVERY_DEFAULT_PORT}); omit to print JSON once")
    args = parser.parse_args()
    if args.port is not None:
        serve(args.host, args.port)
    else:
        print(json.dumps({"devices": collect_local_ios_devices()}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
