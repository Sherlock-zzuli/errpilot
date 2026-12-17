import type { CommandResult, Config, EnvContext, ProposedCommand } from '../types.js';

export interface AgentCallbacks {
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  onThought?: (text: string) => void;
  onProposeCommand?: (proposal: ProposedCommand & { warning?: string }) => void;
}

export interface RunFixAgentParams {
  config: Config;
  commandResult: CommandResult;
  truncatedLog: string;
  envContext: EnvContext;
  callbacks?: AgentCallbacks;
}

/**
 * TEMPORARY STUB. The real agent loop is developed in parallel (Task 2) and
 * will replace this file. Always resolves to `null` so the CLI flow can be
 * exercised independently.
 */
export async function runFixAgent(
  params: RunFixAgentParams,
): Promise<(ProposedCommand & { warning?: string }) | null> {
  void params;
  return null;
}
