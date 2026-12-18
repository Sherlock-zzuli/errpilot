import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { executeReadOnlyTool, TOOLS_SCHEMA } from '../src/tools/registry.js';

interface ParameterSchema {
  type?: string;
  enum?: string[];
  description?: string;
}

interface ToolParameters {
  type?: string;
  properties?: Record<string, ParameterSchema>;
  required?: string[];
}

let root: string;
let workspace: string;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'errpilot-registry-'));
  workspace = path.join(root, 'project');
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(
    path.join(workspace, 'sample.txt'),
    Array.from({ length: 10 }, (_, i) => `row ${i + 1}`).join('\n'),
  );
  await writeFile(path.join(workspace, 'src', 'index.ts'), 'export const value = 42;\n');
  await writeFile(path.join(root, 'outside.txt'), 'secret');
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe('TOOLS_SCHEMA', () => {
  test('exposes exactly read_file, list_dir and propose_command', () => {
    assert.equal(TOOLS_SCHEMA.length, 3);
    assert.deepEqual(
      TOOLS_SCHEMA.map((tool) => tool.function.name),
      ['read_file', 'list_dir', 'propose_command'],
    );
  });

  test('every tool is a well-formed OpenAI function tool with a description', () => {
    for (const tool of TOOLS_SCHEMA) {
      assert.equal(tool.type, 'function');
      assert.equal(typeof tool.function.description, 'string');
      assert.ok((tool.function.description ?? '').length > 0);
      const params = tool.function.parameters as unknown as ToolParameters;
      assert.ok(params, `${tool.function.name} must define parameters`);
      assert.equal(params.type, 'object');
      assert.ok(params.properties, `${tool.function.name} must define properties`);
      assert.ok(Array.isArray(params.required));
    }
  });

  test('read_file declares path, start_line and end_line as required', () => {
    const tool = TOOLS_SCHEMA.find((item) => item.function.name === 'read_file');
    assert.ok(tool);
    const params = tool.function.parameters as unknown as ToolParameters;

    assert.equal(params.properties?.path?.type, 'string');
    assert.equal(params.properties?.start_line?.type, 'integer');
    assert.equal(params.properties?.end_line?.type, 'integer');
    assert.deepEqual(params.required, ['path', 'start_line', 'end_line']);
  });

  test('list_dir declares path as required', () => {
    const tool = TOOLS_SCHEMA.find((item) => item.function.name === 'list_dir');
    assert.ok(tool);
    const params = tool.function.parameters as unknown as ToolParameters;

    assert.equal(params.properties?.path?.type, 'string');
    assert.deepEqual(params.required, ['path']);
  });

  test('propose_command declares command, explanation and risk_level', () => {
    const tool = TOOLS_SCHEMA.find((item) => item.function.name === 'propose_command');
    assert.ok(tool);
    const params = tool.function.parameters as unknown as ToolParameters;

    assert.equal(params.properties?.command?.type, 'string');
    assert.equal(params.properties?.explanation?.type, 'string');
    assert.equal(params.properties?.risk_level?.type, 'string');
    assert.deepEqual(params.properties?.risk_level?.enum, ['low', 'medium', 'high']);
    assert.deepEqual(params.required, ['command', 'explanation', 'risk_level']);
  });
});

describe('executeReadOnlyTool', () => {
  test('dispatches read_file with string numbers coerced to integers', async () => {
    const result = await executeReadOnlyTool(
      'read_file',
      { path: 'sample.txt', start_line: '2', end_line: '4' },
      workspace,
    );
    assert.equal(result, ['2 | row 2', '3 | row 3', '4 | row 4'].join('\n'));
  });

  test('defaults start_line to 1 and end_line to start + 119', async () => {
    const withStart = await executeReadOnlyTool('read_file', { path: 'sample.txt' }, workspace);
    assert.ok(withStart.startsWith('1 | row 1'));
    assert.ok(withStart.includes('10 | row 10'));

    const fromLine8 = await executeReadOnlyTool(
      'read_file',
      { path: 'sample.txt', start_line: 8 },
      workspace,
    );
    assert.equal(fromLine8, ['8 | row 8', '9 | row 9', '10 | row 10'].join('\n'));
  });

  test('falls back to defaults for non-numeric line arguments', async () => {
    const result = await executeReadOnlyTool(
      'read_file',
      { path: 'sample.txt', start_line: 'not-a-number', end_line: 'oops' },
      workspace,
    );
    assert.ok(result.startsWith('1 | row 1'));
    assert.ok(result.includes('10 | row 10'));
  });

  test('accepts floats by truncating them to integers', async () => {
    const result = await executeReadOnlyTool(
      'read_file',
      { path: 'sample.txt', start_line: 2.9, end_line: 3.1 },
      workspace,
    );
    assert.equal(result, ['2 | row 2', '3 | row 3'].join('\n'));
  });

  test('handles non-object args without throwing', async () => {
    const asNull = null as unknown as Record<string, unknown>;
    const asArray = ['sample.txt', 1, 2] as unknown as Record<string, unknown>;

    assert.match(await executeReadOnlyTool('read_file', asNull, workspace), /参数错误/);
    assert.match(await executeReadOnlyTool('read_file', asArray, workspace), /参数错误/);
    assert.match(await executeReadOnlyTool('list_dir', asNull, workspace), /参数错误/);
  });

  test('reports missing or invalid path arguments', async () => {
    assert.match(await executeReadOnlyTool('read_file', {}, workspace), /参数错误/);
    assert.match(await executeReadOnlyTool('read_file', { path: '   ' }, workspace), /参数错误/);
    assert.match(await executeReadOnlyTool('read_file', { path: 42 }, workspace), /参数错误/);
    assert.match(await executeReadOnlyTool('list_dir', {}, workspace), /参数错误/);
  });

  test('dispatches list_dir', async () => {
    const result = await executeReadOnlyTool('list_dir', { path: 'src' }, workspace);
    assert.match(result, /\[FILE\] index\.ts/);
  });

  test('enforces path containment for both tools', async () => {
    assert.match(
      await executeReadOnlyTool('read_file', { path: '../outside.txt', start_line: 1, end_line: 2 }, workspace),
      /超出/,
    );
    assert.match(await executeReadOnlyTool('list_dir', { path: '..' }, workspace), /超出/);
  });

  test('reports unknown tools', async () => {
    const result = await executeReadOnlyTool('delete_file', { path: 'sample.txt' }, workspace);
    assert.match(result, /未知工具/);
    assert.ok(result.includes('delete_file'));
  });

  test('refuses to execute propose_command as a read-only tool', async () => {
    const result = await executeReadOnlyTool(
      'propose_command',
      { command: 'npm test', explanation: 'x', risk_level: 'low' },
      workspace,
    );
    assert.match(result, /propose_command/);
    assert.match(result, /不能通过 executeReadOnlyTool 执行/);
  });

  test('never throws when the cwd is invalid', async () => {
    const missingCwd = path.join(root, 'no-such-dir');
    const result = await executeReadOnlyTool('read_file', { path: 'sample.txt', start_line: 1, end_line: 1 }, missingCwd);
    assert.equal(typeof result, 'string');
    assert.match(result, /不存在/);
  });
});
