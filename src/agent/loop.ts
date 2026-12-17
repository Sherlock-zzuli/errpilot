import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import type { CommandResult, Config, EnvContext, ProposedCommand } from '../types.js';
import { executeReadOnlyTool, TOOLS_SCHEMA } from '../tools/registry.js';
import { assessRisk } from '../tools/sandbox.js';
import { createLLMClient } from './llm.js';
import { buildUserPrompt, SYSTEM_PROMPT } from './prompt.js';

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

type RiskLevel = ProposedCommand['riskLevel'];
type Proposal = ProposedCommand & { warning?: string };

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

const NUDGE_MESSAGE =
  '请不要直接结束排查：继续使用 read_file / list_dir 工具查证相关文件，定位根因后调用 propose_command 提交最终修复方案。';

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

/**
 * Run the ReAct agent loop: the model alternates between thinking, calling
 * read-only tools to investigate the project, and finally calling
 * `propose_command` to submit a fix proposal.
 *
 * Returns the proposal (with sandbox-hardened risk level and optional warning),
 * or `null` when the model fails to produce one within `config.maxSteps`.
 * Errors raised by the LLM API itself are propagated to the caller.
 */
export async function runFixAgent(
  params: RunFixAgentParams,
): Promise<(ProposedCommand & { warning?: string }) | null> {
  const { config, commandResult, truncatedLog, envContext, callbacks } = params;

  const client = createLLMClient(config);
  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserPrompt(commandResult, truncatedLog, envContext) },
  ];

  const maxSteps = Number.isFinite(config.maxSteps) ? Math.max(0, Math.floor(config.maxSteps)) : 0;
  if (maxSteps === 0) {
    return null;
  }

  for (let step = 0; step < maxSteps; step++) {
    const completion = await client.chat.completions.create({
      model: config.model,
      messages,
      tools: TOOLS_SCHEMA,
      tool_choice: 'auto',
    });

    const message = completion.choices[0]?.message;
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
      callbacks?.onThought?.(content);
    }

    if (toolCalls.length === 0) {
      // 模型没有调用任何工具：记录它的回复并催促其继续排查，直到步数用尽。
      if (content.trim().length > 0) {
        messages.push({ role: 'assistant', content });
      }
      if (step === maxSteps - 1) {
        break;
      }
      messages.push({ role: 'user', content: NUDGE_MESSAGE });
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
      const toolResult = await executeReadOnlyTool(toolName, toolArgs, envContext.cwd);
      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: toolResult,
      });
    }

    if (proposed) {
      callbacks?.onProposeCommand?.(proposed);
      return proposed;
    }
  }

  return null;
}
