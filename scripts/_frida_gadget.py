from __future__ import annotations

import select
import socket
import threading
import time
from typing import Any, Callable, TypeVar

from _device import Device, parse_host_port
from _ios_host_discovery import GADGET_DEFAULT_PORT

T = TypeVar("T")
# Seconds to wait for Gadget TCP port after Appium launches the app.
GADGET_PORT_TIMEOUT = 30
FRIDA_PROBE_TIMEOUT = 3.0
FRIDA_RPC_TIMEOUT = 5.0
READ_IOS_BUNDLE_ID_JS = """
rpc.exports.bundleId = () => {
  if (Process.platform !== "darwin") return null;
  const getMain = new NativeFunction(Module.getGlobalExportByName("CFBundleGetMainBundle"), "pointer", []);
  const getId = new NativeFunction(Module.getGlobalExportByName("CFBundleGetIdentifier"), "pointer", ["pointer"]);
  const getCStr = new NativeFunction(Module.getGlobalExportByName("CFStringGetCString"), "bool", ["pointer", "pointer", "long", "uint32"]);
  const main = getMain();
  if (main.isNull()) return null;
  const cfId = getId(main);
  if (cfId.isNull()) return null;
  const buf = Memory.alloc(256);
  return getCStr(cfId, buf, 256, 0x08000100) ? buf.readUtf8String() : null;
};
"""


def tcp_reachable(address: str, default_port: int = GADGET_DEFAULT_PORT, timeout: float = 2.0) -> bool:
    host, port = parse_host_port(address, default_port)
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            # Docker Desktop's host.docker.internal proxy completes the TCP handshake in the VM
            # before dialing the host port and closes with EOF immediately on ECONNREFUSED.
            readable, _, _ = select.select([sock], [], [], min(timeout, 0.2))
            if readable:
                return len(sock.recv(1, socket.MSG_PEEK)) > 0
            return True
    except OSError:
        return False


def _probe_frida_websocket(address: str, default_port: int = GADGET_DEFAULT_PORT, timeout: float = 2.0) -> str:
    host, port = parse_host_port(address, default_port)
    try:
        sock = socket.create_connection((host, port), timeout=timeout)
    except OSError:
        return "closed"
    with sock:
        try:
            sock.settimeout(timeout)
            sock.sendall((f"GET /ws HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").encode("ascii"))
            return "open" if sock.recv(256) else "closed"
        except TimeoutError:
            return "unresponsive"
        except OSError:
            return "closed"


def _run_frida_with_timeout(timeout: float, fn: Callable[[], T], *, remote_address: str | None = None) -> T:
    import frida

    cancellable = frida.Cancellable()
    timed_out = False

    def cancel() -> None:
        nonlocal timed_out
        timed_out = True
        cancellable.cancel()

    timer = threading.Timer(timeout, cancel)
    timer.daemon = True
    timer.start()
    try:
        with cancellable:
            return fn()
    except Exception as err:
        if timed_out:
            if remote_address:
                try:
                    frida.get_device_manager().remove_remote_device(remote_address)
                except Exception:
                    pass
            raise TimeoutError(f"Frida operation timed out after {timeout:.1f}s") from err
        raise
    finally:
        timer.cancel()


def wait_for_tcp_closed(address: str, timeout: float = 15.0, default_port: int = GADGET_DEFAULT_PORT) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) == "closed":
            return True
        time.sleep(0.2)
    return False


def frida_gadget_ready(address: str, target: str = "Gadget", default_port: int = GADGET_DEFAULT_PORT) -> bool:
    if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) != "open":
        return False
    try:
        import frida

        def query() -> bool:
            remote = frida.get_device_manager().add_remote_device(address)
            return target in {proc.name for proc in remote.enumerate_processes()}

        return _run_frida_with_timeout(FRIDA_PROBE_TIMEOUT, query, remote_address=address)
    except Exception:
        return False


def frida_gadget_bundle_id(address: str, target: str = "Gadget", default_port: int = GADGET_DEFAULT_PORT) -> str | None:
    if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) != "open":
        return None
    session = None
    try:
        import frida

        def read_bundle_id() -> str | None:
            nonlocal session
            remote = frida.get_device_manager().add_remote_device(address)
            session = remote.attach(target)
            script = session.create_script(READ_IOS_BUNDLE_ID_JS)
            script.load()
            return script.exports_sync.bundle_id()

        return _run_frida_with_timeout(FRIDA_RPC_TIMEOUT, read_bundle_id, remote_address=address)
    except Exception:
        return None
    finally:
        if session is not None:
            try:
                session.detach()
            except Exception:
                pass


def wait_for_frida_gadget(address: str, target: str = "Gadget", timeout: float = GADGET_PORT_TIMEOUT, default_port: int = GADGET_DEFAULT_PORT) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if frida_gadget_ready(address, target=target, default_port=default_port):
            return True
        time.sleep(0.25)
    return False


def probe_remote_frida(device: Device) -> Device:
    if not device.frida_host:
        return device
    ws_state = _probe_frida_websocket(device.frida_host, timeout=2.0)
    if ws_state == "closed":
        device.state = "offline (port closed)"
        return device
    if ws_state == "unresponsive":
        device.state = "unresponsive (timeout)"
        return device
    try:
        import frida

        host_addr = device.frida_host

        def query() -> tuple[dict[str, Any], list[str]]:
            remote = frida.get_device_manager().add_remote_device(host_addr)
            return remote.query_system_parameters(), [p.name for p in remote.enumerate_processes()]

        params, procs = _run_frida_with_timeout(FRIDA_PROBE_TIMEOUT, query, remote_address=host_addr)
        os_info = params.get("os", {})
        device.os_version = device.os_version or str(os_info.get("version", ""))
        device.arch = device.arch or str(params.get("arch", ""))
        device.name = device.name or str(params.get("name", ""))
        target = device.frida_target or "Gadget"
        device.state = f"ready ({target})" if target in procs else f"connected ({', '.join(procs) or 'no process'})"
    except TimeoutError:
        device.state = "unresponsive (timeout)"
    except Exception as err:
        device.state = f"frida error: {type(err).__name__}"
    return device
