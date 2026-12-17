import chalk from 'chalk';
import ora, { type Ora } from 'ora';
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
