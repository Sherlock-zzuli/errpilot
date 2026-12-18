import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/** Maximum number of lines returned by a single read_file call. */
export const MAX_LINES_PER_READ = 120;

/** Search defaults and guardrails for `searchText`. */
export const MAX_SEARCH_RESULTS_DEFAULT = 30;
export const MAX_SEARCH_RESULTS_LIMIT = 50;
export const MAX_SEARCH_QUERY_LENGTH = 200;
export const MAX_SEARCH_FILE_BYTES = 512 * 1024;
export const MAX_SEARCH_FILES = 1000;
export const MAX_SEARCH_LINE_LENGTH = 200;
const BINARY_SNIFF_BYTES = 8 * 1024;

/** Entries ignored when listing or recursively searching a directory. */
const IGNORED_ENTRIES = new Set(['node_modules', '.git', 'dist', 'target', '__pycache__']);

export interface ReadFileOptions {
  allowSensitive?: boolean;
}

export interface SearchTextOptions extends ReadFileOptions {
  /** Directory or single file to search, relative to (or inside) `cwd`. Defaults to `.`. */
  searchPath?: string;
  /** Alias for `searchPath`, matching the tool argument name. */
  path?: string;
  /** Treat `query` as a JavaScript regular expression (case-sensitive). Defaults to `false`. */
  isRegex?: boolean;
  /** Maximum number of matches to return (default 30, clamped to 1..50). */
  maxResults?: number;
}

/** File names that hold credentials and must not be read by default. */
const SENSITIVE_FILE_NAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  'credentials.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

/** Safe env templates that are explicitly allowed even though they match `.env.*`. */
const ALLOWED_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);

/** Certificate / key store extensions that are treated as sensitive. */
const SENSITIVE_FILE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'];

/**
 * Whether `filePath` points at a file that commonly contains secrets.
 *
 * Matching is done on the lower-cased base name and accepts both Windows and
 * POSIX path separators. `.env.example`, `.env.sample`, `.env.template` and
 * `.env.dist` are explicitly whitelisted (as are `.pub` public keys, which are
 * not matched by any rule).
 */
export function isSensitiveFilePath(filePath: string): boolean {
  if (typeof filePath !== 'string') return false;

  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized.length === 0) return false;

  const rawBase = (normalized.split('/').pop() ?? '').toLowerCase();
  if (rawBase.length === 0) return false;

  // Check the raw name (for POSIX names containing ':'), the Windows drive
  // prefix-stripped name, and the NTFS ADS-stripped name (`.env::$DATA`).
  const candidates = new Set<string>();
  const variants = [rawBase, rawBase.replace(/^[a-z]:/, '')];
  const colonIndex = rawBase.indexOf(':');
  if (colonIndex > 0) variants.push(rawBase.slice(0, colonIndex));
  for (const variant of variants) {
    if (variant.length === 0) continue;
    // Windows filesystems ignore trailing dots and spaces.
    const trimmed = variant.replace(/[. ]+$/, '');
    if (trimmed.length > 0 && trimmed !== '.' && trimmed !== '..') {
      candidates.add(trimmed);
    }
  }
  if (candidates.size === 0) return false;

  // Safe env templates remain readable even with an ADS stream / trailing dot.
  for (const candidate of candidates) {
    if (ALLOWED_ENV_TEMPLATES.has(candidate)) return false;
  }

  for (const candidate of candidates) {
    if (candidate === '.env' || candidate.startsWith('.env.')) return true;
    if (SENSITIVE_FILE_EXTENSIONS.some((extension) => candidate.endsWith(extension))) {
      return true;
    }
    if (SENSITIVE_FILE_NAMES.has(candidate)) return true;
    if (candidate.startsWith('service-account') && candidate.endsWith('.json')) return true;
  }

  return false;
}

interface CanonicalPath {
  root: string;
  target: string;
  inside: boolean;
}

/**
 * Resolve symlinks / junctions with `realpath` and verify that the canonical
 * target still lives inside the canonical project root. Returns `null` when
 * either path cannot be resolved.
 */
async function canonicalizePath(root: string, absolute: string): Promise<CanonicalPath | null> {
  try {
    const [canonicalRoot, canonicalTarget] = await Promise.all([
      realpath(root),
      realpath(absolute),
    ]);
    const rel = path.relative(canonicalRoot, canonicalTarget);
    const escaped =
      rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);
    return { root: canonicalRoot, target: canonicalTarget, inside: !escaped };
  } catch {
    return null;
  }
}

function sensitiveReadMessage(filePath: string): string {
  return `读取文件失败：出于隐私保护，默认拒绝读取敏感文件 "${filePath}"。如确需读取，请使用 --allow-sensitive 显式放行（内容在发送给模型前仍会经过脱敏处理）。`;
}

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
 * All failures (missing file, directory, out-of-root path, sensitive file, ...)
 * are returned as clear error strings instead of throwing. Sensitive files
 * (`.env`, private keys, credential files, ...) are refused unless
 * `options.allowSensitive` is `true`; callers are still expected to redact the
 * returned text before sending it to an external model.
 */
export async function readFileLines(
  filePath: string,
  startLine: number,
  endLine: number,
  cwd: string = process.cwd(),
  options?: ReadFileOptions,
): Promise<string> {
  try {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      return '读取文件失败：文件路径不能为空。';
    }

    const { root, absolute, inside } = resolveTarget(filePath, cwd);
    if (!inside) {
      return `读取文件失败：路径 "${filePath}" 超出了项目根目录 "${root}"，出于安全考虑拒绝访问。`;
    }

    if (options?.allowSensitive !== true && isSensitiveFilePath(absolute)) {
      return sensitiveReadMessage(filePath);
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

    const canonical = await canonicalizePath(root, absolute);
    if (!canonical) {
      return `读取文件失败：无法解析路径 "${filePath}" 的真实位置。`;
    }
    if (!canonical.inside) {
      return `读取文件失败：路径 "${filePath}" 解析后超出了项目根目录 "${root}"，出于安全考虑拒绝访问。`;
    }
    if (options?.allowSensitive !== true && isSensitiveFilePath(canonical.target)) {
      return sensitiveReadMessage(filePath);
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

    const canonical = await canonicalizePath(root, absolute);
    if (!canonical) {
      return `列出目录失败：无法解析路径 "${dirPath}" 的真实位置。`;
    }
    if (!canonical.inside) {
      return `列出目录失败：路径 "${dirPath}" 解析后超出了项目根目录 "${root}"，出于安全考虑拒绝访问。`;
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

interface SearchState {
  root: string;
  matcher: (line: string) => boolean;
  maxResults: number;
  allowSensitive: boolean;
  results: string[];
  scannedFiles: number;
  skippedSensitive: number;
  stoppedByResultLimit: boolean;
  fileLimitReached: boolean;
}

function formatMatchedLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_SEARCH_LINE_LENGTH) return trimmed;
  let cut = trimmed.slice(0, MAX_SEARCH_LINE_LENGTH);
  // Never leave a dangling high surrogate after slicing UTF-16 code units.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}...`;
}

async function searchSingleFile(absolute: string, state: SearchState): Promise<void> {
  if (state.stoppedByResultLimit || state.fileLimitReached) return;

  if (state.scannedFiles >= MAX_SEARCH_FILES) {
    state.fileLimitReached = true;
    return;
  }
  state.scannedFiles += 1;

  if (state.allowSensitive !== true && isSensitiveFilePath(absolute)) {
    state.skippedSensitive += 1;
    return;
  }

  // Windows 8.3 short names (e.g. `ENV~1` → `.env`) are regular directory
  // entries; canonicalize suspicious names so the sensitive-file gate holds.
  if (
    process.platform === 'win32' &&
    state.allowSensitive !== true &&
    path.basename(absolute).includes('~')
  ) {
    try {
      const canonicalTarget = await realpath(absolute);
      if (isSensitiveFilePath(canonicalTarget)) {
        state.skippedSensitive += 1;
        return;
      }
    } catch {
      // Fall through; the read below will fail gracefully if the name is invalid.
    }
  }

  let fileStat;
  try {
    fileStat = await stat(absolute);
  } catch {
    return;
  }
  if (!fileStat.isFile()) return;
  if (fileStat.size > MAX_SEARCH_FILE_BYTES) return;

  let buffer: Buffer;
  try {
    buffer = await readFile(absolute);
  } catch {
    return;
  }

  // Treat files containing a NUL byte in their first 8 KB as binary and skip them.
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return;

  const relativePath = path.relative(state.root, absolute) || path.basename(absolute);
  const content = buffer.toString('utf8');
  if (content.length === 0) return;
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '' && /\r?\n$/.test(content)) {
    lines.pop();
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (!state.matcher(line)) continue;

    state.results.push(`${relativePath}:${index + 1}: ${formatMatchedLine(line)}`);
    if (state.results.length >= state.maxResults) {
      state.stoppedByResultLimit = true;
      return;
    }
  }
}

async function walkSearchDirectory(directory: string, state: SearchState): Promise<void> {
  if (state.stoppedByResultLimit || state.fileLimitReached) return;

  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }

  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (state.stoppedByResultLimit || state.fileLimitReached) return;

    const childPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (IGNORED_ENTRIES.has(entry.name.toLowerCase())) continue;
      await walkSearchDirectory(childPath, state);
    } else if (entry.isFile()) {
      await searchSingleFile(childPath, state);
    }
    // Special files are intentionally skipped.
  }
}

function hasIgnoredSegment(relativePath: string, includeLast: boolean): boolean {
  if (relativePath.length === 0) return false;
  const segments = relativePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const relevant = includeLast ? segments : segments.slice(0, -1);
  return relevant.some((segment) => IGNORED_ENTRIES.has(segment.toLowerCase()));
}

/**
 * An explicit search target is considered ignored when its ancestor path (or
 * the final segment for directory targets) contains one of the ignored
 * directory names. The project root itself is exempt so a project living in a
 * directory named e.g. `dist` can still be searched; a regular file whose own
 * name equals an ignored directory name is still searchable.
 */
function isIgnoredSearchTarget(
  root: string,
  absolute: string,
  canonical: CanonicalPath,
  targetIsDirectory: boolean,
): boolean {
  return (
    hasIgnoredSegment(path.relative(root, absolute), targetIsDirectory) ||
    hasIgnoredSegment(path.relative(canonical.root, canonical.target), targetIsDirectory)
  );
}

/**
 * Recursively search project files for a literal string or regular expression.
 *
 * Literal search is case-insensitive; `isRegex: true` compiles `query` with
 * `new RegExp` and follows JavaScript's default case-sensitive semantics.
 * Returns one `<relative/path>:<line>: <trimmed line>` entry per match (lines
 * longer than 200 characters are truncated), plus notices when results are
 * capped or sensitive files were skipped. All failures are returned as clear
 * error strings instead of throwing.
 */
export async function searchText(
  query: string,
  cwd: string = process.cwd(),
  options: SearchTextOptions = {},
): Promise<string> {
  try {
    if (typeof query !== 'string' || query.trim().length === 0) {
      return '搜索失败：搜索关键词（query）不能为空。';
    }

    const needle = query;
    if (needle.length > MAX_SEARCH_QUERY_LENGTH) {
      return `搜索失败：搜索关键词过长（最多 ${MAX_SEARCH_QUERY_LENGTH} 个字符），请使用更精确的关键词。`;
    }

    const opts: SearchTextOptions = options && typeof options === 'object' ? options : {};

    const rawSearchPath = opts.searchPath ?? opts.path ?? '.';
    if (typeof rawSearchPath !== 'string') {
      return '搜索失败：搜索路径（searchPath）必须是字符串。';
    }
    const searchPath = rawSearchPath.trim().length > 0 ? rawSearchPath : '.';

    const rawMaxResults = opts.maxResults;
    const maxResults =
      typeof rawMaxResults === 'number' && Number.isFinite(rawMaxResults)
        ? Math.min(MAX_SEARCH_RESULTS_LIMIT, Math.max(1, Math.trunc(rawMaxResults)))
        : MAX_SEARCH_RESULTS_DEFAULT;

    let matcher: (line: string) => boolean;
    if (opts.isRegex === true) {
      let regex: RegExp;
      try {
        regex = new RegExp(needle);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return `搜索失败：无效的正则表达式 "${needle}"（${reason}）。请检查正则语法，或将 is_regex 设为 false 进行字面量搜索。`;
      }
      matcher = (line) => regex.test(line);
    } else {
      const lowerNeedle = needle.toLowerCase();
      matcher = (line) => line.toLowerCase().includes(lowerNeedle);
    }

    const { root, absolute, inside } = resolveTarget(searchPath, cwd);
    if (!inside) {
      return `搜索失败：路径 "${searchPath}" 超出了项目根目录 "${root}"，出于安全考虑拒绝访问。`;
    }

    let targetStat;
    try {
      targetStat = await stat(absolute);
    } catch (error) {
      if (isErrno(error, 'ENOENT', 'ENOTDIR')) {
        return `搜索失败：路径 "${searchPath}" 不存在。`;
      }
      if (isErrno(error, 'EACCES', 'EPERM')) {
        return `搜索失败：没有权限访问 "${searchPath}"。`;
      }
      return `搜索失败：无法访问 "${searchPath}"（${errorMessage(error)}）。`;
    }

    const canonical = await canonicalizePath(root, absolute);
    if (!canonical) {
      return `搜索失败：无法解析路径 "${searchPath}" 的真实位置。`;
    }
    if (!canonical.inside) {
      return `搜索失败：路径 "${searchPath}" 解析后超出了项目根目录 "${root}"，出于安全考虑拒绝访问。`;
    }

    const ignoredTarget = isIgnoredSearchTarget(
      root,
      absolute,
      canonical,
      targetStat.isDirectory(),
    );

    const state: SearchState = {
      root,
      matcher,
      maxResults,
      allowSensitive: opts.allowSensitive === true,
      results: [],
      scannedFiles: 0,
      skippedSensitive: 0,
      stoppedByResultLimit: false,
      fileLimitReached: false,
    };

    if (ignoredTarget) {
      // Explicitly targeting an ignored directory or a file inside one yields no matches.
    } else if (targetStat.isFile()) {
      const canonicalSensitive =
        state.allowSensitive !== true &&
        isSensitiveFilePath(canonical.target) &&
        !isSensitiveFilePath(absolute);
      if (canonicalSensitive) {
        state.scannedFiles += 1;
        state.skippedSensitive += 1;
      } else {
        await searchSingleFile(absolute, state);
      }
    } else if (targetStat.isDirectory()) {
      await walkSearchDirectory(absolute, state);
    } else {
      return `搜索失败："${searchPath}" 不是普通文件或目录，无法搜索。`;
    }

    const notes: string[] = [];
    if (state.skippedSensitive > 0) {
      notes.push(
        `（出于隐私保护，默认拒绝读取敏感文件，已跳过 ${state.skippedSensitive} 个；如需搜索敏感文件请使用 --allow-sensitive 显式放行，读取结果在发送给模型前仍会经过脱敏处理）`,
      );
    }
    if (state.stoppedByResultLimit) {
      notes.push(
        `... [已截断：已达到最大结果数 ${maxResults} 条上限，请缩小搜索范围或使用更精确的关键词] ...`,
      );
    } else if (state.fileLimitReached) {
      notes.push(
        `... [已截断：最多扫描 ${MAX_SEARCH_FILES} 个文件，结果可能不完整，请缩小搜索范围] ...`,
      );
    }

    if (state.results.length === 0) {
      return [`搜索完成：未找到匹配 "${needle}" 的内容。`, ...notes].join('\n');
    }

    return [...state.results, ...notes].join('\n');
  } catch (error) {
    return `搜索失败：${errorMessage(error)}`;
  }
}
