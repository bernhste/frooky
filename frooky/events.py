from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Optional

from .palette import EVENT_JAVA_STYLE, EVENT_NATIVE_STYLE, EVENT_OBJC_STYLE, EVENT_SWIFT_STYLE
from .sanitize import escape_controls


@dataclass(frozen=True)
class EventKind:
    label: Callable[[dict], str]
    style: str
    id_key: str
    id_label: str
    # The first key the event has names the function; native hooks declared by offset have no symbol.
    function_keys: tuple[str, ...]
    function_label: str
    describe: Callable[[dict], str]

    def function_key(self, event: dict) -> str:
        return next((key for key in self.function_keys if key in event), self.function_keys[0])


def _describe_native(event: dict) -> str:
    if event.get("symbol"):
        return f"{event.get('module')}: {event.get('symbol')}"
    return f"{event.get('module')}+{event.get('offset')}"


def _describe_objc(event: dict) -> str:
    kind = "+" if event.get("methodType") == "class" else "-"
    return f"{kind}[{event.get('objcClass')} {event.get('method')}]"


def _swift_label(event: dict) -> str:
    kind = event.get("swiftKind")
    method_type = event.get("methodType")
    return f"swift ({kind}, {method_type})" if method_type else f"swift ({kind})"


# Keyed by the `type` of the agent's events (see docs/output.md).
EVENT_KINDS: dict[str, EventKind] = {
    "hook-java": EventKind(
        label=lambda event: f"java ({event.get('methodType')})",
        style=EVENT_JAVA_STYLE,
        id_key="javaClass",
        id_label="class",
        function_keys=("method",),
        function_label="method",
        describe=lambda event: f"{event.get('javaClass')}.{event.get('method')}",
    ),
    "hook-native": EventKind(
        label=lambda event: "native",
        style=EVENT_NATIVE_STYLE,
        id_key="module",
        id_label="module",
        function_keys=("symbol", "offset"),
        function_label="function",
        describe=_describe_native,
    ),
    "hook-objc": EventKind(
        label=lambda event: f"objc ({event.get('methodType')})",
        style=EVENT_OBJC_STYLE,
        id_key="objcClass",
        id_label="class",
        function_keys=("method",),
        function_label="method",
        describe=_describe_objc,
    ),
    "hook-swift": EventKind(
        label=_swift_label,
        style=EVENT_SWIFT_STYLE,
        id_key="swiftType",
        id_label="type",
        function_keys=("method",),
        function_label="method",
        describe=lambda event: f"{event.get('swiftType')}.{event.get('method')}",
    ),
}


def event_kind(event: dict) -> Optional[EventKind]:
    event_type = event.get("type")
    return EVENT_KINDS.get(event_type) if isinstance(event_type, str) else None


def describe_event(event: object) -> Optional[str]:
    if not isinstance(event, dict):
        return None
    kind = event_kind(event)
    # Escape untrusted names from the app (e.g. a module file name).
    return escape_controls(kind.describe(event)) if kind else None
