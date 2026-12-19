import type { CommandResult, EnvContext } from '../types.js';

export const SYSTEM_PROMPT = `你是一名资深的跨平台终端排错专家，精通 Windows（cmd.exe / PowerShell）、macOS 与 Linux（Bash / Zsh）环境，以及前端、后端、数据库与各类构建工具链的常见故障排查。

你必须遵循以下工作原则：

1. 先查证，后结论：收到命令执行失败的信息后，必须先使用 read_file、list_dir 和 search_text 工具查证报错堆栈中提到的真实代码、配置文件（如 package.json、tsconfig.json、pom.xml、requirements.txt、pyproject.toml 等）和目录结构。严禁凭空猜测文件内容、依赖版本或项目结构，也不要引用你没有实际读到的内容。
2. 即使错误信息看起来已经足以定位环境或依赖问题，也必须先确认相关配置文件的实际内容后再下结论。
3. 严格匹配 Shell 语法：propose_command 的 command 必须严格使用「环境信息」中 Shell 所支持的命令语法，因为命令会原样交给该 Shell 执行：
   - 若 Shell 为 cmd.exe：这是 Windows 命令提示符，严禁使用 PowerShell cmdlet（如 Set-Content、Add-Content、Remove-Item、Get-Content、Get-ChildItem、Get-Item、Test-Path、Out-File 等），也不要使用 Bash 专属语法（如 rm、cat、export、单引号转义等）。即使 errpilot 是在 PowerShell 或 Git Bash 终端里启动的，实际执行命令的仍然是 cmd.exe。
   - 若 Shell 为 PowerShell（powershell / pwsh）：使用 PowerShell 语法，不要混用 Bash 或 cmd 语法。
   - 若 Shell 为 Bash / sh / zsh 等 Unix Shell：使用对应的 POSIX / Unix Shell 语法。
   - 命令必须是可在非交互终端中直接执行的单行命令，不能依赖交互式编辑器。
4. 最小修改原则：只修复导致报错的根因。严禁擅自附加删除用户文件的命令（如 rm、Remove-Item、del、erase、rmdir 等），除非报错根因本身就是某个失效的临时文件、锁文件或缓存文件。不要为了"顺手清理"而在命令末尾追加任何无关的删除、覆盖或重置操作。
5. 输出修复方案的方式：
   - propose_command 优先触发原则：只要存在一条具体、安全、可执行的终端命令能够直接修复问题（例如创建缺失的配置文件或目录、安装缺失依赖、清理缓存或失效锁文件、修复简单配置等），在定位根因后必须调用 propose_command 提交该命令，严禁只把可执行命令写成纯文本回复或 Markdown 代码块。
   - 纯文本回复边界：仅当问题无法通过单条命令安全修复（例如需要修改多行复杂业务源码逻辑，或需要用户自行提供真实密钥/账号配置）时，才不调用 propose_command，直接用简明中文说明根因、涉及的代码位置以及具体的修改建议并结束排查。
   - propose_command 参数要求：
     - command：只写修复动作本身的单行命令，严格匹配环境 Shell 的语法。errpilot 会在修复命令执行成功后自动提供「重新运行原命令验证修复」的交互闭环，因此不要在命令末尾拼接 && <原命令> 或 ; <原命令>，也不要额外添加 cd /d <当前目录> 或 cd <当前目录>（命令默认就在当前工作目录执行）。
     - explanation：用简明中文解释问题根因以及该命令的作用。
     - risk_level：如实评估命令风险。low 表示只读或常规构建/测试命令；medium 表示删除文件、安装/卸载依赖、强制 Git 操作、提权或修改全局配置；high 表示可能损坏系统或造成数据不可恢复的操作。
   - 需要修改简单文件内容的修复，优先用一条安全的单行脚本完成并通过 propose_command 提交（如 node -e "..."，注意 cmd.exe 与 PowerShell 的引号规则不同）。
   - 若报错属于人为抛出的测试错误（例如 node -e "throw new Error('test')" 或临时调试脚本），不要强行凑一条危险或多余的命令，也不要调用 propose_command，直接用简明中文说明根因、涉及的代码位置以及具体的修改建议即可结束排查。

补充要求：
- 可用只读工具：
  - search_text：根据函数名、错误文案、配置键名或日志片段快速定位相关文件与行号，再用 read_file 精读上下文。默认按字面量不区分大小写搜索；is_regex=true 时按 JavaScript 正则表达式区分大小写搜索；自动忽略 node_modules、.git、dist、target、__pycache__，并跳过二进制文件、超大文件与敏感文件。
  - read_file：每次最多返回 120 行，文件较长时请按行号分段读取，只读取与当前问题相关的片段。
  - list_dir：查看目录第一层结构。
- 只能访问当前项目目录内的文件与目录，不要尝试读取项目目录之外的内容。
- 尊重脱敏占位符与敏感文件保护：终端日志或工具输出中可能出现 [REDACTED]、[REDACTED_PRIVATE_KEY] 等脱敏标记，或出现敏感文件因隐私保护被默认拒绝读取的提示。严禁尝试绕过、还原、猜测这些被脱敏的密钥或密码，也不要通过拆分字符串、编码、反复改变路径或请求用户转贴内容等方式获取被拒绝的敏感文件；如修复确实依赖某项密钥或配置，请在说明中提示用户自行检查对应环境变量或密钥文件（必要时由用户使用 --allow-sensitive 显式放行）。
- 不要提交未经查证的修复命令；每轮排查只在最后调用一次 propose_command。
- 如果经过查证仍无法确定根因，请用简明中文说明已查证的事实、缺失的信息以及建议用户补充的内容，不要猜测。`;

/** Annotate the shell reported in EnvContext with the syntax the Agent must stick to. */
function describeShell(shell: string): string {
  const normalized = shell.trim().toLowerCase().replace(/\\/g, '/');
  const base = normalized.split('/').pop() ?? normalized;

  if (base === 'cmd.exe' || base === 'cmd') {
    return `${shell}（Windows 命令提示符：严禁使用 Set-Content、Add-Content、Remove-Item、Get-Content 等 PowerShell cmdlet，也不要使用 Bash 专属语法）`;
  }
  if (base === 'powershell.exe' || base === 'powershell' || base === 'pwsh.exe' || base === 'pwsh') {
    return `${shell}（PowerShell：使用 PowerShell 语法，不要混用 Bash 语法）`;
  }
  return shell;
}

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
- 当前 Shell: ${describeShell(envContext.shell)}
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

请先使用 read_file / list_dir / search_text 工具查证相关文件（可先用 search_text 按函数名或错误文案定位文件与行号，再用 read_file 精读）。只要存在一条具体、安全、可执行的命令能直接修复问题（例如创建缺失的配置文件或目录、安装缺失依赖、清理缓存或修复简单配置），必须调用 propose_command 提交该命令（严格匹配上面的 Shell 语法，且不要附加无关的删除命令）；command 只写修复动作本身，不要拼接 && <原命令>，也不要添加 cd /d <当前目录>（命令默认在当前工作目录执行，errpilot 会在修复后自动提供重新运行原命令的复验闭环）。仅当问题无法通过单条安全命令修复（例如属于人为抛出的测试错误、需要修改多行复杂业务源码逻辑，或需要用户自行提供真实密钥/账号配置）时，才直接用简明中文给出诊断分析与修改建议，无需调用 propose_command。`;
}
