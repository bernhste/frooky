import io
import json
import threading
from unittest.mock import MagicMock

import pytest
from rich.console import Console

from frooky.runner.feed import Feed
from frooky.runner.messages import create_log_handler, create_message_handler, create_user_script_message_handler
from frooky.runner.output import OutputWriter


def _ndjson(*events: dict) -> str:
    return "".join(json.dumps(event) + "\n" for event in events)


class TestCreateMessageHandler:
    def test_logs_agent_error(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: False)

        on_message({"type": "error", "description": "boom"}, None)

        feed.log.assert_called_once_with("error", "Agent error: boom")
        assert not output.output_path.exists()

    def test_logs_non_send_non_error_messages(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: False)

        on_message({"type": "foo"}, None)

        level, message = feed.log.call_args.args
        assert level == "warn"
        assert "foo" in message
        assert not output.output_path.exists()

    @pytest.mark.parametrize("payload", ["not an event", [{"type": "hook-java"}]])
    def test_payload_that_is_no_event_batch_is_logged(self, tmp_path, payload):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: False)

        on_message({"type": "send", "payload": payload}, None)

        assert str(payload) in feed.log.call_args.args[1]
        assert output.event_count == 0
        assert not output.output_path.exists()

    def test_writes_ndjson_string_payload_and_updates_status(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        on_message = create_message_handler(output, MagicMock(), print_events=lambda: False)
        payload = _ndjson({"type": "hook-native", "module": "libc.so", "symbol": "strcpy"}, {"type": "hook-native", "module": "libc.so", "symbol": "memcpy"})

        on_message({"type": "send", "payload": payload}, None)

        assert output.event_count == 2
        assert output.last_event == "libc.so: memcpy"
        assert output.output_path.read_text(encoding="utf-8") == payload

    def test_updates_status_from_java_method(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        on_message = create_message_handler(output, MagicMock(), print_events=lambda: False)
        payload = _ndjson({"type": "hook-java", "javaClass": "com.example.Foo", "method": "bar"})

        on_message({"type": "send", "payload": payload}, None)

        assert output.event_count == 1
        assert output.last_event == "com.example.Foo.bar"

    def test_calls_on_event_once_per_event(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        on_event = MagicMock()
        on_message = create_message_handler(output, MagicMock(), print_events=lambda: False, on_event=on_event)
        payload = _ndjson({"symbol": "a"}, {"symbol": "b"})

        on_message({"type": "send", "payload": payload}, None)

        assert on_event.call_count == 2

    def test_calls_on_batch_once_per_batch(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        on_batch = MagicMock()
        on_message = create_message_handler(output, MagicMock(), print_events=lambda: False, on_batch=on_batch)
        payload = _ndjson({"symbol": "a"}, {"symbol": "b"}, {"symbol": "c"})

        on_message({"type": "send", "payload": payload}, None)

        assert on_batch.call_count == 1

    def test_calls_both_on_batch_and_on_event(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        on_event = MagicMock()
        on_batch = MagicMock()
        on_message = create_message_handler(output, MagicMock(), print_events=lambda: False, on_event=on_event, on_batch=on_batch)
        payload = _ndjson({"symbol": "a"}, {"symbol": "b"})

        on_message({"type": "send", "payload": payload}, None)

        assert on_batch.call_count == 1
        assert on_event.call_count == 2

    def test_print_events_hands_ndjson_lines_to_the_feed_unparsed(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: True)
        lines = ['{"module": "libc.so", "symbol": "strcpy"}', '{"module": "libc.so", "symbol": "memcpy"}']

        on_message({"type": "send", "payload": "\n".join(lines) + "\n"}, None)

        assert feed.event.call_args_list == [((lines[0],),), ((lines[1],),)]

    def test_output_has_every_event_when_the_feed_skips_printing_some(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = Feed(Console(file=io.StringIO(), width=120))
        feed.EVENT_BACKLOG = 2
        release = threading.Event()
        print_event = feed._print_event
        feed._print_event = lambda event: (release.wait(5), print_event(event))
        on_message = create_message_handler(output, feed, print_events=lambda: True)
        feed.start()
        try:
            for batch in range(10):
                payload = "".join(json.dumps({"module": "libc.so", "symbol": f"f{batch}_{i}"}) + "\n" for i in range(100))
                on_message({"type": "send", "payload": payload}, None)
            assert len(feed._events) <= 2
        finally:
            release.set()
            feed.stop()

        lines = output.output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == output.event_count == 1000
        assert json.loads(lines[-1]) == {"module": "libc.so", "symbol": "f9_99"}

    def test_events_are_not_printed_without_print_events(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: False)

        on_message({"type": "send", "payload": _ndjson({"module": "libc.so", "symbol": "strcpy"})}, None)

        feed.event.assert_not_called()

    def test_progress_report_goes_to_on_progress_and_not_to_the_output(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_progress = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: True, on_progress=on_progress)
        progress = {"frooky": "progress", "hooked": 38, "resolving": 4}

        on_message({"type": "send", "payload": progress}, None)

        on_progress.assert_called_once_with(progress)
        feed.log.assert_not_called()
        assert not output.output_path.exists()

    def test_crash_report_goes_to_on_crash_and_not_to_the_output(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_crash = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: True, on_crash=on_crash)
        crash = {"frooky": "crash", "type": "abort", "address": "libc.so!abort+0xc0", "backtrace": [], "hooks": []}

        on_message({"type": "send", "payload": crash}, None)

        on_crash.assert_called_once_with(crash)
        feed.log.assert_not_called()
        assert not output.output_path.exists()

    def test_self_termination_report_goes_to_its_callback(self, tmp_path):
        feed = MagicMock()
        on_self_termination = MagicMock()
        on_message = create_message_handler(OutputWriter(tmp_path / "out.json"), feed, print_events=lambda: True, on_self_termination=on_self_termination)
        report = {"frooky": "selfTermination", "call": "exit(0)"}

        on_message({"type": "send", "payload": report}, None)

        on_self_termination.assert_called_once_with(report)
        feed.log.assert_not_called()

    def test_user_script_output_goes_to_the_feed_tagged_with_the_script_and_not_to_the_output(self, tmp_path):
        output = OutputWriter(tmp_path / "out.json")
        feed = MagicMock()
        on_message = create_message_handler(output, feed, print_events=lambda: True)

        on_message({"type": "send", "payload": {"frooky": "userLog", "script": "unlock.js", "level": "warning", "text": "careful"}}, None)
        on_message({"type": "send", "payload": {"frooky": "userSend", "script": "unlock.js", "payload": '{"a": 1}'}}, None)

        assert feed.log.call_args_list == [
            (("warning", "careful", "unlock.js"),),
            (("info", '{"a": 1}', "unlock.js"),),
        ]
        assert not output.output_path.exists()


class TestCreateLogHandler:
    def test_forwards_level_text_and_source(self):
        feed = MagicMock()

        create_log_handler(feed, "script.js")("warning", "careful")

        feed.log.assert_called_once_with("warning", "careful", "script.js")


class TestCreateUserScriptMessageHandler:
    def test_logs_send_payload(self):
        feed = MagicMock()
        on_message = create_user_script_message_handler("script.js", feed)

        on_message({"type": "send", "payload": "hello"}, None)

        feed.log.assert_called_once_with("info", "hello", "script.js")

    def test_logs_error(self):
        feed = MagicMock()
        on_message = create_user_script_message_handler("script.js", feed)

        on_message({"type": "error", "stack": "boom"}, None)

        feed.log.assert_called_once_with("error", "boom", "script.js")

    def test_logs_other_message_types_raw(self):
        feed = MagicMock()
        on_message = create_user_script_message_handler("script.js", feed)

        on_message({"type": "foo"}, None)

        assert "foo" in feed.log.call_args.args[1]


class TestOnReceived:
    @pytest.mark.parametrize(
        ("message", "expected"),
        [
            ({"type": "send", "payload": {"frooky": "progress"}}, "progress"),
            ({"type": "send", "payload": _ndjson({"symbol": "a"})}, "events"),
            ({"type": "send", "payload": 1}, "send"),
            ({"type": "error", "description": "boom"}, "error"),
        ],
    )
    def test_reports_the_type_of_every_message(self, tmp_path, message, expected):
        on_received = MagicMock()
        on_message = create_message_handler(OutputWriter(tmp_path / "out.json"), MagicMock(), print_events=lambda: False, on_received=on_received)

        on_message(message, None)

        on_received.assert_called_once_with(expected)

    def test_reports_logs(self):
        on_received = MagicMock()

        create_log_handler(MagicMock(), on_received=on_received)("info", "text")

        on_received.assert_called_once_with("log")
