from __future__ import annotations

import sys
import threading
from typing import Callable, Optional

import frida

from . import simulator
from .options import RunnerOptions

# the platforms with an agent, `agent-<platform>.js` in frooky/agent/dist
SUPPORTED_PLATFORMS = ("android", "ios")
# platforms whose support is in beta, not yet fully tested
BETA_PLATFORMS = ("ios",)


def get_device(options: RunnerOptions, choose: Callable[[list[frida.Device]], frida.Device] | None = None) -> frida.Device:
    """Get the Frida device based on options. `choose` picks one of several USB devices (default: `choose_device`)."""
    if options.device_id:
        return frida.get_device(options.device_id, timeout=5)
    elif options.host:
        return frida.get_device_manager().add_remote_device(options.host, certificate=options.certificate, token=options.token)
    elif options.remote:
        return frida.get_remote_device()
    elif options.use_usb:
        return get_usb_device(choose or choose_device)
    else:
        return frida.get_local_device()


def get_usb_device(choose: Callable[[list[frida.Device]], frida.Device]) -> frida.Device:
    """Get the only USB device, or let the user choose one when several are attached."""
    # waits for the first device, so the enumeration below doesn't miss devices that are still being discovered
    first = frida.get_usb_device(timeout=5)
    devices = sorted((device for device in frida.enumerate_devices() if device.type == "usb"), key=lambda device: device.id)
    if len(devices) <= 1:
        return first
    return choose(devices)


def describe_device(device: frida.Device) -> str:
    """e.g. `Android 15, API 35 (emulator-5554)`, or the device name if its OS can't be queried"""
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
    """Ask the user which of several devices to use."""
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
        # the device ID works too, e.g. `emulator-5554`
        for device in devices:
            if answer == device.id:
                return device


def detect_platform(device: frida.Device, pid: Optional[int] = None) -> str:
    """Detect the target platform from the connected device, e.g. `android` or `ios`. An app of the iOS Simulator runs
    on the local device of a Mac, so its process `pid` tells it apart from a Mac app."""
    params = device.query_system_parameters()
    os_id = params.get("os", {}).get("id")
    if os_id == "macos" and pid is not None and simulator.is_simulator_process(device, pid):
        return "ios"

    if os_id not in SUPPORTED_PLATFORMS:
        raise RuntimeError(f"Platform '{os_id}' is not supported yet. Frooky supports: {', '.join(SUPPORTED_PLATFORMS)}.")

    return os_id


def attach_or_spawn(device: frida.Device, options: RunnerOptions) -> tuple[frida.Session, Optional[int]]:
    """Attach to or spawn the target process. Returns the session and, if spawned, its PID."""
    if options.attach_frontmost:
        app = device.get_frontmost_application()
        if app is None:
            raise RuntimeError("No frontmost application found")
        return _attach(device, app.pid), None

    elif options.attach_name:
        return _attach(device, options.attach_name), None

    elif options.attach_identifier:
        try:
            for app in device.enumerate_applications():
                if app.identifier == options.attach_identifier and app.pid != 0:
                    return _attach(device, app.pid), None
        except Exception:
            pass
        # the local device of a Mac doesn't list the apps of the iOS Simulator
        if simulator.is_mac(device):
            pid = simulator.find_running_app(options.attach_identifier)
            if pid is not None:
                return simulator.attach(device, pid), None
        return _attach(device, options.attach_identifier), None

    elif options.attach_pid:
        return _attach(device, options.attach_pid), None

    elif options.spawn:
        # Frida can't spawn an app of the iOS Simulator: it is launched and attached to right away, so it isn't
        # suspended until the agent is loaded
        if simulator.is_mac(device) and simulator.is_installed(options.spawn):
            return simulator.attach(device, simulator.launch(options.spawn)), None
        pid = device.spawn(options.spawn)
        try:
            session = device.attach(pid)
        except BaseException:
            # the spawned process waits suspended for a resume that never comes
            try:
                device.kill(pid)
            except Exception:
                pass
            raise
        return session, pid

    else:
        raise RuntimeError("No target specified")


def _attach(device: frida.Device, target: int | str) -> frida.Session:
    """Attach to process `target`, a PID or name; to an app of the iOS Simulator as `simulator.attach` does."""
    if simulator.is_mac(device):
        pid = target if isinstance(target, int) else device.get_process(target).pid
        if simulator.is_simulator_process(device, pid):
            return simulator.attach(device, pid)
    return device.attach(target)


def session_pid(session: frida.Session) -> Optional[int]:
    """The PID of the process `session` is attached to, if Frida tells it."""
    pid = getattr(getattr(session, "_impl", None), "pid", None)
    return pid if isinstance(pid, int) else None


def get_device_frida_version(session: frida.Session, timeout: float = 5.0) -> str:
    """Inject a throwaway probe script to read Frida's version on the device.

    Runs before the frooky agent and any user scripts, so a hang/crash of either
    can't be blamed on the probe, and so the version is available for the header.
    """
    result: dict[str, str] = {}
    received = threading.Event()

    def on_message(message, data):
        if message.get("type") == "send":
            result["version"] = str(message.get("payload"))
        received.set()

    probe_script = session.create_script("send(Frida.version);")
    probe_script.on("message", on_message)
    try:
        probe_script.load()
        received.wait(timeout)
    finally:
        probe_script.unload()

    return result.get("version", "unknown")


def describe_target(device: frida.Device, options: RunnerOptions) -> str:
    """Get a human-readable description of the target for the header."""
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
        return f"{options.spawn} (spawned)"
    return "unknown target"
