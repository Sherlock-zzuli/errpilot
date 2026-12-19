import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(projectRoot, 'dist', 'cli.js');
const VERSION = (
  JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string }
).version;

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
function runCli(
  args: string[],
  input?: string,
  extraEnv: Record<string, string> = {},
): Promise<CliRunResult> {
  const timeoutMs = 15_000;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: projectRoot,
      env: { ...cliEnv, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ep ${args.join(' ')}`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    });

    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

async function makeHistoryDir(): Promise<string> {
  return mkdtemp(path.join(fakeHome, 'history-'));
}

function encodeCommand(command: string): string {
  return Buffer.from(command, 'utf8').toString('base64');
}

async function recordFailure(
  historyDir: string,
  command: string,
  exitCode: number,
  options: { sessionId: string; cwd?: string; shell?: string },
): Promise<CliRunResult> {
  const args = [
    '__record',
    '--exit-code',
    String(exitCode),
    '--cwd',
    options.cwd ?? projectRoot,
    '--cmd-b64',
    encodeCommand(command),
  ];
  if (options.shell) args.push('--shell', options.shell);
  return runCli(args, undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: options.sessionId,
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

test('hook pwsh prints the PowerShell hook script to stdout and exits 0', async () => {
  const result = await runCli(['hook', 'pwsh']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /__errpilot_hook_loaded/);
  assert.match(result.stdout, /Get-History -Count 1/);
  assert.match(result.stdout, /\$env:ERRPILOT_SESSION_ID = "pwsh-\$PID"/);
});

test('hook bash prints the Bash hook script to stdout and exits 0', async () => {
  const result = await runCli(['hook', 'bash']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /__errpilot_prompt_command/);
  assert.match(result.stdout, /fc -ln -1/);
  assert.match(result.stdout, /PROMPT_COMMAND/);
});

test('hook zsh prints the Zsh hook script to stdout and exits 0', async () => {
  const result = await runCli(['hook', 'zsh']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /add-zsh-hook/);
  assert.match(result.stdout, /__errpilot_precmd/);
  assert.match(result.stdout, /__errpilot_preexec/);
});

test('hook with an unsupported shell prints the supported list to stderr and exits 1', async () => {
  const result = await runCli(['hook', 'fish']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /fish/);
  assert.match(result.stderr, /pwsh/);
  assert.match(result.stderr, /powershell/);
  assert.match(result.stderr, /bash/);
  assert.match(result.stderr, /zsh/);
});

test('--help hides the internal __record command', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.exitCode, 0);
  assert.doesNotMatch(result.stdout, /__record/);
  assert.match(result.stdout, /hook <shell>/);
  assert.match(result.stdout, /fix \[options\]/);
});

test('__record --cmd-b64 writes a record that ep fix reads back', async () => {
  const historyDir = await makeHistoryDir();
  const sessionId = 'cli-read-record';
  const command = 'node -e "process.exit(3)"';

  const recorded = await recordFailure(historyDir, command, 7, {
    sessionId,
    shell: 'bash',
  });
  assert.equal(recorded.exitCode, 0);
  assert.equal(recorded.stdout.trim(), '');
  assert.equal(recorded.stderr.trim(), '');

  const fixResult = await runCli(['fix'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: sessionId,
  });
  assert.equal(fixResult.exitCode, 1);
  assert.match(fixResult.stdout, /回溯命令/);
  assert.ok(fixResult.stdout.includes('node -e'));
  assert.ok(fixResult.stdout.includes('process.exit(3)'));
  assert.match(fixResult.stdout, /原退出码/);
  assert.match(fixResult.stdout, /7/);
  assert.match(fixResult.stdout, /风险等级/);
  assert.match(fixResult.stdout, /LOW/);
  assert.match(fixResult.stderr, /--yes/);
});

test('__record --clear removes the current session record', async () => {
  const historyDir = await makeHistoryDir();
  const sessionId = 'cli-clear-record';
  await recordFailure(historyDir, 'node -e "process.exit(2)"', 2, { sessionId });
  assert.equal(existsSync(path.join(historyDir, `session-${sessionId}.json`)), true);

  const cleared = await runCli(['__record', '--clear'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: sessionId,
  });
  assert.equal(cleared.exitCode, 0);
  assert.equal(existsSync(path.join(historyDir, `session-${sessionId}.json`)), false);
});

test('ep fix without a record exits 1 with a friendly ep hook hint', async () => {
  const historyDir = await makeHistoryDir();
  const result = await runCli(['fix'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: 'no-record',
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /未找到最近的失败命令记录/);
  assert.match(result.stderr, /ep hook/);
});

test('ep fix in a non-TTY without --yes exits 1 without running the command', async () => {
  const historyDir = await makeHistoryDir();
  const sessionId = 'non-tty-fix';
  const marker = path.join(historyDir, 'marker.txt');
  const command = `node -e "require('fs').writeFileSync(process.env.ERRPILOT_MARKER_FILE, 'ran')"`;
  await recordFailure(historyDir, command, 5, { sessionId });

  const result = await runCli(['fix'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: sessionId,
    ERRPILOT_MARKER_FILE: marker,
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /--yes/);
  assert.match(result.stdout, /回溯命令/);
  assert.doesNotMatch(result.stdout, /无需修复/);
  assert.equal(existsSync(marker), false, 'the failed command must not run without --yes');
});

test('__record ignores blank commands and exits 0 silently', async () => {
  const historyDir = await makeHistoryDir();
  const result = await runCli(
    [
      '__record',
      '--exit-code',
      '1',
      '--cwd',
      projectRoot,
      '--cmd-b64',
      encodeCommand('   \n\t '),
      '--shell',
      'bash',
    ],
    undefined,
    { ERRPILOT_HISTORY_DIR: historyDir, ERRPILOT_SESSION_ID: 'blank-command' },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(existsSync(path.join(historyDir, 'session-blank-command.json')), false);
});

test('ep fix --yes reproduces in the recorded working directory when it still exists', async () => {
  const historyDir = await makeHistoryDir();
  const workDir = await mkdtemp(path.join(fakeHome, 'work-'));
  const command = `node -e "console.log(process.cwd())"`;
  await recordFailure(historyDir, command, 2, {
    sessionId: 'cwd-exists',
    cwd: workDir,
  });

  const result = await runCli(['fix', '--yes'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: 'cwd-exists',
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /将在原目录复现/);
  assert.ok(result.stdout.toLowerCase().includes(workDir.toLowerCase()));
  assert.match(result.stdout, /无需修复/);
});

test('ep fix --yes re-runs a command that now succeeds, clears the record and exits 0', async () => {
  const historyDir = await makeHistoryDir();
  const sessionId = 'yes-success';
  const command = `node -e "console.log('REPRO_FIXED_OK')"`;
  await recordFailure(historyDir, command, 9, { sessionId });

  const result = await runCli(['fix', '--yes'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: sessionId,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /REPRO_FIXED_OK/);
  assert.match(result.stdout, /无需修复/);
  assert.equal(existsSync(path.join(historyDir, `session-${sessionId}.json`)), false);

  const again = await runCli(['fix'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: sessionId,
  });
  assert.equal(again.exitCode, 1);
  assert.match(again.stderr, /未找到最近的失败命令记录/);
});

test('ep fix shows the HIGH risk warning and does not reproduce in a non-TTY', async () => {
  const historyDir = await makeHistoryDir();
  const sessionId = 'high-risk';
  await recordFailure(historyDir, 'rm -rf /', 1, { sessionId });

  const result = await runCli(['fix'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: sessionId,
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /HIGH/);
  assert.match(result.stdout, /安全警告/);
  assert.match(result.stderr, /--yes/);
});

test('ep fix falls back to the latest record when the current session has none', async () => {
  const historyDir = await makeHistoryDir();
  const command = `node -e "console.log('FALLBACK_OK')"`;
  await recordFailure(historyDir, command, 4, {
    sessionId: 'other-session',
    cwd: path.join(historyDir, 'deleted-cwd'),
  });

  const result = await runCli(['fix', '--yes'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: 'fresh-session',
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /原执行目录已不存在/);
  assert.match(result.stdout, /FALLBACK_OK/);
  assert.match(result.stdout, /无需修复/);
});

test('ep -- hook and ep -- fix stay wrapped commands instead of subcommands', async () => {
  const historyDir = await makeHistoryDir();
  const env = {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: 'passthrough',
  };

  const hookResult = await runCli(['--', 'hook'], undefined, env);
  assert.notEqual(hookResult.exitCode, 0);
  assert.doesNotMatch(hookResult.stdout, /__errpilot_hook_loaded/);
  assert.doesNotMatch(hookResult.stdout, /ERRPILOT_SESSION_ID/);

  const fixResult = await runCli(['--', 'fix'], undefined, env);
  assert.notEqual(fixResult.exitCode, 0);
  assert.doesNotMatch(
    `${fixResult.stdout}${fixResult.stderr}`,
    /未找到最近的失败命令记录/,
  );
  assert.doesNotMatch(fixResult.stdout, /回溯命令/);
  assert.doesNotMatch(fixResult.stdout, /__errpilot/);
});

test('ep --allow-sensitive -- fix also stays a wrapped command', async () => {
  const historyDir = await makeHistoryDir();
  const result = await runCli(['--allow-sensitive', '--', 'fix'], undefined, {
    ERRPILOT_HISTORY_DIR: historyDir,
    ERRPILOT_SESSION_ID: 'passthrough-flag',
  });
  assert.notEqual(result.exitCode, 0);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /未找到最近的失败命令记录/);
  assert.doesNotMatch(result.stdout, /回溯命令/);
});
