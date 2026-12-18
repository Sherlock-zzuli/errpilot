#!/usr/bin/env node
/**
 * Record the errpilot demo GIF without exposing real credentials or paths.
 *
 * What it does:
 *   1. Creates an isolated temp workspace containing the `tmp-bug.mjs` fixture.
 *   2. Starts a local OpenAI-compatible mock server (127.0.0.1, random port)
 *      that returns a scripted ReAct sequence: list_dir -> read_file -> propose_command.
 *   3. Runs VHS on docs/demo.tape with ERRPILOT_* env vars pointing at the mock
 *      server, then copies the rendered demo.gif to assets/demo.gif.
 *   4. Removes the temp workspace (unless --keep is passed).
 *
 * Usage:
 *   node scripts/record-demo.mjs                 # auto-record with VHS
 *   node scripts/record-demo.mjs --output <path> # custom GIF destination
 *   node scripts/record-demo.mjs --manual        # start mock + workspace for manual recording
 *   node scripts/record-demo.mjs --keep          # keep the temp workspace for debugging
 *   node scripts/record-demo.mjs --verbose       # show VHS output
 *
 * Requirements: Node >= 22.18.0, a built dist/cli.js (`npm run build`), ffmpeg,
 * and VHS (`winget install charmbracelet.vhs` / `brew install vhs` / `scoop install vhs`).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distCli = path.join(repoRoot, 'dist', 'cli.js');
const tapePath = path.join(repoRoot, 'docs', 'demo.tape');
const defaultOutput = path.join(repoRoot, 'assets', 'demo.gif');

const argv = process.argv.slice(2);
const manual = argv.includes('--manual');
const keep = argv.includes('--keep');
const verbose = argv.includes('--verbose');
const outputIndex = argv.indexOf('--output');
const outputPath =
  outputIndex >= 0 && argv[outputIndex + 1] ? path.resolve(argv[outputIndex + 1]) : defaultOutput;

/** Demo fixture. Prints a clean, path-free error and exits 1 until config.json exists. */
const TMP_BUG_SOURCE = `// tmp-bug.mjs — demo fixture: reads its port from config.json
import { readFileSync } from 'node:fs';

try {
  const config = JSON.parse(readFileSync('config.json', 'utf8'));
  console.log(\`server listening on port \${config.port}\`);
} catch (error) {
  const reason =
    error && error.code === 'ENOENT'
      ? "ENOENT: no such file or directory, open 'config.json'"
      : String(error);
  console.error(\`Error: \${reason}\`);
  console.error('    at tmp-bug.mjs:5:20');
  process.exit(1);
}
`;

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function chatCompletion(message, finishReason = 'tool_calls') {
  return {
    id: `chatcmpl-demo-${Math.random().toString(36).slice(2, 8)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'demo-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: null, ...message },
        finish_reason: finishReason,
      },
    ],
  };
}

/**
 * Scripted agent turns. Delays keep the spinner visible long enough to read
 * like a real model thinking through the problem.
 */
const DEMO_STEPS = [
  {
    delayMs: 900,
    body: () =>
      chatCompletion({
        content: '我先查看项目结构，确认报错来自哪个文件。',
        tool_calls: [toolCall('call_list', 'list_dir', { path: '.' })],
      }),
  },
  {
    delayMs: 1000,
    body: () =>
      chatCompletion({
        content: '读取 tmp-bug.mjs，确认它在加载什么配置。',
        tool_calls: [
          toolCall('call_read', 'read_file', { path: 'tmp-bug.mjs', start_line: 1, end_line: 30 }),
        ],
      }),
  },
  {
    delayMs: 1100,
    body: () =>
      chatCompletion({
        tool_calls: [
          toolCall('call_propose', 'propose_command', {
            command: 'echo {"port":3000} > config.json',
            explanation:
              '缺少 config.json，tmp-bug.mjs 无法读取端口配置；生成默认配置即可修复。',
            risk_level: 'medium',
          }),
        ],
      }),
  },
];

function startMockServer() {
  let requestCount = 0;

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const stepIndex = requestCount;
        requestCount += 1;
        const step = DEMO_STEPS[stepIndex] ?? DEMO_STEPS[DEMO_STEPS.length - 1];
        if (verbose) {
          console.error(`[mock] step ${stepIndex + 1}: delaying ${step.delayMs}ms`);
        }
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(step.body()));
        }, step.delayMs);
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () =>
          new Promise((resolveClose) => {
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
}

/** Run a process without blocking the event loop (the mock server needs to answer). */
function runProcess(command, args, options = {}) {
  const { verboseOutput = false, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...spawnOptions,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (verboseOutput) process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (verboseOutput) process.stderr.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Command "${command}" exited with code ${code}\n${stderr || stdout}`));
    });
  });
}

function commandWorks(command, args) {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  return result.status === 0;
}

/** Locate VHS: VHS_BIN, PATH, or the default winget portable install location. */
function findVhs() {
  if (process.env.VHS_BIN && existsSync(process.env.VHS_BIN)) return process.env.VHS_BIN;
  if (commandWorks('vhs', ['--version'])) return 'vhs';

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const link = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'vhs.exe');
      if (existsSync(link)) return link;

      const packagesDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
      if (existsSync(packagesDir)) {
        for (const entry of readdirSync(packagesDir)) {
          if (!entry.toLowerCase().startsWith('charmbracelet.vhs')) continue;
          const stack = [path.join(packagesDir, entry)];
          while (stack.length > 0) {
            const dir = stack.pop();
            let items = [];
            try {
              items = readdirSync(dir, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const item of items) {
              const full = path.join(dir, item.name);
              if (item.isDirectory()) stack.push(full);
              else if (item.name.toLowerCase() === 'vhs.exe') return full;
            }
          }
        }
      }
    }
  }

  return null;
}

/** Windows installs of Git do not always put bash on PATH; add it for the tape's shell. */
function ensureBashOnPath(env) {
  if (process.platform !== 'win32') return;
  const ok = spawnSync('bash', ['-c', 'exit 0'], { env, stdio: 'ignore' });
  if (ok.status === 0) return;

  const candidates = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin'),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'bash.exe'))) {
      env.PATH = `${dir};${env.PATH ?? ''}`;
      return;
    }
  }
}

function buildDemoEnv(baseUrl) {
  const env = {
    ...process.env,
    ERRPILOT_API_KEY: 'demo-key',
    ERRPILOT_BASE_URL: baseUrl,
    ERRPILOT_MODEL: 'demo-model',
    ERRPILOT_MAX_STEPS: '5',
    ERRPILOT_CLI: distCli,
    TERM: 'xterm-256color',
  };
  delete env.NO_COLOR;
  return env;
}

async function ensureBuilt() {
  if (existsSync(distCli)) return;
  console.log('dist/cli.js not found — building first...');
  const npmCommand = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : 'npm';
  const npmArgs =
    process.platform === 'win32' ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build'];
  await runProcess(npmCommand, npmArgs, { cwd: repoRoot, verboseOutput: verbose });
}

async function ensureFfmpeg() {
  if (commandWorks('ffmpeg', ['-version'])) return;
  throw new Error(
    'ffmpeg was not found on PATH. Install it first (e.g. winget install Gyan.FFmpeg) — VHS needs it to encode GIFs.',
  );
}

async function writeManualHelpers(workspace, baseUrl) {
  const shellPath = path.join(workspace, 'demo-shell.sh');
  const cliPosix = distCli.replace(/\\/g, '/');
  const script = [
    'export ERRPILOT_API_KEY="demo-key"',
    `export ERRPILOT_BASE_URL="${baseUrl}"`,
    'export ERRPILOT_MODEL="demo-model"',
    'export ERRPILOT_MAX_STEPS="5"',
    `ep() { node "${cliPosix}" "$@"; }`,
    `cd "${workspace.replace(/\\/g, '/')}"`,
    "export PS1='$ '",
    '',
  ].join('\n');
  await writeFile(shellPath, script, 'utf8');
  return shellPath;
}

async function main() {
  await ensureBuilt();

  if (!manual) {
    await ensureFfmpeg();
    if (!findVhs()) {
      throw new Error(
        'vhs was not found. Install it with "winget install charmbracelet.vhs" (Windows) or "brew install vhs" (macOS/Linux), or use --manual to record with ScreenToGif.',
      );
    }
    if (!existsSync(tapePath)) {
      throw new Error(`Tape file not found: ${tapePath}`);
    }
  }

  const workspace = await mkdtemp(path.join(os.tmpdir(), 'errpilot-demo-'));
  let mock = null;

  try {
    await writeFile(path.join(workspace, 'tmp-bug.mjs'), TMP_BUG_SOURCE, 'utf8');
    mock = await startMockServer();

    if (manual) {
      const shellPath = await writeManualHelpers(workspace, mock.baseUrl);
      console.log('errpilot demo (manual recording mode)');
      console.log(`  Mock OpenAI server : ${mock.baseUrl}`);
      console.log(`  Demo workspace     : ${workspace}`);
      console.log('');
      console.log('Open a clean terminal with:');
      console.log(`  bash --rcfile "${shellPath}" -i`);
      console.log('');
      console.log('Then record these two commands:');
      console.log('  ep node tmp-bug.mjs');
      console.log('  node tmp-bug.mjs        (after approving the proposed fix)');
      console.log('');
      console.log('Press Ctrl+C when you are done.');
      await new Promise((resolve) => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });
      return;
    }

    const vhsBin = findVhs();
    await copyFile(tapePath, path.join(workspace, 'demo.tape'));

    const env = buildDemoEnv(mock.baseUrl);
    ensureBashOnPath(env);

    console.log('Recording demo GIF with VHS (local mock model, isolated workspace)...');
    await runProcess(vhsBin, [path.join(workspace, 'demo.tape')], {
      cwd: workspace,
      env,
      verboseOutput: verbose,
    });

    const rendered = path.join(workspace, 'demo.gif');
    if (!existsSync(rendered)) {
      throw new Error('VHS finished but demo.gif was not created.');
    }

    await mkdir(path.dirname(outputPath), { recursive: true });
    await copyFile(rendered, outputPath);
    const sizeKb = (statSync(outputPath).size / 1024).toFixed(0);
    console.log(`Saved ${path.relative(repoRoot, outputPath)} (${sizeKb} KB)`);
  } finally {
    if (mock) await mock.close();
    if (keep) {
      console.log(`Kept demo workspace: ${workspace}`);
    } else {
      await rm(workspace, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
