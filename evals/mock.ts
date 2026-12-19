import http from 'node:http';
import type { ScriptedTurn } from './types.js';

/** A scripted OpenAI-compatible Chat Completions server bound to 127.0.0.1. */
export interface MockServer {
  baseUrl: string;
  /** Raw request bodies received since the last `reset()`. */
  requests: string[];
  setScript: (script: ScriptedTurn[]) => void;
  reset: () => void;
  close: () => Promise<void>;
}

interface ChatMessage {
  role: string;
  tool_calls?: unknown;
}

interface ChatRequestBody {
  messages?: ChatMessage[];
  stream?: boolean;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  // Executor form: the project targets lib ES2022, where Promise.withResolvers is unavailable.
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/**
 * Start a scripted OpenAI-compatible Chat Completions server on
 * `127.0.0.1` (random port). The reply for a request is chosen by its turn
 * index — the number of assistant tool-call rounds already present in the
 * request — so the server stays stateless per case and the agent loop drives
 * the whole exchange. Each turn emits the scripted tool calls plus a fixed
 * `usage` block.
 */
export function startMockServer(): Promise<MockServer> {
  // Executor form: the project targets lib ES2022, where Promise.withResolvers is unavailable.
  return new Promise<MockServer>((resolve, reject) => {
    let script: ScriptedTurn[] = [];
    const requests: string[] = [];

    const server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/chat/completions') {
        sendJson(res, 404, { error: { message: `unexpected request ${req.method} ${req.url}` } });
        return;
      }

      const body = await readBody(req);
      requests.push(body);

      let parsed: ChatRequestBody;
      try {
        parsed = JSON.parse(body) as ChatRequestBody;
      } catch {
        sendJson(res, 400, { error: { message: 'invalid JSON body' } });
        return;
      }
      if (parsed.stream === true) {
        sendJson(res, 400, { error: { message: 'streaming is not supported by the eval mock' } });
        return;
      }

      const turnIndex = (parsed.messages ?? []).filter(
        (message) => Array.isArray(message.tool_calls) && message.tool_calls.length > 0,
      ).length;
      const turn = script[turnIndex];
      if (!turn) {
        sendJson(res, 400, {
          error: { message: `eval script exhausted: no turn ${turnIndex}` },
        });
        return;
      }

      sendJson(res, 200, {
        id: `chatcmpl-eval-${turnIndex}`,
        object: 'chat.completion',
        created: 0,
        model: 'mock-model',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: turn.calls.map((call, index) => ({
                id: `call-${turnIndex}-${index}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              })),
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: turn.usage.promptTokens,
          completion_tokens: turn.usage.completionTokens,
          total_tokens: turn.usage.promptTokens + turn.usage.completionTokens,
        },
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        setScript: (next: ScriptedTurn[]) => {
          script = next;
        },
        reset: () => {
          requests.length = 0;
        },
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
}
