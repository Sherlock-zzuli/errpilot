import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { runFixAgent, runFixAgentDetailed } from '../src/agent/loop.js';
import type { CommandResult, Config, EnvContext } from '../src/types.js';

interface MockToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

interface MockMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: MockToolCall[];
  reasoning_content?: string;
}

interface MockChatRequest {
  model: string;
  messages: MockMessage[];
  tools?: Array<{ type: string; function: { name: string; description?: string } }>;
  tool_choice?: unknown;
}

interface MockServer {
  baseUrl: string;
  requests: MockChatRequest[];
  close: () => Promise<void>;
}

function startMockServer(
  handler: (request: MockChatRequest, index: number) => Record<string, unknown>,
): Promise<MockServer> {
  return new Promise((resolve) => {
    const requests: MockChatRequest[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed: MockChatRequest;
        try {
          parsed = JSON.parse(body) as MockChatRequest;
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
          return;
        }
        const index = requests.length;
        requests.push(parsed);
        try {
          const payload = handler(parsed, index);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: error instanceof Error ? error.message : String(error) },
            }),
          );
        }
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
}

function chatCompletion(message: Record<string, unknown>, finishReason = 'stop'): Record<string, unknown> {
  return {
    id: `chatcmpl-${Math.random().toString(36).slice(2)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: null, ...message },
        finish_reason: finishReason,
      },
    ],
  };
}

function toolCall(id: string, name: string, args: unknown): MockToolCall {
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  };
}

let workspace = '';

before(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), 'errpilot-loop-'));
  await writeFile(
    path.join(workspace, 'package.json'),
    '{\n  "name": "loop-fixture",\n  "version": "1.0.0"\n}\n',
  );
  await writeFile(path.join(workspace, 'notes.txt'), 'hello\n');
});

after(async () => {
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

const commandResult: CommandResult = {
  command: 'npm run build',
  exitCode: 1,
  stdout: '',
  stderr: "Error: Cannot find module 'foo'",
  durationMs: 123,
};

function makeEnvContext(): EnvContext {
  return {
    os: `${os.platform()} ${os.release()}`,
    shell: 'cmd.exe',
    cwd: workspace,
    projectFiles: ['package.json'],
  };
}

function configFor(baseUrl: string, maxSteps = 6): Config {
  return { apiKey: 'test-key', baseUrl, model: 'mock-model', maxSteps };
}

describe('runFixAgentDetailed – ReAct loop', () => {
  test('thought → read_file → malformed arguments → list_dir → propose_command', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            content: '我先查看 package.json 和项目结构。',
            reasoning_content: '需要先读配置文件',
            tool_calls: [
              toolCall('call_read', 'read_file', { path: 'package.json', start_line: 1, end_line: 4 }),
            ],
          },
          'tool_calls',
        );
      }
      if (index === 1) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_bad_json', 'read_file', '{not valid json'),
              toolCall('call_list', 'list_dir', { path: '.' }),
            ],
          },
          'tool_calls',
        );
      }
      return chatCompletion(
        {
          tool_calls: [
            toolCall('call_propose', 'propose_command', {
              command: 'npm install',
              explanation: '缺少依赖包，需要安装项目依赖。',
              risk_level: 'low',
            }),
          ],
        },
        'tool_calls',
      );
    });
    t.after(() => server.close());

    const thoughts: string[] = [];
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const proposals: Array<{ command: string; explanation: string; riskLevel: string; warning?: string }> = [];

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: "Error: Cannot find module 'foo'",
      envContext: makeEnvContext(),
      callbacks: {
        onThought: (text) => thoughts.push(text),
        onToolCall: (name, args) => toolCalls.push({ name, args }),
        onProposeCommand: (proposal) => proposals.push(proposal),
      },
    });

    // Final result: low risk declared by the model is upgraded to medium by the sandbox.
    assert.ok(result.proposal, 'expected a proposal');
    assert.equal(result.analysis, null);
    assert.equal(result.proposal.command, 'npm install');
    assert.equal(result.proposal.explanation, '缺少依赖包，需要安装项目依赖。');
    assert.equal(result.proposal.riskLevel, 'medium');
    assert.equal(result.proposal.warning, undefined);

    // Three round trips: thought+read_file, malformed+list_dir, propose_command.
    assert.equal(server.requests.length, 3);

    const firstRequest = server.requests[0]!;
    assert.equal(firstRequest.model, 'mock-model');
    assert.equal(firstRequest.tool_choice, 'auto');
    assert.deepEqual(
      firstRequest.tools?.map((tool) => tool.function.name),
      ['read_file', 'list_dir', 'propose_command'],
    );
    assert.equal(firstRequest.messages[0]?.role, 'system');
    assert.equal(firstRequest.messages[1]?.role, 'user');
    assert.ok(String(firstRequest.messages[1]?.content).includes('npm run build'));

    // Second request carries the assistant tool-call turn and the read_file result.
    const secondMessages = server.requests[1]!.messages;
    const assistantTurn = secondMessages.find(
      (message) => message.role === 'assistant' && Array.isArray(message.tool_calls),
    );
    assert.ok(assistantTurn, 'assistant tool-call turn must be sent back');
    assert.equal(assistantTurn.reasoning_content, '需要先读配置文件');
    const readResult = secondMessages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_read',
    );
    assert.ok(readResult, 'read_file tool result must be sent back');
    assert.ok(String(readResult.content).includes('1 | {'));
    assert.ok(String(readResult.content).includes('"name": "loop-fixture"'));

    // Third request contains the JSON parse error and the list_dir result.
    const thirdMessages = server.requests[2]!.messages;
    const badJsonResult = thirdMessages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_bad_json',
    );
    assert.ok(badJsonResult, 'malformed tool call must receive an error result');
    assert.ok(String(badJsonResult.content).includes('参数解析失败'));
    const listResult = thirdMessages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_list',
    );
    assert.ok(listResult, 'list_dir result must be sent back');
    assert.ok(String(listResult.content).includes('[FILE] package.json'));
    assert.ok(String(listResult.content).includes('[FILE] notes.txt'));

    // Callbacks.
    assert.deepEqual(thoughts, ['我先查看 package.json 和项目结构。']);
    assert.deepEqual(
      toolCalls.map((call) => call.name),
      ['read_file', 'list_dir'],
    );
    assert.deepEqual(toolCalls[0]?.args, { path: 'package.json', start_line: 1, end_line: 4 });
    assert.deepEqual(toolCalls[1]?.args, { path: '.' });
    assert.equal(proposals.length, 1);
    assert.deepEqual(proposals[0], result.proposal);
  });

  test('upgrades a catastrophic command declared as low to high with a warning', async (t) => {
    const server = await startMockServer(() =>
      chatCompletion(
        {
          tool_calls: [
            toolCall('call_propose', 'propose_command', {
              command: 'rm -rf /',
              explanation: '清理构建产物',
              risk_level: 'low',
            }),
          ],
        },
        'tool_calls',
      ),
    );
    t.after(() => server.close());

    const proposals: Array<{ riskLevel: string; warning?: string }> = [];
    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
      callbacks: { onProposeCommand: (proposal) => proposals.push(proposal) },
    });

    assert.ok(result.proposal);
    assert.equal(result.proposal.command, 'rm -rf /');
    assert.equal(result.proposal.riskLevel, 'high');
    assert.equal(typeof result.proposal.warning, 'string');
    assert.match(result.proposal.warning ?? '', /[\u4e00-\u9fff]/);
    assert.equal(result.analysis, null);
    assert.equal(proposals[0]?.riskLevel, 'high');
    assert.ok(proposals[0]?.warning);
  });

  test('keeps a declared high risk for an otherwise low-risk command', async (t) => {
    const server = await startMockServer(() =>
      chatCompletion(
        {
          tool_calls: [
            toolCall('call_propose', 'propose_command', {
              command: 'npm test',
              explanation: '运行测试验证修复',
              risk_level: 'high',
            }),
          ],
        },
        'tool_calls',
      ),
    );
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.ok(result.proposal);
    assert.equal(result.proposal.riskLevel, 'high');
    assert.equal(typeof result.proposal.warning, 'string');
    assert.ok((result.proposal.warning ?? '').length > 0);
  });

  test('returns plain-text diagnosis immediately without calling propose_command', async (t) => {
    const diagnosis =
      '这是人为抛出的测试错误（throw new Error），并非环境或依赖问题。\n建议直接删除调试代码，无需执行修复命令。';
    const server = await startMockServer(() => chatCompletion({ content: diagnosis }));
    t.after(() => server.close());

    const thoughts: string[] = [];
    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: pipe test',
      envContext: makeEnvContext(),
      callbacks: { onThought: (text) => thoughts.push(text) },
    });

    assert.equal(result.proposal, null);
    assert.equal(result.analysis, diagnosis);
    assert.equal(server.requests.length, 1, 'plain-text answer should end the loop immediately');
    assert.deepEqual(thoughts, [diagnosis]);
  });

  test('keeps the last non-empty analysis when maxSteps is exhausted', async (t) => {
    const server = await startMockServer((_request, index) =>
      chatCompletion(
        {
          content: `第 ${index + 1} 步：继续检查目录。`,
          tool_calls: [toolCall(`call_${index}`, 'list_dir', { path: '.' })],
        },
        'tool_calls',
      ),
    );
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl, 2),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.equal(result.proposal, null);
    assert.equal(result.analysis, '第 2 步：继续检查目录。');
    assert.equal(server.requests.length, 2);
  });

  test('returns null proposal and analysis without requests when maxSteps is 0', async () => {
    const result = await runFixAgentDetailed({
      config: configFor('http://127.0.0.1:9/v1', 0),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.deepEqual(result, { proposal: null, analysis: null });
  });
});

describe('runFixAgent – backwards-compatible wrapper', () => {
  test('returns the proposal produced by the agent', async (t) => {
    const server = await startMockServer(() =>
      chatCompletion(
        {
          tool_calls: [
            toolCall('call_propose', 'propose_command', {
              command: 'npm test',
              explanation: '运行测试验证修复',
              risk_level: 'low',
            }),
          ],
        },
        'tool_calls',
      ),
    );
    t.after(() => server.close());

    const proposal = await runFixAgent({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.ok(proposal);
    assert.equal(proposal.command, 'npm test');
    assert.equal(proposal.explanation, '运行测试验证修复');
    assert.equal(proposal.riskLevel, 'low');
    assert.equal(proposal.warning, undefined);
  });

  test('returns null when the model only answers with plain text', async (t) => {
    const server = await startMockServer(() => chatCompletion({ content: '纯文本诊断结论' }));
    t.after(() => server.close());

    const proposal = await runFixAgent({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.equal(proposal, null);
    assert.equal(server.requests.length, 1);
  });
});
