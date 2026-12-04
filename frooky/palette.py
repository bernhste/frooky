"""Rich styles of the terminal output.

Mid-tone colors from the fixed 256-color palette with a contrast of at least 3:1 on both dark and light terminal
backgrounds; the 16 ANSI colors (e.g. "yellow") are redefined by every theme and often aren't readable.
"""

from __future__ import annotations

LEVEL_STYLES = {
    "debug": "color(64)",
    "info": "color(32)",
    "warn": "color(136)",
    "error": "color(167)",
}

# Colors that tell neighboring items apart: the agent's `Decoded ...` debug logs, one per hook call, and the
# hook statistics rows, one per hook file. Clearly different hues in the same mid-tone range as LEVEL_STYLES
# and distinct from them.
ACCENT_STYLES = [
    "color(30)",  # teal
    "color(173)",  # salmon
    "color(97)",  # purple
    "color(179)",  # sand
    "color(67)",  # steel blue
    "color(132)",  # plum
    "color(108)",  # sage
    "color(139)",  # mauve
    "color(61)",  # slate blue
    "color(137)",  # tan
    "color(72)",  # sea green
    "color(134)",  # orchid
]

# Hook event boxes; their values use the terminal's default foreground.
EVENT_BORDER_STYLE = "color(31)"
EVENT_KEY_STYLE = "color(244)"
EVENT_JAVA_STYLE = "color(133)"
EVENT_NATIVE_STYLE = "color(64)"
EVENT_OBJC_STYLE = "color(68)"
EVENT_SWIFT_STYLE = "color(166)"

# Muted foregrounds, one per parameter in signature order, so each argument row of an event can be matched to its
# parameter in the `function:` line at a glance. Cycles for long parameter lists.
EVENT_PARAM_STYLES = [f"color({n})" for n in (67, 137, 97, 65, 131, 66, 101, 103)]
