import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { listDir, MAX_LINES_PER_READ, readFileLines } from '../src/tools/fs.js';

const IGNORED_DIRS = ['node_modules', '.git', 'dist', 'target', '__pycache__'];

let root: string;
let projectDir: string;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'errpilot-fs-'));
  projectDir = path.join(root, 'project');

  await mkdir(path.join(projectDir, 'src'), { recursive: true });
  await mkdir(path.join(projectDir, 'empty-dir'), { recursive: true });

  for (const ignored of IGNORED_DIRS) {
    await mkdir(path.join(projectDir, ignored), { recursive: true });
    await writeFile(path.join(projectDir, ignored, 'ignored.txt'), 'should be ignored');
  }

  await writeFile(path.join(root, 'outside.txt'), 'outside 1\noutside 2\n');
  await writeFile(path.join(projectDir, 'package.json'), '{\n  "name": "fixture"\n}\n');
  await writeFile(
    path.join(projectDir, 'src', 'index.ts'),
    'export const a = 1;\nexport const b = 2;\n',
  );
  await writeFile(
    path.join(projectDir, 'sample.txt'),
    ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n'),
  );
  await writeFile(path.join(projectDir, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma');
  await writeFile(
    path.join(projectDir, 'long.txt'),
    Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n'),
  );
  await writeFile(path.join(projectDir, 'empty.txt'), '');
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe('readFileLines', () => {
  test('formats lines with 1-based line numbers', async () => {
    const result = await readFileLines('sample.txt', 2, 4, projectDir);
    assert.equal(result, ['2 | line 2', '3 | line 3', '4 | line 4'].join('\n'));
  });

  test('reads from the project root by default cwd argument', async () => {
    const result = await readFileLines('sample.txt', 1, 1, projectDir);
    assert.equal(result, '1 | line 1');
  });

  test('strips carriage returns from CRLF files', async () => {
    const result = await readFileLines('crlf.txt', 1, 3, projectDir);
    assert.equal(result, ['1 | alpha', '2 | beta', '3 | gamma'].join('\n'));
  });

  test('accepts an absolute path inside the project root', async () => {
    const result = await readFileLines(path.join(projectDir, 'sample.txt'), 5, 5, projectDir);
    assert.equal(result, '5 | line 5');
  });

  test('truncates ranges longer than 120 lines and appends a notice', async () => {
    assert.equal(MAX_LINES_PER_READ, 120);

    const result = await readFileLines('long.txt', 1, 300, projectDir);
    const outLines = result.split('\n');

    assert.equal(outLines[0], '1 | line 1');
    assert.ok(result.includes('120 | line 120'));
    assert.equal(outLines.some((line) => line.startsWith('121 | ')), false);
    assert.ok(result.includes('已截断'));
    assert.ok(result.includes('120'));
  });

  test('truncates with an offset start line', async () => {
    const result = await readFileLines('long.txt', 10, 500, projectDir);
    const outLines = result.split('\n');

    assert.equal(outLines[0], '10 | line 10');
    assert.ok(result.includes('129 | line 129'));
    assert.equal(outLines.some((line) => line.startsWith('130 | ')), false);
    assert.ok(result.includes('已截断'));
  });

  test('does not add a truncation notice when the rest of the file fits within 120 lines', async () => {
    const result = await readFileLines('long.txt', 290, 400, projectDir);
    assert.ok(result.includes('290 | line 290'));
    assert.ok(result.includes('300 | line 300'));
    assert.equal(result.includes('已截断'), false);
  });

  test('returns an error string when the file does not exist', async () => {
    const result = await readFileLines('missing.txt', 1, 5, projectDir);
    assert.match(result, /不存在/);
    assert.ok(result.includes('missing.txt'));
  });

  test('returns an error string when the path is a directory', async () => {
    const result = await readFileLines('src', 1, 5, projectDir);
    assert.match(result, /目录/);
    assert.match(result, /list_dir/);
  });

  test('reports an empty file clearly', async () => {
    const result = await readFileLines('empty.txt', 1, 5, projectDir);
    assert.match(result, /为空/);
  });

  test('reports an empty path', async () => {
    assert.match(await readFileLines('', 1, 5, projectDir), /不能为空/);
  });

  test('reports invalid line ranges as error strings', async () => {
    assert.match(await readFileLines('sample.txt', 4, 2, projectDir), /小于/);
    assert.match(await readFileLines('sample.txt', 999, 1000, projectDir), /超出/);
  });

  test('blocks relative path traversal with ../', async () => {
    assert.match(await readFileLines('../outside.txt', 1, 2, projectDir), /超出/);
    assert.match(await readFileLines('src/../../outside.txt', 1, 2, projectDir), /超出/);
  });

  test('blocks absolute paths outside the project root', async () => {
    assert.match(await readFileLines(path.join(root, 'outside.txt'), 1, 2, projectDir), /超出/);

    const systemPath =
      process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/passwd';
    assert.match(await readFileLines(systemPath, 1, 2, projectDir), /超出/);
  });

  if (process.platform === 'win32') {
    test('Windows: accepts an absolute path whose drive/path casing differs from cwd', async () => {
      const upperAbsolute = path.join(projectDir.toUpperCase(), 'sample.txt');
      const result = await readFileLines(upperAbsolute, 1, 2, projectDir);
      assert.equal(result, ['1 | line 1', '2 | line 2'].join('\n'));
    });

    test('Windows: resolves relative paths case-insensitively', async () => {
      const result = await readFileLines('SAMPLE.TXT', 1, 1, projectDir);
      assert.equal(result, '1 | line 1');
    });

    test('Windows: blocks paths on another drive letter', async () => {
      const projectDrive = (path.parse(projectDir).root[0] ?? 'C').toUpperCase();
      const otherDrive = projectDrive === 'Z' ? 'Y' : 'Z';
      const result = await readFileLines(`${otherDrive}:\\secret.txt`, 1, 2, projectDir);
      assert.match(result, /超出/);
    });
  }
});

describe('listDir', () => {
  test('lists first-level directories and files with labels', async () => {
    const result = await listDir('.', projectDir);

    assert.match(result, /\[DIR\]\s+src\//);
    assert.match(result, /\[DIR\]\s+empty-dir\//);
    assert.match(result, /\[FILE\] package\.json/);
    assert.match(result, /\[FILE\] sample\.txt/);
  });

  test('ignores node_modules, .git, dist, target and __pycache__', async () => {
    const result = await listDir('.', projectDir);
    for (const ignored of IGNORED_DIRS) {
      assert.equal(result.includes(ignored), false, `should ignore ${ignored}`);
    }
  });

  test('lists a nested directory when given a relative path', async () => {
    const result = await listDir('src', projectDir);
    assert.equal(result.includes('[DIR]'), false);
    assert.match(result, /\[FILE\] index\.ts/);
  });

  test('accepts an absolute directory path inside the root', async () => {
    const result = await listDir(projectDir, projectDir);
    assert.match(result, /\[FILE\] sample\.txt/);
  });

  test('reports an empty directory', async () => {
    const result = await listDir('empty-dir', projectDir);
    assert.match(result, /为空/);
  });

  test('returns an error string for a missing directory', async () => {
    const result = await listDir('missing-dir', projectDir);
    assert.match(result, /不存在/);
    assert.ok(result.includes('missing-dir'));
  });

  test('returns an error string when the path is a file', async () => {
    const result = await listDir('sample.txt', projectDir);
    assert.match(result, /不是目录/);
  });

  test('blocks directory traversal outside the project root', async () => {
    assert.match(await listDir('..', projectDir), /超出/);
    assert.match(await listDir(root, projectDir), /超出/);
    assert.match(await listDir(path.join(projectDir, '..'), projectDir), /超出/);
  });

  test('reports an empty path', async () => {
    assert.match(await listDir('', projectDir), /不能为空/);
  });
});
