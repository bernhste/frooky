from __future__ import annotations

import argparse
import sys
from importlib.resources import files
from pathlib import Path

from . import __version__
from .runner.options import RunnerOptions

USAGE = """%(prog)s [options] (-f APP | -N APP | -n NAME | -p PID | -F) HOOK_FILE [HOOK_FILE ...]
       %(prog)s --validate HOOK_FILE [HOOK_FILE ...]"""

EPILOG = """examples:
  frooky -U -f com.example.app hooks.yaml          record from the start of the app
  frooky -U -N com.example.app -w -e hooks.yaml    attach, print events, apply edits live
  frooky --validate hooks/*.yaml                   check hook files without a device

Docs: https://github.com/frooky-org/frooky/blob/main/docs/cli.md"""


def _help_formatter(prog: str) -> argparse.HelpFormatter:
    # The default column of the descriptions is too narrow for `-N, --attach-identifier APP`.
    return argparse.RawDescriptionHelpFormatter(prog, max_help_position=32)


def _add_hook_file_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("hook files")
    group.add_argument("hooks", nargs="+", metavar="HOOK_FILE", help="One or more YAML hook files")
    group.add_argument("-w", "--watch", action="store_true", default=False, help="Apply changes of the hook files while the app runs")
    group.add_argument("--validate", action="store_true", default=False, help="Check the hook files and exit. Needs no app and no device")


def _add_app_args(parser: argparse.ArgumentParser, require_target: bool) -> None:
    group = parser.add_argument_group("app (exactly one)").add_mutually_exclusive_group(required=require_target)
    group.add_argument("-f", "--spawn", metavar="APP", help="Start the app with this package name or bundle ID, so that its startup is recorded")
    group.add_argument("-N", "--attach-identifier", metavar="APP", help="Attach to the running app with this package name or bundle ID")
    group.add_argument("-n", "--attach-name", metavar="NAME", help="Attach to the process with this name")
    group.add_argument("-p", "--attach-pid", metavar="PID", type=int, help="Attach to the process with this ID")
    group.add_argument("-F", "--attach-frontmost", action="store_true", help="Attach to the frontmost app")


def _add_device_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("device (one of -U, -D, -H, -R; default: the local device)")
    group.add_argument("-U", "--usb", action="store_true", help="USB device or emulator; asks which one if several are attached")
    group.add_argument("-D", "-s", "--device", metavar="ID", help="Device with this ID, e.g. the adb serial `emulator-5554`")
    group.add_argument("-H", "--host", metavar="HOST[:PORT]", help="Remote frida-server or Frida Gadget")
    group.add_argument("-R", "--remote", action="store_true", help="Remote frida-server on the default address")
    group.add_argument("--certificate", metavar="FILE", help="TLS certificate of the frida-server (with -H)")
    group.add_argument("--token", metavar="TOKEN", help="Authentication token of the frida-server (with -H)")


def _add_output_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("output")
    group.add_argument("-o", "--output", metavar="PATH", help="Output file, overwritten on every run (default: output.ndjson, or output.json with --format json)")
    group.add_argument("--format", dest="output_format", choices=["ndjson", "json"], default="ndjson", help="ndjson: one record per line (default). json: one readable array")
    group.add_argument("-e", "--print-events", action="store_true", default=False, help="Also print the events to the terminal")
    event_fields = group.add_mutually_exclusive_group()
    event_fields.add_argument("-m", "--minimal", action="store_true", default=False, help="Only the events, with their essential fields")
    event_fields.add_argument("--keep-empty-fields", action="store_true", default=False, help="Keep empty fields, e.g. a void returnValue (not with --minimal)")
    group.add_argument("--frida-types", action="store_true", default=False, help="Java types as in Frida (`[B`, `Outer$Inner`) instead of as in Java (`byte[]`, `Outer.Inner`)")


def _add_agent_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("agent")
    group.add_argument("-l", "--load", metavar="SCRIPT", dest="user_scripts", action="append", default=[], help="Load a Frida script before the hooks (can be repeated)")
    group.add_argument("--runtime", choices=["qjs", "v8"], help="JavaScript runtime of the agent and the -l scripts (default: qjs)")


def _add_general_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("general")
    group.add_argument("-v", "--verbose", action="count", default=0, help="Info logs: the phases, hook resolving and why the session ended. -vv: debug logs as well")
    group.add_argument("-h", "--help", action="help", help="Show this help and exit")
    group.add_argument("--version", action="version", version=f"frooky {__version__}", help="Show the version and exit")


def build_parser(require_target: bool = True) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="frooky",
        usage=USAGE,
        description="Record what an Android or iOS app does at runtime, with the hooks of YAML hook files.",
        epilog=EPILOG,
        formatter_class=_help_formatter,
        # -h is added to the group "general", so that no group "options" is left.
        add_help=False,
    )

    # Only Python 3.14 and later has it.
    parser.suggest_on_error = True  # pyright: ignore[reportAttributeAccessIssue]

    _add_hook_file_args(parser)
    _add_app_args(parser, require_target)
    _add_device_args(parser)
    _add_output_args(parser)
    _add_agent_args(parser)
    _add_general_args(parser)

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
