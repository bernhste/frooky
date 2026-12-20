from __future__ import annotations

import json
import re
import threading
import time
from collections import deque
from contextlib import contextmanager
from datetime import datetime
from typing import Generator, Optional, Sequence

from rich.console import Console, ConsoleOptions, Group, RenderResult
from rich.live import Live
from rich.measure import Measurement
from rich.spinner import Spinner
from rich.style import Style
from rich.table import Table
from rich.text import Span, Text

from ..palette import ACCENT_STYLES, LEVEL_STYLES
from ..pp_hook_event import format_hook_event
from ..sanitize import escape_controls, escape_strings

# Captures the hook call number from agent "Decoded ... [call N] " debug logs.
_DECODED_LOG_PATTERN = re.compile(r"^Decoded .*?\[call (\d+)\] ")

# Control characters except ESC, tab, and line feed; see _log_message_text().
_CONTROL_EXCEPT_ESC = re.compile(r"[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]")

# Frida reports console.warn() as "warning".
_LEVEL_ALIASES = {"warning": "warn"}


def normalize_level(level: str) -> str:
    level = str(level).lower()
    return _LEVEL_ALIASES.get(level, level)


def _log_message_text(message: str, style: str, colored: bool) -> Text:
    """Strip terminal escape sequences from untrusted log text; only user scripts (`colored`) keep SGR colors without links."""
    if not colored or "\x1b" not in message:
        return Text(escape_controls(message, keep_lines=True), style=style)
    # Let from_ansi() parse ESC sequences (colors/links) and drop all other control sequences.
    text = Text.from_ansi(_CONTROL_EXCEPT_ESC.sub(lambda m: f"\\x{ord(m.group()):02x}", message), style=style)
    text.spans = [Span(span.start, span.end, span.style.clear_meta_and_links() if isinstance(span.style, Style) else span.style) for span in text.spans]
    return text


class HookStatus:
    """Thread-safe hook counts shared between Frida's callback thread and the status bar refresh thread.

    update() replaces the counts tuple atomically; snapshot() copies that reference so all fields match one report.
    """

    def __init__(self):
        # (hooked, resolving, not_found, waiting); None until the first progress report.
        self._counts: Optional[tuple[int, int, int, int]] = None

    def update(self, hooked: int, resolving: int, not_found: int = 0, waiting: int = 0) -> None:
        self._counts = (hooked, resolving, not_found, waiting)

    def snapshot(self) -> HookStatus:
        copy = HookStatus()
        copy._counts = self._counts
        return copy

    @property
    def hooked(self) -> int:
        return self._counts[0] if self._counts else 0

    @property
    def busy(self) -> bool:
        counts = self._counts
        return counts is None or counts[1] > 0

    def describe(self) -> str:
        counts = self._counts
        if counts is None:
            return "Loading hooks..."
        hooked, resolving, not_found, waiting = counts
        if resolving == 0:
            return ", ".join([f"Hooks ready: {hooked:,} hooked", *_describe_unhooked(not_found, waiting)])
        return f"Resolving hooks: {hooked:,} hooked, {resolving:,} resolving"

    def describe_unhooked(self) -> list[str]:
        counts = self._counts
        return _describe_unhooked(counts[2], counts[3]) if counts else []

    def summary(self) -> Optional[str]:
        counts = self._counts
        if counts is None or counts[1] > 0:
            return None
        return ", ".join([f"{counts[0]:,} hooked", *_describe_unhooked(counts[2], counts[3])])


def _describe_unhooked(not_found: int, waiting: int) -> list[str]:
    parts = []
    if waiting:
        parts.append(f"{waiting:,} waiting")
    if not_found:
        parts.append(f"{not_found:,} not found")
    return parts


# Agent HookStatistic states in display order (see hookDescriptions.ts).
_STATISTIC_STATES = {"installed": "hooked", "waiting": "waiting", "resolving": "resolving", "notFound": "not found"}


class HangingText:
    # Keep a small minimum width so this column shrinks before neighboring columns wrap.
    MIN_WIDTH = 16

    def __init__(self, text: Text, indent: int = 2):
        self.text = text
        self.indent = indent

    def __rich_measure__(self, console: Console, options: ConsoleOptions) -> Measurement:
        width = max((line.cell_len + (self.indent if i > 0 else 0) for i, line in enumerate(self.text.split())), default=0)
        return Measurement(min(width, self.MIN_WIDTH), width)

    def __rich_console__(self, console: Console, options: ConsoleOptions) -> RenderResult:
        width = options.max_width
        for i, line in enumerate(self.text.split()):
            if i == 0 and line.cell_len <= width:
                yield line
                continue
            for j, wrapped in enumerate(line.wrap(console, max(width - self.indent, 1), overflow="fold")):
                yield wrapped if i == 0 and j == 0 else Text(" " * self.indent) + wrapped


def format_hook_statistics(statistics: list[dict]) -> Table:
    table = Table(box=None, padding=(0, 1), pad_edge=False, header_style="bold", title="Hook statistics", title_justify="left", title_style="bold")
    table.add_column("State", no_wrap=True)
    table.add_column("Overloads", justify="right", no_wrap=True)
    table.add_column("Events", justify="right", no_wrap=True)
    table.add_column("Filtered", justify="right", no_wrap=True)
    # Header wraps while values (e.g. "2,345 ms") fit within 9 cells.
    table.add_column("Decoding time (sum)", justify="right", max_width=9)
    table.add_column("Target")
    table.add_column("File", overflow="fold")
    order = list(_STATISTIC_STATES)
    # Escape untrusted names from hook files and the target app.
    statistics = escape_strings(statistics)
    rows = sorted(
        statistics,
        key=lambda row: (order.index(row["state"]) if row["state"] in order else len(order), row["config"], row.get("declaration", row["target"]), row["target"]),
    )
    # Assign colors by sorted file name so a file keeps its color as states change.
    file_styles = {config: ACCENT_STYLES[i % len(ACCENT_STYLES)] for i, config in enumerate(sorted({row["config"] for row in rows}))}
    for row in rows:
        installed = row["state"] == "installed"
        waiting = row["state"] in ("waiting", "resolving")
        cells = [
            Text(_STATISTIC_STATES.get(row["state"], row["state"]), style="" if installed else "bold gold1"),
            f"{row['overloads']:,}" if installed and row.get("overloads") is not None else "-",
            f"{row['events']:,}" if installed else "-",
            f"{row.get('filtered', 0):,}" if installed else "-",
            _format_milliseconds(row.get("decodeMs", 0)) if installed else "-",
            HangingText(_format_target(row, row["waitsFor"] if waiting else None)),
            row["config"],
        ]
        table.add_row(*cells, style=file_styles[row["config"]])
    if not rows:
        table.add_row("-", "-", "-", "-", "-", "no hooks loaded", "")
    return table


def _format_target(row: dict, waits_for: Optional[str] = None) -> Text:
    target = Text(row["target"])
    declaration = row.get("declaration")
    if declaration and _is_pattern(declaration):
        target.append(f"\nvia {_short_pattern(declaration, row['target'])}", style="dim")
    if waits_for:
        target.append(f"\nwaits for {waits_for}", style="dim")
    for other in row.get("alsoHookedBy", []):
        target.append(f"\n{_describe_also_hooked(row, other)}", style="dim")
    return target


def _is_pattern(declaration: str) -> bool:
    """Only wildcard declarations are patterns (e.g. $init naming a constructor is not)."""
    return "*" in declaration


def _short_pattern(declaration: str, target: str) -> str:
    owner, separator, name = declaration.rpartition("!" if "!" in declaration else ".")
    return name if separator and target.startswith(owner + separator) else declaration


def _describe_also_hooked(row: dict, other: dict) -> str:
    text = "also hooked"
    if other.get("overloads") is not None and row.get("overloads") and other["overloads"] < row["overloads"]:
        text += f": {other['overloads']} of {row['overloads']} overloads"
    alias = other["target"] != row["target"]
    if alias:
        text += f" as {other['target']}"
    pattern = _is_pattern(other["declaration"])
    if pattern:
        text += f" via {_short_pattern(other['declaration'], other['target'])}"
    if other["config"] != row["config"]:
        text += f" in {other['config']}"
    elif not alias and not pattern:
        text += " by another declaration"
    return text


def _format_milliseconds(milliseconds: float) -> str:
    return f"{milliseconds:,.0f} ms" if milliseconds < 1000 else f"{milliseconds / 1000:,.1f} s"


def _format_duration(seconds: float) -> str:
    minutes, seconds = divmod(int(seconds), 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02}:{seconds:02}" if hours else f"{minutes:02}:{seconds:02}"


def _format_rate(rate: float) -> str:
    return f"{rate:,.0f}/s" if rate >= 10 or rate == 0 else f"{rate:.1f}/s"


class _StatusBar:
    # Fixed 256-color palette values to avoid theme-redefined ANSI colors.
    STYLE = "grey93 on grey23"
    LABEL_STYLE = "grey66 on grey23"
    VALUE_STYLE = "bold grey93 on grey23"
    SEPARATOR = "  │  "
    # Averaging window for the event rate; shorter windows jitter because the agent batches every 100 ms.
    RATE_WINDOW_SECONDS = 1.0
    # Fixed widths for right-aligned counters so the bar does not jump as counts grow.
    HOOKS_WIDTH = len("999")
    EVENTS_WIDTH = len("999,999")
    RATE_WIDTH = len("1,000/s")

    def __init__(self, feed: Feed):
        self._feed = feed
        self._spinner = Spinner("dots", style="turquoise2")
        self._samples: deque[tuple[float, int]] = deque()

    def _rate(self, now: float, count: int) -> float:
        self._samples.append((now, count))
        while len(self._samples) > 1 and now - self._samples[0][0] > self.RATE_WINDOW_SECONDS:
            self._samples.popleft()
        since, count_then = self._samples[0]
        return (count - count_then) / (now - since) if now - since >= self.RATE_WINDOW_SECONDS / 2 else 0.0

    def _segments(self, segments: list[Text]) -> Text:
        text = Text(style=self.STYLE)
        for i, segment in enumerate(segments):
            if i:
                text.append(self.SEPARATOR, style="grey42 on grey23")
            text.append_text(segment)
        return text

    def _field(self, label: str, value: str) -> Text:
        return Text.assemble((f"{label} ", self.LABEL_STYLE), (value, self.VALUE_STYLE))

    def build(self, now: float, width: int) -> Text:
        feed = self._feed
        hook_status = feed._hook_status
        if hook_status is not None:
            hook_status = hook_status.snapshot()
        event_count, last_event = feed._event_status
        if hook_status is None and event_count is None:
            return Text("", end="")

        left: list[Text] = []
        if hook_status is not None:
            if hook_status.busy:
                left.append(Text.assemble(self._spinner.render(now), " ", (hook_status.describe(), "bold gold1 on grey23")))
            else:
                hooks = self._field("# Hooks", f"{hook_status.hooked:,}".rjust(self.HOOKS_WIDTH))
                unhooked = hook_status.describe_unhooked()
                if unhooked:
                    hooks.append(f" ({', '.join(unhooked)})", style="bold gold1 on grey23")
                left.append(hooks)
        right: list[Text] = []
        if event_count is not None:
            left.append(self._field("Last Event", last_event))
            right.append(self._field("# Events", f"{event_count:,}".rjust(self.EVENTS_WIDTH)))
            right.append(self._field("Event Rate", _format_rate(self._rate(now, event_count)).rjust(self.RATE_WIDTH)))
        if feed._started_at is not None:
            right.append(self._field("Running", _format_duration(now - feed._started_at)))

        left_text = self._segments(left)
        right_text = self._segments(right)
        room = width - 2 - right_text.cell_len - (2 if right else 0)
        if left_text.cell_len > room:
            left_text.truncate(max(room, 0), overflow="ellipsis")

        bar = Text(" ", style=self.STYLE, no_wrap=True, overflow="ellipsis", end="")
        bar.append_text(left_text)
        bar.append(" " * max(width - 2 - left_text.cell_len - right_text.cell_len, 0))
        bar.append_text(right_text)
        bar.append(" ")
        bar.truncate(width, overflow="ellipsis")
        return bar

    def __rich_console__(self, console: Console, options: ConsoleOptions) -> RenderResult:
        yield self.build(console.get_time(), options.max_width)


class Feed:
    """Thread-safe terminal feed above a live status bar; prints hook events on a background thread between start() and stop().

    Drops the oldest queued events when the terminal falls behind; the output file still receives every event.
    """

    # ~1 second of terminal output before dropping oldest queued events.
    EVENT_BACKLOG = 500
    # Events printed with one write. Every write briefly releases Python's interpreter lock, which restarts the 5 ms
    # after which a waiting thread gets it: with one write per event, Frida's callback thread would wait for all of them.
    PRINT_BATCH = 50
    STOP_TIMEOUT_SECONDS = 2.0
    NOTICE_INTERVAL_SECONDS = 1.0
    ERROR_INTERVAL_SECONDS = 5.0
    LOG_LEVEL_WIDTH = 5
    LOG_INDENT = len("HH:MM:SS") + 2 + LOG_LEVEL_WIDTH + 2

    def __init__(self, console: Optional[Console] = None):
        self.console = console or Console(highlight=False)
        self._hook_status: Optional[HookStatus] = None
        # Replaced atomically as a tuple so count and last event stay from the same batch.
        self._event_status: tuple[Optional[int], str] = (None, "")
        self._started_at: Optional[float] = None
        self._status_bar = _StatusBar(self)
        self._live = Live(self._status_bar, console=self.console, refresh_per_second=8, transient=False)
        self._events: deque[dict | str] = deque()
        self._events_changed = threading.Condition()
        self._closed = False
        self._skipped_events = 0
        self._skipped_reported_at = float("-inf")
        self._failed_events = 0
        self._failure_reported_at = float("-inf")
        self._printer_thread: Optional[threading.Thread] = None

    def start(self) -> None:
        self._started_at = self.console.get_time()
        with self._events_changed:
            self._closed = False
        self._printer_thread = threading.Thread(target=self._print_events, name="frooky-event-printer", daemon=True)
        self._printer_thread.start()
        self._live.start()

    def stop(self) -> None:
        with self._events_changed:
            self._closed = True
            self._events_changed.notify_all()
        printer, self._printer_thread = self._printer_thread, None
        if printer is not None:
            printer.join(timeout=self.STOP_TIMEOUT_SECONDS)
            if printer.is_alive():
                with self._events_changed:
                    self._skipped_events += len(self._events)
                    self._events.clear()
                # Only the events currently being printed remain.
                printer.join(timeout=self.STOP_TIMEOUT_SECONDS)
        self._report_skipped_events(force=True)
        self._live.stop()

    @contextmanager
    def paused(self) -> Generator[None, None, None]:
        self._live.transient = True
        self._live.stop()
        try:
            yield
        finally:
            self._live.transient = False
            self._live.start()

    def print(self, text: str | Text = "") -> None:
        self.console.print(Text(text) if isinstance(text, str) else text, soft_wrap=True)

    def log(self, level: str, message: str, source: Optional[str] = None) -> None:
        level = normalize_level(level)
        style = LEVEL_STYLES.get(level, "")

        text = Text()
        if source:
            text.append(f"[{escape_controls(str(source))}] ", style="dim")
        message = message.rstrip("\n")
        message_style = self._decoder_style(message) or style
        text.append_text(_log_message_text(message, message_style, colored=source is not None))

        line = Text.assemble(
            (datetime.now().strftime("%H:%M:%S"), "dim"),
            "  ",
            (escape_controls(level.upper()[: self.LOG_LEVEL_WIDTH]).ljust(self.LOG_LEVEL_WIDTH), f"bold {style}"),
            "  ",
        )
        indent = "\n" + " " * self.LOG_INDENT
        for i, wrapped in enumerate(text.wrap(self.console, max(self.console.width - self.LOG_INDENT, 1), overflow="fold")):
            if i:
                line.append(indent)
            line.append_text(wrapped)
        self.console.print(line, no_wrap=True, crop=True)

    def _decoder_style(self, message: str) -> Optional[str]:
        match = _DECODED_LOG_PATTERN.match(message)
        if not match:
            return None
        return ACCENT_STYLES[int(match.group(1)) % len(ACCENT_STYLES)]

    def hook_statistics(self, statistics: list[dict]) -> None:
        self.console.print(format_hook_statistics(statistics))

    def event(self, event: dict | str) -> None:
        self.events([event])

    def events(self, events: Sequence[dict | str]) -> None:
        with self._events_changed:
            if self._closed:
                return
            if self._printer_thread is not None:
                self._events.extend(events)
                for _ in range(len(self._events) - self.EVENT_BACKLOG):
                    self._events.popleft()
                    self._skipped_events += 1
                self._events_changed.notify()
                return
        self._print_batch(events)

    def _print_events(self) -> None:
        while True:
            with self._events_changed:
                while not self._events and not self._closed:
                    self._events_changed.wait()
                if not self._events:
                    return
                batch = [self._events.popleft() for _ in range(min(self.PRINT_BATCH, len(self._events)))]
                caught_up = not self._events
            # Flush any pending skipped-event notice immediately once the queue drains.
            self._report_skipped_events(force=caught_up)
            self._print_batch(batch)

    def _print_batch(self, events: Sequence[dict | str]) -> None:
        texts = [text for text in map(self._format_event, events) if text is not None]
        try:
            if texts:
                self.console.print(Group(*texts), no_wrap=True, crop=True)
        except Exception as e:
            self._report_failed_event(e)

    def _format_event(self, event: dict | str) -> Optional[Text]:
        try:
            if isinstance(event, str):
                event = json.loads(event)
            return format_hook_event(event, self.console.width)
        except Exception as e:
            self._report_failed_event(e)
            return None

    def _report_skipped_events(self, force: bool = False) -> None:
        now = time.monotonic()
        with self._events_changed:
            if not self._skipped_events or (not force and now - self._skipped_reported_at < self.NOTICE_INTERVAL_SECONDS):
                return
            skipped, self._skipped_events = self._skipped_events, 0
            self._skipped_reported_at = now
        self.log("warn", f"Skipped printing {skipped:,} {'event' if skipped == 1 else 'events'} to keep up; the output file has all events")

    def _report_failed_event(self, error: Exception) -> None:
        now = time.monotonic()
        with self._events_changed:
            self._failed_events += 1
            if now - self._failure_reported_at < self.ERROR_INTERVAL_SECONDS:
                return
            failed, self._failed_events = self._failed_events, 0
            self._failure_reported_at = now
        what = "an event" if failed == 1 else f"{failed:,} events, the last"
        self.log("error", f"Failed to print {what}: {type(error).__name__}: {error}")

    def status(self, event_count: int, last_event: str) -> None:
        self._event_status = (event_count, last_event)

    def hook_status(self, hook_status: Optional[HookStatus]) -> None:
        self._hook_status = hook_status

    def render_status_bar(self) -> Text:
        return self._status_bar.build(self.console.get_time(), self.console.width)
