import stripAnsi from 'strip-ansi';

/**
 * Strip ANSI escape codes from a log and keep only its head and tail.
 *
 * If the cleaned log has at most `headLines + tailLines` lines it is returned
 * untouched. Otherwise the middle is replaced by an omission marker such as
 * `... [已省略 120 行] ...`.
 */
export function truncateLog(rawLog: string, headLines = 20, tailLines = 60): string {
  const cleanLog = stripAnsi(rawLog);
  const head = Math.max(0, Math.floor(headLines));
  const tail = Math.max(0, Math.floor(tailLines));

  const lines = cleanLog.split(/\r?\n/);
  if (lines.length <= head + tail) {
    return cleanLog;
  }

  const headSlice = lines.slice(0, head);
  const tailSlice = tail > 0 ? lines.slice(-tail) : [];
  const omitted = lines.length - headSlice.length - tailSlice.length;
  const marker = `... [已省略 ${omitted} 行] ...`;

  if (headSlice.length === 0 && tailSlice.length === 0) {
    return `\n${marker}\n`;
  }

  return `${headSlice.join('\n')}\n${marker}\n${tailSlice.join('\n')}`;
}
