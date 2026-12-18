import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  formatRunStats,
  formatToolTrace,
  formatWelcomeBanner,
  renderRunStats,
  renderVerifyHeader,
  renderVerifyResult,
} from '../src/ui/renderer.js';
import type { AgentRunStats } from '../src/types.js';

const run = promisify(execFile);
const rendererUrl = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/ui/renderer.ts'),
).href;

/** ANSI SGR sequences; proves a string carries no colour. */
const ANSI = /\u{1B}\[[0-9;]*m/u;

function makeStats(overrides: Partial<AgentRunStats> = {}): AgentRunStats {
  return { steps: 3, durationMs: 2400, redactedCount: 0, ...overrides };
}

/**
 * Run `fn` with chalk forced to truecolor and stdout captured, so colour
 * output can be asserted even though the test runner's stdout is a pipe.
 * `process.stdout.write` is replaced on a typed temporary; restored in `finally`.
 */
async function captureStdout(fn: () => void): Promise<string> {
  const originalWrite = process.stdout.write;
  const originalLevel = chalk.level;
  const chunks: string[] = [];
  const write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = write;
  chalk.level = 3;
  try {
    fn();
  } finally {
    process.stdout.write = originalWrite;
    chalk.level = originalLevel;
  }
  return chunks.join('');
}

/** Evaluate a renderer expression in a fresh process with `NO_COLOR` set. */
async function evalWithoutColor(expression: string): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  const { stdout } = await run(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', expression],
    { env },
  );
  return stdout;
}

describe('formatWelcomeBanner', () => {
  const banner = stripVTControlCharacters(formatWelcomeBanner('0.2.0'));
  const lines = banner.split('\n');

  test('shows the version subtitle with a blank line above and below', () => {
    // blank line, four rows, blank line
    assert.equal(lines.length, 6);
    assert.equal(lines[0], '');
    assert.equal(lines.at(-1), '');
    // The subtitle sits to the right of the bird's feet on the last row.
    assert.equal(lines[4].slice(13), 'AI CLI Debugging Agent · v0.2.0');
  });

  test('aligns the 13-column bird and the three equal-width wordmark rows', () => {
    const [top, middle, bottom, subtitle] = lines.slice(1, 5);
    // The wordmark is ASCII block letters, so index 13 is the first letter cell.
    assert.deepEqual(
      [top[13], middle[13], bottom[13], subtitle[13]],
      ['█', '█', '▀', 'A'],
    );
    // Every wordmark row is the same display width, so the letters never skew.
    assert.equal(top.length, middle.length);
    assert.equal(top.length, bottom.length);
    assert.ok(top.length > 13);
  });

  test('paints the wordmark with the gradient when colour is enabled', async () => {
    let banner = '';
    await captureStdout(() => {
      banner = formatWelcomeBanner('0.2.0');
    });
    assert.match(banner, /\u{1B}\[38;2;/u);
  });
});

describe('formatToolTrace', () => {
  test('read_file shows the path and line range', () => {
    assert.equal(
      formatToolTrace('read_file', { path: 'src/index.ts', start_line: 10, end_line: 50 }),
      '已读取 src/index.ts (10-50)',
    );
  });

  test('read_file accepts camelCase and string line arguments', () => {
    assert.equal(
      formatToolTrace('read_file', { path: 'a.ts', startLine: '2', endLine: 4 }),
      '已读取 a.ts (2-4)',
    );
  });

  test('read_file shows only the path when line numbers are missing or invalid', () => {
    assert.equal(formatToolTrace('read_file', { path: 'a.ts' }), '已读取 a.ts');
    assert.equal(formatToolTrace('read_file', { path: 'a.ts', start_line: 'x' }), '已读取 a.ts');
    assert.equal(formatToolTrace('read_file', { path: 'a.ts', end_line: 4 }), '已读取 a.ts');
  });

  test('list_dir defaults to the project root', () => {
    assert.equal(formatToolTrace('list_dir', { path: 'src' }), '已列出目录 src');
    assert.equal(formatToolTrace('list_dir', {}), '已列出目录 .');
    assert.equal(formatToolTrace('list_dir', { path: '   ' }), '已列出目录 .');
  });

  test('search_text shows the query and scope, defaulting the scope to "."', () => {
    assert.equal(formatToolTrace('search_text', { query: 'foo' }), '已搜索 "foo" (.)');
    assert.equal(formatToolTrace('search_text', { query: 'foo', path: 'src' }), '已搜索 "foo" (src)');
  });

  test('search_text truncates long queries and collapses whitespace', () => {
    assert.equal(
      formatToolTrace('search_text', { query: 'x'.repeat(200) }),
      `已搜索 "${'x'.repeat(60)}…" (.)`,
    );
    assert.equal(formatToolTrace('search_text', { query: 'x'.repeat(60) }), `已搜索 "${'x'.repeat(60)}" (.)`);
    assert.equal(formatToolTrace('search_text', { query: '  a\n\t b  ' }), '已搜索 "a b" (.)');
  });

  test('unknown read-only tools fall back to 已调用 <tool>', () => {
    assert.equal(formatToolTrace('some_new_tool', {}), '已调用 some_new_tool');
  });

  test('non-investigation tools leave no trace line', () => {
    assert.equal(formatToolTrace('propose_command', { command: 'npm i' }), null);
    assert.equal(formatToolTrace('run_command', { command: 'npm i' }), null);
  });
});

describe('formatRunStats', () => {
  test('shows steps, tokens and seconds', () => {
    assert.equal(
      stripVTControlCharacters(formatRunStats(makeStats({ totalTokens: 1204 }))),
      '3 步 · 1,204 tokens · 2.4s',
    );
  });

  test('omits the token segment when totalTokens is not reported', () => {
    const line = stripVTControlCharacters(formatRunStats(makeStats()));
    assert.equal(line, '3 步 · 2.4s');
    assert.doesNotMatch(line, /undefined|NaN|0 tokens/);
  });

  test('omits tokens when totalTokens is not a finite number', () => {
    assert.equal(
      stripVTControlCharacters(formatRunStats(makeStats({ totalTokens: Number.NaN }))),
      '3 步 · 2.4s',
    );
  });

  test('appends the redaction note only when something was redacted', () => {
    assert.equal(stripVTControlCharacters(formatRunStats(makeStats({ redactedCount: 0 }))), '3 步 · 2.4s');
    assert.equal(
      stripVTControlCharacters(formatRunStats(makeStats({ redactedCount: 2 }))),
      '3 步 · 2.4s · 已脱敏 2 处敏感信息',
    );
  });

  test('uses truecolor #D69153 for the redaction note when colour is enabled', () => {
    const originalLevel = chalk.level;
    chalk.level = 3;
    try {
      // 214,145,83 is #D69153.
      assert.match(
        formatRunStats(makeStats({ redactedCount: 1 })),
        /\u{1B}\[38;2;214;145;83m · 已脱敏 1 处敏感信息/u,
      );
    } finally {
      chalk.level = originalLevel;
    }
  });

  test('switches between milliseconds and one-decimal seconds at 1000ms', () => {
    const plain = (durationMs: number) =>
      stripVTControlCharacters(formatRunStats(makeStats({ durationMs })));
    assert.equal(plain(0), '3 步 · 0ms');
    assert.equal(plain(420), '3 步 · 420ms');
    assert.equal(plain(999), '3 步 · 999ms');
    assert.equal(plain(1000), '3 步 · 1.0s');
    assert.equal(plain(61_500), '3 步 · 61.5s');
  });
});

describe('render helpers', () => {
  test('renderRunStats prints the formatted line', async () => {
    const out = await captureStdout(() => renderRunStats(makeStats({ totalTokens: 10 })));
    assert.equal(stripVTControlCharacters(out), '3 步 · 10 tokens · 2.4s\n');
  });

  test('renderRunStats prints nothing when stats is missing', async () => {
    assert.equal(await captureStdout(() => renderRunStats(undefined)), '');
  });

  test('renderVerifyResult is green on success and red on failure', async () => {
    const ok = await captureStdout(() => renderVerifyResult(0, 1500));
    assert.equal(stripVTControlCharacters(ok), '✔ 验证通过（耗时 1.5s）\n');
    assert.match(ok, /\u{1B}\[32m/u);

    const failed = await captureStdout(() => renderVerifyResult(3, 250));
    assert.equal(stripVTControlCharacters(failed), '✖ 验证未通过（退出码 3，耗时 250ms）\n');
    assert.match(failed, /\u{1B}\[31m/u);
  });

  test('renderVerifyHeader shows the original command', async () => {
    const out = await captureStdout(() => renderVerifyHeader('npm run build'));
    const lines = stripVTControlCharacters(out).split('\n');
    assert.equal(lines[0], '');
    assert.equal(lines[2], '复验  npm run build');
    assert.equal(lines[3], '');
  });
});

describe('NO_COLOR', () => {
  test('formatWelcomeBanner leaves no ANSI escape', async () => {
    const banner = await evalWithoutColor(
      `import { formatWelcomeBanner } from ${JSON.stringify(rendererUrl)};
       process.stdout.write(JSON.stringify(formatWelcomeBanner('0.2.0')));`,
    );
    assert.doesNotMatch(banner, ANSI);
    assert.match(JSON.parse(banner), /v0\.2\.0/);
  });

  test('formatRunStats leaves no ANSI escape', async () => {
    const line = await evalWithoutColor(
      `import { formatRunStats } from ${JSON.stringify(rendererUrl)};
       process.stdout.write(JSON.stringify(formatRunStats({ steps: 1, durationMs: 5, totalTokens: 2, redactedCount: 1 })));`,
    );
    assert.doesNotMatch(line, ANSI);
    assert.equal(JSON.parse(line), '1 步 · 2 tokens · 5ms · 已脱敏 1 处敏感信息');
  });
});
