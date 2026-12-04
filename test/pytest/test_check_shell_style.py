import ast
import dataclasses
import errno
import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import sys
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest


CHECKER = (
    Path(__file__).resolve().parents[2]
    / "home/dot_agents/skills/shell-script-style/scripts/executable_check-shell-style"
)
spec = importlib.util.spec_from_file_location(
    "check_shell_style", CHECKER, loader=SourceFileLoader("check_shell_style", str(CHECKER))
)
assert spec is not None and spec.loader is not None
checker = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = checker
spec.loader.exec_module(checker)

Dialect = checker.Dialect
Kind = checker.Kind
Options = checker.Options
PreflightError = checker.PreflightError
load_sources = checker.load_sources
main = checker.main


def write_file(tmp_path: Path, name: str, text: str) -> Path:
    path = tmp_path / name
    path.write_text(text, encoding="utf-8")
    return path


def options_for(*files: Path) -> Options:
    return Options(files=files)


def test_no_files_is_an_invocation_error():
    assert main([]) == 2


def test_name_requires_exactly_one_file(tmp_path):
    first = write_file(tmp_path, "a", "#!/bin/sh\nset -eu\n")
    second = write_file(tmp_path, "b", "#!/bin/sh\nset -eu\n")
    assert main(["--name", "logical", str(first), str(second)]) == 2


def test_supported_shebang_detection_and_exact_override(tmp_path):
    bash = write_file(tmp_path, "bash-script", "#!/bin/bash\nset -euo pipefail\n")
    source = load_sources(Options(files=(bash,)), known_rule_ids=set())[0]
    assert source.dialect is Dialect.BASH
    assert source.kind is Kind.SCRIPT

    override = dataclasses.replace(options_for(bash), dialect=Dialect.SH)
    assert load_sources(override, known_rule_ids=set())[0].dialect is Dialect.SH


@pytest.mark.parametrize(
    ("shebang", "dialect"),
    [
        ("#!/usr/bin/env bash", Dialect.BASH),
        ("#!/bin/bash", Dialect.BASH),
        ("#!/usr/bin/bash", Dialect.BASH),
        ("#!/bin/sh", Dialect.SH),
        ("#!/usr/bin/sh", Dialect.SH),
        ("#!/usr/bin/env sh", Dialect.SH),
    ],
)
def test_detects_each_supported_shebang(tmp_path, shebang, dialect):
    path = write_file(tmp_path, "not-executable.sh", shebang + "\n")
    source = load_sources(options_for(path), known_rule_ids=set())[0]
    assert source.dialect is dialect
    assert source.kind is Kind.SCRIPT
    assert source.logical_name == path.name


def test_unknown_exemption_rule_is_preflight_error(tmp_path):
    path = write_file(
        tmp_path,
        "script",
        "#!/usr/bin/env bash\n# check-shell-style: disable=not-a-rule\nset -euo pipefail\n",
    )
    with pytest.raises(PreflightError):
        load_sources(options_for(path), known_rule_ids={"structure/main-entrypoint"})
    assert main([str(path)]) == 2


def test_repeated_exemptions_are_limited_to_the_top_comment_header(tmp_path):
    path = write_file(
        tmp_path,
        "script",
        "#!/bin/sh\n"
        "# check-shell-style: disable=structure/main-entrypoint\n"
        "\n"
        "# check-shell-style: disable=structure/process-arguments\n"
        "set -eu\n"
        "# check-shell-style: disable=not-a-rule\n",
    )
    known = {"structure/main-entrypoint", "structure/process-arguments"}
    source = load_sources(options_for(path), known_rule_ids=known)[0]
    assert source.exemptions == frozenset(known)


def test_wildcard_exemption_is_invalid_even_if_listed_as_known(tmp_path):
    path = write_file(tmp_path, "script", "#!/bin/sh\n# check-shell-style: disable=structure/*\n")
    with pytest.raises(PreflightError):
        load_sources(options_for(path), known_rule_ids={"structure/*"})


@pytest.mark.parametrize("input_kind", ["directory", "missing", "unsupported"])
def test_invalid_sources_are_preflight_errors(tmp_path, input_kind):
    if input_kind == "directory":
        path = tmp_path
    elif input_kind == "missing":
        path = tmp_path / "missing"
    else:
        path = write_file(tmp_path, "script", "#!/bin/zsh\n")

    with pytest.raises(PreflightError):
        load_sources(options_for(path), known_rule_ids=set())
    assert main([str(path)]) == 2


def test_unreadable_file_is_a_preflight_error(tmp_path, monkeypatch):
    path = write_file(tmp_path, "source", "#!/bin/sh\n")

    def deny_read(self, *args, **kwargs):
        raise PermissionError(errno.EACCES, "Permission denied", self)

    monkeypatch.setattr(Path, "read_text", deny_read)
    with pytest.raises(PreflightError, match="cannot read source"):
        load_sources(options_for(path), known_rule_ids=set())
    assert main([str(path)]) == 2


def test_shebangless_library_requires_explicit_dialect(tmp_path, monkeypatch):
    path = write_file(tmp_path, "library.sh", "hello() { echo hello; }\n")
    checked = []

    def record_checks(sources, options, rules=()):
        checked.extend(sources)
        return 0

    monkeypatch.setattr(checker, "run_checks", record_checks)
    assert main([str(path)]) == 2
    assert main(["--kind=library", str(path)]) == 2
    assert checked == []

    assert main(["--kind=library", "--dialect=bash", "--name=logical", str(path)]) == 0
    assert main(["--dialect=bash", str(path)]) == 0
    library, script = checked
    assert library.kind is Kind.LIBRARY
    assert library.dialect is Dialect.BASH
    assert library.logical_name == "logical"
    assert script.kind is Kind.SCRIPT
    assert script.dialect is Dialect.BASH
    assert script.logical_name == path.name


def test_checker_parses_as_python_39():
    ast.parse(CHECKER.read_text(encoding="utf-8"), feature_version=(3, 9))


def test_checker_parses_before_future_annotations_were_supported():
    tree = ast.parse(CHECKER.read_text(encoding="utf-8"), feature_version=(3, 6))
    # The grammar check alone accepts future imports unknown to Python 3.6.
    assert not any(
        isinstance(node, ast.ImportFrom) and node.module == "__future__"
        and any(alias.name == "annotations" for alias in node.names)
        for node in tree.body
    )


def test_version_guard_runs_before_dataclasses_import():
    result = subprocess.run(
        [sys.executable, "-c", "import runpy, sys; sys.version_info = (3, 6, 0); "
         "sys.modules['dataclasses'] = None; runpy.run_path(sys.argv[1], run_name='__main__')",
         str(CHECKER)],
        capture_output=True,
    )
    assert result.returncode == 2
    assert result.stderr == b"check-shell-style: requires Python 3.9 or newer\n"


@pytest.mark.skipif(shutil.which("python3.8") is None, reason="requires Python 3.8")
def test_older_python_reports_version_error():
    result = subprocess.run(["python3.8", str(CHECKER)], capture_output=True)
    assert result.returncode == 2
    assert b"Python 3.9" in result.stderr
    assert b"Traceback" not in result.stderr


_STUB_TOOL = r"""
import json
import os
from pathlib import Path
import sys

tool, *args = sys.argv[1:]
with open(os.environ["TOOL_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps([tool, *args]) + "\n")

config = json.loads(os.environ["TOOL_CONFIG"])
source = Path(args[-1])
status_key = tool
if tool == "shfmt" and "-w" in args:
    status_key = "shfmt -w"
    rewrite = config.get("rewrites", {}).get(source.name)
    source.write_bytes(source.read_bytes() if rewrite is None else rewrite.encode("utf-8"))
if config.get("emit_native"):
    if tool == "shellcheck":
        sys.stdout.buffer.write(b"file:2:1: warning: native message [SC2086]\r\n")
        sys.stderr.buffer.write(b"shellcheck native stderr\xff\n")
    else:
        sys.stdout.buffer.write(b"--- native shfmt diff\n+++ native shfmt diff\n")
        sys.stderr.buffer.write(b"shfmt native stderr")
if config.get("emit_file_diagnostics"):
    label = f"{source.name}:{status_key}".encode("utf-8")
    sys.stdout.buffer.write(label + b":out\r\n")
    sys.stderr.buffer.write(label + b":err\xff\n")
if config.get("emit_environment"):
    print(json.dumps([tool, os.environ.get("SHELLCHECK_OPTS"), os.environ.get("TEST_KEEP_ME")]))

sys.exit(config.get("statuses", {}).get(status_key, {}).get(source.name, 0))
"""


def invoke_checker(*args, env=None):
    return subprocess.run([sys.executable, str(CHECKER), *args], env=env, capture_output=True)


@dataclasses.dataclass
class StubTools:
    bin_dir: Path
    log: Path

    def run(self, *args, isolate_path=False, **config):
        path = str(self.bin_dir)
        if not isolate_path:
            path += os.pathsep + os.environ.get("PATH", os.defpath)
        return invoke_checker(
            *args,
            env={
                **os.environ,
                "PATH": path,
                "TOOL_LOG": str(self.log),
                "TOOL_CONFIG": json.dumps(config),
            },
        )

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]


@pytest.fixture
def stub_tools(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    harness = write_file(tmp_path, "tool-stub.py", _STUB_TOOL)
    for tool in ("shellcheck", "shfmt"):
        command = shlex.join([sys.executable, str(harness), tool])
        write_file(bin_dir, tool, f'#!/bin/sh\nexec {command} "$@"\n').chmod(0o755)
    return StubTools(bin_dir, tmp_path / "tool-log")


@pytest.mark.parametrize(
    ("shebang", "options", "dialect", "fmt_dialect", "shellcheck_exclusions"),
    [
        ("#!/usr/bin/env bash", [], "bash", "bash", ["-e", "SC2143"]),
        ("#!/bin/sh", [], "sh", "posix", []),
        ("#!/usr/bin/env bash", ["--dialect=sh"], "sh", "posix", []),
        ("#!/bin/sh", ["--dialect=bash"], "bash", "bash", ["-e", "SC2143"]),
        (None, ["--kind=library", "--dialect=bash"], "bash", "bash", ["-e", "SC2143"]),
    ],
)
def test_external_tools_use_pinned_flags_for_the_resolved_dialect(
    tmp_path, stub_tools, shebang, options, dialect, fmt_dialect, shellcheck_exclusions,
):
    path = write_file(tmp_path, "source", (shebang + "\n" if shebang else "") + "echo hi\n")
    result = stub_tools.run(*options, path)
    assert result.returncode == 0, result.stderr
    assert stub_tools.calls() == [
        ["shellcheck", "--norc", "-x", "-P", "SCRIPTDIR", "-f", "gcc", "-s", dialect,
         *shellcheck_exclusions, str(path)],
        ["shfmt", "-i", "4", "-d", "-ln", fmt_dialect, str(path)],
    ]


def test_relative_path_starting_with_dash_is_not_a_tool_option(tmp_path, stub_tools, monkeypatch):
    path = write_file(tmp_path, "-n", "#!/bin/sh\n")
    monkeypatch.chdir(tmp_path)
    result = stub_tools.run("--", path.name)
    assert result.returncode == 0, result.stderr
    assert [call[-1] for call in stub_tools.calls()] == ["./-n", "./-n"]


def test_shellcheck_ignores_inherited_options_without_changing_other_environment(
    tmp_path, stub_tools, monkeypatch,
):
    path = write_file(tmp_path, "source", "#!/bin/sh\n")
    opts = "--enable=all --exclude=SC3043"
    monkeypatch.setenv("SHELLCHECK_OPTS", opts)
    monkeypatch.setenv("TEST_KEEP_ME", "inherited")
    result = stub_tools.run(path, emit_environment=True)
    assert result.returncode == 0, result.stderr
    assert [json.loads(line) for line in result.stdout.splitlines()] == [
        ["shellcheck", None, "inherited"],
        ["shfmt", opts, "inherited"],
    ]


def test_native_diagnostics_are_forwarded_byte_for_byte(tmp_path, stub_tools):
    path = write_file(tmp_path, "source", "#!/bin/sh\n")
    result = stub_tools.run(path, emit_native=True, statuses={"shellcheck": {path.name: 1}})
    assert result.returncode == 1
    assert result.stdout == (
        b"file:2:1: warning: native message [SC2086]\r\n"
        b"--- native shfmt diff\n+++ native shfmt diff\n"
    )
    assert result.stderr == b"shellcheck native stderr\xff\nshfmt native stderr"


@pytest.mark.parametrize(
    ("tool", "tool_status", "checker_status"),
    [
        ("shellcheck", 1, 1),
        ("shellcheck", 2, 2),
        ("shellcheck", 3, 2),
        ("shellcheck", 4, 2),
        ("shfmt", 1, 1),
        ("shfmt", 2, 2),
        ("shfmt", 7, 2),
    ],
)
def test_external_exit_statuses(tmp_path, stub_tools, tool, tool_status, checker_status):
    path = write_file(tmp_path, "source", "#!/bin/sh\n")
    result = stub_tools.run(path, statuses={tool: {path.name: tool_status}})
    assert result.returncode == checker_status


@pytest.mark.parametrize("missing", ["shellcheck", "shfmt"])
@pytest.mark.parametrize("flags", [[], ["--fix"]])
def test_missing_tool_fails_before_either_tool_runs(tmp_path, stub_tools, missing, flags):
    (stub_tools.bin_dir / missing).unlink()
    path = write_file(tmp_path, "source", "#!/bin/sh\n")
    result = stub_tools.run(*flags, path, isolate_path=True)
    assert result.returncode == 2
    assert missing.encode() in result.stderr
    assert stub_tools.calls() == []


@pytest.mark.parametrize("flags", [[], ["--fix"]])
def test_global_source_preflight_runs_before_either_tool(tmp_path, stub_tools, flags):
    valid = write_file(tmp_path, "source", "#!/bin/sh\n")
    unsupported = write_file(tmp_path, "unsupported", "#!/bin/zsh\n")
    result = stub_tools.run(*flags, valid, unsupported, rewrites={valid.name: "modified\n"})
    assert result.returncode == 2
    assert valid.read_bytes() == b"#!/bin/sh\n"
    assert stub_tools.calls() == []


def test_tool_failure_outranks_findings_and_checks_continue(tmp_path, stub_tools):
    paths = [write_file(tmp_path, name, "#!/bin/sh\n") for name in ("finding", "failed", "last")]
    result = stub_tools.run(*paths, statuses={"shellcheck": {"finding": 1, "failed": 3}})
    assert result.returncode == 2
    assert [(call[0], call[-1]) for call in stub_tools.calls()] == [
        (tool, str(path)) for path in paths for tool in ("shellcheck", "shfmt")
    ]


def test_fix_reports_only_changed_bytes_and_rechecks_reloaded_sources(tmp_path, stub_tools):
    changed = write_file(tmp_path, "changed", "#!/bin/sh\necho   hi\n")
    unchanged = write_file(tmp_path, "unchanged", "#!/bin/sh\necho hi\n")
    line_endings = tmp_path / "line-endings"
    line_endings.write_bytes(b"#!/bin/sh\r\necho hi\r\n")
    rewritten = "#!/usr/bin/env bash\necho hi\n"
    result = stub_tools.run(
        "--fix", changed, unchanged, line_endings,
        rewrites={changed.name: rewritten, line_endings.name: "#!/bin/sh\necho hi\n"},
    )
    assert result.returncode == 0, result.stderr
    assert changed.read_bytes() == rewritten.encode("utf-8")
    assert unchanged.read_bytes() == line_endings.read_bytes() == b"#!/bin/sh\necho hi\n"
    rewritten_lines = result.stderr.splitlines()
    assert len(rewritten_lines) == 2
    assert os.fsencode(changed) in rewritten_lines[0]
    assert os.fsencode(line_endings) in rewritten_lines[1]
    assert os.fsencode(unchanged) not in result.stderr

    paths = (changed, unchanged, line_endings)
    shellcheck = ["shellcheck", "--norc", "-x", "-P", "SCRIPTDIR", "-f", "gcc", "-s"]
    assert stub_tools.calls() == [
        *[["shfmt", "-i", "4", "-w", "-ln", "posix", str(path)] for path in paths],
        [*shellcheck, "bash", "-e", "SC2143", str(changed)],
        ["shfmt", "-i", "4", "-d", "-ln", "bash", str(changed)],
        [*shellcheck, "sh", str(unchanged)],
        ["shfmt", "-i", "4", "-d", "-ln", "posix", str(unchanged)],
        [*shellcheck, "sh", str(line_endings)],
        ["shfmt", "-i", "4", "-d", "-ln", "posix", str(line_endings)],
    ]


def test_fix_groups_native_write_and_read_only_diagnostics_by_file(tmp_path, stub_tools):
    first = write_file(tmp_path, "first", "#!/bin/sh\n")
    second = write_file(tmp_path, "second", "#!/bin/sh\n")
    result = stub_tools.run("--fix", first, second, emit_file_diagnostics=True)
    assert result.returncode == 0, result.stderr
    assert result.stdout == (
        b"first:shfmt -w:out\r\nfirst:shellcheck:out\r\nfirst:shfmt:out\r\n"
        b"second:shfmt -w:out\r\nsecond:shellcheck:out\r\nsecond:shfmt:out\r\n"
    )
    assert result.stderr == (
        b"first:shfmt -w:err\xff\nfirst:shellcheck:err\xff\nfirst:shfmt:err\xff\n"
        b"second:shfmt -w:err\xff\nsecond:shellcheck:err\xff\nsecond:shfmt:err\xff\n"
    )


def test_fix_groups_shfmt_launch_errors_with_each_files_native_diagnostics(tmp_path, stub_tools):
    first = write_file(tmp_path, "first", "#!/bin/sh\nset -eu\n")
    second = write_file(tmp_path, "second", "#!/bin/sh\nset -eu\n")
    shfmt = stub_tools.bin_dir / "shfmt"
    shfmt.write_text(f"#!{tmp_path / 'missing-interpreter'}\n", encoding="utf-8")

    result = stub_tools.run("--fix", first, second, isolate_path=True, emit_file_diagnostics=True)

    assert result.returncode == 2
    assert result.stdout == b"first:shellcheck:out\r\nsecond:shellcheck:out\r\n"
    expected_stderr = bytearray()
    for path in (first, second):
        launch_error = f"check-shell-style: {path}: cannot run shfmt: {os.strerror(errno.ENOENT)}\n"
        expected_stderr += os.fsencode(launch_error) + os.fsencode(path.name) + b":shellcheck:err\xff\n"
        expected_stderr += os.fsencode(launch_error)
    assert result.stderr == expected_stderr
    assert [(call[0], call[-1]) for call in stub_tools.calls()] == [
        ("shellcheck", str(first)), ("shellcheck", str(second)),
    ]


def test_fix_preserves_write_tool_failure_and_still_rechecks(tmp_path, stub_tools):
    path = write_file(tmp_path, "source", "#!/bin/sh\n")
    result = stub_tools.run(
        "--fix", path, statuses={"shfmt -w": {path.name: 3}, "shellcheck": {path.name: 1}},
    )
    assert result.returncode == 2
    calls = stub_tools.calls()
    assert [call[0] for call in calls] == ["shfmt", "shellcheck", "shfmt"]
    assert [call[3] for call in calls if call[0] == "shfmt"] == ["-w", "-d"]


@pytest.mark.skipif(
    not all(shutil.which(tool) for tool in ("shellcheck", "shfmt")),
    reason="requires real shellcheck and shfmt",
)
@pytest.mark.parametrize(
    ("options", "text"),
    [
        ([], "#!/usr/bin/env bash\n\nset -euo pipefail\nprintf '%s\\n' hello\n"),
        ([], "#!/bin/sh\n\nset -eu\nprintf '%s\\n' hello\n"),
        (["--kind=library", "--dialect=bash"], "hello() {\n    printf '%s\\n' hello\n}\n"),
    ],
)
def test_clean_shell_files_pass_real_tools(tmp_path, options, text):
    path = write_file(tmp_path, "source", text)
    result = invoke_checker(*options, path)
    assert (result.returncode, result.stdout, result.stderr) == (0, b"", b"")
