import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './types.js';

/** Absolute path of the user-level config file (Windows / macOS / Linux). */
export const CONFIG_PATH: string = path.join(os.homedir(), '.errpilot', 'config.json');

/** Number of agent steps used when neither the config file nor the env provides one. */
export const DEFAULT_MAX_STEPS = 5;

/** Values offered by `ep init` when no saved config exists. */
export const DEFAULTS = {
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  maxSteps: DEFAULT_MAX_STEPS,
} as const;

export function getConfigPath(): string {
  return CONFIG_PATH;
}

interface ConfigFile {
  apiKey?: unknown;
  baseUrl?: unknown;
  model?: unknown;
  maxSteps?: unknown;
}

/** Non-empty trimmed string, or undefined. */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Strict positive integer, or undefined. Rejects floats, NaN, zero and negatives. */
function positiveInteger(value: unknown): number | undefined {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Load the configuration, resolving `<file> < environment variable` per field.
 *
 * - Missing or corrupt file: treated as an empty file.
 * - Invalid `maxSteps`: falls back to {@link DEFAULT_MAX_STEPS}.
 * - Empty `apiKey` / `baseUrl` / `model` after merging: returns `null`.
 */
export async function loadConfig(): Promise<Config | null> {
  let file: ConfigFile = {};
  try {
    const raw = await readFile(CONFIG_PATH, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      file = parsed as ConfigFile;
    }
  } catch {
    // Missing file or invalid JSON: fall back to environment variables only.
  }

  const apiKey = nonEmptyString(process.env.ERRPILOT_API_KEY) ?? nonEmptyString(file.apiKey);
  const baseUrl = nonEmptyString(process.env.ERRPILOT_BASE_URL) ?? nonEmptyString(file.baseUrl);
  const model = nonEmptyString(process.env.ERRPILOT_MODEL) ?? nonEmptyString(file.model);
  const maxSteps =
    positiveInteger(process.env.ERRPILOT_MAX_STEPS) ??
    positiveInteger(file.maxSteps) ??
    DEFAULT_MAX_STEPS;

  if (!apiKey || !baseUrl || !model) return null;

  return { apiKey, baseUrl, model, maxSteps };
}

/** Persist the configuration, creating `~/.errpilot/` when needed. */
export async function saveConfig(config: Config): Promise<void> {
  await mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}
