#!/usr/bin/env node
import { statSync } from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import prompts from 'prompts';
import { loadConfig, saveConfig, CONFIG_PATH, DEFAULTS } from './config.js';
import { collectEnvContext } from './context/collector.js';
import { truncateLog } from './context/truncator.js';
import { runFixAgentDetailed, type AgentCallbacks, type FixAgentResult } from './agent/loop.js';
import {
  clearFailedCommand,
  clearFailedCommandEntry,
  loadLastFailedCommandEntry,
  saveFailedCommand,
  type FailedCommandRecord,
} from './core/history.js';
import { generateHookScript, SUPPORTED_HOOK_SHELLS } from './core/hooks.js';
import { runCommand } from './runner.js';
import { assessRisk } from './tools/sandbox.js';
import {
  createSpinner,
  renderAnalysis,
  renderFixTarget,
  renderProposal,
  renderRunStats,
  renderToolTrace,
  renderVerifyHeader,
  renderVerifyResult,
  renderWelcomeBanner,
  promptRetryDiagnosis,
  promptVerifyFix,
  type Proposal,
} from './ui/renderer.js';
import type { CommandResult } from './types.js';

const VERSION = '0.2.0';

/** Answers collected by `ep init` that have not passed validation yet. */
type InitAnswers = {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  maxSteps?: number | string;
};

const TOOL_LABELS: Record<string, string> = {
  read_file: '读取文件',
  list_dir: '列出目录',
  list_directory: '列出目录',
  search_text: '搜索文本',
  search_files: '搜索文件',
  write_file: '写入文件',
  run_command: '执行命令',
};

/** Spinner text for a tool call, e.g. `正在读取文件 src/index.ts (10-50 行)...`. */
function toolStatus(name: string, args: Record<string, unknown>): string {
  const label = TOOL_LABELS[name] ?? `调用工具 ${name}`;
  const target = [args.path, args.command].find((value) => typeof value === 'string') as string | undefined;
  const start = args.start_line ?? args.startLine;
  const end = args.end_line ?? args.endLine;
  const lines =
    typeof start === 'number' && typeof end === 'number' ? ` (${start}-${end} 行)` : '';
  return `正在${label}${target ? ` ${target}` : ''}${lines}...`;
}

/**
 * Join argv tokens into a single command string for the execution shell
 * (`getExecutionShell()`: cmd.exe on Windows, `$SHELL` on Unix).
 *
 * The token array comes from the invoking shell, so quotes are already stripped:
 * `ep node -e "console.log('a b')"` yields one token `console.log('a b')` and it
 * must be quoted again, or the inner shell would split it on the space.
 */
function joinCommand(tokens: string[]): string {
  // `ep -- <cmd>`: the separator is not part of the command.
  const argv = tokens[0] === '--' ? tokens.slice(1) : tokens;

  if (process.platform !== 'win32') {
    // POSIX shell: single quotes preserve everything except a single quote.
    return argv.map((token) => `'${token.replaceAll("'", `'\\''`)}'`).join(' ');
  }

  // cmd.exe: quote only when needed; `""` survives both cmd.exe and the child's argv parser.
  return argv
    .map((token) => {
      if (!/[\s"&|<>()^]/.test(token)) return token;
      return `"${token.replaceAll('"', '""').replace(/\\+$/, (tail) => tail + tail)}"`;
    })
    .join(' ');
}

function maskSecret(secret: string): string {
  return secret.length > 8 ? `${secret.slice(0, 3)}****${secret.slice(-4)}` : '****';
}

/** Run the interactive configuration wizard. */
async function runInit(): Promise<void> {
  // prompts() creates one readline per question; on a piped stdin the first one
  // swallows the rest of the input and the wizard hangs. Require a real terminal.
  if (process.stdin.isTTY !== true) {
    console.error(chalk.yellow('ep init 需要在交互式终端中运行。'));
    process.exitCode = 1;
    return;
  }

  renderWelcomeBanner(VERSION);

  const current = await loadConfig();
  const hasApiKey = current !== null;

  const answers: InitAnswers = await prompts(
    [
      {
        type: 'text',
        name: 'baseUrl',
        message: 'API Base URL',
        initial: current?.baseUrl ?? DEFAULTS.baseUrl,
        validate: (value) => String(value).trim().length > 0 || '不能为空',
      },
      {
        type: 'password',
        name: 'apiKey',
        message: 'API Key',
        hint: hasApiKey ? `已保存 ${maskSecret(current.apiKey)}，直接回车保留` : undefined,
        validate: (value) => String(value).trim().length > 0 || hasApiKey || '不能为空',
      },
      {
        type: 'text',
        name: 'model',
        message: '模型',
        initial: current?.model ?? DEFAULTS.model,
        validate: (value) => String(value).trim().length > 0 || '不能为空',
      },
      {
        type: 'number',
        name: 'maxSteps',
        message: '最大推理步数',
        initial: current?.maxSteps ?? DEFAULTS.maxSteps,
        min: 1,
        validate: (value) =>
          value === '' || (Number.isInteger(Number(value)) && Number(value) > 0) || '请输入正整数',
      },
    ],
    // Returning false stops the wizard; the cancelled field stays undefined.
    { onCancel: () => false },
  );

  const baseUrl = answers.baseUrl?.trim();
  const apiKey = answers.apiKey?.trim() || current?.apiKey;
  const model = answers.model?.trim();
  // Any undefined answer means the wizard was cancelled on that prompt.
  const maxSteps = Number(answers.maxSteps);
  if (!baseUrl || !apiKey || !model || !Number.isInteger(maxSteps) || maxSteps < 1) {
    console.log(chalk.yellow('\n已取消，未保存配置。'));
    return;
  }

  await saveConfig({ apiKey, baseUrl, model, maxSteps });
  console.log(chalk.green('配置已保存：') + CONFIG_PATH);
}

/** Log handed to the agent: stderr is primary, stdout is the fallback or a short preface. */
function buildLog(result: CommandResult): string {
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  if (stderr && stdout) {
    return `--- stdout ---\n${truncateLog(stdout, 10, 20)}\n--- stderr ---\n${truncateLog(stderr)}`;
  }
  return truncateLog(stderr || stdout);
}

/** Outcome of `diagnose`: whether a fix command ran, and how it exited. */
type DiagnoseOutcome =
  | { kind: 'no-proposal' | 'cancelled' }
  /** The user ran a fix command (as proposed or edited) and it exited with this code. */
  | { kind: 'ran'; exitCode: number };

/** Options shared by every `diagnose` call within one `ep` invocation. */
type DiagnoseOptions = {
  allowSensitive: boolean;
};

/**
 * Ask the agent for a fix and let the user run it. Sets `process.exitCode` to
 * the failing exit code unless a fix ran, and reports what happened so the
 * caller can offer to verify the fix against the original command.
 */
async function diagnose(
  commandResult: CommandResult,
  options: DiagnoseOptions,
): Promise<DiagnoseOutcome> {
  process.exitCode = commandResult.exitCode || 1;

  const config = await loadConfig();
  if (!config) {
    console.error(
      chalk.yellow('未找到有效配置。请运行 ') +
        chalk.bold('ep init') +
        chalk.yellow('，或设置环境变量 ERRPILOT_API_KEY / ERRPILOT_BASE_URL / ERRPILOT_MODEL。'),
    );
    return { kind: 'cancelled' };
  }

  const envContext = await collectEnvContext();
  const truncatedLog = buildLog(commandResult);

  const spinner = createSpinner('正在分析报错...');
  spinner.start();
  const callbacks: AgentCallbacks = {
    onToolCall: (name, args) => {
      spinner.text = toolStatus(name, args);
      renderToolTrace(name, args, spinner);
    },
    onThought: (text) => {
      spinner.text = text.replace(/\s+/g, ' ').trim().slice(0, 120);
    },
  };

  let outcome: FixAgentResult;
  try {
    outcome = await runFixAgentDetailed({
      config,
      commandResult,
      truncatedLog,
      envContext,
      callbacks,
      allowSensitive: options.allowSensitive,
    });
    if (outcome.proposal) {
      spinner.succeed('已生成修复方案');
    } else {
      spinner.stop();
    }
  } catch (error) {
    spinner.fail(`分析失败：${error instanceof Error ? error.message : String(error)}`);
    return { kind: 'cancelled' };
  }

  if (!outcome.proposal) {
    const analysis = outcome.analysis?.trim();
    if (analysis) {
      renderAnalysis(analysis);
    } else {
      console.error(chalk.yellow('未能生成可执行的修复方案。请补充报错信息后重试。'));
    }
    renderRunStats(outcome.stats);
    return { kind: 'no-proposal' };
  }

  // The proposal comes from model output: anything but a known level is treated as the safest one.
  let proposal: Proposal = outcome.proposal;
  if (proposal.riskLevel !== 'low' && proposal.riskLevel !== 'medium') {
    proposal = { ...proposal, riskLevel: 'high' };
  }

  renderProposal(proposal);
  renderRunStats(outcome.stats);

  if (process.stdin.isTTY !== true) {
    console.log(chalk.gray('当前终端不支持交互，请核对后手动复制执行上面的命令。'));
    return { kind: 'cancelled' };
  }

  const { action } = await prompts(
    {
      type: 'select',
      name: 'action',
      message: '是否执行该命令？',
      choices: [
        { title: '执行', value: 'yes' },
        { title: '编辑后执行', value: 'edit' },
        { title: '取消', value: 'no' },
      ],
      // High-risk commands must not run on a reflexive Enter.
      initial: proposal.riskLevel === 'high' ? 2 : 0,
    },
    { onCancel: () => false },
  );

  let command: string | undefined;
  if (action === 'edit') {
    ({ command } = await prompts(
      {
        type: 'text',
        name: 'command',
        message: '修改后的命令',
        initial: proposal.command,
      },
      { onCancel: () => false },
    ));
    command = command?.trim();
  } else if (action === 'yes') {
    command = proposal.command;
  }

  if (!command) {
    console.log(chalk.gray('已取消。'));
    return { kind: 'cancelled' };
  }

  const exitCode = (await runCommand(command)).exitCode;
  process.exitCode = exitCode;
  return { kind: 'ran', exitCode };
}

/** A failed verification may be followed by at most this many re-diagnoses. */
const MAX_VERIFY_RETRIES = 1;

/**
 * Re-run the original command until it passes or the user stops. Returns the
 * exit code `ep` should exit with: `0` when the verification passed or the
 * user chose to end the loop, otherwise the latest failing exit code.
 *
 * After a failed verification the user may re-diagnose the new output at most
 * {@link MAX_VERIFY_RETRIES} times. A re-diagnosis that ends in another
 * successful fix leads to one more verification run.
 */
async function verifyFix(
  originalCommand: string,
  options: DiagnoseOptions,
): Promise<number> {
  for (let retries = 0; ; retries++) {
    if ((await promptVerifyFix(originalCommand)) === 'skip') return 0;

    renderVerifyHeader(originalCommand);
    const verification = await runCommand(originalCommand);
    renderVerifyResult(verification.exitCode, verification.durationMs);
    if (verification.exitCode === 0) return 0;

    // Still failing: either stop here, or diagnose the new output once more.
    if (retries >= MAX_VERIFY_RETRIES || !(await promptRetryDiagnosis())) {
      return verification.exitCode;
    }

    const outcome = await diagnose(verification, options);
    // Exit with the latest code whenever the user did not run a successful fix.
    if (outcome.kind !== 'ran' || outcome.exitCode !== 0) return verification.exitCode;
  }
}

/** Diagnose a failed command and, when a fix succeeded on an interactive terminal, verify it. */
async function handleFailure(
  commandResult: CommandResult,
  options: DiagnoseOptions,
): Promise<void> {
  const outcome = await diagnose(commandResult, options);
  // Verify only after a fix command actually ran and succeeded, on a fully
  // interactive terminal. Piped stdin/stdout never reach this prompt.
  if (
    outcome.kind === 'ran' &&
    outcome.exitCode === 0 &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true
  ) {
    process.exitCode = await verifyFix(commandResult.command, options);
  }
}

async function main(cmd: string[], options: DiagnoseOptions): Promise<void> {
  if (cmd.length > 0) {
    const result = await runCommand(joinCommand(cmd));
    if (result.exitCode !== 0) {
      await handleFailure(result, options);
    }
    return;
  }

  if (process.stdin.isTTY) {
    program.outputHelp();
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const stdinText = Buffer.concat(chunks).toString('utf8');

  if (stdinText.trim().length === 0) {
    console.error(chalk.yellow('未收到任何输入。用法：ep <command> 或 cat error.log | ep'));
    process.exitCode = 1;
    return;
  }

  // No verification loop for piped input: there is no original command to re-run.
  await diagnose(
    {
      command: '(piped stdin)',
      exitCode: 1,
      stdout: '',
      stderr: stdinText,
      durationMs: 0,
    },
    options,
  );
}

/** Print the generated hook script for `ep hook <shell>` with no extra chrome. */
function runHook(shell: string): void {
  try {
    const script = generateHookScript(shell);
    process.stdout.write(script.endsWith('\n') ? script : `${script}\n`);
  } catch {
    console.error(chalk.red(`不支持的 Shell: ${shell}`));
    console.error(`支持的 Shell: ${SUPPORTED_HOOK_SHELLS.join(', ')}`);
    process.exitCode = 1;
  }
}

interface RecordCommandOptions {
  exitCode?: string;
  cwd?: string;
  cmd?: string;
  cmdB64?: string;
  shell?: string;
  clear?: boolean;
}

/** Internal hook callback: persist or clear the current session's failure record. */
function runRecord(options: RecordCommandOptions): void {
  try {
    if (options.clear === true) {
      clearFailedCommand();
      return;
    }

    const exitCode = Number(options.exitCode);
    if (!Number.isInteger(exitCode)) return;

    let command = '';
    if (typeof options.cmdB64 === 'string' && options.cmdB64.length > 0) {
      command = Buffer.from(options.cmdB64, 'base64').toString('utf8');
    } else if (typeof options.cmd === 'string') {
      command = options.cmd;
    }
    if (command.trim().length === 0) return;

    const cwd =
      typeof options.cwd === 'string' && options.cwd.trim().length > 0
        ? options.cwd
        : process.cwd();
    const record: FailedCommandRecord = {
      command,
      exitCode,
      cwd,
      timestamp: Date.now(),
    };
    if (typeof options.shell === 'string' && options.shell.trim().length > 0) {
      record.shell = options.shell.trim();
    }
    saveFailedCommand(record);
  } catch {
    // Never let an internal hook failure print into the user's shell prompt.
  }
}

interface FixOptions {
  allowSensitive?: boolean;
  yes?: boolean;
}

function isExistingDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function sameDirectory(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function printNoFailedRecord(): void {
  const hookShell = process.env.SHELL?.includes('zsh') ? 'zsh' : 'bash';
  const hookLine =
    process.platform === 'win32'
      ? 'Invoke-Expression (& ep hook pwsh)'
      : `eval "$(ep hook ${hookShell})"`;
  console.error(chalk.yellow('未找到最近的失败命令记录。'));
  console.error(chalk.yellow('请在终端中执行以下一行命令启用 Shell 钩子，然后重新运行失败的命令：'));
  console.error(chalk.cyan(`  ${hookLine}`));
}

/** Recall the last failed command, re-run it after confirmation, then diagnose. */
async function runFix(options: FixOptions = {}): Promise<void> {
  const entry = loadLastFailedCommandEntry();
  if (!entry) {
    printNoFailedRecord();
    process.exitCode = 1;
    return;
  }

  const record = entry.record;
  const risk = assessRisk(record.command);

  const currentCwd = process.cwd();
  const recordCwd = record.cwd;
  const recordCwdExists = isExistingDirectory(recordCwd);
  if (!sameDirectory(currentCwd, recordCwd)) {
    console.log(chalk.gray(`当前目录：${currentCwd}`));
    console.log(chalk.gray(`原执行目录：${recordCwd}${recordCwdExists ? '' : '（已不存在）'}`));
    if (recordCwdExists) {
      console.log(chalk.yellow(`当前目录与失败命令执行目录不同，将在原目录复现：${recordCwd}`));
      try {
        process.chdir(recordCwd);
      } catch {
        console.log(chalk.yellow(`无法切换到原目录，将在当前目录复现：${currentCwd}`));
      }
    } else {
      console.log(chalk.yellow(`原执行目录已不存在，将在当前目录复现：${currentCwd}`));
    }
  }

  renderFixTarget(record, risk);

  if (options.yes !== true) {
    if (process.stdin.isTTY !== true) {
      console.error(chalk.yellow('当前终端不支持交互确认，未重新运行命令。'));
      console.error(chalk.gray('请在交互式终端中运行，或追加 --yes 直接复现该命令。'));
      process.exitCode = 1;
      return;
    }

    const { confirmed } = await prompts(
      {
        type: 'confirm',
        name: 'confirmed',
        message: '是否重新运行上述命令以捕获完整报错并开始排错？',
        initial: risk.riskLevel !== 'high',
      },
      { onCancel: () => false },
    );
    if (confirmed !== true) {
      console.log(chalk.gray('已取消。'));
      return;
    }
  }

  const reproduced = await runCommand(record.command);
  if (reproduced.exitCode === 0) {
    console.log(chalk.green('命令本次复现已成功，无需修复。'));
    clearFailedCommandEntry(entry);
    process.exitCode = 0;
    return;
  }

  await handleFailure(reproduced, { allowSensitive: options.allowSensitive === true });
  if (process.exitCode === 0) {
    clearFailedCommandEntry(entry);
  }
}

const program = new Command()
  .name('ep')
  .description('An AI-powered CLI debugging agent that captures terminal errors and proposes safe fixes.')
  // Everything after `ep` belongs to the wrapped command, including short/long options.
  .enablePositionalOptions()
  .passThroughOptions()
  .allowUnknownOption()
  .option('--allow-sensitive', '允许 Agent 读取 .env、密钥等敏感文件（外发仍会自动脱敏）');

program.command('init').description('交互式配置 API Key、Base URL、模型与最大步数').action(runInit);

program
  .command('hook <shell>')
  .description('输出指定 Shell 的钩子初始化脚本（pwsh / powershell / bash / zsh）')
  .action(runHook);

program
  .command('fix')
  .description('回溯并重新执行最近一次失败的命令，进入排错流程')
  .option('--allow-sensitive', '允许 Agent 读取 .env、密钥等敏感文件（外发仍会自动脱敏）')
  .option('-y, --yes', '跳过复现确认，直接重新运行失败命令')
  .action(async (options: FixOptions, command: Command) => {
    const globals = command.optsWithGlobals() as { allowSensitive?: boolean };
    await runFix({
      allowSensitive: options.allowSensitive === true || globals.allowSensitive === true,
      yes: options.yes === true,
    });
  });

program
  .command('__record', { hidden: true })
  .description('（内部命令）记录失败命令')
  .option('--exit-code <n>', '命令退出码')
  .option('--cwd <dir>', '命令执行目录')
  .option('--cmd <str>', '失败命令文本')
  .option('--cmd-b64 <str>', 'Base64 编码的失败命令文本')
  .option('--shell <name>', 'Shell 名称')
  .option('--clear', '清除当前会话的失败记录')
  .action(runRecord);

program.arguments('[cmd...]').action((cmd: string[], options: { allowSensitive?: boolean }) =>
  main(cmd, { allowSensitive: options.allowSensitive === true }),
);

// With pass-through options, `--version` would be wrapped as a command; intercept it here.
// A leading `--` (optionally after `--allow-sensitive`) forces wrapped-command mode,
// so `ep -- fix` / `ep -- hook` never reach the subcommands above.
const rawArgs = process.argv.slice(2);
const separatorIndex = rawArgs.indexOf('--');
const leadingArgs = separatorIndex === -1 ? null : rawArgs.slice(0, separatorIndex);
if (
  separatorIndex !== -1 &&
  leadingArgs !== null &&
  leadingArgs.every((token) => token === '--allow-sensitive')
) {
  await main(rawArgs.slice(separatorIndex + 1), {
    allowSensitive: leadingArgs.includes('--allow-sensitive'),
  });
} else if (process.argv[2] === '--version' || process.argv[2] === '-v') {
  console.log(VERSION);
} else {
  await program.parseAsync();
}
