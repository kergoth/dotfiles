# Authoring a personal `.envrc`

These examples use helpers defined in `~/.config/direnv/direnvrc`. You can
use them in a personal `.envrc` even in a shared or work repository. Keep
that file untracked, and don't add these helpers to any `.envrc` that's
tracked or intended to be committed.

## Inherit the environment

Start with `source_up_if_allowed`. It loads the nearest ancestor `.envrc`
only if that file has its own direnv approval. Plain `source_up` and
`source_env` don't check that approval.

For projects under `$HOME`, let the ancestor chain load the home `.envrc`:

```bash
source_up_if_allowed

strict_env
```

For projects outside `$HOME`, the home directory isn't an ancestor. Load
its `.envrc` explicitly after the ancestor search:

```bash
source_up_if_allowed
source_env_if_allowed "$HOME/.envrc"

strict_env
```

Both helpers skip missing `.envrc` files and refuse to load unapproved ones.

`strict_env` enables Bash's `errexit`, `nounset`, and `pipefail` options so
project setup doesn't silently continue after a failed command, an unset
variable reference, or a failure earlier in a pipeline. Put it after
inheritance and before project setup.

## Add project setup

Before loading a Nix shell from `shell.nix` or `default.nix`, add this after
`strict_env`:

```bash
require_allowed_if_exists shell.nix default.nix
```

`require_allowed_if_exists` requires approval for each listed file that
exists. Changing an approved file requires approval again. Missing files
are allowed, but the helper watches for them so they require approval when
created. List optional setup files in one call so `direnv allow` can
approve them together. On direnv older than 2.38, the helper only
watches files. It doesn't check transitive Nix imports.

Review the `.envrc` and the files it evaluates before approving it. Agents
should leave `direnv allow` to the user.
