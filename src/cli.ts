#!/usr/bin/env node
import { Command } from 'commander';
import chalk from 'chalk';
import prompts from 'prompts';
import { loadConfig, saveConfig, CONFIG_PATH, DEFAULTS } from './config.js';
import { collectEnvContext } from './context/collector.js';
import { truncateLog } from './context/truncator.js';
import { runFixAgentDetailed, type AgentCallbacks, type FixAgentResult } from './agent/loop.js';
import { runCommand } from './runner.js';
import {
  createSpinner,
  renderAnalysis,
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

const VERSION = '0.1.0';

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

async function main(cmd: string[], options: DiagnoseOptions): Promise<void> {
  if (cmd.length > 0) {
    const result = await runCommand(joinCommand(cmd));
    if (result.exitCode !== 0) {
      const outcome = await diagnose(result, options);
      // Verify only after a fix command actually ran and succeeded, on a fully
      // interactive terminal. Piped stdin/stdout never reach this prompt.
      if (
        outcome.kind === 'ran' &&
        outcome.exitCode === 0 &&
        process.stdin.isTTY === true &&
        process.stdout.isTTY === true
      ) {
        process.exitCode = await verifyFix(result.command, options);
      }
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

const program = new Command()
  .name('ep')
  .description('An AI-powered CLI debugging agent that captures terminal errors and proposes safe fixes.')
  // Everything after `ep` belongs to the wrapped command, including short/long options.
  .enablePositionalOptions()
  .passThroughOptions()
  .allowUnknownOption()
  .option('--allow-sensitive', '允许 Agent 读取 .env、密钥等敏感文件（外发仍会自动脱敏）');

program.command('init').description('交互式配置 API Key、Base URL、模型与最大步数').action(runInit);

program.arguments('[cmd...]').action((cmd: string[], options: { allowSensitive?: boolean }) =>
  main(cmd, { allowSensitive: options.allowSensitive === true }),
);

// With pass-through options, `--version` would be wrapped as a command; intercept it here.
if (process.argv[2] === '--version' || process.argv[2] === '-v') {
  console.log(VERSION);
} else {
  await program.parseAsync();
}
