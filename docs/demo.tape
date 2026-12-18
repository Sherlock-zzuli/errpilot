# errpilot demo tape — rendered with VHS (https://github.com/charmbracelet/vhs).
#
# Easiest: `node scripts/record-demo.mjs` (starts a local mock OpenAI-compatible
# server and records in an isolated temp workspace, then writes assets/demo.gif).
#
# Manual recording: from a demo folder containing tmp-bug.mjs, with ERRPILOT_*
# env vars pointing at a provider (or a local mock) and ERRPILOT_CLI pointing at
# dist/cli.js, run: vhs docs/demo.tape

Output demo.gif
Set FontSize 18
Set Width 960
Set Height 540
Set Padding 24
Set Framerate 25
Set TypingSpeed 30ms
Set CursorBlink false
Set Theme { "name": "Errpilot Dark", "background": "#0d1117", "foreground": "#e6edf3", "cursor": "#58a6ff", "selection": "#264f78", "black": "#484f58", "red": "#ff7b72", "green": "#3fb950", "yellow": "#d29922", "blue": "#58a6ff", "magenta": "#bc8cff", "cyan": "#39c5cf", "white": "#b1bac4", "brightBlack": "#6e7681", "brightRed": "#ffa198", "brightGreen": "#56d364", "brightYellow": "#e3b341", "brightBlue": "#79c0ff", "brightMagenta": "#d2a8ff", "brightCyan": "#56d4dd", "brightWhite": "#ffffff" }
Set Shell "bash"
Env TERM "xterm-256color"
Env PS1 "$ "

Hide
Sleep 1s
Type `ep() { node "${ERRPILOT_CLI:-dist/cli.js}" "$@"; }; clear`
Enter
Sleep 500ms
Show

Sleep 700ms
Type "ep node tmp-bug.mjs"
Enter

# The error is streamed through, then the agent investigates and proposes a fix.
Wait+Screen /是否执行该命令/
Sleep 700ms
Down
Sleep 450ms
Up
Sleep 450ms
Enter
Sleep 700ms

# Confirm the proposed fix actually works.
Type "node tmp-bug.mjs"
Enter
Sleep 2.5s
