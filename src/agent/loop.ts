import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import type {
  AgentRunStats,
  CommandResult,
  Config,
  EnvContext,
  ProposedCommand,
} from '../types.js';
import { redactSecrets } from '../core/redactor.js';
import { executeReadOnlyTool, TOOLS_SCHEMA } from '../tools/registry.js';
import { assessRisk } from '../tools/sandbox.js';
import { createLLMClient } from './llm.js';
import { buildUserPrompt, SYSTEM_PROMPT } from './prompt.js';

export type { AgentRunStats };

export interface AgentCallbacks {
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  onThought?: (text: string) => void;
  onProposeCommand?: (proposal: ProposedCommand & { warning?: string }) => void;
  /** Optional fallback for `RunFixAgentParams.allowSensitive` (default: `false`). */
  allowSensitive?: boolean;
}

export interface RunFixAgentParams {
  config: Config;
  commandResult: CommandResult;
  truncatedLog: string;
  envContext: EnvContext;
  callbacks?: AgentCallbacks;
  /**
   * Allow read_file / search_text to access sensitive files such as `.env`
   * (default: `false`). Their output is still redacted before being sent to the
   * model.
   */
  allowSensitive?: boolean;
}

/** Full outcome of an agent run, including plain-text diagnosis when no command was proposed. */
export interface FixAgentResult {
  /** Final fix proposal, or `null` when the model did not call `propose_command`. */
  proposal: (ProposedCommand & { warning?: string }) | null;
  /**
   * Last non-empty assistant text. When `proposal` is `null` this holds the
   * model's root-cause analysis (if any) so callers can still show it.
   */
  analysis: string | null;
  /** Runtime statistics for this run (always present for a completed run). */
  stats?: AgentRunStats;
}

type RiskLevel = ProposedCommand['riskLevel'];
type Proposal = ProposedCommand & { warning?: string };

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

const EMPTY_REPLY_NUDGE =
  '请继续排查：使用 read_file / list_dir / search_text 查证相关文件，或直接给出诊断分析，或调用 propose_command 提交修复方案。';

function isRiskLevel(value: unknown): value is RiskLevel {
  return value === 'low' || value === 'medium' || value === 'high';
}

type ParsedArgs =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

/** Parse the JSON argument string of a function tool call defensively. */
function parseToolArguments(raw: string | undefined): ParsedArgs {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, args: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '工具参数必须是一个 JSON 对象。' };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `工具参数不是合法的 JSON（${reason}）。` };
  }
}

type ProposalResult = { ok: true; proposal: Proposal } | { ok: false; error: string };

/**
 * Validate a `propose_command` call and harden its risk assessment with the
 * local sandbox. The declared risk level and the locally assessed risk level
 * are combined conservatively (the higher one wins).
 */
function buildProposal(args: Record<string, unknown>): ProposalResult {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (command.length === 0) {
    return {
      ok: false,
      error: 'propose_command 参数错误：缺少有效的 command（必须是非空字符串）。请重新调用并给出可直接执行的修复命令。',
    };
  }

  const explanation =
    typeof args.explanation === 'string' && args.explanation.trim().length > 0
      ? args.explanation.trim()
      : '（模型未提供解释说明）';

  const assessed = assessRisk(command);
  const declared = isRiskLevel(args.risk_level) ? args.risk_level : undefined;

  let riskLevel: RiskLevel = assessed.riskLevel;
  if (declared && RISK_ORDER[declared] > RISK_ORDER[riskLevel]) {
    riskLevel = declared;
  }

  let warning = assessed.warning;
  if (!warning && declared === 'high' && riskLevel === 'high') {
    warning = '模型将该命令标记为高风险，请仔细确认后再执行。';
  }

  const proposal: Proposal = { command, explanation, riskLevel };
  if (warning) {
    proposal.warning = warning;
  }
  return { ok: true, proposal };
}

interface RedactedInitialContext {
  commandResult: CommandResult;
  truncatedLog: string;
  redactedCount: number;
}

/**
 * Redact the failed command and the (truncated) terminal output before they are
 * embedded in the prompt sent to the model. Raw stdout/stderr fallback is
 * redacted too, and the caller's `commandResult` is never mutated so local
 * terminal output stays untouched.
 */
function redactInitialContext(
  commandResult: CommandResult,
  truncatedLog: string,
): RedactedInitialContext {
  let redactedCount = 0;

  const commandRedaction = redactSecrets(commandResult.command);
  redactedCount += commandRedaction.redactedCount;

  const normalizedLog = typeof truncatedLog === 'string' ? truncatedLog : '';
  const fallbackLog = [commandResult.stdout, commandResult.stderr]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join('\n');
  const rawLog = normalizedLog.trim().length > 0 ? normalizedLog : fallbackLog;
  const logRedaction = redactSecrets(rawLog);
  redactedCount += logRedaction.redactedCount;

  const redactedResult: CommandResult = {
    ...commandResult,
    command: commandRedaction.text,
    // buildUserPrompt only falls back to stdout/stderr when truncatedLog is empty.
    // Clearing them guarantees that no unredacted output can reach the prompt.
    stdout: '',
    stderr: '',
  };

  return {
    commandResult: redactedResult,
    truncatedLog: logRedaction.text,
    redactedCount,
  };
}

interface TokenTotals {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** Accumulate OpenAI `usage` fields across calls; absent fields stay `undefined`. */
function accumulateUsage(totals: TokenTotals, usage: unknown): void {
  if (usage === null || typeof usage !== 'object') return;
  const record = usage as Record<string, unknown>;
  const add = (field: keyof TokenTotals, key: string): void => {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      totals[field] = (totals[field] ?? 0) + value;
    }
  };
  add('promptTokens', 'prompt_tokens');
  add('completionTokens', 'completion_tokens');
  add('totalTokens', 'total_tokens');
}

function buildStats(
  startedAt: number,
  steps: number,
  redactedCount: number,
  tokens: TokenTotals,
): AgentRunStats {
  const stats: AgentRunStats = {
    steps,
    durationMs: Math.max(0, Date.now() - startedAt),
    redactedCount,
  };
  if (tokens.promptTokens !== undefined) stats.promptTokens = tokens.promptTokens;
  if (tokens.completionTokens !== undefined) stats.completionTokens = tokens.completionTokens;
  if (tokens.totalTokens !== undefined) stats.totalTokens = tokens.totalTokens;
  return stats;
}

/**
 * Run the ReAct agent loop and return the proposal (if any), the model's last
 * analysis text and run statistics.
 *
 * The model alternates between thinking, calling read-only tools to
 * investigate the project, and finally either calling `propose_command` to
 * submit a fix or answering in plain text. A plain-text answer (no tool
 * calls) is treated as the final diagnosis and returned as `analysis`; if the
 * loop exhausts `config.maxSteps`, the last non-empty assistant text is kept
 * as `analysis` as well. LLM API errors are propagated to the caller.
 *
 * All outbound data (initial error context and every read-only tool result) is
 * passed through `redactSecrets` before being written to the LLM messages;
 * `stats.redactedCount` accumulates the replacements across the whole run.
 */
export async function runFixAgentDetailed(params: RunFixAgentParams): Promise<FixAgentResult> {
  const startedAt = Date.now();
  const { config, commandResult, truncatedLog, envContext, callbacks, allowSensitive } = params;
  const effectiveAllowSensitive = allowSensitive ?? callbacks?.allowSensitive ?? false;

  const initialContext = redactInitialContext(commandResult, truncatedLog);
  let redactedCount = initialContext.redactedCount;
  const tokens: TokenTotals = {};
  let steps = 0;

  const client = createLLMClient(config);
  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: buildUserPrompt(
        initialContext.commandResult,
        initialContext.truncatedLog,
        envContext,
      ),
    },
  ];

  const maxSteps = Number.isFinite(config.maxSteps) ? Math.max(0, Math.floor(config.maxSteps)) : 0;
  if (maxSteps === 0) {
    return {
      proposal: null,
      analysis: null,
      stats: buildStats(startedAt, steps, redactedCount, tokens),
    };
  }

  let lastAnalysis: string | null = null;

  for (let step = 0; step < maxSteps; step++) {
    const completion = await client.chat.completions.create({
      model: config.model,
      messages,
      tools: TOOLS_SCHEMA,
      tool_choice: 'auto',
    });
    steps += 1;
    accumulateUsage(tokens, completion.usage);

    const message = completion.choices?.[0]?.message;
    if (!message) {
      break;
    }

    const content = typeof message.content === 'string' ? message.content : '';
    // DeepSeek / Kimi 等推理模型在工具调用轮次会返回 reasoning_content，
    // 后续请求需要原样带回，否则部分网关会返回 400。
    const reasoningContent = (message as unknown as { reasoning_content?: unknown })
      .reasoning_content;
    const toolCalls = message.tool_calls ?? [];

    if (content.trim().length > 0) {
      lastAnalysis = content.trim();
      callbacks?.onThought?.(content);
    }

    if (toolCalls.length === 0) {
      // 没有工具调用：纯文本回复即最终诊断分析（例如人为测试错误、纯代码逻辑问题）。
      if (content.trim().length > 0) {
        return {
          proposal: null,
          analysis: content.trim(),
          stats: buildStats(startedAt, steps, redactedCount, tokens),
        };
      }
      // 空回复：给模型一次继续排查的机会，直到步数用尽。
      if (step === maxSteps - 1) {
        break;
      }
      messages.push({ role: 'user', content: EMPTY_REPLY_NUDGE });
      continue;
    }

    const assistantMessage: ChatCompletionAssistantMessageParam & {
      reasoning_content?: string;
    } = {
      role: 'assistant',
      content: content.length > 0 ? content : null,
      tool_calls: toolCalls,
    };
    if (typeof reasoningContent === 'string' && reasoningContent.length > 0) {
      assistantMessage.reasoning_content = reasoningContent;
    }
    messages.push(assistantMessage);

    let proposed: Proposal | null = null;

    for (const toolCall of toolCalls) {
      if (toolCall.type !== 'function') {
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: `不支持的工具调用类型："${String((toolCall as { type?: unknown }).type)}"，仅支持 function 类型的工具。`,
        });
        continue;
      }

      const toolName = toolCall.function.name;
      const parsed = parseToolArguments(toolCall.function.arguments);
      if (!parsed.ok) {
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: `参数解析失败：${parsed.error} 请修正参数后重新调用该工具。`,
        });
        continue;
      }
      const toolArgs = parsed.args;

      if (toolName === 'propose_command') {
        const result = buildProposal(toolArgs);
        if (!result.ok) {
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result.error,
          });
          continue;
        }
        proposed = result.proposal;
        break;
      }

      callbacks?.onToolCall?.(toolName, toolArgs);
      const toolResult = await executeReadOnlyTool(toolName, toolArgs, envContext.cwd, {
        allowSensitive: effectiveAllowSensitive === true,
      });
      const toolRedaction = redactSecrets(toolResult);
      redactedCount += toolRedaction.redactedCount;
      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: toolRedaction.text,
      });
    }

    if (proposed) {
      callbacks?.onProposeCommand?.(proposed);
      return {
        proposal: proposed,
        analysis: null,
        stats: buildStats(startedAt, steps, redactedCount, tokens),
      };
    }
  }

  return {
    proposal: null,
    analysis: lastAnalysis,
    stats: buildStats(startedAt, steps, redactedCount, tokens),
  };
}

/**
 * Backwards-compatible entry point: returns the proposal, or `null` when the
 * model produced only a textual analysis (or nothing). Use
 * {@link runFixAgentDetailed} to also receive that analysis text.
 */
export async function runFixAgent(
  params: RunFixAgentParams,
): Promise<(ProposedCommand & { warning?: string }) | null> {
  const { proposal } = await runFixAgentDetailed(params);
  return proposal;
}
