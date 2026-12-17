import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EnvContext } from '../types.js';

/** Project marker files we look for in the first level of `cwd`. */
const PROJECT_MARKER_FILES = [
  'package.json',
  'tsconfig.json',
  'pom.xml',
  'requirements.txt',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'Makefile',
  'Dockerfile',
] as const;

const MARKER_LOOKUP = new Map<string, string>(
  PROJECT_MARKER_FILES.map((file) => [file.toLowerCase(), file]),
);

/** Best-effort detection of the shell the user is currently running. */
function detectShell(): string {
  const env = process.env;

  if (process.platform === 'win32') {
    // Git Bash / MSYS2 / Cygwin terminals export SHELL even on Windows.
    if (env.SHELL) {
      return env.SHELL;
    }

    // PowerShell exports PSModulePath pointing at its module directories.
    if (env.PSModulePath && /powershell/i.test(env.PSModulePath)) {
      return /[\\/]PowerShell[\\/]\d+/i.test(env.PSModulePath) ? 'pwsh' : 'powershell';
    }

    return env.ComSpec ?? 'cmd.exe';
  }

  return env.SHELL ?? '/bin/sh';
}

/** Find project marker files (first level only) inside `cwd`. */
async function findProjectFiles(cwd: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(cwd, { withFileTypes: true });
  } catch {
    // Directory missing or unreadable: no project files to report.
    return [];
  }

  const found = new Map<string, string>(); // canonical marker -> actual file name
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const canonical = MARKER_LOOKUP.get(entry.name.toLowerCase());
    if (canonical) {
      found.set(canonical, entry.name);
    }
  }

  return PROJECT_MARKER_FILES.filter((file) => found.has(file)).map(
    (file) => found.get(file) as string,
  );
}

/**
 * Collect a lightweight snapshot of the environment: OS, current shell,
 * working directory and the project marker files present in it.
 */
export async function collectEnvContext(cwd: string = process.cwd()): Promise<EnvContext> {
  const resolvedCwd = path.resolve(cwd);
  const projectFiles = await findProjectFiles(resolvedCwd);

  return {
    os: `${os.platform()} ${os.release()}`,
    shell: detectShell(),
    cwd: resolvedCwd,
    projectFiles,
  };
}
