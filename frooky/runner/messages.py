from __future__ import annotations

from typing import Callable, Optional

from .feed import Feed
from .output import OutputWriter
from .sdk_enums import name_enums_in_events


def describe_message_type(message: dict) -> str:
    if message.get("type") != "send":
        return str(message.get("type"))
    payload = message.get("payload")
    if isinstance(payload, dict) and "frooky" in payload:
        return str(payload["frooky"])
    return "events" if isinstance(payload, str) else "send"


def create_message_handler(
    output: OutputWriter,
    feed: Feed,
    print_events: Callable[[], bool],
    on_event: Optional[Callable[[], None]] = None,
    on_progress: Optional[Callable[[dict], None]] = None,
    on_crash: Optional[Callable[[dict], None]] = None,
    on_batch: Optional[Callable[[], None]] = None,
    on_received: Optional[Callable[[str], None]] = None,
    on_self_termination: Optional[Callable[[dict], None]] = None,
):
    def on_message(message, data):
        msg_type = message.get("type")
        if on_received:
            on_received(describe_message_type(message))

        if msg_type == "error":
            feed.log("error", f"Agent error: {message.get('stack') or message.get('description') or message}")
            return

        if msg_type != "send":
            feed.log("warn", f"Unexpected agent message: {message}")
            return

        payload = message.get("payload")

        if isinstance(payload, dict) and payload.get("frooky") == "progress":
            if on_progress:
                on_progress(payload)
            return

        if isinstance(payload, dict) and payload.get("frooky") == "crash":
            if on_crash:
                on_crash(payload)
            return

        if isinstance(payload, dict) and payload.get("frooky") == "selfTermination":
            if on_self_termination:
                on_self_termination(payload)
            return

        if isinstance(payload, dict) and payload.get("frooky") == "userLog":
            feed.log(payload.get("level", "info"), str(payload.get("text", "")), payload.get("script"))
            return

        if isinstance(payload, dict) and payload.get("frooky") == "userSend":
            feed.log("info", str(payload.get("payload")), payload.get("script"))
            return

        if isinstance(payload, str) and payload.lstrip().startswith("{"):
            payload = name_enums_in_events(payload)
            lines = [line for line in payload.splitlines() if line]
            if not lines:
                return

            # OutputWriter returns False after close() to drop late events.
            if not output.append(payload):
                return
            output.record_events(lines)

            if on_event:
                for _ in lines:
                    on_event()
            if on_batch:
                on_batch()

            # Defer JSON parsing to the feed's printer thread instead of Frida's callback thread.
            if print_events():
                for line in lines:
                    feed.event(line)
            return

        feed.log("warn", f"Unexpected agent message: {payload}")

    return on_message


def create_log_handler(feed: Feed, source: Optional[str] = None, on_received: Optional[Callable[[str], None]] = None):
    def on_log(level: str, text: str) -> None:
        if on_received:
            on_received("log")
        feed.log(level, text, source)

    return on_log


def create_user_script_message_handler(script_name: str, feed: Feed):
    def on_message(message, data):
        if message.get("type") == "send":
            feed.log("info", str(message.get("payload")), script_name)
        elif message.get("type") == "error":
            feed.log("error", str(message.get("stack", message.get("description"))), script_name)
        else:
            feed.log("info", str(message), script_name)

    return on_message
