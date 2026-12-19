import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getExecutionShell } from '../src/runner.js';
import type { CommandResult } from '../src/types.js';

/** Exit code reported when a command exceeds its timeout. */
export const TIMEOUT_EXIT_CODE = 124;

/**
 * Create an isolated workspace under the OS temp directory. Nothing is ever
 * written inside the repository: every case fixture, fix command and
 * re-run executes with this directory as `cwd`.
 */
export async function createWorkspace(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'errpilot-eval-'));
}

/**
 * Remove a workspace. `force` keeps cleanup idempotent and the retries absorb
 * Windows `EBUSY` / `ENOTEMPTY` errors from a file handle that is still closing.
 */
export async function removeWorkspace(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** Write fixture files, creating parent directories as needed. */
export async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(dir, ...relativePath.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
}

/**
 * Run a shell command in `dir` through the same shell errpilot uses for
 * wrapped commands (`getExecutionShell`), without echoing its output and
 * without an inherited stdin, and kill it when it exceeds `timeoutMs`.
 *
 * The deadline is tracked here rather than via spawn's `timeout` option: the
 * child process's `'timeout'` event is unreliable on Windows, so the signal
 * on `'close'` is what marks a run as timed out.
 */
export function execIn(command: string, dir: string, timeoutMs: number): Promise<CommandResult> {
  // Executor form: the project targets lib ES2022, where Promise.withResolvers is unavailable.
  return new Promise<CommandResult>((resolve) => {
    const startedAt = performance.now();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let deadlineExceeded = false;

    const finish = (exitCode: number, extraStderr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (extraStderr) stderr = stderr ? `${stderr}\n${extraStderr}` : extraStderr;
      resolve({
        command,
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr,
        durationMs: Math.round(performance.now() - startedAt),
      });
    };

    let child;
    try {
      child = spawn(command, {
        shell: getExecutionShell().executable,
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(1, error instanceof Error ? error.message : String(error));
      return;
    }

    const timer = setTimeout(() => {
      deadlineExceeded = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      finish(1, error instanceof Error ? error.message : String(error));
    });
    child.on('close', (code) => {
      if (deadlineExceeded) {
        finish(TIMEOUT_EXIT_CODE, `command timed out after ${timeoutMs} ms`);
      } else {
        finish(code ?? 1);
      }
    });
  });
}

/** Run `promise` but reject once `timeoutMs` elapses. */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
