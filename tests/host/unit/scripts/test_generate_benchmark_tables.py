from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

import benchmark_hooks  # noqa: E402
import benchmark_install  # noqa: E402
import benchmark_load  # noqa: E402
import benchmark_startup  # noqa: E402
import generate_benchmark_tables  # noqa: E402
import stress_startup  # noqa: E402
from _performance_sentences import Sentence, differences, rounded, sentences, span  # noqa: E402
from generate_benchmark_tables import (  # noqa: E402
    BENCHMARKS,
    PAGE,
    CountTable,
    Device,
    PageError,
    Table,
    fill_page,
    fill_table,
    installs_per_hook,
    measure,
    median_table,
    number,
    page_sentences,
    page_tables,
    read_results,
    replace_environment,
    replace_numbers,
)

DEVICES = {"a": Device("A15 x86_64", True, {}), "i": Device("iPhone", False, {})}
PAGE_TABLE = """\
| Hook | A15 x86_64 (µs) | iPhone (µs) |
| --- | ---: | ---: |
| Native | 1 | 2 |
| Java | … | - |

<sub>The values are medians of … runs. `-` means that the case doesn't exist on this platform.</sub>

| Other | A15 x86_64 (µs) |
| --- | ---: |
| Native | 1 |

End"""


def hooks_table(data: dict) -> Table:
    return median_table("Hook", {"Native": "native", "Java": ("java 1", "java 10")}, data, "ns", 1e3, 2)


def read(tmp_path, *reports):
    file = tmp_path / "results.json"
    file.write_text(json.dumps(reports))
    return read_results([file])


def test_only_the_cells_of_measured_devices_change():
    filled = fill_table(PAGE_TABLE, hooks_table({"a": {"native": {"ns": [4000, 5490, 6000]}, "java 1": {"ns": [1000] * 3}, "java 10": {"ns": [9500] * 3}}}), DEVICES)
    assert filled == PAGE_TABLE.replace("| Native | 1 | 2 |", "| Native | 5.49 | 2 |").replace("| Java | … | - |", "| Java | 1.00 / 9.50 | - |").replace("of … runs", "of 3 runs")


def test_a_failed_case_has_no_number(capsys):
    filled = fill_table(PAGE_TABLE, hooks_table({"a": {"native": {"error": "the app ended"}, "java 1": {"ns": [1000]}}}), DEVICES)
    assert "| Native | … | 2 |\n| Java | 1.00 / … | - |" in filled
    assert "'native' on a: the app ended" in (errors := capsys.readouterr().err) and "'java 10' on a: not measured" in errors


def test_the_stability_keeps_the_row_of_a_benchmark_without_results():
    page = "| Test | iPhone |\n| --- | --- |\n| Load | ✅ 1 of 1 |\n| Starts | ✅ 40 of 40 |\n\nEnd"
    table = CountTable("Test", {"Load": "load", "Starts": "starts"}, {"i": {"load": {"passed": 1, "all": 2}}}, lambda _: [], 0)
    assert fill_table(page, table, DEVICES) == page.replace("✅ 1 of 1", "❌ 1 of 2")


@pytest.mark.parametrize(("rows", "error"), [({"Native": "x"}, "no benchmark for the row 'Java'"), ({"Native": "x", "Java": "y", "Swift": "z"}, "has no row 'Swift'")])
def test_the_rows_of_the_page_and_the_scripts_have_to_match(rows, error):
    with pytest.raises(PageError, match=error):
        fill_table(PAGE_TABLE, median_table("Hook", rows, {}, "ns", 1, 0), DEVICES)


def test_a_label_shows_the_size_of_a_search_only_with_all_devices():
    page = "| Wildcard | A15 x86_64 (ms) | iPhone (ms) |\n| --- | --- | --- |\n| `*`, 7-9 types | 1 | 1 |\n\nEnd"
    results = {device_id: {"*": {"ns": [1], "lookup": {"types": types}}} for device_id, types in (("a", 1234), ("i", 5))}

    def filled(data: dict) -> str:
        return fill_table(page, median_table("Wildcard", {"`*`, {types} types": "*"}, data, "ns", 1, 0), DEVICES).split("\n")[2]

    assert filled(results) == "| `*`, 5-1,234 types | 1 | 1 |"
    assert filled({"a": results["a"]}) == "| `*`, 7-9 types | 1 | 1 |"


@pytest.mark.parametrize(("value", "decimals", "text"), [(107.2, 2, "107.20"), (0.0065, 2, "<0.01"), (0.01, 2, "0.01"), (0.04, 1, "<0.1"), (0.4, 0, "0")])
def test_the_numbers_of_a_table_have_the_same_decimals(value, decimals, text):
    assert number(value, decimals) == text


def test_the_decimal_points_of_each_part_are_below_each_other():
    page = "| Hook | iPhone (µs) |\n| --- | --- |\n| a, 1 / 10 calls | … |\n| b | … |\n\nEnd"
    data = {"i": {"a": {"ns": [9.5, 85]}, "b": {"ns": [10, 1200]}}}
    table = Table("Hook", {"a, 1 / 10 calls": "a", "b": "b"}, data, lambda result: result["ns"], 1)
    assert fill_table(page, table, DEVICES).split("\n")[2:4] == ["| a, 1 / 10 calls | 9.5 / \u2007\u200785.0 |", "| b | 10.0 / 1200.0 |"]
    assert fill_table(fill_table(page, table, DEVICES), table, DEVICES) == fill_table(page, table, DEVICES)


def test_devices_are_named_like_the_columns(tmp_path):
    reports = [{"device": title, "environment": {"arch": arch}, "results": []} for title, arch in (("b (Android 16, API 36)", "arm64"), ("c (Android 15, API 35)", "x64"), ("s (iOS 27.2, simulator/gadget)", "arm64"), ("p (iOS 27.3, device/gadget)", "arm64"))]
    assert [device.column for device in read(tmp_path, *reports)[1].values()] == ["A16 ARM64", "A15 x86_64", "Simulator", "iPhone"]


def test_an_android_device_needs_its_architecture(tmp_path):
    with pytest.raises(PageError, match="architecture"):
        read(tmp_path, {"device": "a (Android 15, API 35)", "results": [{"name": "x", "installNs": [1]}]})


def test_further_hooks_are_the_difference_of_100_hooks_and_1():
    first = {"totalNs": [9e6], "installNs": [4e6], "longestWaitNs": [2e6]}
    combined = installs_per_hook({"a": {"java: 1 method": first, "java: 100 methods of 100 classes": {"totalNs": [1e9], "installNs": [103e6], "longestWaitNs": [5e6]}}})
    assert {name: result["ms"] for name, result in combined["a"].items()} == {"java: first hook": 4, "java: further hook": 1, "java: longest wait": 5}


def test_the_page_has_every_table_and_row():
    text = PAGE.read_text(encoding="utf-8")
    data, devices = read_results([])
    for table in page_tables(data):
        assert fill_table(text, table, devices).count("\n") == text.count("\n")


def test_the_page_has_every_sentence_with_numbers():
    text = PAGE.read_text(encoding="utf-8")
    data, devices = read_results([])
    versions = page_sentences({"hooks": {"x": {}}} | {kind: {} for kind in ("host", "load", "install", "startup", "stress", "stress-startup")}, {"x": Device("x", False, {})}, {"x"})
    assert versions[:2] and "frooky at commit" in versions[1].text
    for sentence in versions[:2] + sentences(data, set(), set(), set()):
        sentence.numbers = lambda text=sentence.text: ["1"] * text.count("{}")
        assert replace_numbers(text, sentence)


def test_the_page_without_results_stays_the_same():
    text = "|  | A15 x86_64 |\n| --- | --- |\n| **System** | Android 15 |\n\nText"
    assert fill_page(text, *read_results([])) == text


def test_a_sentence_needs_all_devices():
    data, _ = read_results([])
    data["stress-startup"]["a"], data["stress"]["a"] = {}, {}
    texts = [sentence.text for sentence in page_sentences(data, DEVICES, {"A15 x86_64", "iPhone"})]
    assert texts == []

    data["stress"]["i"] = {}
    texts = [sentence.text for sentence in page_sentences(data, DEVICES, {"A15 x86_64", "iPhone"})]
    assert any("load tests" in text for text in texts)


def test_replace_numbers_changes_only_the_numbers():
    sentence = Sentence("adds {} µs to a call, and {} ms", ("hooks",), lambda: ["1-2", "3"])
    assert replace_numbers("It adds 5.5 µs to a call, and 1,000 ms at most.", sentence) == "It adds 1-2 µs to a call, and 3 ms at most."


def test_replace_numbers_refuses_a_reworded_sentence():
    with pytest.raises(PageError, match="0 sentences like"):
        replace_numbers("It needs 5 µs.", Sentence("adds {} µs", ("hooks",), lambda: ["1"]))


@pytest.mark.parametrize(("value", "expected"), [(0.0456, "0.046"), (7.0, "7"), (55.8, "56"), (6493, "6,500"), (94900, "95,000")])
def test_rounded(value, expected):
    assert rounded(value) == expected


def test_span_shows_equal_ends_once():
    assert (span([3, 1.44, 2]), span([1.01, 1.02])) == ("1.4-3", "1")


def test_differences_use_every_pair_on_every_device():
    data = {device: {"a": {"ns": [3]}, "b": {"ns": [1]}, "c": {"ns": [9]}} for device in ("x", "y")}
    assert differences(data, [("a", "b"), ("c", "b")], "ns") == [2, 8, 2, 8]


def test_the_environment_of_a_measured_device_is_replaced():
    environment = {"version": "16", "build": "B1", "kernel": "6.6.1-android"}
    page = "|  | A15 x86_64 | A16 x86_64 |\n| --- | --- | --- |\n| **System** | Android 15 | - |\n| **Build** | `A` | - |\n| **RAM** | 1 GB | 2 GB |\n\nText"
    assert replace_environment(page, {"b": Device("A16 x86_64", True, environment)}) == "|  | A15 x86_64 | A16 x86_64 |\n| --- | --- | --- |\n| **System** | Android 15 | Android 16 |\n| **Build** | `A` | `B1` |\n| **RAM** | 1 GB | 2 GB |\n\nText"


def test_the_benchmarks_accept_the_options_of_measure():
    parsers = {
        "benchmark_hooks.py": benchmark_hooks,
        "benchmark_install.py": benchmark_install,
        "benchmark_load.py": benchmark_load,
        "benchmark_startup.py": benchmark_startup,
        "stress_startup.py": stress_startup,
    }
    for script, *options in BENCHMARKS.values():
        assert parsers[script].build_parser().parse_args(["-a", *options, "-o", "x.json"]).output == Path("x.json")


def test_measure_updates_the_page_after_each_device_and_goes_on_after_an_interruption(tmp_path, monkeypatch):
    (tmp_path / "hooks.json").write_text("[]")
    started = []

    class Benchmark:
        """Finishes one device per look at it."""

        def __init__(self, command, **_):
            self.output = Path(command[-1])
            self.devices = 0
            started.append(Path(command[1]).name)

        def poll(self):
            self.devices += 1
            self.output.write_text(json.dumps([self.devices]))
            return 0 if self.devices == 2 else None

    times = iter(range(1, 1000))
    monkeypatch.setattr(generate_benchmark_tables, "FILE_CHECK_SECONDS", 0.01)
    monkeypatch.setattr(generate_benchmark_tables.subprocess, "Popen", Benchmark)
    monkeypatch.setattr(generate_benchmark_tables, "change_of", lambda file: next(times) if file.exists() else None)
    updates = []

    measure(tmp_path, None, lambda files: updates.append([file.name for file in files]))
    assert started == [script for name, (script, *_) in BENCHMARKS.items() if name != "hooks"]
    assert updates[:3] == [["hooks.json", "install.unfinished.json"]] * 2 + [["hooks.json", "install.json", "load.unfinished.json"]]
    assert sorted(file.stem for file in tmp_path.iterdir()) == sorted(BENCHMARKS)

    started.clear()
    measure(tmp_path, ["install"], lambda _: None)
    assert started == ["benchmark_install.py"]
