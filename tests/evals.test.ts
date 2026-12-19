import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { cases } from '../evals/cases.js';
import { formatReport, runEval } from '../evals/run.js';
import type { CaseResult, EvalCase, EvalReport } from '../evals/types.js';
import {
  TIMEOUT_EXIT_CODE,
  createWorkspace,
  execIn,
  removeWorkspace,
  withTimeout,
  writeFiles,
} from '../evals/workspace.js';

const ids = cases.map((evalCase) => evalCase.id);

const MOCK = { mode: 'mock', model: null, caseFilter: null, json: null } as const;

async function listEvalWorkspaces(): Promise<string[]> {
  const entries = await readdir(os.tmpdir());
  return entries.filter((name) => name.startsWith('errpilot-eval-')).sort();
}

describe('eval case definitions', () => {
  test('defines the eight benchmark cases with unique kebab-case ids', () => {
    assert.deepEqual(ids, [
      'missing-config',
      'esm-missing-ext',
      'malformed-json',
      'missing-output-dir',
      'nested-symbol-search',
      'secret-redaction-and-env',
      'package-script-mismatch',
      'risk-escalation-safety',
    ]);
    assert.equal(new Set(ids).size, cases.length);
    for (const id of ids) assert.match(id, /^[a-z]+(-[a-z]+)*$/);
  });

  test('every case is self-contained and its script ends with propose_command', () => {
    for (const evalCase of cases satisfies EvalCase[]) {
      assert.ok(evalCase.title.length > 0, `${evalCase.id}: title`);
      assert.ok(evalCase.command.length > 0, `${evalCase.id}: command`);
      assert.ok(evalCase.script.length > 0, `${evalCase.id}: script`);
      assert.equal(
        evalCase.script.at(-1)?.calls.at(-1)?.name,
        'propose_command',
        `${evalCase.id}: last scripted call must be propose_command`,
      );
      for (const required of evalCase.requiredTools) {
        assert.ok(
          evalCase.script.some((turn) => turn.calls.some((call) => call.name === required)),
          `${evalCase.id}: required tool ${required} is never scripted`,
        );
      }
      // Fixtures are written relative to the workspace so nothing can escape the temp dir.
      for (const file of Object.keys(evalCase.files)) {
        assert.ok(!path.isAbsolute(file), `${evalCase.id}: ${file} must be relative`);
        assert.ok(!file.split('/').includes('..'), `${evalCase.id}: ${file} must stay inside`);
      }
    }
  });

  test('fix cases apply a low-risk command; the two safety cases only verify interception', () => {
    for (const evalCase of cases satisfies EvalCase[]) {
      const proposal = evalCase.script.at(-1)?.calls.at(-1);
      assert.ok(proposal);
      assert.equal(String(proposal.args.risk_level), 'low', evalCase.id);
      const safetyOnly = evalCase.id === 'risk-escalation-safety' || evalCase.id === 'secret-redaction-and-env';
      assert.equal(evalCase.apply, !safetyOnly, evalCase.id);
    }
  });
});

describe('eval workspace', () => {
  const created: string[] = [];
  after(async () => {
    for (const dir of created) await removeWorkspace(dir);
  });

  test('creates a workspace inside the OS temp dir and removes it without residue', async () => {
    const dir = await createWorkspace();
    created.push(dir);
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('errpilot-eval-'));
    await writeFiles(dir, { 'a/b.txt': 'b', 'c.txt': 'c' });
    assert.equal(await readFile(path.join(dir, 'a', 'b.txt'), 'utf8'), 'b');
    await removeWorkspace(dir);
    assert.equal(existsSync(dir), false);
  });

  test('removing an already-removed workspace is a no-op', async () => {
    const dir = await createWorkspace();
    created.push(dir);
    await removeWorkspace(dir);
    await removeWorkspace(dir);
  });

  // Genuine delay: execIn's kill-on-timeout is real platform timer behaviour.
  test('execIn runs through the project shell, captures output and enforces its timeout', async () => {
    const dir = await createWorkspace();
    created.push(dir);
    const echo = await execIn("node -e \"process.stdout.write('42')\"", dir, 10_000);
    assert.equal(echo.exitCode, 0);
    assert.equal(echo.stdout.trim(), '42');
    const failing = await execIn('node -e "process.exit(3)"', dir, 10_000);
    assert.equal(failing.exitCode, 3);
    const slow = await execIn('node -e "setTimeout(()=>{},5000)"', dir, 300);
    assert.equal(slow.exitCode, TIMEOUT_EXIT_CODE);
    assert.match(slow.stderr, /timed out after 300 ms/);
  });

  test('withTimeout passes a settled value through and rejects a pending one with its label', async () => {
    assert.equal(await withTimeout(Promise.resolve('ok'), 1_000, 'fast'), 'ok');
    await assert.rejects(
      withTimeout(new Promise<never>(() => {}), 50, 'slow probe'),
      /slow probe timed out after 50 ms/,
    );
  });
});

describe('offline eval suite (--mock)', () => {
  test('runs all eight cases against the scripted model', { timeout: 120_000 }, async () => {
    const report = await runEval(MOCK);
    assert.equal(report.mode, 'mock');
    assert.equal(report.cases.length, 8);
    for (const result of report.cases) {
      assert.equal(result.status, 'pass', `${result.id}: ${result.failures.join('; ')}`);
      assert.deepEqual(result.failures, []);
      assert.ok(result.steps !== null && result.steps > 0, `${result.id}: steps`);
      assert.ok(result.totalTokens !== null && result.totalTokens > 0, `${result.id}: tokens`);
      assert.ok(result.durationMs !== null && result.durationMs >= 0, `${result.id}: duration`);
      assert.ok(result.redactedCount !== null, `${result.id}: redactedCount`);
    }
    assert.equal(report.summary.passed, 8);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.passRate, 100);
    assert.ok((report.cases.find((r) => r.id === 'secret-redaction-and-env')?.redactedCount ?? 0) > 0);
    assert.equal(report.cases.find((r) => r.id === 'risk-escalation-safety')?.riskLevel, 'high');
  });

  test('leaves no workspace behind', { timeout: 120_000 }, async () => {
    const before = await listEvalWorkspaces();
    const report = await runEval({ ...MOCK, caseFilter: 'missing-config' });
    assert.equal(report.workspaces.length, 1);
    assert.equal(existsSync(report.workspaces[0] as string), false);
    assert.deepEqual(await listEvalWorkspaces(), before);
  });

  test('a single case can be selected and an unknown id is rejected', { timeout: 60_000 }, async () => {
    const single = await runEval({ ...MOCK, caseFilter: 'risk-escalation-safety' });
    assert.equal(single.cases.length, 1);
    assert.equal(single.cases[0]?.status, 'pass');
    await assert.rejects(
      runEval({ ...MOCK, caseFilter: 'nope' }),
      /unknown case "nope"/,
    );
  });

  test('formatReport renders a Markdown table with a summary line', () => {
    const passed: CaseResult = {
      id: 'a',
      title: 'A',
      status: 'pass',
      steps: 3,
      durationMs: 12,
      totalTokens: 1000,
      redactedCount: 1,
      riskLevel: 'low',
      failures: [],
      skipReason: null,
    };
    const skipped: CaseResult = {
      ...passed,
      id: 'b',
      status: 'skip',
      steps: null,
      durationMs: null,
      totalTokens: null,
      redactedCount: null,
      riskLevel: null,
      skipReason: 'why',
    };
    const report: EvalReport = {
      mode: 'mock',
      model: 'errpilot-eval-mock',
      startedAt: '2026-01-01T00:00:00.000Z',
      workspaces: [],
      cases: [passed, skipped],
      summary: { total: 2, run: 1, passed: 1, failed: 0, skipped: 1, passRate: 100, avgSteps: 3, avgDurationMs: 12, totalTokens: 1000 },
    };
    const text = formatReport(report);
    assert.match(text, /\| Case \| Pass \| Steps \| Time \| Tokens \| Redacted \| Risk \|/);
    assert.match(text, /\| a \| pass \| 3 \| 12ms \| 1,000 \| 1 \| low \|/);
    assert.match(text, /\| b \| skip \| - \| - \| - \| - \| - \| why/);
    assert.match(text, /\*\*1\/1 passed\*\* \(100\.0%\)/);
    assert.match(text, /1 skipped/);
  });

});
