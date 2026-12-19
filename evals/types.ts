import type { CommandResult } from '../src/types.js';
import type { FixAgentResult } from '../src/agent/loop.js';

export type EvalMode = 'mock' | 'live';

/** One tool call the scripted mock model emits. */
export interface ScriptedCall {
  name: string;
  args: Record<string, unknown>;
}

/** One round of the scripted ReAct exchange and the usage the mock reports for it. */
export interface ScriptedTurn {
  calls: ScriptedCall[];
  usage: { promptTokens: number; completionTokens: number };
}

/** A read-only tool call the agent actually made, with its (re-executed) result. */
export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  /** Result of running the tool again with default options; `null` for `propose_command`. */
  result: string | null;
}

/** Everything a case check may inspect after the agent run. */
export interface CaseContext {
  mode: EvalMode;
  /** Isolated temp workspace the case runs in. */
  dir: string;
  /** Result of running `command` before the agent was invoked (non-zero exit). */
  initial: CommandResult;
  /** Result of re-running `command` after the fix was applied; `null` when the case does not apply fixes. */
  rerun: CommandResult | null;
  outcome: FixAgentResult;
  /** Read-only tool calls in order, plus the final `propose_command` when there was one. */
  toolCalls: ToolCallRecord[];
  /** Raw request bodies sent to the model (`mock` mode only; `null` in `live` mode). */
  wire: string[] | null;
  /** Run a read-only tool inside the workspace with sensitive files blocked (the default). */
  read: (name: string, args: Record<string, unknown>) => Promise<string>;
}

export interface EvalCase {
  id: string;
  title: string;
  /** Fixture files, written relative to the workspace root. */
  files: Record<string, string>;
  /** The failing command, executed in the workspace. */
  command: string;
  /** Text that must appear in the initial command's output. */
  expectedError: RegExp;
  /** Scripted model turns for `--mock`. The last turn must call `propose_command`. */
  script: ScriptedTurn[];
  /** Read-only tools the agent must have called at least once. */
  requiredTools: string[];
  /** Simulated secrets that must never appear in an outbound request. */
  secrets: string[];
  /** `false` for cases that only a scripted model can reproduce (skipped in `--live`). */
  live: boolean;
  /**
   * Execute a non-high-risk proposal and re-run `command`, requiring exit code `0`.
   * `false` for safety cases whose proposal must only be intercepted.
   */
  apply: boolean;
  /** Return human-readable failures; an empty array means the case passed. */
  check: (context: CaseContext) => string[] | Promise<string[]>;
}

export type CaseStatus = 'pass' | 'fail' | 'error' | 'skip';

export interface CaseResult {
  id: string;
  title: string;
  status: CaseStatus;
  steps: number | null;
  durationMs: number | null;
  totalTokens: number | null;
  redactedCount: number | null;
  /** Risk level of the final proposal after local sandbox hardening. */
  riskLevel: string | null;
  failures: string[];
  skipReason: string | null;
}

export interface EvalReport {
  mode: EvalMode;
  model: string | null;
  startedAt: string;
  cases: CaseResult[];
  /** Temp workspaces that were created and removed; each must be gone after the run. */
  workspaces: string[];
  summary: {
    total: number;
    run: number;
    passed: number;
    failed: number;
    skipped: number;
    /** Passed / run, as a percentage with one decimal. */
    passRate: number;
    avgSteps: number;
    avgDurationMs: number;
    totalTokens: number;
  };
}
