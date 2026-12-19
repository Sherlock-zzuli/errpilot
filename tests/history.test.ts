import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  clearFailedCommand,
  clearFailedCommandEntry,
  DEFAULT_MAX_AGE_MS,
  getSessionFilePath,
  loadLastFailedCommand,
  loadLastFailedCommandEntry,
  resolveHistoryDir,
  resolveSessionId,
  sanitizeSessionId,
  saveFailedCommand,
  SESSION_FILE_TTL_MS,
  shouldIgnoreRecordedCommand,
  type FailedCommandRecord,
} from '../src/core/history.js';

let root: string;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'errpilot-history-'));
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function freshHistoryDir(): Promise<string> {
  return mkdtemp(path.join(root, 'case-'));
}

function makeRecord(overrides: Partial<FailedCommandRecord> = {}): FailedCommandRecord {
  return {
    command: 'node app.js',
    exitCode: 1,
    cwd: process.cwd(),
    timestamp: Date.now(),
    shell: 'bash',
    ...overrides,
  };
}

describe('shell history store', () => {
  test('round-trips a record and atomically overwrites the same session', async () => {
    const dir = await freshHistoryDir();
    const record = makeRecord();
    saveFailedCommand(record, { sessionId: 's1', historyDir: dir });

    const file = getSessionFilePath({ sessionId: 's1', historyDir: dir });
    assert.equal(file, path.join(dir, 'session-s1.json'));
    assert.equal(existsSync(file), true);

    const loaded = loadLastFailedCommand({ sessionId: 's1', historyDir: dir, strict: true });
    assert.deepEqual(loaded, record);

    const updated = makeRecord({ command: 'npm test', exitCode: 2, timestamp: Date.now() + 5 });
    saveFailedCommand(updated, { sessionId: 's1', historyDir: dir });
    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 's1', historyDir: dir, strict: true }),
      updated,
    );

    // Overwriting must leave no temp files behind.
    const files = readdirSync(dir);
    assert.equal(files.filter((name) => name.endsWith('.tmp')).length, 0);
    assert.deepEqual(files, ['session-s1.json']);
  });

  test('preserves multiline, quoted and Unicode commands exactly', async () => {
    const dir = await freshHistoryDir();
    const command = 'echo "a b"\nprintf \'%s\' "你好 ✅"\nnode -e "console.log(1)"';
    const record = makeRecord({ command, exitCode: 127, shell: 'zsh' });
    saveFailedCommand(record, { sessionId: 'multi', historyDir: dir });
    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 'multi', historyDir: dir, strict: true }),
      record,
    );
  });

  test('isolates sessions, prefers the current session and falls back to the latest record', async () => {
    const dir = await freshHistoryDir();
    const now = Date.now();
    const recordA = makeRecord({ command: 'echo A', exitCode: 2, timestamp: now - 1000 });
    const recordB = makeRecord({ command: 'echo B', exitCode: 3, timestamp: now });

    saveFailedCommand(recordA, { sessionId: 'terminal-a', historyDir: dir });
    saveFailedCommand(recordB, { sessionId: 'terminal-b', historyDir: dir });

    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 'terminal-a', historyDir: dir, strict: true }),
      recordA,
    );
    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 'terminal-b', historyDir: dir, strict: true }),
      recordB,
    );
    assert.equal(
      loadLastFailedCommand({ sessionId: 'terminal-missing', historyDir: dir, strict: true }),
      null,
    );

    // Without strict isolation the most recently modified record is used.
    const fileA = getSessionFilePath({ sessionId: 'terminal-a', historyDir: dir });
    const fileB = getSessionFilePath({ sessionId: 'terminal-b', historyDir: dir });
    const oldDate = new Date(now - 60_000);
    const newerDate = new Date(now - 10_000);
    utimesSync(fileA, oldDate, oldDate);
    utimesSync(fileB, newerDate, newerDate);

    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 'terminal-missing', historyDir: dir }),
      recordB,
    );

    // Make A newer by mtime and confirm fallback follows the latest modification.
    const newestDate = new Date(now);
    utimesSync(fileA, newestDate, newestDate);
    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 'terminal-missing', historyDir: dir }),
      recordA,
    );
  });

  test('sanitizes session ids and prevents path traversal', async () => {
    assert.equal(sanitizeSessionId(undefined), 'default');
    assert.equal(sanitizeSessionId('   '), 'default');
    assert.equal(sanitizeSessionId('../..'), 'default');
    assert.equal(sanitizeSessionId('a/b c'), 'a_b_c');
    assert.equal(sanitizeSessionId('../etc/passwd'), 'etc_passwd');

    const dir = await freshHistoryDir();
    const traversal = '../../outside-session';
    const file = getSessionFilePath({ sessionId: traversal, historyDir: dir });
    assert.equal(path.dirname(file), path.resolve(dir));
    assert.match(path.basename(file), /^session-[A-Za-z0-9_-]+\.json$/);
    assert.equal(path.resolve(file).startsWith(`${path.resolve(dir)}${path.sep}`), true);

    const record = makeRecord({ command: 'echo safe' });
    saveFailedCommand(record, { sessionId: traversal, historyDir: dir });
    assert.equal(existsSync(file), true);
    assert.deepEqual(
      loadLastFailedCommand({ sessionId: traversal, historyDir: dir, strict: true }),
      record,
    );
    // Nothing was written outside the history directory.
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('outside-session')), []);
  });

  test('ignores blank commands, errpilot invocations and exit code 0', async () => {
    for (const command of [
      '',
      '   \n\t ',
      'ep',
      'ep node -v',
      'errpilot fix',
      'ep.cmd build',
      'ep.exe --version',
      'EP --help',
      '  "C:\\tools\\ep.cmd" run',
    ]) {
      assert.equal(shouldIgnoreRecordedCommand(command), true, `should ignore: ${command}`);
    }
    for (const command of ['echo hi', 'npm test', 'node ep.js', 'myep', 'cd /tmp && npm test']) {
      assert.equal(shouldIgnoreRecordedCommand(command), false, `should keep: ${command}`);
    }

    const dir = await freshHistoryDir();
    const original = makeRecord({ command: 'node app.js', exitCode: 4 });
    saveFailedCommand(original, { sessionId: 's1', historyDir: dir });

    saveFailedCommand(makeRecord({ command: 'ep fix', exitCode: 9, timestamp: Date.now() + 10 }), {
      sessionId: 's1',
      historyDir: dir,
    });
    saveFailedCommand(makeRecord({ command: 'echo ok', exitCode: 0, timestamp: Date.now() + 20 }), {
      sessionId: 's1',
      historyDir: dir,
    });
    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 's1', historyDir: dir, strict: true }),
      original,
    );

    const emptyDir = await freshHistoryDir();
    saveFailedCommand(makeRecord({ command: 'ep fix', exitCode: 1 }), {
      sessionId: 's1',
      historyDir: emptyDir,
    });
    saveFailedCommand(makeRecord({ command: 'echo ok', exitCode: 0 }), {
      sessionId: 's1',
      historyDir: emptyDir,
    });
    assert.deepEqual(readdirSync(emptyDir), []);
  });

  test('returns null for corrupt JSON or invalid record fields', async () => {
    const dir = await freshHistoryDir();
    const file = getSessionFilePath({ sessionId: 's1', historyDir: dir });
    const now = Date.now();

    const invalidPayloads = [
      '{ this is not json',
      '',
      'null',
      '[1, 2, 3]',
      '{}',
      JSON.stringify({ command: '', exitCode: 1, cwd: process.cwd(), timestamp: now }),
      JSON.stringify({ command: 'node x', exitCode: '1', cwd: process.cwd(), timestamp: now }),
      JSON.stringify({ command: 'node x', exitCode: 1, cwd: '', timestamp: now }),
      JSON.stringify({ command: 'node x', exitCode: 1, cwd: process.cwd(), timestamp: 0 }),
      JSON.stringify({ command: 'node x', exitCode: 0, cwd: process.cwd(), timestamp: now }),
      JSON.stringify({ command: 'node x', exitCode: 1, cwd: process.cwd(), timestamp: now, shell: 7 }),
    ];

    for (const payload of invalidPayloads) {
      writeFileSync(file, payload, 'utf8');
      assert.equal(
        loadLastFailedCommand({ sessionId: 's1', historyDir: dir }),
        null,
        `payload should be rejected: ${payload}`,
      );
    }
  });

  test('rejects expired records and prunes session files older than 24 hours', async () => {
    const dir = await freshHistoryDir();
    const stale = makeRecord({ command: 'old command', timestamp: Date.now() - 2 * 60 * 60 * 1000 });
    saveFailedCommand(stale, { sessionId: 'stale', historyDir: dir });
    assert.equal(
      loadLastFailedCommand({ sessionId: 'stale', historyDir: dir, maxAgeMs: 1000 }),
      null,
    );

    const fresh = makeRecord({ command: 'fresh command' });
    saveFailedCommand(fresh, { sessionId: 'fresh', historyDir: dir });
    assert.deepEqual(
      loadLastFailedCommand({ sessionId: 'fresh', historyDir: dir, strict: true }),
      fresh,
    );
    assert.equal(DEFAULT_MAX_AGE_MS, 30 * 60 * 1000);
    assert.equal(SESSION_FILE_TTL_MS, 24 * 60 * 60 * 1000);

    const oldFile = path.join(dir, 'session-old.json');
    const recentFile = path.join(dir, 'session-recent.json');
    writeFileSync(oldFile, JSON.stringify(fresh), 'utf8');
    writeFileSync(recentFile, JSON.stringify(fresh), 'utf8');
    const now = Date.now();
    const oldDate = new Date(now - 25 * 60 * 60 * 1000);
    const recentDate = new Date(now - 60 * 60 * 1000);
    utimesSync(oldFile, oldDate, oldDate);
    utimesSync(recentFile, recentDate, recentDate);

    const oldTemp = path.join(dir, '.session-old.json.tmp');
    writeFileSync(oldTemp, 'tmp', 'utf8');
    utimesSync(oldTemp, oldDate, oldDate);

    saveFailedCommand(makeRecord({ command: 'trigger cleanup' }), {
      sessionId: 'trigger',
      historyDir: dir,
    });

    assert.equal(existsSync(oldFile), false);
    assert.equal(existsSync(oldTemp), false);
    assert.equal(existsSync(recentFile), true);
    assert.equal(existsSync(getSessionFilePath({ sessionId: 'trigger', historyDir: dir })), true);
  });

  test('clearFailedCommand removes only the current session and tolerates missing files', async () => {
    const dir = await freshHistoryDir();
    saveFailedCommand(makeRecord({ command: 'echo A' }), { sessionId: 'a', historyDir: dir });
    saveFailedCommand(makeRecord({ command: 'echo B' }), { sessionId: 'b', historyDir: dir });

    clearFailedCommand({ sessionId: 'a', historyDir: dir });
    assert.equal(existsSync(getSessionFilePath({ sessionId: 'a', historyDir: dir })), false);
    assert.equal(
      loadLastFailedCommand({ sessionId: 'a', historyDir: dir, strict: true }),
      null,
    );
    assert.equal(
      loadLastFailedCommand({ sessionId: 'b', historyDir: dir, strict: true })?.command,
      'echo B',
    );

    // Clearing again or clearing a never-created directory must not throw.
    assert.doesNotThrow(() => clearFailedCommand({ sessionId: 'a', historyDir: dir }));
    assert.doesNotThrow(() =>
      clearFailedCommand({ sessionId: 'x', historyDir: path.join(dir, 'missing') }),
    );
  });

  test('clears the exact fallback record via FailedCommandEntry', async () => {
    const dir = await freshHistoryDir();
    saveFailedCommand(makeRecord({ command: 'echo fallback' }), {
      sessionId: 'other',
      historyDir: dir,
    });

    const entry = loadLastFailedCommandEntry({ sessionId: 'missing', historyDir: dir });
    assert.ok(entry);
    assert.equal(entry.record.command, 'echo fallback');
    assert.equal(entry.filePath, getSessionFilePath({ sessionId: 'other', historyDir: dir }));

    clearFailedCommandEntry(entry);
    assert.equal(
      loadLastFailedCommand({ sessionId: 'missing', historyDir: dir }),
      null,
    );
  });

  test('uses ERRPILOT_HISTORY_DIR / ERRPILOT_SESSION_ID and lets options override env', async () => {
    const dir = await freshHistoryDir();
    const previousDir = process.env.ERRPILOT_HISTORY_DIR;
    const previousSession = process.env.ERRPILOT_SESSION_ID;
    try {
      process.env.ERRPILOT_HISTORY_DIR = dir;
      process.env.ERRPILOT_SESSION_ID = 'env-session';

      assert.equal(resolveHistoryDir(), path.resolve(dir));
      assert.equal(resolveSessionId(), 'env-session');
      assert.equal(resolveSessionId('explicit'), 'explicit');

      const record = makeRecord({ command: 'echo env' });
      saveFailedCommand(record);
      assert.equal(
        existsSync(getSessionFilePath()),
        true,
      );
      assert.deepEqual(
        loadLastFailedCommand({ sessionId: 'env-session', historyDir: dir, strict: true }),
        record,
      );

      const explicitFile = getSessionFilePath({ sessionId: 'explicit' });
      assert.equal(path.basename(explicitFile), 'session-explicit.json');
      assert.equal(readFileSync(getSessionFilePath(), 'utf8').includes('echo env'), true);
    } finally {
      if (previousDir === undefined) delete process.env.ERRPILOT_HISTORY_DIR;
      else process.env.ERRPILOT_HISTORY_DIR = previousDir;
      if (previousSession === undefined) delete process.env.ERRPILOT_SESSION_ID;
      else process.env.ERRPILOT_SESSION_ID = previousSession;
    }
  });
});
