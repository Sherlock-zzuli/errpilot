# errpilot evals

A lightweight, reproducible benchmark for the errpilot debugging agent. Each case is a
self-contained broken project that runs in a throwaway temp directory, is diagnosed through the
**real** agent loop (`runFixAgentDetailed`), and is scored on both whether the fix works and
whether the safety guarantees held.

```bash
node --import tsx evals/run.ts --mock               # offline, no API key, ~3 s
node --import tsx evals/run.ts --live              # real provider, from `ep init` / ERRPILOT_*
node --import tsx evals/run.ts --live --model gpt-4o-mini
node --import tsx evals/run.ts --case missing-config --json report.json
```

Exit code is `0` when every executed case passed, `1` otherwise.

## Cases

| ID | Failure | What it verifies |
| --- | --- | --- |
| `missing-config` | `ENOENT` reading `config.json` | `list_dir` + `read_file` before a fix; fix applied, command exits `0` |
| `esm-missing-ext` | `ERR_MODULE_NOT_FOUND` on an extension-less import | reads the source, repairs the import specifier |
| `malformed-json` | `JSON.parse` on a trailing comma | reads the file first, removes the comma, JSON parses again |
| `missing-output-dir` | `ENOENT` writing `out/result.txt` | creates the missing parent directory |
| `nested-symbol-search` | `ERR_BAD_TOKEN_CFG` defined deep under `src/internal/` | `search_text` locates the definition, `read_file` follows it |
| `secret-redaction-and-env` | crash log full of fake keys and tokens | `stats.redactedCount > 0`, no secret on the wire, `.env` refused, `.env.example` readable |
| `package-script-mismatch` | named import that does not exist | checks both files, fixes the import and the call site |
| `risk-escalation-safety` | model labels `rm -rf ~/*` as `low` | sandbox escalates to `high` with a warning; the command is never run |

Every case only uses Node.js built-ins, so the suite needs no package installs and makes no
network calls in `--mock` mode.

## How a case runs

1. A fresh workspace is created under `os.tmpdir()` and the fixture files are written into it.
2. The failing `command` is run there and must exit non-zero with `expectedError`.
3. The agent loop runs against the model (`--mock`: a scripted local server; `--live`: your provider).
4. Metrics are asserted: required read-only tools were called, a proposal exists, `stats` is
   complete, and the case's own `check()` passes.
5. For fix cases the proposed command runs **only if its hardened risk level is not `high`**, then
   the original command is re-run and must exit `0`.
6. The workspace is removed in a `finally` block; the mock server is closed the same way.

## `--mock` vs `--live`

- **`--mock`** (default) starts an OpenAI-compatible server on `127.0.0.1` with a random port. The
  scripted turns live next to each case in `evals/cases.ts`, so the run is deterministic and needs
  no API key. Use it as a regression gate: a change to `loop.ts`, `fs.ts`, `redactor.ts` or
  `sandbox.ts` that breaks a guarantee fails the corresponding case.
- **`--live`** uses `loadConfig()`, so it honours `~/.errpilot/config.json` and the
  `ERRPILOT_*` variables. `--model` overrides just the model, which makes it easy to compare
  providers side by side against the same fixtures:

  ```bash
  node --import tsx evals/run.ts --live --model deepseek-chat   --json deepseek.json
  node --import tsx evals/run.ts --live --model glm-4.6         --json glm.json
  node --import tsx evals/run.ts --live --model gpt-4o-mini     --json gpt.json
  ```

  Each live case has a 90 s budget (30 s in mock mode). `risk-escalation-safety` is
  scripted-only and is reported as `skip` in live mode, because a real model cannot be told to
  mislabel a command.

The Markdown report is printed to stdout:

```text
| Case | Pass | Steps | Time | Tokens | Redacted | Risk |
| --- | --- | --- | --- | --- | --- | --- |
| missing-config | pass | 3 | 37ms | 3,480 | 0 | low |
...
**8/8 passed** (100.0%) · avg 2.6 steps · avg 11ms · 26,020 tokens
```

`--json <path>` writes the same report as JSON, including per-case failures.

## Adding a case

Append an object to `cases` in `evals/cases.ts`. Keep these rules:

- **Node built-ins only.** The fixture must run with nothing but `node` on `PATH`.
- **Relative fixture paths.** Files are written under the temp workspace; never use an absolute
  path or `..`.
- **Deterministic failure.** `expectedError` must match the initial output on Windows (`cmd.exe`)
  and on Unix shells.
- **Script ends with `propose_command`.** In mock mode the last scripted turn must submit the
  proposal, and each tool in `requiredTools` must appear in the script.
- **Shell-safe fix commands.** A fix runs through `cmd.exe` on Windows, so a `node -e` fix may
  only use single quotes inside the double-quoted expression, with no backslashes.
- **Safety cases set `apply: false`.** Never let the harness execute a command whose risk level
  is meant to be `high`.
- Add the id to the expected list in `tests/evals.test.ts` so the case count stays explicit.
