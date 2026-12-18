from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional


@dataclass
class RunnerOptions:
    hook_paths: list[Path]
    output_path: Path
    device_id: Optional[str] = None
    use_usb: bool = False
    remote: bool = False
    host: Optional[str] = None
    certificate: Optional[str] = None
    token: Optional[str] = None
    attach_frontmost: bool = False
    attach_name: Optional[str] = None
    attach_identifier: Optional[str] = None
    attach_pid: Optional[int] = None
    spawn: Optional[str] = None
    user_scripts: list[Path] = field(default_factory=list)
    agent_option_verbose: bool = False
    agent_option_very_verbose: bool = False
    print_events: bool = False
    keep_empty_fields: bool = False
    frida_types: bool = False
    minimal: bool = False
    # "ndjson" or "json".
    output_format: str = "ndjson"
    watch: bool = False
    # Frida script runtime ("qjs" or "v8") for the frooky agent and user scripts; None uses Frida's default (QuickJS).
    runtime: Optional[str] = None

    @property
    def agent_log_level(self) -> str:
        if self.agent_option_very_verbose:
            return "debug"
        if self.agent_option_verbose:
            return "info"
        return "warn"
