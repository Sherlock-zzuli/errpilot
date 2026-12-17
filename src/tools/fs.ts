import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/** Maximum number of lines returned by a single read_file call. */
export const MAX_LINES_PER_READ = 120;

/** Entries ignored when listing a directory. */
const IGNORED_ENTRIES = new Set(['node_modules', '.git', 'dist', 'target', '__pycache__']);

interface ResolvedTarget {
  root: string;
  absolute: string;
  inside: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve `inputPath` against `root` and check that it stays inside `root`.
 *
 * Uses `path.resolve` + `path.relative`: a result that starts with `..` or is
 * absolute means the target escaped the project root. On Windows this also
 * handles drive letters and case-insensitive paths correctly (`path.relative`
 * is case-insensitive on win32, and a different drive yields an absolute path).
 */
function resolveTarget(inputPath: string, cwd: string): ResolvedTarget {
  const root = path.resolve(cwd);
  const absolute = path.resolve(root, inputPath);
  const rel = path.relative(root, absolute);

  const escaped =
    rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);

  return { root, absolute, inside: !escaped };
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && codes.includes(code);
}

/**
 * Read a 1-based, inclusive line range from a file inside the project root.
 * Returns numbered lines (`12 | const x = 1;`), at most 120 lines per call.
 * All failures (missing file, directory, out-of-root path, ...) are returned
 * as clear error strings instead of throwing.
 */
export async function readFileLines(
  filePath: string,
  startLine: number,
  endLine: number,
  cwd: string = process.cwd(),
): Promise<string> {
  try {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      return '读取文件失败：文件路径不能为空。';
    }

    const { root, absolute, inside } = resolveTarget(filePath, cwd);
    if (!inside) {
      return `读取文件失败：路径 "${filePath}" 超出了项目根目录 "${root}"，出于安全考虑拒绝访问。`;
    }

    let fileStat;
    try {
      fileStat = await stat(absolute);
    } catch (error) {
      if (isErrno(error, 'ENOENT', 'ENOTDIR')) {
        return `读取文件失败：文件 "${filePath}" 不存在。`;
      }
      if (isErrno(error, 'EACCES', 'EPERM')) {
        return `读取文件失败：没有权限访问 "${filePath}"。`;
      }
      return `读取文件失败：无法访问 "${filePath}"（${errorMessage(error)}）。`;
    }

    if (fileStat.isDirectory()) {
      return `读取文件失败："${filePath}" 是一个目录，请使用 list_dir 查看目录内容。`;
    }
    if (!fileStat.isFile()) {
      return `读取文件失败："${filePath}" 不是普通文件，无法按行读取。`;
    }

    const content = await readFile(absolute, 'utf8');
    if (content.length === 0) {
      return `文件 "${filePath}" 为空。`;
    }

    const lines = content.split(/\r?\n/);
    const totalLines = lines.length;

    const start = Number.isFinite(startLine) ? Math.max(1, Math.trunc(startLine)) : 1;
    const requestedEnd = Number.isFinite(endLine)
      ? Math.trunc(endLine)
      : start + MAX_LINES_PER_READ - 1;

    if (requestedEnd < start) {
      return `读取文件失败：结束行 ${requestedEnd} 小于起始行 ${start}。`;
    }
    if (start > totalLines) {
      return `读取文件失败：起始行 ${start} 超出了文件总行数（共 ${totalLines} 行）。`;
    }

    const maxEnd = start + MAX_LINES_PER_READ - 1;
    const end = Math.min(requestedEnd, maxEnd, totalLines);
    const truncated = requestedEnd > maxEnd && totalLines > maxEnd;

    const output: string[] = [];
    for (let line = start; line <= end; line++) {
      output.push(`${line} | ${lines[line - 1] ?? ''}`);
    }

    let result = output.join('\n');
    if (truncated) {
      result += `\n... [已截断：单次最多返回 ${MAX_LINES_PER_READ} 行，当前仅显示第 ${start}-${end} 行，共 ${totalLines} 行，请缩小行号范围后继续读取] ...`;
    }
    return result;
  } catch (error) {
    return `读取文件失败：${errorMessage(error)}`;
  }
}

/**
 * List the first-level contents of a directory inside the project root.
 * Directories are marked `[DIR]`, files `[FILE]`; common generated directories
 * are skipped. Failures are returned as clear error strings.
 */
export async function listDir(dirPath: string, cwd: string = process.cwd()): Promise<string> {
  try {
    if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
      return '列出目录失败：目录路径不能为空。';
    }

    const { root, absolute, inside } = resolveTarget(dirPath, cwd);
    if (!inside) {
      return `列出目录失败：路径 "${dirPath}" 超出了项目根目录 "${root}"，出于安全考虑拒绝访问。`;
    }

    let dirStat;
    try {
      dirStat = await stat(absolute);
    } catch (error) {
      if (isErrno(error, 'ENOENT', 'ENOTDIR')) {
        return `列出目录失败：目录 "${dirPath}" 不存在。`;
      }
      if (isErrno(error, 'EACCES', 'EPERM')) {
        return `列出目录失败：没有权限访问 "${dirPath}"。`;
      }
      return `列出目录失败：无法访问 "${dirPath}"（${errorMessage(error)}）。`;
    }

    if (!dirStat.isDirectory()) {
      return `列出目录失败："${dirPath}" 不是目录，请使用 read_file 读取文件内容。`;
    }

    const entries = await readdir(absolute, { withFileTypes: true });
    const visible = entries.filter(
      (entry) => !IGNORED_ENTRIES.has(entry.name.toLowerCase()),
    );

    const sortByName = (a: { name: string }, b: { name: string }): number =>
      a.name.localeCompare(b.name);

    const dirs = visible.filter((entry) => entry.isDirectory()).sort(sortByName);
    const files = visible.filter((entry) => !entry.isDirectory()).sort(sortByName);

    if (dirs.length === 0 && files.length === 0) {
      return `目录 "${dirPath}" 为空（或仅包含被忽略的目录/文件）。`;
    }

    const output: string[] = [
      `目录 "${dirPath}" 的第一层内容（共 ${dirs.length + files.length} 项：${dirs.length} 个目录，${files.length} 个文件）：`,
    ];
    for (const dir of dirs) {
      output.push(`[DIR]  ${dir.name}/`);
    }
    for (const file of files) {
      output.push(`[FILE] ${file.name}`);
    }
    return output.join('\n');
  } catch (error) {
    return `列出目录失败：${errorMessage(error)}`;
  }
}
