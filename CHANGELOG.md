# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-19

### Added

- **Outbound secret redaction.** Everything sent to the model — the failed command, the terminal
  log and every tool result — is passed through `redactSecrets` first. It masks PEM private keys,
  OpenAI / GitHub / AWS API tokens, `Authorization: Bearer …` values, passwords embedded in URLs
  and assignments to secret-looking keys.
- **Sensitive file protection.** `read_file` and `search_text` refuse `.env`, `.env.*`, private
  keys, certificate stores and credential files by default. Env templates such as `.env.example`,
  `.env.sample`, `.env.template` and `.env.dist` stay readable. `--allow-sensitive` opts in
  explicitly; content read this way is still redacted.
- **`search_text` tool.** A read-only recursive project search (literal, case-insensitive by
  default; JavaScript regex with `is_regex: true`) that the agent uses to locate an error code or
  symbol before reading the file.
- **`--allow-sensitive` CLI flag.** Consumed by errpilot and never forwarded to the wrapped command.
- **Verify loop.** After a fix command succeeds, `ep` offers to re-run the original command. A
  failed verification can be followed by at most one more re-diagnosis.
- **Run statistics footer.** Every diagnosis ends with `N 步 · N tokens · Ns`, plus a redaction
  count when something was masked.
- **Shell hook (`ep hook <shell>`).** PowerShell (`pwsh` / `powershell`), Bash and Zsh hook
  initializers with idempotent load guards. A successful command only removes the current session's
  failure file inside the shell (no `node` / `ep` startup); a failed command is Base64-encoded and
  recorded silently through the internal `ep __record` command. Each terminal gets an isolated
  session (`pwsh-$PID`, `bash-$$`, `zsh-$$`) under `~/.errpilot/sessions/`, with existing prompts,
  `PROMPT_COMMAND` and `preexec` / `precmd` hooks preserved. See
  [docs/shell-hook.md](./docs/shell-hook.md).
- **`ep fix [--allow-sensitive] [--yes]`.** Recalls the latest failed command for the current
  terminal (falling back to the most recent session record within 30 minutes), displays the
  original exit code and locally assessed risk, confirms before re-running (high-risk defaults to
  No; non-TTY requires `--yes`), and enters the normal diagnosis, run-stats, fix execution and
  verification loop. A reproduction that now succeeds clears the record and exits `0`.
- **Shell hook guide.** `docs/shell-hook.md` documents one-line setup, zero-overhead success,
  per-terminal session isolation and Oh My Posh / Starship prompt compatibility.
- **Offline eval benchmark (`evals/`).** Eight self-contained failing projects are copied into a
  temp directory, diagnosed through the real agent loop and scored on the fix and on the safety
  guarantees. `--mock` needs no API key or network; `--live` compares real models on the same
  fixtures. Run them with `npm run eval:mock` or `npm run eval:live -- --model <model>`.
- **Release workflow.** `.github/workflows/release.yml` runs the full check chain on `v*` tags and
  publishes to npm when `NPM_TOKEN` is configured. See [docs/releasing.md](./docs/releasing.md).

### Changed

- The `↳` tool trace now covers `search_text` (`已搜索 "…" (path)`).
- The agent system prompt prioritizes `propose_command` for one-line safe fixes, limits plain-text
  replies to cases that cannot be fixed by a single safe command, and tells the model not to append
  `&& <original command>` or `cd /d <cwd>` (errpilot already offers the verify loop in the current
  working directory).
- The README covers the privacy model, the verify loop, run statistics, the shell hook / `ep fix`
  workflow and the eval suite.

### Security

- Terminal output and tool results are redacted before they leave the machine; the caller's local
  `commandResult` is never mutated, so what is printed in the terminal is unchanged.
- The sensitive-file check also covers Windows drive prefixes, NTFS alternate data streams and 8.3
  short names, and is re-applied to the symlink-resolved path.
- The agent's prompt forbids trying to reverse redaction placeholders or to read a refused file by
  splitting strings, encoding, or renaming the path.
- Shell hook commands are transferred as Base64 and session ids are sanitized to `[A-Za-z0-9_-]`
  before becoming filenames, preventing quoting injection and path traversal.

### Tests

- Unit tests grew from 98 to 326 across 39 test suites, adding coverage for the redactor,
  `search_text`, sensitive-file refusal, the stats footer, `--allow-sensitive`, the shell hook
  history store, hook generators, `ep hook` / `ep fix` and the eval suite.
- `tests/evals.test.ts` is included in `npm test` and validates the case definitions and runs the
  full mock eval suite.

## [0.1.0] — 2026-12-18

### Added

- `ep <cmd>` wrap mode: streams the command's output, and only starts the agent when it fails.
- `ep init` interactive configuration wizard, backed by `~/.errpilot/config.json` and the
  `ERRPILOT_*` environment variables.
- Pipe mode (`cat error.log | ep`) for diagnosing an existing log.
- ReAct agent loop with the read-only `read_file` and `list_dir` tools, confined to the project
  root.
- `propose_command` as the single structured fix proposal; nothing is executed without the user's
  confirmation.
- Local risk sandbox (`LOW` / `MEDIUM` / `HIGH`) with a blacklist of destructive patterns. The
  model's declared level and the local assessment are combined conservatively, `HIGH` defaults to
  Cancel, and non-TTY sessions never run anything.
- Plain-text diagnosis when no one-line fix exists.
- One execution shell, reported and used consistently (`cmd.exe` on Windows, `$SHELL` on Unix).
- Bilingual README (English / Simplified Chinese), MIT license, GitHub Actions CI on Windows and
  Linux.
