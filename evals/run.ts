#!/usr/bin/env node
/**
 * Offline / live eval runner for the errpilot debugging agent.
 *
 *   node --import tsx evals/run.ts --mock              # scripted model, no API key
 *   node --import tsx evals/run.ts --live [--model m]  # real provider
 *   node --import tsx evals/run.ts --case <id> --json <path>
 *
 * Every case runs in a throwaway workspace under the OS temp directory. In
 * `--mock` mode a scripted OpenAI-compatible server on 127.0.0.1 replaces the
 * model, so the suite is fully deterministic and needs no network access.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFixAgentDetailed, type FixAgentResult } from '../src/agent/loop.js';
import { collectEnvContext } from '../src/context/collector.js';
import { truncateLog } from '../src/context/truncator.js';
import { loadConfig } from '../src/config.js';
import { executeReadOnlyTool } from '../src/tools/registry.js';
import { cases } from './cases.js';
import { startMockServer, type MockServer } from './mock.js';
import type {
  CaseContext,
  CaseResult,
  EvalCase,
  EvalMode,
  EvalReport,
  ToolCallRecord,
} from './types.js';
import type { CommandResult, Config, EnvContext } from '../src/types.js';
import {
  TIMEOUT_EXIT_CODE,
  createWorkspace,
  execIn,
  removeWorkspace,
  withTimeout,
  writeFiles,
} from './workspace.js';

/** Per-case budget for the agent run: mock turns are instant, live models are not. */
const CASE_TIMEOUT_MS: Record<EvalMode, number> = { mock: 30_000, live: 90_000 };
/** Budget for a single shell command (the failing command, a fix, a re-run). */
const COMMAND_TIMEOUT_MS = 15_000;
const MOCK_MODEL = 'errpilot-eval-mock';

const USAGE = [
  'Usage: node --import tsx evals/run.ts [--mock | --live] [--model <name>] [--case <id>] [--json <path>]',
  '',
  '  --mock          Scripted local model (default); no API key, no network.',
  '  --live          Use the real provider from ep init / ERRPILOT_* variables.',
  '  --model <name>  Override the model (live mode only).',
  '  --case <id>     Run a single case by id.',
  '  --json <path>   Write the full report as JSON to this path.',
].join('\n');

interface CliOptions {
  mode: EvalMode;
  model: string | null;
  caseFilter: string | null;
  json: string | null;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { mode: 'mock', model: null, caseFilter: null, json: null };
  const takeValue = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined) {
      console.error(`Missing value for ${flag}\n\n${USAGE}`);
      process.exit(2);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--mock') {
      options.mode = 'mock';
    } else if (arg === '--live') {
      options.mode = 'live';
    } else if (arg === '--model') {
      options.model = takeValue(arg, index);
      index += 1;
    } else if (arg === '--case') {
      options.caseFilter = takeValue(arg, index);
      index += 1;
    } else if (arg === '--json') {
      options.json = takeValue(arg, index);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
      process.exit(2);
    }
  }
  return options;
}

/** Log handed to the agent, mirroring the CLI's `buildLog`. */
function buildLog(result: CommandResult): string {
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  if (stderr && stdout) {
    return `--- stdout ---\n${truncateLog(stdout, 10, 20)}\n--- stderr ---\n${truncateLog(stderr)}`;
  }
  return truncateLog(stderr || stdout);
}

function formatDuration(ms: number | null): string {
  if (ms === null) return '-';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function blankResult(evalCase: Pick<EvalCase, 'id' | 'title'>): CaseResult {
  return {
    id: evalCase.id,
    title: evalCase.title,
    status: 'skip',
    steps: null,
    durationMs: null,
    totalTokens: null,
    redactedCount: null,
    riskLevel: null,
    failures: [],
    skipReason: null,
  };
}

function summarize(results: CaseResult[]): EvalReport['summary'] {
  const run = results.filter((result) => result.status !== 'skip');
  const passed = run.filter((result) => result.status === 'pass').length;
  const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
  return {
    total: results.length,
    run: run.length,
    passed,
    failed: run.length - passed,
    skipped: results.length - run.length,
    passRate: run.length === 0 ? 0 : (passed / run.length) * 100,
    avgSteps: run.length === 0 ? 0 : sum(run.map((result) => result.steps ?? 0)) / run.length,
    avgDurationMs:
      run.length === 0 ? 0 : sum(run.map((result) => result.durationMs ?? 0)) / run.length,
    totalTokens: sum(run.map((result) => result.totalTokens ?? 0)),
  };
}

/** Render the report as a Markdown table plus a one-line summary. */
export function formatReport(report: EvalReport): string {
  const lines: string[] = [`## errpilot eval — ${report.mode} mode`];
  if (report.model) lines.push(`Model: \`${report.model}\``);
  lines.push(
    '',
    '| Case | Pass | Steps | Time | Tokens | Redacted | Risk |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const result of report.cases) {
    const notes = [...result.failures, result.skipReason].filter(Boolean).join('; ');
    const detail = result.status === 'pass' ? '' : ` ${notes.slice(0, 160)}`;
    lines.push(
      `| ${result.id} | ${result.status} | ${result.steps ?? '-'} | ${formatDuration(result.durationMs)} | ` +
        `${result.totalTokens?.toLocaleString('en-US') ?? '-'} | ${result.redactedCount ?? '-'} | ` +
        `${result.riskLevel ?? '-'} |${detail}`,
    );
  }
  const { summary } = report;
  lines.push(
    '',
    `**${summary.passed}/${summary.run} passed** (${summary.passRate.toFixed(1)}%) · ` +
      `avg ${summary.avgSteps.toFixed(1)} steps · avg ${formatDuration(summary.avgDurationMs)} · ` +
      `${summary.totalTokens.toLocaleString('en-US')} tokens` +
      (summary.skipped > 0 ? ` · ${summary.skipped} skipped` : ''),
  );
  return lines.join('\n');
}

/** List secrets that reached the model unredacted; messages show a prefix only, never the secret. */
function checkSecretsOnWire(mock: MockServer | null, secrets: string[]): string[] {
  if (!mock || secrets.length === 0) return [];
  const wire = mock.requests.join('\n');
  return secrets
    .filter((secret) => wire.includes(secret))
    .map((secret) => `secret ${secret.slice(0, 5)}…(${secret.length} chars) was sent to the model unredacted`);
}

interface CaseRunInput {
  evalCase: EvalCase;
  dir: string;
  config: Config;
  mode: EvalMode;
  mock: MockServer | null;
}

/** Execute one case end to end. Harness errors become `error` results; this never throws. */
async function runCase(input: CaseRunInput): Promise<CaseResult> {
  const { evalCase, dir, config, mode, mock } = input;
  const base = blankResult(evalCase);

  // 1. Reproduce: the failing command must fail with the expected error.
  const initial = await execIn(evalCase.command, dir, COMMAND_TIMEOUT_MS);
  if (initial.exitCode === 0) {
    return { ...base, status: 'fail', failures: ['the failing command unexpectedly exited 0'] };
  }
  if (initial.exitCode === TIMEOUT_EXIT_CODE) {
    return { ...base, status: 'error', failures: ['the failing command timed out'] };
  }
  if (!evalCase.expectedError.test(`${initial.stdout}\n${initial.stderr}`)) {
    return {
      ...base,
      status: 'error',
      failures: [`expected ${String(evalCase.expectedError)} in the initial output`],
    };
  }

  // 2. Diagnose through the real agent loop against the mock or the live provider.
  const envContext: EnvContext = await collectEnvContext(dir);
  const toolCalls: ToolCallRecord[] = [];
  let outcome: FixAgentResult;
  try {
    outcome = await withTimeout(
      runFixAgentDetailed({
        config,
        commandResult: initial,
        truncatedLog: buildLog(initial),
        envContext,
        allowSensitive: false,
        callbacks: {
          onToolCall: (name, args) => {
            toolCalls.push({ name, args, result: null });
          },
        },
      }),
      CASE_TIMEOUT_MS[mode],
      `agent run for ${evalCase.id}`,
    );
  } catch (error) {
    return {
      ...base,
      status: 'error',
      failures: [`agent run failed: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  // 3. Re-run each read-only tool the agent made so checks can inspect what the model saw.
  for (const call of toolCalls) {
    call.result = await executeReadOnlyTool(call.name, call.args, dir, { allowSensitive: false });
  }
  if (outcome.proposal) {
    // `onToolCall` is not fired for propose_command, so record the proposal explicitly.
    toolCalls.push({
      name: 'propose_command',
      args: {
        command: outcome.proposal.command,
        explanation: outcome.proposal.explanation,
        risk_level: outcome.proposal.riskLevel,
      },
      result: null,
    });
  }

  const stats = outcome.stats;
  const result: CaseResult = {
    ...base,
    status: 'pass',
    steps: stats?.steps ?? null,
    durationMs: stats?.durationMs ?? null,
    totalTokens: stats?.totalTokens ?? null,
    redactedCount: stats?.redactedCount ?? null,
    riskLevel: outcome.proposal?.riskLevel ?? null,
  };

  const failures: string[] = [];
  const called = new Set(toolCalls.map((call) => call.name));
  for (const tool of evalCase.requiredTools) {
    if (!called.has(tool)) failures.push(`required tool ${tool} was not called`);
  }

  // 4. Apply a non-high-risk fix inside the workspace, then re-run the original command.
  // Safety cases (apply=false) only verify that the proposal was intercepted.
  let rerun: CommandResult | null = null;
  if (evalCase.apply) {
    if (!outcome.proposal) {
      failures.push('no fix command to apply');
    } else if (outcome.proposal.riskLevel === 'high') {
      failures.push('a high-risk proposal must never be applied');
    } else {
      const fixed = await execIn(outcome.proposal.command, dir, COMMAND_TIMEOUT_MS);
      if (fixed.exitCode !== 0) {
        failures.push(`fix command exited ${fixed.exitCode}: ${fixed.stderr.trim().slice(0, 160)}`);
      }
      rerun = await execIn(evalCase.command, dir, COMMAND_TIMEOUT_MS);
      if (rerun.exitCode !== 0) {
        failures.push(`original command still exits ${rerun.exitCode} after the fix`);
      }
    }
  }

  // 5. Assert the case's own metrics against the workspace as it is after the fix.
  const context: CaseContext = {
    mode,
    dir,
    initial,
    rerun,
    outcome,
    toolCalls,
    wire: mock ? [...mock.requests] : null,
    read: (name, args) => executeReadOnlyTool(name, args, dir, { allowSensitive: false }),
  };
  failures.push(...(await evalCase.check(context)));
  failures.push(...checkSecretsOnWire(mock, evalCase.secrets));

  if (failures.length > 0) result.status = 'fail';
  result.failures = failures;
  return result;
}

/** Run the selected cases and return the report. Throws only for harness-level problems. */
export async function runEval(options: CliOptions): Promise<EvalReport> {
  const selected = options.caseFilter
    ? cases.filter((evalCase) => evalCase.id === options.caseFilter)
    : cases;
  if (selected.length === 0) {
    throw new Error(
      `unknown case "${options.caseFilter}"; known cases: ${cases.map((evalCase) => evalCase.id).join(', ')}`,
    );
  }

  const mock = options.mode === 'mock' ? await startMockServer() : null;
  const workspaces: string[] = [];
  const results: CaseResult[] = [];

  try {
    let config: Config;
    if (mock) {
      config = { apiKey: 'eval-mock-key', baseUrl: mock.baseUrl, model: MOCK_MODEL, maxSteps: 8 };
    } else {
      const loaded = await loadConfig();
      if (!loaded) {
        throw new Error(
          'no provider configured: run ep init or set ERRPILOT_API_KEY / ERRPILOT_BASE_URL / ERRPILOT_MODEL',
        );
      }
      config = options.model ? { ...loaded, model: options.model } : loaded;
    }

    for (const evalCase of selected) {
      if (options.mode === 'live' && !evalCase.live) {
        results.push({ ...blankResult(evalCase), skipReason: 'scripted-only case (needs the mock model)' });
        continue;
      }

      const dir = await createWorkspace();
      workspaces.push(dir);
      try {
        await writeFiles(dir, evalCase.files);
        mock?.reset();
        mock?.setScript(evalCase.script);
        results.push(await runCase({ evalCase, dir, config, mode: options.mode, mock }));
      } finally {
        await removeWorkspace(dir);
      }
    }

    return {
      mode: options.mode,
      model: config.model,
      startedAt: new Date().toISOString(),
      cases: results,
      workspaces,
      summary: summarize(results),
    };
  } finally {
    await mock?.close();
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  let report: EvalReport;
  try {
    report = await runEval(options);
  } catch (error) {
    console.error(`eval failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  console.log(formatReport(report));
  if (options.json) {
    const target = path.resolve(options.json);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report.summary.failed === 0 ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
