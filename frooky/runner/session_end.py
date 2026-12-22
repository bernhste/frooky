"""Why a session ended, and what is known about it."""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import datetime

import frida
from rich.text import Text

from ..palette import LEVEL_STYLES
from ..sanitize import escape_controls, escape_strings

USER_INTERRUPT = "user interrupt"
PROCESS_TERMINATED = "process-terminated"


@dataclass(frozen=True)
class _Detachment:
    reason: str
    crash: frida.Crash | None
    at: float


@dataclass(frozen=True)
class _AgentMessage:
    type: str
    at: float
    clock: datetime


@dataclass
class SessionEnd:
    # Frida's reason, USER_INTERRUPT or "error: <message>"; None while the session runs.
    stop_reason: str | None = None
    crash: frida.Crash | None = None
    # Agent report of a native exception; Frida's crash object is empty on Android.
    agent_crash: dict | None = None
    detachment: _Detachment | None = None
    pid: int | None = None
    spawned: bool = False
    # time.monotonic() values.
    attached_at: float | None = None
    hooks_ready_at: float | None = None
    last_agent_message: _AgentMessage | None = None
    failed_rpc_calls: list[str] = field(default_factory=list)

    def record_detachment(self, reason: str, crash: frida.Crash | None) -> bool:
        """Returns whether this is why the session ended."""
        # "application-requested" is frooky's own detach.
        if self.detachment is None and reason != "application-requested":
            self.detachment = _Detachment(reason, crash, time.monotonic())
        if self.stop_reason is not None:
            return False
        self.crash = crash
        self.stop_reason = reason
        return True

    def record_agent_message(self, message_type: str) -> None:
        self.last_agent_message = _AgentMessage(message_type, time.monotonic(), datetime.now())

    def record_agent_crash(self, crash: dict) -> None:
        # Escape untrusted data from the agent before it reaches the terminal summary.
        crash = escape_strings(crash)
        backtrace = crash.get("backtrace")
        hooks = crash.get("hooks")
        crash["backtrace"] = [frame for frame in backtrace if isinstance(frame, dict)] if isinstance(backtrace, list) else []
        crash["hooks"] = [str(hook) for hook in hooks] if isinstance(hooks, list) else []
        self.agent_crash = crash

    @property
    def exit_code(self) -> int:
        return 0 if self.stop_reason in (None, USER_INTERRUPT) else 1

    # For the `session-end` record: a fixed word, i.e. Frida's reason, "user-interrupt" or "error".
    @property
    def reason(self) -> str:
        if self.stop_reason is None:
            return "stopped"
        if self.stop_reason == USER_INTERRUPT:
            return "user-interrupt"
        return "error" if self.stop_reason.startswith("error: ") else self.stop_reason

    @property
    def message(self) -> str | None:
        if self.reason == "error" and self.stop_reason:
            return self.stop_reason.removeprefix("error: ")
        text = self._reason_text()
        return text if text.startswith("process crashed") else None

    def describe(self) -> str:
        # Escape untrusted text such as a crash summary containing app module names.
        return escape_controls(self._reason_text())

    def _reason_text(self) -> str:
        if self.crash is not None:
            return f"process crashed ({self.crash.summary})"
        # Only trust the agent crash report once the process actually terminated.
        if self.agent_crash is not None and self.stop_reason == PROCESS_TERMINATED:
            return f"process crashed ({self.agent_crash.get('type')} at {self.agent_crash.get('address')})"
        if self.stop_reason == USER_INTERRUPT:
            return "stopped by user (Ctrl+C)"
        if self.stop_reason and self.stop_reason.startswith("error: "):
            return "E" + self.stop_reason[1:]
        if self.stop_reason:
            return self.stop_reason[0].upper() + self.stop_reason[1:].replace("-", " ")
        return "stopped"

    def crash_details(self, platform: str | None) -> list[Text]:
        if self.stop_reason != PROCESS_TERMINATED:
            return []
        lines = _agent_crash_lines(self.agent_crash) if self.agent_crash else []
        if platform == "android":
            # Shown even after a Java crash, which the agent does not see as a native exception.
            crashed = self.crash is not None or self.agent_crash is not None
            hint = "For the full crash report" if crashed else "If the app crashed, for the crash report"
            lines.append(Text(f"  {hint} run: adb logcat -d -b crash", style="dim"))
            if not crashed:
                # Android kills unresponsive apps (ANR), e.g. when hooks slow startup too much.
                lines.append(Text("  If the app stopped responding (ANR), run: adb logcat -d -b events | grep am_anr", style="dim"))
        return lines

    def detachment_log(self) -> Iterator[tuple[str, str]]:
        """Log level and text of each line about a session that ended by itself."""
        if self.detachment is None or self.stop_reason == USER_INTERRUPT:
            return
        yield "info", self._describe_detachment(self.detachment)
        yield from self._describe_crash_reports(self.detachment)
        yield from self._describe_last_agent_activity(self.detachment)

    def _describe_detachment(self, detachment: _Detachment) -> str:
        pid = self.pid if self.pid is not None else "unknown"
        parts = [f"Session detached: {escape_controls(str(detachment.reason))} (pid {pid})"]
        if self.attached_at is not None:
            start = "spawn" if self.spawned else "attach"
            parts.append(f"{_seconds_between(self.attached_at, detachment.at)} after {start}")
        if self.hooks_ready_at is None:
            parts.append("before the hooks were ready")
        else:
            parts.append(f"{_seconds_between(self.hooks_ready_at, detachment.at)} after hooks ready")
        return ", ".join(parts)

    def _describe_crash_reports(self, detachment: _Detachment) -> Iterator[tuple[str, str]]:
        crash = detachment.crash
        if crash is not None:
            yield "info", f"Crash reported by Frida: {escape_controls(str(crash.summary))}"
            yield "debug", f"Frida crash object: pid {crash.pid}, process {escape_controls(str(crash.process_name))}"
            yield "debug", f"Frida crash parameters: {escape_strings(crash.parameters)}"
            yield "debug", f"Frida crash report:\n{crash.report}"
        if self.agent_crash is not None:
            yield "info", f"Crash reported by the agent: {self.agent_crash.get('type')} at {self.agent_crash.get('address')}"
            yield "debug", f"Agent crash report:\n{json.dumps(self.agent_crash, indent=2)}"
        if crash is None and self.agent_crash is None:
            yield "info", "No crash reported by Frida or the agent"

    def _describe_last_agent_activity(self, detachment: _Detachment) -> Iterator[tuple[str, str]]:
        last = self.last_agent_message
        if last is None:
            yield "debug", "No message received from the agent"
        else:
            clock = last.clock.strftime("%H:%M:%S.%f")[:-3]
            before = _seconds_between(last.at, detachment.at)
            yield "debug", f"Last message from the agent: {escape_controls(last.type)} at {clock}, {before} before the session detached"
        for call in self.failed_rpc_calls:
            yield "debug", f"RPC call failed because the session was gone: {escape_controls(call)}"


def _agent_crash_lines(crash: dict) -> list[Text]:
    lines = []
    backtrace = crash.get("backtrace") or []
    crashed_in = list(dict.fromkeys(str(frame["hook"]) for frame in backtrace if frame.get("hook")))
    hooks = crash.get("hooks") or []
    if crashed_in:
        lines.append(Text.assemble("  Crashed in hooked function: ", (", ".join(crashed_in), f"bold {LEVEL_STYLES['error']}")))
    elif hooks:
        lines.append(
            Text.assemble(
                "  No hooked function on the crashing stack, but hooks in its modules: ",
                (", ".join(hooks), f"bold {LEVEL_STYLES['warn']}"),
            )
        )
    if crashed_in or hooks:
        lines.append(Text("    A hook at a wrong offset or with wrong params can corrupt the app's code or data.", style="dim"))
    if backtrace:
        lines.append(Text("  Backtrace:"))
        lines.extend(_format_crash_frame(frame) for frame in backtrace)
    return lines


def _seconds_between(start: float, end: float) -> str:
    return f"{max(end - start, 0):.1f} s"


def _format_crash_frame(frame: dict) -> Text:
    address, _, location = str(frame.get("frame", "")).partition(" ")
    module, _, symbol = location.partition("!")
    hook = frame.get("hook")
    if hook:
        style = f"bold {LEVEL_STYLES['error']}"
        return Text.assemble("  → ", (f"{address} {location}", style), (f"  ← hook {hook}", style))
    return Text.assemble("    ", (address, "dim"), " ", (module, LEVEL_STYLES["info"]), ("!", "dim"), symbol)
