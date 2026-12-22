import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from frooky.cli import build_parser, default_output_path, main


class TestArgumentParsing:
    def test_requires_a_target(self, capsys):
        parser = build_parser()
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args(["hooks.yaml"])

        assert exc_info.value.code == 2
        assert "one of the arguments" in capsys.readouterr().err.lower()

    def test_targets_are_mutually_exclusive(self, capsys):
        parser = build_parser()
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args(["-F", "-n", "com.example.app", "hooks.yaml"])

        assert exc_info.value.code == 2
        assert "not allowed with" in capsys.readouterr().err.lower()

    def test_hooks_is_required(self, capsys):
        parser = build_parser()
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args(["-F"])

        assert exc_info.value.code == 2
        assert "HOOK_FILE" in capsys.readouterr().err

    def test_minimal_valid_args(self):
        parser = build_parser()
        args = parser.parse_args(["-F", "hooks.yaml"])

        assert args.attach_frontmost is True
        assert args.hooks == ["hooks.yaml"]
        assert args.output is None
        assert args.print_events is False
        assert args.keep_empty_fields is False
        assert args.minimal is False
        assert args.output_format == "ndjson"
        assert args.user_scripts == []
        assert args.verbose == 0
        assert args.device is None
        assert args.usb is False
        assert args.remote is False
        assert args.host is None
        assert args.certificate is None
        assert args.runtime is None

    def test_multiple_hooks_files(self):
        parser = build_parser()
        args = parser.parse_args(["-F", "a.yaml", "b.yaml"])

        assert args.hooks == ["a.yaml", "b.yaml"]

    def test_load_can_be_repeated(self):
        parser = build_parser()
        args = parser.parse_args(["-F", "-l", "one.js", "-l", "two.js", "hooks.yaml"])

        assert args.user_scripts == ["one.js", "two.js"]

    def test_runtime_choices(self):
        parser = build_parser()

        assert parser.parse_args(["-F", "--runtime", "v8", "hooks.yaml"]).runtime == "v8"
        assert parser.parse_args(["-F", "--runtime", "qjs", "hooks.yaml"]).runtime == "qjs"

    def test_runtime_rejects_unknown_runtime(self, capsys):
        parser = build_parser()
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args(["-F", "--runtime", "duktape", "hooks.yaml"])

        assert exc_info.value.code == 2
        assert "--runtime" in capsys.readouterr().err

    def test_attach_pid_is_parsed_as_int(self):
        parser = build_parser()
        args = parser.parse_args(["-p", "1234", "hooks.yaml"])

        assert args.attach_pid == 1234
        assert isinstance(args.attach_pid, int)

    def test_attach_name(self):
        parser = build_parser()
        args = parser.parse_args(["-n", "com.example.app", "hooks.yaml"])

        assert args.attach_name == "com.example.app"

    def test_attach_identifier(self):
        parser = build_parser()
        args = parser.parse_args(["-N", "com.example.app", "hooks.yaml"])

        assert args.attach_identifier == "com.example.app"

    @pytest.mark.parametrize("flag", ["-f", "--spawn"])
    def test_spawn_target(self, flag):
        args = build_parser().parse_args([flag, "com.example.app", "hooks.yaml"])

        assert args.spawn == "com.example.app"

    def test_spawn_has_no_file_option(self, capsys):
        with pytest.raises(SystemExit) as exc_info:
            build_parser().parse_args(["-F", "--file", "com.example.app", "hooks.yaml"])

        assert exc_info.value.code == 2
        assert "unrecognized arguments: --file" in capsys.readouterr().err

    @pytest.mark.parametrize(("flags", "expected"), [(["-v"], 1), (["--verbose"], 1), (["-vv"], 2), (["-v", "-v"], 2), (["-v", "--verbose"], 2)])
    def test_verbose_flags(self, flags, expected):
        args = build_parser().parse_args(["-F", *flags, "hooks.yaml"])

        assert args.verbose == expected

    def test_print_events_flag(self):
        parser = build_parser()
        args = parser.parse_args(["-F", "-e", "hooks.yaml"])

        assert args.print_events is True

    def test_keep_empty_fields_flag(self):
        parser = build_parser()
        args = parser.parse_args(["-F", "--keep-empty-fields", "hooks.yaml"])

        assert args.keep_empty_fields is True

    def test_frida_types_flag(self):
        assert build_parser().parse_args(["-F", "hooks.yaml"]).frida_types is False
        assert build_parser().parse_args(["-F", "--frida-types", "--minimal", "hooks.yaml"]).frida_types is True

    @pytest.mark.parametrize("flag", ["-m", "--minimal"])
    def test_minimal_flag(self, flag):
        args = build_parser().parse_args(["-F", flag, "hooks.yaml"])

        assert args.minimal is True

    def test_minimal_and_keep_empty_fields_are_mutually_exclusive(self, capsys):
        with pytest.raises(SystemExit):
            build_parser().parse_args(["-F", "-m", "--keep-empty-fields", "hooks.yaml"])

        assert "not allowed with argument" in capsys.readouterr().err

    @pytest.mark.parametrize("other", [[], ["--minimal"], ["--keep-empty-fields"]])
    def test_format_json(self, other):
        args = build_parser().parse_args(["-F", "--format", "json", *other, "hooks.yaml"])

        assert args.output_format == "json"
        assert args.minimal is ("--minimal" in other)
        assert args.keep_empty_fields is ("--keep-empty-fields" in other)

    def test_format_rejects_unknown_format(self, capsys):
        with pytest.raises(SystemExit) as exc_info:
            build_parser().parse_args(["-F", "--format", "xml", "hooks.yaml"])

        assert exc_info.value.code == 2
        assert "--format" in capsys.readouterr().err

    def test_watch_flag(self):
        parser = build_parser()

        assert parser.parse_args(["-F", "-w", "hooks.yaml"]).watch is True
        assert parser.parse_args(["-F", "hooks.yaml"]).watch is False

    @pytest.mark.parametrize(("output_format", "expected"), [("ndjson", "output.ndjson"), ("json", "output.json")])
    def test_default_output_path_matches_format(self, output_format, expected):
        assert default_output_path(output_format) == expected

    def test_output_override(self):
        parser = build_parser()
        args = parser.parse_args(["-F", "-o", "custom.ndjson", "hooks.yaml"])

        assert args.output == "custom.ndjson"

    def test_device_selection_flags(self):
        parser = build_parser()
        args = parser.parse_args(["-F", "-D", "emulator-5554", "--certificate", "cert.pem", "hooks.yaml"])

        assert args.device == "emulator-5554"
        assert args.certificate == "cert.pem"

    def test_s_is_an_alias_for_device(self):
        parser = build_parser()

        assert parser.parse_args(["-F", "-s", "emulator-5556", "hooks.yaml"]).device == "emulator-5556"

    def test_version(self, capsys):
        parser = build_parser()
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args(["--version"])

        assert exc_info.value.code == 0
        assert "frooky" in capsys.readouterr().out.lower()

    def test_help_lists_every_option_in_a_named_group(self, capsys):
        with pytest.raises(SystemExit) as exc_info:
            build_parser().parse_args(["-h"])

        assert exc_info.value.code == 0
        help_text = capsys.readouterr().out
        titles = [line.split(" (")[0].rstrip(":") for line in help_text.splitlines() if line.endswith(":") and not line.startswith(" ")]
        assert titles == ["hook files", "app", "device", "output", "agent", "general", "examples"]

    def test_usage_shows_that_validate_needs_no_app(self):
        usage = build_parser().format_usage()

        assert "frooky --validate HOOK_FILE" in usage
        assert "(-f APP | -N APP | -n NAME | -p PID | -F)" in usage

    def test_cli_import_does_not_import_runner_or_frida(self):
        cmd = [sys.executable, "-c", "import sys, frooky.cli; assert 'frooky.runner.runner' not in sys.modules; assert 'frida' not in sys.modules"]
        result = subprocess.run(cmd, capture_output=True, text=True)
        assert result.returncode == 0, result.stderr


@pytest.fixture
def stub_runner(monkeypatch):
    mock_cls = MagicMock()
    mock_cls.return_value.run.return_value = 0
    monkeypatch.setattr("frooky.runner.FrookyRunner", mock_cls)
    return mock_cls


class TestMain:
    def test_no_args_prints_help_and_exits(self, monkeypatch, capsys):
        monkeypatch.setattr("sys.argv", ["frooky"])

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 1
        assert "usage" in capsys.readouterr().out.lower()

    def test_rejects_multiple_device_selectors(self, monkeypatch, tmp_path, capsys):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "-U", "-D", "some-device", str(hooks_file)])

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 2
        assert "-D/-s/--device" in capsys.readouterr().err

    def test_missing_hooks_file_errors(self, monkeypatch, tmp_path, capsys):
        missing = tmp_path / "does-not-exist.yaml"
        monkeypatch.setattr("sys.argv", ["frooky", "-F", str(missing)])

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 2
        assert "hooks file not found" in capsys.readouterr().err.lower()

    def test_missing_user_script_errors(self, monkeypatch, tmp_path, capsys):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        missing_script = tmp_path / "missing.js"
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "-l", str(missing_script), str(hooks_file)])

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 2
        assert "script file not found" in capsys.readouterr().err.lower()

    def test_missing_agent_dist_exits(self, monkeypatch, tmp_path, capsys):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        monkeypatch.setattr("sys.argv", ["frooky", "-F", str(hooks_file)])
        monkeypatch.setattr("frooky.cli.files", lambda _pkg: tmp_path / "no-such-package")

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 1
        assert "frooky agent not found" in capsys.readouterr().err.lower()

    def test_runtime_is_passed_to_the_runner(self, monkeypatch, tmp_path, stub_runner):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "--runtime", "v8", str(hooks_file)])

        main()

        options = stub_runner.call_args.args[0]
        assert options.runtime == "v8"

    def test_minimal_is_passed_to_the_runner(self, monkeypatch, tmp_path, stub_runner):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "-m", str(hooks_file)])

        main()

        assert stub_runner.call_args.args[0].minimal is True

    def test_format_is_passed_to_the_runner(self, monkeypatch, tmp_path, stub_runner):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "--format", "json", str(hooks_file)])

        main()

        assert stub_runner.call_args.args[0].output_format == "json"

    def test_builds_options_and_runs(self, monkeypatch, tmp_path, stub_runner):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        script_file = tmp_path / "script.js"
        script_file.write_text("console.log('hi')")
        output_path = tmp_path / "out.json"

        monkeypatch.setattr(
            "sys.argv",
            [
                "frooky",
                "-p",
                "4321",
                "-l",
                str(script_file),
                "-o",
                str(output_path),
                "-e",
                "--keep-empty-fields",
                "--frida-types",
                str(hooks_file),
            ],
        )

        result = main()

        assert result == 0
        stub_runner.assert_called_once()
        options = stub_runner.call_args.args[0]
        assert options.hook_paths == [hooks_file.resolve()]
        assert options.hook_file_names == {hooks_file.resolve(): str(hooks_file)}
        assert options.user_scripts == [script_file.resolve()]
        assert options.output_path == Path(str(output_path))
        assert options.attach_pid == 4321
        assert options.print_events is True
        assert options.keep_empty_fields is True
        assert options.frida_types is True
        stub_runner.return_value.run.assert_called_once()

    def test_names_each_hook_file_as_it_is_given(self, monkeypatch, tmp_path, stub_runner):
        (tmp_path / "rules").mkdir()
        (tmp_path / "rules" / "ecb.yaml").write_text("hookCollections: []\n")
        monkeypatch.chdir(tmp_path)
        monkeypatch.setattr("sys.argv", ["frooky", "-p", "1", "./rules/ecb.yaml", "rules/../rules/ecb.yaml"])

        main()

        options = stub_runner.call_args.args[0]
        assert options.hook_file_names == {(tmp_path / "rules" / "ecb.yaml").resolve(): "rules/ecb.yaml"}


# Nothing listens on this port, so connecting fails without a device or frida-server.
UNREACHABLE_HOST = "127.0.0.1:9999"
VALID_HOOKS = "hookCollections:\n  - javaClass: java.security.MessageDigest\n    hooks: [getInstance]\n"


def run_cli(args, cwd):
    result = subprocess.run(
        [sys.executable, "-m", "frooky.cli", *args],
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        # Frida's messages quote paths with curly quotes, which the Windows console code page cannot encode.
        env={**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"},
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    return result.stdout, result.returncode


class TestCommandLineErrors:
    @pytest.fixture
    def hooks_file(self, tmp_path):
        path = tmp_path / "hooks.yaml"
        path.write_text(VALID_HOOKS, encoding="utf-8")
        return path

    def test_remote_host_connection_error(self, hooks_file, tmp_path):
        output, code = run_cli(["-H", UNREACHABLE_HOST, "-n", "any", str(hooks_file)], tmp_path)

        assert code != 0
        assert "unable to connect to remote frida-server" in output

    def test_certificate_nonexistent(self, hooks_file, tmp_path):
        output, code = run_cli(["-H", UNREACHABLE_HOST, "--certificate", str(tmp_path / "missing.pem"), "-n", "any", str(hooks_file)], tmp_path)

        assert code != 0
        assert "failed to open file" in output.lower()

    def test_certificate_invalid_pem(self, hooks_file, tmp_path):
        cert_file = tmp_path / "invalid.pem"
        cert_file.write_text("NOT_A_VALID_PEM_CERTIFICATE", encoding="utf-8")

        output, code = run_cli(["-H", UNREACHABLE_HOST, "--certificate", str(cert_file), "-n", "any", str(hooks_file)], tmp_path)

        assert code != 0
        assert "no PEM-encoded certificate found" in output

    def test_invalid_hook_file_fails_before_connecting(self, tmp_path):
        bad_hook = tmp_path / "invalid.yaml"
        bad_hook.write_text("hookCollections:\n  - javaClass: 'Lorg/owasp/mastestapp/MastgTest;'\n    hooks: [receiveInt]\n", encoding="utf-8")

        output, code = run_cli(["-H", UNREACHABLE_HOST, "-n", "any", str(bad_hook)], tmp_path)

        assert code != 0
        assert "Invalid hook file invalid.yaml" in output
        assert "javaClass" in output


class TestValidate:
    @pytest.fixture
    def valid_file(self, tmp_path):
        path = tmp_path / "valid.yaml"
        path.write_text(VALID_HOOKS, encoding="utf-8")
        return path

    @pytest.fixture
    def invalid_file(self, tmp_path):
        path = tmp_path / "invalid.yaml"
        path.write_text("hookCollections:\n  - javaClass: java.security.MessageDigest\n    settings: { callerFilters: { startsWith: a. } }\n    hooks: [getInstance]\n", encoding="utf-8")
        return path

    def test_valid_files_need_no_target_and_no_agent(self, monkeypatch, tmp_path, valid_file, capsys, stub_runner):
        monkeypatch.setattr("sys.argv", ["frooky", "--validate", str(valid_file)])
        monkeypatch.setattr("frooky.cli.files", lambda _pkg: tmp_path / "no-such-package")

        assert main() == 0

        assert capsys.readouterr().out == "Valid hook file valid.yaml\n"
        stub_runner.assert_not_called()

    def test_reports_every_file_and_fails_if_one_is_invalid(self, monkeypatch, valid_file, invalid_file, capsys, stub_runner):
        monkeypatch.setattr("sys.argv", ["frooky", "--validate", str(invalid_file), str(valid_file)])

        assert main() == 1

        invalid, valid = capsys.readouterr().out.splitlines()
        assert invalid.startswith("Invalid hook file invalid.yaml: hookCollections[0].settings")
        assert "callerFilters" in invalid
        assert valid == "Valid hook file valid.yaml"
        stub_runner.assert_not_called()

    def test_ignores_the_options_of_a_run(self, monkeypatch, valid_file, capsys, stub_runner):
        monkeypatch.setattr("sys.argv", ["frooky", "-U", "-f", "com.example.app", "--validate", str(valid_file)])

        assert main() == 0

        stub_runner.assert_not_called()

    def test_missing_file_errors(self, monkeypatch, tmp_path, capsys):
        monkeypatch.setattr("sys.argv", ["frooky", "--validate", str(tmp_path / "does-not-exist.yaml")])

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 2
        assert "hooks file not found" in capsys.readouterr().err.lower()

    def test_without_it_a_target_is_required(self, monkeypatch, valid_file, capsys):
        monkeypatch.setattr("sys.argv", ["frooky", str(valid_file)])

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 2
        assert "one of the arguments" in capsys.readouterr().err.lower()


class TestOutputPathValidation:
    @pytest.fixture
    def hooks_file(self, tmp_path):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        return hooks_file

    def run_main(self, monkeypatch, *args):
        monkeypatch.setattr("sys.argv", ["frooky", "-F", *args])
        with pytest.raises(SystemExit) as exc_info:
            main()
        return exc_info.value.code

    def test_rejects_a_symbolic_link(self, monkeypatch, tmp_path, hooks_file, capsys, stub_runner):
        target = tmp_path / "bashrc"
        target.write_text("keep me\n")
        (tmp_path / "output.ndjson").symlink_to(target)
        monkeypatch.chdir(tmp_path)

        assert self.run_main(monkeypatch, str(hooks_file)) == 2

        assert "symbolic link" in capsys.readouterr().err
        assert target.read_text() == "keep me\n"
        stub_runner.assert_not_called()

    @pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs named pipes")
    def test_rejects_anything_but_a_regular_file(self, monkeypatch, tmp_path, hooks_file, capsys):
        fifo = tmp_path / "pipe"
        os.mkfifo(fifo)

        assert self.run_main(monkeypatch, "-o", str(fifo), str(hooks_file)) == 2

        assert "not a regular file" in capsys.readouterr().err

    def test_rejects_a_hook_file(self, monkeypatch, hooks_file, capsys):
        assert self.run_main(monkeypatch, "-o", str(hooks_file), str(hooks_file)) == 2

        assert "one of the hook files or scripts" in capsys.readouterr().err

    def test_accepts_an_existing_regular_file(self, monkeypatch, tmp_path, hooks_file, stub_runner):
        output = tmp_path / "out.json"
        output.write_text("old\n")
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "-o", str(output), str(hooks_file)])

        main()

        stub_runner.assert_called_once()


class TestRemoteOptions:
    @pytest.fixture
    def hooks_file(self, tmp_path):
        hooks_file = tmp_path / "hooks.yaml"
        hooks_file.write_text("hookCollections: []\n")
        return hooks_file

    @pytest.mark.parametrize("option", ["--token", "--certificate"])
    def test_needs_host(self, monkeypatch, hooks_file, capsys, option):
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "-U", option, "x", str(hooks_file)])

        with pytest.raises(SystemExit) as exc_info:
            main()

        assert exc_info.value.code == 2
        assert f"{option} only works with -H/--host" in capsys.readouterr().err

    def test_token_is_passed_to_the_runner(self, monkeypatch, hooks_file, stub_runner):
        monkeypatch.setattr("sys.argv", ["frooky", "-F", "-H", "10.0.0.2", "--token", "secret", str(hooks_file)])

        main()

        options = stub_runner.call_args.args[0]
        assert (options.host, options.token) == ("10.0.0.2", "secret")
