# pi-herdr-agents-lite

A Pi extension in development for running one-shot agents in visible Legacy Herdr panes on Linux and macOS.

**Status: early implementation.** The package is private and has no installable Pi entry point yet. The [planning map](https://github.com/Mrsmithz/pi-herdr-agents-lite/issues/1) tracks the design and release checks. macOS verification is deferred.

## Scope

The caller supplies a task, an exact provider and model, a supported thinking level and an explicit tool allowlist. The host will enforce those choices, supervise the child, manage optional isolated worktrees and deliver results. The caller decides when to delegate, how many agents to run and whether to accept their work.

Pi tools and a versioned API will share one execution engine built on `pi-agent-core` and `pi-ai`. The project is independent of dstack, pi-herdr-agents and Maestro.

## Run the child execution checks

Use Node.js 24.19.0 with Corepack. From the repository root, run:

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm check
corepack pnpm test
```

The tests run the Pi agent loop with an in-memory provider. They need no provider credentials or running Herdr server.

`runChild` in `src/child.ts` runs one task inside the caller's process. The host supplies a trusted model, credential, transport and tool factory separately from the launch request. This first version supports the standard OpenAI-compatible chat completions format. For managed worktrees, use `runPane` instead. The in-process child cannot create a checkout.

A returned report is model output. It does not prove child process termination or task acceptance. Tool selection restricts which callbacks Pi can invoke. It does not sandbox shell commands.

## Run the Linux pane checks

The integration test needs Legacy Herdr 0.9.5, Git with `--no-lazy-fetch` support (tested with 2.47.3), `rg` and `fd` (or `fdfind`) on `PATH`, `/bin/bash` and unprivileged user and network namespaces. Run:

```sh
corepack pnpm test:herdr
```

This starts a private headless server with an isolated home, socket and Pi directory. The real Pi loop runs in child processes with a fake provider and no network access. The checks exercise all seven coding tools in a disposable Git repository, deny an unauthorized write and cancel a running shell command. They also cover shared tab placement, server focus, report delivery before exit, parent and child crashes, and a mismatched startup receipt. They do not verify an attached TUI.

## Run a child in a pane

`runPane` in `src/supervisor.ts` currently supports Linux only. Share a `LegacyPanes` instance within a workspace. Use a trusted local server and shell. The parent sends the launch and credential over a private Unix socket after checking the pane, command, PID and start time. The child must finish preflight and receive permission to start before contacting the provider.

Pass `tools: []` for no coding tools, or list the Pi built-ins the child may use: `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls`. For example, `tools: ['read', 'grep', 'find', 'ls']` omits file mutation and shell tools. The child loads no extension tools. Relative paths use the requested working directory. This is not filesystem isolation: absolute paths can reach other directories and `bash` can run arbitrary commands with the pane user's permissions.

Both parent and child check the requested tools. `bash` requires `/bin/bash`. `grep` needs `rg` and `find` needs `fd`. Pi checks its agent `bin` directory first, then `PATH` (including `fdfind`). The child sets `PI_OFFLINE=1` to prevent automatic downloads. This does not block provider requests or shell network access.

Cancelling the run or losing the parent connection aborts the provider request or signals the active tool to stop. If the child stays alive, it sends itself `SIGTERM` after five seconds and `SIGKILL` after ten. This requires a responsive child event loop. The parent never sends a termination signal to a numeric PID. If the child is suspended or exit cannot be verified after cancellation, the result is `uncertain`.

## Interrupt, recover and resume

`runPane` and `resumePane` return promises for the final result or `uncertain`. Set `runtime.onStarted` to receive `{ assignmentId, executionId }` when the child starts. Use the same trusted Pi `sessionId` for each operation. Pass `runtime.allowedTools` to enforce current permissions in addition to the assignment's original tool list.

- `interruptPane(executionId, runtime)` requests a cooperative stop. Await the original promise to confirm exit. Unlike interruption, aborting the run through its cancellation signal forbids resume.
- `recoverPane(executionId, runtime)` checks the saved record without launching a child. A module reload in the same process can still reach the original supervisor. After parent loss, recovery needs evidence of child exit. A report alone cannot complete an execution. Failed and uncertain panes stay open for inspection. Do not automatically retry an uncertain launch.
- `resumePane({ executionId, message }, runtime)` continues the latest eligible execution with the same assignment ID and a new execution ID. The message is optional. The host checks the model, endpoint, effort, tools, checkout identity and Pi history before claiming the next execution. The child must reassess the checkout before continuing. A tool call without a recorded result blocks resume because it may already have changed files.

Pi session history, execution metadata and reports live under `$PI_CODING_AGENT_DIR/pi-herdr-agents-lite` (default `~/.pi/agent/pi-herdr-agents-lite`). Treat this directory as sensitive: prompts, model responses and tool results can include private data. Checksums detect accidental damage, not malicious edits. A crash during a resume claim can require manual investigation rather than risking a second launch.

The tests simulate a module reload, not an interactive Pi reload. Pi extension tools are not implemented yet.

## Managed worktrees

After the developer has verified the repository, set `runtime.trustedRepository` to its canonical checkout root. This grants Herdr per-request Git trust. Never take this value from the agent. Pass `worktree: { branch: 'feature/example' }` to `runPane` to create a **new branch** in a separate, unfocused workspace. The optional `base` defaults to committed `HEAD`. The child starts at the new checkout root, without local edits from the source checkout.

The start callback and result include a stable `worktreeId`. Resume uses the original branch, checkout and pane. Every outcome retains the workspace for inspection. `listWorktrees(runtime)` lists this session's records for the trusted repository. An `orphaned` entry needs manual investigation; the host will not adopt or remove it.

To remove a checkout, call `removeWorktree(worktreeId, { ...runtime, authorizeRemoval })`. The trusted caller must show the developer the exact `{ worktreeId, path, branch }` and return `true` from the async callback only with explicit approval. The host rechecks ownership after approval, refuses unfinished executions, dirty or locked checkouts, ignored files and conflicting pane activity, and never forces removal or deletes the branch. Resume and removal cannot both claim the same execution. Keep unrelated processes out of the checkout during cleanup: Git and Herdr cannot atomically exclude external changes. If removal is unconfirmed, inspect the checkout and workspace manually.

[MIT license](LICENSE)
