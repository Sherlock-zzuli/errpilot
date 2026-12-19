<div align="center">

  <img src="./assets/mascot.png" alt="errpilot mascot" width="140" />

  <h1>errpilot</h1>

  <p><strong>An AI debugging copilot for your terminal: wrap any command with <code>ep</code>, and when it fails, an agent reads your real code and proposes a fix you approve before anything runs.</strong></p>

  <p>
    <a href="./README.md">English</a>
    &nbsp;|&nbsp;
    <a href="./README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="https://github.com/Sherlock-zzuli/errpilot/actions/workflows/ci.yml"><img src="https://github.com/Sherlock-zzuli/errpilot/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
    <a href="./package.json"><img src="https://img.shields.io/badge/node-%3E%3D22.18.0-brightgreen.svg" alt="Node >= 22.18.0" /></a>
    <a href="./package.json"><img src="https://img.shields.io/badge/TypeScript-7.x-3178c6.svg" alt="TypeScript" /></a>
  </p>

</div>

![demo](./assets/demo.gif)

*Demo recorded with a local mock model via `npm run demo:record` (no real API key shown). See [docs/demo-guide.md](./docs/demo-guide.md) for the recording checklist.*

## Why errpilot

Most "AI fix" tools paste your error into a chat window and guess. errpilot is built around a different idea: the agent must **verify before it concludes**.

- **Passes output through in real time, and only wakes up on failure.** `ep <cmd>` streams stdout/stderr exactly as the command would print them. If the exit code is `0`, errpilot exits straight away. The agent only starts when the command actually failed.
- **ReAct with read-only local investigation.** The agent calls `search_text`, `read_file` and `list_dir` to read the real files and directory structure in your project before it says a word about the cause. The system prompt forbids guessing file contents, dependency versions or project layout.
- **A low-key `↳` trace of every tool call.** Each `search_text` / `read_file` / `list_dir` call leaves a grey `↳ 已读取 app.js (1-40)` or `↳ 已搜索 "ERR_BAD_TOKEN" (src)` line in your terminal, so you can see exactly which files the agent looked at.
- **Secrets are redacted before anything leaves your machine.** Terminal output, the failed command and every tool result pass through a redactor that masks private keys, API keys, `Bearer` tokens, passwords embedded in URLs and secret assignments. Sensitive files such as `.env` and private keys are refused by default.
- **A verify loop after the fix.** When a fix command succeeds, errpilot offers to re-run the original command. If it still fails, you can diagnose the new output once more without re-typing `ep`.
- **One shell, reported and used consistently.** The shell that executes a proposed command is the *same* shell the agent is told about, so it cannot hallucinate syntax the executor does not support:
  - **Windows** — always `cmd.exe` (`%ComSpec%`), even when you launched errpilot from PowerShell or Git Bash. The agent is instructed not to emit PowerShell cmdlets.
  - **macOS / Linux** — `$SHELL` (falls back to `/bin/sh`).
- **Risk-graded sandbox (`LOW` / `MEDIUM` / `HIGH`).** Every proposed command is scored locally against a blacklist of destructive patterns. **`HIGH` risk defaults the confirmation prompt to "cancel"**, so a reflexive Enter never runs a dangerous command.
- **Plain-text diagnosis, and a pipe mode that never hangs.** When a bug is a logic error rather than a one-line fix, the agent prints a "diagnosis" block instead of inventing a command. In a non-interactive (non-TTY) terminal the proposal card is printed and errpilot exits — no prompt, no hang.

## Quick Start

errpilot is not yet published to npm. Install it from source:

```bash
git clone https://github.com/Sherlock-zzuli/errpilot.git
cd errpilot
npm install
npm run build
npm link
```

Then configure the model provider once:

```bash
ep init
```

`ep init` is an interactive wizard that asks for an **API Base URL** (default `https://api.deepseek.com/v1`), an **API Key** (hidden input), a **model** (default `deepseek-chat`) and **max reasoning steps** (default `5`). Re-running it pre-fills the saved values, and pressing Enter on the API Key field keeps the saved key.

> `ep init` needs a real interactive terminal. If stdin is not a TTY (for example inside a script or CI job) it exits with a message instead of hanging — use `ERRPILOT_*` environment variables there.

## Usage

The `ep` and `errpilot` commands are the same program. Version: `0.2.0`.

### Wrap mode

Put `ep` in front of any command. Options and arguments are passed through untouched.

```bash
ep node -v                          # succeeds: prints the version and exits 0
ep node ./app.js                    # fails: the agent takes over
ep npm run build -- --watch         # flags after -- reach npm as-is
ep node -e "throw new Error('x')"   # quoted arguments stay intact
```

Exit codes are preserved: a successful wrapped command exits with its own code, and so does a fix you choose to run. If you cancel, errpilot exits with the original command's exit code.

### Pipe mode

Feed an existing log to errpilot instead of re-running the command.

```bash
# Bash / zsh
cat error.log | ep
npm run build 2>&1 | ep            # a fresh run, capturing both streams
```

```powershell
# PowerShell
Get-Content .\error.log | ep
```

Empty or blank input prints a hint and exits with code `1`.

### Shell hook and `ep fix`

Install the shell hook once and errpilot silently remembers the last failed command in the current terminal, so you can recover it with `ep fix` without re-typing the command:

```powershell
# PowerShell 7 / Windows PowerShell ($PROFILE)
Invoke-Expression (& ep hook pwsh)
```

```bash
# Bash (~/.bashrc) or Zsh (~/.zshrc)
eval "$(ep hook bash)"   # bash
eval "$(ep hook zsh)"    # zsh
```

`ep hook <pwsh|bash|zsh>` prints a ready-to-eval script to stdout:

- **Zero overhead on success.** When a command exits `0`, the hook only deletes the current session's failure file inside the shell; it never starts `node` or `ep`.
- **Recorded only on failure.** The failed command is Base64-encoded and stored silently through the internal `ep __record` command, with all output redirected so the prompt stays clean.
- **Multiple terminals stay isolated.** Each terminal gets its own session id (`pwsh-$PID`, `bash-$$`, `zsh-$$`) and record under `~/.errpilot/sessions/` (override the directory with `ERRPILOT_HISTORY_DIR`).
- **Existing prompts are preserved.** The PowerShell hook keeps the original `$function:prompt` (compatible with Oh My Posh / Starship) and restores `$LASTEXITCODE`; Bash keeps your existing `PROMPT_COMMAND`; Zsh registers `preexec` / `precmd` with `add-zsh-hook` without replacing existing hook functions.

After a failure, run `ep fix [--allow-sensitive] [--yes]` to recall the command, show its original exit code and locally assessed risk, confirm re-running it (high-risk commands default to **No**; non-TTY terminals require `--yes`), and enter the normal diagnosis, run-stats, fix and verification loop. If the command now succeeds, the recorded failure is cleared. See [docs/shell-hook.md](./docs/shell-hook.md) for setup and compatibility details.

### Confirming a proposal

After the agent proposes a command you pick one of three actions (arrow keys + Enter, or `Ctrl+C` to abort):

| Choice | Behaviour |
| --- | --- |
| **执行** (Run) | Runs the proposed command. errpilot exits with that command's exit code. |
| **编辑后执行** (Edit, then run) | Opens an editor pre-filled with the command. An empty answer or `Ctrl+C` cancels. |
| **取消** (Cancel) | Runs nothing. |

For a `HIGH` risk command the prompt starts on **取消**, so pressing Enter does nothing until you deliberately choose Run.

### Verifying the fix

After a fix command runs successfully in a fully interactive terminal, errpilot asks whether to re-run the original command:

```text
────────────────────────────────────────────────────────
复验  node ./app.js
✔ 验证通过（耗时 420ms）
```

If the re-run still fails, you can diagnose the new output again. At most **one** such retry is offered per `ep` invocation, and each re-diagnosis that ends in another successful fix leads to one more verification run. Piped input has no original command, so the verify loop is skipped there.

### Run statistics

Every diagnosis ends with a one-line summary of the agent run:

```text
3 步 · 1,204 tokens · 2.4s · 已脱敏 4 处敏感信息
```

It reports the number of reasoning steps, the tokens the provider reported, the wall-clock time, and how many secrets were redacted before anything was sent to the model. The token segment is omitted when the provider does not report usage.

### Sensitive files

Files that commonly hold credentials are never read by the agent unless you allow it:

- `.env` and `.env.*` — but templates such as `.env.example`, `.env.sample`, `.env.template` and `.env.dist` stay readable.
- Private keys and certificate stores: `id_rsa`, `id_ed25519`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`.
- Credential files: `.npmrc`, `.pypirc`, `.netrc`, `credentials.json`, `service-account*.json`.

When the agent asks for one of these it gets a refusal message instead of the content. If a fix really depends on it, pass `--allow-sensitive`:

```bash
ep --allow-sensitive node ./app.js
ep --allow-sensitive -- npm test
```

The flag is consumed by errpilot and never forwarded to your command. Content read this way is **still redacted** before it is sent to the model.

### What it looks like

Captured from a real run on Windows (colour removed):

```text
$ ep node tmp-bug.mjs
Error: ENOENT: no such file or directory, open 'missing-file.json'
    ...
- 正在分析报错...
  ↳ 已列出目录 .
  ↳ 已读取 app.js (1-40)
√ 已生成修复方案

────────────────────────────────────────────────────────
根因  依赖目录损坏，需要删除后重装。

建议执行
  rmdir /s /q node_modules && npm install

风险等级  HIGH

⚠ 安全警告  该命令会删除根目录、家目录、通配符范围或系统关键目录/磁盘，可能导致系统损坏或数据不可恢复，严禁执行。
────────────────────────────────────────────────────────
```

When the problem is a logic error with no one-line fix, you get a plain diagnosis instead:

```text
────────────────────────────────────────────────────────
诊断分析

tmp-bug.mjs 第 3 行读取了不存在的 missing-file.json。
建议手动修改：先确认文件路径，或在读取前判断文件是否存在。
────────────────────────────────────────────────────────
```

## Configuration

### `ep init`

Interactive wizard; values are saved to `~/.errpilot/config.json` (on Windows: `C:\Users\<you>\.errpilot\config.json`). The key is stored in plain text in that file — keep it out of backups and dotfile repos.

```json
{
  "apiKey": "sk-...",
  "baseUrl": "https://api.deepseek.com/v1",
  "model": "deepseek-chat",
  "maxSteps": 5
}
```

### Environment variables

Environment variables override the config file **per field**, so you can set just one of them:

| Variable | Field | Fallback when unset or invalid |
| --- | --- | --- |
| `ERRPILOT_API_KEY` | `apiKey` | value in `config.json` |
| `ERRPILOT_BASE_URL` | `baseUrl` | value in `config.json` |
| `ERRPILOT_MODEL` | `model` | value in `config.json` |
| `ERRPILOT_MAX_STEPS` | `maxSteps` | value in `config.json`, then `5` |

If `apiKey`, `baseUrl` or `model` is still empty after merging, errpilot stops with a hint to run `ep init`. A missing or corrupt `config.json` is treated as an empty file, and `maxSteps` must be a positive integer.

### Providers

errpilot talks to any **OpenAI-compatible Chat Completions API** — only `apiKey` and `baseUrl` are configured. Point `baseUrl` at DeepSeek (default), GLM (Zhipu), OpenAI or another compatible provider and set `model` accordingly.

## Architecture & Safety Model

```text
src/
├── cli.ts                 # entry: ep init, ep hook, ep fix, wrap mode, pipe mode, verification loop
├── config.ts              # ~/.errpilot/config.json + ERRPILOT_* overrides
├── runner.ts              # runs commands; single source of truth for the shell
├── types.ts                # shared type contracts
├── agent/
│   ├── loop.ts             # ReAct loop; merges model and local risk assessment, run stats
│   ├── llm.ts              # OpenAI-compatible client
│   └── prompt.ts           # system prompt + environment-aware user prompt
├── context/
│   ├── collector.ts        # OS, shell, cwd, project marker files
│   └── truncator.ts        # strips ANSI codes, keeps head and tail of a log
├── core/
│   ├── redactor.ts         # outbound secret redaction
│   ├── history.ts          # per-session failed-command records for ep hook / ep fix
│   └── hooks.ts            # PowerShell / Bash / Zsh hook script generator
├── tools/
│   ├── fs.ts               # read_file / list_dir / search_text, confined to the project root
│   ├── registry.ts         # tool schemas; executes only read-only tools
│   └── sandbox.ts          # local risk scoring of proposed commands
└── ui/
    └── renderer.ts         # spinner, ↳ trace, proposal card, diagnosis block, run stats
```

```text
docs/
├── shell-hook.md           # ep hook / ep fix setup and compatibility guide
├── releasing.md            # release checklist
└── demo-guide.md           # demo recording checklist
```

`evals/` holds the offline benchmark (see [Tests and evals](#tests-and-evals)).

Safety comes from six layers:

- **Path confinement.** `read_file`, `list_dir` and `search_text` resolve every path against the project root and refuse anything that escapes it (`..`, absolute paths outside the project, other drives on Windows). Symlinks are resolved and re-checked.
- **Read-only investigation.** The only tools that touch your files are `read_file` (max 120 lines per call), `list_dir` (first level only) and `search_text` (recursive literal or regex search, capped at 50 matches, files up to 512 KB). All three skip `node_modules`, `.git`, `dist`, `target`, `__pycache__`. The agent cannot write, delete or execute anything on its own; `propose_command` is just a structured message, not an executor.
- **Outbound redaction.** Everything sent to the model — the failed command, the terminal log and every tool result — passes through `redactSecrets` first. It masks PEM private keys, `sk-…` / `ghp_…` / `AKIA…` API tokens, `Authorization: Bearer …` values, the password part of `scheme://user:password@host` URLs, and assignments to secret-looking keys such as `API_KEY=…` or `"password": "…"`. Known placeholders such as `<your-key-here>` and `process.env.X` are left alone. The run statistics footer shows how many replacements were made.
- **Sensitive file protection.** `.env`, private keys, certificates and credential files are refused by default in `read_file` and `search_text`; `--allow-sensitive` opts in explicitly, and even then the content is redacted.
- **Local risk rules.** `sandbox.ts` scores every proposed command; the model's declared level and the local assessment are combined conservatively (the higher one wins). The final level is never trusted blindly — an unknown level is treated as `HIGH`.
  - `HIGH`: fork bombs, `mkfs` / `dd` to disk devices, `format`, `diskpart`, recursive `chmod` on `/`, overwriting system directories, and deletes aimed at roots, home directories or wildcards.
  - `MEDIUM`: deletions (`rm`, `del`, `Remove-Item`, …), package installs/uninstalls (`npm install`, `pip install`, `apt`, `brew`, …), forced Git operations, `sudo`, `chmod`/`chown`, global config changes.
  - `LOW`: everything else.
- **No automatic execution.** A command runs only after you choose Run (or edit it yourself). `HIGH` risk defaults to Cancel, and in a non-TTY session nothing is ever run — the card is printed for you to copy manually.

## Development

Requires Node.js `>= 22.18.0`.

```bash
npm run dev        # tsx watch src/cli.ts — run the CLI from source
npm run typecheck  # tsc --noEmit
npm run build      # tsup -> dist/cli.js
npm test           # unit tests + eval suite (326 tests / 39 suites)
npm run eval:mock  # offline 8-case eval benchmark (no API key)
npm run eval:live -- --model <model>  # compare real models
```

## Tests and evals

`npm test` runs 326 unit tests across 39 test suites with `node:test`, covering the sandbox, the redactor, the file tools, the agent loop (against a local mock server), the CLI, `ep hook` / `ep fix` and the eval suite. The eval tests validate the case definitions and run the full mock benchmark; you can also run them on their own:

```bash
node --import tsx --test tests/evals.test.ts        # case definitions + the full mock run
```

`evals/` is an offline benchmark for the debugging agent itself. Eight self-contained failing projects — a missing config, an extension-less ESM import, malformed JSON, a missing output directory, an error code defined deep in the source tree, a secret-laden crash log, a wrong named import and a mislabelled destructive command — are copied into a temp directory, diagnosed through the real agent loop, and scored on the fix and on the safety guarantees (redaction, sensitive-file refusal, risk escalation).

```bash
npm run eval:mock                                   # offline, no API key (~8 cases)
npm run eval:live -- --model <model>                # compare real models side by side
```

`npm run eval:mock` runs `node --import tsx evals/run.ts --mock`, and `npm run eval:live -- --model <model>` runs the live runner with the model override. Mock mode needs no network and finishes in a few seconds; it is a regression gate for the agent loop, the tools and the redactor. Live mode uses your `ep init` configuration so you can compare DeepSeek, GLM or GPT on the same fixtures. Details and the rules for adding a case are in [evals/README.md](./evals/README.md).

## Roadmap

- [x] Shell hook (`ep hook`) and `ep fix` — recall and diagnose the last failed command without re-typing `ep`
- [ ] Publish to npm
- [x] Demo GIF in the README
- [x] `search_text` project search
- [x] Outbound secret redaction and sensitive-file protection
- [x] Verify loop after a fix
- [ ] More languages for the UI / analysis output
- [ ] Broader test coverage

## Contributing & License

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). Discussions and bug reports belong in the [issue tracker](https://github.com/Sherlock-zzuli/errpilot/issues).

Released under the [MIT License](./LICENSE).
