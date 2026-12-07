"""Unit tests for OutputWriter."""

import json
import threading

import pytest

from frooky.runner.output import OutputWriter, describe_event


class TestDescribeEvent:
    def test_native_symbol(self):
        assert describe_event({"module": "libc.so", "symbol": "strcpy"}) == "libc.so: strcpy"

    def test_native_module_offset(self):
        assert describe_event({"module": "libfoo.so", "offset": "0x1a2b4"}) == "libfoo.so+0x1a2b4"

    def test_java_method(self):
        assert describe_event({"javaClass": "com.example.Foo", "method": "bar"}) == "com.example.Foo.bar"

    def test_objc_instance_method(self):
        event = {"objcClass": "NSUserDefaults", "method": "setObject:forKey:", "methodType": "instance"}
        assert describe_event(event) == "-[NSUserDefaults setObject:forKey:]"

    def test_objc_class_method(self):
        assert describe_event({"objcClass": "NSURL", "method": "URLWithString:", "methodType": "class"}) == "+[NSURL URLWithString:]"

    def test_swift_method(self):
        event = {"swiftType": "MyApp.LoginViewModel", "method": "authenticate", "symbol": "MyApp.LoginViewModel.authenticate() -> ()"}
        assert describe_event(event) == "MyApp.LoginViewModel.authenticate"

    def test_neither_returns_none(self):
        assert describe_event({}) is None


class TestOutputWriter:
    def test_truncate_creates_empty_file(self, tmp_path):
        output_path = tmp_path / "out.json"
        output_path.write_text("stale content")
        writer = OutputWriter(output_path)

        writer.truncate()

        assert output_path.read_text(encoding="utf-8") == ""

    def test_append_writes_ndjson_line(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        payload = [{"module": "libc.so", "symbol": "strcpy"}]

        writer.append(payload)

        lines = writer.output_path.read_text(encoding="utf-8").splitlines()
        assert json.loads(lines[0]) == payload[0]

    def test_append_writes_raw_ndjson_string(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        raw = '{"module": "libc.so", "symbol": "strcpy"}\n{"module": "libc.so", "symbol": "memcpy"}\n'

        writer.append(raw)

        lines = writer.output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0]) == {"module": "libc.so", "symbol": "strcpy"}
        assert json.loads(lines[1]) == {"module": "libc.so", "symbol": "memcpy"}

    def test_append_is_additive(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")

        writer.append([{"a": 1}])
        writer.append([{"b": 2}])

        lines = writer.output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0]) == {"a": 1}
        assert json.loads(lines[1]) == {"b": 2}

    def test_record_event_updates_count_and_last_event(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")

        writer.record_event({"module": "libc.so", "symbol": "strcpy"})
        writer.record_event({"javaClass": "com.example.Foo", "method": "bar"})

        assert writer.event_count == 2
        assert writer.last_event == "com.example.Foo.bar"

    def test_record_event_without_description_keeps_previous_last_event(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        writer.record_event({"module": "libc.so", "symbol": "strcpy"})

        writer.record_event({})

        assert writer.event_count == 2
        assert writer.last_event == "libc.so: strcpy"

    def test_record_events_batch_updates_count_and_last_event(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        payload = [
            {"module": "libc.so", "symbol": "strcpy"},
            {"javaClass": "com.example.Foo", "method": "bar"},
            {},
        ]

        writer.record_events(payload)

        assert writer.event_count == 3
        assert writer.last_event == "com.example.Foo.bar"

    def test_record_events_batch_without_descriptions_keeps_default(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")

        writer.record_events([{}, {}])

        assert writer.event_count == 2
        assert writer.last_event == "Waiting for events..."

    def test_open_close_persistent_file_handle(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)

        writer.open()
        writer.append([{"a": 1}])
        writer.append([{"b": 2}])
        writer.close()

        lines = output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0]) == {"a": 1}
        assert json.loads(lines[1]) == {"b": 2}

    def test_context_manager(self, tmp_path):
        output_path = tmp_path / "out.json"
        with OutputWriter(output_path) as writer:
            writer.append([{"x": 10}])

        lines = output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 1
        assert json.loads(lines[0]) == {"x": 10}

    def test_truncate_while_open_reopens_file(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)

        writer.open()
        writer.append([{"old": 1}])
        writer.truncate()
        writer.append([{"new": 2}])
        writer.close()

        lines = output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 1
        assert json.loads(lines[0]) == {"new": 2}

    def test_record_events_raw_updates_count_and_last_event(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        lines = [
            json.dumps({"module": "libc.so", "symbol": "strcpy"}),
            json.dumps({"javaClass": "com.example.Foo", "method": "bar"}),
        ]

        writer.record_events_raw(lines)

        assert writer.event_count == 2
        assert writer.last_event == "com.example.Foo.bar"

    def test_append_after_close_drops_events_without_reopening_the_file(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)
        writer.open()
        writer.close()
        output_path.unlink()

        assert writer.append([{"late": 1}]) is False
        assert not output_path.exists()

    def test_open_after_close_writes_again(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        writer.open()
        writer.close()

        writer.open()
        assert writer.append([{"a": 1}]) is True
        writer.close()

        assert writer.output_path.read_text(encoding="utf-8") == '{"a": 1}\n'

    def test_close_while_other_threads_append(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)
        writer.open()
        start = threading.Barrier(5)
        stop = threading.Event()
        dropped = threading.Semaphore(0)
        errors = []

        def append_until_stopped(n):
            start.wait()
            i = 0
            while not stop.is_set():
                try:
                    if not writer.append([{"thread": n, "i": i, "padding": "x" * 200}]):
                        dropped.release()
                except Exception as e:
                    errors.append(e)
                    return
                i += 1

        threads = [threading.Thread(target=append_until_stopped, args=(n,)) for n in range(4)]
        for thread in threads:
            thread.start()
        start.wait()
        while output_path.stat().st_size < 100_000 and not errors:
            pass
        writer.close()
        content_at_close = output_path.read_text(encoding="utf-8")
        for _ in range(100):
            assert dropped.acquire(timeout=5)
        stop.set()
        for thread in threads:
            thread.join()

        assert errors == []
        assert output_path.read_text(encoding="utf-8") == content_at_close
        lines = content_at_close.splitlines()
        assert lines and all(json.loads(line)["padding"] == "x" * 200 for line in lines)


class TestOutputFileSafety:
    def test_does_not_follow_a_symbolic_link(self, tmp_path):
        target = tmp_path / "bashrc"
        target.write_text("keep me\n")
        link = tmp_path / "output.json"
        link.symlink_to(target)
        writer = OutputWriter(link)

        with pytest.raises(OSError, match="symbolic link"):
            writer.truncate()

        assert target.read_text() == "keep me\n"

    def test_refuses_a_directory(self, tmp_path):
        with pytest.raises(OSError):
            OutputWriter(tmp_path).truncate()

    def test_truncates_a_regular_file(self, tmp_path):
        path = tmp_path / "output.json"
        path.write_text("old\n")
        writer = OutputWriter(path)

        writer.truncate()
        writer.append([{"a": 1}])

        assert path.read_text() == '{"a": 1}\n'


class TestDescribeEventEscapes:
    def test_escapes_control_characters_of_the_app(self):
        assert describe_event({"module": "lib\x1b]52;c;x\x07.so", "symbol": "open"}) == "lib\\x1b]52;c;x\\x07.so: open"

    def test_ignores_what_is_no_event(self):
        assert describe_event(["no", "event"]) is None
