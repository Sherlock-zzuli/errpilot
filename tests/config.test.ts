import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configModuleUrl = pathToFileURL(path.join(projectRoot, 'src', 'config.ts')).href;

const SAMPLE_CONFIG = {
  apiKey: 'sk-test-123',
  baseUrl: 'https://example.invalid/v1',
  model: 'demo-model',
  maxSteps: 7,
};

let tempRoot: string;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'errpilot-config-'));
});

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

/**
 * Run a snippet against src/config.ts inside a child process whose HOME /
 * USERPROFILE point at an isolated temp directory. This guarantees the real
 * `~/.errpilot/config.json` is never read or written.
 */
async function runConfigScenario<T>(
  home: string,
  envOverrides: Record<string, string> = {},
  body = 'return { loaded: await loadConfig() };',
): Promise<T> {
  const script = `
import { loadConfig, saveConfig, getConfigPath, CONFIG_PATH, DEFAULT_MAX_STEPS, DEFAULTS } from ${JSON.stringify(configModuleUrl)};
const result = await (async () => {
${body}
})();
process.stdout.write(JSON.stringify(result));
`;

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('ERRPILOT_')) delete env[key];
  }
  env.HOME = home;
  env.USERPROFILE = home;
  Object.assign(env, envOverrides);

  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: projectRoot, env, timeout: 60_000, windowsHide: true },
  );

  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new Error(`Unexpected child output.\nstdout: ${stdout}\nstderr: ${stderr}`);
  }
}

async function makeHome(): Promise<string> {
  return mkdtemp(path.join(tempRoot, 'home-'));
}

async function writeRawConfig(home: string, content: string): Promise<string> {
  const dir = path.join(home, '.errpilot');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  await writeFile(file, content, 'utf8');
  return file;
}

describe('config (isolated home)', () => {
  test('CONFIG_PATH is derived from the isolated home directory', async () => {
    const home = await makeHome();
    const result = await runConfigScenario<{
      CONFIG_PATH: string;
      getConfigPath: string;
      DEFAULT_MAX_STEPS: number;
      defaults: { maxSteps: number };
    }>(home, {}, 'return { CONFIG_PATH, getConfigPath: getConfigPath(), DEFAULT_MAX_STEPS, defaults: DEFAULTS };');

    assert.equal(result.CONFIG_PATH, path.join(home, '.errpilot', 'config.json'));
    assert.equal(result.getConfigPath, result.CONFIG_PATH);
    assert.equal(result.DEFAULT_MAX_STEPS, 5);
    assert.equal(result.defaults.maxSteps, 5);
  });

  test('saveConfig creates the directory and round-trips through loadConfig', async () => {
    const home = await makeHome();
    const configDir = path.join(home, '.errpilot');
    assert.equal(existsSync(configDir), false, 'directory should not exist before saving');

    const result = await runConfigScenario<{ loaded: unknown }>(
      home,
      {},
      `const config = ${JSON.stringify(SAMPLE_CONFIG)};
await saveConfig(config);
return { loaded: await loadConfig() };`,
    );

    assert.equal(existsSync(configDir), true, 'saveConfig must create ~/.errpilot');
    const file = path.join(configDir, 'config.json');
    assert.equal(existsSync(file), true);

    const raw = await readFile(file, 'utf8');
    assert.deepEqual(JSON.parse(raw), SAMPLE_CONFIG);
    assert.ok(raw.endsWith('\n'));
    assert.deepEqual(result.loaded, SAMPLE_CONFIG);
  });

  test('corrupt JSON is ignored and environment variables still work', async () => {
    const home = await makeHome();
    await writeRawConfig(home, '{ this is not valid json');

    const withoutEnv = await runConfigScenario<{ loaded: unknown }>(home);
    assert.equal(withoutEnv.loaded, null);

    const withEnv = await runConfigScenario<{ loaded: unknown }>(home, {
      ERRPILOT_API_KEY: 'env-key',
      ERRPILOT_BASE_URL: 'https://env.invalid/v1',
      ERRPILOT_MODEL: 'env-model',
    });
    assert.deepEqual(withEnv.loaded, {
      apiKey: 'env-key',
      baseUrl: 'https://env.invalid/v1',
      model: 'env-model',
      maxSteps: 5,
    });
  });

  test('non-object JSON files are treated as empty', async () => {
    const home = await makeHome();
    await writeRawConfig(home, '[1, 2, 3]');

    const result = await runConfigScenario<{ loaded: unknown }>(home);
    assert.equal(result.loaded, null);
  });

  test('ERRPILOT_* environment variables override every file field', async () => {
    const home = await makeHome();
    await writeRawConfig(
      home,
      JSON.stringify({ apiKey: 'file-key', baseUrl: 'https://file.invalid/v1', model: 'file-model', maxSteps: 3 }),
    );

    const result = await runConfigScenario<{ loaded: unknown }>(home, {
      ERRPILOT_API_KEY: 'env-key',
      ERRPILOT_BASE_URL: 'https://env.invalid/v1',
      ERRPILOT_MODEL: 'env-model',
      ERRPILOT_MAX_STEPS: '9',
    });

    assert.deepEqual(result.loaded, {
      apiKey: 'env-key',
      baseUrl: 'https://env.invalid/v1',
      model: 'env-model',
      maxSteps: 9,
    });
  });

  test('environment variables override per field and blank env values are ignored', async () => {
    const home = await makeHome();
    await writeRawConfig(
      home,
      JSON.stringify({ apiKey: 'file-key', baseUrl: 'https://file.invalid/v1', model: 'file-model', maxSteps: 3 }),
    );

    const partial = await runConfigScenario<{ loaded: unknown }>(home, {
      ERRPILOT_MODEL: 'env-model',
      ERRPILOT_API_KEY: '   ',
    });
    assert.deepEqual(partial.loaded, {
      apiKey: 'file-key',
      baseUrl: 'https://file.invalid/v1',
      model: 'env-model',
      maxSteps: 3,
    });
  });

  test('invalid maxSteps values in the file fall back to 5', async () => {
    for (const invalid of ['abc', 0, -2, 2.5, null, '']) {
      const home = await makeHome();
      await writeRawConfig(
        home,
        JSON.stringify({ apiKey: 'file-key', baseUrl: 'https://file.invalid/v1', model: 'file-model', maxSteps: invalid }),
      );

      const result = await runConfigScenario<{ loaded: { maxSteps: number } | null }>(home);
      assert.ok(result.loaded, `maxSteps=${JSON.stringify(invalid)} should still load`);
      assert.equal(result.loaded.maxSteps, 5, `maxSteps=${JSON.stringify(invalid)} should fall back to 5`);
    }
  });

  test('missing maxSteps in both file and env falls back to 5', async () => {
    const home = await makeHome();
    await writeRawConfig(
      home,
      JSON.stringify({ apiKey: 'file-key', baseUrl: 'https://file.invalid/v1', model: 'file-model' }),
    );

    const noEnv = await runConfigScenario<{ loaded: { maxSteps: number } }>(home);
    assert.equal(noEnv.loaded.maxSteps, 5);

    const invalidEnv = await runConfigScenario<{ loaded: { maxSteps: number } }>(home, {
      ERRPILOT_MAX_STEPS: '-1',
    });
    assert.equal(invalidEnv.loaded.maxSteps, 5);
  });

  test('valid maxSteps from the environment is parsed as a number', async () => {
    const home = await makeHome();
    await writeRawConfig(
      home,
      JSON.stringify({ apiKey: 'file-key', baseUrl: 'https://file.invalid/v1', model: 'file-model', maxSteps: 3 }),
    );

    const result = await runConfigScenario<{ loaded: { maxSteps: number } }>(home, {
      ERRPILOT_MAX_STEPS: '12',
    });
    assert.equal(result.loaded.maxSteps, 12);
    assert.equal(typeof result.loaded.maxSteps, 'number');
  });

  test('returns null when required fields are missing', async () => {
    // No file, no env.
    const emptyHome = await makeHome();
    const empty = await runConfigScenario<{ loaded: unknown }>(emptyHome);
    assert.equal(empty.loaded, null);

    // File missing apiKey.
    const missingApiKeyHome = await makeHome();
    await writeRawConfig(
      missingApiKeyHome,
      JSON.stringify({ baseUrl: 'https://file.invalid/v1', model: 'file-model', maxSteps: 3 }),
    );
    const missingApiKey = await runConfigScenario<{ loaded: unknown }>(missingApiKeyHome);
    assert.equal(missingApiKey.loaded, null);

    // File with whitespace-only apiKey.
    const blankApiKeyHome = await makeHome();
    await writeRawConfig(
      blankApiKeyHome,
      JSON.stringify({ apiKey: '   ', baseUrl: 'https://file.invalid/v1', model: 'file-model' }),
    );
    const blankApiKey = await runConfigScenario<{ loaded: unknown }>(blankApiKeyHome);
    assert.equal(blankApiKey.loaded, null);

    // Env only provides apiKey, file missing.
    const envOnlyHome = await makeHome();
    const envOnly = await runConfigScenario<{ loaded: unknown }>(envOnlyHome, {
      ERRPILOT_API_KEY: 'only-key',
    });
    assert.equal(envOnly.loaded, null);
  });
});
