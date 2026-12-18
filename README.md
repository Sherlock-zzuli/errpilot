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
- **ReAct with read-only local investigation.** The agent calls `read_file` and `list_dir` to read the real files and directory structure in your project before it says a word about the cause. The system prompt forbids guessing file contents, dependency versions or project layout.
- **A low-key `↳` trace of every tool call.** Each `read_file` / `list_dir` call leaves a grey `↳ 已读取 app.js (1-40)` line in your terminal, so you can see exactly which files the agent looked at.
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

The `ep` and `errpilot` commands are the same program. Version: `0.1.0`.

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

### Confirming a proposal

After the agent proposes a command you pick one of three actions (arrow keys + Enter, or `Ctrl+C` to abort):

| Choice | Behaviour |
| --- | --- |
| **执行** (Run) | Runs the proposed command. errpilot exits with that command's exit code. |
| **编辑后执行** (Edit, then run) | Opens an editor pre-filled with the command. An empty answer or `Ctrl+C` cancels. |
| **取消** (Cancel) | Runs nothing. |

For a `HIGH` risk command the prompt starts on **取消**, so pressing Enter does nothing until you deliberately choose Run.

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
├── cli.ts                 # entry: ep init, wrap mode, pipe mode, confirmation flow
├── config.ts              # ~/.errpilot/config.json + ERRPILOT_* overrides
├── runner.ts              # runs commands; single source of truth for the shell
├── types.ts                # shared type contracts
├── agent/
│   ├── loop.ts             # ReAct loop; merges model and local risk assessment
│   ├── llm.ts              # OpenAI-compatible client
│   └── prompt.ts           # system prompt + environment-aware user prompt
├── context/
│   ├── collector.ts        # OS, shell, cwd, project marker files
│   └── truncator.ts        # strips ANSI codes, keeps head and tail of a log
├── tools/
│   ├── fs.ts               # read_file / list_dir, confined to the project root
│   ├── registry.ts         # tool schemas; executes only read-only tools
│   └── sandbox.ts          # local risk scoring of proposed commands
└── ui/
    └── renderer.ts         # spinner, ↳ trace, proposal card, diagnosis block
```

Safety comes from four layers:

- **Path confinement.** `read_file` and `list_dir` resolve every path against the project root and refuse anything that escapes it (`..`, absolute paths outside the project, other drives on Windows).
- **Read-only investigation.** The only tools that touch your files are `read_file` (max 120 lines per call) and `list_dir` (first level only, skips `node_modules`, `.git`, `dist`, `target`, `__pycache__`). The agent cannot write, delete or execute anything on its own; `propose_command` is just a structured message, not an executor.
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
npm test           # unit tests
```

## Roadmap

- [ ] `ep hook` — shell hooks so a failing command can be diagnosed without re-typing `ep`
- [ ] Publish to npm
- [x] Demo GIF in the README
- [ ] More languages for the UI / analysis output
- [ ] Broader test coverage

## Contributing & License

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). Discussions and bug reports belong in the [issue tracker](https://github.com/Sherlock-zzuli/errpilot/issues).

Released under the [MIT License](./LICENSE).
