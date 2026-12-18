import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { collectEnvContext } from '../src/context/collector.js';
import { getExecutionShell, runCommand } from '../src/runner.js';

let root: string;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'errpilot-env-'));
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe('getExecutionShell and collectEnvContext', () => {
  test('reports the same shell that runCommand executes', async () => {
    const shell = getExecutionShell();
    const context = await collectEnvContext(root);

    assert.equal(context.shell, shell.name);

    if (process.platform === 'win32') {
      assert.equal(shell.name, 'cmd.exe');
      assert.match(shell.executable, /cmd(\.exe)?$/i);
    } else {
      assert.equal(shell.name, process.env.SHELL?.trim() || '/bin/sh');
      assert.equal(shell.executable, shell.name);
    }
  });

  test('collects os, resolved cwd and first-level project marker files', async () => {
    const projectDir = path.join(root, 'project');
    await mkdir(path.join(projectDir, 'sub'), { recursive: true });
    await writeFile(path.join(projectDir, 'package.json'), '{}');
    await writeFile(path.join(projectDir, 'tsconfig.json'), '{}');
    await writeFile(path.join(projectDir, 'Makefile'), 'all:');
    await writeFile(path.join(projectDir, 'Dockerfile'), 'FROM node:22');
    await writeFile(path.join(projectDir, 'notes.txt'), 'not a marker');
    await writeFile(path.join(projectDir, 'sub', 'package.json'), '{}');

    const context = await collectEnvContext(projectDir);

    assert.equal(context.os, `${os.platform()} ${os.release()}`);
    assert.equal(context.cwd, path.resolve(projectDir));
    assert.deepEqual(context.projectFiles, [
      'package.json',
      'tsconfig.json',
      'Makefile',
      'Dockerfile',
    ]);
  });

  test('returns empty projectFiles when the directory cannot be read', async () => {
    const missing = path.join(root, 'does-not-exist');
    const context = await collectEnvContext(missing);

    assert.equal(context.cwd, path.resolve(missing));
    assert.deepEqual(context.projectFiles, []);
  });
});

describe('runCommand', () => {
  test('captures exit code 0, stdout and timing for a successful command', async () => {
    const command = `node -e "console.log('hello stdout')"`;
    const result = await runCommand(command);

    assert.equal(result.command, command);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /hello stdout/);
    assert.equal(result.stderr, '');
    assert.equal(typeof result.durationMs, 'number');
    assert.ok(Number.isFinite(result.durationMs) && result.durationMs >= 0);
  });

  test('captures a non-zero exit code and stderr', async () => {
    const result = await runCommand(`node -e "console.error('boom stderr'); process.exit(7)"`);

    assert.equal(result.exitCode, 7);
    assert.match(result.stderr, /boom stderr/);
    assert.equal(result.stdout, '');
  });

  test('captures thrown errors and the non-zero exit code', async () => {
    const result = await runCommand(`node -e "throw new Error('test')"`);

    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /Error: test/);
  });

  test('keeps stdout and stderr separate', async () => {
    const result = await runCommand(
      `node -e "console.log('out-line'); console.error('err-line'); process.exit(3)"`,
    );

    assert.equal(result.exitCode, 3);
    assert.match(result.stdout, /out-line/);
    assert.equal(result.stdout.includes('err-line'), false);
    assert.match(result.stderr, /err-line/);
    assert.equal(result.stderr.includes('out-line'), false);
  });

  test('reports a plausible duration for slow commands', async () => {
    const result = await runCommand(`node -e "setTimeout(() => console.log('done'), 60)"`);

    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /done/);
    assert.ok(result.durationMs >= 30, `expected durationMs >= 30, got ${result.durationMs}`);
  });

  test('supports arguments containing spaces and quotes', async () => {
    const result = await runCommand(`node -e "console.log('a b c')"`);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /a b c/);
  });

  if (process.platform === 'win32') {
    test('Windows: executes commands through cmd.exe syntax', async () => {
      const comspec = await runCommand('echo %ComSpec%');
      assert.equal(comspec.exitCode, 0);
      assert.match(comspec.stdout, /cmd(\.exe)?/i);
      assert.equal(comspec.stdout.includes('%ComSpec%'), false);

      const math = await runCommand('set /a 2+3');
      assert.equal(math.exitCode, 0);
      assert.match(math.stdout, /5/);
    });
  } else {
    test('Unix: executes commands through the reported POSIX shell', async () => {
      const result = await runCommand('echo $((2+3))');
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout.trim(), '5');

      const shell = getExecutionShell();
      const context = await collectEnvContext(root);
      assert.equal(context.shell, shell.name);
    });
  }
});
