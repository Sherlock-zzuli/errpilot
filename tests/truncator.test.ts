import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { truncateLog } from '../src/context/truncator.js';

function lines(count: number, prefix = 'line'): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);
}

describe('truncateLog', () => {
  test('strips ANSI escape sequences from short logs', () => {
    const raw = '\u001b[31mred\u001b[39m and \u001b[1;32mgreen\u001b[0m';
    assert.equal(truncateLog(raw), 'red and green');
  });

  test('returns short logs unchanged (after ANSI stripping)', () => {
    const raw = ['\u001b[33mone\u001b[39m', 'two', 'three'].join('\n');
    assert.equal(truncateLog(raw, 5, 5), 'one\ntwo\nthree');
    assert.equal(truncateLog(raw), 'one\ntwo\nthree');
  });

  test('keeps the log intact when line count equals headLines + tailLines', () => {
    const log = lines(5).join('\n');
    assert.equal(truncateLog(log, 2, 3), log);
  });

  test('keeps head and tail and inserts the omission marker for long logs', () => {
    const log = lines(6).join('\n');
    const result = truncateLog(log, 2, 3);
    assert.equal(
      result,
      ['line 1', 'line 2', '... [已省略 1 行] ...', 'line 4', 'line 5', 'line 6'].join('\n'),
    );
  });

  test('counts omitted lines correctly with explicit head/tail sizes', () => {
    const log = lines(100).join('\n');
    const result = truncateLog(log, 2, 3);
    const outLines = result.split('\n');

    assert.equal(outLines[0], 'line 1');
    assert.equal(outLines[1], 'line 2');
    assert.equal(outLines[2], '... [已省略 95 行] ...');
    assert.deepEqual(outLines.slice(3), ['line 98', 'line 99', 'line 100']);
    assert.equal(outLines.length, 6);
  });

  test('uses default head=20 and tail=60 limits', () => {
    const exact = lines(80).join('\n');
    assert.equal(truncateLog(exact), exact, '80 lines should not be truncated');

    const over = lines(81).join('\n');
    const outLines = truncateLog(over).split('\n');
    assert.equal(outLines.length, 20 + 1 + 60);
    assert.equal(outLines[0], 'line 1');
    assert.equal(outLines[19], 'line 20');
    assert.equal(outLines[20], '... [已省略 1 行] ...');
    assert.equal(outLines[21], 'line 22');
    assert.equal(outLines[outLines.length - 1], 'line 81');
    assert.equal(outLines.includes('line 21'), false, 'omitted line must not appear');
  });

  test('strips ANSI codes before counting lines and omits them from the result', () => {
    const colored = lines(10).map((line) => `\u001b[31m${line}\u001b[0m`).join('\n');
    const result = truncateLog(colored, 2, 2);

    assert.equal(result.includes('\u001b['), false);
    assert.equal(
      result,
      ['line 1', 'line 2', '... [已省略 6 行] ...', 'line 9', 'line 10'].join('\n'),
    );
  });

  test('normalizes CRLF line endings when truncating', () => {
    const crlf = lines(10).join('\r\n');
    const result = truncateLog(crlf, 2, 2);

    assert.equal(result.includes('\r'), false);
    assert.equal(
      result,
      ['line 1', 'line 2', '... [已省略 6 行] ...', 'line 9', 'line 10'].join('\n'),
    );
  });
});
