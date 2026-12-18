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

/** Mascot palette, taken from the pixel-art bird in `assets/mascot.png`. */
const MASCOT = {
  cap: '#9A6B46',
  lens: '#6CB8DC',
  beak: '#D69153',
  wing: '#6893A0',
  feet: '#B57B48',
  subtitle: '#7A8B94',
  version: '#A3B5BE',
} as const;

/** Block-letter `ERRPILOT`, three rows. Every row is the same display width. */
const WORDMARK = [
  '█▀▀ █▀█ █▀█ █▀█ █ █   █▀█ ▀█▀',
  '█▀▀ █▀▄ █▀▄ █▀▀ █ █   █ █  █ ',
  '▀▀▀ ▀ ▀ ▀ ▀ ▀   ▀ ▀▀▀ ▀▀▀  ▀ ',
];

/** Colour stops of the horizontal gradient across the wordmark. */
const GRADIENT = ['#5D8F9E', '#7DB3A8', '#D69153'] as const;

const BIRD_WIDTH = 13;

function hexToRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

/**
 * Paint `text` with a horizontal linear gradient across the three colour
 * stops: `t = idx / Math.max(1, text.length - 1)` picks the position, and the
 * colour is interpolated between the two neighbouring stops. Spaces are left
 * unpainted so the terminal background shows through the letter gaps.
 */
function gradient(text: string): string {
  const stops = GRADIENT.map(hexToRgb);
  const last = Math.max(1, text.length - 1);
  return [...text]
    .map((char, idx) => {
      if (char === ' ') return char;
      const t = (idx / last) * (stops.length - 1);
      const segment = Math.min(stops.length - 2, Math.floor(t));
      const [r0, g0, b0] = stops[segment];
      const [r1, g1, b1] = stops[segment + 1];
      const local = t - segment;
      return chalk.rgb(
        Math.round(r0 + (r1 - r0) * local),
        Math.round(g0 + (g1 - g0) * local),
        Math.round(b0 + (b1 - b0) * local),
      )(char);
    })
    .join('');
}

/**
 * Build the `ep init` welcome banner: a 13-column mascot bird on the left,
 * the gradient `ERRPILOT` wordmark on the right, and a version subtitle on
 * the last row. One blank line above and below; no trailing newline.
 */
export function formatWelcomeBanner(version: string): string {
  const cap = chalk.hex(MASCOT.cap);
  const lens = chalk.hex(MASCOT.lens);
  const beak = chalk.hex(MASCOT.beak);
  const wing = chalk.hex(MASCOT.wing);

  const birdRows = [
    `   ${cap('.___.')}     `,
    `  ${lens('(O)')}${beak('v')}${lens('(O)')}    `,
    ` ${wing('/(')}     ${wing(')\\')}   `,
    `   ${chalk.hex(MASCOT.feet)('^   ^')}     `,
  ];

  return [
    '',
    ...WORDMARK.map((line, row) => `${birdRows[row].padEnd(BIRD_WIDTH)}${gradient(line)}`),
    `${birdRows[3].padEnd(BIRD_WIDTH)}${chalk.hex(MASCOT.subtitle)('AI CLI Debugging Agent · ')}${chalk.hex(MASCOT.version)(`v${version}`)}`,
    '',
  ].join('\n');
}

/**
 * Print the `ep init` welcome banner. Called only after the TTY check in the
 * init wizard, so it never appears in debugging, pipe or `--version` output.
 */
export function renderWelcomeBanner(version: string): void {
  console.log(formatWelcomeBanner(version));
}
