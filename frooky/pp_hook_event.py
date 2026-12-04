from __future__ import annotations

import pprint as _pprint
import re as _re
from datetime import datetime as _datetime

from rich.cells import cell_len as _cell_len
from rich.cells import split_graphemes as _split_graphemes
from rich.text import Text

from .palette import (
    EVENT_BORDER_STYLE,
    EVENT_JAVA_STYLE,
    EVENT_KEY_STYLE,
    EVENT_NATIVE_STYLE,
    EVENT_OBJC_STYLE,
    EVENT_PARAM_STYLES,
    EVENT_SWIFT_STYLE,
)

_DEFAULT_WIDTH = 120
_MIN_WIDTH = 60
_GUTTER = "│ "
_WRAP_INDENT = "    "
_ITEM_PREFIX = "    "
_VALUE_INDENT = "      "
_LABEL_ARGS_IN = "arguments in:"
_LABEL_ARGS_OUT = "arguments out:"
_LABEL_RET = "returns:"
_LABEL_STACK = "stack trace"
# Where the values of the one-line fields start: the longest key, "stack trace:", plus two spaces.
_KEY_WIDTH = 14
_TAB_SIZE = 4

# Values use the terminal's default foreground, i.e. no style.
_VALUE_STYLE = ""

# A run of text and its Rich style.
_Span = tuple[str, str]

# Integer types whose values the agent sends as decimal strings because a JS number can't hold
# 64 bits exactly: the native aliases of int64/uint64/long/ulong/size_t/ssize_t in
# nativeFridaType.ts, plus Java's long (PrimitiveDecoder.ts). Printed without quotes.
_INTEGER_STRING_TYPES = {
    "int64", "int64_t", "long long", "signed long long", "long long int", "llong",
    "uint64", "uint64_t", "unsigned long long", "unsigned long long int", "ullong",
    "long", "signed long", "long int", "intptr_t", "ptrdiff_t", "off_t", "time_t",
    "ulong", "unsigned long", "unsigned long int", "uintptr_t",
    "size_t", "ssize_t",
}  # fmt: skip
_INTEGER_STRING = _re.compile(r"-?\d+")

# C0 and C1 control characters: printed escaped, e.g. `\x1b`, so app data can't move the cursor or
# inject terminal escape sequences. Line breaks and tabs are handled before where a value may span lines.
_CONTROL = _re.compile(r"[\x00-\x1f\x7f-\x9f]")

# A decoder's output is an envelope of exactly these keys (see DecodedValue in the TS agent);
# "name" is optional. Anything matching this shape gets unwrapped down to its leaf value below.
_DECODED_VALUE_KEYS = {"type", "value", "name"}


def _escape_controls(text: str) -> str:
    return _CONTROL.sub(lambda m: f"\\x{ord(m.group()):02x}", text)


def _text_lines(value: object) -> list[str]:
    """`value` as text split at its line breaks, with tabs expanded, so each line can get its own gutter."""
    return str(value).expandtabs(_TAB_SIZE).splitlines() or [""]


def _wrap_offsets(text: str, first: int, rest: int) -> list[int]:
    """The indices that hard-wrap `text` into a first line of at most `first` terminal cells and further
    lines of at most `rest`, e.g. 2 cells for each CJK character or emoji."""
    if text.isascii():
        return list(range(first, len(text), rest))
    offsets = []
    limit = first
    used = 0
    for start, _end, size in _split_graphemes(text)[0]:
        if used and used + size > limit:
            offsets.append(start)
            limit = rest
            used = 0
        used += size
    return offsets


def _slice_spans(spans: list[_Span], start: int, end: int) -> list[_Span]:
    """The characters `start` to `end` of `spans`, each run keeping its style."""
    out = []
    pos = 0
    for text, style in spans:
        piece = text[max(start - pos, 0) : max(end - pos, 0)]
        if piece:
            out.append((piece, style))
        pos += len(text)
    return out


class _Box:
    """Collects one event box as a single Text: its top border, the lines behind a left border, wrapped to the box
    width in terminal cells, and its bottom border."""

    def __init__(self, width: int, label: str, label_style: str):
        self.width = width
        self.text_max = width - len(_GUTTER) - 1
        self.text = Text()
        tag = f" {label} "
        dashes = "─" * max(width - _cell_len(tag) - 3, 0)
        self.text.append("┌─", EVENT_BORDER_STYLE)
        self.text.append(tag, label_style)
        self.text.append(f"{dashes}┐", EVENT_BORDER_STYLE)

    def add(self, spans: list[_Span] | None = None) -> None:
        self.text.append("\n")
        self.text.append(_GUTTER if spans else _GUTTER.rstrip(), EVENT_BORDER_STYLE)
        for piece, style in spans or ():
            self.text.append(piece, style)

    def add_wrapped(self, text: str | list[_Span], continuation_indent: str, head: str = "", head_style: str = "") -> None:
        """Add `head` + `text`, hard-wrapping `text` so no line exceeds the box.

        `text` is printed in the value style, or given as styled spans. `head` is a short prefix that never wraps,
        e.g. an argument's indent or a field's key, printed in `head_style`. Continuation lines start with
        `continuation_indent`.
        """
        raw = [(text, _VALUE_STYLE)] if isinstance(text, str) else text
        spans = [(_escape_controls(piece), style) for piece, style in raw]
        plain = "".join(piece for piece, _ in spans)
        if not plain:
            self.add([(head.rstrip(), head_style)] if head.strip() else None)
            return
        first = max(self.text_max - _cell_len(head), 1)
        rest = max(self.text_max - _cell_len(continuation_indent), 1)
        bounds = [0, *_wrap_offsets(plain, first, rest), len(plain)]
        self.add([(head, head_style), *_slice_spans(spans, bounds[0], bounds[1])])
        for start, end in zip(bounds[1:], bounds[2:]):
            self.add([(continuation_indent, ""), *_slice_spans(spans, start, end)])

    def close(self) -> Text:
        self.text.append("\n")
        self.text.append(f"└{'─' * (self.width - 2)}┘", EVENT_BORDER_STYLE)
        return self.text


def _is_decoded_value(v) -> bool:
    return isinstance(v, dict) and "value" in v and len(v) <= 3 and all(k in _DECODED_VALUE_KEYS for k in v)


def _entry_name(v) -> str | None:
    """The name of a named DecodedValue, e.g. a decoded Bundle's key; None for anything else."""
    if isinstance(v, dict) and v.keys() <= _DECODED_VALUE_KEYS and isinstance(v.get("name"), str) and v["name"]:
        return v["name"]
    return None


def _unwrap(v):
    """Recursively strip {type, value, name} decoder envelopes down to their leaf values.

    A decoded object's fields (e.g. an Intent's `flags`, `extras`, ...) are themselves decoder
    envelopes even though the object holding them isn't one, so plain dicts are walked field by
    field rather than only unwrapping at the top level. A list of named DecodedValues with distinct
    names (e.g. a decoded Bundle's key/value pairs) becomes a dict keyed by name instead of a bare
    list, so the value stays associated with the name it came from; any other list (e.g. a decoded
    Set<String>'s elements, or dicts with keys of their own) stays a plain list.
    """
    if _is_decoded_value(v):
        return _unwrap(v["value"])

    if isinstance(v, dict):
        return {k: _unwrap(val) for k, val in v.items()}

    if isinstance(v, list):
        names = [_entry_name(item) for item in v]
        if v and all(names) and len(set(names)) == len(names):
            return {item["name"]: _unwrap(item.get("value")) for item in v}
        return [_unwrap(item) for item in v]

    return v


def _format_param(a: dict) -> str:
    return f"{a.get('type', '?')} {a['name']}" if a.get("name") else a.get("type", "?")


def _signature_spans(name: str, args: list, styles: list[str]) -> list[_Span]:
    """The signature as spans, each parameter in the style of its argument rows."""
    spans: list[_Span] = [(f"{name}(", _VALUE_STYLE)]
    for i, (a, style) in enumerate(zip(args, styles)):
        if i:
            spans.append((", ", _VALUE_STYLE))
        spans.append((_format_param(a), style))
    spans.append((")", _VALUE_STYLE))
    return spans


def _param_styles(args_in: list, args_out: list) -> tuple[list[str], list[str]]:
    """Styles for the rows of `args_in` and `args_out`, by signature position.

    An `inout` parameter appears in both lists; its out row reuses the in row's style when it has
    a name to match on. Other out rows get the next styles after the signature's.
    """
    styles_in = [EVENT_PARAM_STYLES[i % len(EVENT_PARAM_STYLES)] for i in range(len(args_in))]
    by_name = {a["name"]: s for a, s in zip(args_in, styles_in) if a.get("name")}
    styles_out = []
    next_style = len(args_in)
    for a in args_out:
        if a.get("name") in by_name:
            styles_out.append(by_name[a["name"]])
        else:
            styles_out.append(EVENT_PARAM_STYLES[next_style % len(EVENT_PARAM_STYLES)])
            next_style += 1
    return styles_in, styles_out


def _is_integer_string(t: str, v) -> bool:
    if not isinstance(v, str):
        return False
    words = [w for w in t.lower().split() if w not in ("const", "volatile")]
    return " ".join(words) in _INTEGER_STRING_TYPES and bool(_INTEGER_STRING.fullmatch(v))


def _value_lines(v, width: int) -> list[str]:
    # pformat splits a long string into a parenthesized ('...' '...') concatenation, breaking at
    # whitespace and line endings, so strings stay a single repr and add_wrapped hard-wraps them.
    if isinstance(v, str):
        return [repr(v)]
    return _pprint.pformat(v, width=max(width, 20), compact=True).splitlines()


def _add_item(out: _Box, style: str, t: str, name: str | None, v) -> None:
    """Add one `<type> <name>` entry with its value below it, so values always start at the same column."""
    head = f"{t} {name}" if name else t
    out.add_wrapped([(head, style)], _ITEM_PREFIX + _WRAP_INDENT, _ITEM_PREFIX)
    if v is None:
        return
    values = [v] if _is_integer_string(t, v) else _value_lines(v, out.text_max - len(_VALUE_INDENT))
    for line in values:
        out.add_wrapped(line, _VALUE_INDENT + _WRAP_INDENT, _VALUE_INDENT)


def _add_arguments(out: _Box, label: str, args: list, styles: list[str]) -> None:
    out.add()
    out.add([(label, EVENT_KEY_STYLE)])
    for a, style in zip(args, styles):
        _add_item(out, style, a.get("type", "?"), a.get("name"), _unwrap(a.get("value")))


def _add_return(out: _Box, return_val: dict) -> None:
    t = return_val.get("type", "?")
    v = _unwrap(return_val.get("value")) if t != "void" else None
    out.add()
    out.add([(_LABEL_RET, EVENT_KEY_STYLE)])
    _add_item(out, EVENT_KEY_STYLE, t, None, v)


def _add_lines(out: _Box, head: str, lines: list[str]) -> None:
    """Add `lines` with their values aligned after `head`, which only the first line shows."""
    indent = " " * len(head)
    for i, line in enumerate(lines):
        prefix = head if i == 0 else indent
        out.add_wrapped(line, indent + _WRAP_INDENT, prefix, EVENT_KEY_STYLE)


def _add_field(out: _Box, key: str, value: object) -> None:
    _add_lines(out, f"{key + ':':<{_KEY_WIDTH}}", _text_lines(value))


def _add_stack_section(out: _Box, label: str, frames: list) -> None:
    out.add()
    key = label + ":"
    head = f"{key:<{_KEY_WIDTH}}" if len(key) < _KEY_WIDTH else f"{key} "
    _add_lines(out, head, [line for frame in frames for line in _text_lines(frame)])


def _add_stack(out: _Box, stack_trace: list | dict) -> None:
    if isinstance(stack_trace, dict):
        java_stack = stack_trace.get("javaStackTrace") or []
        native_stack = stack_trace.get("nativeStackTrace") or []
        if java_stack and native_stack:
            _add_stack_section(out, "java stack", java_stack)
            _add_stack_section(out, "native stack", native_stack)
        elif java_stack:
            _add_stack_section(out, _LABEL_STACK, java_stack)
        elif native_stack:
            _add_stack_section(out, "native stack", native_stack)
        # e.g. `signal-stack`, see "Skipped Stack Traces" in docs/additional-features.md
        skipped = stack_trace.get("skipped")
        if skipped:
            out.add()
            _add_field(out, "stack skipped", skipped)
    elif isinstance(stack_trace, list) and stack_trace:
        _add_stack_section(out, _LABEL_STACK, stack_trace)


def _local_time(timestamp: object) -> object:
    """The agent's UTC ISO timestamp in the host's local time, e.g. `2026-09-27 09:49:16.405`; anything else as is."""
    if not isinstance(timestamp, str):
        return timestamp
    try:
        # fromisoformat only accepts a trailing "Z" from Python 3.11 on
        parsed = _datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError:
        return timestamp
    if parsed.tzinfo is None:
        return timestamp
    return parsed.astimezone().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]


def _format_hook(out: _Box, hook: dict, id_key: str, id_label: str, fn_key: str, fn_label: str) -> None:
    """Shared formatter for Java, Objective-C, Swift and native hook events."""
    args_in = hook.get("argsIn") or []
    args_out = hook.get("argsOut") or []
    return_val = hook.get("returnValue")
    stack = hook.get("stackTrace") or []

    _add_field(out, "time", _local_time(hook.get("timestamp", "?")))
    _add_field(out, id_label, hook.get(id_key, "?"))
    # Java events of a method the hooked class inherits
    if "declaringClass" in hook:
        _add_field(out, "declared in", hook["declaringClass"])
    styles_in, styles_out = _param_styles(args_in, args_out)
    signature = _signature_spans(str(hook.get(fn_key, "?")), args_in, styles_in)
    head = f"{fn_label + ':':<{_KEY_WIDTH}}"
    out.add_wrapped(signature, " " * len(head) + _WRAP_INDENT, head, EVENT_KEY_STYLE)
    # native events only
    if "address" in hook:
        _add_field(out, "address", hook["address"])
    # never for static Java methods
    if "hashCode" in hook:
        _add_field(out, "hashCode", hook["hashCode"])

    if args_in:
        _add_arguments(out, _LABEL_ARGS_IN, args_in, styles_in)
    if args_out:
        _add_arguments(out, _LABEL_ARGS_OUT, args_out, styles_out)
    if return_val:
        _add_return(out, return_val)
    # Java events of a call that threw instead of returning
    if "exception" in hook:
        out.add()
        _add_field(out, "throws", hook["exception"])
    if stack:
        _add_stack(out, stack)


def format_hook_event(hook: dict, width: int = _DEFAULT_WIDTH) -> Text:
    """Format a hook event dict (`hook-java`, `hook-objc`, `hook-swift` or `hook-native`) as a box `width` terminal
    cells wide, one line per row."""
    width = max(width, _MIN_WIDTH)
    event_type = hook.get("type", "")
    if "java" in event_type:
        out = _Box(width, f"java ({hook.get('methodType')})", EVENT_JAVA_STYLE)
        _format_hook(out, hook, "javaClass", "class", "method", "method")
    elif "objc" in event_type:
        out = _Box(width, f"objc ({hook.get('methodType')})", EVENT_OBJC_STYLE)
        _format_hook(out, hook, "objcClass", "class", "method", "method")
    elif "swift" in event_type:
        out = _Box(width, f"swift ({hook.get('swiftKind')})", EVENT_SWIFT_STYLE)
        _format_hook(out, hook, "swiftType", "type", "method", "method")
    else:
        out = _Box(width, "native", EVENT_NATIVE_STYLE)
        # hooks declared by `offset` instead of `symbol` carry the offset in its place
        fn_key = "symbol" if "symbol" in hook else "offset"
        _format_hook(out, hook, "module", "module", fn_key, "function")
    return out.close()
