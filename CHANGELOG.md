# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] — Unreleased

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
- **Offline eval benchmark (`evals/`).** Eight self-contained failing projects are copied into a
  temp directory, diagnosed through the real agent loop and scored on the fix and on the safety
  guarantees. `--mock` needs no API key or network; `--live` compares real models on the same
  fixtures.
- **Release workflow.** `.github/workflows/release.yml` runs the full check chain on `v*` tags and
  publishes to npm when `NPM_TOKEN` is configured. See [docs/releasing.md](./docs/releasing.md).

### Changed

- The `↳` tool trace now covers `search_text` (`已搜索 "…" (path)`).
- The README covers the privacy model, the verify loop, run statistics and the eval suite.

### Security

- Terminal output and tool results are redacted before they leave the machine; the caller's local
  `commandResult` is never mutated, so what is printed in the terminal is unchanged.
- The sensitive-file check also covers Windows drive prefixes, NTFS alternate data streams and 8.3
  short names, and is re-applied to the symlink-resolved path.
- The agent's prompt forbids trying to reverse redaction placeholders or to read a refused file by
  splitting strings, encoding, or renaming the path.

### Tests

- Unit tests grew from 98 to 281, adding coverage for the redactor, `search_text`, sensitive file
  refusal, the stats footer and the `--allow-sensitive` flag.
- `tests/evals.test.ts` validates the case definitions and runs the full mock eval suite.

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
