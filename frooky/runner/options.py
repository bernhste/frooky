from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class RunnerOptions:
    hook_paths: list[Path]
    output_path: Path
    # Each hook file as it is given on the command line, by its resolved path: the id of a file without `metadata.id`.
    hook_file_names: dict[Path, str] = field(default_factory=dict)
    device_id: str | None = None
    use_usb: bool = False
    remote: bool = False
    host: str | None = None
    certificate: str | None = None
    token: str | None = None
    attach_frontmost: bool = False
    attach_name: str | None = None
    attach_identifier: str | None = None
    attach_pid: int | None = None
    spawn: str | None = None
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
    runtime: str | None = None

    @property
    def agent_log_level(self) -> str:
        if self.agent_option_very_verbose:
            return "debug"
        if self.agent_option_verbose:
            return "info"
        return "warn"
