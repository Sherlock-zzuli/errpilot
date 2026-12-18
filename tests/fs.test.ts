import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  isSensitiveFilePath,
  listDir,
  MAX_LINES_PER_READ,
  readFileLines,
  searchText,
} from '../src/tools/fs.js';

const IGNORED_DIRS = ['node_modules', '.git', 'dist', 'target', '__pycache__'];

let root: string;
let projectDir: string;
let searchDir: string;

const LONG_SEARCH_LINE = `LONG_PREFIX ${'a'.repeat(300)} TAIL_END`;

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

  // Sensitive files used by read_file / search_text protection tests.
  const sensitiveFixtures: Array<[string, string]> = [
    [
      '.env',
      'API_KEY=sk-abcdefghijklmnopqrstuvwxyz\nDB_PASSWORD=supersecret123\nPROJECT_ENV_NEEDLE=value123\n',
    ],
    ['.env.local', 'SECRET_KEY=local-secret-value\n'],
    ['.env.example', 'API_KEY=your-api-key\n'],
    ['.env.sample', 'API_KEY=your-api-key\n'],
    ['.env.template', 'API_KEY=your-api-key\n'],
    ['templates/.env.dist', 'API_KEY=your-api-key\n'],
    ['server.pem', '-----BEGIN CERTIFICATE-----\nFAKE-CERT\n-----END CERTIFICATE-----\n'],
    ['id_rsa', '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-KEY\n-----END OPENSSH PRIVATE KEY-----\n'],
    ['id_rsa.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKey user@example\n'],
    ['id_ed25519', '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-ED25519\n-----END OPENSSH PRIVATE KEY-----\n'],
    ['credentials.json', '{"client_secret":"abcdefgh1234"}\n'],
    ['service-account-prod.json', '{"private_key":"abcdefgh1234"}\n'],
    ['.npmrc', '//registry.npmjs.org/:_authToken=abcdefgh1234\n'],
    ['.pypirc', '[pypi]\npassword = abcdefgh1234\n'],
    ['.netrc', 'machine example.com login user password abcdefgh1234\n'],
    ['certs/server.key', '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n'],
    ['certs/trust.p12', 'not really a p12'],
    ['certs/trust.pfx', 'not really a pfx'],
    ['certs/trust.jks', 'not really a jks'],
    ['certs/app.keystore', 'not really a keystore'],
  ];
  for (const [relativePath, content] of sensitiveFixtures) {
    const absolute = path.join(projectDir, relativePath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }

  // Clean search fixture project (no sensitive files) so search output is deterministic.
  searchDir = path.join(root, 'search');
  await mkdir(path.join(searchDir, 'src', 'deep', 'nested'), { recursive: true });
  for (const ignored of IGNORED_DIRS) {
    await mkdir(path.join(searchDir, ignored), { recursive: true });
    await writeFile(
      path.join(searchDir, ignored, 'ignored-needle.txt'),
      'SEARCH_IGNORED_NEEDLE should never be searched',
    );
  }
  await mkdir(path.join(searchDir, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(
    path.join(searchDir, 'node_modules', 'pkg', 'index.js'),
    'SEARCH_IGNORED_NEEDLE nested node_modules\n',
  );
  await writeFile(
    path.join(searchDir, '.git', 'config'),
    '[remote]\n\turl = SEARCH_IGNORED_NEEDLE git\n',
  );
  await mkdir(path.join(searchDir, 'custom', 'node_modules'), { recursive: true });
  await writeFile(
    path.join(searchDir, 'custom', 'dist'),
    'SEARCH_FILE_NAMED_DIST\n',
  );
  await writeFile(
    path.join(searchDir, 'custom', 'node_modules', 'ignored.txt'),
    'SEARCH_IGNORED_NESTED_FILE\n',
  );

  await writeFile(
    path.join(searchDir, 'src', 'alpha.txt'),
    'first line\n  Needle in alpha  \nthird line\n',
  );
  await writeFile(
    path.join(searchDir, 'src', 'deep', 'nested', 'nested.txt'),
    'export function targetFunction() {}\nconst errorMessage = "Cannot find module";\n',
  );
  await writeFile(path.join(searchDir, 'regex.txt'), 'error code 123\nERROR code 456\nerror code abc\n');
  await writeFile(path.join(searchDir, 'order-a.txt'), 'SEARCH_ORDER_NEEDLE a\n');
  await writeFile(path.join(searchDir, 'order-b.txt'), 'SEARCH_ORDER_NEEDLE b\n');
  await writeFile(
    path.join(searchDir, 'many.txt'),
    Array.from({ length: 60 }, (_, i) => `MULTI_MATCH_TOKEN line ${i + 1}`).join('\n'),
  );
  await writeFile(path.join(searchDir, 'longline.txt'), `${LONG_SEARCH_LINE}\n`);
  await writeFile(path.join(searchDir, 'blank.txt'), 'a\n\nb\n');
  await writeFile(path.join(searchDir, 'empty-search.txt'), '');
  await writeFile(
    path.join(searchDir, 'emoji.txt'),
    `${'E'.repeat(5)}${'😀'.repeat(100)}\n`,
  );
  await writeFile(
    path.join(searchDir, 'binary.bin'),
    Buffer.concat([
      Buffer.from('text before\nSEARCH_BINARY_NEEDLE\n'),
      Buffer.from([0x00, 0x01, 0x02, 0x03]),
    ]),
  );
  await writeFile(
    path.join(searchDir, 'large.txt'),
    `${'x'.repeat(512 * 1024 + 16)}\nSEARCH_LARGE_NEEDLE\n`,
  );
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

describe('readFileLines – sensitive file protection', () => {
  test('refuses to read .env by default with a friendly hint', async () => {
    const result = await readFileLines('.env', 1, 5, projectDir);
    assert.match(result, /隐私保护/);
    assert.match(result, /拒绝读取/);
    assert.match(result, /敏感文件/);
    assert.ok(result.includes('--allow-sensitive'));
    assert.equal(result.includes('sk-abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(result.includes('PROJECT_ENV_NEEDLE'), false);
  });

  test('refuses .env.* files but allows the documented safe templates', async () => {
    assert.match(await readFileLines('.env.local', 1, 5, projectDir), /隐私保护/);

    for (const template of [
      '.env.example',
      '.env.sample',
      '.env.template',
      'templates/.env.dist',
    ]) {
      const result = await readFileLines(template, 1, 1, projectDir);
      assert.equal(result, '1 | API_KEY=your-api-key', `expected ${template} to be readable`);
    }
  });

  test('refuses certificate / key / SSH / credential files by default', async () => {
    const blocked = [
      'server.pem',
      'certs/server.key',
      'certs/trust.p12',
      'certs/trust.pfx',
      'certs/trust.jks',
      'certs/app.keystore',
      'id_rsa',
      'id_ed25519',
      'credentials.json',
      'service-account-prod.json',
      '.npmrc',
      '.pypirc',
      '.netrc',
      '.env::$DATA',
    ];
    for (const relativePath of blocked) {
      const result = await readFileLines(relativePath, 1, 1, projectDir);
      assert.match(result, /隐私保护/, `${relativePath} should be blocked`);
      assert.ok(result.includes('--allow-sensitive'));
    }
  });

  test('allows public SSH keys (*.pub)', async () => {
    const result = await readFileLines('id_rsa.pub', 1, 1, projectDir);
    assert.match(result, /^1 \| ssh-ed25519 /);
  });

  test('allows reading sensitive files when allowSensitive is true', async () => {
    const result = await readFileLines('.env', 1, 3, projectDir, { allowSensitive: true });
    assert.equal(
      result,
      [
        '1 | API_KEY=sk-abcdefghijklmnopqrstuvwxyz',
        '2 | DB_PASSWORD=supersecret123',
        '3 | PROJECT_ENV_NEEDLE=value123',
      ].join('\n'),
    );
  });

  test('isSensitiveFilePath classifies names across Windows and POSIX paths', () => {
    const sensitive = [
      '.env',
      '.env.local',
      '.env.production',
      '.env.example.local',
      'config/.env',
      'C:\\Users\\demo\\project\\.env',
      'C:\\Users\\demo\\.env.staging',
      'server.pem',
      'dir\\private.KEY',
      'store.p12',
      'store.pfx',
      'store.jks',
      'store.keystore',
      'id_rsa',
      'id_ed25519',
      'id_ecdsa',
      'id_dsa',
      'C:\\Users\\demo\\.ssh\\id_rsa',
      '.npmrc',
      '.pypirc',
      '.netrc',
      'credentials.json',
      'service-account.json',
      'service-account-key.json',
      'service-account-prod.json',
      'SERVICE-ACCOUNT.JSON',
      '.env::$DATA',
      'C:\\Users\\demo\\project\\.env::$DATA',
      'server.key::$DATA',
      'server.key.',
      'credentials.json:ads',
      '.env ',
      'id_rsa::$DATA',
      'C:\\proj\\service-account-prod.json:$DATA',
      'archive:backup.pem',
      'foo:bar.key',
      'service-account:prod.json',
      'C:credentials.json',
    ];
    for (const filePath of sensitive) {
      assert.equal(isSensitiveFilePath(filePath), true, `${filePath} should be sensitive`);
    }

    const safe = [
      '',
      '.',
      '..',
      '.env.example',
      '.env.sample',
      '.env.template',
      '.env.dist',
      '.env.example.',
      '.env.example::$DATA',
      'C:\\Users\\demo\\project\\.env.example',
      'id_rsa.pub',
      'id_ed25519.pub',
      'package.json',
      'notes.txt',
      'notes.txt.',
      'notes.txt:stream',
      'c:notes.txt',
      'my.key.backup',
      'keyboard.js',
      'credentials.json.bak',
      'not-service-account.json',
    ];
    for (const filePath of safe) {
      assert.equal(isSensitiveFilePath(filePath), false, `${filePath} should be allowed`);
    }
  });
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

describe('searchText – matching and formatting', () => {
  test('finds literal matches case-insensitively and trims the matched line', async () => {
    const result = await searchText('needle in alpha', searchDir);
    assert.equal(result, `${path.join('src', 'alpha.txt')}:2: Needle in alpha`);
  });

  test('recurses into nested directories and reports 1-based line numbers', async () => {
    const result = await searchText('targetFunction', searchDir);
    assert.equal(
      result,
      `${path.join('src', 'deep', 'nested', 'nested.txt')}:1: export function targetFunction() {}`,
    );

    const secondLine = await searchText('Cannot find module', searchDir);
    assert.equal(
      secondLine,
      `${path.join('src', 'deep', 'nested', 'nested.txt')}:2: const errorMessage = "Cannot find module";`,
    );
  });

  test('supports searching a single file (relative and absolute paths)', async () => {
    const relative = await searchText('Needle in alpha', searchDir, {
      searchPath: path.join('src', 'alpha.txt'),
    });
    assert.equal(relative, `${path.join('src', 'alpha.txt')}:2: Needle in alpha`);

    const absolute = await searchText('Needle in alpha', searchDir, {
      searchPath: path.join(searchDir, 'src', 'alpha.txt'),
    });
    assert.equal(absolute, `${path.join('src', 'alpha.txt')}:2: Needle in alpha`);
  });

  test('accepts the `path` option alias', async () => {
    const result = await searchText('targetFunction', searchDir, { path: 'src' });
    assert.match(result, /nested\.txt:1: export function targetFunction\(\) \{\}/);
  });

  test('literal search is case-insensitive', async () => {
    const result = await searchText('error code', searchDir);
    assert.equal(
      result,
      [
        'regex.txt:1: error code 123',
        'regex.txt:2: ERROR code 456',
        'regex.txt:3: error code abc',
      ].join('\n'),
    );
  });

  test('regex search uses JavaScript RegExp semantics (case-sensitive)', async () => {
    const result = await searchText('error code \\d+', searchDir, { isRegex: true });
    assert.equal(result, 'regex.txt:1: error code 123');
  });

  test('regex matching works across lines with alternation and anchors', async () => {
    const result = await searchText('^export function \\w+', searchDir, { isRegex: true });
    assert.equal(
      result,
      `${path.join('src', 'deep', 'nested', 'nested.txt')}:1: export function targetFunction() {}`,
    );
  });

  test('preserves leading/trailing whitespace in literal and regex queries', async () => {
    const regex = await searchText('^ ', searchDir, { isRegex: true });
    assert.equal(regex, `${path.join('src', 'alpha.txt')}:2: Needle in alpha`);

    const literal = await searchText('alpha  ', searchDir);
    assert.equal(literal, `${path.join('src', 'alpha.txt')}:2: Needle in alpha`);
  });

  test('reports only real blank lines and valid unicode when truncating', async () => {
    const blank = await searchText('^$', searchDir, { isRegex: true });
    assert.equal(blank, 'blank.txt:2: ');

    const emoji = await searchText('EEEEE', searchDir);
    assert.equal(emoji, `emoji.txt:1: ${'E'.repeat(5)}${'😀'.repeat(97)}...`);
    assert.equal(/[\uD800-\uDBFF]\.\.\.$/.test(emoji), false);
  });

  test('returns a friendly error for invalid regular expressions', async () => {
    const result = await searchText('([unclosed', searchDir, { isRegex: true });
    assert.match(result, /无效的正则表达式/);
    assert.match(result, /is_regex/);
  });

  test('orders matches deterministically by path and line number', async () => {
    const result = await searchText('SEARCH_ORDER_NEEDLE', searchDir);
    const lines = result.split('\n');
    assert.deepEqual(lines, [
      'order-a.txt:1: SEARCH_ORDER_NEEDLE a',
      'order-b.txt:1: SEARCH_ORDER_NEEDLE b',
    ]);
  });

  test('truncates matched lines longer than 200 characters', async () => {
    const result = await searchText('LONG_PREFIX', searchDir);
    const expectedLine = `longline.txt:1: ${LONG_SEARCH_LINE.slice(0, 200)}...`;
    assert.equal(result, expectedLine);
    assert.equal(result.includes('TAIL_END'), false);
    assert.ok(result.includes('...'));
  });

  test('reports no matches clearly', async () => {
    const result = await searchText('NO_SUCH_NEEDLE_ANYWHERE', searchDir);
    assert.match(result, /未找到匹配/);
    assert.ok(result.includes('NO_SUCH_NEEDLE_ANYWHERE'));
  });
});

describe('searchText – guardrails', () => {
  test('ignores node_modules, .git, dist, target and __pycache__', async () => {
    const result = await searchText('SEARCH_IGNORED_NEEDLE', searchDir);
    assert.match(result, /未找到匹配/);
    assert.equal(result.includes('ignored-needle.txt'), false);
    for (const ignored of IGNORED_DIRS) {
      assert.equal(result.includes(ignored), false, `should not search ${ignored}`);
    }
  });

  test('skips ignored directories even when explicitly targeted', async () => {
    for (const searchPath of [
      'node_modules',
      'node_modules/pkg',
      'node_modules/pkg/index.js',
      '.git',
      '.git/config',
      'dist',
    ]) {
      const result = await searchText('SEARCH_IGNORED_NEEDLE', searchDir, { searchPath });
      assert.match(result, /未找到匹配/, `searchPath=${searchPath} should be ignored`);
      assert.equal(result.includes('SEARCH_IGNORED_NEEDLE nested'), false);
      assert.equal(result.includes('[remote]'), false);
    }

    for (const searchPath of ['custom/node_modules', 'custom/node_modules/ignored.txt']) {
      const result = await searchText('SEARCH_IGNORED_NESTED_FILE', searchDir, { searchPath });
      assert.match(result, /未找到匹配/, `searchPath=${searchPath} should be ignored`);
    }
  });

  test('searches regular files whose own name matches an ignored directory name', async () => {
    const defaultSearch = await searchText('SEARCH_FILE_NAMED_DIST', searchDir);
    const expected = `${path.join('custom', 'dist')}:1: SEARCH_FILE_NAMED_DIST`;
    assert.equal(defaultSearch, expected);

    const explicitFile = await searchText('SEARCH_FILE_NAMED_DIST', searchDir, {
      searchPath: path.join('custom', 'dist'),
    });
    assert.equal(explicitFile, expected);
  });

  test('skips binary files containing NUL bytes', async () => {
    const result = await searchText('SEARCH_BINARY_NEEDLE', searchDir);
    assert.match(result, /未找到匹配/);
    assert.equal(result.includes('binary.bin'), false);
  });

  test('skips files larger than 512 KB', async () => {
    const result = await searchText('SEARCH_LARGE_NEEDLE', searchDir);
    assert.match(result, /未找到匹配/);
    assert.equal(result.includes('large.txt'), false);
  });

  test('blocks search paths outside the project root', async () => {
    assert.match(await searchText('outside', searchDir, { searchPath: '../outside.txt' }), /超出/);
    assert.match(
      await searchText('outside', searchDir, { searchPath: path.join(root, 'outside.txt') }),
      /超出/,
    );
    assert.match(
      await searchText('outside', searchDir, { searchPath: 'src/../../outside.txt' }),
      /超出/,
    );
  });

  test('reports a missing search path', async () => {
    const result = await searchText('anything', searchDir, { searchPath: 'no-such-path' });
    assert.match(result, /不存在/);
    assert.ok(result.includes('no-such-path'));
  });

  test('validates the query', async () => {
    assert.match(await searchText('', searchDir), /不能为空/);
    assert.match(await searchText('   ', searchDir), /不能为空/);
    assert.match(await searchText('a'.repeat(201), searchDir), /过长/);
    assert.match(await searchText('a'.repeat(201), searchDir), /200/);
    assert.match(await searchText('z'.repeat(200), searchDir), /未找到匹配/);
  });

  test('caps results at the default 30 and appends a truncation notice', async () => {
    const result = await searchText('MULTI_MATCH_TOKEN', searchDir);
    const lines = result.split('\n');

    assert.equal(lines.length, 31);
    assert.equal(lines[0], 'many.txt:1: MULTI_MATCH_TOKEN line 1');
    assert.equal(lines[29], 'many.txt:30: MULTI_MATCH_TOKEN line 30');
    assert.match(lines[30] ?? '', /已截断/);
    assert.match(lines[30] ?? '', /30/);
    assert.equal(result.includes('many.txt:31:'), false);
  });

  test('honours maxResults and appends a truncation notice', async () => {
    const result = await searchText('MULTI_MATCH_TOKEN', searchDir, { maxResults: 5 });
    const lines = result.split('\n');

    assert.equal(lines.length, 6);
    assert.equal(lines[4], 'many.txt:5: MULTI_MATCH_TOKEN line 5');
    assert.match(lines[5] ?? '', /已截断/);
    assert.equal(result.includes('many.txt:6:'), false);
  });

  test('clamps maxResults to the 1..50 range', async () => {
    const upper = await searchText('MULTI_MATCH_TOKEN', searchDir, { maxResults: 100 });
    const upperLines = upper.split('\n');
    assert.equal(upperLines.length, 51);
    assert.equal(upperLines[49], 'many.txt:50: MULTI_MATCH_TOKEN line 50');
    assert.match(upperLines[50] ?? '', /已截断/);
    assert.equal(upper.includes('many.txt:51:'), false);

    const lower = await searchText('MULTI_MATCH_TOKEN', searchDir, { maxResults: 0 });
    const lowerLines = lower.split('\n');
    assert.equal(lowerLines.length, 2);
    assert.equal(lowerLines[0], 'many.txt:1: MULTI_MATCH_TOKEN line 1');
    assert.match(lowerLines[1] ?? '', /已截断/);
  });

  test('skips sensitive files by default and supports allowSensitive', async () => {
    const blocked = await searchText('PROJECT_ENV_NEEDLE', projectDir);
    assert.match(blocked, /未找到匹配/);
    assert.match(blocked, /隐私保护/);
    assert.match(blocked, /拒绝读取/);
    assert.ok(blocked.includes('已跳过 15 个'));
    assert.ok(blocked.includes('--allow-sensitive'));
    assert.equal(blocked.includes('.env:'), false);
    assert.equal(blocked.includes('PROJECT_ENV_NEEDLE=value123'), false);

    const allowed = await searchText('PROJECT_ENV_NEEDLE', projectDir, { allowSensitive: true });
    assert.equal(allowed, '.env:3: PROJECT_ENV_NEEDLE=value123');
  });

  test('skips every sensitive-file category by default and can include them explicitly', async () => {
    const cases: Array<[string, string, string]> = [
      ['local-secret-value', '.env.local', '.env.local:1: SECRET_KEY=local-secret-value'],
      ['FAKE-CERT', 'server.pem', 'server.pem:2: FAKE-CERT'],
      ['FAKE-KEY', 'id_rsa', 'id_rsa:2: FAKE-KEY'],
      [
        'client_secret',
        'credentials.json',
        'credentials.json:1: {"client_secret":"abcdefgh1234"}',
      ],
      [
        '_authToken',
        '.npmrc',
        '.npmrc:1: //registry.npmjs.org/:_authToken=abcdefgh1234',
      ],
    ];
    for (const [query, filename, expected] of cases) {
      const blocked = await searchText(query, projectDir);
      assert.match(blocked, /未找到匹配/, query);
      assert.equal(blocked.includes(`${filename}:`), false, `${filename} should be skipped`);
      assert.match(blocked, /隐私保护/);
      assert.ok(blocked.includes('--allow-sensitive'));
    }

    assert.equal(
      await searchText('local-secret-value', projectDir, { allowSensitive: true }),
      '.env.local:1: SECRET_KEY=local-secret-value',
    );
    assert.equal(
      await searchText('FAKE-CERT', projectDir, { allowSensitive: true }),
      'server.pem:2: FAKE-CERT',
    );
    assert.equal(
      await searchText('FAKE-KEY', projectDir, { allowSensitive: true }),
      'id_rsa:2: FAKE-KEY',
    );
    assert.equal(
      await searchText('client_secret', projectDir, { allowSensitive: true }),
      'credentials.json:1: {"client_secret":"abcdefgh1234"}',
    );
  });

  test('blocks explicit symlink / junction targets that escape the project root', async (t) => {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'errpilot-symlink-'));
    t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
    const project = path.join(fixtureRoot, 'project');
    const outside = path.join(fixtureRoot, 'outside');
    await mkdir(project, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET_NEEDLE\n');

    try {
      await symlink(outside, path.join(project, 'linkdir'), 'junction');
    } catch {
      t.skip('directory symlinks / junctions are not supported here');
      return;
    }

    // Default recursive search skips symlinked directories.
    assert.match(await searchText('OUTSIDE_SECRET_NEEDLE', project), /未找到匹配/);
    // Explicit symlinked targets are canonicalized and rejected.
    assert.match(
      await searchText('OUTSIDE_SECRET_NEEDLE', project, { searchPath: 'linkdir' }),
      /超出/,
    );
    assert.match(await listDir('linkdir', project), /超出/);
    assert.match(
      await readFileLines(path.join('linkdir', 'secret.txt'), 1, 2, project),
      /超出/,
    );

    try {
      await symlink(path.join(outside, 'secret.txt'), path.join(project, 'linkfile.txt'), 'file');
    } catch {
      return;
    }
    assert.match(await readFileLines('linkfile.txt', 1, 2, project), /超出/);
  });

  test('does not expose secrets from sensitive files when allowSensitive is false', async () => {
    const result = await searchText('supersecret', projectDir);
    assert.match(result, /未找到匹配/);
    assert.equal(result.includes('DB_PASSWORD=supersecret123'), false);
    assert.equal(result.includes('.env:2:'), false);
    assert.ok(result.includes('--allow-sensitive'));
  });

  test('skips a sensitive file passed directly as searchPath unless allowSensitive is true', async () => {
    const blocked = await searchText('PROJECT_ENV_NEEDLE', projectDir, { searchPath: '.env' });
    assert.match(blocked, /未找到匹配/);
    assert.ok(blocked.includes('--allow-sensitive'));

    const allowed = await searchText('PROJECT_ENV_NEEDLE', projectDir, {
      searchPath: '.env',
      allowSensitive: true,
    });
    assert.equal(allowed, '.env:3: PROJECT_ENV_NEEDLE=value123');
  });

  test('searches whitelisted .env templates normally', async () => {
    const template = await searchText('your-api-key', projectDir, {
      searchPath: '.env.example',
    });
    assert.equal(template, '.env.example:1: API_KEY=your-api-key');
  });

  test('stops after scanning 1000 files and reports the cap', async (t) => {
    const capDir = await mkdtemp(path.join(os.tmpdir(), 'errpilot-search-cap-'));
    t.after(() => rm(capDir, { recursive: true, force: true }));

    for (let i = 0; i < 1000; i++) {
      const name = `f-${String(i).padStart(4, '0')}.txt`;
      await writeFile(path.join(capDir, name), 'nothing to see here\n');
    }
    await writeFile(path.join(capDir, 'z-match.txt'), 'CAP_NEEDLE\n');

    const result = await searchText('CAP_NEEDLE', capDir);
    assert.match(result, /未找到匹配/);
    assert.match(result, /1000/);
    assert.match(result, /已截断/);
    assert.equal(result.includes('z-match.txt'), false);
  });
});
