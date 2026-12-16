from __future__ import annotations

import io
import os
import sys
import threading

import pytest

from frooky.runner.keys import KeyListener

posix_only = pytest.mark.skipif(sys.platform == "win32", reason="reads a pseudo-terminal through termios")


class TestKeyListener:
    def test_does_nothing_when_stdin_is_not_a_terminal(self, monkeypatch):
        monkeypatch.setattr(sys, "stdin", io.StringIO("q"))
        keys: list[str] = []
        listener = KeyListener(keys.append)

        listener.start()
        listener.stop()

        assert (listener.active, keys) == (False, [])

    def test_does_nothing_when_stdin_is_closed(self, monkeypatch):
        closed = io.StringIO()
        closed.close()
        monkeypatch.setattr(sys, "stdin", closed)
        listener = KeyListener(lambda key: None)

        listener.start()

        assert listener.active is False

    @posix_only
    def test_reads_each_key_until_stdin_ends(self, monkeypatch):
        read_end, write_end = os.pipe()
        os.write(write_end, b"qx")
        os.close(write_end)
        keys: list[str] = []
        with os.fdopen(read_end, "r") as stdin:
            monkeypatch.setattr(sys, "stdin", stdin)

            KeyListener(keys.append)._read_posix()

        assert keys == ["q", "x"]

    @posix_only
    def test_reads_keys_of_a_terminal_in_cbreak_mode_and_restores_it_on_stop(self, monkeypatch):
        import pty
        import termios

        controller, terminal = pty.openpty()
        received = threading.Event()
        keys: list[str] = []

        def on_key(key: str) -> None:
            keys.append(key)
            received.set()

        with os.fdopen(terminal, "r") as stdin:
            monkeypatch.setattr(sys, "stdin", stdin)
            before = termios.tcgetattr(terminal)
            listener = KeyListener(on_key)
            try:
                listener.start()
                in_cbreak = termios.tcgetattr(terminal)
                os.write(controller, b"q")
                assert received.wait(timeout=5)
            finally:
                listener.stop()
            after = termios.tcgetattr(terminal)
        os.close(controller)

        assert keys == ["q"]
        # cbreak mode turns off canonical input (lflag ICANON), so a key arrives without Enter
        assert (before[3] & termios.ICANON, in_cbreak[3] & termios.ICANON) == (termios.ICANON, 0)
        assert (after, listener.active) == (before, False)
