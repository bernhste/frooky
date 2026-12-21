from __future__ import annotations

from typing import TYPE_CHECKING

from .options import RunnerOptions

if TYPE_CHECKING:
    from .runner import FrookyRunner

__all__ = ["FrookyRunner", "RunnerOptions"]


def __getattr__(name: str):
    if name == "FrookyRunner":
        from .runner import FrookyRunner

        return FrookyRunner
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
