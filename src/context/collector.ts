import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getExecutionShell } from '../runner.js';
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
 * Collect a lightweight snapshot of the environment: OS, shell, working
 * directory and the project marker files present in it.
 *
 * `shell` comes from the same resolver `runCommand` uses, so what the Agent is
 * told is always the shell that will actually execute its commands.
 */
export async function collectEnvContext(cwd: string = process.cwd()): Promise<EnvContext> {
  const resolvedCwd = path.resolve(cwd);
  const projectFiles = await findProjectFiles(resolvedCwd);

  return {
    os: `${os.platform()} ${os.release()}`,
    shell: getExecutionShell().name,
    cwd: resolvedCwd,
    projectFiles,
  };
}
