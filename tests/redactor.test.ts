import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { redactSecrets } from '../src/core/redactor.js';

const RSA_PRIVATE_KEY = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhg',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

const OPENSSH_PRIVATE_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');

describe('redactSecrets – basic behaviour', () => {
  test('returns empty input unchanged with zero redactions', () => {
    assert.deepEqual(redactSecrets(''), { text: '', redactedCount: 0 });
  });

  test('leaves plain text and ordinary code untouched', () => {
    const input = 'const answer = 42;\nconsole.log("hello world");';
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('reports the exact number of replacements for repeated secrets', () => {
    const token = 'sk-1234567890abcdefghij';
    const input = `first ${token}\nsecond ${token}`;
    const result = redactSecrets(input);
    assert.equal(result.text, 'first [REDACTED]\nsecond [REDACTED]');
    assert.equal(result.redactedCount, 2);
  });
});

describe('redactSecrets – private key blocks', () => {
  test('redacts an RSA private key block', () => {
    const result = redactSecrets(`before\n${RSA_PRIVATE_KEY}\nafter`);
    assert.equal(result.redactedCount, 1);
    assert.equal(result.text, 'before\n[REDACTED_PRIVATE_KEY]\nafter');
    assert.equal(result.text.includes('MIIEowIBAAKCAQEA'), false);
  });

  test('redacts EC, PKCS#8, encrypted and OpenSSH private key blocks', () => {
    const variants = [
      '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----',
      '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      '-----BEGIN ENCRYPTED PRIVATE KEY-----\nabc\n-----END ENCRYPTED PRIVATE KEY-----',
      OPENSSH_PRIVATE_KEY,
    ];
    const result = redactSecrets(variants.join('\n---\n'));
    assert.equal(result.redactedCount, variants.length);
    assert.equal(result.text, Array(variants.length).fill('[REDACTED_PRIVATE_KEY]').join('\n---\n'));
  });

  test('redacts a private key assigned to PRIVATE_KEY only once', () => {
    const input = `PRIVATE_KEY="${RSA_PRIVATE_KEY}"`;
    const result = redactSecrets(input);
    assert.equal(result.text, 'PRIVATE_KEY="[REDACTED_PRIVATE_KEY]"');
    assert.equal(result.redactedCount, 1);
  });
});

describe('redactSecrets – API keys and tokens', () => {
  test('redacts OpenAI sk- and sk-ant- keys (at least 16 characters after the prefix)', () => {
    const sk = 'sk-abcdefghijklmnop';
    const skAnt = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';
    const input = `one=${sk} two=${skAnt} short=sk-abcdefghijklmno`;
    const result = redactSecrets(input);
    assert.equal(result.text, 'one=[REDACTED] two=[REDACTED] short=sk-abcdefghijklmno');
    assert.equal(result.redactedCount, 2);
  });

  test('redacts GitHub tokens ghp/gho/ghu/ghs/ghr and github_pat_', () => {
    const tokens = [
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      'ghu_1234567890abcdefghijklmnopqrstuvwxyz',
      'ghs_abcdefghijklmnopqrstuvwxyz',
      'ghr_0123456789abcdefghijklmnopqrstuvwxyz',
      'github_pat_11ABCDEFG0abcdefghijklmnop_1234567890',
    ];
    const result = redactSecrets(tokens.join('\n'));
    assert.equal(result.redactedCount, tokens.length);
    assert.equal(result.text, Array(tokens.length).fill('[REDACTED]').join('\n'));
  });

  test('redacts AWS Access Key IDs', () => {
    const result = redactSecrets('AWS key: AKIAIOSFODNN7EXAMPLE, done');
    assert.equal(result.text, 'AWS key: [REDACTED], done');
    assert.equal(result.redactedCount, 1);
  });

  test('does not redact token-like words preceded by identifier characters', () => {
    const input = 'task-runner-configuration-file disk-usage-monitoring-config';
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('ignores placeholder tokens made of x characters or "your-..."', () => {
    const input = 'sk-xxxxxxxxxxxxxxxx sk-your-api-key-here';
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });
});

describe('redactSecrets – Authorization Bearer headers', () => {
  test('keeps "Bearer" and replaces long tokens', () => {
    const result = redactSecrets(
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    );
    assert.equal(result.text, 'Authorization: Bearer [REDACTED]');
    assert.equal(result.redactedCount, 1);
  });

  test('supports JWT-like tokens containing dots, dashes and underscores', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc_def-123';
    const result = redactSecrets(`header: Bearer ${jwt}`);
    assert.equal(result.text, 'header: Bearer [REDACTED]');
    assert.equal(result.redactedCount, 1);
  });

  test('does not redact tokens shorter than 16 characters', () => {
    const input = 'Authorization: Bearer abcdefghijklmno';
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('does not redact placeholder bearer tokens', () => {
    const input = 'Authorization: Bearer your-api-key-here';
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('redacts a token secret carried in a Bearer header only once', () => {
    const result = redactSecrets('Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz');
    assert.equal(result.text, 'Authorization: Bearer [REDACTED]');
    assert.equal(result.redactedCount, 1);
  });

  test('redacts tokens with extra punctuation / percent-encoding and preserves trailing punctuation', () => {
    const cases: Array<[string, string]> = [
      ['Bearer abcdefghijklmnop:secret', 'Bearer [REDACTED]'],
      ['Bearer abc%defghijklmnopqrstuvwxyz', 'Bearer [REDACTED]'],
      ['Bearer abcdefghijklmnopqrstuvwxyz.', 'Bearer [REDACTED].'],
      ['(Bearer abcdefghijklmnopqrstuvwxyz)', '(Bearer [REDACTED])'],
      ['header: Bearer abcdefghijklmnop,qrstuvwxyz', 'header: Bearer [REDACTED]'],
    ];
    for (const [input, expected] of cases) {
      const result = redactSecrets(input);
      assert.equal(result.text, expected, input);
      assert.equal(result.redactedCount, 1, input);
    }
  });
});

describe('redactSecrets – URLs with credentials', () => {
  test('masks only the password for common URL schemes', () => {
    const input = [
      'https://alice:s3cr3t@example.com/path?x=1',
      'postgres://user:pass@db.local:5432/app',
      'postgresql://user:pass@db.local:5432/app',
      'mysql://root:toor@db.local:3306/app',
      'mongodb://user:pass@mongo.local:27017/app',
      'mongodb+srv://user:pass@cluster.example.com/app',
      'redis://:cachepass@redis.local:6379/0',
      'amqp://guest:guestpass@broker.local:5672/',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 8);
    assert.equal(
      result.text,
      [
        'https://alice:[REDACTED]@example.com/path?x=1',
        'postgres://user:[REDACTED]@db.local:5432/app',
        'postgresql://user:[REDACTED]@db.local:5432/app',
        'mysql://root:[REDACTED]@db.local:3306/app',
        'mongodb://user:[REDACTED]@mongo.local:27017/app',
        'mongodb+srv://user:[REDACTED]@cluster.example.com/app',
        'redis://:[REDACTED]@redis.local:6379/0',
        'amqp://guest:[REDACTED]@broker.local:5672/',
      ].join('\n'),
    );
  });

  test('leaves URLs without embedded credentials untouched', () => {
    const input = [
      'https://example.com:8080/path',
      'https://example.com/path?token=public',
      'http://user@example.com/path',
    ].join('\n');
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('does not redact credential URLs that already use placeholder passwords', () => {
    const input = [
      'https://user:[REDACTED]@host',
      'https://user:your-password@host',
      'https://user:xxxx@host',
      'postgres://user:${DB_PASSWORD}@host/db',
    ].join('\n');
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('masks passwords containing @ (up to the last @ before the host)', () => {
    const input = [
      'https://alice:P@ssw0rd123@db.internal/app',
      'redis://:p@ssword@redis.local:6379/0',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 2);
    assert.equal(
      result.text,
      [
        'https://alice:[REDACTED]@db.internal/app',
        'redis://:[REDACTED]@redis.local:6379/0',
      ].join('\n'),
    );
  });

  test('keeps query parameters and emails intact while masking real credentials', () => {
    const untouched = [
      'https://example.com?time=12:30&email=user@example.com',
      'https://example.com/path?email=user@example.com',
    ].join('\n');
    assert.deepEqual(redactSecrets(untouched), { text: untouched, redactedCount: 0 });

    const result = redactSecrets(
      'https://user:pass@host/path?email=a@b.com\nhttps://user:pass@host?email=a@b.com',
    );
    assert.equal(
      result.text,
      'https://user:[REDACTED]@host/path?email=a@b.com\nhttps://user:[REDACTED]@host?email=a@b.com',
    );
    assert.equal(result.redactedCount, 2);
  });

  test('handles JSON-escaped slashes and multiple URLs in one line', () => {
    const jsonEscaped = redactSecrets('"postgres:\\/\\/user:pass@host\\/db"');
    assert.equal(jsonEscaped.text, '"postgres:\\/\\/user:[REDACTED]@host\\/db"');
    assert.equal(jsonEscaped.redactedCount, 1);

    const multiple = redactSecrets('https://user:pass@host,https://user2:pass2@host2');
    assert.equal(
      multiple.text,
      'https://user:[REDACTED]@host,https://user2:[REDACTED]@host2',
    );
    assert.equal(multiple.redactedCount, 2);
  });

  test('does not misclassify non-credential URLs with ports and @ in paths', () => {
    const input = [
      'http://localhost:3000/@alice',
      'https://example.com:8443/users/alice@example.com/profile',
      'https://example.com:8443/@scope',
    ].join('\n');
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('preserves host and path when a credentialed URL path contains @', () => {
    const input = [
      'https://user:pass@host/@scope/pkg',
      'https://user:pass@host:8443/path/@v1',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(
      result.text,
      'https://user:[REDACTED]@host/@scope/pkg\nhttps://user:[REDACTED]@host:8443/path/@v1',
    );
    assert.equal(result.redactedCount, 2);
  });

  test('redacts credentialed URLs with IPv6 literal hosts', () => {
    const input = [
      'postgres://user:secretpass@[::1]:5432/db',
      'redis://:redispass@[2001:db8::1]:6379/0',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(
      result.text,
      'postgres://user:[REDACTED]@[::1]:5432/db\nredis://:[REDACTED]@[2001:db8::1]:6379/0',
    );
    assert.equal(result.redactedCount, 2);
  });
});

describe('redactSecrets – secret assignments', () => {
  test('redacts every documented key keyword (case-insensitive) and keeps key/quotes', () => {
    const keywords = [
      'API_KEY',
      'API_SECRET',
      'SECRET_KEY',
      'ACCESS_TOKEN',
      'AUTH_TOKEN',
      'PRIVATE_KEY',
      'DB_PASSWORD',
      'PASSWORD',
    ];
    const lines = keywords.map((keyword) => `${keyword.toLowerCase()} = "supersecret123"`);
    const result = redactSecrets(lines.join('\n'));
    assert.equal(result.redactedCount, keywords.length);
    assert.equal(
      result.text,
      keywords.map((keyword) => `${keyword.toLowerCase()} = "[REDACTED]"`).join('\n'),
    );
  });

  test('supports =, : and := assignments with quoted, bare and spaced values', () => {
    const input = [
      'API_KEY=abcdefgh12345678',
      'DB_PASSWORD: "my secret pass"',
      "SECRET_KEY := 'single-quoted-secret'",
      'AUTH_TOKEN = `template-secret-123`',
      '"access_token": "json-style-secret"',
      "'private_key': 'single-key-secret'",
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 6);
    assert.equal(
      result.text,
      [
        'API_KEY=[REDACTED]',
        'DB_PASSWORD: "[REDACTED]"',
        "SECRET_KEY := '[REDACTED]'",
        'AUTH_TOKEN = `[REDACTED]`',
        '"access_token": "[REDACTED]"',
        "'private_key': '[REDACTED]'",
      ].join('\n'),
    );
  });

  test('matches prefixed, suffixed, camelCase and hyphenated key names', () => {
    const input = [
      'OPENAI_API_KEY=abcdefgh1234',
      'MY_SECRET_KEY_BACKUP="abcdefgh1234"',
      'apiKey: "abcdefgh1234"',
      'x-api-key: abcdefgh1234',
      '--db-password=abcdefgh1234',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 5);
    assert.equal(
      result.text,
      [
        'OPENAI_API_KEY=[REDACTED]',
        'MY_SECRET_KEY_BACKUP="[REDACTED]"',
        'apiKey: "[REDACTED]"',
        'x-api-key: [REDACTED]',
        '--db-password=[REDACTED]',
      ].join('\n'),
    );
  });

  test('requires values to be at least 8 characters long', () => {
    const input = ['PASSWORD=short', 'PASSWORD=1234567', 'PASSWORD=12345678'].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 1);
    assert.equal(result.text, ['PASSWORD=short', 'PASSWORD=1234567', 'PASSWORD=[REDACTED]'].join('\n'));
  });

  test('handles keywords embedded inside an assignment value only via one rule', () => {
    const result = redactSecrets('DB_PASSWORD=mysecretpassword');
    assert.equal(result.text, 'DB_PASSWORD=[REDACTED]');
    assert.equal(result.redactedCount, 1);
  });
});

describe('redactSecrets – placeholders and ordinary code are not harmed', () => {
  test('leaves already-redacted markers and placeholder tokens untouched', () => {
    const input = [
      '[REDACTED]',
      '[REDACTED_PRIVATE_KEY]',
      '<token>',
      'your-api-key',
      'xxx',
      '${ENV_VAR}',
    ].join('\n');
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('does not redact placeholder assignment values', () => {
    const input = [
      'API_KEY=[REDACTED]',
      'API_KEY="[REDACTED]"',
      'API_KEY=<token>',
      'API_KEY=your-api-key',
      'PASSWORD=xxxxxxxxxxxx',
      'PASSWORD=xxx',
      'PASSWORD=${ENV_VAR}',
      'PASSWORD="$ENV_VAR"',
      'AUTH_TOKEN=%AUTH_TOKEN%',
      'PRIVATE_KEY="[REDACTED_PRIVATE_KEY]"',
    ].join('\n');
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('does not mangle ordinary source code that references env or other variables', () => {
    const input = [
      'const apiKey = process.env.API_KEY;',
      'const secretKey = import.meta.env.VITE_SECRET_KEY;',
      'const authToken = buildAuthToken();',
      'const password = getPassword();',
      'const password = userPassword;',
      'const password = account.password;',
      'const password = obj.password;',
      'const apiKey = cfg.apiKey;',
      'const accessToken = response.data.accessToken;',
      'const accessToken = response?.data?.accessToken;',
      'apiKey = existingApiKey;',
      'apiKey = cfg.apiKey;',
      'password = userPassword;',
      'this.password = newPassword;',
      'self.password = account.password',
      'const cfg = { password: userPassword, apiKey: existingKey };',
      'const cfg = {password: existingPassword};',
      'const { password: userPassword } = req.body;',
      'const {password: userPassword} = req.body;',
      'const { password = userPassword } = req.body;',
      'interface User {\n  password: PasswordHash;\n}',
      'class Auth {\n  username: string;\n  password: Record<string, unknown>;\n  accessToken: AccessToken | null;\n  secretKey: Foo.Bar;\n}',
      'password: Foo.Bar;',
      'password: Foo | null;',
      'password: Foo[];',
      'function login(password: SecretString) {}',
      'create_user(username, password=hashed_password)',
      'final String password = userPassword;',
      'const PASSWORD = userValue && other;',
      'PASSWORD = userValue && other;',
      'const privateKey = fs.readFileSync(privateKeyPath);',
      'if (password === "abcdefgh1234") { return false; }',
      'const token = "Bearer " + authToken;',
      'password.length = 8;',
      'const msg = "password: required";',
      'console.log("password: Authentication failed");',
    ].join('\n');
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('sk- inside a longer word is not mistaken for an API key', () => {
    const input = 'function task-runner-configuration-handler() {}';
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });

  test('does not redact token-shaped placeholder assignments', () => {
    const input = [
      'API_KEY=sk-xxxxxxxxxxxxxxxx',
      'OPENAI_API_KEY=sk-your-api-key-here',
      'GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx',
      'PASSWORD=${DB_PASS:-}',
    ].join('\n');
    assert.deepEqual(redactSecrets(input), { text: input, redactedCount: 0 });
  });
});

describe('redactSecrets – nested assignments and advanced forms', () => {
  test('redacts secret assignments nested after non-secret prefixes or in query strings', () => {
    const cases: Array<[string, string]> = [
      [
        'https://example.com/api?api_key=abcdefgh1234',
        'https://example.com/api?api_key=[REDACTED]',
      ],
      [
        'https://example.com/api?api_key=abcdefgh1234&foo=bar',
        'https://example.com/api?api_key=[REDACTED]&foo=bar',
      ],
      ['something=API_KEY=abcdefgh1234', 'something=API_KEY=[REDACTED]'],
      ['{"data": "API_KEY=abcdefgh1234"}', '{"data": "API_KEY=[REDACTED]"}'],
      ['error: API_KEY=abcdefgh1234', 'error: API_KEY=[REDACTED]'],
      ['data: PASSWORD=supersecret123', 'data: PASSWORD=[REDACTED]'],
    ];
    for (const [input, expected] of cases) {
      const result = redactSecrets(input);
      assert.equal(result.text, expected, input);
      assert.equal(result.redactedCount, 1, input);
    }
  });

  test('redacts URL userinfo and a query secret in one pass and stays idempotent', () => {
    const input = 'https://u:p@h/path?password=abcdefgh';
    const first = redactSecrets(input);
    assert.equal(first.text, 'https://u:[REDACTED]@h/path?password=[REDACTED]');
    assert.equal(first.redactedCount, 2);

    const second = redactSecrets(first.text);
    assert.equal(second.text, first.text);
    assert.equal(second.redactedCount, 0);
  });

  test('redacts dotted config keys and quoted keys with dots or colons', () => {
    const input = [
      'spring.datasource.password=supersecret123',
      'db.password: supersecret123',
      'openai.api_key=abcdefgh1234',
      'server.ssl.key-store-password=changeit123',
      '{"db.password": "supersecret123"}',
      '{"ConnectionStrings:DbPassword": "supersecret123"}',
      '$API_KEY = "supersecret123"',
      '$password = "supersecret123";',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 8);
    assert.equal(
      result.text,
      [
        'spring.datasource.password=[REDACTED]',
        'db.password: [REDACTED]',
        'openai.api_key=[REDACTED]',
        'server.ssl.key-store-password=[REDACTED]',
        '{"db.password": "[REDACTED]"}',
        '{"ConnectionStrings:DbPassword": "[REDACTED]"}',
        '$API_KEY = "[REDACTED]"',
        '$password = "[REDACTED]";',
      ].join('\n'),
    );
  });

  test('redacts typed declarations while preserving the type annotation', () => {
    const input = [
      'const password: string = "hunter22secret";',
      'const apiKey: string = "abcdefgh1234";',
      'PASSWORD: SecretStr = "hunter22secret"',
      'PASSWORD: str = "hunter22secret"',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 4);
    assert.equal(
      result.text,
      [
        'const password: string = "[REDACTED]";',
        'const apiKey: string = "[REDACTED]";',
        'PASSWORD: SecretStr = "[REDACTED]"',
        'PASSWORD: str = "[REDACTED]"',
      ].join('\n'),
    );

    const codeRefs = [
      'const apiKey: string = process.env.API_KEY;',
      'PASSWORD: str = user_password',
      'const password: string = userPassword;',
    ].join('\n');
    assert.deepEqual(redactSecrets(codeRefs), { text: codeRefs, redactedCount: 0 });
  });

  test('redacts dotted literal password values while keeping code references intact', () => {
    const input = [
      'PASSWORD=abc.defgh',
      'PASSWORD=my.secret.password',
      'DB_PASSWORD=prod.db.pass',
      'ACCESS_TOKEN=abcd1234.efgh5678',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 4);
    assert.equal(
      result.text,
      [
        'PASSWORD=[REDACTED]',
        'PASSWORD=[REDACTED]',
        'DB_PASSWORD=[REDACTED]',
        'ACCESS_TOKEN=[REDACTED]',
      ].join('\n'),
    );

    const code = [
      'const accessToken = response.data.accessToken;',
      'apiKey = response.apiKey;',
    ].join('\n');
    assert.deepEqual(redactSecrets(code), { text: code, redactedCount: 0 });
  });

  test('redacts unquoted hash values and shell default literals', () => {
    const input = [
      'PASSWORD=p@ss#w0rd!',
      'PASSWORD=${DB_PASS:-hunter22secret}',
      'PASSWORD="${DB_PASS:-hunter22secret}"',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 3);
    assert.equal(
      result.text,
      ['PASSWORD=[REDACTED]', 'PASSWORD=[REDACTED]', 'PASSWORD="[REDACTED]"'].join('\n'),
    );
  });

  test('redacts truncated quoted assignments and unterminated private key blocks', () => {
    const truncated = redactSecrets('PASSWORD="sk-abcdefghijklmnopqrstuvwxyz');
    assert.equal(truncated.text, 'PASSWORD="[REDACTED]"');
    assert.equal(truncated.redactedCount, 1);

    const pem = redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA');
    assert.equal(pem.text, '[REDACTED_PRIVATE_KEY]');
    assert.equal(pem.redactedCount, 1);
  });

  test('redacts hardcoded fallback literals after guarded references', () => {
    const input = [
      'const API_KEY = process.env.API_KEY || "fallbacksecret123";',
      "const password = config.password ?? 'config-fallback-secret';",
      'const apiKey = process.env.API_KEY || "short";',
      'const apiKey = process.env.API_KEY || buildKey();',
      'const API_KEY = process.env["API_KEY"] || "fallbacksecret123";',
      'const API_KEY = cfg.apiKey || "fallbacksecret123";',
      'const API_KEY = getApiKey() ?? "fallbacksecret123";',
      'const API_KEY = process.env.API_KEY || other || "fallbacksecret123";',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 6);
    assert.equal(
      result.text,
      [
        'const API_KEY = process.env.API_KEY || "[REDACTED]";',
        "const password = config.password ?? '[REDACTED]';",
        'const apiKey = process.env.API_KEY || "short";',
        'const apiKey = process.env.API_KEY || buildKey();',
        'const API_KEY = process.env["API_KEY"] || "[REDACTED]";',
        'const API_KEY = cfg.apiKey || "[REDACTED]";',
        'const API_KEY = getApiKey() ?? "[REDACTED]";',
        'const API_KEY = process.env.API_KEY || other || "[REDACTED]";',
      ].join('\n'),
    );
  });

  test('preserves surrounding delimiters and compact object / HTML wrapping', () => {
    const input = [
      '{API_KEY=abcdefgh1234}',
      '<API_KEY=abcdefgh1234>',
      '<code>PASSWORD=abcdefgh1234</code>',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 3);
    assert.equal(
      result.text,
      ['{API_KEY=[REDACTED]}', '<API_KEY=[REDACTED]>', '<code>PASSWORD=[REDACTED]</code>'].join(
        '\n',
      ),
    );
  });

  test('redacts bracket-notation secret assignments while ignoring code references', () => {
    const input = [
      'process.env["API_KEY"] = "abcdefgh1234"',
      "os.environ['DB_PASSWORD'] = 'supersecret123'",
      '$_POST["password"] = "hunter22secret"',
      'config["api_key"]: "abcdefgh1234"',
      'env[API_KEY] = abcdefgh1234',
      'obj["password"] = userPassword;',
      'const x = obj["password"] = userPassword;',
      'foo(obj["password"] = userPassword)',
      'process.env["API_KEY"] = process.env.API_KEY;',
      'process.env["API_KEY"] = cfg.apiKey;',
      'self["password"] = userPassword',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 5);
    assert.equal(
      result.text,
      [
        'process.env["API_KEY"] = "[REDACTED]"',
        "os.environ['DB_PASSWORD'] = '[REDACTED]'",
        '$_POST["password"] = "[REDACTED]"',
        'config["api_key"]: "[REDACTED]"',
        'env[API_KEY] = [REDACTED]',
        'obj["password"] = userPassword;',
        'const x = obj["password"] = userPassword;',
        'foo(obj["password"] = userPassword)',
        'process.env["API_KEY"] = process.env.API_KEY;',
        'process.env["API_KEY"] = cfg.apiKey;',
        'self["password"] = userPassword',
      ].join('\n'),
    );
  });

  test('redacts quoted and unquoted secrets followed by shell separators', () => {
    const input = [
      'PASSWORD="secretvalue123" && next-command',
      'PASSWORD=secretvalue123 && next-command',
      'API_KEY="secretvalue123" || fallback-command',
      'API_KEY=secretvalue123 || fallback-command',
      'API_KEY=abcdefgh1234, next',
      'a=1, PASSWORD=abcdefgh1234',
      'a=1, password=abcdefgh1234',
      'PASSWORD=secretvalue123;',
      'foo(PASSWORD=mysecretpassword)',
    ].join('\n');
    const result = redactSecrets(input);
    assert.equal(result.redactedCount, 9);
    assert.equal(
      result.text,
      [
        'PASSWORD="[REDACTED]" && next-command',
        'PASSWORD=[REDACTED] && next-command',
        'API_KEY="[REDACTED]" || fallback-command',
        'API_KEY=[REDACTED] || fallback-command',
        'API_KEY=[REDACTED], next',
        'a=1, PASSWORD=[REDACTED]',
        'a=1, password=[REDACTED]',
        'PASSWORD=[REDACTED];',
        'foo(PASSWORD=[REDACTED])',
      ].join('\n'),
    );
  });
});

describe('redactSecrets – idempotency and mixed payloads', () => {
  const mixed = [
    `Authorization: Bearer abcdefghijklmnopqrstuvwxyz`,
    `DATABASE_URL=postgres://alice:s3cr3t@db.example.com/app`,
    `OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz`,
    `github=ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
    `aws=AKIAIOSFODNN7EXAMPLE`,
    RSA_PRIVATE_KEY,
    '[REDACTED_PRIVATE_KEY] <token> your-api-key xxx ${ENV_VAR}',
  ].join('\n');

  test('redacts all secret types with an accurate count', () => {
    const result = redactSecrets(mixed);
    assert.equal(result.redactedCount, 6);
    for (const secret of [
      'abcdefghijklmnopqrstuvwxyz',
      's3cr3t',
      'sk-abcdefghijklmnopqrstuvwxyz',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'AKIAIOSFODNN7EXAMPLE',
      'MIIEowIBAAKCAQEA',
    ]) {
      assert.equal(result.text.includes(secret), false, `must not leak ${secret}`);
    }
    assert.ok(result.text.includes('Bearer [REDACTED]'));
    assert.ok(result.text.includes('postgres://alice:[REDACTED]@db.example.com/app'));
    assert.ok(result.text.includes('OPENAI_API_KEY=[REDACTED]'));
  });

  test('applying redaction twice is idempotent and second pass reports 0', () => {
    const first = redactSecrets(mixed);
    const second = redactSecrets(first.text);
    assert.equal(second.text, first.text);
    assert.equal(second.redactedCount, 0);
  });
});
