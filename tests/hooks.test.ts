import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { generateHookScript, SUPPORTED_HOOK_SHELLS } from '../src/core/hooks.js';

let tempRoot: string;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'errpilot-hooks-'));
});

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

function isMissingExecutable(result: ReturnType<typeof spawnSync>): boolean {
  const error = result.error as NodeJS.ErrnoException | undefined;
  return error?.code === 'ENOENT';
}

function parseWithPowerShell(executable: string, scriptPath: string): string | null {
  const escapedPath = scriptPath.replaceAll("'", "''");
  const command =
    `$ErrorActionPreference = 'Stop'; ` +
    `$code = [System.IO.File]::ReadAllText('${escapedPath}'); ` +
    `$tokens = $null; $errors = $null; ` +
    `[System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors) | Out-Null; ` +
    `if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 } else { Write-Output 'parse ok' }`;
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  if (isMissingExecutable(result)) return null;
  if (result.error) {
    throw new Error(`${executable} failed to run: ${result.error.message}`);
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  if (result.status !== 0) {
    throw new Error(`${executable} reported parse errors:\n${output}`);
  }
  return output;
}

describe('shell hook generator', () => {
  test('advertises the supported shells and rejects unknown ones', () => {
    for (const shell of ['pwsh', 'powershell', 'bash', 'zsh']) {
      assert.ok(
        (SUPPORTED_HOOK_SHELLS as readonly string[]).includes(shell),
        `${shell} should be supported`,
      );
    }
    assert.throws(
      () => generateHookScript('fish'),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('fish') &&
        error.message.includes('pwsh') &&
        error.message.includes('bash') &&
        error.message.includes('zsh'),
    );
    assert.throws(() => generateHookScript(''), /支持的 Shell/);
  });

  test('PowerShell hook preserves the prompt, exit status and avoids node on success', () => {
    const script = generateHookScript('pwsh');
    assert.equal(generateHookScript('powershell'), script);
    assert.equal(generateHookScript('  PWSH  '), script);

    // Idempotency guard.
    assert.match(script, /if \(-\s*not \(Test-Path variable:global:__errpilot_hook_loaded\)\)/);
    assert.match(script, /\$global:__errpilot_hook_loaded = \$true/);

    // Saves the original prompt (compatible with Oh My Posh / Starship) and restores state.
    assert.match(script, /\$global:__errpilot_original_prompt = \$function:prompt/);
    assert.match(script, /function global:prompt\s*\{\s*\$__ep_ok = \$\?\s*\$__ep_code = \$LASTEXITCODE/s);
    assert.match(script, /& \$global:__errpilot_original_prompt/);
    assert.match(script, /\$global:LASTEXITCODE = \$__ep_code/);

    // Uses history, base64 arguments and silent redirection for the internal recorder.
    assert.match(script, /Get-History -Count 1/);
    assert.match(script, /\[Convert\]::ToBase64String/);
    assert.match(
      script,
      /ep __record --exit-code .*--cwd .*--cmd-b64 .*--shell pwsh/,
    );
    assert.match(script, /\*>\$null/);
    assert.match(script, /--exit-code/);
    assert.match(script, /Remove-Item -LiteralPath \$env:ERRPILOT_SESSION_FILE/);

    // Per-terminal isolation environment variables.
    assert.match(script, /\$env:ERRPILOT_SESSION_ID = "pwsh-\$PID"/);
    assert.match(script, /ERRPILOT_SESSION_FILE/);

    // The success branch must never call `ep` or `node`.
    const successStart = script.indexOf('if ($__ep_ok');
    assert.ok(successStart >= 0);
    const successEnd = script.indexOf('} else {', successStart);
    assert.ok(successEnd > successStart);
    const successBranch = script.slice(successStart, successEnd);
    assert.match(successBranch, /Remove-Item/);
    assert.doesNotMatch(successBranch, /ep __record/);
    assert.doesNotMatch(script, /\bnode\b/);
  });

  test('Bash hook captures status first, keeps PROMPT_COMMAND and avoids node on success', () => {
    const script = generateHookScript('bash');

    assert.match(script, /if \[ -z "\$\{__ERRPILOT_HOOK_LOADED:-\}" \]/);
    assert.match(script, /__ERRPILOT_HOOK_LOADED=1/);
    assert.match(script, /export ERRPILOT_SESSION_ID="bash-\$\$"/);
    assert.match(script, /ERRPILOT_SESSION_FILE/);

    // First line of the handler captures `$?` before anything else can clobber it.
    assert.match(script, /__errpilot_prompt_command\(\)\s*\{\s*local __ep_status=\$\?/);
    assert.match(script, /fc -ln -1/);
    assert.match(script, /base64/);
    assert.match(
      script,
      /ep __record --exit-code "\$__ep_status" --cwd "\$PWD" --cmd-b64 "\$__ep_b64" --shell bash >\/dev\/null 2>&1/,
    );
    assert.match(script, /PROMPT_COMMAND="__errpilot_prompt_command; \$\{PROMPT_COMMAND\}"/);
    assert.match(script, /PROMPT_COMMAND="__errpilot_prompt_command"/);
    assert.match(script, /return "\$__ep_status"/);

    const successStart = script.indexOf('if [ "$__ep_status" -eq 0 ]');
    assert.ok(successStart >= 0);
    const successEnd = script.indexOf('else', successStart);
    assert.ok(successEnd > successStart);
    const successBranch = script.slice(successStart, successEnd);
    assert.match(successBranch, /rm -f -- "\$ERRPILOT_SESSION_FILE"/);
    assert.doesNotMatch(successBranch, /ep __record/);
    assert.doesNotMatch(script, /\bnode\b/);
  });

  test('Zsh hook uses add-zsh-hook preexec/precmd and avoids node on success', () => {
    const script = generateHookScript('zsh');

    assert.match(script, /if \[\[ -z "\$\{__ERRPILOT_HOOK_LOADED:-\}" \]\]/);
    assert.match(script, /export ERRPILOT_SESSION_ID="zsh-\$\$"/);
    assert.match(script, /ERRPILOT_SESSION_FILE/);
    assert.match(script, /autoload -Uz add-zsh-hook/);
    assert.match(script, /__errpilot_preexec\(\)\s*\{\s*__errpilot_last_cmd="\$1"/);
    assert.match(script, /__errpilot_precmd\(\)\s*\{\s*local __ep_status=\$\?/);
    assert.match(script, /base64/);
    assert.match(
      script,
      /ep __record --exit-code "\$__ep_status" --cwd "\$PWD" --cmd-b64 "\$__ep_b64" --shell zsh >\/dev\/null 2>&1/,
    );
    assert.match(script, /add-zsh-hook preexec __errpilot_preexec/);
    assert.match(script, /add-zsh-hook precmd __errpilot_precmd/);

    const successStart = script.indexOf('if (( __ep_status == 0 ))');
    assert.ok(successStart >= 0);
    const successEnd = script.indexOf('else', successStart);
    assert.ok(successEnd > successStart);
    const successBranch = script.slice(successStart, successEnd);
    assert.match(successBranch, /rm -f -- "\$ERRPILOT_SESSION_FILE"/);
    assert.doesNotMatch(successBranch, /ep __record/);
    assert.doesNotMatch(script, /\bnode\b/);
  });

  test('Bash hook script passes `bash -n` syntax checking when bash is available', async (t) => {
    const scriptPath = path.join(tempRoot, 'hook.bash');
    await writeFile(scriptPath, generateHookScript('bash'), 'utf8');
    const result = spawnSync('bash', ['-n', scriptPath], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    });
    if (isMissingExecutable(result)) {
      t.skip('bash is not installed');
      return;
    }
    assert.equal(
      result.status,
      0,
      `bash -n failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  });

  test('Zsh hook script passes `zsh -n` syntax checking when zsh is available', async (t) => {
    const scriptPath = path.join(tempRoot, 'hook.zsh');
    await writeFile(scriptPath, generateHookScript('zsh'), 'utf8');
    const result = spawnSync('zsh', ['-n', scriptPath], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    });
    if (isMissingExecutable(result)) {
      t.skip('zsh is not installed');
      return;
    }
    assert.equal(
      result.status,
      0,
      `zsh -n failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  });

  test('PowerShell hook script has zero parse errors in pwsh when available', async (t) => {
    const scriptPath = path.join(tempRoot, 'hook-pwsh.ps1');
    await writeFile(scriptPath, generateHookScript('pwsh'), 'utf8');
    const output = parseWithPowerShell('pwsh', scriptPath);
    if (output === null) {
      t.skip('pwsh is not installed');
      return;
    }
    assert.match(output, /parse ok/);
  });

  test('PowerShell hook script has zero parse errors in Windows PowerShell when available', async (t) => {
    const scriptPath = path.join(tempRoot, 'hook-windows-powershell.ps1');
    await writeFile(scriptPath, generateHookScript('powershell'), 'utf8');
    const output = parseWithPowerShell('powershell', scriptPath);
    if (output === null) {
      t.skip('powershell is not installed');
      return;
    }
    assert.match(output, /parse ok/);
  });
});
