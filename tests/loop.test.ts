import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

function chatCompletion(
  message: Record<string, unknown>,
  finishReason = 'stop',
  usage?: Record<string, number>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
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
  if (usage) payload.usage = usage;
  return payload;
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
  await writeFile(
    path.join(workspace, 'leak.txt'),
    'const API_KEY = "sk-abcdefghijklmnopqrstuvwxyz";\nDB_PASSWORD=supersecret123\n',
  );
  await writeFile(
    path.join(workspace, '.env'),
    'API_KEY=sk-abcdefghijklmnopqrstuvwxyz\nDB_PASSWORD=supersecret123\n',
  );
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(
    path.join(workspace, 'src', 'feature.ts'),
    "// SEARCH_LOOP_NEEDLE\nexport function locateMe() {\n  return 'ok';\n}\n",
  );
  await writeFile(
    path.join(workspace, 'src', 'secret-api.ts'),
    'const API_KEY = "sk-searchabcdefghijklmnop";\nexport const placeholder = 1;\n',
  );
  await mkdir(path.join(workspace, 'secret-dir'), { recursive: true });
  await writeFile(
    path.join(workspace, 'secret-dir', 'sk-abcdefghijklmnopqrstuvwxyz.txt'),
    'not secret content\n',
  );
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
      ['read_file', 'list_dir', 'search_text', 'propose_command'],
    );
    assert.equal(firstRequest.messages[0]?.role, 'system');
    assert.equal(firstRequest.messages[1]?.role, 'user');
    assert.ok(String(firstRequest.messages[1]?.content).includes('npm run build'));
    const systemPrompt = String(firstRequest.messages[0]?.content);
    assert.ok(systemPrompt.includes('search_text'));
    assert.ok(systemPrompt.includes('[REDACTED]'));
    assert.ok(systemPrompt.includes('--allow-sensitive'));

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

    // Run statistics.
    assert.ok(result.stats, 'stats must be present');
    assert.equal(result.stats?.steps, 3);
    assert.equal(result.stats?.redactedCount, 0);
    assert.equal(typeof result.stats?.durationMs, 'number');
    assert.ok((result.stats?.durationMs ?? -1) >= 0);
    assert.equal(result.stats?.promptTokens, undefined);
    assert.equal(result.stats?.completionTokens, undefined);
    assert.equal(result.stats?.totalTokens, undefined);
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
    assert.equal(result.stats?.steps, 1);
    assert.equal(result.stats?.redactedCount, 0);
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
    assert.equal(result.stats?.steps, 2);
    assert.equal(result.stats?.redactedCount, 0);
  });

  test('returns null proposal and analysis without requests when maxSteps is 0', async () => {
    const result = await runFixAgentDetailed({
      config: configFor('http://127.0.0.1:9/v1', 0),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.equal(result.proposal, null);
    assert.equal(result.analysis, null);
    assert.ok(result.stats);
    assert.equal(result.stats?.steps, 0);
    assert.equal(result.stats?.redactedCount, 0);
    assert.ok((result.stats?.durationMs ?? -1) >= 0);
    assert.equal(result.stats?.promptTokens, undefined);
    assert.equal(result.stats?.completionTokens, undefined);
    assert.equal(result.stats?.totalTokens, undefined);
  });
});

describe('runFixAgentDetailed – outbound redaction', () => {
  test('redacts the failed command and terminal log before sending them to the LLM', async (t) => {
    const server = await startMockServer(() => chatCompletion({ content: '根因已定位。' }));
    t.after(() => server.close());

    const rawCommand =
      'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" https://api.example.com/debug';
    const rawLog = 'Error: key sk-abcdefghijklmnopqrstuvwxyz rejected\nAPI_KEY=supersecret123';
    const rawResult: CommandResult = {
      command: rawCommand,
      exitCode: 1,
      stdout: '',
      stderr: '',
      durationMs: 50,
    };

    const thoughts: string[] = [];
    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult: rawResult,
      truncatedLog: rawLog,
      envContext: makeEnvContext(),
      callbacks: { onThought: (text) => thoughts.push(text) },
    });

    assert.equal(result.analysis, '根因已定位。');
    assert.equal(server.requests.length, 1);
    const userPrompt = String(server.requests[0]?.messages[1]?.content);
    assert.ok(userPrompt.includes('Bearer [REDACTED]'));
    assert.ok(userPrompt.includes('API_KEY=[REDACTED]'));
    assert.equal(userPrompt.includes('abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(userPrompt.includes('supersecret123'), false);
    assert.equal(result.stats?.redactedCount, 3);
    assert.equal(result.stats?.steps, 1);

    // Local output and callbacks are untouched by outbound redaction.
    assert.equal(rawResult.command, rawCommand);
    assert.ok(rawResult.command.includes('Bearer abcdefghijklmnopqrstuvwxyz'));
    assert.deepEqual(thoughts, ['根因已定位。']);
  });

  test('redacts stdout/stderr fallback when truncatedLog is empty', async (t) => {
    const server = await startMockServer(() => chatCompletion({ content: '已分析。' }));
    t.after(() => server.close());

    const rawResult: CommandResult = {
      command: 'npm run deploy',
      exitCode: 1,
      stdout: 'using token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      stderr: 'DATABASE_URL=postgres://alice:s3cr3t@db.example.com/app',
      durationMs: 10,
    };

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult: rawResult,
      truncatedLog: '',
      envContext: makeEnvContext(),
    });

    assert.equal(server.requests.length, 1);
    const userPrompt = String(server.requests[0]?.messages[1]?.content);
    assert.equal(userPrompt.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false);
    assert.equal(userPrompt.includes('s3cr3t'), false);
    assert.ok(userPrompt.includes('[REDACTED]'));
    assert.equal(result.stats?.redactedCount, 2);
  });

  test('redacts read_file tool output before writing it back to the conversation', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_leak', 'read_file', { path: 'leak.txt', start_line: 1, end_line: 2 }),
            ],
          },
          'tool_calls',
        );
      }
      return chatCompletion({ content: '文件中的密钥是配置错误。' });
    });
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult: { ...commandResult, command: 'npm test', stderr: 'Error: auth failed' },
      truncatedLog: 'Error: auth failed',
      envContext: makeEnvContext(),
    });

    assert.equal(result.analysis, '文件中的密钥是配置错误。');
    assert.equal(server.requests.length, 2);
    const toolMessage = server.requests[1]?.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_leak',
    );
    assert.ok(toolMessage);
    const toolContent = String(toolMessage.content);
    assert.ok(toolContent.includes('API_KEY = "[REDACTED]"'));
    assert.ok(toolContent.includes('DB_PASSWORD=[REDACTED]'));
    assert.equal(toolContent.includes('sk-abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(toolContent.includes('supersecret123'), false);
    assert.equal(result.stats?.redactedCount, 2);
    assert.equal(result.stats?.steps, 2);
  });

  test('accumulates redactedCount across initial context and every read-only tool result', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_leak', 'read_file', { path: 'leak.txt', start_line: 1, end_line: 2 }),
              toolCall('call_list', 'list_dir', { path: 'secret-dir' }),
              toolCall('call_search', 'search_text', { query: 'API_KEY', path: 'src' }),
            ],
          },
          'tool_calls',
        );
      }
      return chatCompletion({ content: '已汇总所有脱敏结果。' });
    });
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult: {
        command:
          'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" https://api.example.com',
        exitCode: 1,
        stdout: '',
        stderr: '',
        durationMs: 20,
      },
      truncatedLog: 'API_KEY=supersecret123',
      envContext: makeEnvContext(),
    });

    assert.equal(result.analysis, '已汇总所有脱敏结果。');
    assert.equal(server.requests.length, 2);
    assert.equal(result.stats?.steps, 2);
    assert.equal(result.stats?.redactedCount, 6);

    const secondRequest = JSON.stringify(server.requests[1]?.messages ?? []);
    assert.equal(secondRequest.includes('abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(secondRequest.includes('supersecret123'), false);
    assert.equal(secondRequest.includes('sk-abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(secondRequest.includes('sk-searchabcdefghijklmnop'), false);

    const messages = server.requests[1]?.messages ?? [];
    const leak = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_leak');
    const list = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_list');
    const search = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_search');
    assert.ok(leak && list && search);
    assert.ok(String(leak.content).includes('API_KEY = "[REDACTED]"'));
    assert.ok(String(leak.content).includes('DB_PASSWORD=[REDACTED]'));
    assert.ok(String(list.content).includes('[FILE] [REDACTED].txt'));
    assert.ok(String(search.content).includes('const API_KEY = "[REDACTED]";'));

    const firstUser = String(server.requests[0]?.messages[1]?.content);
    assert.ok(firstUser.includes('Bearer [REDACTED]'));
    assert.ok(firstUser.includes('API_KEY=[REDACTED]'));
  });
});

describe('runFixAgentDetailed – sensitive files and search_text', () => {
  test('refuses sensitive files by default and shows the --allow-sensitive hint to the model', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_env', 'read_file', { path: '.env', start_line: 1, end_line: 2 }),
            ],
          },
          'tool_calls',
        );
      }
      return chatCompletion({ content: '需要用户检查 .env 配置。' });
    });
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: missing API key',
      envContext: makeEnvContext(),
    });

    assert.equal(server.requests.length, 2);
    const toolMessage = server.requests[1]?.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_env',
    );
    assert.ok(toolMessage);
    const content = String(toolMessage.content);
    assert.ok(content.includes('--allow-sensitive'));
    assert.match(content, /隐私保护/);
    assert.equal(content.includes('sk-abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(result.stats?.redactedCount, 0);
  });

  test('reads and redacts sensitive files when allowSensitive is true', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_env', 'read_file', { path: '.env', start_line: 1, end_line: 2 }),
            ],
          },
          'tool_calls',
        );
      }
      return chatCompletion({ content: '已读取脱敏后的 .env。' });
    });
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: missing API key',
      envContext: makeEnvContext(),
      allowSensitive: true,
    });

    assert.equal(server.requests.length, 2);
    const toolMessage = server.requests[1]?.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_env',
    );
    assert.ok(toolMessage);
    const content = String(toolMessage.content);
    assert.ok(content.includes('API_KEY=[REDACTED]'));
    assert.ok(content.includes('DB_PASSWORD=[REDACTED]'));
    assert.equal(content.includes('sk-abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(content.includes('supersecret123'), false);
    assert.equal(result.stats?.redactedCount, 2);
  });

  test('honours callbacks.allowSensitive as a fallback for reading sensitive files', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_env', 'read_file', { path: '.env', start_line: 1, end_line: 2 }),
            ],
          },
          'tool_calls',
        );
      }
      return chatCompletion({ content: 'ok' });
    });
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: missing API key',
      envContext: makeEnvContext(),
      callbacks: { allowSensitive: true },
    });

    const toolMessage = server.requests[1]?.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_env',
    );
    assert.ok(toolMessage);
    assert.ok(String(toolMessage.content).includes('API_KEY=[REDACTED]'));
    assert.equal(result.stats?.redactedCount, 2);
  });

  test('search_text locates files in the ReAct loop before read_file inspects them', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            content: '先用 search_text 定位函数。',
            tool_calls: [
              toolCall('call_search', 'search_text', { query: 'SEARCH_LOOP_NEEDLE', path: 'src' }),
            ],
          },
          'tool_calls',
        );
      }
      if (index === 1) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_read', 'read_file', {
                path: path.join('src', 'feature.ts'),
                start_line: 1,
                end_line: 4,
              }),
            ],
          },
          'tool_calls',
        );
      }
      return chatCompletion(
        {
          tool_calls: [
            toolCall('call_propose', 'propose_command', {
              command: 'npm test',
              explanation: '检查定位到的文件后运行测试。',
              risk_level: 'low',
            }),
          ],
        },
        'tool_calls',
      );
    });
    t.after(() => server.close());

    const toolCalls: string[] = [];
    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: locateMe failed',
      envContext: makeEnvContext(),
      callbacks: { onToolCall: (name) => toolCalls.push(name) },
    });

    assert.ok(result.proposal);
    assert.equal(result.proposal.command, 'npm test');
    assert.equal(server.requests.length, 3);
    assert.deepEqual(toolCalls, ['search_text', 'read_file']);

    const searchMessage = server.requests[1]?.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_search',
    );
    assert.ok(searchMessage);
    assert.equal(
      String(searchMessage.content),
      `${path.join('src', 'feature.ts')}:1: // SEARCH_LOOP_NEEDLE`,
    );

    const readMessage = server.requests[2]?.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_read',
    );
    assert.ok(readMessage);
    assert.ok(String(readMessage.content).includes('export function locateMe()'));
    assert.equal(result.stats?.steps, 3);
    assert.equal(result.stats?.redactedCount, 0);
  });

  test('redacts search_text matches before sending them back to the LLM', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            tool_calls: [toolCall('call_search', 'search_text', { query: 'API_KEY', path: 'src' })],
          },
          'tool_calls',
        );
      }
      return chatCompletion({ content: '搜索结果显示硬编码密钥。' });
    });
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: auth failed',
      envContext: makeEnvContext(),
    });

    assert.equal(server.requests.length, 2);
    const searchMessage = server.requests[1]?.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_search',
    );
    assert.ok(searchMessage);
    const content = String(searchMessage.content);
    assert.equal(
      content,
      `${path.join('src', 'secret-api.ts')}:1: const API_KEY = "[REDACTED]";`,
    );
    assert.equal(content.includes('sk-searchabcdefghijklmnop'), false);
    assert.equal(result.stats?.redactedCount, 1);
  });
});

describe('runFixAgentDetailed – usage statistics', () => {
  test('accumulates prompt, completion and total tokens across LLM rounds', async (t) => {
    const server = await startMockServer((_request, index) => {
      if (index === 0) {
        return chatCompletion(
          {
            tool_calls: [
              toolCall('call_read', 'read_file', {
                path: 'package.json',
                start_line: 1,
                end_line: 4,
              }),
            ],
          },
          'tool_calls',
          { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        );
      }
      return chatCompletion(
        {
          tool_calls: [
            toolCall('call_propose', 'propose_command', {
              command: 'npm install',
              explanation: '安装缺失依赖。',
              risk_level: 'low',
            }),
          ],
        },
        'tool_calls',
        { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
      );
    });
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: "Error: Cannot find module 'foo'",
      envContext: makeEnvContext(),
    });

    assert.ok(result.proposal);
    assert.ok(result.stats);
    assert.equal(result.stats?.steps, 2);
    assert.equal(result.stats?.promptTokens, 250);
    assert.equal(result.stats?.completionTokens, 50);
    assert.equal(result.stats?.totalTokens, 300);
    assert.equal(result.stats?.redactedCount, 0);
    assert.ok((result.stats?.durationMs ?? -1) >= 0);
  });

  test('leaves token fields undefined when the provider omits usage', async (t) => {
    const server = await startMockServer(() => chatCompletion({ content: '纯文本诊断。' }));
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.ok(result.stats);
    assert.equal(result.stats?.steps, 1);
    assert.equal(Object.hasOwn(result.stats ?? {}, 'promptTokens'), false);
    assert.equal(Object.hasOwn(result.stats ?? {}, 'completionTokens'), false);
    assert.equal(Object.hasOwn(result.stats ?? {}, 'totalTokens'), false);
  });

  test('keeps reported zero-valued usage as finite zeros', async (t) => {
    const server = await startMockServer(() =>
      chatCompletion({ content: '纯文本诊断。' }, 'stop', {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      }),
    );
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.equal(result.stats?.promptTokens, 0);
    assert.equal(result.stats?.completionTokens, 0);
    assert.equal(result.stats?.totalTokens, 0);
  });

  test('returns stats when an HTTP 200 response omits choices', async (t) => {
    const server = await startMockServer(() => ({
      id: 'chatcmpl-no-choices',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-model',
    }));
    t.after(() => server.close());

    const result = await runFixAgentDetailed({
      config: configFor(server.baseUrl),
      commandResult,
      truncatedLog: 'Error: boom',
      envContext: makeEnvContext(),
    });

    assert.equal(result.proposal, null);
    assert.equal(result.analysis, null);
    assert.equal(result.stats?.steps, 1);
    assert.equal(result.stats?.redactedCount, 0);
    assert.ok((result.stats?.durationMs ?? -1) >= 0);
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
