"""The records of the output that the host writes: `session-start` and `session-end` (docs/output.md)."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import frida

from .. import __version__ as frooky_version
from .banner import agent_frida_version
from .event_lines import serialize_event
from .options import RunnerOptions

PLATFORM_NAMES = {"android": "Android", "ios": "iOS"}


def hook_file_id(config: dict, name: str) -> str:
    metadata = config.get("metadata")
    file_id = metadata.get("id") if isinstance(metadata, dict) else None
    return file_id if isinstance(file_id, str) else name


def check_unique_hook_file_ids(hook_files: dict[Path, tuple[str, dict]]) -> None:
    owners: dict[str, str] = {}
    for name, config in hook_files.values():
        file_id = hook_file_id(config, name)
        other = owners.setdefault(file_id, name)
        if other != name:
            raise ValueError(f"The hook files {other} and {name} have the same id '{file_id}'. Give each one its own `id` in `metadata`, as the events name their hook files by it.")


def _serialize(record: dict, ensure_ascii: bool) -> str:
    return json.dumps(record, ensure_ascii=ensure_ascii, separators=(",", ":"), default=str)


def _record(record_type: str, fields: dict[str, Any]) -> str:
    timestamp = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    present = {key: value for key, value in fields.items() if value is not None}
    return serialize_event({"id": str(uuid.uuid4()), "timestamp": timestamp, "type": record_type, **present}, _serialize)


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _hook_file(path: Path, name: str, config: dict) -> dict:
    try:
        sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        sha256 = None
    fields = {"id": hook_file_id(config, name), "path": name, "sha256": sha256, "metadata": config.get("metadata")}
    return {key: value for key, value in fields.items() if value is not None}


def describe_device(device: frida.Device, platform: str | None) -> dict:
    fields: dict[str, Any] = {"name": _text(device.name), "platform": PLATFORM_NAMES.get(platform or "")}
    try:
        params = device.query_system_parameters()
        system = params.get("os", {})
        # An app in the iOS Simulator runs on the device of the Mac, whose version isn't the one of iOS.
        if system.get("id") == platform:
            fields["os"] = _text(system.get("version"))
        fields["arch"] = _text(params.get("arch"))
    except Exception:
        pass
    return {key: value for key, value in fields.items() if value is not None}


def _application(device: frida.Device, identifier: str | None, pid: int | None) -> Any:
    if identifier:
        apps = device.enumerate_applications(identifiers=[identifier], scope="metadata")
        return apps[0] if apps else None
    if pid is None:
        return None
    running = next((app for app in device.enumerate_applications() if app.pid == pid), None)
    return _application(device, running.identifier, pid) if running else None


def describe_target(device: frida.Device, options: RunnerOptions, pid: int | None, spawned: bool) -> dict:
    fields: dict[str, Any] = {"identifier": options.spawn or options.attach_identifier, "name": options.attach_name, "pid": pid if isinstance(pid, int) else None, "spawned": spawned}
    # Best effort: not every device lists the app.
    try:
        app = _application(device, fields["identifier"], fields["pid"])
        if app is not None:
            parameters = app.parameters if isinstance(app.parameters, dict) else {}
            fields["identifier"] = fields["identifier"] or _text(app.identifier)
            fields["name"] = fields["name"] or _text(app.name)
            fields["version"] = _text(parameters.get("version"))
            fields["build"] = _text(parameters.get("build"))
    except Exception:
        pass
    return {key: value for key, value in fields.items() if value is not None}


def session_start(
    options: RunnerOptions,
    hook_files: dict[Path, tuple[str, dict]],
    device: dict | None = None,
    target: dict | None = None,
    device_frida_version: str | None = None,
) -> str:
    return _record(
        "session-start",
        {
            "frooky": frooky_version,
            "frida": {"host": frida.__version__, "device": device_frida_version or "unknown", "agent": agent_frida_version()},
            "runtime": options.runtime or "qjs",
            "device": device,
            "target": target,
            "hookFiles": [_hook_file(path, name, config) for path, (name, config) in hook_files.items()],
        },
    )


def _hook_rows(summary: object) -> list[dict] | None:
    # Guard against malformed payloads from the agent running inside the target app.
    return [row for row in summary if isinstance(row, dict)] if isinstance(summary, list) else None


def session_end(reason: str, message: str | None, duration: float | None, hook_summary: object) -> str:
    return _record(
        "session-end",
        {
            "reason": reason,
            "message": message,
            "duration": None if duration is None else round(duration, 3),
            "hooks": _hook_rows(hook_summary),
        },
    )
