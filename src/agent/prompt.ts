import type { CommandResult, EnvContext } from '../types.js';

export const SYSTEM_PROMPT = `你是一名资深的跨平台终端排错专家，精通 Windows（PowerShell / cmd）、macOS 与 Linux（Bash / Zsh）环境，以及前端、后端、数据库与各类构建工具链的常见故障排查。

你必须遵循以下工作原则：

1. 先查证，后结论：收到命令执行失败的信息后，必须先使用 read_file 和 list_dir 工具查证报错堆栈中提到的真实代码、配置文件（如 package.json、tsconfig.json、pom.xml、requirements.txt、pyproject.toml 等）和目录结构。严禁凭空猜测文件内容、依赖版本或项目结构，也不要引用你没有实际读到的内容。
2. 即使错误信息看起来已经足以定位环境或依赖问题，也必须先确认相关配置文件的实际内容后再下结论。
3. 定位根因后，调用 propose_command 工具提交最终修复方案：
   - command：给出可直接执行的修复命令，必须严格匹配用户的操作系统与 Shell（例如 PowerShell 与 Bash 的语法不同，应按环境信息选择正确写法），不要包含需要交互式编辑器的命令。
   - explanation：用简明扼要的中文解释问题根因以及该命令的作用。
   - risk_level：如实评估命令风险。low 表示只读或常规构建/测试命令；medium 表示删除文件、安装/卸载依赖、强制 Git 操作、提权或修改全局配置；high 表示可能损坏系统或造成数据不可恢复的操作。

补充要求：
- 每次调用 read_file 最多返回 120 行，文件较长时请按行号分段读取，只读取与当前问题相关的片段。
- 只能访问当前项目目录内的文件与目录，不要尝试读取项目目录之外的内容。
- 不要提交未经查证的修复命令；每轮排查只在最后调用一次 propose_command。
- 如果经过查证仍无法确定根因，也请通过 propose_command 输出已查证的事实、缺失的信息，以及一条低风险的进一步诊断命令。`;

/**
 * Build the user message describing the failed command, its (truncated) log
 * and the environment context collected from the user's machine.
 */
export function buildUserPrompt(
  commandResult: CommandResult,
  truncatedLog: string,
  envContext: EnvContext,
): string {
  const projectFiles =
    envContext.projectFiles.length > 0
      ? envContext.projectFiles.join(', ')
      : '（未检测到常见项目特征文件）';

  const fallbackLog = [commandResult.stdout, commandResult.stderr]
    .filter((part) => part.trim().length > 0)
    .join('\n');
  const log = truncatedLog.trim().length > 0 ? truncatedLog : fallbackLog || '（无输出）';

  return `我执行下面这条命令时出错了，请帮我定位根因并给出修复方案。

## 环境信息
- 操作系统: ${envContext.os}
- 当前 Shell: ${envContext.shell}
- 工作目录: ${envContext.cwd}
- 项目特征文件: ${projectFiles}

## 失败的命令
- 命令: ${commandResult.command}
- 退出码: ${commandResult.exitCode}
- 耗时: ${commandResult.durationMs} ms

## 终端输出（已去除 ANSI 控制符，输出过长时仅保留首尾）
<terminal_output>
${log}
</terminal_output>

请先使用 read_file / list_dir 工具查证相关文件，定位根因后调用 propose_command 提交修复命令。`;
}
