import os
import pathlib
import subprocess


ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "script/home-manager-switch"


def write_executable(path: pathlib.Path, content: str) -> None:
    path.write_text(content)
    path.chmod(0o755)


def fake_toolchain(
    tmp_path: pathlib.Path,
    generations: list[tuple[str, bool]],
    target_generation: str,
    tree_generation: str,
) -> tuple[dict[str, str], pathlib.Path]:
    """Build a fake toolchain. Returns (env, call log path).

    ``generations`` is an ordered list of (store path, is current) pairs,
    matching the order `home-manager generations` prints.
    """
    home = tmp_path / "home"
    home_manager = home / ".config/home-manager"
    fake_bin = tmp_path / "bin"
    log = tmp_path / "calls.log"

    listing = "\n".join(
        f"2026-01-01 00:00 : id {index + 1} -> {path}"
        + (" (current)" if is_current else "")
        for index, (path, is_current) in enumerate(generations)
    )

    home_manager.mkdir(parents=True)
    fake_bin.mkdir()
    (home_manager / "flake.nix").write_text("{ outputs = _: {}; }\n")

    write_executable(
        fake_bin / "nix",
        f"""#!/usr/bin/env bash
set -euo pipefail
printf 'nix %s\\n' "$*" >>{log}
case "$*" in
*path-info*path:*)
    printf '{target_generation}\\n'
    ;;
*path-info*)
    printf '{tree_generation}\\n'
    ;;
esac
""",
    )
    write_executable(
        fake_bin / "chezmoi",
        f"""#!/usr/bin/env bash
set -euo pipefail
printf 'chezmoi %s\\n' "$*" >>{log}
""",
    )
    write_executable(
        fake_bin / "home-manager",
        f"""#!/usr/bin/env bash
set -euo pipefail
printf 'home-manager %s\\n' "$*" >>{log}
if [ "$1" = generations ]; then
    printf '%s\\n' '{listing}'
fi
""",
    )
    write_executable(
        fake_bin / "nvd",
        f"""#!/usr/bin/env bash
set -euo pipefail
printf 'nvd %s\\n' "$*" >>{log}
printf 'package diff\\n'
""",
    )
    write_executable(
        fake_bin / "nix-env",
        f"""#!/usr/bin/env bash
set -euo pipefail
printf 'nix-env %s\\n' "$*" >>{log}
""",
    )
    write_executable(
        fake_bin / "git",
        f"""#!/usr/bin/env bash
set -euo pipefail
printf 'git %s\\n' "$*" >>{log}
""",
    )
    write_executable(
        fake_bin / "jj",
        f"""#!/usr/bin/env bash
set -euo pipefail
printf 'jj %s\\n' "$*" >>{log}
""",
    )

    env = os.environ.copy()
    env.update(
        {
            "HOME": str(home),
            "PATH": f"{fake_bin}{os.pathsep}{env['PATH']}",
            "USER": "tester",
        }
    )
    return env, log


def run_dry_run(env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            str(SCRIPT),
            "--dry-run",
            "--update-inputs",
            "nixpkgs nixpkgs-unstable",
            "Update Home Manager packages",
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
    )


def test_home_manager_switch_dry_run_previews_without_mutating(tmp_path):
    env, log = fake_toolchain(
        tmp_path,
        generations=[("/nix/store/before", True)],
        target_generation="/nix/store/after",
        tree_generation="/nix/store/before",
    )

    result = run_dry_run(env)

    calls = log.read_text() if log.exists() else ""

    assert result.returncode == 0, result.stderr
    assert "nvd diff /nix/store/before /nix/store/after" in calls
    assert "home-manager switch" not in calls
    assert "home-manager expire-generations" not in calls
    assert "git commit" not in calls
    assert "jj commit" not in calls
    assert "chezmoi re-add" not in calls
    assert "chezmoi apply" not in calls
    assert "nix-env --delete-generations old" not in calls


def test_home_manager_switch_previews_channel_switch(tmp_path):
    """A channel switch resolves the tree to the target before anything runs."""
    env, log = fake_toolchain(
        tmp_path,
        generations=[("/nix/store/running", True)],
        target_generation="/nix/store/target",
        tree_generation="/nix/store/target",
    )

    result = run_dry_run(env)

    calls = log.read_text() if log.exists() else ""

    assert result.returncode == 0, result.stderr
    assert "nvd diff /nix/store/running /nix/store/target" in calls
    assert "No change to Home Manager generation" not in result.stderr
    assert calls.count("build --no-link") == 1
    assert "home-manager switch" not in calls
    assert "git commit" not in calls


def test_home_manager_switch_uses_current_generation_after_rollback(tmp_path):
    """A rolled-back machine lists a newer generation above the active one."""
    env, log = fake_toolchain(
        tmp_path,
        generations=[("/nix/store/newer", False), ("/nix/store/running", True)],
        target_generation="/nix/store/target",
        tree_generation="/nix/store/target",
    )

    result = run_dry_run(env)

    calls = log.read_text() if log.exists() else ""

    assert result.returncode == 0, result.stderr
    assert "nvd diff /nix/store/running /nix/store/target" in calls
    assert "No change to Home Manager generation" not in result.stderr
