# Contributing to errpilot

Thanks for your interest in improving errpilot. This page covers what you need to get a change merged.

## Development setup

- Node.js `>= 22.18.0` and npm
- A Git checkout of the repository

```bash
git clone https://github.com/Sherlock-zzuli/errpilot.git
cd errpilot
npm install
npm run build
npm link          # makes `ep` / `errpilot` available on your PATH
```

To exercise the agent end to end you need an OpenAI-compatible API key. Run `ep init`, or set `ERRPILOT_API_KEY`, `ERRPILOT_BASE_URL` and `ERRPILOT_MODEL` in your shell. Never commit a real key.

## Workflow

1. Open an issue first for anything larger than a typo fix, so the approach can be discussed.
2. Create a branch from `main` with a descriptive name, such as `fix/quote-cmd-args`.
3. Make your changes with a focused commit history.
4. Run the local checks below before opening a pull request.
5. Open a pull request against `main` and describe what changed and how you verified it.

## Local verification

Run all three before opening a pull request:

```bash
npm run typecheck   # tsc --noEmit
npm run build       # tsup -> dist/cli.js
npm test            # unit tests
```

The project is ESM-only with `moduleResolution: "NodeNext"` and `verbatimModuleSyntax`:

- Relative imports must keep the `.js` extension (`import { runCommand } from './runner.js'`), including when the source file is `.ts`.
- Type-only imports use `import type`.
- TypeScript runs in `strict` mode; there are no `any`-typed escape hatches in new code.

## Safety and prompt changes

errpilot executes commands on a user's machine, so changes in these areas get extra review:

- **`src/tools/sandbox.ts`** — risk rules are conservative by design. A new rule should be narrow enough not to flag routine commands, and a rule should only ever be *removed* together with a test that shows why it is safe to remove. Add a unit test for every new pattern.
- **`src/tools/fs.ts`** — `read_file` and `list_dir` must stay confined to the project root. Do not relax the path check without a concrete, documented reason.
- **`src/agent/prompt.ts`** — the prompt tells the model to verify before concluding, to match the executing shell's syntax and never to append unrelated deletions. Keep those instructions intact. If you change the wording, test it against a failing command on both Windows (`cmd.exe`) and a Unix shell.
- **`src/tools/registry.ts`** — do not add a tool that writes, deletes or executes without opening an issue first. Read-only tools are the default.

Never include a real API key, a personal absolute path or a customer log in a commit, a test fixture or a screenshot.

## Reporting issues

Include the command you ran, the exit code, the terminal output (with anything sensitive removed), your operating system and shell, and the version reported by `ep --version`.

## License

By contributing you agree that your contributions are licensed under the [MIT License](./LICENSE).
