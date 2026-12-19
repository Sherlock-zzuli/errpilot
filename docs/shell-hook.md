# Shell hook setup

Install one line in your shell profile so errpilot silently remembers the last failed command. Then run `ep fix` in the same terminal to recall it, re-run it, and enter the normal debugging flow.

## One-line setup

### PowerShell 7 (`pwsh`) / Windows PowerShell (`powershell`)

Add this line to your profile (open it with `notepad $PROFILE`, or `New-Item -Path $PROFILE -Type File -Force` first):

```powershell
Invoke-Expression (& ep hook pwsh)
```

`ep hook powershell` generates the same PowerShell script. Reload the profile with:

```powershell
. $PROFILE
```

### Bash

Add this line to `~/.bashrc`:

```bash
eval "$(ep hook bash)"
```

Then reload it with `source ~/.bashrc`.

### Zsh

Add this line to `~/.zshrc`:

```zsh
eval "$(ep hook zsh)"
```

Then reload it with `source ~/.zshrc`.

`ep hook <shell>` prints only the script to stdout (no banner or extra text), so it can be piped or evaluated directly. Unsupported shells exit with code `1` and print the supported list (`pwsh`, `powershell`, `bash`, `zsh`) to stderr.

## How it works

- **Zero overhead on success.** When a command exits with code `0`, the hook only removes the current session's failure file inside the shell (`Remove-Item` / `rm -f`). It never starts `node` or `ep`, so the prompt stays fast.
- **Record only on failure.** On a non-zero exit (or a failed PowerShell statement), the hook invokes `ep __record` with the command encoded as Base64 (`--cmd-b64`). Base64 avoids all quoting, whitespace and escaping issues with PowerShell, Bash, Zsh and Windows paths. All output is redirected so your prompt is never polluted.
- **Command history is read from the shell itself.** PowerShell uses `Get-History -Count 1`; Bash uses `fc -ln -1`; Zsh records the command in `preexec` before it runs.
- **Idempotent.** Each script has a load guard, so sourcing it more than once does not wrap the prompt or prepend `PROMPT_COMMAND` twice.

## Multiple terminals are isolated

Each terminal gets its own session id:

| Shell | `ERRPILOT_SESSION_ID` | Session file |
| --- | --- | --- |
| PowerShell | `pwsh-$PID` | `~/.errpilot/sessions/session-pwsh-$PID.json` |
| Bash | `bash-$$` | `~/.errpilot/sessions/session-bash-$$.json` |
| Zsh | `zsh-$$` | `~/.errpilot/sessions/session-zsh-$$.json` |

`ERRPILOT_SESSION_FILE` is exported with the full path so the success path can delete the file directly. Failures in one terminal tab do not overwrite failures in another. `ep fix` reads the current session first and, if it has no record, falls back to the most recently modified record from the last 30 minutes.

Environment overrides:

- `ERRPILOT_HISTORY_DIR` — change the session directory (default `~/.errpilot/sessions`). Useful for tests or shared sandboxes.
- `ERRPILOT_SESSION_ID` — set by the hook for each terminal; an explicit value is sanitized to `[A-Za-z0-9_-]` before it is used as a filename.

Session files older than 24 hours are pruned when a new failure is recorded. Commands starting with `ep` / `errpilot` (including `.cmd` / `.exe`) are never recorded, which prevents recursion.

## Prompt compatibility

- **PowerShell:** the hook saves the existing `$function:prompt` before defining its wrapper and calls the saved prompt at the end. This keeps custom prompts such as **Oh My Posh**, **Starship**, or a hand-written prompt function working. `$LASTEXITCODE` is captured first and restored afterwards, and the saved prompt still sees the original `$?` status.
- **Bash:** the handler is prepended to your existing `PROMPT_COMMAND` (`__errpilot_prompt_command; <your original value>`), and it returns the original `$?` so later `PROMPT_COMMAND` entries see the same status.
- **Zsh:** hooks are registered with `autoload -Uz add-zsh-hook`, which appends to `preexec` / `precmd` without replacing your existing hook functions.

## Using `ep fix`

After a command fails in a hooked terminal:

```bash
ep fix
```

`ep fix` shows the recalled command, its original exit code and the locally assessed risk level. If the recorded working directory differs from the current one, it tells you which directory will be used (the original directory when it still exists, otherwise the current directory).

- In an interactive terminal it asks before re-running the command; high-risk commands default to **No**. `Ctrl+C` cancels and exits with code `0`.
- In a non-interactive terminal (or CI) it refuses to run without confirmation and exits `1`; pass `--yes` to confirm explicitly:

```bash
ep fix --yes
ep fix --allow-sensitive
```

If the command now succeeds, `ep fix` reports that no fix is needed, clears the recorded failure and exits `0`. If it still fails, errpilot proceeds through the normal diagnosis, run-stats footer, fix execution and verification flow. `--allow-sensitive` is passed through to the agent.
