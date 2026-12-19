<div align="center">

  <img src="./assets/mascot.png" alt="errpilot mascot" width="140" />

  <h1>errpilot</h1>

  <p><strong>终端里的 AI 排错副驾：用 <code>ep</code> 包住任意命令，命令失败时，Agent 会先阅读你的真实代码，再提出一个需要你确认才会执行的修复方案。</strong></p>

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

*演示使用本地 Mock 模型通过 `npm run demo:record` 录制（画面不含真实 API Key）。录制清单见 [docs/demo-guide.md](./docs/demo-guide.md)。*

## 为什么选择 errpilot

很多"AI 修 Bug"工具只是把报错粘贴进聊天窗口，然后猜。errpilot 的思路不同：Agent 必须**先查证，后下结论**。

- **实时透传输出，只在失败时介入。** `ep <cmd>` 会原样实时输出 stdout / stderr。退出码为 `0` 时 errpilot 直接退出；只有命令真正失败了，Agent 才会启动。
- **ReAct + 只读本地探查。** Agent 会调用 `search_text`、`read_file` 和 `list_dir` 阅读项目中的真实文件与目录结构，然后才谈根因。系统提示词明确禁止凭空猜测文件内容、依赖版本或项目结构。
- **低调的 `↳` 工具调用轨迹。** 每次 `search_text` / `read_file` / `list_dir` 都会在终端留下一行灰色的 `↳ 已读取 app.js (1-40)` 或 `↳ 已搜索 "ERR_BAD_TOKEN" (src)`，你能清楚看到 Agent 到底看了哪些文件。
- **外发内容先脱敏。** 终端输出、失败的命令以及每个工具结果在发送给模型之前，都会经过脱敏器，遮蔽私钥、API Key、`Bearer` Token、URL 中内嵌的密码以及密钥赋值。`.env`、私钥等敏感文件默认直接拒绝读取。
- **修复后自动复验。** 修复命令执行成功后，errpilot 会询问是否重新运行原命令；如果仍然失败，可以直接针对新的报错继续排错，无需重新输入 `ep`。
- **汇报与执行使用同一个 Shell。** 执行修复命令的 Shell，就是告知 Agent 的那个 Shell，因此它无法编造执行器不支持的语法：
  - **Windows** — 统一使用 `cmd.exe`（`%ComSpec%`），即使你是在 PowerShell 或 Git Bash 中启动 errpilot。Agent 被要求不得使用 PowerShell cmdlet。
  - **macOS / Linux** — 使用 `$SHELL`（回退到 `/bin/sh`）。
- **风险分级沙箱（`LOW` / `MEDIUM` / `HIGH`）。** 每条修复命令都会在本地按破坏性模式黑名单评分。**`HIGH` 风险时确认菜单默认聚焦在"取消"**，随手一回车绝不会执行危险命令。
- **保留纯文本诊断，管道模式不挂起。** 当问题属于逻辑错误、无法用一条命令修复时，Agent 会输出"诊断分析"文本，而不是硬凑一条命令。在非交互（非 TTY）终端里只打印方案卡片后退出，不会卡在等待输入。

## 快速开始

errpilot 尚未发布到 npm，请从源码安装：

```bash
git clone https://github.com/Sherlock-zzuli/errpilot.git
cd errpilot
npm install
npm run build
npm link
```

然后配置一次模型服务：

```bash
ep init
```

`ep init` 是一个交互式向导，会依次询问 **API Base URL**（默认 `https://api.deepseek.com/v1`）、**API Key**（隐藏输入）、**模型**（默认 `deepseek-chat`）和**最大推理步数**（默认 `5`）。重复运行时会预填已保存的值；在 API Key 一栏直接回车即可保留已保存的 Key。

> `ep init` 需要在真实的交互式终端中运行。如果 stdin 不是 TTY（例如在脚本或 CI 任务中），它会打印提示后退出，而不是挂起——这类场景请使用 `ERRPILOT_*` 环境变量。

## 使用方法

`ep` 与 `errpilot` 是同一个程序。当前版本：`0.2.0`。

### 包装模式

在任意命令前加上 `ep`，选项与参数都会原样透传。

```bash
ep node -v                          # 成功：打印版本号并以 0 退出
ep node ./app.js                    # 失败：交给 Agent 处理
ep npm run build -- --watch         # -- 之后的参数原样传给 npm
ep node -e "throw new Error('x')"   # 带引号的参数不会被拆散
```

退出码会保留：被包装的命令成功时以其自身退出码退出，你选择执行的修复命令同理。取消操作时，errpilot 以原命令的退出码退出。

### 管道模式

把已有的日志交给 errpilot，无需重新运行命令。

```bash
# Bash / zsh
cat error.log | ep
npm run build 2>&1 | ep            # 重新执行一次，同时捕获两个输出流
```

```powershell
# PowerShell
Get-Content .\error.log | ep
```

输入为空或仅含空白时，errpilot 会给出提示并以 `1` 退出。

### Shell 钩子与 `ep fix` 事后排错

在 Shell 配置中接入一次钩子，errpilot 会静默记录当前终端最近一次失败的命令；之后直接运行 `ep fix` 即可回溯复现并进入排错流程，无需重新输入原命令：

```powershell
# PowerShell 7 / Windows PowerShell（$PROFILE）
Invoke-Expression (& ep hook pwsh)
```

```bash
# Bash（~/.bashrc）或 Zsh（~/.zshrc）
eval "$(ep hook bash)"   # bash
eval "$(ep hook zsh)"    # zsh
```

`ep hook <pwsh|bash|zsh>` 会向 stdout 输出可直接 `Invoke-Expression` / `eval` 的脚本：

- **成功零开销**：命令退出码为 `0` 时，钩子只在 Shell 内删除当前会话的失败记录文件，绝不启动 `node` 或 `ep`。
- **仅失败时静默记录**：失败命令经 Base64 编码后通过内部 `ep __record` 命令写入，所有输出均被重定向，不污染提示符。
- **多终端隔离**：每个终端拥有独立的会话 ID（`pwsh-$PID`、`bash-$$`、`zsh-$$`）以及 `~/.errpilot/sessions/` 下对应的会话文件（可用 `ERRPILOT_HISTORY_DIR` 覆盖目录）。
- **不破坏现有提示符**：PowerShell 会保存并继续调用原 `$function:prompt`（兼容 Oh My Posh / Starship）并恢复 `$LASTEXITCODE`；Bash 保留原有 `PROMPT_COMMAND`；Zsh 通过 `add-zsh-hook` 注册 `preexec` / `precmd`，不覆盖已有钩子函数。

命令失败后运行 `ep fix [--allow-sensitive] [--yes]` 即可回溯命令、查看原退出码与本地风险等级，确认后重新运行（高危命令默认选「否」，非交互终端需显式传 `--yes`），复现成功会清理记录并退出；仍然失败则无缝进入现有的诊断、运行统计、修复执行与复验闭环。完整接入与兼容性说明见 [docs/shell-hook.md](./docs/shell-hook.md)。

### 确认修复方案

Agent 提出方案后，你可以在三个操作中选择（方向键 + 回车，`Ctrl+C` 中止）：

| 选项 | 行为 |
| --- | --- --- |
| **执行** | 运行修复命令，errpilot 以该命令的退出码退出。 |
| **编辑后执行** | 打开预填命令的输入框。留空或 `Ctrl+C` 即取消。 |
| **取消** | 不执行任何命令。 |

对于 `HIGH` 风险的命令，菜单初始聚焦在**取消**上，必须主动选择"执行"才会运行。

### 复验修复结果

在完整的交互式终端中，修复命令执行成功后，errpilot 会询问是否重新运行原命令：

```text
────────────────────────────────────────────────────────
复验  node ./app.js
✔ 验证通过（耗时 420ms）
```

如果复验仍然失败，你可以针对新的报错再排错一次。每次 `ep` 调用最多提供 **1 轮**这样的失败重排错；重新排错后如果又成功执行了修复命令，会再复验一次。管道输入没有原命令，因此不会进入复验。

### 运行统计

每次排错结束都会输出一行运行统计：

```text
3 步 · 1,204 tokens · 2.4s · 已脱敏 4 处敏感信息
```

它依次显示推理步数、模型服务上报的 Token 数、耗时，以及发送给模型之前被脱敏的敏感信息数量。模型服务没有上报用量时，Token 一项不会显示。

### 敏感文件

除非你显式放行，Agent 不会读取通常包含凭据的文件：

- `.env` 与 `.env.*` —— 但 `.env.example`、`.env.sample`、`.env.template`、`.env.dist` 等模板文件仍然可读。
- 私钥与证书文件：`id_rsa`、`id_ed25519`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`。
- 凭据文件：`.npmrc`、`.pypirc`、`.netrc`、`credentials.json`、`service-account*.json`。

Agent 请求读取这些文件时，收到的是一条拒绝提示而不是文件内容。如果修复确实依赖其中内容，可以加上 `--allow-sensitive`：

```bash
ep --allow-sensitive node ./app.js
ep --allow-sensitive -- npm test
```

该选项由 errpilot 消费，不会转发给你的命令。以这种方式读取到的内容在发送给模型之前**仍然会被脱敏**。

### 实际效果

以下输出来自 Windows 上的真实运行（已去除颜色）：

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

当问题属于逻辑错误、没有一条命令就能修复时，你会看到一段纯文本诊断：

```text
────────────────────────────────────────────────────────
诊断分析

tmp-bug.mjs 第 3 行读取了不存在的 missing-file.json。
建议手动修改：先确认文件路径，或在读取前判断文件是否存在。
────────────────────────────────────────────────────────
```

## 配置

### `ep init`

交互式向导，配置保存到 `~/.errpilot/config.json`（Windows 上为 `C:\Users\<you>\.errpilot\config.json`）。API Key 以明文保存在该文件中，请勿把它放进备份或 dotfile 仓库。

```json
{
  "apiKey": "sk-...",
  "baseUrl": "https://api.deepseek.com/v1",
  "model": "deepseek-chat",
  "maxSteps": 5
}
```

### 环境变量

环境变量**按字段**覆盖配置文件，因此可以只设置其中一项：

| 变量 | 对应字段 | 未设置或无效时的回退 |
| --- | --- | --- |
| `ERRPILOT_API_KEY` | `apiKey` | `config.json` 中的值 |
| `ERRPILOT_BASE_URL` | `baseUrl` | `config.json` 中的值 |
| `ERRPILOT_MODEL` | `model` | `config.json` 中的值 |
| `ERRPILOT_MAX_STEPS` | `maxSteps` | `config.json` 中的值，其次为 `5` |

合并后若 `apiKey`、`baseUrl` 或 `model` 仍为空，errpilot 会停止并提示运行 `ep init`。`config.json` 缺失或 JSON 损坏时按空文件处理；`maxSteps` 必须是正整数。

### 模型服务

errpilot 只配置 `apiKey` 和 `baseUrl`，可对接任何**兼容 OpenAI Chat Completions 格式**的接口：将 `baseUrl` 指向 DeepSeek（默认）、GLM（智谱）、OpenAI 或其他兼容服务，并设置对应的 `model` 即可。

## 架构与安全模型

```text
src/
├── cli.ts                 # 入口：ep init、ep hook、ep fix、包装模式、管道模式、复验闭环
├── config.ts              # ~/.errpilot/config.json 与 ERRPILOT_* 覆盖
├── runner.ts              # 执行命令；执行 Shell 的唯一来源
├── types.ts               # 共享类型契约
├── agent/
│   ├── loop.ts            # ReAct 循环；合并模型声明与本地评估的风险等级，统计运行数据
│   ├── llm.ts             # 兼容 OpenAI 格式的客户端
│   └── prompt.ts          # 系统提示词与带环境信息的用户提示词
├── context/
│   ├── collector.ts       # 操作系统、Shell、工作目录、项目特征文件
│   └── truncator.ts       # 去除 ANSI 控制符，保留日志首尾
├── core/
│   ├── redactor.ts        # 外发内容脱敏
│   ├── history.ts         # ep hook / ep fix 的多终端失败命令记录
│   └── hooks.ts           # PowerShell / Bash / Zsh 钩子脚本生成器
├── tools/
│   ├── fs.ts              # read_file / list_dir / search_text，限制在项目根目录内
│   ├── registry.ts        # 工具 schema；只执行只读工具
│   └── sandbox.ts         # 对修复命令做本地风险评分
└── ui/
    └── renderer.ts        # spinner、↳ 轨迹、方案卡片、诊断分析、运行统计
```

```text
docs/
├── shell-hook.md          # ep hook / ep fix 接入与兼容性指南
├── releasing.md           # 发版检查清单
└── demo-guide.md          # 演示录制清单
```

`evals/` 是离线评测基准，见[测试与评测](#测试与评测)。

安全性由六层机制保证：

- **路径限制。** `read_file`、`list_dir` 和 `search_text` 会把每个路径解析到项目根目录下，拒绝任何越出根目录的访问（`..`、项目外的绝对路径、Windows 上的其他盘符），并解析符号链接后再次校验。
- **只读探查。** 唯一会接触文件的工具是 `read_file`（单次最多 120 行）、`list_dir`（仅第一层）和 `search_text`（递归字面量或正则搜索，最多 50 条结果，文件不超过 512 KB）。三者都会跳过 `node_modules`、`.git`、`dist`、`target`、`__pycache__`。Agent 自己无法写入、删除或执行任何内容；`propose_command` 只是一个结构化消息，不是执行器。
- **外发脱敏。** 发送给模型的所有内容 —— 失败的命令、终端日志以及每个工具结果 —— 都会先经过 `redactSecrets`。它会遮蔽 PEM 私钥、`sk-…` / `ghp_…` / `AKIA…` 等 API Token、`Authorization: Bearer …` 的值、`scheme://user:password@host` 形式 URL 中的密码部分，以及 `API_KEY=…`、`"password": "…"` 这类密钥赋值。`<your-key-here>`、`process.env.X` 等已知占位符不会被误改。运行统计底栏会显示一共完成了多少处脱敏。
- **敏感文件保护。** `.env`、私钥、证书和凭据文件在 `read_file` 和 `search_text` 中默认被拒绝读取；`--allow-sensitive` 可显式放行，且即使放行，内容仍会被脱敏。
- **本地风险规则。** `sandbox.ts` 对每条修复命令评分，模型声明的等级与本地评估结果保守合并（取较高者）。最终等级不会被盲目信任——未知等级一律按 `HIGH` 处理。
  - `HIGH`：Fork 炸弹、对磁盘设备执行 `mkfs` / `dd`、`format`、`diskpart`、对 `/` 递归 `chmod`、覆盖系统目录，以及针对根目录、家目录或通配符的删除。
  - `MEDIUM`：删除操作（`rm`、`del`、`Remove-Item` 等）、包的安装/卸载（`npm install`、`pip install`、`apt`、`brew` 等）、强制 Git 操作、`sudo`、`chmod`/`chown`、修改全局配置。
  - `LOW`：其余所有命令。
- **绝不自动执行。** 只有在你选择"执行"（或自行编辑后执行）后命令才会运行。`HIGH` 风险默认聚焦"取消"；在非 TTY 会话中永远不会执行任何命令，只打印卡片供你手动复制。

## 开发

需要 Node.js `>= 22.18.0`。

```bash
npm run dev        # tsx watch src/cli.ts —— 直接从源码运行 CLI
npm run typecheck  # tsc --noEmit
npm run build      # tsup -> dist/cli.js
npm test           # 单元测试 + 评测套件（326 条测试 / 39 个测试套件）
npm run eval:mock  # 离线 8 场景评测基准（无需 API Key）
npm run eval:live -- --model <model>  # 横向对比真实模型
```

## 测试与评测

`npm test` 使用 `node:test` 运行 326 条单元测试（39 个测试套件），覆盖沙箱、脱敏器、文件工具、Agent 循环（对接本地 Mock 服务）、CLI、`ep hook` / `ep fix` 以及评测套件。评测测试会校验用例定义并跑完完整的 Mock 评测；也可以单独运行评测套件：

```bash
node --import tsx --test tests/evals.test.ts        # 用例定义 + 完整的 Mock 评测
```

`evals/` 是针对排错 Agent 本身的离线评测基准。8 个自包含的故障项目 —— 配置文件缺失、ESM 导入漏写扩展名、JSON 尾逗号、输出目录不存在、错误码定义藏在源码深层、含模拟密钥的崩溃日志、错误的具名导入，以及被错误标记为低风险的危险命令 —— 会被复制到临时目录中，通过真实的 Agent 循环排错，并对修复效果和安全保障（脱敏、敏感文件拦截、风险升级）进行评分。

```bash
npm run eval:mock                                   # 离线，无需 API Key（8 个用例）
npm run eval:live -- --model <model>                # 横向对比真实模型
```

`npm run eval:mock` 等价于 `node --import tsx evals/run.ts --mock`；`npm run eval:live -- --model <model>` 会将模型参数传给 Live 运行器。Mock 模式不依赖网络，几秒钟即可完成，可用作 Agent 循环、工具与脱敏器的回归门禁。Live 模式使用你 `ep init` 的配置，便于在同一组用例上对比 DeepSeek、GLM 或 GPT。更多细节和新增用例的规则见 [evals/README.md](./evals/README.md)。

## 路线图

- [x] Shell 钩子（`ep hook`）与 `ep fix` —— 命令失败后无需重新输入 `ep` 即可回溯复现并排错
- [ ] 发布到 npm
- [x] README 中加入演示 GIF
- [x] `search_text` 项目搜索
- [x] 外发内容脱敏与敏感文件保护
- [x] 修复后复验闭环
- [ ] 界面 / 分析输出支持更多语言
- [ ] 更完善的测试覆盖

## 贡献与许可

欢迎参与贡献，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。问题反馈与讨论请前往 [issue 跟踪器](https://github.com/Sherlock-zzuli/errpilot/issues)。

本项目基于 [MIT License](./LICENSE) 发布。
