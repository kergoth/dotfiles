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
from typing import Optional

import pytest


ROOT = Path(__file__).resolve().parents[2]
SKILL_DIR = ROOT / "home/dot_agents/skills/shell-script-style"
CHECKER = SKILL_DIR / "scripts/executable_check-shell-style"
spec = importlib.util.spec_from_file_location(
    "check_shell_style", CHECKER, loader=SourceFileLoader("check_shell_style", str(CHECKER))
)
assert spec is not None and spec.loader is not None
checker = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = checker
# An import cache beside the checker would be treated as managed by chezmoi.
exec(compile(CHECKER.read_bytes(), str(CHECKER), "exec"), checker.__dict__)

Dialect = checker.Dialect
Kind = checker.Kind
Options = checker.Options
PreflightError = checker.PreflightError
Severity = checker.Severity
load_sources = checker.load_sources
main = checker.main


# Written out independently of the checker so a wrong flag there fails the tests.
def shellcheck_call(dialect: str, path: Path) -> list[str]:
    exclusions = ["-e", "SC2143"] if dialect == "bash" else []
    return [
        "shellcheck", "--norc", "-x", "-P", "SCRIPTDIR", "-f", "gcc", "-s", dialect,
        *exclusions, str(path),
    ]


def shfmt_call(mode: str, dialect: str, path: Path) -> list[str]:
    language = "bash" if dialect == "bash" else "posix"
    return ["shfmt", "-i", "4", mode, "-ci", "-bn", "-s", "-ln", language, str(path)]


def source_context(
    text: str, *, kind: Kind = Kind.SCRIPT, dialect: Dialect = Dialect.BASH,
) -> "checker.SourceContext":
    path = Path("source")
    source = checker.SourceFile(path, text, dialect, kind, path.name, frozenset())
    return checker.build_source_context(source)


def check_one(
    text: str, *, kind: Kind = Kind.SCRIPT, dialect: Optional[Dialect] = None,
) -> list["checker.Finding"]:
    shebang = text.partition("\n")[0]
    dialect = dialect or checker._SHEBANGS.get(shebang, Dialect.BASH)
    # Give bare rule snippets a valid script header, without altering full scripts or libraries.
    if kind is Kind.SCRIPT and not shebang.startswith("#!"):
        header = (
            "#!/usr/bin/env bash\nset -euo pipefail\n" if dialect is Dialect.BASH else "#!/bin/sh\nset -eu\n"
        )
        text = header + text
    return list(checker.iter_findings(source_context(text, kind=kind, dialect=dialect), checker.RULES))


def has_error(text: str, rule_id: str) -> bool:
    return any(
        finding.rule_id == rule_id and finding.severity is Severity.ERROR for finding in check_one(text)
    )


def no_findings(text: str, **kwargs) -> bool:
    return not check_one(text, **kwargs)


def test_source_context_masks_heredoc_examples_but_keeps_commands():
    path = Path(__file__).parent / "fixtures/check-shell-style/heredoc-examples"
    text = path.read_text(encoding="utf-8")
    context = source_context(text)
    assert context.file.text == text
    assert context.raw_lines == tuple(text.splitlines())
    assert context.active_lines == {4: "cat <<'EXAMPLES'", 9: "printf '%s\\n' done"}


@pytest.mark.parametrize(
    ("redirect", "ending"),
    [
        ("<<END", "END"),
        ("<< 'END'", "END"),
        ('<<"END"', "END"),
        ("<<-END", "\t\tEND"),
        ("<<-'END'", "\tEND"),
        ('<<- "END"', "\tEND"),
    ],
)
def test_source_context_masks_simple_heredoc_delimiters(redirect, ending):
    start = f"cat {redirect}"
    text = f"{start}\nexample\n{ending}\n  # comment\n\t\necho done\n"
    assert source_context(text).active_lines == {1: start, 6: "echo done"}


def test_source_context_does_not_end_heredoc_at_space_indented_delimiter():
    text = "cat <<-END\n END\nexample\n\tEND\necho done\n"
    assert source_context(text).active_lines == {1: "cat <<-END", 5: "echo done"}


def test_source_context_does_not_end_plain_heredoc_at_tab_indented_delimiter():
    text = "cat <<EOF\n\tEOF\nexample\nEOF\necho done\n"
    assert source_context(text).active_lines == {1: "cat <<EOF", 5: "echo done"}


def test_unterminated_heredoc_masks_through_end_of_file_without_a_finding():
    text = "#!/usr/bin/env bash\nset -euo pipefail\ncat <<EOF\nscriptname=$0\necho example"
    assert source_context(text).active_lines == {2: "set -euo pipefail", 3: "cat <<EOF"}
    assert no_findings(text)


def test_here_string_does_not_mask_following_lines():
    assert source_context("cat <<<word\necho done\n").active_lines == {1: "cat <<<word", 2: "echo done"}


@pytest.mark.parametrize(
    "command",
    [
        "printf '%s\\n' 'use <<EOF to start'",
        'printf "%s\\n" "use <<EOF to start"',
        r"echo \<<EOF",
        "echo start # use <<EOF to start",
    ],
)
def test_non_heredoc_text_does_not_mask_following_identity_assignment(command):
    text = f"#!/usr/bin/env bash\nset -euo pipefail\n{command}\nscriptname=$0\n"
    assert source_context(text).active_lines[4] == "scriptname=$0"
    assert [(f.rule_id, f.line) for f in check_one(text)] == [("identity/bash-source-assignment", 4)]


def test_unquoted_heredoc_redirect_is_detected_after_quoted_text():
    start = 'cat "example <<FALSE to skip" <<\'EOF\''
    text = f"{start}\nscriptname=$0\nEOF\necho done\n"
    assert source_context(text).active_lines == {1: start, 4: "echo done"}


@pytest.mark.parametrize("shebang", ["#!/bin/bash", "#!/usr/bin/bash"])
def test_bash_shebang_variant_detects_dialect_but_fails_exact_style(shebang):
    findings = check_one(shebang + "\nset -euo pipefail\n")
    finding = findings[0]
    assert finding.rule_id == "interpreter/safety-flags"
    assert finding.severity is Severity.ERROR
    assert finding.line == 1
    assert findings == [finding]


def test_posix_script_requires_exact_shebang_and_set_eu():
    assert no_findings("#!/bin/sh\nset -eu\n")
    assert has_error("#!/usr/bin/env sh\nset -eu\n", "interpreter/safety-flags")
    assert has_error("#!/bin/sh\nset -e\n", "interpreter/safety-flags")


def test_library_does_not_require_script_shebang_or_safety_flags():
    assert no_findings("answer=42\n", kind=Kind.LIBRARY, dialect=Dialect.BASH)


def test_safety_flags_allow_a_comment_header():
    assert no_findings("#!/usr/bin/env bash\n# header\n\n    # header continued\nset -euo pipefail\n")


@pytest.mark.parametrize(
    "body",
    [
        "set -eu\nset -euo pipefail\n",
        "cat <<EOF\nset -euo pipefail\nEOF\n",
        "main() {\n    set -euo pipefail\n}\n",
    ],
)
def test_safety_flags_must_be_the_first_active_command(body):
    findings = check_one("#!/usr/bin/env bash\n# header\n\n" + body)
    assert [(f.rule_id, f.line) for f in findings] == [("interpreter/safety-flags", 4)]


def test_bash_source_rule_checks_only_identity_assignments():
    assert has_error("scriptdir=$(cd \"$(dirname \"$0\")\" && pwd -P)\n", "identity/bash-source-assignment")
    assert no_findings('show_help() {\n    sed -n \'/^# Usage:/,/^# *-h /p\' "$0"\n}\n')


def test_bash_source_rule_flags_braced_zero_in_indented_scriptname_assignment():
    text = "#!/usr/bin/env bash\nset -euo pipefail\nmain() {\n    scriptname=${0##*/}\n}\n"
    findings = check_one(text)
    assert [(f.rule_id, f.severity, f.line) for f in findings] == [
        ("identity/bash-source-assignment", Severity.ERROR, 4),
    ]


def test_bash_source_rule_allows_bash_source_and_ignores_other_variables():
    assert no_findings('scriptname=${BASH_SOURCE[0]##*/}\nother_scriptname="$0"\n')


@pytest.mark.parametrize(
    "assignment",
    [
        'scriptname=${BASH_SOURCE[0]##*/} # Do not use $0 here',
        'scriptname=${BASH_SOURCE[0]##*/}; printf "%s\\n" "$0"',
        "scriptname='$0'",
        r'scriptname="\$0"',
    ],
)
def test_bash_source_rule_ignores_zero_outside_identity_expansions(assignment):
    assert no_findings(assignment + "\n")


@pytest.mark.parametrize(
    "assignment",
    ['scriptname="${0##*/}" # comment', 'scriptname=$(basename -- "$0")',
     'scriptdir="$(cd "$(dirname "$0")" && pwd -P)"'],
)
def test_bash_source_rule_flags_supported_quoted_values_and_path_commands(assignment):
    assert has_error(assignment + "\n", "identity/bash-source-assignment")


def test_bash_source_rule_does_not_apply_to_posix_scripts_or_bash_libraries():
    assert no_findings('scriptname="$0"\n', dialect=Dialect.SH)
    assert no_findings('scriptname="$0"\n', kind=Kind.LIBRARY)


def test_explicit_dialect_overrides_detected_dialect_for_rules():
    findings = check_one('#!/bin/sh\nset -euo pipefail\nscriptname="$0"\n', dialect=Dialect.BASH)
    assert [(f.rule_id, f.line) for f in findings] == [
        ("interpreter/safety-flags", 1),
        ("identity/bash-source-assignment", 3),
    ]


def test_main_entrypoint_counts_only_active_lines_and_skips_libraries():
    body = "cat <<'EOF'\nmain() { :; }\n" + "example\n" * 80 + "EOF\n"
    body += "# comment\n\n" + ":\n" * 78
    assert no_findings(body)

    long_body = body + "echo 'main() { :; }'\n"
    findings = check_one(long_body)
    assert [(f.rule_id, f.severity, f.line) for f in findings] == [
        ("structure/main-entrypoint", Severity.WARNING, None),
    ]
    assert no_findings(long_body + "main ()\n{\n    :\n}\n")
    assert no_findings(long_body + ":\n", kind=Kind.LIBRARY)


def test_process_arguments_warns_in_long_scripts_at_first_active_getopts():
    header = "#!/usr/bin/env bash\nset -euo pipefail\n"
    body = (
        "# getopts h option\ncat <<'EOF'\ngetopts h option\nEOF\n"
        "while getopts h option; do\n    :\ndone\ngetopts q option\n"
    )
    short = header + "echo 'process_arguments() { :; }'\n" + body
    at_threshold = short + ":\n" * (80 - len(source_context(short).active_lines))
    assert no_findings(at_threshold)

    long_script = at_threshold + "main() { :; }\n"
    findings = check_one(long_script)
    assert [(f.rule_id, f.severity, f.line) for f in findings] == [
        ("structure/process-arguments", Severity.WARNING, 8),
    ]
    defined = long_script.replace("echo 'process_arguments() { :; }'", "process_arguments() { :; }")
    assert no_findings(defined)
    assert no_findings(long_script.replace(body, "echo getopts\n" * 5))
    assert no_findings(long_script, kind=Kind.LIBRARY)


def test_local_mktemp_state_warns_about_exit_trap_scope():
    path = Path(__file__).parent / "fixtures/check-shell-style/local-exit-trap"
    findings = check_one(path.read_text(encoding="utf-8"))
    assert [(f.rule_id, f.severity, f.line) for f in findings] == [
        ("temporary-files/local-state", Severity.WARNING, 7),
    ]
    message = findings[0].message
    assert "function-local" in message and "EXIT" in message and "out of scope" in message


@pytest.mark.parametrize(
    ("body", "line"),
    [
        ('    local staging=$(mktemp -d example.XXXXXX)\n', 4),
        ('    local staging="$( mktemp -d example.XXXXXX )"\n', 4),
        ('    local staging\n    staging="$(mktemp -d example.XXXXXX)"\n', 5),
        ('    local other staging\n    staging=$(mktemp -d example.XXXXXX)\n', 5),
    ],
)
def test_local_mktemp_state_warns_for_arbitrary_local_names(body, line):
    findings = check_one("main() {\n" + body + "}\n")
    assert [(f.rule_id, f.severity, f.line) for f in findings] == [
        ("temporary-files/local-state", Severity.WARNING, line),
    ]
    assert "EXIT" not in findings[0].message


@pytest.mark.parametrize("command", ['local tmp=$1', 'tmpdir=$(mktemp -d example.XXXXXX)'])
def test_non_mktemp_local_and_global_mktemp_assignments_pass(command):
    assert no_findings(f"main() {{\n    {command}\n}}\n")


@pytest.mark.parametrize(
    "command",
    [
        'mktemp -t example', 'mktemp -d -p /tmp example.XXXXXX',
        'scratch=$(mktemp -t demo)', 'scratch="$(mktemp -d -t example)"',
        'local scratch=$(mktemp -t demo)',
    ],
)
def test_mktemp_options_warn_for_explicit_short_options(command):
    findings = [f for f in check_one(command + "\n") if f.rule_id == "temporary-files/mktemp-options"]
    assert [(f.severity, f.line) for f in findings] == [(Severity.WARNING, 3)]


def test_mktemp_options_ignore_comments_heredocs_and_non_options():
    assert no_findings(
        "# mktemp -t example\ncat <<'EOF'\nmktemp -p /tmp example.XXXXXX\nEOF\n"
        "echo 'mktemp -t example'\nmktemp -- -t.XXXXXX\n"
    )


@pytest.mark.parametrize("kind", [Kind.SCRIPT, Kind.LIBRARY])
def test_grep_quiet_warns_for_same_line_bash_pipelines(kind):
    findings = check_one("if some_command | grep -q pattern; then\n    :\nfi\n", kind=kind)
    assert [(f.rule_id, f.severity, f.line) for f in findings] == [
        ("pipeline/grep-quiet", Severity.WARNING, 3 if kind is Kind.SCRIPT else 1),
    ]


@pytest.mark.parametrize(
    "command",
    ["printf '%s\\n' 'scratch=$(mktemp -t demo)'", "scratch='$(mktemp -t demo)'"],
)
def test_mktemp_options_ignore_literal_command_substitution(command):
    assert no_findings(command + "\n")


@pytest.mark.parametrize("arguments", ['-qF needle', '-Fq needle', '-e "some pattern" -q'])
def test_grep_quiet_recognizes_short_option_clusters_and_flags_after_operands(arguments):
    findings = check_one(f"producer | grep {arguments}\n")
    assert [(f.rule_id, f.line) for f in findings] == [("pipeline/grep-quiet", 3)]


@pytest.mark.parametrize("arguments", ["-e -q", "-f -q", "-eq", "-fq", "-- -q", "needle -q"])
def test_grep_quiet_does_not_treat_simple_operands_as_flags(arguments):
    assert no_findings(f"producer | grep {arguments}\n")


def test_grep_quiet_ignores_echo_pipelines_and_posix_sh():
    assert no_findings('echo "text" | grep -q pattern\n')
    assert no_findings("some_command | grep -q pattern\n", dialect=Dialect.SH)


@pytest.mark.parametrize("command", ["some_command |\n    grep -q pattern", "some_command \\\n    | grep -q pattern"])
def test_grep_quiet_does_not_attempt_multiline_detection(command):
    assert no_findings(command + "\n")


def test_grep_quiet_ignores_or_lists_and_quoted_pipe_text():
    assert no_findings("some_command || grep -q pattern\n")
    assert no_findings("printf '%s\\n' 'some_command | grep -q pattern'\n")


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


def test_main_entrypoint_respects_file_level_exemption(tmp_path, stub_tools):
    path = write_file(
        tmp_path,
        "script",
        "#!/usr/bin/env bash\n# check-shell-style: disable=structure/main-entrypoint\n"
        "set -euo pipefail\n" + ":\n" * 80,
    )
    result = stub_tools.run("--strict", path)
    assert (result.returncode, result.stderr) == (0, b"")


@pytest.mark.parametrize(
    ("name", "expected_terms"),
    [("example_file", [b"underscore"]), ("example-file.sh", [b".sh"]),
     ("example_file.sh", [b"underscore", b".sh"])],
)
def test_script_name_warns_for_underscores_and_sh_suffix(tmp_path, stub_tools, name, expected_terms):
    path = write_file(tmp_path, name, "#!/bin/sh\nset -eu\n")
    result = stub_tools.run(path)
    assert result.returncode == 0
    prefix = f"{path}:0: warning filename/script-name: ".encode()
    assert result.stderr.startswith(prefix)
    messages = result.stderr.replace(prefix, b"")
    for term in expected_terms:
        assert term in messages


def test_library_sh_basename_is_allowed(tmp_path, stub_tools):
    path = write_file(tmp_path, "common.sh", "helper() { :; }\n")
    result = stub_tools.run("--strict", "--kind=library", "--dialect=bash", path)
    assert (result.returncode, result.stderr) == (0, b"")


def test_logical_name_override_changes_only_filename_findings(tmp_path, stub_tools):
    text = "#!/usr/bin/env bash\nset -euo pipefail\n"
    path = write_file(tmp_path, "executable_example-script", text)
    default = stub_tools.run(path)
    strict = stub_tools.run("--strict", path)
    renamed = stub_tools.run("--strict", "--name=example-script", path)
    assert (default.returncode, strict.returncode, renamed.returncode) == (0, 1, 0)
    assert b"warning filename/script-name:" in default.stderr
    assert strict.stderr == default.stderr
    assert renamed.stderr == b""

    path.write_text(text + 'scriptname="$0"\n', encoding="utf-8")
    original_identity = stub_tools.run(path)
    renamed_identity = stub_tools.run("--name=example-script", path)
    assert original_identity.returncode == renamed_identity.returncode == 1
    assert b"error identity/bash-source-assignment:" in renamed_identity.stderr
    assert renamed_identity.stderr.splitlines() == [
        line for line in original_identity.stderr.splitlines() if b"filename/script-name" not in line
    ]
    assert stub_tools.calls() == stub_tools.calls()[:2] * 5
    assert [call[-1] for call in stub_tools.calls()[:2]] == [str(path), str(path)]


def test_local_mktemp_state_respects_file_level_exemption(tmp_path, stub_tools):
    path = write_file(
        tmp_path,
        "script",
        "#!/usr/bin/env bash\n# check-shell-style: disable=temporary-files/local-state\n"
        "set -euo pipefail\nmain() {\n    local staging=$(mktemp -d example.XXXXXX)\n}\n",
    )
    result = stub_tools.run("--strict", path)
    assert (result.returncode, result.stderr) == (0, b"")


@pytest.mark.parametrize(
    ("rule_id", "body", "line", "guide"),
    [
        ("interpreter/safety-flags", "echo hi\n", 2, "Interpreter and Safety"),
        ("identity/bash-source-assignment", 'set -euo pipefail\nscriptname="$0"\n', 3, "File Structure"),
    ],
)
def test_file_level_exemption_suppresses_only_custom_rule(
    tmp_path, stub_tools, rule_id, body, line, guide,
):
    shebang = "#!/usr/bin/env bash\n"
    path = write_file(tmp_path, "source", shebang + body)
    result = stub_tools.run(path, emit_native=True)
    assert result.returncode == 1
    custom, native_stderr = result.stderr.split(b"\n", maxsplit=1)
    assert custom.startswith(f"{path}:{line}: error {rule_id}: ".encode())
    assert custom.endswith(f" (Guide: {guide})".encode())
    calls = stub_tools.calls()
    assert [call[0] for call in calls] == ["shellcheck", "shfmt"]

    path.write_text(f"{shebang}# check-shell-style: disable={rule_id}\n{body}", encoding="utf-8")
    exempt = stub_tools.run(path, emit_native=True)
    assert exempt.returncode == 0
    assert exempt.stdout == result.stdout
    assert exempt.stderr == native_stderr
    assert stub_tools.calls() == calls * 2


def test_missing_safety_flags_report_a_file_level_finding(tmp_path, stub_tools):
    path = write_file(tmp_path, "source", "#!/bin/sh\n# Header only.\n")
    result = stub_tools.run(path)
    assert result.returncode == 1
    assert result.stderr.startswith(f"{path}:0: error interpreter/safety-flags: ".encode())
    assert result.stderr.endswith(b" (Guide: Interpreter and Safety)\n")


def test_script_without_shebang_fails_style_when_dialect_is_explicit(tmp_path, stub_tools):
    path = write_file(tmp_path, "source", "set -eu\n")
    result = stub_tools.run("--dialect=sh", path)
    assert result.returncode == 1
    assert b": error interpreter/safety-flags:" in result.stderr


@pytest.mark.parametrize(
    ("shebang", "options", "dialect"),
    [
        ("#!/usr/bin/env bash", [], "bash"),
        ("#!/bin/sh", [], "sh"),
        ("#!/usr/bin/env bash", ["--dialect=sh"], "sh"),
        ("#!/bin/sh", ["--dialect=bash"], "bash"),
        (None, ["--kind=library", "--dialect=bash"], "bash"),
    ],
)
def test_external_tools_use_pinned_flags_for_the_resolved_dialect(
    tmp_path, stub_tools, shebang, options, dialect,
):
    safety = "set -euo pipefail\n" if dialect == "bash" else "set -eu\n"
    path = write_file(tmp_path, "source", (shebang + "\n" + safety if shebang else "") + "echo hi\n")
    result = stub_tools.run(*options, path)
    assert result.returncode == (1 if options and shebang else 0), result.stderr
    assert stub_tools.calls() == [shellcheck_call(dialect, path), shfmt_call("-d", dialect, path)]


def test_relative_path_starting_with_dash_is_not_a_tool_option(tmp_path, stub_tools, monkeypatch):
    path = write_file(tmp_path, "-n", "#!/bin/sh\nset -eu\n")
    monkeypatch.chdir(tmp_path)
    result = stub_tools.run("--", path.name)
    assert result.returncode == 0, result.stderr
    assert [call[-1] for call in stub_tools.calls()] == ["./-n", "./-n"]


def test_shellcheck_ignores_inherited_options_without_changing_other_environment(
    tmp_path, stub_tools, monkeypatch,
):
    path = write_file(tmp_path, "source", "#!/bin/sh\nset -eu\n")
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
    path = write_file(tmp_path, "source", "#!/bin/sh\nset -eu\n")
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
    path = write_file(tmp_path, "source", "#!/bin/sh\nset -eu\n")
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
    paths = [write_file(tmp_path, name, "#!/bin/sh\nset -eu\n") for name in ("finding", "failed", "last")]
    result = stub_tools.run(*paths, statuses={"shellcheck": {"finding": 1, "failed": 3}})
    assert result.returncode == 2
    assert [(call[0], call[-1]) for call in stub_tools.calls()] == [
        (tool, str(path)) for path in paths for tool in ("shellcheck", "shfmt")
    ]


def test_fix_reports_only_changed_bytes_and_rechecks_reloaded_sources(tmp_path, stub_tools):
    changed = write_file(tmp_path, "changed", "#!/bin/sh\necho   hi\n")
    unchanged_text = "#!/bin/sh\nset -eu\necho hi\n"
    unchanged = write_file(tmp_path, "unchanged", unchanged_text)
    line_endings = tmp_path / "line-endings"
    line_endings.write_bytes(unchanged_text.replace("\n", "\r\n").encode())
    rewritten = "#!/usr/bin/env bash\nset -euo pipefail\necho hi\n"
    result = stub_tools.run(
        "--fix", changed, unchanged, line_endings,
        rewrites={changed.name: rewritten, line_endings.name: unchanged_text},
    )
    assert result.returncode == 0, result.stderr
    assert changed.read_bytes() == rewritten.encode("utf-8")
    assert unchanged.read_bytes() == line_endings.read_bytes() == unchanged_text.encode()
    rewritten_lines = result.stderr.splitlines()
    assert len(rewritten_lines) == 2
    assert os.fsencode(changed) in rewritten_lines[0]
    assert os.fsencode(line_endings) in rewritten_lines[1]
    assert os.fsencode(unchanged) not in result.stderr

    paths = (changed, unchanged, line_endings)
    assert stub_tools.calls() == [
        *[shfmt_call("-w", "sh", path) for path in paths],
        shellcheck_call("bash", changed),
        shfmt_call("-d", "bash", changed),
        shellcheck_call("sh", unchanged),
        shfmt_call("-d", "sh", unchanged),
        shellcheck_call("sh", line_endings),
        shfmt_call("-d", "sh", line_endings),
    ]


def test_fix_groups_native_write_and_read_only_diagnostics_by_file(tmp_path, stub_tools):
    first = write_file(tmp_path, "first", "#!/bin/sh\nset -eu\n")
    second = write_file(tmp_path, "second", "#!/bin/sh\nset -eu\n")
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
    path = write_file(tmp_path, "source", "#!/bin/sh\nset -eu\n")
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


def test_chezmoi_path_symlink_targets_the_bundled_checker():
    source = ROOT / "home/dot_local/bin/symlink_check-shell-style"
    assert source.read_bytes() == b"../../.agents/skills/shell-script-style/scripts/check-shell-style\n"


def test_skill_uses_the_bundled_checker_without_requiring_a_full_reference_read():
    skill = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
    assert "`scripts/check-shell-style`" in skill
    assert "relative to the skill directory" in skill
    assert "Read the bundled reference before writing code" not in skill
    assert "before drafting or revising the script" not in skill


def test_skill_documents_a_file_level_exemption_for_custom_findings_only():
    skill = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
    assert "`# check-shell-style: disable=structure/main-entrypoint`" in skill
    assert "top comment header" in skill
    assert "affects only custom findings" in skill


def test_shared_agent_shell_instructions_require_the_skill_not_the_full_reference():
    source = ROOT / "home/dot_agents/rules/30-skill-workflows.md.tmpl"
    policy = source.read_text(encoding="utf-8")
    assert "MUST apply the `shell-script-style` skill" in policy
    assert "(including `references/shell-script-style-guide.md`)" not in policy
    assert "unclear diagnostics" in policy


@pytest.mark.skipif(shutil.which("chezmoi") is None, reason="requires chezmoi")
def test_pi_agents_template_renders_the_shared_shell_skill_instructions():
    result = subprocess.run(
        ["chezmoi", "--source", str(ROOT / "home"), "execute-template", "--file",
         "home/dot_pi/private_agent/AGENTS.md.tmpl"],
        cwd=ROOT, check=True, capture_output=True, text=True,
    )
    policy = next(line for line in result.stdout.splitlines() if "Creating/editing user-facing Bash" in line)
    assert "MUST apply the `shell-script-style` skill" in policy
    assert "consult its reference" in policy
    assert "(including `references/shell-script-style-guide.md`)" not in result.stdout


def test_guide_distinguishes_bash_locals_from_posix_scoping():
    guide = (SKILL_DIR / "references/shell-script-style-guide.md").read_text(encoding="utf-8")
    practices = guide.split("\n### Function Practices\n", 1)[1].split("\n### ", 1)[0]
    assert "In Bash, use `local`" in practices
    assert "POSIX `sh` has no standard `local`" in practices
    assert "subshell function body" in practices
    assert "function-prefixed names" in practices
    assert "```sh\n" in practices


def test_guide_applies_filename_preferences_only_to_executable_scripts():
    guide = (SKILL_DIR / "references/shell-script-style-guide.md").read_text(encoding="utf-8")
    miscellaneous = guide.split("\n### Miscellaneous\n", 1)[1]
    assert "For executable scripts" in miscellaneous
    assert "`.sh` suffixes" in miscellaneous
    assert "dashes instead of underscores" in miscellaneous
    assert "Sourced libraries may retain names such as `common.sh`" in miscellaneous


def test_testing_docs_recommend_checker_and_source_only_fixes_for_shell_scripts():
    testing = (ROOT / "docs/testing.md").read_text(encoding="utf-8")
    row = next(line for line in testing.splitlines() if line.startswith("| Shell script |"))
    assert "`check-shell-style`" in row
    assert "read-only" in row
    assert "fixes to source" in row
