import type { ProposedCommand } from '../types.js';

export interface RiskAssessment {
  riskLevel: ProposedCommand['riskLevel'];
  warning?: string;
}

interface HighRiskRule {
  pattern: RegExp;
  warning: string;
}

/**
 * High-risk blacklist. Any match marks the command as `high` and returns an
 * explicit Chinese warning explaining the danger.
 */
const HIGH_RISK_RULES: HighRiskRule[] = [
  // Fork 炸弹
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*;?\s*\}\s*;?\s*:/,
    warning: '检测到 Fork 炸弹命令，会瞬间耗尽系统进程与内存资源，严禁执行。',
  },
  {
    pattern: /\b(\w+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;?\s*\1/,
    warning: '检测到 Fork 炸弹命令，会瞬间耗尽系统进程与内存资源，严禁执行。',
  },
  // 格式化文件系统 / 擦除磁盘
  {
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|mke2fs|wipefs)\b/i,
    warning: '该命令会格式化文件系统或擦除磁盘签名，可能导致磁盘数据永久丢失。',
  },
  {
    pattern: /\bdd\b[^;&|\n]*\bif=/i,
    warning: 'dd 命令会直接按块读写数据；若目标是磁盘设备，将不可恢复地覆盖磁盘内容，请务必确认。',
  },
  {
    pattern: /\bof=\/dev\/(?:sd|hd|nvme|vd|xvd|mmcblk|disk|loop)[a-z0-9]*/i,
    warning: '该命令会直接向磁盘设备写入数据，可能破坏分区表或文件系统。',
  },
  {
    pattern:
      /(?:^|[^0-9])>>?\s*["']?\/dev\/(?:sd|hd|nvme|vd|xvd|mmcblk|disk|loop|mem|kmem)[a-z0-9]*/i,
    warning: '该命令会直接向磁盘/设备文件写入数据，可能造成数据不可恢复的损坏。',
  },
  {
    pattern: /\\\\\.\\PhysicalDrive\d+/i,
    warning: '该命令尝试直接访问物理磁盘设备，可能导致磁盘数据被覆盖。',
  },
  // Windows 磁盘格式化
  {
    pattern: /(?<![-\w])format(?:\.com|\.exe)?\s+["']?[a-z]:/i,
    warning: '该命令（format）会格式化指定磁盘分区（如 C:），分区上的所有数据将被清空。',
  },
  {
    pattern: /\b(?:Format-Volume|Clear-Disk|Initialize-Disk|diskpart)\b/i,
    warning: '该命令会初始化、清空或重新分区磁盘，可能导致整盘数据丢失。',
  },
  // 递归修改根目录权限
  {
    pattern: /\bchmod\s+(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b[^;&|\n]*\s\/(?:\*|\s|$|[;&|])/i,
    warning: '该命令会递归修改根目录 / 的权限，可能破坏系统安全与正常运行。',
  },
  {
    pattern:
      /\bchmod\s+(?:-[a-zA-Z]*R[a-zA-Z]*\s+|--recursive\s+)?0?777\s+(?:-[a-zA-Z]+\s+)*\/(?:\*|\s|$|[;&|])/i,
    warning: '该命令会把根目录 / 的权限改为 777，可能破坏系统安全与正常运行。',
  },
  // 覆盖系统关键目录
  {
    pattern: /(?:^|[^0-9])>>?\s*["']?\/(?:etc|usr|bin|sbin|boot|lib|lib64|proc|sys)(?:\/|\b)/i,
    warning: '该命令会写入或覆盖系统关键目录（如 /etc、/usr）中的文件，可能导致系统损坏。',
  },
  {
    pattern:
      /(?:^|[^0-9])>>?\s*["']?[a-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|system32)(?:[\\/]|\b)/i,
    warning: '该命令会写入或覆盖系统关键目录（如 C:\\Windows）中的文件，可能导致系统损坏。',
  },
  {
    pattern:
      /\b(?:cp|mv|copy|move|xcopy|robocopy)\b[^;&|\n]*\s+["']?(?:\/(?:etc|usr|bin|sbin|boot|lib|lib64)(?:\/|\b)|[a-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|system32)(?:[\\/]|\b)|\/dev\/(?:sd|hd|nvme|vd|xvd|mmcblk|disk|loop))/i,
    warning: '该命令会覆盖系统关键目录或磁盘设备，可能导致系统损坏或数据丢失。',
  },
  // 关机 / 重启
  {
    pattern: /\b(?:shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i,
    warning: '该命令会关闭或重启系统，可能造成未保存的数据丢失或服务中断。',
  },
];

/** Medium-risk command categories. */
const MEDIUM_RISK_PATTERNS: RegExp[] = [
  // 删除文件/目录
  /\b(?:rm|rmdir|del|erase|rd|Remove-Item)\b/i,
  // 安装/卸载依赖
  /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|uninstall|un|remove|rm|ci|update|upgrade)\b/i,
  /\bpip3?\s+(?:install|uninstall)\b/i,
  /\bpython3?\s+-m\s+pip\s+(?:install|uninstall)\b/i,
  /\b(?:apt|apt-get|yum|dnf|apk|brew|choco|winget|scoop)\s+(?:install|remove|uninstall|purge|upgrade)\b/i,
  /\bcargo\s+(?:install|uninstall|add|remove)\b/i,
  /\bgo\s+(?:get|install)\b/i,
  // 强制 Git 操作
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+push\b[^;&|\n]*(?:\s-f\b|\s--force(?:-with-lease)?\b)/i,
  /\bgit\s+clean\b[^;&|\n]*(?:\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force\b)/i,
  // 提权 / 权限修改 / 全局配置
  /\bsudo\b/i,
  /\b(?:chmod|chown|chgrp)\b/i,
  /\bgit\s+config\s+--global\b/i,
  /\b(?:npm|pnpm|yarn)\s+(?:config\s+set|uninstall|remove)\b[^;&|\n]*(?:\s-g\b|\s--global\b)/i,
  /\b(?:setx|Set-ExecutionPolicy)\b/i,
];

const STRICT_CRITICAL_UNIX =
  /^\/(?:etc|usr|bin|sbin|boot|lib|lib64|dev|proc|sys|system|library)(?:\/|\*|$)/i;
const TOP_CRITICAL_UNIX = /^\/(?:home|root|var|opt|srv|mnt|applications|private)(?:\/\*?)?$/i;
const STRICT_CRITICAL_WIN =
  /^[a-z]:\/(?:windows|program files(?: \(x86\))?|programdata|system32)(?:\/|\*|$)/i;
const TOP_CRITICAL_WIN = /^[a-z]:\/(?:users|boot|recovery)(?:\/\*?)?$/i;
const DRIVE_ROOT = /^[a-z]:\/*\*?$/i;

/** Normalize a target token: strip surrounding quotes and unify separators. */
function normalizeTarget(raw: string): string {
  let target = raw.trim();
  if (
    target.length >= 2 &&
    ((target.startsWith('"') && target.endsWith('"')) ||
      (target.startsWith("'") && target.endsWith("'")))
  ) {
    target = target.slice(1, -1);
  }
  return target.replace(/\\/g, '/');
}

/** Split a shell argument string into tokens, keeping quoted strings intact. */
function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of input.matchAll(tokenRe)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

/** Whether a delete target is a root/home/wildcard/system-critical location. */
function isCatastrophicTarget(rawTarget: string): boolean {
  const target = normalizeTarget(rawTarget);
  if (target.length === 0) return false;

  // 根目录及其通配符：/、//、/*
  if (/^\/+\*?$/.test(target)) return true;
  // 家目录本身：~、~/、~/*
  if (/^~(?:\/+\*?)?$/.test(target)) return true;
  // 环境变量形式的家目录
  if (/^(?:\$HOME|\$\{HOME\}|%USERPROFILE%)\/?\*?$/i.test(target)) return true;
  // 当前目录通配符
  if (
    target === '*' ||
    target === './*' ||
    target === '.*' ||
    target === '.' ||
    target === './' ||
    target === '..' ||
    target === '../'
  ) {
    return true;
  }

  if (STRICT_CRITICAL_UNIX.test(target)) return true;
  if (TOP_CRITICAL_UNIX.test(target)) return true;

  // Windows：盘符根目录（C:、C:\、C:\*）及系统关键目录
  if (DRIVE_ROOT.test(target)) return true;
  if (STRICT_CRITICAL_WIN.test(target)) return true;
  if (TOP_CRITICAL_WIN.test(target)) return true;

  return false;
}

/** Detect `rm` (Unix / PowerShell alias) aimed at catastrophic targets. */
function isCatastrophicRm(command: string): boolean {
  const rmRe = /\brm\s+([^\n;&|]+)/gi;
  for (const match of command.matchAll(rmRe)) {
    const args = tokenizeArgs(match[1] ?? '');
    if (args.length === 0) continue;

    const targets: string[] = [];
    for (const arg of args) {
      const normalized = normalizeTarget(arg);
      // 长选项（--recursive、--force、--no-preserve-root 等）
      if (normalized.startsWith('--')) continue;
      // 短选项 / PowerShell 风格选项（-r、-rf、-Recurse、-Force 等）
      if (/^-[a-zA-Z]+$/.test(normalized)) continue;
      targets.push(arg);
    }

    if (targets.some(isCatastrophicTarget)) return true;
  }
  return false;
}

/** Detect Windows deletion commands (Remove-Item / del / rmdir / rd / erase) aimed at catastrophic targets. */
function isCatastrophicWindowsDelete(command: string): boolean {
  const delRe = /\b(?:Remove-Item|ri|rmdir|rd|del|erase)\s+([^\n;&|]+)/gi;
  for (const match of command.matchAll(delRe)) {
    const args = tokenizeArgs(match[1] ?? '');
    const targets: string[] = [];
    for (const arg of args) {
      const normalized = normalizeTarget(arg);
      // PowerShell 参数（-Recurse、-Force 等）
      if (normalized.startsWith('-')) continue;
      // cmd 开关（/s、/q、/f、/a 等）
      if (/^\/[a-zA-Z?]$/.test(normalized)) continue;
      targets.push(arg);
    }

    if (targets.some(isCatastrophicTarget)) return true;
  }
  return false;
}

/**
 * Assess the risk of a shell command.
 *
 * - `high`: catastrophic operations (disk format, root deletion, fork bomb, ...) with a Chinese warning.
 * - `medium`: deletions, dependency install/remove, forced git operations, privilege/global config changes.
 * - `low`: everything else (read-only or regular build/test commands).
 */
export function assessRisk(command: string): RiskAssessment {
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (trimmed.length === 0) {
    return { riskLevel: 'low' };
  }

  for (const rule of HIGH_RISK_RULES) {
    if (rule.pattern.test(trimmed)) {
      return { riskLevel: 'high', warning: rule.warning };
    }
  }

  if (isCatastrophicRm(trimmed) || isCatastrophicWindowsDelete(trimmed)) {
    return {
      riskLevel: 'high',
      warning:
        '该命令会删除根目录、家目录、通配符范围或系统关键目录/磁盘，可能导致系统损坏或数据不可恢复，严禁执行。',
    };
  }

  if (MEDIUM_RISK_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return { riskLevel: 'medium' };
  }

  return { riskLevel: 'low' };
}
