# Authoring Chezmoi Configuration

This guide records the intent behind repository-specific template data and
source patterns. `chezmoi data` is authoritative for values resolved on the
current machine. It cannot explain why a flag exists or what behavior it
should control.

## Edit Source, Not Rendered Files

Edit files in this repository, not rendered targets under `$HOME`. Chezmoi
will overwrite direct target edits on the next apply.

These commands inspect source and rendered output before the live home
directory is changed:

```console
# Resolve a managed target to its repository source.
chezmoi source-path ~/.config/zsh/.zshrc

# Render a managed target without applying it.
chezmoi cat --source-path ~/.config/zsh/.zshrc

# Render a source template directly.
scripts/chezmoi-execute-template home/dot_config/zsh/dot_zprofile.tmpl

# Review all changes that chezmoi would apply.
chezmoi diff
```

`chezmoi apply` changes the live home directory and may run setup scripts. Use
it when the rendered change is ready to become active on the current machine.

## Choosing File Ownership

Choose the source form based on who writes the destination and what must
survive an apply:

1. **Configuration only:** use an ordinary managed file or template. Do not
   use `modify_` merely to preserve unspecified preferences. Prefer
   `settings/<tool>/` for managed configuration consumed by rendering or merge
   logic, keeping configuration values separate from that logic.
2. **Mixed configuration and state:** use a `chezmoi:modify-template` source
   that loads managed values from `settings/<tool>/` and merges them with the
   live destination. Use the shared `mergeWithPersistedPaths` helper rather
   than embedding managed values or reimplementing merging in the modifier.
   Docker's `config.json`, for example, combines credential-store preferences
   with authentication and selected-context state.
3. **Round-trip preservation exception:** use an executable `modify_` script
   only when parsing and serializing through chezmoi's JSON or YAML template
   functions would lose required content or conflict with the tool's own
   writes. Examples include preserving comments or avoiding recurring layout
   drift after a tool rewrites its configuration. This exception can apply
   even when the destination contains configuration only.

The executable exception permits inline managed values when needed for
selective text patching. It is not the default for structured configuration.
Colima's modifier patches individual values because Colima regenerates its
YAML layout and comments on startup; reserializing the whole document creates
recurring drift. Document the preservation constraint in each such modifier.

For mixed files, keep state and credentials out of `settings/`. Identify which
values are managed, which live-only values survive, and whether any list or
nested field needs special merge behavior. Prefer the helper's default overlay
mode for partial management: managed values win and live-only keys remain.
Use explicit persisted paths only when live values must override managed ones.

Verify empty-input creation, managed-value precedence, live-state preservation,
and idempotence. Executable modifiers also need checks that comments and
unmanaged text survive unchanged. See [Testing and Verification](testing.md).

## Data and Template Variables

`.chezmoi.toml.tmpl` computes machine-specific state and publishes it under
`[data]`. Templates read those values as `.name`, for example `.headless`.
Some values come from platform detection, known-host defaults, prompts, prior
chezmoi data, or `DOTFILES_*` environment overrides.

### Feature Flag Initialization

Defaults, saved-value restoration, and override precedence vary by flag.

`promptBoolOnce` reuses a saved answer when the prompt block runs. To preserve
a choice when known-host, forced, or noninteractive initialization skips that
block, restore prior data explicitly. Check for nil rather than truthiness so
a saved false value survives.

Compute derived flags after the prompts and overrides that determine their
inputs. Place an environment override after prompts when it must take
precedence over interactive answers.

### Initialization Environment Variables

Boolean `DOTFILES_*` overrides recognize `1`, `true`, `yes`, and `on`
(case-insensitive) as true and other nonempty values as false. Unset or empty
variables leave the current value unchanged.

The initialization template supports these overrides:

| Environment variable | Flag | Timing or special behavior |
| --- | --- | --- |
| `DOTFILES_EPHEMERAL` | `.ephemeral` | Before host defaults and again before prompts. Saved or new prompt answers can take precedence. |
| `DOTFILES_HEADLESS` | `.headless` | Before host defaults and again before prompts. Saved or new prompt answers can take precedence. |
| `DOTFILES_SKIP_GPG_SECRET_IMPORT` | `.skip_gpg_secret_import` | Before prompts; this flag has no prompt. |
| `DOTFILES_HAS_INIT` | `.has_init` | Replaces automatic init detection. |
| `DOTFILES_AI_AGENTS` | `.ai_agents` | After prompts. |
| `DOTFILES_PERSONAL` | `.personal` | After prompts. True clears `.work`. |
| `DOTFILES_WORK` | `.work` | After the personal override. True clears `.personal`. |
| `DOTFILES_SECRETS` | `.secrets` | Replaces role-based secret eligibility after prompts and role overrides. |

### Platform Detection

| Variable | Intent |
| --- | --- |
| `.osid` | Distinguish the OS and, on Linux, the distribution. Values include `darwin`, `freebsd`, `windows`, and `linux-<id>`. |
| `.hostname` | Select known-host defaults and host-specific data. |
| `.wsl2` | Gate behavior that differs inside Windows Subsystem for Linux. |
| `.steamdeck` | Select SteamOS and handheld-specific setup. |
| `.devpod` | Identify a DevPod development container and avoid host-oriented setup. |
| `.has_init` | Report whether service-management commands can be used. |
| `.systemd_user_services` | Enable persistent systemd user units only where systemd, Nix, and a non-ephemeral Linux host are all available. |

macOS also publishes `.macos_major_version`, `.macos_version`,
`.macos_split_user`, and `.macos_admin_user`. These select version-gated
settings and the optional split administrator account. Steam Deck systems add
emulator choices and paths only when applicable.

### Machine Roles and Capabilities

| Variable | Intent |
| --- | --- |
| `.ephemeral` | Mark short-lived VMs, containers, cloud hosts, and sandboxes where persistent jobs or large long-lived setup is inappropriate. |
| `.headless` | Mark machines without a display or local input so GUI setup can be skipped. This is independent of `.ephemeral`. |
| `.personal` | Select personal configuration and permit personal secret access when other safety conditions allow it. |
| `.work` | Select work configuration and the work identity. It is mutually exclusive with `.personal` when explicitly overridden. |
| `.secrets` | Report that the machine may decrypt its selected secret set. By default this requires a personal or work role on a persistent, non-Steam-Deck host. |
| `.user_setup` | Distinguish full user setup from dotfiles-only rendering. Package installation should be gated by this flag. |
| `.use_nix` | Select Nix and Home Manager where the platform supports them. |
| `.container_runtime` | Request installation and configuration of a container runtime. |
| `.container_runtime_crossarch` | Request cross-architecture container support in addition to the base runtime. |

`.skip_gpg` and `.skip_gpg_secret_import` suppress GPG work in environments
where an agent socket already exists or a test explicitly disables secret-key
import.

### Software Use Case Flags

| Variable | Intent |
| --- | --- |
| `.coding` | Install development tools beyond basic shell scripting support. |
| `.ai_agents` | Enable agent tools, shared content, and editor agent integrations independently of coding and inline completion. Defaults to true, including when saved config lacks the key. |
| `.gaming` | Install game clients and gaming configuration. |
| `.video` | Install local video playback software. |
| `.music` | Install music playback software. |
| `.music_library` | Install tools for managing a music collection. |
| `.ebook_library` | Install tools for managing an ebook collection. |
| `.gaming_device_library` | Install tools for managing handheld and other gaming-device libraries. |
| `.retro_computing` | Install retro-computing emulators and related tools. |

Disabling agents skips installation, updates, configuration, shared skills and
instructions, and agent external downloads. It leaves existing applications
and configuration in place. Editor completion remains independent.

Combine role, capability, and software use case flags narrowly. For example, a
GUI development tool may require `.coding`, a non-headless host, and a supported
installation method. The [software contribution guide](contributing-software.md)
contains installation-specific examples.

## Run Script Naming and Timing

Chezmoi interprets run-script names:

| Name component | Meaning |
| --- | --- |
| `run_` | Run whenever the script is included in an apply. |
| `run_once_` | Run once for a given script identity. |
| `run_onchange_` | Run when the rendered script content changes. |
| `before_` | Run before managed files are applied. |
| `after_` | Run after managed files are applied. |
| `NN_` | Order scripts numerically within a phase. |

The repository uses names such as
`run_onchange_before_25_install-tools.tmpl` and
`run_onchange_after_10_install-apps.tmpl`. CLI tools normally install in a
`before_` script because templates may detect them while rendering dependent
configuration. GUI applications normally install in an `after_` script
because they do not affect rendered dotfiles and can take longer to install.

Use existing numeric phases before creating another:

| Prefix | Existing purpose |
| --- | --- |
| `00_` | Bootstrap or migration |
| `05_` to `12_` | Credentials and early prerequisites |
| `20_` to `25_` | Package managers and tools |
| `30_` to `35_` | Configuration |
| `40_` | Updates and linked external content |
| `50_` | Final agent, shell, and SSH configuration |

## Shared Template and Script Helpers

Maintained shell scripts should source `scripts/common.sh`. PowerShell scripts
should use `scripts/common.ps1`. Inspect those files before adding a helper so
the implementation does not acquire a second copy of existing package,
logging, privilege, or platform behavior.

Three chezmoi templates locate tools using path lists from `paths.yml`, not
the invoking shell's `$PATH`:

- `find-tool` locates one executable.
- `availableTools` returns paths for several executable names.
- `packagesForMissingTools` maps missing commands to caller-provided install
  specifications.

All accept `home_paths` and `system_paths` booleans, both true by default.
Disable one when installation scope matters, such as checking only system
paths before a system package operation.

For one tool:

```go-template
{{- $tool := includeTemplate "find-tool" (dict "root" . "tool" "toolname") -}}
{{- if not $tool }}
# Install toolname.
{{- end }}
```

For a package set:

```go-template
{{- $packages := dict "cmd1" "pkg1" "cmd2" "pkg2" -}}
{{- $missing := includeTemplate "packagesForMissingTools" (dict "root" . "packages" $packages) | fromJson -}}
```

Use individual `find-tool` calls for one to three commands. Use
`packagesForMissingTools` when a package installer handles a larger set.

## Secrets

The README describes age encryption and identity bootstrap. Non-managed
encrypted fragments can be included and decrypted inside a template.

Use the repository's encrypted-file editor rather than decrypting secrets into
an untracked plaintext file.

### Private file externals

Include an encrypted TOML fragment in `.chezmoiexternal.toml.tmpl` to add
private files. This keeps destination paths out of the public source tree.

```gotmpl
{{- if and .secrets (not .ephemeral) -}}
{{-   joinPath .chezmoi.sourceDir ".chezmoitemplates/external/private-files.toml.age" | include | decrypt -}}
{{- end -}}
```

Store the encrypted fragment under `home/.chezmoitemplates/external/`. The
fragment is standard chezmoi externals TOML:

```toml
[".cursor/cli-config.json"]
    type = "file"
    url = "file:///Users/kergoth/.dotfiles.local/.cursor/cli-config.json"
```

chezmoi copies each listed file to its destination.

`agent-content-work.toml.age` uses this pattern for work-only external
content. Add the gate shown above to keep `chezmoi diff` clean on machines
where the private files do not apply.

## Runtime Directories

Git cannot track an empty directory. To have chezmoi create one, add a `.keep`
file under its `home/` source path.

When a managed directory will contain caches, state, or other tool-generated
files, whitelist the directory in `.chezmoiignore.tmpl` and ignore its
contents. This lets chezmoi create the directory without trying to own runtime
files. `.local/state/zsh` and `.local/share/wget` are examples.

A directory that belongs to chezmoi should be represented in the source tree,
rather than created separately by a run script.

## Removing Managed Files

`.chezmoiremove.tmpl` prompts interactively. Reserve it for one-time removal of
obsolete managed files that will not reappear.

For generated state or paths that another tool may recreate, use
noninteractive cleanup in an appropriate migration script. Existing XDG path
cleanup lives in `run_onchange_after_00_migrate-xdg-paths`.

## Troubleshooting

Inspect the current resolved data and its source:

```console
chezmoi data
```

Render a failing template directly to expose syntax or missing-data errors:

```console
scripts/chezmoi-execute-template home/.chezmoiscripts/linux/run_onchange_after_10_install-apps.tmpl
```

Linux-specific data such as `osRelease.versionCodename` and
`osRelease.versionID` is only populated on Linux hosts; on macOS the
`osRelease` map is empty, so rendering a Linux setup template fails with
`map has no entry for key ...`. Supply the fields a target host would provide
with `--override-data-file`, which deep-merges over the resolved data:

```console
cat > os-release.yaml <<'EOF'
chezmoi:
  osRelease:
    versionCodename: bookworm
EOF
tail -n +2 scripts/setup-system-debian.tmpl \
    | chezmoi execute-template --override-data-file os-release.yaml
```

Only the specified keys are overridden; the host's own values (for example
`.chezmoi.arch`) remain in effect. The `tail -n +2` mirrors
`scripts/chezmoi-exec`, which strips the `chezmoi-exec` shebang before
rendering.

For managed targets, prefer chezmoi's renderer:

```console
chezmoi cat --source-path ~/.config/zsh/.zshrc
```

To debug an eligible script without applying all managed state, render it and
pipe the result to the relevant interpreter with tracing. Check
`chezmoi status` first when a `run_once_` or `run_onchange_` script did not run.
Chezmoi may consider its state current.

## Related Documentation

- [Repository Architecture](repository-architecture.md)
- [Adding Software](contributing-software.md)
- [README day-to-day usage](../README.md#day-to-day-usage)
