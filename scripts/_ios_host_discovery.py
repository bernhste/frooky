#!/usr/bin/env python3
"""Stdlib-only macOS iOS Simulator and device discovery helper (CLI, localhost HTTP server, and usbmuxd USB relay)."""

from __future__ import annotations

import argparse
import contextlib
import json
import platform
import plistlib
import re
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
from collections.abc import Iterable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

IOS_DISCOVERY_DEFAULT_PORT = 4724
GADGET_DEFAULT_PORT = 27042
IOS_USB_GADGET_BASE_PORT = 27043
USBMUXD_SOCKET_PATH = "/var/run/usbmuxd"
XCRUN_TIMEOUT = 15

# usbmuxd v1 binary framing: <length:u32, version:u32=1, message_type:u32=8 (XML plist), tag:u32>.
_USBMUX_HEADER = struct.Struct("<IIII")
_USBMUX_VERSION_PLIST = 1
_USBMUX_MSGTYPE_PLIST = 8


def _normalize_arch(arch: str) -> str:
    return "arm64" if arch == "aarch64" else arch


def _normalize_udid(udid: str) -> str:
    return udid.replace("-", "").lower()


TEAM_ID_PATTERN = re.compile(r"^[A-Z0-9]{10}$")


def detect_xcode_team_id() -> str | None:
    try:
        res = subprocess.run(
            ["defaults", "read", "com.apple.dt.Xcode", "IDEProvisioningTeamManagerLastSelectedTeamID"],
            capture_output=True,
            text=True,
            timeout=XCRUN_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    team = res.stdout.strip()
    return team if res.returncode == 0 and TEAM_ID_PATTERN.match(team) else None


def detect_cert_ou_team_id() -> str | None:
    if not shutil.which("security") or not shutil.which("openssl"):
        return None
    try:
        certs = subprocess.run(
            ["security", "find-certificate", "-a", "-c", "Apple Development", "-p"],
            capture_output=True,
            text=True,
            timeout=XCRUN_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if certs.returncode != 0 or "-----BEGIN CERTIFICATE-----" not in certs.stdout:
        return None
    teams: set[str] = set()
    for block in re.findall(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", certs.stdout, re.DOTALL):
        try:
            subj = subprocess.run(
                ["openssl", "x509", "-noout", "-subject", "-nameopt", "RFC2253"],
                input=block,
                capture_output=True,
                text=True,
                timeout=XCRUN_TIMEOUT,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        if subj.returncode == 0:
            for match in re.findall(r"(?:^|,)OU=([A-Z0-9]{10})(?:,|$)", subj.stdout.strip()):
                teams.add(match)
    return sorted(teams)[0] if len(teams) == 1 else None


def detect_keychain_team_id() -> str | None:
    if xcode_team := detect_xcode_team_id():
        return xcode_team
    if cert_ou := detect_cert_ou_team_id():
        return cert_ou
    try:
        res = subprocess.run(
            ["security", "find-identity", "-v", "-p", "codesigning"],
            capture_output=True,
            text=True,
            timeout=XCRUN_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    teams = sorted(set(re.findall(r'"Apple Development: [^"]*\(([A-Z0-9]{10})\)"', res.stdout)))
    return teams[0] if len(teams) == 1 else None


_APPIUM_DRIVERS_CACHE: tuple[float, list[str] | None] = (0.0, None)
_APPIUM_DRIVERS_TTL = 30.0


def detect_installed_appium_drivers() -> list[str] | None:
    global _APPIUM_DRIVERS_CACHE
    now = time.monotonic()
    cached_at, cached_val = _APPIUM_DRIVERS_CACHE
    if cached_at > 0 and (now - cached_at) < _APPIUM_DRIVERS_TTL:
        return cached_val
    appium_bin = shutil.which("appium")
    if not appium_bin:
        _APPIUM_DRIVERS_CACHE = (now, None)
        return None
    try:
        res = subprocess.run(
            [appium_bin, "driver", "list", "--installed", "--json"],
            capture_output=True,
            text=True,
            timeout=XCRUN_TIMEOUT,
            check=False,
        )
        drivers = sorted(json.loads(res.stdout).keys()) if res.returncode == 0 else None
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError, AttributeError):
        drivers = None
    _APPIUM_DRIVERS_CACHE = (now, drivers)
    return drivers


def detect_iphoneos_sdk_version(xcrun_bin: str) -> str | None:
    try:
        res = subprocess.run(
            [xcrun_bin, "--sdk", "iphoneos", "--show-sdk-version"],
            capture_output=True,
            text=True,
            timeout=XCRUN_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    version = res.stdout.strip()
    return version if res.returncode == 0 and version else None


def _recv_exact(sock: socket.socket, size: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < size:
        part = sock.recv(size - len(chunks))
        if not part:
            raise ConnectionError("Unexpected EOF from usbmuxd")
        chunks.extend(part)
    return bytes(chunks)


def _usbmux_send_plist(sock: socket.socket, payload: dict[str, Any], tag: int = 1) -> None:
    body = plistlib.dumps(payload, fmt=plistlib.FMT_XML)
    header = _USBMUX_HEADER.pack(_USBMUX_HEADER.size + len(body), _USBMUX_VERSION_PLIST, _USBMUX_MSGTYPE_PLIST, tag)
    sock.sendall(header + body)


def _usbmux_recv_plist(sock: socket.socket) -> dict[str, Any]:
    length, _version, msg_type, _tag = _USBMUX_HEADER.unpack(_recv_exact(sock, _USBMUX_HEADER.size))
    if msg_type != _USBMUX_MSGTYPE_PLIST or length < _USBMUX_HEADER.size:
        raise ValueError(f"Unexpected usbmuxd packet: type={msg_type}, length={length}")
    data = plistlib.loads(_recv_exact(sock, length - _USBMUX_HEADER.size))
    return data if isinstance(data, dict) else {}


def list_usbmux_usb_devices(socket_path: str = USBMUXD_SOCKET_PATH, timeout: float = 2.0) -> dict[str, int]:
    if not hasattr(socket, "AF_UNIX") or not Path(socket_path).exists():
        return {}
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(socket_path)
            _usbmux_send_plist(
                sock,
                {"MessageType": "ListDevices", "ClientVersionString": "frooky", "ProgName": "frooky"},
                tag=1,
            )
            reply = _usbmux_recv_plist(sock)
    except (OSError, ValueError, plistlib.InvalidFileException):
        return {}

    usb_devices: dict[str, int] = {}
    for entry in reply.get("DeviceList") or []:
        if not isinstance(entry, dict):
            continue
        props = entry.get("Properties") or {}
        if props.get("ConnectionType") != "USB":
            continue
        serial = props.get("SerialNumber") or ""
        dev_id = entry.get("DeviceID")
        if serial and isinstance(dev_id, int):
            usb_devices[_normalize_udid(serial)] = dev_id
    return usb_devices


def open_usbmux_connection(
    udid: str,
    remote_port: int = GADGET_DEFAULT_PORT,
    socket_path: str = USBMUXD_SOCKET_PATH,
    timeout: float = 3.0,
) -> socket.socket:
    dev_id = list_usbmux_usb_devices(socket_path=socket_path, timeout=timeout).get(_normalize_udid(udid))
    if dev_id is None:
        raise ConnectionError(f"USB iOS device {udid} is not connected via usbmuxd")

    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        sock.connect(socket_path)
        # usbmuxd expects PortNumber as a 16-bit network-byte-order integer.
        _usbmux_send_plist(
            sock,
            {
                "MessageType": "Connect",
                "ClientVersionString": "frooky",
                "ProgName": "frooky",
                "DeviceID": dev_id,
                "PortNumber": socket.htons(remote_port),
            },
            tag=2,
        )
        reply = _usbmux_recv_plist(sock)
        if reply.get("MessageType") != "Result" or reply.get("Number") != 0:
            raise ConnectionRefusedError(f"usbmuxd Connect to {udid}:{remote_port} failed with code {reply.get('Number')}")
        sock.settimeout(None)
        return sock
    except Exception:
        sock.close()
        raise


def _pump_socket(src: socket.socket, dst: socket.socket) -> None:
    try:
        while chunk := src.recv(65536):
            dst.sendall(chunk)
    except OSError:
        pass
    finally:
        with contextlib.suppress(OSError):
            dst.shutdown(socket.SHUT_WR)


class _UsbmuxTcpRelay:
    def __init__(
        self,
        *,
        udid: str,
        bind_host: str,
        port: int,
        remote_port: int = GADGET_DEFAULT_PORT,
        socket_path: str = USBMUXD_SOCKET_PATH,
    ) -> None:
        self.udid = udid
        self.remote_port = remote_port
        self.socket_path = socket_path
        self._closed = False
        self._lock = threading.Lock()
        self._active_sockets: set[socket.socket] = set()
        self._server_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if port != 0:
                self._server_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self._server_sock.bind((bind_host, port))
            self._server_sock.listen(16)
            self.port: int = self._server_sock.getsockname()[1]
        except Exception:
            self._server_sock.close()
            raise
        threading.Thread(target=self._accept_loop, daemon=True).start()

    def _accept_loop(self) -> None:
        while not self._closed:
            try:
                client_sock, _ = self._server_sock.accept()
            except OSError:
                break
            threading.Thread(target=self._handle_client, args=(client_sock,), daemon=True).start()

    def _handle_client(self, client_sock: socket.socket) -> None:
        try:
            upstream = open_usbmux_connection(self.udid, remote_port=self.remote_port, socket_path=self.socket_path)
        except OSError:
            client_sock.close()
            return
        with self._lock:
            if self._closed:
                client_sock.close()
                upstream.close()
                return
            self._active_sockets.update((client_sock, upstream))
        try:
            with client_sock, upstream:
                t1 = threading.Thread(target=_pump_socket, args=(client_sock, upstream), daemon=True)
                t2 = threading.Thread(target=_pump_socket, args=(upstream, client_sock), daemon=True)
                t1.start()
                t2.start()
                t1.join()
                t2.join()
        finally:
            with self._lock:
                self._active_sockets.discard(client_sock)
                self._active_sockets.discard(upstream)

    def close(self) -> None:
        with self._lock:
            self._closed = True
            active = list(self._active_sockets)
            self._active_sockets.clear()
        with contextlib.suppress(OSError):
            self._server_sock.close()
        for sock in active:
            with contextlib.suppress(OSError):
                sock.close()


class UsbmuxRelayManager:
    def __init__(
        self,
        *,
        bind_host: str = "127.0.0.1",
        base_port: int = IOS_USB_GADGET_BASE_PORT,
        remote_port: int = GADGET_DEFAULT_PORT,
        socket_path: str = USBMUXD_SOCKET_PATH,
    ) -> None:
        self.bind_host = bind_host
        self.base_port = base_port
        self.remote_port = remote_port
        self.socket_path = socket_path
        self._lock = threading.Lock()
        self._relays: dict[str, _UsbmuxTcpRelay] = {}

    def _allocate_relay(self, udid: str) -> _UsbmuxTcpRelay | None:
        if self.base_port == 0:
            try:
                return _UsbmuxTcpRelay(
                    udid=udid,
                    bind_host=self.bind_host,
                    port=0,
                    remote_port=self.remote_port,
                    socket_path=self.socket_path,
                )
            except OSError:
                return None

        used_ports = {relay.port for relay in self._relays.values()}
        for candidate in range(self.base_port, self.base_port + 64):
            if candidate in used_ports:
                continue
            try:
                return _UsbmuxTcpRelay(
                    udid=udid,
                    bind_host=self.bind_host,
                    port=candidate,
                    remote_port=self.remote_port,
                    socket_path=self.socket_path,
                )
            except OSError:
                continue
        return None

    def sync_devices(self, usb_udids: Iterable[str]) -> dict[str, int]:
        requested = {_normalize_udid(udid): udid for udid in usb_udids if udid}
        to_close: list[_UsbmuxTcpRelay] = []
        ports: dict[str, int] = {}
        with self._lock:
            to_close.extend(self._relays.pop(norm_key) for norm_key in list(self._relays) if norm_key not in requested)
            for norm_key, raw_udid in requested.items():
                relay = self._relays.get(norm_key)
                if relay is None:
                    relay = self._allocate_relay(raw_udid)
                    if relay is not None:
                        self._relays[norm_key] = relay
                if relay is not None:
                    ports[raw_udid] = relay.port
        for relay in to_close:
            relay.close()
        return ports

    def close(self) -> None:
        with self._lock:
            relays = list(self._relays.values())
            self._relays.clear()
        for relay in relays:
            relay.close()


def parse_simctl_devices(data: dict[str, Any], host_arch: str | None = None) -> list[dict[str, Any]]:
    arch = _normalize_arch(host_arch or platform.machine())
    devices: list[dict[str, Any]] = []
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


def parse_devicectl_devices(data: dict[str, Any]) -> list[dict[str, Any]]:
    devices: list[dict[str, Any]] = []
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
        raw_arch = cpu.get("name") or "" if isinstance(cpu, dict) else str(cpu or "")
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


def _collect_simulators(xcrun_bin: str) -> list[dict[str, Any]]:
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


def _collect_physical_devices(xcrun_bin: str) -> list[dict[str, Any]]:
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


def collect_local_ios_devices(
    xcrun: str | None = None,
    *,
    relay_manager: UsbmuxRelayManager | None = None,
    usbmux_socket: str = USBMUXD_SOCKET_PATH,
) -> list[dict[str, Any]]:
    xcrun_bin = xcrun or shutil.which("xcrun")
    if not xcrun_bin:
        return []
    merged: list[dict[str, Any]] = []
    seen_udids: set[str] = set()
    for entry in [*_collect_simulators(xcrun_bin), *_collect_physical_devices(xcrun_bin)]:
        udid = entry["udid"]
        if udid not in seen_udids:
            seen_udids.add(udid)
            merged.append(entry)

    physical = [entry for entry in merged if entry.get("kind") == "device"]
    if physical:
        team_id = detect_keychain_team_id()
        sdk_version = detect_iphoneos_sdk_version(xcrun_bin)
        usb_map = list_usbmux_usb_devices(socket_path=usbmux_socket)
        usb_udids = [entry["udid"] for entry in physical if _normalize_udid(entry["udid"]) in usb_map]
        relay_ports = relay_manager.sync_devices(usb_udids) if relay_manager is not None else {}
        for entry in physical:
            if team_id:
                entry["team_id"] = team_id
            if sdk_version:
                entry["sdk_version"] = sdk_version
            if _normalize_udid(entry["udid"]) in usb_map:
                entry["usb"] = True
            if entry["udid"] in relay_ports:
                entry["gadget_relay_port"] = relay_ports[entry["udid"]]
    elif relay_manager is not None:
        relay_manager.sync_devices([])

    return merged


class _DiscoveryServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        RequestHandlerClass: type[BaseHTTPRequestHandler],
        relay_manager: UsbmuxRelayManager | None = None,
    ) -> None:
        super().__init__(server_address, RequestHandlerClass)
        self.relay_manager = relay_manager


class _DiscoveryHandler(BaseHTTPRequestHandler):
    timeout = 5
    server: _DiscoveryServer  # pyright: ignore[reportIncompatibleVariableOverride]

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
            drivers = detect_installed_appium_drivers()
            payload: dict[str, Any] = {"ok": True}
            if drivers is not None:
                payload["appium_drivers"] = drivers
            self._send_json(200, payload)
        elif path == "/devices":
            drivers = detect_installed_appium_drivers()
            payload = {"devices": collect_local_ios_devices(relay_manager=self.server.relay_manager)}
            if drivers is not None:
                payload["appium_drivers"] = drivers
            self._send_json(200, payload)
        else:
            self._send_json(404, {"error": "not found"})


def serve(host: str, port: int) -> None:
    relay_manager = UsbmuxRelayManager(bind_host=host)
    try:
        with _DiscoveryServer((host, port), _DiscoveryHandler, relay_manager=relay_manager) as server:
            server.serve_forever()
    finally:
        relay_manager.close()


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
