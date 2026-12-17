import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { CommandResult } from './types.js';

export interface ExecutionShell {
  /** Shell name reported to the Agent via `EnvContext.shell`. */
  name: string;
  /** Shell executable passed to `spawn`'s `shell` option. */
  executable: string;
}

/**
 * Single source of truth for which shell executes commands.
 *
 * - Windows: always `cmd.exe` (ComSpec). `cli.ts` quotes argv tokens with
 *   cmd.exe rules (`""` escaping), and handing the command to PowerShell would
 *   conflict with that quoting plus add startup and encoding overhead. The
 *   reported shell is `cmd.exe` even when errpilot itself was launched from
 *   PowerShell or Git Bash, so the Agent only ever generates syntax that the
 *   executing shell understands.
 * - Unix: the user's `$SHELL` (falling back to `/bin/sh`), used both for
 *   spawning and for reporting.
 */
export function getExecutionShell(): ExecutionShell {
  if (process.platform === 'win32') {
    return {
      name: 'cmd.exe',
      executable: process.env.ComSpec || 'cmd.exe',
    };
  }

  const shell = process.env.SHELL?.trim() || '/bin/sh';
  return { name: shell, executable: shell };
}

/**
 * Execute a shell command through {@link getExecutionShell}.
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
        shell: getExecutionShell().executable,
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
