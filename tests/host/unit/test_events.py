from __future__ import annotations

import pytest

from frooky.events import EVENT_KINDS, describe_event, event_kind


class TestDescribeEvent:
    def test_native_symbol(self):
        assert describe_event({"type": "call", "kind": "native", "module": "libc.so", "symbol": "strcpy"}) == "libc.so: strcpy"

    def test_native_module_offset(self):
        assert describe_event({"type": "call", "kind": "native", "module": "libfoo.so", "offset": "0x1a2b4"}) == "libfoo.so+0x1a2b4"

    def test_java_method(self):
        assert describe_event({"type": "call", "kind": "java", "javaClass": "com.example.Foo", "method": "bar"}) == "com.example.Foo.bar"

    def test_objc_instance_method(self):
        event = {"type": "call", "kind": "objc", "objcClass": "NSUserDefaults", "method": "setObject:forKey:", "methodType": "instance"}
        assert describe_event(event) == "-[NSUserDefaults setObject:forKey:]"

    def test_objc_class_method(self):
        event = {"type": "call", "kind": "objc", "objcClass": "NSURL", "method": "URLWithString:", "methodType": "class"}
        assert describe_event(event) == "+[NSURL URLWithString:]"

    def test_swift_method_is_described_by_its_type_not_its_symbol(self):
        event = {
            "type": "call",
            "kind": "swift",
            "swiftType": "MyApp.LoginViewModel",
            "method": "authenticate()",
            "symbol": "$s5MyApp14LoginViewModelC12authenticateyyF",
        }
        assert describe_event(event) == "MyApp.LoginViewModel.authenticate()"

    @pytest.mark.parametrize("event", [{}, {"type": "log", "msg": "m"}, {"module": "libc.so", "symbol": "strcpy"}, {"type": ["call"], "kind": "java"}, {"type": "call", "kind": ["java"]}, {"type": "hook", "kind": "java"}])
    def test_event_of_unknown_type_has_no_description(self, event):
        assert describe_event(event) is None

    def test_escapes_control_characters_of_the_app(self):
        event = {"type": "call", "kind": "native", "module": "lib\x1b]52;c;x\x07.so", "symbol": "open"}
        assert describe_event(event) == "lib\\x1b]52;c;x\\x07.so: open"

    def test_ignores_what_is_no_event(self):
        assert describe_event(["no", "event"]) is None


class TestEventKind:
    def test_every_hook_type_of_the_agent_has_a_kind(self):
        assert set(EVENT_KINDS) == {"java", "native", "objc", "swift"}

    def test_native_function_is_the_symbol_or_else_the_offset(self):
        kind = EVENT_KINDS["native"]
        assert kind.function_key({"symbol": "open", "offset": "0x10"}) == "symbol"
        assert kind.function_key({"offset": "0x10"}) == "offset"
        assert kind.function_key({}) == "symbol"

    def test_unknown_type_has_no_kind(self):
        assert event_kind({"type": "call", "kind": "other"}) is None
