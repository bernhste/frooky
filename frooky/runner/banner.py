from __future__ import annotations

import json
from importlib.resources import files
from itertools import zip_longest

import frida

from .. import __version__ as frooky_version

_LOGO = [
    "   ___    ____           ",
    "  / __\\  / _  |    _     _    _  _   _   _",
    " / _\\   | (_) |  / _ \\ / _ \\ | / /  | | | |",
    "/ /     / / | | | (_) | (_) ||  <   | |_| |",
    "\\/     /_/  |_|  \\___/ \\___/ |_|\\_\\  \\__, |",
    "                                     |___/",
    "",
    "  .------.      .-------.      .------.",
    "  | YAML |----->| FRIDA |----->| JSON |",
    "  '------'      '-------'      '------'",
]


def _agent_frida_version() -> str:
    version_path = files("frooky") / "agent" / "dist" / "version.json"
    return str(json.loads(version_path.read_text(encoding="utf-8"))["frida"])


def _format_version(version: str | None) -> str:
    return "unknown" if version in (None, "unknown") else f"v{version}"


def _format_group(group: dict[str, str]) -> list[str]:
    width = max(len(label) + 1 for label in group) + 1
    return [f"{(label + ':').ljust(width)}{value}" for label, value in group.items()]


def format_banner(device_frida_version: str | None, session_info: dict[str, str], keys: str) -> str:
    """The logo with the versions and the session next to it."""
    frida_versions = {
        "Frida host": _format_version(frida.__version__),
        "Frida device": _format_version(device_frida_version),
        "Frida agent": _format_version(_agent_frida_version()),
    }
    # Format as one group so values align, then separate Keys with a blank line.
    *session_lines, keys_line = _format_group({**session_info, "Keys": keys})
    info = [f"Frooky v{frooky_version}", "", *_format_group(frida_versions), "", *session_lines, "", keys_line]
    logo_width = max(len(line) for line in _LOGO)
    lines = [f"{logo.ljust(logo_width)}   {text}" for logo, text in zip_longest(_LOGO, info, fillvalue="")]
    return "\n".join(["", *lines, ""])
