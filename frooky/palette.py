"""Mid-tone 256-color styles with >= 3:1 contrast on both dark and light backgrounds.

The 16 ANSI colors are redefined by terminal themes and are often unreadable.
"""

from __future__ import annotations

LEVEL_STYLES = {
    "debug": "color(64)",
    "info": "color(32)",
    "warn": "color(136)",
    "error": "color(167)",
}

# Distinct mid-tone hues for alternating log entries and hook statistics rows.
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

EVENT_BORDER_STYLE = "color(31)"
EVENT_KEY_STYLE = "color(244)"
EVENT_JAVA_STYLE = "color(133)"
EVENT_NATIVE_STYLE = "color(64)"
EVENT_OBJC_STYLE = "color(68)"
EVENT_SWIFT_STYLE = "color(166)"

# Cycled per parameter in signature order to match argument rows to the signature.
EVENT_PARAM_STYLES = [f"color({n})" for n in (67, 137, 97, 65, 131, 66, 101, 103)]
