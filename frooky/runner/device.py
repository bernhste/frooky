from __future__ import annotations

import contextlib
import sys
import threading
from typing import Callable, Optional

import frida

from . import simulator
from .options import RunnerOptions

# Platforms with a compiled agent (`agent-<platform>.js`) in frooky/agent/dist.
SUPPORTED_PLATFORMS = ("android", "ios")

FIRST_LOOKUP_TIMEOUT_MS = 2000
RETRY_LOOKUP_TIMEOUT_MS = 5000

# Keeps the manager of the retry alive as long as its devices are used.
_retry_manager: frida.DeviceManager | None = None


def _find_device(find: Callable[[frida.DeviceManager, int], frida.Device]) -> tuple[frida.DeviceManager, frida.Device]:
    global _retry_manager
    manager = frida.get_device_manager()
    try:
        return manager, find(manager, FIRST_LOOKUP_TIMEOUT_MS)
    except frida.InvalidArgumentError:
        # Frida's device manager occasionally never lists any adb device, however long it waits. A new one does.
        _retry_manager = frida.DeviceManager()
        return _retry_manager, find(_retry_manager, RETRY_LOOKUP_TIMEOUT_MS)


def get_device(options: RunnerOptions, choose: Callable[[list[frida.Device]], frida.Device] | None = None) -> frida.Device:
    if options.device_id:
        device_id = options.device_id
        return _find_device(lambda manager, timeout: manager.get_device_by_id(device_id, timeout))[1]
    elif options.host:
        return frida.get_device_manager().add_remote_device(options.host, certificate=options.certificate, token=options.token)
    elif options.remote:
        return frida.get_remote_device()
    elif options.use_usb:
        return get_usb_device(choose or choose_device)
    else:
        return frida.get_local_device()


def get_usb_device(choose: Callable[[list[frida.Device]], frida.Device]) -> frida.Device:
    # Wait for the first device so enumerate_devices() does not miss devices still being discovered.
    manager, first = _find_device(lambda manager, timeout: manager.get_device_by_type("usb", timeout))
    devices = sorted((device for device in manager.enumerate_devices() if device.type == "usb"), key=lambda device: device.id)
    if len(devices) <= 1:
        return first
    return choose(devices)


def describe_device(device: frida.Device) -> str:
    try:
        params = device.query_system_parameters()
    except Exception:
        params = {}
    os_info = params.get("os", {})
    parts = [f"{os_info['name']} {os_info.get('version', '')}".rstrip()] if os_info.get("name") else [device.name]
    if params.get("api-level") is not None:
        parts.append(f"API {params['api-level']}")
    return f"{', '.join(parts)} ({device.id})"


def choose_device(devices: list[frida.Device], prompt: Callable[[str], str] = input) -> frida.Device:
    listing = "\n".join(f"  {index}) {describe_device(device)}" for index, device in enumerate(devices, start=1))
    if not sys.stdin.isatty():
        raise RuntimeError(f"Several USB devices are attached, choose one with -s/-D <ID>:\n{listing}")

    print(f"Several USB devices are attached:\n{listing}", file=sys.stderr)
    while True:
        try:
            answer = prompt(f"Choose a device [1-{len(devices)}]: ").strip()
        except EOFError:
            raise RuntimeError("No device chosen") from None
        if answer.isdigit() and 1 <= int(answer) <= len(devices):
            return devices[int(answer) - 1]
        for device in devices:
            if answer == device.id:
                return device


def detect_platform(device: frida.Device, pid: Optional[int] = None) -> str:
    params = device.query_system_parameters()
    os_id = params.get("os", {}).get("id")
    # iOS Simulator apps run on the Mac's local device, so check the process PID.
    if os_id == "macos" and pid is not None and simulator.is_simulator_process(device, pid):
        return "ios"

    if os_id not in SUPPORTED_PLATFORMS:
        raise RuntimeError(f"Platform '{os_id}' is not supported yet. Frooky supports: {', '.join(SUPPORTED_PLATFORMS)}.")

    return os_id


def _running_app_pid(device: frida.Device, identifier: str) -> Optional[int]:
    try:
        apps = device.enumerate_applications()
    except Exception:
        # Frida looks the identifier up itself when it attaches.
        return None
    return next((app.pid for app in apps if app.identifier == identifier and app.pid != 0), None)


def attach_or_spawn(device: frida.Device, options: RunnerOptions, log: Optional[Callable[[str], None]] = None) -> tuple[frida.Session, Optional[int]]:
    if options.attach_frontmost:
        app = device.get_frontmost_application()
        if app is None:
            raise RuntimeError("No frontmost application found")
        return device.attach(app.pid), None

    elif options.attach_name:
        return device.attach(options.attach_name), None

    elif options.attach_identifier:
        pid = _running_app_pid(device, options.attach_identifier)
        if pid is not None:
            return device.attach(pid), None
        # The Mac's local device does not list iOS Simulator apps.
        if simulator.is_mac(device):
            pid = simulator.find_running_app(options.attach_identifier)
            if pid is not None:
                return simulator.attach(device, pid, log=log), None
        return device.attach(options.attach_identifier), None

    elif options.attach_pid:
        return device.attach(options.attach_pid), None

    elif options.spawn:
        # Frida cannot spawn iOS Simulator apps; launch and attach immediately (process is not suspended).
        if simulator.is_mac(device) and simulator.is_installed(options.spawn):
            return simulator.attach(device, simulator.launch(options.spawn), log=log), None
        pid = device.spawn(options.spawn)
        try:
            session = device.attach(pid)
        except BaseException:
            # Kill the suspended spawned process since resume() will never be called.
            with contextlib.suppress(Exception):
                device.kill(pid)
            raise
        return session, pid

    else:
        raise RuntimeError("No target specified")


def session_pid(session: frida.Session) -> Optional[int]:
    pid = getattr(getattr(session, "_impl", None), "pid", None)
    return pid if isinstance(pid, int) else None


def _probe(session: frida.Session, source: str, timeout: float) -> str | None:
    """What a small script of its own sends, None if it sends nothing in time."""
    payloads: list[str] = []
    received = threading.Event()

    def on_message(message, data):
        if message.get("type") == "send":
            payloads.append(str(message.get("payload")))
        received.set()

    probe_script = session.create_script(source)
    probe_script.on("message", on_message)
    try:
        probe_script.load()
        received.wait(timeout)
    finally:
        probe_script.unload()

    return payloads[0] if payloads else None


def get_device_frida_version(session: frida.Session, timeout: float = 5.0) -> str:
    """Probe Frida.version before loading the agent or user scripts so it is isolated and ready for the header."""
    return _probe(session, "send(Frida.version);", timeout) or "unknown"


# Asks the app, as an app with Frida Gadget has the system parameters of an iOS device in the Simulator too.
SIMULATOR_PROBE = """\
const getenv = new NativeFunction(Module.getGlobalExportByName("getenv"), "pointer", ["pointer"]);
send(getenv(Memory.allocUtf8String("SIMULATOR_DEVICE_NAME")).isNull() ? "device" : "simulator");
"""


def runs_in_simulator(session: frida.Session, timeout: float = 5.0) -> bool:
    return _probe(session, SIMULATOR_PROBE, timeout) == "simulator"


def describe_target(device: frida.Device, options: RunnerOptions, spawned: bool = True) -> str:
    if options.attach_frontmost:
        app = device.get_frontmost_application()
        if app:
            return f"frontmost application: {app.name} (PID: {app.pid})"
        return "frontmost application"
    elif options.attach_name:
        return options.attach_name
    elif options.attach_identifier:
        return options.attach_identifier
    elif options.attach_pid:
        return str(options.attach_pid)
    elif options.spawn:
        return f"{options.spawn} (spawned)" if spawned else f"{options.spawn} (launched, attached)"
    return "unknown target"
