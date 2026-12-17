import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { CommandResult } from './types.js';

/**
 * Execute a shell command via `spawn(..., { shell: true })`.
 *
 * - stdout/stderr are streamed to the current terminal in real time so the
 *   user sees normal output, while a full copy is buffered in memory.
 * - Non-zero exit codes resolve normally (they are part of the result, not
 *   an exceptional condition).
 * - The process's stdin is inherited so interactive commands still work.
 */
export function runCommand(command: string): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    const startedAt = performance.now();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (exitCode: number, extraStderr?: string): void => {
      if (settled) return;
      settled = true;

      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (extraStderr) {
        stderr = stderr ? `${stderr}\n${extraStderr}` : extraStderr;
      }

      resolve({
        command,
        exitCode,
        stdout,
        stderr,
        durationMs: Math.round(performance.now() - startedAt),
      });
    };

    let child;
    try {
      child = spawn(command, {
        shell: true,
        stdio: ['inherit', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(1, error instanceof Error ? error.message : String(error));
      return;
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      process.stdout.write(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      process.stderr.write(chunk);
    });

    child.on('error', (error) => {
      finish(1, error.message);
    });

    child.on('close', (code, signal) => {
      if (code !== null) {
        finish(code);
      } else {
        finish(1, `Process terminated by signal ${signal ?? 'unknown'}`);
      }
    });
  });
}
