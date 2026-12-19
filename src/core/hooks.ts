/** Shells supported by `ep hook` (`powershell` is an alias for `pwsh`). */
export const SUPPORTED_HOOK_SHELLS = ['pwsh', 'powershell', 'bash', 'zsh'] as const;

export type HookShell = (typeof SUPPORTED_HOOK_SHELLS)[number];

const PWSH_HOOK_SCRIPT = `# errpilot shell hook (PowerShell)
if (-not (Test-Path variable:global:__errpilot_hook_loaded)) {
    $global:__errpilot_hook_loaded = $true
    if ($null -eq (Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue)) {
        $global:LASTEXITCODE = 0
    }
    try {
        $global:__errpilot_original_prompt = $function:prompt
    } catch {
        $global:__errpilot_original_prompt = $null
    }

    $env:ERRPILOT_SESSION_ID = "pwsh-$PID"
    if ([string]::IsNullOrWhiteSpace($env:ERRPILOT_HISTORY_DIR)) {
        $global:__errpilot_history_dir = Join-Path (Join-Path $HOME '.errpilot') 'sessions'
    } else {
        $global:__errpilot_history_dir = $env:ERRPILOT_HISTORY_DIR
    }
    $env:ERRPILOT_SESSION_FILE = Join-Path $global:__errpilot_history_dir ("session-{0}.json" -f $env:ERRPILOT_SESSION_ID)

    function global:prompt {
        $__ep_ok = $?
        $__ep_code = $LASTEXITCODE
        $__ep_last = $null
        try {
            $__ep_history = Get-History -Count 1 -ErrorAction SilentlyContinue
            if ($__ep_history) {
                $__ep_last = ($__ep_history | Select-Object -Last 1).CommandLine
            }
        } catch {
        }
        if ($__ep_ok -and ($null -eq $__ep_code -or $__ep_code -eq 0)) {
            if (-not [string]::IsNullOrWhiteSpace($env:ERRPILOT_SESSION_FILE) -and (Test-Path -LiteralPath $env:ERRPILOT_SESSION_FILE -ErrorAction SilentlyContinue)) {
                Remove-Item -LiteralPath $env:ERRPILOT_SESSION_FILE -Force -ErrorAction SilentlyContinue
            }
        } else {
            $__ep_record_code = 1
            if ($null -ne $__ep_code -and $__ep_code -ne 0) {
                $__ep_record_code = $__ep_code
            }
            if (-not [string]::IsNullOrWhiteSpace($__ep_last)) {
                try {
                    $__ep_b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($__ep_last))
                    $__ep_cwd = (Get-Location).Path
                    & ep __record --exit-code $__ep_record_code --cwd "$__ep_cwd" --cmd-b64 "$__ep_b64" --shell pwsh *>$null
                } catch {
                }
            }
        }
        $global:LASTEXITCODE = $__ep_code
        if ($null -ne $global:__errpilot_original_prompt) {
            if (-not $__ep_ok) {
                $null = Write-Error -Message '__errpilot_prompt_status' -ErrorAction SilentlyContinue
            }
            & $global:__errpilot_original_prompt
            return
        }
        return "PS $((Get-Location).Path)> "
    }
}
`;

const BASH_HOOK_SCRIPT = `# errpilot shell hook (bash)
if [ -z "\${__ERRPILOT_HOOK_LOADED:-}" ]; then
  __ERRPILOT_HOOK_LOADED=1
  export ERRPILOT_SESSION_ID="bash-$$"
  if [ -n "\${ERRPILOT_HISTORY_DIR:-}" ]; then
    export ERRPILOT_SESSION_FILE="\${ERRPILOT_HISTORY_DIR}/session-\${ERRPILOT_SESSION_ID}.json"
  else
    export ERRPILOT_SESSION_FILE="\${HOME}/.errpilot/sessions/session-\${ERRPILOT_SESSION_ID}.json"
  fi

  __errpilot_prompt_command() {
    local __ep_status=$?
    local __ep_cmd=""
    if [ "$__ep_status" -eq 0 ]; then
      if [ -n "\${ERRPILOT_SESSION_FILE:-}" ]; then
        rm -f -- "$ERRPILOT_SESSION_FILE" 2>/dev/null || true
      fi
    else
      __ep_cmd="$(HISTTIMEFORMAT= fc -ln -1 2>/dev/null)"
      __ep_cmd="\${__ep_cmd#"\${__ep_cmd%%[![:space:]]*}"}"
      if [ -n "$__ep_cmd" ]; then
        local __ep_b64=""
        __ep_b64="$(printf '%s' "$__ep_cmd" | base64 2>/dev/null | tr -d '\\r\\n')"
        if [ -n "$__ep_b64" ]; then
          ep __record --exit-code "$__ep_status" --cwd "$PWD" --cmd-b64 "$__ep_b64" --shell bash >/dev/null 2>&1 || true
        fi
      fi
    fi
    return "$__ep_status"
  }

  if declare -p PROMPT_COMMAND 2>/dev/null | grep -q 'declare -a'; then
    PROMPT_COMMAND=(__errpilot_prompt_command "\${PROMPT_COMMAND[@]}")
  elif [ -n "\${PROMPT_COMMAND:-}" ]; then
    PROMPT_COMMAND="__errpilot_prompt_command; \${PROMPT_COMMAND}"
  else
    PROMPT_COMMAND="__errpilot_prompt_command"
  fi
fi
`;

const ZSH_HOOK_SCRIPT = `# errpilot shell hook (zsh)
if [[ -z "\${__ERRPILOT_HOOK_LOADED:-}" ]]; then
  __ERRPILOT_HOOK_LOADED=1
  export ERRPILOT_SESSION_ID="zsh-$$"
  if [[ -n "\${ERRPILOT_HISTORY_DIR:-}" ]]; then
    export ERRPILOT_SESSION_FILE="\${ERRPILOT_HISTORY_DIR}/session-\${ERRPILOT_SESSION_ID}.json"
  else
    export ERRPILOT_SESSION_FILE="\${HOME}/.errpilot/sessions/session-\${ERRPILOT_SESSION_ID}.json"
  fi

  autoload -Uz add-zsh-hook
  __errpilot_last_cmd=""

  __errpilot_preexec() {
    __errpilot_last_cmd="$1"
  }

  __errpilot_precmd() {
    local __ep_status=$?
    local __ep_cmd="$__errpilot_last_cmd"
    __errpilot_last_cmd=""
    if (( __ep_status == 0 )); then
      if [[ -n "\${ERRPILOT_SESSION_FILE:-}" ]]; then
        rm -f -- "$ERRPILOT_SESSION_FILE" 2>/dev/null || true
      fi
    else
      if [[ -n "$__ep_cmd" ]]; then
        local __ep_b64=""
        __ep_b64="$(printf '%s' "$__ep_cmd" | base64 2>/dev/null | tr -d '\\r\\n')"
        if [[ -n "$__ep_b64" ]]; then
          ep __record --exit-code "$__ep_status" --cwd "$PWD" --cmd-b64 "$__ep_b64" --shell zsh >/dev/null 2>&1 || true
        fi
      fi
    fi
    return $__ep_status
  }

  add-zsh-hook preexec __errpilot_preexec
  add-zsh-hook precmd __errpilot_precmd
fi
`;

/**
 * Generate the shell initialization script for `ep hook <shell>`.
 *
 * - `pwsh` / `powershell`: wraps the existing `prompt` function with an
 *   idempotency guard, preserves the original prompt and `$LASTEXITCODE`.
 * - `bash`: prepends a handler to `PROMPT_COMMAND`, keeping the user's own entries.
 * - `zsh`: registers `preexec` / `precmd` hooks with `add-zsh-hook`.
 *
 * Every variant clears the session file inside the shell on exit code `0`
 * (no `node` / `ep` startup) and only invokes `ep __record` on failure, passing
 * the command as Base64 so quotes and special characters are never interpreted.
 */
export function generateHookScript(shell: string): string {
  const normalized = typeof shell === 'string' ? shell.trim().toLowerCase() : '';
  switch (normalized) {
    case 'pwsh':
    case 'powershell':
      return PWSH_HOOK_SCRIPT;
    case 'bash':
      return BASH_HOOK_SCRIPT;
    case 'zsh':
      return ZSH_HOOK_SCRIPT;
    default:
      throw new Error(
        `不支持的 Shell: "${String(shell)}"。支持的 Shell: ${SUPPORTED_HOOK_SHELLS.join(', ')}`,
      );
  }
}
