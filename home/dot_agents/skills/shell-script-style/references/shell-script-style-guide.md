# Shell Script Style Guide

This document captures preferred Bash/POSIX shell scripting style.

## Table of Contents

- [Interpreter and Safety](#interpreter-and-safety)
- [File Structure](#file-structure)
- [Comments](#comments)
- [Argument Parsing](#argument-parsing)
- [Saving and Restoring Arguments (POSIX sh only)](#saving-and-restoring-arguments-posix-sh-only)
- [Formatting](#formatting)
- [Variable Practices](#variable-practices)
- [Temporary Files and Cleanup](#temporary-files-and-cleanup)
- [Messaging Functions](#messaging-functions)
- [Command Execution](#command-execution)
- [Control Practices](#control-practices)
- [Function Practices](#function-practices)
- [File System and State](#file-system-and-state)
- [Tools and Parsing](#tools-and-parsing)
- [Error Handling](#error-handling)
- [Miscellaneous](#miscellaneous)

## Interpreter and Safety

- Bash scripts start with `#!/usr/bin/env bash` and `set -euo pipefail`.
- POSIX sh scripts use `#!/bin/sh` and `set -eu` (no `pipefail`).
- Blank line rules:
  - No blank line between shebang and top-of-file comments.
  - Blank line between the last top-of-file comment block and code.
  - If there are no top-of-file comments, blank line between shebang and code.

## File Structure

**Note on script complexity**: This structure applies to scripts of moderate to high complexity. Simple scripts (stdin/stdout filters, single-command wrappers) can skip it and stay minimal - a shebang plus a command or pipeline is fine on its own.

- Include a `usage()` or `show_help()` function at the top before all other functions.
- Use `main()` as the entry point and keep top-level code minimal.
- Argument parsing lives in a dedicated `process_arguments()` function called from `main "$@"`.
- For scripts that need the script's directory, use a global `scriptdir` variable.
- **Bash scripts**: Use `BASH_SOURCE[0]` which is more reliable than `$0`:

  ```bash
  scriptdir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
  ```

- **POSIX sh scripts**: Note that `$0` isn't guaranteed to be absolute. For better portability, handle both absolute and relative paths:

  ```bash
  # Portable POSIX approach (avoids readlink -f which isn't available on macOS)
  if [ -z "${0##/*}" ]; then
      # $0 is absolute
      scriptdir=$(cd "$(dirname "$0")" && pwd -P)
  else
      # $0 is relative, try to find it in PATH
      script=$(command -v "${0##*/}") || script="$0"
      scriptdir=$(cd "$(dirname "$script")" && pwd -P)
  fi
  ```

- **Note on `readlink -f`**: While sometimes used for convenience (especially when you know you have a more capable environment), `readlink -f` isn't portable to most macOS systems. The POSIX approach above avoids this dependency, though it has limitations if the script's PATH differs from the caller's PATH.
- For scripts that need to reference the script name in multiple places (beyond just usage/help text), use a global `scriptname` variable:
  - **Bash scripts**: Use `BASH_SOURCE[0]` for consistency:

    ```bash
    scriptname=${BASH_SOURCE[0]##*/}
    ```

  - **POSIX sh scripts**: Use `$0`:

    ```bash
    scriptname=${0##*/}
    ```

## Comments

- Prefer minimal comments. Only add comments when they truly add clarity or necessary context.
- Avoid comments that restate what the code obviously does.
- Use comments to explain the "why" behind unusual code or decisions that can't be derived from context.
- Use simple comments. Avoid decorative comment blocks with `=====` or similar separators.
- For usage/help text, place it in comments at the top of the script and extract it:

  ```bash
  # Usage: script-name [options] args
  #
  # Description of what the script does.
  #
  # Options:
  #     -x VALUE    Script-specific options (list all script-specific options first)
  #     -n          Dry run, don't actually do anything
  #     -v          Increase verbosity, can be specified multiple times
  #     -q          Decrease verbosity, can be specified multiple times
  #     -h          Show this help message
  ```

  The description should appear between the `Usage:` line and the `Options:` line so it is included when the usage is displayed. Extract from `Usage:` through `Options:` and then from `Options:` through the `-h` option.

  **Option ordering:** List script-specific options first, followed by standard options in this order: `-n`, `-v`, `-q`, `-h`.

## Argument Parsing

- Prefer `getopts` for argument parsing (built-in, portable, simple).
- Use `getopt` only when long argument support (`--long-option`) is needed.
- Parse arguments in dedicated `process_arguments()` function. Short scripts that skip `main()` may run a small `getopts` loop at top level instead.
- Place `process_arguments()` immediately after `usage()` or `show_help()` to keep the usage comments and the implementation that uses them close together for easier maintenance.
- Always support `-h` for help, which should call `usage()` or `show_help()` and exit 0.
- Always support `-n` for dry run mode (sets `dry_run=1`).
- Always support `-v` and `-q` as a pair for verbosity control:
  - `-v` increments verbosity (can be specified multiple times)
  - `-q` decrements verbosity (can be specified multiple times)
  - Use a numeric `verbosity` variable, starting at 0
  - Example: `v) verbosity=$((verbosity + 1)) ;;` and `q) verbosity=$((verbosity - 1)) ;;`
- Handle unknown options by showing usage and exiting with error:

  ```bash
  \?)
      echo "Unknown option: -$OPTARG" >&2
      usage >&2
      exit 1
      ;;
  ```

- Extract help text from comments when using `show_help()`:

  ```bash
  show_help() {
      sed -n '/^# Usage:/,/^# *-h /p' "$0" | sed 's/^# *//'
  }
  ```

## Saving and Restoring Arguments (POSIX sh only)

- When a POSIX sh wrapper needs to consume only some arguments but later replay or reorder the remainder, saving and restoring the positional args can help keep the logic linear.
- Use the `saved` string and `eval set -- "$saved"` approach rather than manipulating `$@` directly; bash scripts should prefer arrays instead.

  ```sh
  quote(){
      sed -e "s,','\\\\'',g; 1s,^,',; \$s,\$,',;" <<'EOF'
  $1
  EOF
  }

  save () {
      case "$1" in
          *\'*)
              saved="$saved $(quote "$1")"
              ;;
          *)
              saved="$saved '$1'"
              ;;
      esac
  }

  # Usage pattern
  saved=""
  while [ $# -gt 0 ]; do
      case "$1" in
          --keep)
              shift
              ;;
          *)
              save "$1"
              shift
              ;;
      esac
  done

  eval set -- "$saved"

  ```

- Quote the captured arguments carefully as shown so `eval set --` may restore them faithfully.

## Formatting

- Indent by four spaces. Indent patterns one level inside `case` (`shfmt -ci`).
- Avoid dense one-liners and semicolon chains.
- Keep a pipeline or `&&`/`||` chain on one line when it fits. When it doesn't, break it one stage per line and start each continuation line with the operator (`shfmt -bn`), so the stages line up in one column:

  ```bash
  git ls-files -- '*.sh' \
      | sort \
      | head -n 20

  command -v shfmt >/dev/null \
      || die "shfmt is required"
  ```

- Prefer multi-line `if` statements.
- Use the simplest equivalent syntax (`shfmt -s`): no quotes inside `[[ ]]` where they don't change the meaning, `==` rather than `=` in `[[ ]]`, `-z` rather than `! -n`, no `$` on plain variables or redundant parentheses in arithmetic, and no subshell nested directly inside `$( )`. Write `[[ $name == foo ]]` and `((count > 3))`. Keep quotes on the right side of `==` and `=~`, where removing them turns a literal string into a pattern.
- Redirection operators: no space between operator and target (`>/dev/null`, `2>&1`, `>>file`).
  - Exception: When redirecting stdin with `<`, a space may be used for clarity in complex commands, but no space is also acceptable.

## Variable Practices

- Avoid unnecessary quoting in assignments:
  - `a=true`, `b=`, `c=$(some command)`
- Boolean flags use `1` and `0`, checked with `-eq` / `-ne`.
- Use lowercase with underscores for multi-word variable names: `dry_run`, `verbosity`, `config_file`.
- Prefer shorter variable names unless there's real clarity added by length.
- Avoid camelCase in variable names.
- Only use uppercase in variable names for globals, and even then primarily for exported variables, not global state.
- One variable per line in declarations at the start of each function.
- In Bash, prefer `local var=value` over `local var` followed by `var=value`, except when the value uses command substitution `$()`: `local` would mask the substitution's exit status even with `set -e`.

## Temporary Files and Cleanup

- Don't create temporary files in functions. Dealing with cleanup and signal handlers in functions isn't particularly portable and is often error prone.
- Instead, create a global `tmpdir` with an EXIT signal handler to clean up the entire folder unconditionally:

  ```bash
  tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/myapp.XXXXXX")
  trap 'rm -rf "$tmpdir"' EXIT
  ```

- **Temporary directory selection**: macOS ignores `$TMPDIR` for `mktemp -t` and when no template is given. Use an explicit template rooted at `${TMPDIR:-/tmp}`. Do not use `-t` or `-p` in new scripts. `-p` is valid on current BSD and GNU implementations, but an explicit template makes the selected directory visible and avoids option-specific behavior.
- **Signal handling complexity**: Handling interrupts (INT/TERM) in shell scripts is complex. Anything checking child process exit codes needs to explicitly check for interruption/termination, as the child may catch the signal but the parent might not, or they may receive the handler at different times. While INT/TERM traps have been used before (e.g., `trap 'trap - INT; kill -INT $$ &>/dev/null' INT`), more investigation is necessary to consider best practices. If signal handling becomes a serious issue, that's an indicator it's time to switch to Python instead of shell.
- **Exception for atomic operations**: When downloading or unpacking artifacts to a destination, it's appropriate to create the tmpdir relative to the destination (in the same parent directory) rather than using a global tmpdir. This ensures atomic renames work correctly, as renames across filesystems are not atomic. **Important**: Setting a trap in a function overrides any global trap for that signal. If your script already uses a global EXIT trap, you **must** use a subshell to avoid overriding it:

  ```bash
  # Preferred: If global EXIT trap already exists, use subshell:
  (
      parent="$(dirname -- "$dest_dir")"
      tmpdir="$(mktemp -d "$parent/.myapp.download.XXXXXX")"
      trap 'rm -rf -- "$tmpdir"' EXIT

      # Download/unpack to tmpdir, then atomically rename to final location
  )

  # Alternative: Use cleanup array with single global trap (avoid unless necessary):
  cleanup_dirs=()
  trap 'rm -rf -- "${cleanup_dirs[@]}"' EXIT

  # In functions that need tmpdir:
  parent="$(dirname -- "$dest_dir")"
  tmpdir="$(mktemp -d "$parent/.myapp.download.XXXXXX")"
  cleanup_dirs+=("$tmpdir")

  # If no global EXIT trap exists, function-scoped trap is acceptable:
  parent="$(dirname -- "$dest_dir")"
  tmpdir="$(mktemp -d "$parent/.myapp.download.XXXXXX")"
  trap 'rm -rf -- "$tmpdir"' EXIT
  # ... (but be aware this pattern precludes adding a global trap later)
  ```

- Then create temporary files within `$tmpdir` using simple, descriptive names:

  ```bash
  tempfile="$tmpdir/config"
  ```

### Messaging Functions

- Use `msg_` prefixed functions for output:
  - `msg()` - Basic printf wrapper that outputs to stderr:

    ```bash
    msg() {
        fmt="$1"
        if [ $# -gt 1 ]; then
            shift
        fi
        # shellcheck disable=SC2059
        printf -- "$fmt\n" "$@" >&2
    }
    ```

    The `--` is necessary: without it, a format string that starts with `-` (e.g. `"--- section ---"`) is misinterpreted by `printf` as a flag.
  - `msg_color()` - Bash example with NO_COLOR/COLOR checks:

    ```bash
    msg_color() {
        local color=$1
        shift
        local msg=$1
        shift
        # shellcheck disable=SC2059
        if [ -n "${NO_COLOR:-}" ] || { [ -z "${COLOR:-}" ] && ! [ -t 1 ]; }; then
            printf "${msg}\n" "$@" >&2
            return
        else
            printf "\033[${color}m${msg}\033[0m\n" "$@" >&2
        fi
    }
    ```

  - `msg_blue()`, `msg_green()`, `msg_red()`, `msg_yellow()` - Color variants using `msg_color()`.
  - `msg_verbose()` - Shows when `verbosity > 0`:

    ```bash
    msg_verbose() {
        if [ "${verbosity:-0}" -gt 0 ]; then
            msg_yellow "$@"
        fi
    }
    ```

  - `msg_debug()` - Shows when `verbosity > 1`:

    ```bash
    msg_debug() {
        if [ "${verbosity:-0}" -gt 1 ]; then
            msg "$@"
        fi
    }
    ```

  - `msg_verydebug()` - Shows when `verbosity > 2` (optional, for very verbose output).
  - `die()` - Error message and exit:

    ```bash
    die() {
        msg_red "$@"
        exit 1
    }
    ```

### Command Execution

- Use a `run()` function pattern to enable easily showing executed commands for `-v` or `-vv`:

  ```bash
  run() {
      if [ "${dry_run:-0}" = "1" ] || [ "${verbosity:-0}" -gt 0 ]; then
          printf '❯ %s\n' "$(printcmd "$@")" >&2
      fi
      if [ "${dry_run:-0}" != "1" ]; then
          "$@" || return $?
      fi
  }
  ```

- Use `printcmd` (or equivalent) to format commands for display. This can be a Python helper:

  ```python
  #!/usr/bin/env python3

  import subprocess
  import sys

  print(subprocess.list2cmdline(sys.argv[1:]))
  ```

- For commands that should always run (not subject to dry-run), use `run_always()`. Bash example:

  ```bash
  run_always() {
      local ret=0
      if [ "${verbosity:-0}" -gt 0 ]; then
          printf '❯ %s\n' "$(printcmd "$@")" >&2
      fi
      "$@" || ret=$?
      return $ret
  }
  ```

### Control Practices

- Allow `|| true` only when intentionally masking errors.
- Don't use `test && action` as a pseudo-`if` under `set -e`. When the test is false, the line's status is nonzero. If it's the last line of a function or script, that becomes the function's return value or the script's exit status. A normal outcome, such as a missing config file, then looks like a failure: a caller stops under `set -e`, or an `if` caller takes its failure branch. Use `if` instead. This doesn't apply to plain sequences like `mkdir -p foo && cd foo`, where a failed first command should stop the script.

  ```bash
  # Wrong: when $config is missing, load_settings returns 1 and the caller exits
  load_settings() {
      [[ -f $config ]] && read_config "$config"
  }

  # Right
  load_settings() {
      if [[ -f $config ]]; then
          read_config "$config"
      fi
  }
  ```

- Avoid `A && B || C` as a substitute for `if/else`. The intent is usually "if A succeeds do B, otherwise do C", but `C` runs whenever `B` fails too — not only when `A` fails. Use an explicit `if/else`:

  ```bash
  # Wrong: "Failed" also prints if chmod fails, even though cp succeeded
  cp "$src" "$dst" && chmod 644 "$dst" || echo "Failed"

  # Right
  if cp "$src" "$dst"; then
      chmod 644 "$dst"
  else
      echo "Failed"
  fi
  ```

- When you want cleanup to run if *any* step in a pipeline fails, `A && B && C || cleanup` and `{ A && B && C; } || cleanup` are functionally equivalent — but prefer the grouped form because it makes the intent unambiguous:

  ```bash
  # Both rm invocations behave the same way, but the grouped form is clearer
  cp "$f" "$f.new" && transform "$f.new" && mv "$f.new" "$f" || rm -f "$f.new"
  { cp "$f" "$f.new" && transform "$f.new" && mv "$f.new" "$f"; } || rm -f "$f.new"
  ```

### Function Practices

- In Bash, use `local` for variables that should be scoped to the function.
- POSIX `sh` has no standard `local`. Use a subshell function body when isolating variable assignments or other shell state is appropriate. When state must remain visible to the caller, use function-prefixed names to avoid collisions.

  ```sh
  show_directory_usage() (
      directory=$1
      cd "$directory" || exit
      printf 'Directory: %s\n' "$(pwd -P)"
      du -sk .
  )
  ```

- Avoid trivial wrapper functions around obvious commands.

### File System and State

- Prefer XDG directories for cache/state.
- Avoid stale state across runs.
- Use `.part` files and rename them on success.
- Prune and namespace state to avoid reuse of stale artifacts.

### Tools and Parsing

- Use `jq` for JSON parsing whenever possible.
- If JSON isn't available, fall back to clear `awk`/`grep` parsing.

### Error Handling

- Fail fast with explicit messages and exit codes.
- Branch explicitly on alternatives.
- **Use of `set -e`**: The `set -e` option (used in `set -euo pipefail`) is good to avoid continuing when the script should not. However, be careful with commands that legitimately return non-zero exit codes, especially in pipelines with `pipefail`.
- **Storing exit codes with `set -e`**: If you need to store the exit code of a command for your logic, don't temporarily disable `set -e` with `set +e` - that gets messy fast. If you must temporarily disable it due to a complex case, do it in a subshell rather than in the parent and then re-enabling `set -e` when done. For simpler cases, use this common pattern:

  ```bash
  ret=0
  some_command || ret=$?
  # ... do something with $ret ...
  ```

  Always use `ret` as the variable name when storing exit/return codes, in this pattern or otherwise. This pattern also works well with multiple commands when you want to see if any of a series of commands failed, or when you want to continue but store a non-zero exit code for exiting later (such as a `-k` argument to continue as much as possible).
- **Common pitfall with `grep` in pipelines**: When using `grep` in a pipeline, it returns a non-zero exit code when nothing is found, which will cause the script to exit immediately with `set -e` and `pipefail`. For example:

  ```bash
  # This will exit immediately if 'something' isn't found:
  check_for_error=$(some command | grep something)
  ```

  To handle this, either:
  - Use `|| true` to mask the expected non-zero exit: `check_for_error=$(some command | grep something || true)`
  - Restructure to check the exit code explicitly before using the result
  - In bash scripts with `pipefail`, redirect to `/dev/null` instead of using `-q` (see critical warning below)
- **CRITICAL: Never use `grep -q` in pipelines with `pipefail`**: When `pipefail` is set (as in `set -euo pipefail` for bash scripts), using `grep -q` in a pipeline can cause the pipeline to fail even when grep successfully matches. This happens because `grep -q` exits immediately on the first match as a performance optimization, which sends `SIGPIPE` to the upstream process. This causes the upstream process to fail, which triggers `pipefail` to make the whole pipeline fail.

  ```bash
  # BAD - Can fail even when grep matches:
  if some_command | grep -q "pattern"; then
      echo "Found it"
  fi

  # GOOD - Use redirection to /dev/null instead:
  if some_command | grep "pattern" >/dev/null; then
      echo "Found it"
  fi
  ```

  **Exception cases where `grep -q` is safe**:
  - `echo "text" | grep -q "pattern"` is fine because echo only outputs one line, so early exit doesn't matter
  - POSIX sh scripts with `set -eu` (without `pipefail`) don't have this issue

### Miscellaneous

- For executable scripts, avoid `.sh` suffixes and prefer dashes instead of underscores in filenames. Sourced libraries may retain names such as `common.sh`.
- Check scripts with the `shellcheck` tool to identify common issues.
- Format with `shfmt -i 4 -ci -bn -s`, the settings `check-shell-style` uses.
- **When complexity grows too far**: If a shell script is becoming overly complex, difficult to maintain, or requiring workarounds for shell limitations (such as complex signal handling, intricate data structures, or sophisticated error recovery), it's time to switch to Python instead of shell.
