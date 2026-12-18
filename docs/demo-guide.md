# Demo recording guide

A short checklist for recording the errpilot demo GIF. The target is a 10–15 second clip at roughly 960×540 that shows the tool doing something useful without exposing anything personal.

## Reproducible recording (recommended)

The committed `assets/demo.gif` is rendered with [VHS](https://github.com/charmbracelet/vhs) from `docs/demo.tape`, driven by `scripts/record-demo.mjs`:

```bash
npm run build          # make sure dist/cli.js is current
npm run demo:record    # local mock model + isolated temp workspace -> assets/demo.gif
```

- The script points the `ERRPILOT_*` environment variables at a local OpenAI-compatible mock server on `127.0.0.1`, so no real API key or quota is used.
- Recording happens in a throwaway temp folder that only contains `tmp-bug.mjs`, so no personal paths appear on screen.
- `npm run demo:manual` starts the same mock server and prints a ready-made shell command for recording manually with ScreenToGif instead of VHS.
- Requirements: `vhs` and `ffmpeg` on `PATH` (Windows: `winget install charmbracelet.vhs` and `winget install Gyan.FFmpeg`).

## Prepare

- Use a throwaway directory with a small, deliberately broken project. Nothing in it should contain a real path, a real key or a real project name.
- Configure errpilot with a key you can revoke afterwards, or with a throwaway key. If the key appears anywhere on screen, revoke it before publishing the GIF.
- Use a clean terminal profile: a readable monospace font (14–16 pt), a dark theme, and no custom prompt that shows your username or machine name.
- Disable colour if your recorder compresses it badly (`NO_COLOR=1`), otherwise leave it on — the red `HIGH` label and safety warning are part of the story.

## Scenes to record

Record three short scenes and cut them together.

### 1. Wrap mode: trace and proposal card

Create a script with a missing dependency and run it through errpilot:

```bash
echo "import leftPad from 'left-pad'; console.log(leftPad('x', 5));" > tmp-bug.mjs
ep node tmp-bug.mjs
```

Show the error, the `↳` tool trace and the proposal card:

```text
Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad'
- 正在分析报错...
  ↳ 已列出目录 .
  ↳ 已读取 package.json (1-30)
√ 已生成修复方案

────────────────────────────────────────────────────────
根因  tmp-bug.mjs 引用了未安装的依赖 left-pad。

建议执行
  npm install left-pad

风险等级  MEDIUM

────────────────────────────────────────────────────────
```

The exact trace depends on what the agent decides to read; what matters is that the `↳` lines and the card are visible.

### 2. Pipe mode: plain-text diagnosis

Show that errpilot can read an existing log instead of re-running the command. Save the error to a file first, then pipe it:

```bash
node tmp-bug.mjs 2> error.log
cat error.log | ep
```

The output is a `诊断分析` block with no prompt, because stdin is not a TTY:

```text
────────────────────────────────────────────────────────
诊断分析

tmp-bug.mjs 第 1 行导入了不存在的包 left-pad。
建议手动修改：运行 npm install left-pad，或移除该导入。
────────────────────────────────────────────────────────
```

### 3. High risk: the prompt defaults to Cancel

Ask the model for a dangerous-looking fix to show the safety default. The easiest way is a broken script whose obvious fix looks destructive:

```bash
ep node -e "throw new Error('x')"
```

If the agent proposes a command that the sandbox rates `HIGH`, the card shows the red `⚠ 安全警告` line and the menu starts on **取消**. Press Enter without moving the cursor: nothing runs and errpilot prints `已取消。`.

> The exact command the model proposes is not deterministic. Record until you get a `HIGH` example, or use a deliberately broken `node_modules` so that a reinstall is the natural suggestion.

## `demo.tape` for VHS

[VHS](https://github.com/charmbracelet/vhs) records a terminal from a tape file. The tape used for the README GIF lives at `docs/demo.tape`; the snippet below is a minimal example that you can save as `demo.tape` and run with `vhs demo.tape`.

```tape
# demo.tape — record with: vhs demo.tape
# Requirements: vhs, ffmpeg, and `ep` on the PATH (npm link).

Output demo.gif
Set FontSize 15
Set Width 960
Set Height 540
Set TypingSpeed 40ms
Set Shell "bash"
Set Theme { "background": "#1e1e1e" }

Hide
Type "mkdir ep-demo && cd ep-demo && npm init -y >/dev/null"
Enter
Type "echo \"import leftPad from 'left-pad'; console.log(leftPad('x', 5));\" > tmp-bug.mjs"
Enter
Show

Type "ep node tmp-bug.mjs"
Enter
Sleep 8s

# The ↳ trace and the proposal card appear here.
Sleep 4s

# Pipe mode.
Type "node tmp-bug.mjs 2> error.log; cat error.log | ep"
Enter
Sleep 8s

Hide
Type "cd .. && rm -rf ep-demo"
Enter
Show
```

Adjust the `Sleep` values to your model's response time. Keep the API key out of the recording:

- Set `ERRPILOT_API_KEY` in the shell *before* starting VHS, or rely on `~/.errpilot/config.json`; never type `ep init` on camera.
- Check the terminal title bar and prompt for your username or home directory before you start.
- Do not paste real project code or real logs into the demo project.

## Alternatives to VHS

- **ScreenToGif** (Windows) — record a region of a terminal window, then trim frames and export as GIF. Keep the recording area to the terminal window only.
- **asciinema + agg** — record a terminal session (`asciinema rec demo.cast`) and convert it to a GIF with `agg demo.cast demo.gif`. The recording can be edited as text first to remove anything sensitive.
- **terminalizer** — records a terminal session and exports GIF or WebM.

Whatever tool you use, review the final GIF frame by frame for keys, usernames and absolute paths before publishing.

## After recording

1. Save the GIF as `assets/demo.gif` in the repository (create the `assets/` directory). `npm run demo:record` does this for you.
2. In both `README.md` and `README.zh-CN.md`, embed it near the top:

   ```md
   ![demo](./assets/demo.gif)
   ```

3. Keep the GIF under about 5 MB so the README stays fast to load. If it is larger, shorten the `Sleep` values or split it into two clips.
