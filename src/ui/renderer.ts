import chalk from 'chalk';
import ora, { type Ora } from 'ora';
import { MAX_LINES_PER_READ } from '../tools/fs.js';
import type { ProposedCommand } from '../types.js';

export type Proposal = ProposedCommand & { warning?: string };

const RISK_STYLE: Record<ProposedCommand['riskLevel'], (text: string) => string> = {
  high: chalk.red.bold,
  medium: chalk.yellow.bold,
  low: chalk.green.bold,
};

/** Spinner shown while the agent is working; disabled on non-TTY streams. */
export function createSpinner(text: string): Ora {
  return ora({ text, isEnabled: process.stderr.isTTY === true });
}

/**
 * Print the agent's proposal as a compact, copy-friendly block.
 *
 * No box-drawing frame: terminal columns differ per CJK font and a right-hand
 * border would misalign. Indentation and rules keep it readable and leave the
 * command on its own line so it can be selected and copied cleanly.
 */
export function renderProposal(proposal: Proposal): void {
  const rule = chalk.gray('─'.repeat(56));
  const out: string[] = [
    '',
    rule,
    `${chalk.bold('根因')}  ${proposal.explanation}`,
    '',
    chalk.bold('建议执行'),
    `  ${chalk.cyan.bold(proposal.command)}`,
    '',
    `${chalk.bold('风险等级')}  ${formatRisk(proposal.riskLevel)}`,
  ];

  if (proposal.warning) {
    out.push('', `${chalk.red.bold('⚠ 安全警告')}  ${chalk.red(proposal.warning)}`);
  }

  out.push(rule);
  console.log(out.join('\n'));
}

function formatRisk(level: ProposedCommand['riskLevel']): string {
  return RISK_STYLE[level](level.toUpperCase());
}

function toLineNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\s*-?\d+\s*$/.test(value)) return Number.parseInt(value, 10);
  return null;
}

/**
 * Human-readable trace for a read-only investigation tool, e.g.
 * `已读取 tmp-bug.mjs (1-120)` or `已列出目录 .`. Returns `null` for tools
 * that should not leave a trace line.
 */
export function formatToolTrace(name: string, args: Record<string, unknown>): string | null {
  const pathArg =
    typeof args.path === 'string' && args.path.trim().length > 0 ? args.path.trim() : null;

  if (name === 'read_file') {
    const start = Math.max(1, toLineNumber(args.start_line ?? args.startLine) ?? 1);
    const end = toLineNumber(args.end_line ?? args.endLine) ?? start + MAX_LINES_PER_READ - 1;
    return `已读取 ${pathArg ?? '(未知文件)'} (${start}-${end})`;
  }

  if (name === 'list_dir') {
    return `已列出目录 ${pathArg ?? '.'}`;
  }

  return null;
}

/**
 * Print a low-key grey trace line above the spinner so the user can see which
 * read-only tools the agent actually invoked. The spinner is stopped first so
 * the line lands on a clean row, then restarted without leaving ghost frames.
 */
export function renderToolTrace(
  name: string,
  args: Record<string, unknown>,
  spinner?: Ora,
): void {
  const trace = formatToolTrace(name, args);
  if (!trace) return;

  const wasSpinning = spinner?.isSpinning === true;
  if (wasSpinning) spinner?.stop();
  console.log(chalk.dim(`  ↳ ${trace}`));
  if (wasSpinning) spinner?.start();
}

/** Print the agent's plain-text diagnosis when it produced no command proposal. */
export function renderAnalysis(analysis: string): void {
  const body = analysis.trim();
  if (body.length === 0) return;

  const rule = chalk.gray('─'.repeat(56));
  console.log(['', rule, chalk.bold('诊断分析'), '', body, '', rule].join('\n'));
}
