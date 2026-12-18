import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(projectRoot, 'dist', 'cli.js');
const VERSION = '0.1.0';

let fakeHome: string;
let cliEnv: NodeJS.ProcessEnv;
/** Script printing its own argv as JSON, so passthrough can be asserted exactly. */
let echoArgsScript: string;

interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

before(async () => {
  assert.ok(
    existsSync(cliPath),
    `dist/cli.js not found at ${cliPath}. Run "npm run build" (or "npm test") first.`,
  );

  fakeHome = await mkdtemp(path.join(os.tmpdir(), 'errpilot-cli-'));
  echoArgsScript = path.join(fakeHome, 'echo-args.js');
  // A file script is used instead of `node -e`: node's own `-e` parsing swallows
  // the argument right after the inline script, which would mask passthrough bugs.
  writeFileSync(echoArgsScript, "console.log('ok', JSON.stringify(process.argv.slice(2)))");
  cliEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  for (const key of Object.keys(cliEnv)) {
    if (key.toUpperCase().startsWith('ERRPILOT_')) delete cliEnv[key];
  }
});

after(async () => {
  if (fakeHome) await rm(fakeHome, { recursive: true, force: true });
});

/** Run the built CLI in a child process with an isolated HOME and piped stdio. */
function runCli(args: string[], input?: string): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: projectRoot,
      env: cliEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ exitCode: code, stdout, stderr }));

    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

test('--version prints the version and exits 0', async () => {
  const result = await runCli(['--version']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), VERSION);
});

test('-v prints the version and exits 0', async () => {
  const result = await runCli(['-v']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), VERSION);
});

test('--help prints usage and exits 0', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Usage: ep/);
  assert.match(result.stdout, /AI-powered CLI debugging agent/);
  assert.match(result.stdout, /init/);
});

test('--help documents --allow-sensitive', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /--allow-sensitive/);
  assert.match(result.stdout, /敏感文件/);
});

test('init --help prints the init command help and exits 0', async () => {
  const result = await runCli(['init', '--help']);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Usage: ep init/);
  assert.match(result.stdout, /交互式配置/);
});

test('passes through a wrapped command and its stdout', async () => {
  const result = await runCli(['node', '-v']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), process.version);
});

test('supports the -- separator before a wrapped command', async () => {
  const result = await runCli(['--', 'node', '-v']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), process.version);
});

test('--allow-sensitive before a wrapped command is consumed by ep, not forwarded', async () => {
  const result = await runCli([
    '--allow-sensitive',
    'node',
    '-e',
    "console.log('ok', JSON.stringify(process.argv.slice(2)))",
  ]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'ok []');
});

test('--allow-sensitive works with the -- separator', async () => {
  const result = await runCli(['--allow-sensitive', '--', 'node', '-v']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), process.version);
});

test('--allow-sensitive -- node -e prints ok and exits 0', async () => {
  const result = await runCli([
    '--allow-sensitive',
    '--',
    'node',
    '-e',
    "console.log('ok')",
  ]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'ok');
});

test('a wrapped command keeps its own options after the first operand', async () => {
  const result = await runCli(['node', echoArgsScript, '--verbose', '-q']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'ok ["--verbose","-q"]');
});

test('npm-style "run build -- --watch" reaches the wrapped command intact', async () => {
  const result = await runCli(['node', echoArgsScript, 'run', 'build', '--', '--watch']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'ok ["run","build","--","--watch"]');
});

test('--allow-sensitive is consumed by ep while later options still pass through', async () => {
  const result = await runCli(['--allow-sensitive', 'node', echoArgsScript, '--watch', '--allow-sensitive']);
  assert.equal(result.exitCode, 0);
  // Only the leading flag belongs to ep; the one after the operand is the command's.
  assert.equal(result.stdout.trim(), 'ok ["--watch","--allow-sensitive"]');
});

test('empty piped stdin exits non-zero with a usage hint', async () => {
  const result = await runCli([], '');
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /未收到任何输入/);
});

test('empty piped stdin with --allow-sensitive still exits non-zero with a usage hint', async () => {
  const result = await runCli(['--allow-sensitive'], '');
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /未收到任何输入/);
});

test('piped mode with --allow-sensitive and no config propagates exit code 1', async () => {
  const result = await runCli(['--allow-sensitive'], 'Error: boom\n');
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /未找到有效配置/);
});

test('whitespace-only piped stdin exits non-zero with a usage hint', async () => {
  const result = await runCli([], '   \n\t  ');
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /未收到任何输入/);
});

test('propagates a wrapped command exit code when no config is available', async () => {
  const result = await runCli(['node', '-e', 'process.exit(3)']);
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /未找到有效配置/);
});

test('a failing wrapped command with --allow-sensitive still propagates its exit code', async () => {
  const result = await runCli(['--allow-sensitive', 'node', '-e', 'process.exit(3)']);
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /未找到有效配置/);
});
