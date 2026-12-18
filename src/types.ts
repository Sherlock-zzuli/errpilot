/**
 * Global type contracts for errpilot.
 * All modules depend on these definitions — keep them stable.
 */

/** Runtime configuration resolved from CLI flags and environment variables. */
export interface Config {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxSteps: number;
}

/** Captured result of executing a shell command. */
export interface CommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** Snapshot of the local environment used as context for the AI. */
export interface EnvContext {
  os: string;
  shell: string;
  cwd: string;
  projectFiles: string[];
}

/** A command suggested by the AI for the user to review before running. */
export interface ProposedCommand {
  command: string;
  explanation: string;
  riskLevel: 'low' | 'medium' | 'high';
}

/**
 * Timing, token-usage and redaction statistics for a single agent run.
 * Token fields stay `undefined` when the provider did not report `usage`.
 */
export interface AgentRunStats {
  steps: number;
  durationMs: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  redactedCount: number;
}

/** Handler for a tool exposed to the AI agent. */
export type ToolHandler = (args: Record<string, any>) => Promise<string>;
