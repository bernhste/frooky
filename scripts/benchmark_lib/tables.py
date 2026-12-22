"""Fill the numbers of the performance pages in docs/ from the -o files of the benchmark scripts, or run them all first (docs/develop.md)."""

from __future__ import annotations

import argparse
import json
import re
import statistics
import subprocess
import sys
import time
from collections import defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import date
from itertools import zip_longest
from pathlib import Path
from typing import Any

from device_lib._device import AGENT_DIR, ROOT

from benchmark_lib._performance_charts import CHARTS, Chart, draw_chart, read_totals
from benchmark_lib._performance_rows import ANDROID_START, ATTACH, BANDWIDTH, DECODING, END_TO_END, FILTERS, INSTALL, INSTALLATION, IOS_MEMORY, RESOLVE, STABILITY, STACK_TRACES, WAIT, Rows
from benchmark_lib._performance_sentences import HOOKED, Data, Sentence, ms_per_further_hook, sentences
from benchmark_lib.hooks import problem_of
from benchmark_lib.load import rate, stress_failure

PAGES = (ROOT / "docs" / "performance.md", ROOT / "docs" / "under-the-hood" / "performance.md")
# The pages are filled as one text, as each table, chart and sentence is on only one of them.
PAGE_BREAK = "\n\f\n"
ARCHITECTURES = {"x64": "x86_64", "arm64": "ARM64"}
# The files of --measure and the commands that write them, in the order in which they run.
BENCHMARKS = {
    "hooks": ["hooks", "--documented", "--rounds", "9"],
    "install": ["install", "--documented", "--rounds", "7"],
    "load": ["load", "--rounds", "3", "--duration-ms", "5000"],
    "startup": ["startup"],
    "stress": ["load", "--stress"],
    "stress-startup": ["stress", "--platform", "android"],
}
NOT_MEASURED = "…"
NO_CASE = "-"
SEPARATOR = " / "
# As wide as a digit in most fonts, and Markdown keeps it.
FIGURE_SPACE = "\u2007"
DECODING_DECIMALS = {"Simple value": 2, "Nested lists": 0}
RUNS = re.compile(r"(medians of|in all) (?:…|\d+(?: to \d+)?)(?= runs)")
FILE_CHECK_SECONDS = 2


class PageError(Exception):
    """The page and the scripts don't fit together."""


@dataclass
class Device:
    column: str
    android: bool
    environment: dict[str, Any]


def number(value: float, decimals: int) -> str:
    smallest = 10**-decimals
    return f"<{smallest}" if decimals and 0 <= value < smallest else f"{value:.{decimals}f}"


def kind_of(report: dict[str, Any]) -> str:
    if "environment" in report:
        return "hooks"
    keys = {key for result in report["results"] for key in result}
    for key, kind in (("installNs", "install"), ("stepsNs", "install"), ("runs", "load"), ("callsAfterwards", "stress"), ("attachReadyMs", "startup"), ("starts", "stress-startup"), ("eventsPerSecond", "host")):
        if key in keys:
            return kind
    raise PageError(f"unknown results of {report['device']}")


def read_results(files: Iterable[Path]) -> tuple[dict[str, Data], dict[str, Device]]:
    data: dict[str, Data] = defaultdict(lambda: defaultdict(lambda: defaultdict(dict)))
    titles: dict[str, str] = {}
    environments: dict[str, dict[str, Any]] = defaultdict(dict)
    for file in files:
        for report in json.loads(file.read_text(encoding="utf-8")):
            device_id = report["device"].split()[0]
            kind = kind_of(report)
            if kind != "host":
                titles[device_id] = report["device"]
            environments[device_id].update(report.get("environment", {}))
            for result in report["results"]:
                if kind == "stress":
                    result["passed"] = stress_failure(result) is None
                data[kind][device_id][result["name"]].update(result)
    for cases in data["hooks"].values():
        stack_rows(cases)
    return data, {device_id: device_of(title, environments[device_id]) for device_id, title in titles.items()}


def stack_rows(cases: dict[str, dict[str, Any]]) -> None:
    """The time up to each row of a chart: the sum of what the rows add, each compared with the row above it in the same round."""
    for rows in END_TO_END.values():
        total = 0.0
        before: list[float] | None = None
        for case in map(str, rows.values()):
            result = cases.get(case, {})
            if not result or problem_of(result):
                continue
            times = result["wallNs"]
            total += max(0, statistics.median(times if before is None else [time - other for time, other in zip(times, before, strict=True)]))
            result["stackedNs"] = [total]
            before = times


def device_of(title: str, environment: dict[str, Any]) -> Device:
    if "Android" in title:
        api_level = re.search(r"API (\d+)", title)
        if not api_level:
            raise PageError(f"{title} has no API level")
        if "arch" not in environment:
            raise PageError(f"the architecture of {title} is only in the results of `benchmark.py hooks`: add them")
        return Device(f"API {api_level[1]} {ARCHITECTURES[environment['arch']]}", True, environment)
    return Device("iOS Simulator" if "simulator/" in title else "iPhone", False, environment)


def installs_per_hook(install: Data) -> Data:
    """The cases of the tables INSTALL and WAIT, which put several cases of `benchmark.py install` together."""
    combined: Data = defaultdict(dict)
    for device_id, cases in install.items():
        for kind, (hooked, _) in HOOKED.items():
            first = cases.get(f"{kind}: 1 {hooked}", {})
            if further := ms_per_further_hook({device_id: cases}, kind, key="installNs"):
                combined[device_id][f"{kind}: first hook"] = {"ms": statistics.median(first["installNs"]) / 1e6, "runs": len(first["installNs"])}
                combined[device_id][f"{kind}: further hook"] = {"ms": further[0], "runs": len(first["installNs"])}
            if waits := [result["longestWaitNs"] for name, result in cases.items() if name.startswith(f"{kind}:") and "longestWaitNs" in result]:
                combined[device_id][f"{kind}: longest wait"] = {"ms": max(map(max, waits)) / 1e6, "runs": len(waits[0])}
    return combined


def stability_counts(data: dict[str, Data]) -> Data:
    counts: Data = defaultdict(dict)
    for device_id, cases in data["stress"].items():
        counts[device_id]["load"] = {"passed": sum(result["passed"] for result in cases.values()), "all": len(cases)}
    for device_id, cases in data["stress-startup"].items():
        counts[device_id]["starts"] = {"passed": sum(result["passed"] for result in cases.values()), "all": sum(result["starts"] for result in cases.values())}
    return counts


@dataclass
class Table:
    title: str
    rows: Rows
    data: Data
    # The numbers of one case.
    values: Callable[[dict[str, Any]], Iterable[float]]
    # The same for all numbers of a table, so that the decimal points of a column are below each other.
    decimals: int
    runs: Callable[[dict[str, Any]], int] | None = None

    def cell(self, device_id: str, cases: tuple[str, ...]) -> str | None:
        """None if the page keeps what it has."""
        texts: list[str] = []
        for case in cases:
            result = self.data[device_id].get(case, {})
            problem = problem_of(result) if result else "not measured"
            try:
                texts += [NOT_MEASURED] if problem else [number(value, self.decimals) for value in self.values(result)]
            except KeyError as key:
                texts.append(NOT_MEASURED)
                problem = f"no {key}"
            if problem:
                print(f"No number for '{case}' on {device_id}: {problem}", file=sys.stderr)
        return SEPARATOR.join(texts)


class CountTable(Table):
    """How many tests of a case passed. Its rows come from different benchmarks."""

    def cell(self, device_id: str, cases: tuple[str, ...]) -> str | None:
        result = self.data[device_id].get(cases[0])
        return f"{'✅' if result['passed'] == result['all'] else '❌'} {result['passed']} of {result['all']}" if result else None


def median_table(title: str, rows: Rows, data: Data, key: str, scale: float, decimals: int) -> Table:
    return Table(title, rows, data, lambda result: [statistics.median(result[key]) / scale], decimals, lambda result: len(result[key]))


def resolve_ms(result: dict[str, Any]) -> list[float]:
    return [max(0, statistics.median(result["totalNs"]) - statistics.median(result["installNs"])) / 1e6]


def series_us(result: dict[str, Any]) -> list[float]:
    return [statistics.median(times) / 1e3 for times in result["seriesNs"].values()]


def bandwidth(result: dict[str, Any]) -> list[float]:
    return [rate(result, "events") / 1e3, rate(result, "bytes") / 1e6]


def page_tables(data: dict[str, Data]) -> list[Table]:
    hooks, install, startup = data["hooks"], data["install"], data["startup"]
    per_hook = installs_per_hook(install)
    return [
        *(Table(title, rows, install, resolve_ms, 1, lambda result: len(result["totalNs"])) for title, rows in RESOLVE.items()),
        Table("Install the hook", INSTALL, per_hook, lambda result: [result["ms"]], 2, lambda result: result["runs"]),
        Table("Longest wait", WAIT, per_hook, lambda result: [result["ms"]], 0, lambda result: result["runs"]),
        *(Table(title, rows, hooks, series_us, 1, lambda result: len(result["seriesNs"]["1"])) for title, rows in FILTERS.items()),
        *(median_table(title, rows, hooks, "decodingNs", 1e3, DECODING_DECIMALS.get(title, 1)) for title, rows in DECODING.items()),
        median_table("Stack trace with 5 / 16 frames", STACK_TRACES, hooks, "stackTraceNs", 1e3, 1),
        Table("Bandwidth", BANDWIDTH, data["load"], bandwidth, 1, lambda result: len(result["runs"])),
        median_table("Attach to a running app", ATTACH, startup, "attachReadyMs", 1, 0),
        median_table("App started, first screen", ANDROID_START, startup, "firstScreenMs", 1, 0),
        median_table("App started, memory", ANDROID_START, startup, "memoryMb", 1, 0),
        median_table("App with Frida Gadget", IOS_MEMORY, startup, "memoryMb", 1, 0),
        CountTable("Test", STABILITY, stability_counts(data), lambda _: [], 0),
    ]


def cells_of(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def columns_of(header: str) -> list[str]:
    """The devices of a table, without the units."""
    return [re.sub(r" \(.*\)$", "", cell) for cell in cells_of(header)[1:]]


def label_pattern(label: str) -> re.Pattern[str]:
    return re.compile(re.escape(label).replace(r"\{types\}", r"[\d,-]+").replace(r"\{members\}", r"[\d,-]+"))


def with_sizes(label: str, results: list[dict[str, Any]]) -> str:
    """The fewest and the most names that frooky searches for a wildcard, as the devices differ."""
    for size in ("types", "members"):
        counts = sorted({result["lookup"][size] for result in results if size in result.get("lookup", {})})
        label = label.replace(f"{{{size}}}", "-".join(f"{count:,}" for count in counts[:1] + counts[1:][-1:]))
    return label


def align_parts(lines: list[str], start: int, end: int) -> None:
    """Pads the numbers in cells like `1.0 / 10.0`, as aligning a column to the right only aligns the last number of each cell."""
    rows = [cells_of(line.replace(FIGURE_SPACE, "")) for line in lines[start:end]]
    for column in range(1, len(rows[0])):
        widths = [max(map(len, parts)) for parts in zip_longest(*(row[column].split(SEPARATOR) for row in rows), fillvalue="")]
        for row in rows:
            first, *others = row[column].split(SEPARATOR)
            row[column] = SEPARATOR.join([first, *(part.rjust(width, FIGURE_SPACE) for part, width in zip(others, widths[1:], strict=False))])
    lines[start:end] = [f"| {' | '.join(row)} |" for row in rows]


def with_runs(line: str, counts: Iterable[int]) -> str:
    fewest, *more = sorted(counts)
    return RUNS.sub(lambda match: f"{match[1]} {' to '.join(map(str, [fewest, *more[-1:]]))}", line)


def fill_table(text: str, table: Table, devices: dict[str, Device]) -> str:
    """Writes the numbers of the measured devices into the table of the page. It keeps the other cells, and those of cases that a platform doesn't have."""
    lines = text.split("\n")
    starts = [index for index, line in enumerate(lines) if line.startswith("|") and cells_of(line)[0] == table.title]
    if len(starts) != 1:
        raise PageError(f"{len(starts)} tables with the title '{table.title}' instead of 1")
    header, end = starts[0], lines.index("", starts[0])
    ids = {devices[device_id].column: device_id for device_id in table.data if device_id in devices}
    columns = [ids.get(column) for column in columns_of(lines[header])]
    unused = dict(table.rows)
    shown: list[dict[str, Any]] = []
    for index in range(header + 2, end):
        old_label, *cells = cells_of(lines[index])
        label = next((label for label in unused if label_pattern(label).fullmatch(old_label)), None)
        if label is None:
            raise PageError(f"no benchmark for the row '{old_label}' of the table '{table.title}': add it to _performance_rows.py")
        cases = unused.pop(label)
        cases = (cases,) if isinstance(cases, str) else cases
        measured = [(column, device_id) for column, device_id in enumerate(columns) if device_id and cells[column] != NO_CASE]
        for column, device_id in measured:
            cells[column] = table.cell(device_id, cases) or cells[column]
        results = [table.data[device_id].get(case, {}) for _, device_id in measured for case in cases]
        shown += results
        if "{" in label and len(measured) == sum(cell != NO_CASE for cell in cells) and all("lookup" in result for result in results):
            old_label = with_sizes(label, results)
        lines[index] = f"| {' | '.join([old_label, *cells])} |"
    align_parts(lines, header + 2, end)
    if unused:
        raise PageError(f"the table '{table.title}' has no row '{next(iter(unused))}'")
    if table.runs and (counts := sorted({table.runs(result) for result in shown if result and not problem_of(result)})):
        lines[end + 1] = with_runs(lines[end + 1], counts)
    return "\n".join(lines)


def time_of_row(result: dict[str, Any], step: str) -> tuple[float, int]:
    """The time up to a row in the unit of its chart, and in how many runs it was measured."""
    if not step:
        return result["stackedNs"][0] / 1e3, len(result["wallNs"])
    steps = list(result["stepsNs"])
    return sum(statistics.median(result["stepsNs"][name]) for name in steps[: steps.index(step) + 1]) / 1e6, len(result["stepsNs"][step])


def fill_chart(text: str, chart: Chart, data: Data, devices: dict[str, Device]) -> str:
    """Draws a chart again with the times of the measured devices. The others keep those that the chart shows."""
    lines = text.split("\n")
    start = next((index for index, line in enumerate(lines) if line.startswith(f"{chart.title}, ")), None)
    if start is None:
        raise PageError(f"no chart '{chart.title}'")
    end = lines.index("```", start)
    totals = read_totals(lines[start:end])
    runs: set[int] = set()
    for group in chart.devices:
        for device_id, cases in data.items():
            if (column := devices[device_id].column) not in group:
                continue
            totals[column] = {}
            for label in chart.labels_of(group):
                source = chart.rows[label]
                case, step = (source, "") if isinstance(source, str) else source
                result = cases.get(case, {})
                if problem := problem_of(result) if result else "not measured":
                    print(f"No number for '{case}' on {device_id}: {problem}", file=sys.stderr)
                    totals[column][label] = None
                    continue
                totals[column][label], count = time_of_row(result, step)
                runs.add(count)
    if runs:
        lines[end + 2] = with_runs(lines[end + 2], runs)
    lines[start:end] = draw_chart(chart, totals)
    return "\n".join(lines)


def expected_columns(kind: str, columns: set[str]) -> set[str]:
    return {column for column in columns if column.startswith("A")} if kind == "stress-startup" else columns


def page_sentences(data: dict[str, Data], devices: dict[str, Device], columns: set[str]) -> list[Sentence]:
    """The sentences whose benchmarks have results of all devices of the page."""
    android = {device_id for device_id, device in devices.items() if device.android}
    simulators = {device_id for device_id, device in devices.items() if device.column == "iOS Simulator"}
    measured = next((device.environment for device in devices.values() if "date" in device.environment), {})
    versions = [
        Sentence("measured on Android and iOS in {}.", ("hooks",), lambda: [f"{date.fromisoformat(measured['date']):%B %Y}"]),
        Sentence("frooky at commit `{}`, Frida {} and QuickJS", ("hooks",), lambda: [measured["frooky"], measured["frida"]]),
    ]

    def is_complete(kind: str) -> bool:
        if kind == "host":
            return bool(data[kind])
        return expected_columns(kind, columns) <= {devices[device_id].column for device_id in data[kind]}

    return [sentence for sentence in versions + sentences(data, android, set(devices) - android, simulators) if all(map(is_complete, sentence.needs))]


def replace_numbers(text: str, sentence: Sentence) -> str:
    parts = [re.escape(part) for part in sentence.text.split("{}")]
    pattern = re.compile(r"([^|\n]+?)".join(parts))
    if (found := len(pattern.findall(text))) != 1:
        raise PageError(f"{found} sentences like '{sentence.text}' instead of 1: change it in the page or in _performance_sentences.py")
    return pattern.sub(lambda _: sentence.text.format(*sentence.numbers()), text)


def environment_cells(device: Device) -> dict[str, str]:
    environment = device.environment
    system, kernel = ("Android", "Linux") if device.android else ("iOS", "Darwin")
    return {"System": f"{system} {environment['version']}", "Build": f"`{environment['build']}`", "Kernel": f"{kernel} {environment['kernel'].partition('-')[0]}"}


def environment_header(lines: list[str]) -> int:
    return next(index for index, line in enumerate(lines) if re.match(r"\| +\| API \d+ ", line))


def page_columns(text: str) -> set[str]:
    lines = text.split("\n")
    return set(cells_of(lines[environment_header(lines)])[1:])


def replace_environment(text: str, devices: dict[str, Device]) -> str:
    """Replaces the system, build and kernel of the devices in the table of the test environment."""
    cells = {device.column: environment_cells(device) for device in devices.values() if "build" in device.environment}
    lines = text.split("\n")
    header = environment_header(lines)
    columns = cells_of(lines[header])
    for index in range(header + 2, lines.index("", header)):
        row = cells_of(lines[index])
        name = row[0].strip("*")
        lines[index] = f"| {' | '.join(cells.get(column, {}).get(name, cell) for column, cell in zip(columns, row, strict=True))} |"
    return "\n".join(lines)


def fill_page(text: str, data: dict[str, Data], devices: dict[str, Device]) -> str:
    columns = page_columns(text)
    for table in page_tables(data):
        if table.data:
            text = fill_table(text, table, devices)
    for chart in CHARTS:
        if times := data["install" if chart.title in INSTALLATION else "hooks"]:
            text = fill_chart(text, chart, times, devices)
    for sentence in page_sentences(data, devices, columns):
        text = replace_numbers(text, sentence)
    return replace_environment(text, devices)


def read_pages() -> str:
    return PAGE_BREAK.join(page.read_text(encoding="utf-8") for page in PAGES)


def update_pages(files: Iterable[Path]) -> None:
    data, devices = read_results(files)
    text = fill_page(read_pages(), data, devices)
    for page, content in zip(PAGES, text.split(PAGE_BREAK), strict=True):
        page.write_text(content, encoding="utf-8")
    prettier = AGENT_DIR / "node_modules" / "prettier" / "bin" / "prettier.cjs"
    subprocess.run(["node", str(prettier), "--write", "--log-level", "warn", *map(str, PAGES)], cwd=AGENT_DIR, check=True)
    if any(run["dropped"] for cases in data["load"].values() for result in cases.values() for run in result.get("runs", [])):
        print("Events were dropped, but the page says that none were: change the text", file=sys.stderr)
    for kind in (kind for kind in BENCHMARKS if data[kind]):
        missing = expected_columns(kind, page_columns(text)) - {devices[device_id].column for device_id in data[kind]}
        print(f"{kind} of all devices" + (f" except {', '.join(sorted(missing))}" if missing else ""), flush=True)


def change_of(file: Path) -> int | None:
    return file.stat().st_mtime_ns if file.exists() else None


def measure(directory: Path, only: list[str] | None, update: Callable[[list[Path]], None]) -> None:
    """Runs the benchmarks that have no file yet, or those of `only` in any case, and updates the page whenever a device is done."""
    directory.mkdir(parents=True, exist_ok=True)
    files = {name: directory / f"{name}.json" for name in BENCHMARKS}
    for name in only or BENCHMARKS:
        command, *options = BENCHMARKS[name]
        file, unfinished = files[name], directory / f"{name}.unfinished.json"
        if file.exists() and not only:
            print(f"Not measured again, as the file exists: {file}")
            continue
        unfinished.unlink(missing_ok=True)
        print(f"Running benchmark.py {command} {' '.join(options)}", flush=True)
        process = subprocess.Popen([sys.executable, str(ROOT / "scripts" / "benchmark.py"), command, "-a", *options, "-o", str(unfinished)], cwd=ROOT)
        others = [other for other in files.values() if other != file and other.exists()]
        last_change = None
        while True:
            exit_code = process.poll()
            change = change_of(unfinished)
            if change != last_change:
                last_change = change
                update([*others, unfinished])
            if exit_code is not None:
                break
            time.sleep(FILE_CHECK_SECONDS)
        if exit_code:
            print(f"benchmark.py {command} reported a failure, see above", file=sys.stderr, flush=True)
        if unfinished.exists():
            unfinished.replace(file)


def update_or_report(files: list[Path]) -> None:
    """The measurement goes on, as its files can update the page later."""
    try:
        update_pages(files)
    except PageError as error:
        print(f"The performance pages are unchanged: {error}", file=sys.stderr, flush=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="*", type=Path, help="JSON files of the benchmark scripts. If two have the same case of a device, the last one counts")
    parser.add_argument(
        "--measure",
        type=Path,
        metavar="FOLDER",
        help="Run all benchmarks on all devices, write their files into this folder, and update the page whenever a device is done. Benchmarks that have a file there aren't run again",
    )
    parser.add_argument("--only", nargs="+", choices=BENCHMARKS, help="With --measure: only run these benchmarks, also if the folder has their files")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    if args.only and not args.measure:
        parser.error("--only needs --measure <folder>")
    if bool(args.files) == bool(args.measure):
        parser.error("pass either the files of the benchmarks or --measure <folder>")
    files = args.files
    if args.measure:
        measure(args.measure, args.only, update_or_report)
        files = [file for name in BENCHMARKS if (file := args.measure / f"{name}.json").exists()]
    try:
        update_pages(files)
    except PageError as error:
        raise SystemExit(f"The performance pages are unchanged: {error}") from None
    print("Check by hand: the text that compares or explains the numbers, and the devices and machines in Test Environment.")
    return 0
