from __future__ import annotations

from collections.abc import Callable

from .event_lines import is_call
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
    on_progress: Callable[[dict], None] | None = None,
    on_crash: Callable[[dict], None] | None = None,
    on_batch: Callable[[], None] | None = None,
    on_received: Callable[[str], None] | None = None,
    on_self_termination: Callable[[dict], None] | None = None,
):
    def log_script_line(payload: dict) -> None:
        feed.log(payload.get("level", "info"), str(payload.get("text", "")), payload.get("script"))

    def log_script_message(payload: dict) -> None:
        feed.log("info", str(payload.get("payload")), payload.get("script"))

    handlers: dict[str, Callable[[dict], None] | None] = {
        "progress": on_progress,
        "crash": on_crash,
        "selfTermination": on_self_termination,
        "userLog": log_script_line,
        "userSend": log_script_message,
    }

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

        if isinstance(payload, dict) and payload.get("frooky") in handlers:
            handler = handlers[payload["frooky"]]
            if handler:
                handler(payload)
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

            if on_batch:
                on_batch()

            # Defer JSON parsing to the feed's printer thread instead of Frida's callback thread.
            if print_events():
                feed.events([line for line in lines if is_call(line)])
            return

        feed.log("warn", f"Unexpected agent message: {payload}")

    return on_message


def create_log_handler(feed: Feed, source: str | None = None, on_received: Callable[[str], None] | None = None):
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
