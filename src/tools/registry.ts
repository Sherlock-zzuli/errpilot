import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { listDir, MAX_LINES_PER_READ, readFileLines, searchText } from './fs.js';

/**
 * Tool definitions exposed to the LLM in OpenAI Function Calling format.
 * `read_file`, `list_dir` and `search_text` are read-only investigation tools;
 * `propose_command` does not execute anything — it is the structured signal
 * that the agent has produced its final fix proposal.
 */
export const TOOLS_SCHEMA = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: `读取当前项目目录内某个文件指定行号范围的代码片段。行号从 1 开始，返回内容带行号前缀（例如 "12 | const x = 1;"）；单次最多返回 ${MAX_LINES_PER_READ} 行，超出会自动截断。只读工具，用于查证报错堆栈中提到的真实代码与配置文件。`,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件路径（相对于项目根目录，或位于项目目录内的绝对路径）',
          },
          start_line: {
            type: 'integer',
            description: '起始行号（从 1 开始，包含该行）',
          },
          end_line: {
            type: 'integer',
            description: '结束行号（包含该行）',
          },
        },
        required: ['path', 'start_line', 'end_line'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description:
        '列出当前项目目录内指定目录的第一层内容，区分目录（[DIR]）与文件（[FILE]），自动忽略 node_modules、.git、dist、target、__pycache__。只读工具，用于确认项目目录结构。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '目录路径（相对于项目根目录，或位于项目目录内的绝对路径），使用 "." 表示项目根目录',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_text',
      description: `在当前项目目录内递归搜索包含指定文本或正则表达式的文件与行号，适合先根据函数名、错误文案、配置键名快速定位相关文件与行号，再用 read_file 精读上下文。默认（is_regex=false）按字面量不区分大小写搜索；is_regex=true 时把 query 作为 JavaScript 正则表达式并区分大小写搜索。自动忽略 node_modules、.git、dist、target、__pycache__，跳过超过 512 KB 的文件、二进制文件和敏感文件（如 .env、私钥、证书、凭据配置等）。每条结果格式为 "相对路径:行号: 行内容"（单行超过 200 字符会截断），默认最多返回 30 条、上限 50 条。`,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要搜索的关键词或正则表达式（非空，最多 200 个字符）',
          },
          path: {
            type: 'string',
            description:
              '搜索范围：目录或单个文件路径（相对于项目根目录，或位于项目目录内的绝对路径）；省略或使用 "." 表示项目根目录',
          },
          is_regex: {
            type: 'boolean',
            description:
              '是否将 query 作为 JavaScript 正则表达式解析：true 时区分大小写；默认 false 表示按字面量不区分大小写搜索',
          },
          max_results: {
            type: 'integer',
            description: '最多返回的匹配条数，默认 30，取值范围 1-50',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_command',
      description:
        '在查证并定位根因后调用，向用户提交最终修复方案。该工具不会执行任何命令，仅用于输出结构化修复建议；整个排查过程中只应在最后调用一次。',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description:
              '可直接执行的修复命令，语法必须严格匹配用户的操作系统与 Shell（例如 PowerShell 与 Bash 语法不同）',
          },
          explanation: {
            type: 'string',
            description: '用简明中文解释问题根因以及该命令的作用',
          },
          risk_level: {
            type: 'string',
            enum: ['low', 'medium', 'high'],
            description:
              '命令风险等级：low=只读或常规构建/测试；medium=删除文件、安装/卸载依赖、强制 Git 操作、提权或修改全局配置；high=可能损坏系统或造成数据不可恢复',
          },
        },
        required: ['command', 'explanation', 'risk_level'],
      },
    },
  },
] satisfies ChatCompletionTool[];

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Like `asNonEmptyString`, but preserves meaningful leading/trailing whitespace in queries. */
function asNonEmptyQuery(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/** Coerce a tool argument to an integer line number; returns undefined when invalid. */
function asLineNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && /^\s*-?\d+\s*$/.test(value)) {
    return Number.parseInt(value, 10);
  }
  return undefined;
}

/** Coerce a tool argument to a boolean; accepts real booleans and "true"/"1" strings. */
function asBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  if (typeof value === 'number') return value === 1;
  return false;
}

/**
 * Execute one of the read-only tools (`read_file` / `list_dir` / `search_text`).
 * `propose_command` is intentionally not executed here.
 * Invalid arguments, unknown tools and internal failures all resolve to a
 * descriptive string instead of throwing. `options.allowSensitive` is forwarded
 * to `read_file` and `search_text` so sensitive files are refused by default.
 */
export async function executeReadOnlyTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string = process.cwd(),
  options?: { allowSensitive?: boolean },
): Promise<string> {
  try {
    const safeArgs: Record<string, unknown> =
      args && typeof args === 'object' && !Array.isArray(args) ? args : {};

    if (name === 'read_file') {
      const filePath = asNonEmptyString(safeArgs.path);
      if (!filePath) {
        return '参数错误：工具 read_file 需要一个非空字符串参数 "path"。';
      }
      const start = Math.max(1, asLineNumber(safeArgs.start_line) ?? 1);
      const end = asLineNumber(safeArgs.end_line) ?? start + MAX_LINES_PER_READ - 1;
      return await readFileLines(filePath, start, end, cwd, options);
    }

    if (name === 'list_dir') {
      const dirPath = asNonEmptyString(safeArgs.path);
      if (!dirPath) {
        return '参数错误：工具 list_dir 需要一个非空字符串参数 "path"。';
      }
      return await listDir(dirPath, cwd);
    }

    if (name === 'search_text') {
      const query = asNonEmptyQuery(safeArgs.query);
      if (!query) {
        return '参数错误：工具 search_text 需要一个非空字符串参数 "query"。';
      }

      let searchPath: string | undefined;
      if (safeArgs.path !== undefined && safeArgs.path !== null) {
        if (typeof safeArgs.path !== 'string') {
          return '参数错误：工具 search_text 的参数 "path" 必须是字符串。';
        }
        const trimmedPath = safeArgs.path.trim();
        if (trimmedPath.length > 0) searchPath = trimmedPath;
      }

      return await searchText(query, cwd, {
        searchPath,
        isRegex: asBoolean(safeArgs.is_regex),
        maxResults: asLineNumber(safeArgs.max_results),
        allowSensitive: options?.allowSensitive,
      });
    }

    if (name === 'propose_command') {
      return '工具 "propose_command" 不能通过 executeReadOnlyTool 执行：它仅用于向用户提交修复方案，由 Agent 循环负责处理。';
    }

    return `未知工具："${name}"。可用的只读工具：read_file、list_dir、search_text。`;
  } catch (error) {
    return `工具执行失败：${error instanceof Error ? error.message : String(error)}`;
  }
}
