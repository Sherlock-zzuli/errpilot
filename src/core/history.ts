import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A command that failed in the user's interactive shell. */
export interface FailedCommandRecord {
  command: string;
  exitCode: number;
  cwd: string;
  timestamp: number;
  shell?: string;
}

export interface HistoryOptions {
  /** Session identifier; defaults to `ERRPILOT_SESSION_ID` or `default`. */
  sessionId?: string;
  /** Base directory; defaults to `ERRPILOT_HISTORY_DIR` or `~/.errpilot/sessions`. */
  historyDir?: string;
}

export interface LoadFailedCommandOptions extends HistoryOptions {
  /** Maximum age of a usable record (defaults to 30 minutes). */
  maxAgeMs?: number;
  /** Only consider the current session's file; never fall back to another session. */
  strict?: boolean;
}

export interface FailedCommandEntry {
  record: FailedCommandRecord;
  filePath: string;
}

/** Default validity window for `ep fix` (30 minutes). */
export const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
/** Session files older than 24 hours are pruned when a new record is written. */
export const SESSION_FILE_TTL_MS = 24 * 60 * 60 * 1000;

/** Only keep filesystem-safe characters so a session id can never traverse paths. */
const MAX_SESSION_ID_LENGTH = 80;
const SESSION_FILE_PREFIX = 'session-';

/**
 * Sanitize a raw session id to `[A-Za-z0-9_-]` only. Empty/invalid ids fall
 * back to `default`, which prevents `../` traversal or accidental collisions.
 */
export function sanitizeSessionId(raw: string | undefined | null): string {
  const source = typeof raw === 'string' ? raw.trim() : '';
  const sanitized = source
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/^_+/, '')
    .slice(0, MAX_SESSION_ID_LENGTH);
  return sanitized.length > 0 ? sanitized : 'default';
}

/** Resolve the active session id: explicit option > env > `default`. */
export function resolveSessionId(sessionId?: string): string {
  const explicit = typeof sessionId === 'string' ? sessionId.trim() : '';
  const fromEnv = process.env.ERRPILOT_SESSION_ID?.trim() ?? '';
  return sanitizeSessionId(explicit || fromEnv || 'default');
}

/** Resolve the directory that stores per-session failure records. */
export function resolveHistoryDir(historyDir?: string): string {
  const explicit = typeof historyDir === 'string' ? historyDir.trim() : '';
  const fromEnv = process.env.ERRPILOT_HISTORY_DIR?.trim() ?? '';
  const dir = explicit || fromEnv;
  if (dir.length > 0) return path.resolve(dir);
  return path.join(os.homedir(), '.errpilot', 'sessions');
}

/** Absolute path of the failure record file for a session. */
export function getSessionFilePath(options: HistoryOptions = {}): string {
  const dir = resolveHistoryDir(options.historyDir);
  const sessionId = resolveSessionId(options.sessionId);
  return path.join(dir, `${SESSION_FILE_PREFIX}${sessionId}.json`);
}

/**
 * Whether a command must not be recorded: blank commands and errpilot itself
 * (`ep`, `errpilot`, `ep.cmd`, `ep.exe`, ...) would otherwise recurse when a
 * wrapped command fails.
 */
export function shouldIgnoreRecordedCommand(command: string): boolean {
  if (typeof command !== 'string') return true;
  const trimmed = command.trim();
  if (trimmed.length === 0) return true;

  // Inspect the first token only, so e.g. `echo ep` is still recorded while
  // `ep node -v` or `C:\tools\ep.cmd foo` is not.
  const firstToken = trimmed.split(/[\s;&|]+/, 1)[0] ?? '';
  const unquoted = firstToken.replace(/^["']+|["']+$/g, '');
  const baseName = unquoted.replace(/\\/g, '/').split('/').pop() ?? unquoted;
  const normalized = baseName.toLowerCase();
  return (
    normalized === 'ep' ||
    normalized === 'ep.cmd' ||
    normalized === 'ep.exe' ||
    normalized === 'errpilot' ||
    normalized === 'errpilot.cmd' ||
    normalized === 'errpilot.exe'
  );
}

interface ValidatedRecord {
  record: FailedCommandRecord;
  mtimeMs: number;
}

function parseRecord(raw: string): FailedCommandRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const value = parsed as Record<string, unknown>;
  if (typeof value.command !== 'string' || value.command.trim().length === 0) return null;
  if (typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode)) return null;
  if (value.exitCode === 0) return null;
  if (typeof value.cwd !== 'string' || value.cwd.trim().length === 0) return null;
  if (
    typeof value.timestamp !== 'number' ||
    !Number.isFinite(value.timestamp) ||
    value.timestamp <= 0
  ) {
    return null;
  }
  if (value.shell !== undefined && typeof value.shell !== 'string') return null;

  const record: FailedCommandRecord = {
    command: value.command,
    exitCode: value.exitCode,
    cwd: value.cwd,
    timestamp: value.timestamp,
  };
  if (typeof value.shell === 'string' && value.shell.length > 0) {
    record.shell = value.shell;
  }
  return record;
}

function isFresh(record: FailedCommandRecord, mtimeMs: number, now: number, maxAgeMs: number): boolean {
  if (now - record.timestamp > maxAgeMs) return false;
  if (Number.isFinite(mtimeMs) && now - mtimeMs > maxAgeMs) return false;
  return true;
}

/** Read and validate one record file; returns `null` for missing/corrupt/stale files. */
function readValidRecord(filePath: string, now: number, maxAgeMs: number): ValidatedRecord | null {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = readFileSync(filePath, 'utf8');
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
  const record = parseRecord(raw);
  if (!record) return null;
  if (!isFresh(record, mtimeMs, now, maxAgeMs)) return null;
  return { record, mtimeMs };
}

/** Remove records and stale temp files older than 24 hours; never throws. */
function pruneExpiredSessions(dir: string, keepFile: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }

  const keep = path.resolve(keepFile);
  const cutoff = Date.now() - SESSION_FILE_TTL_MS;
  for (const name of entries) {
    if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
    const fullPath = path.join(dir, name);
    if (path.resolve(fullPath) === keep) continue;
    try {
      const info = statSync(fullPath);
      if (!info.isFile()) continue;
      if (info.mtimeMs < cutoff) unlinkSync(fullPath);
    } catch {
      // Best-effort cleanup: ignore files that vanished or cannot be removed.
    }
  }
}

/** Write JSON atomically via a same-directory temp file and rename. */
function atomicWrite(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${suffix}.tmp`);
  writeFileSync(tempPath, data, 'utf8');

  try {
    try {
      renameSync(tempPath, filePath);
    } catch (error) {
      // On Windows a rename over an existing file can fail with EPERM/EACCES
      // (e.g. while a scanner or editor holds it); fall back to unlink + rename.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
        try {
          unlinkSync(filePath);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
        }
        renameSync(tempPath, filePath);
      } else {
        throw error;
      }
    }
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Temp file may already have been renamed away.
    }
    throw error;
  }
}

function removeFileQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Persist a failed command record for the current session.
 *
 * - Exit code `0` and blank/errpilot commands are ignored.
 * - Writes atomically (temp file + rename) and prunes session files older than 24h.
 */
export function saveFailedCommand(
  record: FailedCommandRecord,
  options: HistoryOptions = {},
): void {
  if (!record || typeof record !== 'object') return;
  if (!Number.isFinite(record.exitCode) || record.exitCode === 0) return;
  if (typeof record.command !== 'string' || shouldIgnoreRecordedCommand(record.command)) return;

  const filePath = getSessionFilePath(options);
  const stored: FailedCommandRecord = {
    command: record.command,
    exitCode: record.exitCode,
    cwd: record.cwd,
    timestamp: record.timestamp,
  };
  if (typeof record.shell === 'string' && record.shell.length > 0) {
    stored.shell = record.shell;
  }

  atomicWrite(filePath, `${JSON.stringify(stored, null, 2)}\n`);
  pruneExpiredSessions(path.dirname(filePath), filePath);
}

/** Delete the current session's failure record; a missing file is ignored. */
export function clearFailedCommand(options: HistoryOptions = {}): void {
  removeFileQuietly(getSessionFilePath(options));
}

/**
 * Load the most relevant failure record.
 *
 * The current session's record wins when it exists, is valid JSON and has not
 * expired. When it is missing (and `strict` is not set), the most recently
 * modified valid record in the history directory is returned instead, which
 * keeps `ep fix` useful when the session id changed or the hook is not loaded.
 */
export function loadLastFailedCommandEntry(
  options: LoadFailedCommandOptions = {},
): FailedCommandEntry | null {
  const now = Date.now();
  const maxAgeMs =
    typeof options.maxAgeMs === 'number' &&
    Number.isFinite(options.maxAgeMs) &&
    options.maxAgeMs >= 0
      ? options.maxAgeMs
      : DEFAULT_MAX_AGE_MS;

  const currentFile = getSessionFilePath(options);
  const current = readValidRecord(currentFile, now, maxAgeMs);
  if (current) return { record: current.record, filePath: currentFile };
  if (options.strict === true) return null;

  const dir = resolveHistoryDir(options.historyDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }

  const currentResolved = path.resolve(currentFile);
  let best: (FailedCommandEntry & { mtimeMs: number }) | null = null;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    if (path.resolve(filePath) === currentResolved) continue;

    const candidate = readValidRecord(filePath, now, maxAgeMs);
    if (!candidate) continue;
    if (
      !best ||
      candidate.mtimeMs > best.mtimeMs ||
      (candidate.mtimeMs === best.mtimeMs && candidate.record.timestamp > best.record.timestamp)
    ) {
      best = { record: candidate.record, filePath, mtimeMs: candidate.mtimeMs };
    }
  }

  return best ? { record: best.record, filePath: best.filePath } : null;
}

/** Load the most relevant failure record (see {@link loadLastFailedCommandEntry}). */
export function loadLastFailedCommand(
  options: LoadFailedCommandOptions = {},
): FailedCommandRecord | null {
  return loadLastFailedCommandEntry(options)?.record ?? null;
}

/** Remove the exact record file that was loaded (works for fallback sessions too). */
export function clearFailedCommandEntry(entry: FailedCommandEntry): void {
  removeFileQuietly(entry.filePath);
}
