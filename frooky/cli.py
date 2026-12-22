from __future__ import annotations

import argparse
import sys
from importlib.resources import files
from pathlib import Path

from . import __version__
from .runner.options import RunnerOptions


def _add_common_args(parser: argparse.ArgumentParser, require_target: bool) -> None:
    device_group = parser.add_argument_group("device selection")
    device_group.add_argument("-D", "-s", "--device", metavar="ID", help="Connect to device with the given ID, e.g. the adb serial `emulator-5554`")
    device_group.add_argument("-U", "--usb", action="store_true", help="Connect to USB device; asks which one if several are attached")
    device_group.add_argument("-R", "--remote", action="store_true", help="Connect to remote frida-server")
    device_group.add_argument("-H", "--host", metavar="HOST", help="Connect to remote frida-server on HOST")
    device_group.add_argument("--certificate", metavar="CERTIFICATE", help="Certificate used for secure communication with frida-server (with -H)")
    device_group.add_argument("--token", metavar="TOKEN", help="Authentication token for the frida-server on HOST (with -H), see frida-server's --token")

    agent_options = parser.add_argument_group("frooky agent options")
    agent_options.add_argument(
        "-v",
        "--verbose",
        action="count",
        default=0,
        help="-v: also show info logs from the frooky agent: its phases, hook file parsing and hook resolving, and why the session ended if the app terminates. -vv: also debug logs, e.g. hook file contents and resolved decoders, and the details of a lost session (warnings and errors are always shown).",
    )
    agent_options.add_argument(
        "--runtime",
        choices=["qjs", "v8"],
        help="JavaScript runtime for the frooky agent and the -l scripts (default: qjs)",
    )

    script_options = parser.add_argument_group("script options")
    script_options.add_argument(
        "-l",
        "--load",
        metavar="SCRIPT",
        dest="user_scripts",
        action="append",
        default=[],
        help="Load SCRIPT before the frooky agent is run (can be specified multiple times)",
    )

    target_group = parser.add_mutually_exclusive_group(required=require_target)
    target_group.add_argument("-F", "--attach-frontmost", action="store_true", help="Attach to frontmost application")
    target_group.add_argument("-n", "--attach-name", metavar="NAME", help="Attach to NAME")
    target_group.add_argument("-N", "--attach-identifier", metavar="IDENTIFIER", help="Attach to IDENTIFIER")
    target_group.add_argument("-p", "--attach-pid", metavar="PID", type=int, help="Attach to PID")
    target_group.add_argument("-f", "--file", dest="spawn", metavar="TARGET", help="spawn TARGET")

    parser.add_argument("hooks", nargs="+", help="Path(s) to your input hook YAML file(s)")
    parser.add_argument("--validate", action="store_true", default=False, help="Check the hook files and exit. Needs no device and no app")
    parser.add_argument("-o", "--output", metavar="PATH", help="File PATH for the frooky event log, see --format (default: output.ndjson, or output.json with --format json)")
    parser.add_argument("-e", "--print-events", action="store_true", default=False, help="Print the captured events to the terminal")
    event_fields = parser.add_mutually_exclusive_group()
    event_fields.add_argument(
        "-m",
        "--minimal",
        action="store_true",
        default=False,
        help="Write only the essential fields of each event to the JSON output: the hooked function, its arguments, return value, exception and stack trace",
    )
    event_fields.add_argument(
        "--keep-empty-fields",
        action="store_true",
        default=False,
        help="Keep empty fields (argsIn, argsOut, void returnValue, empty stackTrace) in the JSON output",
    )
    parser.add_argument(
        "--frida-types",
        action="store_true",
        default=False,
        help="Write Java types and classes in events and log messages in the syntax of Frida (`[B`, `Outer$Inner`) instead of as in Java (`byte[]`, `Outer.Inner`)",
    )
    parser.add_argument(
        "--format",
        dest="output_format",
        choices=["ndjson", "json"],
        default="ndjson",
        help="Format of the output file: ndjson (one event per line) or json (one array of all events, formatted to be readable) (default: ndjson)",
    )
    parser.add_argument(
        "-w",
        "--watch",
        action="store_true",
        default=False,
        help="Watch the hook files and apply changes while running. Only new or changed hooks are re-hooked.",
    )


def build_parser(require_target: bool = True) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="frooky", description="Run Frooky hooks using Frida's Python bindings.")

    # Only Python 3.14 and later has it.
    parser.suggest_on_error = True  # pyright: ignore[reportAttributeAccessIssue]

    parser.add_argument(
        "--version",
        action="version",
        version=f"frooky {__version__}",
    )

    _add_common_args(parser, require_target)

    return parser


def default_output_path(output_format: str) -> str:
    return "output.json" if output_format == "json" else "output.ndjson"


def _validate_agent_dist() -> None:
    agent_dist_path = files("frooky") / "agent" / "dist"
    required_files = [agent_dist_path / "version.json", agent_dist_path / "agent-android.js", agent_dist_path / "agent-ios.js"]

    if not all(file.is_file() for file in required_files):
        print(
            f"Frooky agent not found in: {agent_dist_path}\nIf you don't use the distributed version, make sure to manually compile the agents first.\n",
            file=sys.stderr,
        )
        sys.exit(1)


def _validate_device_selection(parser: argparse.ArgumentParser, args: argparse.Namespace) -> None:
    device_count = sum([args.usb, args.device is not None, args.remote, args.host is not None])
    if device_count > 1:
        parser.error("Use only one of -D/-s/--device, -U/--usb, -R/--remote, or -H/--host.")
    for option, value in (("--certificate", args.certificate), ("--token", args.token)):
        if value is not None and args.host is None:
            parser.error(f"{option} only works with -H/--host.")


def _validate_output_path(parser: argparse.ArgumentParser, output: Path, input_paths: list[Path]) -> None:
    # The output file is truncated, so refuse symlinks to avoid clobbering targets outside the workspace.
    if output.is_symlink():
        parser.error(f"The output file {output} is a symbolic link; give the file it links to with -o instead.")
    if output.exists() and not output.is_file():
        parser.error(f"The output file {output} is not a regular file.")
    if output.resolve() in input_paths:
        parser.error(f"The output file {output} is one of the hook files or scripts; give another file with -o.")


def _resolve_paths(parser: argparse.ArgumentParser, paths: list[str], not_found_label: str) -> list[Path]:
    resolved = []
    for raw_path in paths:
        path = Path(raw_path)
        if not path.exists():
            parser.error(f"{not_found_label} not found: {path}")
        resolved.append(path.resolve())
    return resolved


def _build_runner_options(args: argparse.Namespace, hook_paths: list[Path], script_paths: list[Path]) -> RunnerOptions:
    return RunnerOptions(
        hook_paths=hook_paths,
        hook_file_names={Path(given).resolve(): str(Path(given)) for given in reversed(args.hooks)},
        output_path=Path(args.output),
        device_id=args.device,
        use_usb=args.usb,
        remote=args.remote,
        host=args.host,
        certificate=args.certificate,
        token=args.token,
        attach_frontmost=args.attach_frontmost,
        attach_name=args.attach_name,
        attach_identifier=args.attach_identifier,
        attach_pid=args.attach_pid,
        spawn=args.spawn,
        user_scripts=script_paths,
        agent_option_verbose=args.verbose >= 1,
        agent_option_very_verbose=args.verbose >= 2,
        print_events=args.print_events,
        keep_empty_fields=args.keep_empty_fields,
        frida_types=args.frida_types,
        minimal=args.minimal,
        output_format=args.output_format,
        watch=args.watch,
        runtime=args.runtime,
    )


def _validate_hook_files(hook_paths: list[Path]) -> int:
    from .runner.config import load_hook_config

    invalid = 0
    for hook_path in hook_paths:
        try:
            load_hook_config(hook_path)
        except ValueError as err:
            print(err)
            invalid += 1
        else:
            print(f"Valid hook file {hook_path.name}")
    return 1 if invalid else 0


def main() -> int:
    # argparse can't make the target optional for one option, so the parser is built without that requirement.
    validate = "--validate" in sys.argv[1:]
    parser = build_parser(require_target=not validate)
    if len(sys.argv) == 1:
        parser.print_help()
        sys.exit(1)

    args = parser.parse_args()
    if validate:
        return _validate_hook_files(_resolve_paths(parser, args.hooks, "Hooks file"))

    if args.output is None:
        args.output = default_output_path(args.output_format)

    _validate_agent_dist()
    _validate_device_selection(parser, args)

    hook_paths = _resolve_paths(parser, args.hooks, "Hooks file")
    script_paths = _resolve_paths(parser, args.user_scripts, "Script file")
    _validate_output_path(parser, Path(args.output), hook_paths + script_paths)

    options = _build_runner_options(args, hook_paths, script_paths)

    from .runner import FrookyRunner

    return FrookyRunner(options).run()


if __name__ == "__main__":
    raise SystemExit(main())
